import hashlib
import secrets
from datetime import timedelta

from sqlalchemy import and_, case, delete, func, or_, select

from database.messaging_models import (
    MessagingBlock as Block,
    MessagingConversation as Conversation,
    MessagingMembership as Membership,
    MessagingContactCode as ContactCode,
    MessagingContactPreference as ContactPreference,
    MessagingMessage as Message,
)
from database.models import CoordinatorRegion, Member, NewsPost, Region, Task, UniversityCell, User
from services.messaging.access import (
    MessagingError,
    admission,
    available,
    available_memberships,
    cell_scope,
    emit,
    identity,
    iso,
    missing,
    now,
    peer_blocked,
    rate_limit,
    region_scope,
    writer,
)


def contact_ids(uid):
    regions = region_scope(uid)
    shared = (
        select(Task.to_user_id)
        .where(Task.from_user_id == uid)
        .union(select(Task.from_user_id).where(Task.to_user_id == uid))
    )
    return select(User.id).where(
        User.id != uid,
        User.is_active.is_(True),
        ~peer_blocked(uid, User.id),
        or_(
            User.id.in_(shared),
            User.member_id.in_(
                select(Member.id).where(Member.region_id.in_(regions), Member.is_active.is_(True))
            ),
            User.id.in_(select(Region.leader_user_id).where(Region.id.in_(regions))),
            User.id.in_(
                select(UniversityCell.leader_user_id).where(
                    UniversityCell.is_active.is_(True), UniversityCell.region_id.in_(regions)
                )
            ),
            User.id.in_(
                select(CoordinatorRegion.coordinator_user_id).where(
                    CoordinatorRegion.region_id.in_(regions)
                )
            ),
        ),
    )


async def contacts(session, actor, q=""):
    await identity(session, actor)
    needle = q.strip().casefold()
    rows = await session.stream(
        select(User.id, User.full_name)
        .where(User.id.in_(contact_ids(actor.id)))
        .order_by(User.id)
        .execution_options(yield_per=80)
    )
    result = []
    try:
        async for uid, name in rows:
            if needle in name.casefold():
                result.append({"id": uid, "name": name})
                if len(result) == 80:
                    break
    finally:
        await rows.close()
    return result


async def contexts(session, actor):
    await identity(session, actor)
    result = []
    for kind, model, eligible in (
        ("region", Region, region_scope(actor.id)),
        ("cell", UniversityCell, cell_scope(actor.id)),
    ):
        for oid, title in await session.execute(
            select(model.id, model.name).where(model.id.in_(eligible)).order_by(model.name)
        ):
            result.append({"kind": kind, "id": oid, "title": title})
    return result


async def contact_settings(session, actor, allow_requests=None):
    if allow_requests is not None:
        await writer(session)
    await identity(session, actor, lock=allow_requests is not None)
    pref = await session.get(ContactPreference, actor.id)
    if allow_requests is not None:
        if type(allow_requests) is not bool:
            raise MessagingError(422, "Проверьте настройку запросов")
        if pref is None:
            pref = ContactPreference(user_id=actor.id)
            session.add(pref)
        pref.allow_requests = allow_requests
        if not allow_requests:
            await session.execute(delete(ContactCode).where(ContactCode.user_id == actor.id))
    return {"allow_requests": pref.allow_requests if pref else True}


async def invite_code(session, actor):
    await writer(session)
    await identity(session, actor, lock=True)
    if not (await contact_settings(session, actor))["allow_requests"]:
        raise MessagingError(403, "Сначала включите запросы общения")
    await rate_limit(session, actor.id, "code", 12, 3600)
    await session.execute(
        delete(ContactCode).where(
            or_(ContactCode.user_id == actor.id, ContactCode.expires_at <= now())
        )
    )
    token = secrets.token_urlsafe(24)
    expires = now() + timedelta(days=1)
    session.add(
        ContactCode(
            digest=hashlib.sha256(token.encode()).hexdigest(), user_id=actor.id, expires_at=expires
        )
    )
    return {"code": token, "expires_at": expires.isoformat() + "Z"}


async def room_views(session, actor, pairs):
    if not pairs:
        return []
    ids = [c.id for c, m in pairs]
    peers = {
        cid: (uid, name, state)
        for cid, uid, name, state in await session.execute(
            select(Membership.conversation_id, User.id, User.full_name, Membership.state)
            .join(User, User.id == Membership.user_id)
            .join(Conversation)
            .where(
                Membership.conversation_id.in_(ids),
                Conversation.kind == "direct",
                User.id != actor.id,
            )
        )
    }
    tasks = {
        t.id: t
        for t in (
            await session.scalars(
                select(Task).where(
                    Task.id.in_([c.context_id for c, m in pairs if c.kind == "task"])
                )
            )
        ).all()
    }
    posts = {
        pid: uid
        for pid, uid in await session.execute(
            select(NewsPost.id, NewsPost.author_user_id).where(
                NewsPost.id.in_([c.context_id for c, m in pairs if c.kind == "announcements"])
            )
        )
    }
    assignees = (
        dict(
            (
                await session.execute(
                    select(User.id, User.full_name).where(
                        User.id.in_({t.to_user_id for t in tasks.values()})
                    )
                )
            ).all()
        )
        if tasks
        else {}
    )
    led = set()
    for kind, model in (("cell", UniversityCell), ("region", Region)):
        context_ids = [c.context_id for c, m in pairs if c.kind == kind]
        if context_ids:
            led.update(
                (kind, k)
                for k in await session.scalars(
                    select(model.id).where(
                        model.id.in_(context_ids), model.leader_user_id == actor.id
                    )
                )
            )
    counts = dict(
        (
            await session.execute(
                select(Message.conversation_id, func.count())
                .join(
                    Membership,
                    and_(
                        Membership.conversation_id == Message.conversation_id,
                        Membership.user_id == actor.id,
                    ),
                )
                .where(
                    Message.conversation_id.in_(ids),
                    Message.seq > Membership.read_cursor,
                    Message.seq >= Membership.since_seq,
                    Message.author_id.is_distinct_from(actor.id),
                    Message.deleted_at.is_(None),
                )
                .group_by(Message.conversation_id)
            )
        ).all()
    )
    accepted_ids = [
        c.id
        for c, m in pairs
        if m.state == "active"
        and (c.kind != "direct" or (c.id in peers and peers[c.id][2] == "active"))
    ]
    latest = {}
    if accepted_ids:
        show_list_preview = or_(Membership.preview.is_(True), Membership.preview_only == "list")
        body = case(
            (and_(show_list_preview, Message.deleted_at.is_(None)), Message.body),
            else_=None,
        )
        heads = await session.execute(
            select(
                Message.conversation_id,
                Message.id,
                Message.created_at,
                Message.deleted_at,
                body,
                Message.linked_news_id,
                show_list_preview,
            )
            .join(Conversation, Conversation.id == Message.conversation_id)
            .join(
                Membership,
                and_(Membership.conversation_id == Conversation.id, Membership.user_id == actor.id),
            )
            .where(
                Conversation.id.in_(accepted_ids),
                available(actor.id),
                Message.seq == Conversation.latest_seq,
                Message.seq >= Membership.since_seq,
                ~peer_blocked(actor.id, Message.author_id),
            )
        )
        for cid, mid, created, deleted, content, source, preview in heads:
            label = ""
            if preview:
                label = (
                    "Сообщение удалено"
                    if deleted
                    else (content or ("Публикация" if source else "Вложение"))[:120]
                )
            latest[cid] = (mid, iso(created), label)
    result = []
    may_publish=False
    if posts:
        from services.news import can_post_news
        may_publish=can_post_news(await session.get(User, actor.id))
    for c, m in pairs:
        peer = peers.get(c.id)
        consent = m.state == "active" and (not peer or peer[2] == "active")
        title = peer[1] if peer else c.title
        item = {
            "id": c.id,
            "kind": c.kind,
            "title": title,
            "state": m.state,
            "role": m.role,
            "context_id": c.context_id,
            "peer_id": peer[0] if peer else None,
            "share_history": c.share_history,
            "awaiting_acceptance": m.state == "active" and not consent,
            "can_write": consent
            and (c.kind != "announcements" or (may_publish and posts.get(c.context_id) == actor.id)),
            "can_manage": m.state == "active"
            and c.kind == "group"
            and m.role in {"owner", "admin"},
            "unread": counts.get(c.id, 0) if consent else 0,
            "cursor": c.cursor if consent else 0,
            "latest_seq": c.latest_seq if consent else 0,
            "last_message_id": latest.get(c.id, (None, None, ""))[0],
            "last_activity_at": latest.get(c.id, (None, None, ""))[1],
            "last_preview": latest.get(c.id, (None, None, ""))[2],
            "read_cursor": m.read_cursor if consent else 0,
            "delivered_cursor": m.delivered_cursor if consent else 0,
            "pinned": m.pinned,
            "archived": m.archived,
            "notify_mode": m.notify_mode,
            "sound": m.sound,
            "preview": m.preview,
            "list_preview": m.preview or m.preview_only == "list",
            "notification_preview": m.preview or m.preview_only == "notification",
            "quiet_from": m.quiet_from,
            "quiet_to": m.quiet_to,
        }
        item["can_pin"] = item["can_write"] and (
            c.kind in {"task", "direct", "announcements"}
            or item["can_manage"]
            or (c.kind, c.context_id) in led
        )
        if c.kind == "task":
            task = tasks.get(c.context_id)
            if task:
                item.update(
                    title=task.title,
                    task={
                        "id": task.id,
                        "status": task.status,
                        "assignee_id": task.to_user_id,
                        "assignee_name": assignees.get(task.to_user_id),
                        "author_id": task.from_user_id,
                        "deadline": task.deadline.isoformat() if task.deadline else None,
                    },
                )
        result.append(item)
    return result


async def rooms(session, actor, archived=False):
    await identity(session, actor)
    query = (
        available_memberships(actor.id, pending=True)
        .where(
            Membership.archived == archived,
            or_(
                Membership.hidden_until_seq.is_(None),
                Membership.hidden_until_seq < Conversation.latest_seq,
            ),
        )
        .order_by(
            Membership.pinned.desc(), Conversation.last_activity.desc(), Conversation.id.desc()
        )
    )
    return await room_views(session, actor, (await session.execute(query)).all())


async def room(session, actor, conversation_id):
    return (
        await room_views(
            session, actor, [await admission(session, actor, conversation_id, pending=True)]
        )
    )[0]


async def resolve_context(session, actor, kind, oid):
    if kind == "task":
        task = await session.scalar(
            select(Task)
            .where(Task.id == oid, or_(Task.from_user_id == actor.id, Task.to_user_id == actor.id))
            .with_for_update()
        )
        if task:
            return "", {task.from_user_id, task.to_user_id}
    if kind in {"region", "cell"}:
        model, eligible = (
            (Region, region_scope(actor.id))
            if kind == "region"
            else (UniversityCell, cell_scope(actor.id))
        )
        title = await session.scalar(
            select(model.name).where(model.id == oid, model.id.in_(eligible))
        )
        if title:
            return title, {actor.id}
    if kind == "announcements":
        exists = await session.scalar(
            select(NewsPost.id).where(NewsPost.id == oid, NewsPost.publication_state == "published")
        )
        if exists:
            return "Объявления", {actor.id}
    raise missing()


async def create_room(
    session,
    actor,
    kind,
    title="",
    user_ids=(),
    context_id=None,
    share_history=False,
    invite_code=None,
):
    await writer(session)
    await identity(session, actor, lock=True)
    ids = set(user_ids or ())
    ids.discard(actor.id)
    addressed = None
    if invite_code is not None:
        if (
            kind != "direct"
            or ids
            or not isinstance(invite_code, str)
            or not 20 <= len(invite_code) <= 128
        ):
            raise MessagingError(422, "Введите код адресного приглашения")
        addressed = await session.scalar(
            select(ContactCode)
            .join(User, User.id == ContactCode.user_id)
            .where(
                ContactCode.digest == hashlib.sha256(invite_code.encode()).hexdigest(),
                ContactCode.expires_at > now(),
                ContactCode.user_id != actor.id,
                User.is_active.is_(True),
                ~peer_blocked(actor.id, ContactCode.user_id),
            )
            .with_for_update()
        )
        if addressed is None:
            raise MessagingError(404, "Код недействителен")
        ids.add(addressed.user_id)
        await session.delete(addressed)
    if kind not in {"direct", "group", "task", "region", "cell", "announcements"}:
        raise MessagingError(422, "Неизвестный вид разговора")
    if len(ids) > 40 or len(title or "") > 120:
        raise MessagingError(422, "До 40 участников и 120 символов в названии")
    if kind in {"direct", "group"}:
        if (
            context_id is not None
            or (kind == "direct" and len(ids) != 1)
            or (kind == "group" and not (title or "").strip())
        ):
            raise MessagingError(422, "Укажите участников или название группы")
        allowed = set(await session.scalars(contact_ids(actor.id).where(User.id.in_(ids))))
        if allowed != ids and addressed is None:
            raise missing()
        key = "direct:" + ":".join(map(str, sorted({actor.id, *ids}))) if kind == "direct" else None
        members = {actor.id}
        title = title.strip() if kind == "group" else ""
    else:
        if ids or not context_id:
            raise MessagingError(422, "Выберите источник разговора")
        title, members = await resolve_context(session, actor, kind, context_id)
        key = f"{kind}:{context_id}"
    existing = (
        await session.scalar(select(Conversation).where(Conversation.unique_key == key))
        if key
        else None
    )
    if existing:
        if existing.closed:
            raise missing()
        member = await session.get(Membership, (existing.id, actor.id))
        if kind == "direct" and addressed:
            pair = list(
                await session.scalars(
                    select(Membership).where(Membership.conversation_id == existing.id)
                )
            )
            if any(g.state not in {"active", "pending"} for g in pair):
                for g in pair:
                    g.state = "active" if g.user_id == actor.id else "pending"
                    g.since_seq = existing.latest_seq + 1
                    g.since_event = existing.cursor
                    g.read_cursor = g.delivered_cursor = existing.latest_seq
                emit(session, existing, "membership")
                await session.flush()
        if member is None and kind in {"region", "cell", "announcements", "task"}:
            public_source = kind in {"announcements", "task"}
            session.add(
                Membership(
                    conversation_id=existing.id,
                    user_id=actor.id,
                    role="member",
                    since_seq=1 if public_source else existing.latest_seq + 1,
                    since_event=existing.cursor,
                    read_cursor=0 if public_source else existing.latest_seq,
                )
            )
            emit(session, existing, "membership")
            await session.flush()
        elif (
            member
            and kind in {"region", "cell", "announcements"}
            and member.state in {"expired", "left", "removed"}
        ):
            member.state = "active"
            member.since_seq = 1 if kind == "announcements" else existing.latest_seq + 1
            member.since_event = existing.cursor
            member.read_cursor = member.delivered_cursor = member.since_seq - 1
            emit(session, existing, "membership")
            await session.flush()
        elif member is None or member.state not in {"active", "pending"}:
            raise missing()
        return await room(session, actor, existing.id)
    if ids and await session.scalar(
        select(ContactPreference.user_id).where(
            ContactPreference.user_id.in_(ids), ContactPreference.allow_requests.is_(False)
        )
    ):
        raise MessagingError(403, "Участник закрыл запросы общения")
    await rate_limit(session, actor.id, "create", 20, 3600)
    conversation = Conversation(
        kind=kind,
        unique_key=key,
        title=title,
        context_id=context_id,
        share_history=bool(share_history and kind == "group"),
        latest_seq=0,
        cursor=0,
    )
    session.add(conversation)
    await session.flush()
    for uid in sorted(members | ids):
        session.add(
            Membership(
                conversation_id=conversation.id,
                user_id=uid,
                role="owner" if kind == "group" and uid == actor.id else "member",
                state="active" if uid in members else "pending",
            )
        )
    emit(session, conversation, "membership")
    await session.flush()
    return await room(session, actor, conversation.id)


async def members(session, actor, conversation_id):
    c, m = await admission(session, actor, conversation_id, pending=True)
    if m.state == "pending" and c.kind != "direct":
        return []
    query = (
        select(User.id, User.full_name, Membership.role, Membership.state)
        .join(Membership, Membership.user_id == User.id)
        .where(
            Membership.conversation_id == c.id,
            Membership.state.in_(["active", "pending"]),
            User.is_active.is_(True),
        )
        .order_by(User.id)
    )
    if c.kind == "region":
        query = query.where(
            or_(
                User.member_id.in_(
                    select(Member.id).where(
                        Member.region_id == c.context_id, Member.is_active.is_(True)
                    )
                ),
                User.id.in_(select(Region.leader_user_id).where(Region.id == c.context_id)),
                User.id.in_(
                    select(UniversityCell.leader_user_id).where(
                        UniversityCell.region_id == c.context_id, UniversityCell.is_active.is_(True)
                    )
                ),
                User.id.in_(
                    select(CoordinatorRegion.coordinator_user_id).where(
                        CoordinatorRegion.region_id == c.context_id
                    )
                ),
            )
        )
    elif c.kind == "cell":
        query = query.where(
            or_(
                User.member_id.in_(
                    select(Member.id)
                    .join(UniversityCell, UniversityCell.id == Member.cell_id)
                    .where(
                        Member.cell_id == c.context_id,
                        Member.region_id == UniversityCell.region_id,
                        Member.is_active.is_(True),
                    )
                ),
                User.id.in_(
                    select(UniversityCell.leader_user_id).where(UniversityCell.id == c.context_id)
                ),
            )
        )
    elif c.kind == "task":
        query = query.where(
            User.id.in_(
                select(Task.from_user_id)
                .where(Task.id == c.context_id)
                .union(select(Task.to_user_id).where(Task.id == c.context_id))
            )
        )
    return [
        {"id": uid, "name": name, "role": role, "state": state}
        for uid, name, role, state in await session.execute(query)
    ]


async def membership(session, actor, conversation_id, action, user_id=None):
    c, me = await admission(session, actor, conversation_id, pending=True, lock=True)
    target = me if user_id in (None, actor.id) else await session.get(Membership, (c.id, user_id))
    if action in {"accept", "decline", "leave"}:
        if target is not me or (action in {"accept", "decline"} and me.state != "pending"):
            raise MessagingError(409, "Приглашение уже обработано")
        if action == "leave" and (me.role == "owner" or c.kind == "task"):
            raise MessagingError(
                409, "Перед выходом передайте управление группой или закройте задачу"
            )
        if action == "accept":
            me.state = "active"
            me.since_seq = 1 if c.share_history else c.latest_seq + 1
            me.since_event = c.cursor
            # Joining sets a history boundary, not a read receipt for earlier messages.
            me.read_cursor = me.delivered_cursor = me.since_seq - 1
        else:
            me.state = "left" if action == "leave" else "declined"
    else:
        if c.kind != "group" or me.state != "active" or me.role not in {"owner", "admin"}:
            raise MessagingError(403, "Управлять участниками может администратор группы")
        if user_id in (None, actor.id):
            raise MessagingError(422, "Выберите другого участника")
        if action == "invite":
            if target and target.state in {"active", "pending"}:
                return {"ok": True}
            if user_id not in set(
                await session.scalars(contact_ids(actor.id).where(User.id == user_id))
            ):
                raise missing()
            pref = await session.get(ContactPreference, user_id)
            if pref and not pref.allow_requests:
                raise MessagingError(403, "Участник закрыл приглашения")
            await rate_limit(session, actor.id, "invite", 30, 3600)
            if target is None:
                target = Membership(user_id=user_id, conversation_id=c.id)
                session.add(target)
            target.role, target.state = "member", "pending"
        elif not target or target.state != "active" or target.role == "owner":
            raise missing()
        elif action == "remove" and (me.role == "owner" or target.role == "member"):
            target.state = "removed"
        elif action in {"promote", "demote", "transfer"} and me.role == "owner":
            target.role = {"promote": "admin", "demote": "member", "transfer": "owner"}[action]
            if action == "transfer":
                me.role = "admin"
        else:
            raise MessagingError(403, "Действие недоступно")
    emit(session, c, "membership")
    return {"ok": True}


async def preferences(session, actor, conversation_id, **fields):
    c, m = await admission(session, actor, conversation_id, pending=True, lock=True)
    allowed = {
        "archived",
        "hidden",
        "pinned",
        "sound",
        "preview",
        "list_preview",
        "notification_preview",
        "quiet_from",
        "quiet_to",
        "notify_mode",
        "title",
        "share_history",
    }
    if set(fields) - allowed:
        raise MessagingError(422, "Неизвестная настройка")
    split = {"list_preview", "notification_preview"} & fields.keys()
    if split:
        if "preview" in fields or any(type(fields[key]) is not bool for key in split):
            raise MessagingError(422, "Проверьте настройки предпросмотра")
        in_list = fields.pop("list_preview", m.preview or m.preview_only == "list")
        in_notifications = fields.pop(
            "notification_preview", m.preview or m.preview_only == "notification"
        )
        m.preview = in_list and in_notifications
        m.preview_only = None if in_list == in_notifications else (
            "list" if in_list else "notification"
        )
    elif "preview" in fields:
        m.preview_only = None
    for key, value in fields.items():
        if key == "hidden":
            if type(value) is not bool:
                raise MessagingError(422, "Проверьте настройку списка")
            m.hidden_until_seq = c.latest_seq if value else None
            continue
        if key in {"title", "share_history"}:
            if c.kind != "group" or m.role not in {"owner", "admin"} or m.state != "active":
                raise MessagingError(403, "Изменять сведения может администратор группы")
            if key == "title" and (
                not isinstance(value, str) or not 1 <= len(value.strip()) <= 120
            ):
                raise MessagingError(422, "Название должно содержать от 1 до 120 символов")
            if key == "share_history" and type(value) is not bool:
                raise MessagingError(422, "Проверьте настройку истории")
            setattr(c, key, value.strip() if key == "title" else value)
        else:
            if key in {"archived", "pinned", "sound", "preview"} and type(value) is not bool:
                raise MessagingError(422, "Проверьте настройку")
            if (
                key.startswith("quiet_")
                and value is not None
                and (type(value) is not int or not 0 <= value <= 23)
            ):
                raise MessagingError(422, "Часы должны быть от 0 до 23")
            if key == "notify_mode" and value not in {"all", "mentions", "off"}:
                raise MessagingError(422, "Проверьте режим уведомлений")
            setattr(m, key, value)
    emit(session, c, "settings")
    await session.flush()
    return await room(session, actor, c.id)


async def block(session, actor, user_id, enabled=True):
    await writer(session)
    await identity(session, actor, lock=True)
    if user_id == actor.id:
        raise MessagingError(422, "Нельзя заблокировать свой аккаунт")
    row = await session.get(Block, (actor.id, user_id))
    if enabled and not row:
        # Only an actual correspondent or directory contact can be blocked.
        dm = await session.scalar(
            select(Conversation.id).where(
                Conversation.unique_key
                == "direct:" + ":".join(map(str, sorted([actor.id, user_id])))
            )
        )
        if not dm and not await session.scalar(contact_ids(actor.id).where(User.id == user_id)):
            raise missing()
        session.add(Block(owner_id=actor.id, user_id=user_id))
    if not enabled and row:
        await session.delete(row)
    return {"ok": True}

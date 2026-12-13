import hashlib
import hmac
import json
import os
from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta, timezone

from sqlalchemy import and_, delete, func, or_, select

import config
from database.messaging_models import (
    MessagingAttachment as Attachment,
    MessagingConversation as Conversation,
    MessagingMembership as Membership,
    MessagingMention as Mention,
    MessagingMessage as Message,
    MessagingOutbox as Outbox,
    MessagingReaction as Reaction,
    MessagingReport as Report,
)
from database.models import NewsPost, Region, UniversityCell, User
from services.messaging.access import (
    MessagingError,
    access,
    available_memberships,
    emit,
    identity,
    iso,
    missing,
    now,
    rate_limit,
    visible_message,
    writer,
)

REACTIONS = {"👍", "❤️", "🔥", "👏", "🎉", "👀", "✅", "🙏", "❤", "👎", "😂"}
SEARCH_HIGHLIGHT_LIMIT = 64


def page_size(limit):
    return min(100, max(1, int(limit)))


async def render(session, actor, rows, floors):
    if not rows:
        return []
    ids = [row.id for row in rows]
    attachments, mentions, counts, mine = (
        defaultdict(list),
        defaultdict(list),
        defaultdict(Counter),
        set(),
    )
    for f in await session.scalars(
        select(Attachment).where(Attachment.message_id.in_(ids)).order_by(Attachment.id)
    ):
        attachments[f.message_id].append(
            {
                "id": f.id,
                "filename": f.filename,
                "mime_type": f.mime_type,
                "kind": f.kind,
                "size_bytes": f.size_bytes,
            }
        )
    for mid, uid in await session.execute(
        select(Mention.message_id, Mention.user_id).where(Mention.message_id.in_(ids))
    ):
        mentions[mid].append(uid)
    for mid, uid, emoji in await session.execute(
        select(Reaction.message_id, Reaction.user_id, Reaction.emoji).where(
            Reaction.message_id.in_(ids)
        )
    ):
        counts[mid][emoji] += 1
        if uid == actor.id:
            mine.add((mid, emoji))
    reply_ids = {row.reply_to_id for row in rows if row.reply_to_id}
    replies = {}
    if reply_ids:
        # Apply the viewer's precise history window before selecting encrypted bodies.
        reply_scope = or_(
            *(
                and_(Message.conversation_id == cid, Message.seq >= floor)
                for cid, floor in floors.items()
            )
        )
        replies = {
            r.id: r
            for r in await session.scalars(
                select(Message).where(Message.id.in_(reply_ids), reply_scope)
            )
        }
    quoted = [row for row in replies.values() if row.deleted_at is None]
    authors = dict(
        (
            await session.execute(
                select(User.id, User.full_name).where(
                    User.id.in_({row.author_id for row in [*rows, *quoted]})
                )
            )
        ).all()
    )
    quote_files = {}
    without_text = [row.id for row in quoted if not row.body]
    if without_text:
        for mid, kind, mime in await session.execute(
            select(Attachment.message_id, Attachment.kind, Attachment.mime_type)
            .where(Attachment.message_id.in_(without_text))
            .order_by(Attachment.id)
        ):
            quote_files.setdefault(mid, {"kind": kind, "mime_type": mime})
    linked = {row.linked_news_id for row in rows if row.linked_news_id}
    published = (
        set(
            await session.scalars(
                select(NewsPost.id).where(
                    NewsPost.id.in_(linked), NewsPost.publication_state == "published"
                )
            )
        )
        if linked
        else set()
    )
    peers = {}
    # A member joining without history can acknowledge later messages, but their
    # cursor says nothing about messages before their own history boundary.
    for mid, delivered, seen in await session.execute(
        select(
            Message.id,
            func.max(Membership.delivered_cursor),
            func.max(Membership.read_cursor),
        )
        .join(
            Membership,
            and_(
                Membership.conversation_id == Message.conversation_id,
                Membership.since_seq <= Message.seq,
            ),
        )
        .where(
            Message.id.in_(ids),
            Membership.state == "active",
            Membership.user_id != actor.id,
            Membership.user_id != Message.author_id,
        )
        .group_by(Message.id)
    ):
        peers[mid] = (delivered, seen)
    results = []
    for row in rows:
        gone = row.deleted_at is not None
        quote = replies.get(row.reply_to_id)
        reply = None
        if quote and quote.conversation_id == row.conversation_id and not gone:
            reply = {
                "id": quote.id,
                "text": "" if quote.deleted_at else (quote.body or "")[:160],
                "deleted": quote.deleted_at is not None,
            }
            if not quote.deleted_at:
                reply["author_name"] = authors.get(quote.author_id, "Участник")
                reply["attachment"] = quote_files.get(quote.id)
        delivered, seen = peers.get(row.id, (0, 0))
        result = {
            "id": row.id,
            "conversation_id": row.conversation_id,
            "seq": row.seq,
            "author_id": row.author_id,
            "author_name": authors.get(row.author_id, "Участник"),
            "client_message_id": row.client_message_id,
            "text": "" if gone else row.body or "",
            "version": row.version,
            "created_at": iso(row.created_at),
            "edited_at": iso(row.edited_at),
            "deleted": gone,
            "reply_to_id": reply["id"] if reply else None,
            "reply": reply,
            "pinned": row.pinned and not gone,
            "mention_ids": [] if gone else mentions[row.id],
            "attachments": [] if gone else attachments[row.id],
            "reactions": []
            if gone
            else [
                {"emoji": e, "count": n, "mine": (row.id, e) in mine}
                for e, n in sorted(counts[row.id].items())
            ],
            "linked_news_id": row.linked_news_id
            if not gone and row.linked_news_id in published
            else None,
            "delivery": "read"
            if seen >= row.seq
            else "delivered"
            if delivered >= row.seq
            else "sent",
        }
        results.append(result)
    return results


async def history(
    session, actor, conversation_id, before=None, after=None, around=None, limit=40,
    start_unread=False,
):
    conversation, m = await access(session, actor, conversation_id)
    size = page_size(limit)
    query = select(Message).where(
        Message.conversation_id == conversation_id, Message.seq >= m.since_seq
    )
    first_unread = None
    if start_unread:
        first_unread = await session.scalar(
            query.with_only_columns(Message.seq)
            .where(
                Message.seq > m.read_cursor,
                Message.author_id.is_distinct_from(actor.id),
                Message.deleted_at.is_(None),
            )
            .order_by(Message.seq)
            .limit(1)
        )
        if first_unread is not None and conversation.latest_seq - first_unread >= size:
            after = first_unread - 1
    if around is not None:
        seq = await session.scalar(
            select(Message.seq).where(
                Message.conversation_id == conversation_id,
                Message.seq >= m.since_seq,
                Message.id == around,
            )
        )
        if seq is None:
            raise missing()
        before = seq + 1 + size // 2
    if before is not None:
        query = query.where(Message.seq < before)
    if after is not None:
        query = query.where(Message.seq > after)
    forward = after is not None
    rows = list(
        await session.scalars(
            query.order_by(Message.seq.asc() if forward else Message.seq.desc()).limit(size + 1)
        )
    )
    more = len(rows) > size
    rows = rows[:size]
    if not forward:
        rows.reverse()
    prev = rows[0].seq if rows and (forward or more) and rows[0].seq > m.since_seq else None
    return {
        "items": await render(session, actor, rows, {conversation_id: m.since_seq}),
        "next_before": prev,
        "next_after": rows[-1].seq if rows and forward and more else None,
        **({"first_unread": first_unread, "read_cursor": m.read_cursor} if start_unread else {}),
    }


async def send(
    session,
    actor,
    conversation_id,
    client_message_id,
    text="",
    reply_to_id=None,
    attachment_ids=(),
    mention_ids=(),
    linked_news_id=None,
):
    c, m = await access(session, actor, conversation_id, write=True)
    body = (text or "").strip()
    keys = list(attachment_ids or ())
    mentions = sorted(set(mention_ids or ()))
    if (
        not isinstance(client_message_id, str)
        or not 1 <= len(client_message_id) <= 80
        or not client_message_id.isascii()
        or not all(ch.isalnum() or ch in "-_." for ch in client_message_id)
    ):
        raise MessagingError(422, "У сообщения должен быть стабильный идентификатор")
    if (
        len(body) > config.MESSENGER_TEXT_LIMIT
        or len(keys) > 5
        or len(keys) != len(set(keys))
        or len(mentions) > 32
    ):
        raise MessagingError(422, "Проверьте длину текста, упоминания и число вложений")
    if not (body or keys or linked_news_id):
        raise MessagingError(422, "Введите текст или добавьте вложение")
    digest = hashlib.sha256(
        json.dumps(
            [body, reply_to_id, keys, mentions, linked_news_id],
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode()
    ).hexdigest()
    prior = await session.scalar(
        select(Message).where(
            Message.conversation_id == c.id,
            Message.author_id == actor.id,
            Message.client_message_id == client_message_id,
            Message.seq >= m.since_seq,
        )
    )
    if prior:
        if not hmac.compare_digest(prior.request_digest, digest):
            raise MessagingError(409, "Этот идентификатор уже использован для другой отправки")
        return (await render(session, actor, [prior], {c.id: m.since_seq}))[0]
    # Do not recreate an old idempotency key after leaving/rejoining with restricted history.
    if await session.scalar(
        select(Message.id).where(
            Message.conversation_id == c.id,
            Message.author_id == actor.id,
            Message.client_message_id == client_message_id,
        )
    ):
        raise missing()
    if reply_to_id:
        await visible_message(session, actor, c.id, reply_to_id)
    if mentions:
        allowed = set()
        for uid in mentions:
            active = await session.scalar(
                select(User.id).where(User.id == uid, User.is_active.is_(True))
            )
            if (
                active
                and (
                    await session.execute(available_memberships(uid).where(Conversation.id == c.id))
                ).first()
            ):
                allowed.add(uid)
        if set(mentions) != allowed:
            raise MessagingError(422, "Упоминание доступно только участникам разговора")
    if linked_news_id and not await session.scalar(
        select(NewsPost.id).where(
            NewsPost.id == linked_news_id, NewsPost.publication_state == "published"
        )
    ):
        raise missing()
    if c.kind == "announcements" and (
        linked_news_id != c.context_id or body or keys or reply_to_id
    ):
        raise MessagingError(422, "Объявление содержит ссылку на исходную публикацию")
    if c.kind == "announcements" and await session.scalar(
        select(Message.id).where(
            Message.conversation_id == c.id,
            Message.linked_news_id == linked_news_id,
            Message.deleted_at.is_(None),
        )
    ):
        raise MessagingError(409, "Эта публикация уже размещена в разговоре")
    files = (
        list(
            await session.scalars(
                select(Attachment)
                .where(
                    Attachment.id.in_(keys),
                    Attachment.conversation_id == c.id,
                    Attachment.uploader_id == actor.id,
                    Attachment.message_id.is_(None),
                    Attachment.created_at >= now() - timedelta(hours=24),
                )
                .with_for_update()
            )
        )
        if keys
        else []
    )
    if len(files) != len(keys):
        raise MessagingError(409, "Вложение недоступно для отправки")
    await rate_limit(session, actor.id, "send", 90, 60)
    c.latest_seq += 1
    message = Message(
        conversation_id=c.id,
        seq=c.latest_seq,
        author_id=actor.id,
        client_message_id=client_message_id,
        body=body or None,
        request_digest=digest,
        reply_to_id=reply_to_id,
        linked_news_id=linked_news_id,
        created_at=now(),
    )
    session.add(message)
    await session.flush()
    for f in files:
        f.message_id = message.id
    for uid in mentions:
        session.add(Mention(message_id=message.id, user_id=uid))
    emit(session, c, "message", message.id)
    await session.flush()
    from services.messenger_notifications import enqueue

    await enqueue(session, c.id, message)
    return (await render(session, actor, [message], {c.id: m.since_seq}))[0]


async def change_message(
    session,
    actor,
    conversation_id,
    message_id,
    action,
    text=None,
    emoji=None,
    enabled=True,
    version=None,
):
    c, m = await access(session, actor, conversation_id, write=True)
    message = await session.scalar(
        select(Message)
        .where(
            Message.conversation_id == c.id, Message.id == message_id, Message.seq >= m.since_seq
        )
        .with_for_update()
    )
    if not message:
        raise missing()
    if message.deleted_at:
        if action == "delete" and message.author_id == actor.id:
            return (await render(session, actor, [message], {c.id: m.since_seq}))[0]
        raise missing()
    if action in {"edit", "delete"}:
        if message.author_id != actor.id or now() - message.created_at > timedelta(
            hours=int(os.getenv("MESSENGER_EDIT_HOURS", "24"))
        ):
            raise MessagingError(
                403, "Автор может изменить своё сообщение в течение разрешённого срока"
            )
        if version is not None and message.version != version:
            raise MessagingError(409, "Сообщение уже изменилось. Обновите его перед правкой")
        if action == "edit":
            body = (text or "").strip()
            if (
                not body
                or len(body) > config.MESSENGER_TEXT_LIMIT
                or c.kind == "announcements"
            ):
                raise MessagingError(422, "Проверьте текст сообщения")
            message.body, message.edited_at = body, now()
        else:
            message.body = message.linked_news_id = message.reply_to_id = None
            message.deleted_at = now()
            message.pinned = False
            for table in (Mention, Reaction):
                await session.execute(delete(table).where(table.message_id == message.id))
    elif action == "pin":
        if c.kind == "group" and m.role not in {"owner", "admin"}:
            raise MessagingError(403, "Закрепить сообщение может администратор группы")
        if c.kind in {"cell", "region"}:
            subject = Region if c.kind == "region" else UniversityCell
            leader = await session.scalar(
                select(subject.leader_user_id).where(subject.id == c.context_id)
            )
            if leader != actor.id:
                raise MessagingError(403, "Закрепить сообщение может руководитель")
        message.pinned = bool(enabled)
    elif action == "react":
        if emoji not in REACTIONS:
            raise MessagingError(422, "Выберите доступную реакцию")
        key = (message.id, actor.id, emoji)
        row = await session.get(Reaction, key)
        if not row and enabled:
            session.add(Reaction(message_id=message.id, user_id=actor.id, emoji=emoji))
        elif row and not enabled:
            await session.delete(row)
        else:
            return (await render(session, actor, [message], {c.id: m.since_seq}))[0]
    else:
        raise MessagingError(422, "Неизвестное действие")
    message.version += 1
    emit(session, c, action, message.id)
    await session.flush()
    return (await render(session, actor, [message], {c.id: m.since_seq}))[0]


async def advance(session, actor, conversation_id, cursor, *, seen):
    await writer(session)
    c, m = await access(session, actor, conversation_id)
    if cursor < 0 or cursor > c.latest_seq or (cursor and cursor < m.since_seq - 1):
        raise MessagingError(422, "Позиция вне доступной истории")
    if cursor > m.delivered_cursor or (seen and cursor > m.read_cursor):
        m.delivered_cursor = max(m.delivered_cursor, cursor)
        if seen:
            m.read_cursor = max(m.read_cursor, cursor)
        emit(session, c, "read" if seen else "delivery")
    return {"read_cursor": m.read_cursor, "delivered_cursor": m.delivered_cursor}


async def read(session, actor, conversation_id, cursor):
    return await advance(session, actor, conversation_id, cursor, seen=True)


async def delivered(session, actor, conversation_id, cursor):
    return await advance(session, actor, conversation_id, cursor, seen=False)


async def events(session, actor, conversation_id, after=0, limit=100):
    c, m = await access(session, actor, conversation_id)
    minimum = await session.scalar(
        select(func.min(Outbox.cursor)).where(Outbox.conversation_id == c.id)
    )
    if (
        after < m.since_event
        or after > c.cursor
        or (minimum is not None and after < minimum - 1)
        or (minimum is None and after < c.cursor)
    ):
        return {"events": [], "cursor": c.cursor, "reset": True}
    out = list(
        await session.scalars(
            select(Outbox)
            .where(Outbox.conversation_id == c.id, Outbox.cursor > after)
            .order_by(Outbox.cursor)
            .limit(page_size(limit))
        )
    )
    mids = {e.message_id for e in out if e.message_id}
    visible = (
        set(
            await session.scalars(
                select(Message.id).where(
                    Message.id.in_(mids),
                    Message.seq >= m.since_seq,
                    Message.conversation_id == c.id,
                )
            )
        )
        if mids
        else set()
    )
    return {
        "events": [
            {
                "cursor": e.cursor,
                "kind": e.kind,
                "message_id": e.message_id,
                "conversation_id": c.id,
            }
            for e in out
            if not e.message_id or e.message_id in visible
        ],
        "cursor": out[-1].cursor if out else c.cursor,
        "reset": False,
    }


async def prune_events(session):
    """Only transport invalidations expire; authoritative history and receipts remain."""
    cutoff = now() - timedelta(days=7)
    batch = select(Outbox.id).where(Outbox.created_at < cutoff).order_by(Outbox.id).limit(1000)
    result = await session.execute(delete(Outbox).where(Outbox.id.in_(batch)))
    return result.rowcount


def boundary(value, end):
    if value is None:
        return None
    if isinstance(value, str):
        try:
            value = (
                date.fromisoformat(value)
                if len(value) == 10
                else datetime.fromisoformat(value.replace("Z", "+00:00"))
            )
        except ValueError:
            raise MessagingError(422, "Укажите корректную дату") from None
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).replace(tzinfo=None) if value.tzinfo else value
    return datetime.combine(value, time.max if end else time.min)


async def search_scope(session, actor, conversation_id):
    await identity(session, actor)
    allowed = available_memberships(actor.id)
    if conversation_id is not None:
        await access(session, actor, conversation_id)
        allowed = allowed.where(Conversation.id == conversation_id)
    # A direct request in a pending state never exposes any messages.
    pending = select(Membership.conversation_id).where(Membership.state != "active")
    allowed = allowed.where(or_(Conversation.kind != "direct", ~Conversation.id.in_(pending)))
    scope = allowed.with_only_columns(
        Conversation.id.label("room_id"), Membership.since_seq
    ).subquery()
    visible = and_(Message.conversation_id == scope.c.room_id, Message.seq >= scope.c.since_seq)
    return scope, visible


async def search_authors(session, actor, conversation_id=None, after=0, limit=50):
    scope, visible = await search_scope(session, actor, conversation_id)
    written = select(Message.author_id).join(scope, visible).where(Message.deleted_at.is_(None))
    size = page_size(limit)
    rows = (await session.execute(
        select(User.id, User.full_name)
        .where(User.id > after, User.id.in_(written))
        .order_by(User.id)
        .limit(size + 1)
    )).all()
    return {
        "items": [{"id": uid, "name": name} for uid, name in rows[:size]],
        "next_after": rows[size - 1].id if len(rows) > size else None,
    }


async def readable_rooms(session, actor, ids):
    """Revalidate only rooms already referenced by this client's private state."""
    scope, _ = await search_scope(session, actor, None)
    return list(await session.scalars(select(scope.c.room_id).where(scope.c.room_id.in_(ids))))


async def first_message_of_day(session, actor, conversation_id, start, end):
    scope, visible = await search_scope(session, actor, conversation_id)
    if start.tzinfo is None or end.tzinfo is None:
        raise MessagingError(422, "Передайте границы дня с часовым поясом")
    start, end = boundary(start, False), boundary(end, False)
    if start >= end:
        raise MessagingError(422, "Проверьте границы выбранного дня")
    return await session.scalar(
        select(Message.id)
        .join(scope, visible)
        .where(Message.deleted_at.is_(None), Message.created_at >= start, Message.created_at < end)
        .order_by(Message.created_at, Message.seq)
        .limit(1)
    )


def search_highlights(text, needle):
    """Return original Unicode character ranges for a literal, casefolded search."""
    if not needle:
        return []
    folded = text.casefold()
    # A character such as ß can occupy two positions in the folded text.
    positions = None
    if len(folded) != len(text):
        positions = [index for index, char in enumerate(text) for _ in char.casefold()]
    ranges = []
    start = folded.find(needle)
    while start >= 0 and len(ranges) < SEARCH_HIGHLIGHT_LIMIT:
        end = start + len(needle)
        left, right = (positions[start], positions[end - 1] + 1) if positions else (start, end)
        if ranges and left <= ranges[-1][1]:
            ranges[-1][1] = right
        else:
            ranges.append([left, right])
        start = folded.find(needle, end)
    return ranges


async def search(
    session,
    actor,
    q="",
    conversation_id=None,
    author_id=None,
    start=None,
    end=None,
    files=False,
    before=None,
    limit=30,
):
    scope, visible = await search_scope(session, actor, conversation_id)
    needle = (q or "").strip().casefold()
    if len(needle) > 200:
        raise MessagingError(422, "Слишком длинный запрос")
    query = (
        select(Message.id, Message.body).join(scope, visible).where(Message.deleted_at.is_(None))
    )
    if before is not None:
        query = query.where(Message.id < before)
    if author_id is not None:
        query = query.where(Message.author_id == author_id)
    if start is not None:
        query = query.where(Message.created_at >= boundary(start, False))
    if end is not None:
        query = query.where(Message.created_at <= boundary(end, True))
    if files:
        query = query.where(
            Message.id.in_(select(Attachment.message_id).where(Attachment.message_id.is_not(None)))
        )
    size = page_size(limit)
    rows = await session.stream(query.order_by(Message.id.desc()).execution_options(yield_per=75))
    found = []
    try:
        async for mid, body in rows:
            if not needle or needle in (body or "").casefold():
                found.append(mid)
                if len(found) > size:
                    break
    finally:
        await rows.close()
    page = await session.execute(
        select(Message, scope.c.since_seq)
        .join(scope, visible)
        .where(Message.id.in_(found[:size]), Message.deleted_at.is_(None))
        .order_by(Message.id.desc())
    )
    matches = page.all()
    floors = {row.conversation_id: floor for row, floor in matches}
    items = await render(session, actor, [row for row, _ in matches], floors)
    if needle:
        for item in items:
            item["match_ranges"] = search_highlights(item["text"], needle)
        # A concurrent edit can remove the match between scanning and rendering.
        items = [item for item in items if item["match_ranges"]]
    return {
        "items": items,
        "next_before": found[size - 1] if len(found) > size else None,
    }


async def report(session, actor, conversation_id, message_id, reason=""):
    await writer(session)
    message = await visible_message(session, actor, conversation_id, message_id)
    if len(reason or "") > 1000:
        raise MessagingError(422, "Сократите причину жалобы до 1000 символов")
    row = await session.scalar(
        select(Report.id).where(Report.reporter_id == actor.id, Report.message_id == message_id)
    )
    if row:
        return {"id": row}
    await rate_limit(session, actor.id, "report", 10, 3600)
    complaint = Report(
        reporter_id=actor.id,
        message_id=message.id,
        reason=(reason or "").strip(),
        excerpt=(message.body or "")[:2000],
        created_at=now(),
    )
    session.add(complaint)
    await session.flush()
    return {"id": complaint.id}

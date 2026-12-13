"""Telegram is an optional projection of committed messages, never their transport."""

import asyncio
import logging
import uuid
from datetime import timedelta

from sqlalchemy import and_, case, exists, func, or_, select, update

import config
from database.db import async_session
from database.messaging_models import (
    MessagingDelivery as Delivery,
    MessagingMembership as Membership,
    MessagingMention as Mention,
    MessagingMessage as Message,
)
from database.models import User
from services.messaging.access import (
    MessagingError,
    now,
    visible_message,
    available_memberships,
    identity,
    peer_blocked,
    writer,
)

log = logging.getLogger(__name__)
MAX_ATTEMPTS = 5
INAPP_WINDOW = timedelta(minutes=10)


async def enqueue(session, conversation_id, message):
    """Only invoked for a newly inserted message, inside its original transaction."""
    mentioned = select(Mention.user_id).where(Mention.message_id == message.id)
    recipients = await session.execute(
        select(Membership.user_id, User.telegram_id.is_not(None))
        .join(User, User.id == Membership.user_id)
        .where(
            Membership.conversation_id == conversation_id,
            Membership.state == "active",
            Membership.user_id != message.author_id,
            Membership.since_seq <= message.seq,
            User.is_active.is_(True),
            or_(
                Membership.notify_mode == "all",
                and_(Membership.notify_mode == "mentions", Membership.user_id.in_(mentioned)),
            ),
        )
    )
    for uid, has_telegram in recipients:
        for channel in ("inapp", "telegram") if has_telegram else ("inapp",):
            session.add(
                Delivery(
                    message_id=message.id,
                    user_id=uid,
                    channel=channel,
                    state="pending",
                    available_at=now(),
                    attempts=0,
                )
            )


def _due(moment):
    return and_(
        Delivery.channel == "telegram",
        Delivery.state.in_(["pending", "leased"]),
        Delivery.available_at <= moment,
    )


async def claim(session):
    moment = now()
    due = _due(moment)
    job = await session.scalar(
        select(Delivery.id).where(due).order_by(Delivery.available_at, Delivery.id).limit(1)
    )
    if job is None:
        return None
    token = uuid.uuid4().hex
    result = await session.execute(
        update(Delivery)
        .where(Delivery.id == job, due)
        .values(
            state="leased",
            attempts=Delivery.attempts + 1,
            lease=token,
            available_at=moment + timedelta(seconds=90),
        )
    )
    await session.commit()
    return (job, token) if result.rowcount else None


def _quiet_until(m, moment):
    start, end = m.quiet_from, m.quiet_to
    if start is None or end is None or start == end:
        return None
    active = (
        start <= moment.hour < end if start < end else moment.hour >= start or moment.hour < end
    )
    if active:
        return moment.replace(hour=end, minute=0, second=0, microsecond=0) + timedelta(
            days=int(moment.hour >= end)
        )


def _inbox_query(user_id, moment):
    from database.messaging_models import MessagingConversation as Conversation

    pending = select(Membership.conversation_id).where(Membership.state != "active")
    scope = (
        available_memberships(user_id)
        .where(
            Membership.archived.is_(False),
            or_(
                Membership.hidden_until_seq.is_(None),
                Membership.hidden_until_seq < Conversation.latest_seq,
            ),
            or_(Conversation.kind != "direct", ~Conversation.id.in_(pending)),
        )
        .with_only_columns(
            Conversation.id,
            Conversation.latest_seq,
            Membership.notify_mode,
            Membership.sound,
            Membership.quiet_from,
            Membership.quiet_to,
            or_(Membership.preview.is_(True), Membership.preview_only == "notification").label(
                "preview"
            ),
            Membership.read_cursor,
            Membership.since_seq,
        )
        .subquery()
    )
    s = scope.c
    mention = exists(
        select(1)
        .select_from(Mention)
        .where(Mention.message_id == Message.id, Mention.user_id == user_id)
    )
    eligible = and_(
        ~peer_blocked(user_id, Message.author_id),
        or_(s.notify_mode == "all", and_(s.notify_mode == "mentions", mention)),
    )
    query = (
        select(scope)
        .select_from(scope)
        .outerjoin(
            Message,
            and_(
                Message.conversation_id == s.id,
                Message.seq > s.read_cursor,
                Message.seq >= s.since_seq,
                Message.deleted_at.is_(None),
                Message.author_id != user_id,
            ),
        )
        .outerjoin(
            Delivery,
            and_(
                Delivery.message_id == Message.id,
                Delivery.user_id == user_id,
                Delivery.channel == "inapp",
                Delivery.state == "pending",
                Delivery.available_at.between(moment - INAPP_WINDOW, moment),
            ),
        )
    )
    return scope, query, eligible


async def _inbox_summary(session, scope, query, eligible, moment):
    pending = and_(eligible, Delivery.id.is_not(None))
    rows = (
        await session.execute(
            query.add_columns(
                func.count(Message.id).label("unread"),
                func.count(case((eligible, Message.id))).label("notify_unread"),
                func.max(case((pending, Message.seq))).label("notify_seq"),
                func.max(case((pending, Message.id))).label("last_id"),
            ).group_by(*scope.c)
        )
    ).all()
    # Only authorized, explicitly opted-in previews are ever decrypted.
    preview_ids = [
        r.last_id for r in rows if r.preview and r.last_id and not _quiet_until(r, moment)
    ]
    previews = (
        dict(
            (
                await session.execute(
                    query.with_only_columns(Message.id, Message.body).where(
                        Message.id.in_(preview_ids), scope.c.preview.is_(True), pending
                    )
                )
            ).all()
        )
        if preview_ids
        else {}
    )
    items = []
    for r in rows:
        quiet = _quiet_until(r, moment)
        items.append(
            {
                "id": r.id,
                "unread": r.unread,
                "latest_seq": r.latest_seq,
                "notify_mode": r.notify_mode,
                "notify_unread": 0 if quiet else r.notify_unread,
                "pending_inapp": r.notify_seq is not None and not quiet,
                "notify_seq": 0 if quiet else r.notify_seq or 0,
                "preview": (previews.get(r.last_id) or "")[:160] if not quiet else "",
                "sound": r.sound,
                "quiet_from": r.quiet_from,
                "quiet_to": r.quiet_to,
            }
        )
    return {"unread": sum(i["unread"] for i in items), "items": items}


async def inbox_summary(session, actor):
    await identity(session, actor)
    moment = now()
    return await _inbox_summary(session, *_inbox_query(actor.id, moment), moment)


async def claim_inapp(session, actor):
    """At-most-once transient toast across devices. The unread count survives a lost ACK."""
    await writer(session)
    await identity(session, actor)
    moment = now()
    scope, query, eligible = _inbox_query(actor.id, moment)
    rows = (await _inbox_summary(session, scope, query, eligible, moment))["items"]
    result = []
    for row in rows:
        if not row["pending_inapp"]:
            continue
        matching = (
            query.with_only_columns(Delivery.id)
            .where(scope.c.id == row["id"], Message.seq <= row["notify_seq"], eligible)
            .correlate(None)
        )
        taken = await session.execute(
            update(Delivery)
            .where(Delivery.id.in_(matching), Delivery.state == "pending")
            .values(state="sent", available_at=moment)
            .execution_options(synchronize_session=False)
        )
        if taken.rowcount:
            result.append(
                {
                    "conversation_id": row["id"],
                    "notify_seq": row["notify_seq"],
                    "preview": row["preview"],
                    "sound": row["sound"],
                    "count": taken.rowcount,
                }
            )
        if len(result) >= 10:
            break
    return {"items": result}


async def _destination(session, d):
    actor = await session.get(User, d.user_id)
    message = await session.get(Message, d.message_id)
    if not actor or not actor.is_active or not actor.telegram_id or not message:
        return None, None, None
    try:
        await visible_message(session, actor, message.conversation_id, message.id)
    except MessagingError:
        return None, None, None
    member = await session.get(Membership, (message.conversation_id, actor.id))
    if (
        not member
        or member.archived
        or (member.hidden_until_seq is not None and message.seq <= member.hidden_until_seq)
        or member.read_cursor >= message.seq
        or member.notify_mode == "off"
    ):
        return None, None, None
    if member.notify_mode == "mentions" and not await session.get(Mention, (message.id, actor.id)):
        return None, None, None
    if await session.scalar(select(peer_blocked(actor.id, message.author_id))):
        return None, None, None
    text = "Новое сообщение в личном кабинете."
    if (member.preview or member.preview_only == "notification") and message.body:
        text += "\n" + message.body[:180]
    return actor.telegram_id, text, _quiet_until(member, now())


async def deliver(claimed, *, provider=None):
    job, token = claimed
    async with async_session() as session:
        d = await session.get(Delivery, job)
        if not d or d.lease != token or d.state != "leased":
            return
        destination, text, resume_at = await _destination(session, d)
        attempt = d.attempts
    moment = now()
    values = {"lease": None, "available_at": moment}
    if destination is None:
        values["state"] = "suppressed"
    elif resume_at:
        values.update(state="pending", available_at=resume_at, attempts=attempt - 1)
    else:
        if provider is None:
            from utils.notify import notify_telegram

            provider = notify_telegram
        try:
            sent = await asyncio.wait_for(
                provider(destination, text, retries=0, parse_mode=None), timeout=18
            )
        except (OSError, TimeoutError):
            sent = False
        if sent:
            values["state"] = "sent"
        elif attempt >= MAX_ATTEMPTS:
            values["state"] = "dead"
            log.warning("messenger delivery exhausted job=%d attempts=%d", job, attempt)
        else:
            values.update(
                state="pending", available_at=moment + timedelta(seconds=min(3600, 30 * 2**attempt))
            )
    async with async_session() as session:
        await session.execute(
            update(Delivery).where(Delivery.id == job, Delivery.lease == token).values(**values)
        )
        await session.commit()


async def metrics(session):
    rows = (
        await session.execute(
            select(Delivery.state, func.count(), func.min(Delivery.available_at))
            .where(Delivery.channel == "telegram")
            .group_by(Delivery.state)
        )
    ).all()
    return {
        state: {
            "count": total,
            "overdue_seconds": max(0, int((now() - oldest).total_seconds()))
            if state in ("pending", "leased")
            else 0,
        }
        for state, total, oldest in rows
    }


async def run():
    from services.messenger_media import purge
    from services.messaging.messages import prune_events

    last_cleanup = None
    while True:
        try:
            if not last_cleanup or now() - last_cleanup >= timedelta(minutes=15):
                async with async_session() as session:
                    from sqlalchemy import delete

                    await session.execute(
                        delete(Delivery).where(
                            Delivery.channel == "inapp",
                            Delivery.available_at < now() - timedelta(days=1),
                        )
                    )
                    await prune_events(session)
                    await session.commit()
                    await purge(session)
                last_cleanup = now()
            # A local audit must never contact real people even if the machine has bot credentials.
            if config.IS_PRODUCTION and config.MESSENGER_ENABLED:
                async with async_session() as session:
                    job = await claim(session)
                if job:
                    await deliver(job)
                    continue
        except Exception as exc:
            # SQL and provider exceptions can carry private values; emit class only.
            log.error("messenger worker failure type=%s", type(exc).__name__)
        await asyncio.sleep(4 if config.IS_PRODUCTION else 60)

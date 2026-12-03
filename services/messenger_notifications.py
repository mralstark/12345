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


async def inbox_summary(session, actor):
    from database.messaging_models import MessagingConversation as Conversation

    await identity(session, actor)
    pending = select(Membership.conversation_id).where(Membership.state != "active")
    scope = (
        available_memberships(actor.id)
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
            Membership.preview,
            Membership.read_cursor,
            Membership.since_seq,
        )
        .subquery()
    )
    s = scope.c
    mention = exists(
        select(1)
        .select_from(Mention)
        .where(Mention.message_id == Message.id, Mention.user_id == actor.id)
    )
    eligible = and_(
        ~peer_blocked(actor.id, Message.author_id),
        or_(s.notify_mode == "all", and_(s.notify_mode == "mentions", mention)),
    )
    rows = (
        await session.execute(
            select(
                scope,
                func.count(Message.id).label("unread"),
                func.count(case((eligible, Message.id))).label("notify_unread"),
                func.max(case((eligible, Message.seq))).label("notify_seq"),
                func.max(case((eligible, Message.id))).label("last_id"),
            )
            .outerjoin(
                Message,
                and_(
                    Message.conversation_id == s.id,
                    Message.seq > s.read_cursor,
                    Message.seq >= s.since_seq,
                    Message.deleted_at.is_(None),
                    Message.author_id != actor.id,
                ),
            )
            .group_by(*scope.c)
        )
    ).all()
    moment = now()
    # Only authorized, explicitly opted-in previews are ever decrypted.
    preview_ids = [
        r.last_id for r in rows if r.preview and r.last_id and not _quiet_until(r, moment)
    ]
    previews = (
        dict(
            (
                await session.execute(
                    select(Message.id, Message.body)
                    .join(scope, Message.conversation_id == s.id)
                    .where(
                        Message.id.in_(preview_ids),
                        Message.deleted_at.is_(None),
                        s.preview.is_(True),
                        Message.seq >= s.since_seq,
                        Message.seq > s.read_cursor,
                        eligible,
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
                "notify_seq": 0 if quiet else r.notify_seq or 0,
                "preview": (previews.get(r.last_id) or "")[:160] if not quiet else "",
                "sound": r.sound,
                "quiet_from": r.quiet_from,
                "quiet_to": r.quiet_to,
            }
        )
    return {"unread": sum(i["unread"] for i in items), "items": items}


async def claim_inapp(session, actor):
    """At-most-once transient toast across devices. The unread count survives a lost ACK."""
    await writer(session)
    rows = (await inbox_summary(session, actor))["items"]
    result = []
    cutoff = now() - timedelta(minutes=10)
    for row in rows:
        if not row["notify_unread"] or not row["notify_seq"]:
            continue
        matching = select(Message.id).where(
            Message.conversation_id == row["id"], Message.seq <= row["notify_seq"]
        )
        taken = await session.execute(
            update(Delivery)
            .where(
                Delivery.channel == "inapp",
                Delivery.user_id == actor.id,
                Delivery.state == "pending",
                Delivery.available_at >= cutoff,
                Delivery.message_id.in_(matching),
            )
            .values(state="sent", available_at=now())
        )
        if taken.rowcount:
            result.append(
                {
                    "conversation_id": row["id"],
                    "notify_seq": row["notify_seq"],
                    "preview": row["preview"],
                    "sound": row["sound"],
                    "count": min(taken.rowcount, row["notify_unread"]),
                }
            )
        if len(result) >= 10:
            break
    return {"items": result}
    return None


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
    if member.preview and message.body:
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

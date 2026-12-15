"""Durable reservations for scheduled Telegram notifications.

The worker never needs an open database transaction during provider I/O.
A crashed lease can be reclaimed until dispatch starts. Once dispatch may
have happened, an absent acknowledgement must not cause another send.
"""
import asyncio
import hashlib
from itertools import batched
import logging
import secrets
import time

from aiogram.exceptions import TelegramNetworkError, TelegramServerError
from sqlalchemy import and_, delete, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from database.db import async_session
from database.models import ReminderDelivery as Delivery

LEASE_SECONDS = 90
SEND_TIMEOUT_SECONDS = 18
logger = logging.getLogger(__name__)


def delivery_key(category, *source):
    """Only site-internal numeric references and current schedule/version."""
    return hashlib.sha256("|".join(map(str, (category, *source))).encode()).hexdigest()


def _now():
    return int(time.time())


async def schedule(kind, keys):
    """Record all due work before processing the first slow recipient."""
    now = _now()
    async with async_session.begin() as session:
        insert = sqlite_insert if session.get_bind().dialect.name == "sqlite" else pg_insert
        for batch in batched(sorted(keys), 100):
            statement = insert(Delivery).values([
                dict(delivery_key=key, kind=kind, created_at=now, last_seen=now,
                     state="pending", lease="", lease_until=0)
                for key in batch
            ]).on_conflict_do_update(
                index_elements=[Delivery.delivery_key], set_={"last_seen": now},
            )
            await session.execute(statement)

        # A committed send intent may have reached Telegram. Never take it
        # over on expiry, even if a previous worker has disappeared.
        await session.execute(update(Delivery).where(
            Delivery.kind == kind, Delivery.state == "sending", Delivery.lease_until <= now,
        ).values(state="unknown"))

        # Only a successful scan of this category may age out obsolete work.
        # Due jobs were refreshed above, so a long process outage cannot
        # remove their quarantine. Completed jobs need no indefinite alarm.
        await session.execute(delete(Delivery).where(
            Delivery.kind == kind, Delivery.last_seen < now - 3600,
            or_(Delivery.state.in_(("pending", "failed")),
                and_(Delivery.state == "leased", Delivery.lease_until <= now)),
        ))
        await session.execute(delete(Delivery).where(
            Delivery.kind == kind, Delivery.state == "unknown", Delivery.last_seen < now - 2 * 86400,
        ))


async def claim(key):
    now = _now()
    token = secrets.token_hex(16)
    async with async_session.begin() as session:
        return await session.scalar(update(Delivery).where(
            Delivery.delivery_key == key,
            or_(Delivery.state.in_(("pending", "failed")),
                and_(Delivery.state == "leased", Delivery.lease_until <= now)),
        ).values(state="leased", lease=token, lease_until=now + LEASE_SECONDS).returning(Delivery.lease))


async def deliver(key, prepare, confirm, send):
    """prepare and confirm run in short transactions, send runs in neither."""
    token = await claim(key)
    if token is None:
        return False

    owned = (Delivery.delivery_key == key, Delivery.lease == token)
    async with async_session.begin() as session:
        now = _now()
        # The token comparison fences callers that resume after reassignment.
        started = await session.scalar(update(Delivery).where(
            *owned, Delivery.state == "leased", Delivery.lease_until > now,
        ).values(state="sending", lease_until=now + LEASE_SECONDS).returning(Delivery.lease))
        if not started:
            return False
        message = await prepare(session)
        if message is None:
            await session.execute(delete(Delivery).where(*owned))
            return False

    try:
        receipt = await asyncio.wait_for(send(*message), timeout=SEND_TIMEOUT_SECONDS)
    except (TelegramNetworkError, TelegramServerError, OSError, TimeoutError):
        await _unknown(owned)
        return False
    except (asyncio.CancelledError, Exception):
        # Even if this short update fails, sending is not reclaimable.
        await _unknown(owned)
        raise

    async with async_session.begin() as session:
        if not receipt:
            # A definite provider rejection can be retried on a later pass.
            await session.execute(update(Delivery).where(*owned).values(state="failed"))
            return False
        finished = await session.scalar(delete(Delivery).where(*owned).returning(Delivery.lease))
        if not finished:
            return False
        # Preserve the old marker format, atomically removing the reservation.
        await confirm(session)
    return True


async def _unknown(owned):
    async with async_session.begin() as session:
        await session.execute(update(Delivery).where(*owned).values(state="unknown"))
    logger.warning("reminder-delivery-unknown")


async def reminder_metrics(session):
    """Read-only aggregate. Never expose job keys or Telegram identifiers."""
    now = _now()
    result = dict(pending=0, oldest_pending_seconds=0, unknown=0, expired=0, failed=0)
    expired = Delivery.lease_until <= now
    rows = await session.execute(
        select(Delivery.state, expired, func.count(), func.min(Delivery.created_at))
        .group_by(Delivery.state, expired)
    )
    for state, stale, count, oldest in rows:
        if state == "unknown" or (state == "sending" and stale):
            result["unknown"] += count
            continue
        result["pending"] += count
        result["oldest_pending_seconds"] = max(result["oldest_pending_seconds"], now - oldest)
        if state == "leased" and stale:
            result["expired"] += count
        if state == "failed":
            result["failed"] += count
    return result

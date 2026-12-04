"""Short-lived hints for the single API process; durable history stays in the DB."""

import asyncio
from collections import Counter, OrderedDict, defaultdict
from contextlib import contextmanager
from time import monotonic

from fastapi import HTTPException
from sqlalchemy import select

from database.messaging_models import MessagingBlock as Block
from database.models import User
from services.messaging.access import access, MessagingError

_signals = defaultdict(set)
_watchers = Counter()
_presence = OrderedDict()


@contextmanager
def watch(cid, uid):
    if _watchers[uid] >= 3 or sum(_watchers.values()) >= 80:
        raise HTTPException(429, "Слишком много открытых подписок", headers={"Retry-After": "3"})
    event = asyncio.Event()
    _watchers[uid] += 1
    _signals[cid].add(event)
    try:
        yield event
    finally:
        _signals[cid].discard(event)
        if not _signals[cid]:
            _signals.pop(cid)
        _watchers[uid] -= 1
        if not _watchers[uid]:
            _watchers.pop(uid)


def wake(cid):
    for event in _signals.get(cid, ()):
        event.set()


def touch(cid, uid, typing):
    key = (cid, uid)
    _presence[key] = (monotonic() + 26, monotonic() + 5 if typing else 0)
    _presence.move_to_end(key)
    while len(_presence) > 4000:
        _presence.popitem(last=False)


async def peers(session, actor, cid):
    await access(session, actor, cid)
    moment = monotonic()
    # Check live grants on output so exclusion, block or deactivation beats the TTL.
    candidates = [
        (uid, ticks)
        for (room, uid), ticks in reversed(_presence.items())
        if room == cid and uid != actor.id and ticks[0] > moment
    ][:40]
    if not candidates:
        return []
    blocked = set(await session.scalars(select(Block.owner_id).where(Block.user_id == actor.id)))
    blocked.update(await session.scalars(select(Block.user_id).where(Block.owner_id == actor.id)))
    users = {
        u.id: u
        for u in await session.scalars(
            select(User).where(User.id.in_([u for u, _ in candidates]), User.is_active.is_(True))
        )
    }
    out = []
    for uid, (_, typing_until) in candidates:
        if uid in blocked or uid not in users:
            continue
        try:
            await access(session, users[uid], cid)
        except MessagingError:
            continue
        out.append({"id": uid, "typing": typing_until > moment})
    return out

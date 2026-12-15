"""Bounded ordering over encrypted member names; no plaintext index or cursor."""
import heapq
import hmac
import json
from itertools import chain

from database.models import Member
from utils.data_crypto import keyring


class RosterChanged(ValueError):
    """The selected filters, the permitted scope or the anchor have changed."""


def _position(row):
    return row.full_name.casefold(), row.id


def _cursor(scope, row):
    key, keys = keyring()
    data = json.dumps([*scope, *_position(row)], ensure_ascii=False, separators=(",", ":"))
    signature = hmac.digest(keys[key], b"member-page-v1\x00" + data.encode(), "sha256")
    return f"{row.id}.{signature.hex()}"


async def member_page(session, stmt, needle, limit, *, after=None, scope=(), by_id=False):
    """The query projects just the name, id and any caller-required picker fields.

    Only the server can decrypt a name. Reduce each batch to the first limit+1
    candidates, keeping the alphabetic order and a stable id for namesakes.
    """
    anchor = None
    if after:
        member_id = int(after.partition(".")[0])
        if member_id > 2**63 - 1:
            raise RosterChanged()
        row = (await session.execute(stmt.where(Member.id == member_id))).one_or_none()
        if row is None or not hmac.compare_digest(_cursor(scope, row), after):
            raise RosterChanged()
        anchor = _position(row)

    # Selectors need all names, but never the full cards. Let the client order
    # those options after collecting the bounded id ranges, avoiding N scans.
    if by_id:
        if anchor:
            stmt = stmt.where(Member.id > anchor[1])
        rows = (await session.execute(stmt.order_by(Member.id).limit(limit + 1))).all()
        return rows[:limit], _cursor(scope, rows[limit - 1]) if len(rows) > limit else None

    matches = []
    result = await session.stream(stmt.execution_options(yield_per=256))
    try:
        async for batch in result.partitions(256):
            candidates = (
                row for row in batch
                if (not needle or needle in row.full_name.casefold().replace("ё", "е"))
                and (anchor is None or _position(row) > anchor)
            )
            matches = heapq.nsmallest(limit + 1, chain(matches, candidates), key=_position)
    finally:
        await result.close()
    cursor = _cursor(scope, matches[limit - 1]) if len(matches) > limit else None
    return matches[:limit], cursor

"""Shared controls for event writes and personal assignments."""

import hashlib
import hmac
import json

from fastapi import HTTPException
from sqlalchemy import select, text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import Event, EventCreateReceipt, EventTask, EventTaskAssignee, Region, User
from utils.access import actor_cell, require_edit, require_same_cell
from utils.data_crypto import keyring


async def reserve_event_write(session: AsyncSession) -> None:
    if session.get_bind().dialect.name == "sqlite":
        try:
            await session.execute(text("BEGIN IMMEDIATE"))
        except OperationalError:
            await session.rollback()
            raise HTTPException(409, "Мероприятие изменяется. Повторите запрос.") from None


async def claim_event_creation(
    session: AsyncSession, author_id: int, request_key: str, payload: dict,
) -> tuple[str, Event | None]:
    """Reserve an author-scoped key in the caller's transaction or recover its event."""
    ref = hashlib.sha256(f"{author_id}:{request_key}".encode()).hexdigest()
    active, keys = keyring()
    # Bind the original validated form without storing a second copy of its text.
    message = json.dumps([ref, payload], sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()

    def signature(key_id: str) -> str:
        signing_key = hmac.digest(keys[key_id], b"events.create.request.v1", "sha256")
        return key_id + ":" + hmac.new(signing_key, message, hashlib.sha256).hexdigest()

    insert = sqlite_insert if session.get_bind().dialect.name == "sqlite" else pg_insert
    claim = (
        insert(EventCreateReceipt).values(request_ref=ref, signature=signature(active))
        .on_conflict_do_nothing(index_elements=["request_ref"])
        .returning(EventCreateReceipt.request_ref)
    )
    if await session.scalar(claim) is not None:
        return ref, None

    # The insert may have waited for a concurrent request to commit. Re-evaluate
    # rights before returning any result, including after a change of role.
    author = await session.get(User, author_id, populate_existing=True)
    if author is None or not author.is_active:
        raise HTTPException(403, "Доступ закрыт")
    await require_edit(session, author, payload["region_id"])
    receipt = await session.get(EventCreateReceipt, ref)
    key_id = receipt.signature.partition(":")[0]
    if key_id not in keys or not hmac.compare_digest(receipt.signature, signature(key_id)):
        raise HTTPException(409, "Этот запрос уже использован для другого мероприятия. Проверьте календарь")
    existing = await session.scalar(select(Event).where(Event.create_request_ref == ref).with_for_update())
    if existing is None:
        raise HTTPException(410, "Ранее созданное мероприятие удалено")
    cell = await actor_cell(session, author)
    require_same_cell(cell, existing.cell_id)
    expected_cell = cell.id if cell is not None else payload["cell_id"]
    if (existing.region_id, existing.cell_id) != (payload["region_id"], expected_cell):
        raise HTTPException(409, "Область мероприятия изменилась. Обновите календарь")
    return ref, existing


def active_event_assignment_scope():
    return (
        select(1)
        .select_from(EventTask)
        .join(Event, Event.id == EventTask.event_id)
        .join(Region, Region.id == Event.region_id)
        .where(EventTask.id == EventTaskAssignee.task_id, Region.is_active.is_(True))
        .correlate(EventTaskAssignee)
        .exists()
    )

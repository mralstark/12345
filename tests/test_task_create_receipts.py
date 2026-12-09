import asyncio
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from sqlalchemy import delete, func, select, text
from sqlalchemy.ext.asyncio import create_async_engine

import config
from api.idempotency import IdempotencyStore
from database.messaging_models import MessagingOutbox
from database.models import CoordinatorRegion, Task, TaskCreateReceipt
from scripts import migrate_task_create_receipts
from services import tasks
from tests.conftest import login


def _submission(world):
    login(world["coordinator"])
    return (
        {"to_user_id": world["leader_moscow"].id, "title": "Проверить программу", "text": "Материалы встречи"},
        {"Idempotency-Key": str(uuid4())},
    )


@pytest.mark.parametrize("messenger_enabled", [False, True])
async def test_concurrent_retries_have_one_task_and_one_notification(
    client, world, session, monkeypatch, messenger_enabled,
):
    monkeypatch.setattr(config, "MESSENGER_ENABLED", messenger_enabled)
    deliver = AsyncMock()
    monkeypatch.setattr(tasks, "notify_telegram", deliver)
    data, headers = _submission(world)

    first, repeat = await asyncio.gather(
        client.post("/api/tasks", json=data, headers=headers),
        client.post("/api/tasks", json=data, headers=headers),
    )

    assert first.status_code == repeat.status_code == 200
    assert first.json()["id"] == repeat.json()["id"]
    assert await session.scalar(select(func.count()).select_from(Task)) == 1
    assert await session.scalar(select(func.count()).select_from(TaskCreateReceipt)) == 1
    events = select(func.count()).select_from(MessagingOutbox).where(MessagingOutbox.kind == "task.created")
    assert await session.scalar(events) == int(messenger_enabled)
    deliver.assert_awaited_once()


async def test_repeat_survives_cache_restart_and_does_not_restore_removed_task(client, world, session, monkeypatch):
    from api import main

    data, headers = _submission(world)
    created = await client.post("/api/tasks", json=data, headers=headers)
    assert created.status_code == 200
    task_id = created.json()["id"]

    monkeypatch.setattr(main, "idempotency_store", IdempotencyStore())
    normalized = {**data, "title": " " + data["title"] + " ", "text": data["text"] + " "}
    repeat = await client.post("/api/tasks", json=normalized, headers=headers)
    assert repeat.status_code == 200
    assert repeat.json()["id"] == task_id
    changed = await client.post("/api/tasks", json={**data, "title": "Другая задача"}, headers=headers)
    assert changed.status_code == 409

    assert (await client.delete(f"/api/tasks/{task_id}")).status_code == 200
    retired = await client.post("/api/tasks", json=data, headers=headers)
    assert retired.status_code == 410
    assert await session.scalar(select(func.count()).select_from(Task)) == 0
    receipt = (await session.execute(text("SELECT request_ref, signature FROM task_create_receipts"))).one()
    assert headers["Idempotency-Key"] not in str(receipt)
    assert data["text"] not in str(receipt)


async def test_replay_checks_current_management_scope_and_is_scoped_to_author(client, world, session):
    data, headers = _submission(world)
    first = await client.post("/api/tasks", json=data, headers=headers)
    assert first.status_code == 200
    assert (await client.post("/api/tasks?personal=true", json=data, headers=headers)).status_code == 403

    await session.execute(delete(CoordinatorRegion).where(CoordinatorRegion.coordinator_user_id == world["coordinator"].id))
    await session.commit()
    assert (await client.post("/api/tasks", json=data, headers=headers)).status_code == 403
    assert await session.scalar(select(func.count()).select_from(Task)) == 1

    # A different authorized author may submit the same intent key independently.
    login(world["superuser"])
    independent = await client.post("/api/tasks", json=data, headers=headers)
    assert independent.status_code == 200
    assert independent.json()["id"] != first.json()["id"]


async def test_failed_task_transaction_leaves_key_available(client, world, session, monkeypatch):
    monkeypatch.setattr(config, "MESSENGER_ENABLED", True)
    data, headers = _submission(world)

    with monkeypatch.context() as local:
        local.setattr(tasks, "task_event", AsyncMock(side_effect=RuntimeError("test transaction failure")))
        with pytest.raises(RuntimeError, match="test transaction failure"):
            await client.post("/api/tasks", json=data, headers=headers)

    assert await session.scalar(select(func.count()).select_from(Task)) == 0
    assert await session.scalar(select(func.count()).select_from(TaskCreateReceipt)) == 0
    assert (await client.post("/api/tasks", json=data, headers=headers)).status_code == 200


async def test_unkeyed_clients_can_create_distinct_tasks(client, world):
    data, _ = _submission(world)
    first = await client.post("/api/tasks", json=data)
    second = await client.post("/api/tasks", json=data)
    assert first.status_code == second.status_code == 200
    assert first.json()["id"] != second.json()["id"]
    assert (await client.post("/api/tasks", json=data, headers={"Idempotency-Key": "bad"})).status_code == 400


async def test_task_creation_receipt_migration_preserves_existing_rows(tmp_path, monkeypatch):
    old = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path / 'old.db').as_posix()}")
    monkeypatch.setattr(migrate_task_create_receipts, "engine", old)
    try:
        async with old.begin() as conn:
            await conn.execute(text("CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL)"))
            await conn.execute(text("INSERT INTO tasks (id, title) VALUES (1, 'existing')"))
        await migrate_task_create_receipts.migrate()
        await migrate_task_create_receipts.migrate()
        async with old.begin() as conn:
            await conn.execute(text("INSERT INTO tasks (id, title) VALUES (2, 'old release write')"))
            rows = (await conn.execute(text("SELECT id, title, create_request_ref FROM tasks ORDER BY id"))).all()
            assert rows == [(1, "existing", None), (2, "old release write", None)]
            indexes = (await conn.execute(text("PRAGMA index_list('tasks')"))).all()
            assert any(row.name == "ix_tasks_create_request_ref" and row[2] == 1 for row in indexes)
            assert (await conn.execute(text("SELECT count(*) FROM task_create_receipts"))).scalar_one() == 0
    finally:
        await old.dispose()

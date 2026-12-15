"""Creation, replay and additive upgrade of event receipts."""
import asyncio
from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import create_async_engine

from api import main
from api.idempotency import IdempotencyStore
from api.routers import events
from database.models import Event, EventCreateReceipt, Region
from scripts import migrate_event_create_receipts
from tests.conftest import login
from utils.tz import today


def submission(world):
    login(world["leader_moscow"])
    start = today() + timedelta(days=1)
    return {
        "region_id": world["moscow"].id,
        "title": "Семинар проверки",
        "description": "Учебная программа",
        "date": start.isoformat(),
        "is_recurring": True,
        "recurrence_rule": "weekly",
        "recurrence_until": (start + timedelta(days=14)).isoformat(),
    }, {"Idempotency-Key": str(uuid4())}


async def test_concurrent_event_creation_and_replay_after_cache_restart(client, world, session, monkeypatch):
    body, headers = submission(world)
    first, duplicate = await asyncio.gather(*(
        client.post("/api/events", json=body, headers=headers) for _ in range(2)
    ))
    assert first.status_code == duplicate.status_code == 200
    assert first.json() == duplicate.json()
    event_id = first.json()["id"]
    # A process-local cache must not silently replay a different payload.
    changed = await client.post("/api/events", json={**body, "title": "Ещё встреча"}, headers=headers)
    assert changed.status_code == 409
    monkeypatch.setattr(main, "idempotency_store", IdempotencyStore())
    retried = await client.post("/api/events", json=dict(reversed(body.items())), headers=headers)
    assert retried.status_code == 200 and retried.json()["id"] == event_id
    assert await session.scalar(select(func.count()).select_from(EventCreateReceipt)) == 1
    assert await session.scalar(select(func.count()).select_from(Event)) == 3
    assert await session.scalar(select(func.count()).select_from(Event).where(
        Event.recurrence_parent_id == event_id, Event.create_request_ref.is_(None)
    )) == 2
    stored = (await session.execute(text("SELECT * FROM event_create_receipts"))).one()
    assert headers["Idempotency-Key"] not in str(stored)
    assert body["title"] not in str(stored) and body["description"] not in str(stored)


async def test_competing_event_intents_do_not_share_a_result(client, world, session):
    body, headers = submission(world)
    responses = await asyncio.gather(*(
        client.post("/api/events", json={**body, "title": title}, headers=headers)
        for title in ("Первое событие", "Второе событие")
    ))
    assert sorted(response.status_code for response in responses) == [200, 409]
    assert await session.scalar(select(func.count()).select_from(Event)) == 3


async def test_event_receipt_survives_removal_and_requires_current_scope(client, world, session):
    body, headers = submission(world)
    created = await client.post("/api/events", json=body, headers=headers)
    assert created.status_code == 200
    event_id = created.json()["id"]
    await session.execute(update(Event).where(Event.id == event_id).values(cell_id=world["mgimo"].id))
    await session.commit()
    assert (await client.post("/api/events", json=body, headers=headers)).status_code == 409
    await session.execute(update(Region).where(Region.id == body["region_id"]).values(leader_user_id=None))
    await session.commit()
    assert (await client.post("/api/events", json=body, headers=headers)).status_code == 403
    login(world["superuser"])
    separate = await client.post("/api/events", json=body, headers=headers)
    assert separate.status_code == 200 and separate.json()["id"] != event_id
    assert (await client.delete(f"/api/events/{event_id}?with_series=true")).status_code == 200
    await session.execute(update(Region).where(Region.id == body["region_id"]).values(
        leader_user_id=world["leader_moscow"].id,
    ))
    await session.commit()
    login(world["leader_moscow"])
    assert (await client.post("/api/events", json=body, headers=headers)).status_code == 410
    assert await session.scalar(select(func.count()).select_from(EventCreateReceipt)) == 2
    assert await session.scalar(select(func.count()).select_from(Event)) == 3


async def test_failure_after_child_insert_rolls_back_everything(client, world, session, monkeypatch):
    body, headers = submission(world)
    stage = events.materialize_event

    async def fail_after_insert(db, template):
        created = await stage(db, template)
        assert len(created) == 2
        raise RuntimeError("Failure after writing occurrences")

    with monkeypatch.context() as scoped:
        scoped.setattr(events, "materialize_event", fail_after_insert)
        with pytest.raises(RuntimeError, match="Failure after writing"):
            await client.post("/api/events", json=body, headers=headers)
    assert await session.scalar(select(func.count()).select_from(Event)) == 0
    assert await session.scalar(select(func.count()).select_from(EventCreateReceipt)) == 0
    assert (await client.post("/api/events", json=body, headers=headers)).status_code == 200
    assert await session.scalar(select(func.count()).select_from(Event)) == 3


async def test_unkeyed_event_clients_and_bad_key(client, world):
    body, _ = submission(world)
    body["is_recurring"] = False
    first = await client.post("/api/events", json=body)
    second = await client.post("/api/events", json=body)
    assert first.status_code == second.status_code == 200
    assert first.json()["id"] != second.json()["id"]
    assert (await client.post("/api/events", json=body, headers={"Idempotency-Key":"bad"})).status_code == 400


async def test_event_receipt_upgrade_keeps_legacy_reader_and_writer(tmp_path, monkeypatch):
    legacy = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path/'legacy-events.db').as_posix()}")
    monkeypatch.setattr(migrate_event_create_receipts, "engine", legacy)
    try:
        async with legacy.begin() as conn:
            await conn.execute(text("CREATE TABLE events (id INTEGER PRIMARY KEY, title TEXT)"))
            await conn.execute(text("INSERT INTO events (title) VALUES ('before')"))
        await migrate_event_create_receipts.migrate()
        await migrate_event_create_receipts.migrate()
        async with legacy.begin() as conn:
            await conn.execute(text("INSERT INTO events (title) VALUES ('after')"))
            assert (await conn.execute(text("SELECT title FROM events ORDER BY id"))).scalars().all() == [
                "before", "after",
            ]
            assert (await conn.execute(text("SELECT count(create_request_ref) FROM events"))).scalar_one() == 0
            assert (await conn.execute(text("SELECT count(*) FROM event_create_receipts"))).scalar_one() == 0
    finally:
        await legacy.dispose()

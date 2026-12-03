import asyncio
from uuid import uuid4

import pytest
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import create_async_engine

from database.models import FinanceTransactionRequest, Transaction
from scripts import migrate_finance_requests
from tests.conftest import login


async def test_duplicate_after_lost_response_survives_cache_restart_edit_and_delete(client, world, session, monkeypatch):
    from api.idempotency import IdempotencyStore, idempotency_store

    login(world["leader_moscow"])
    data = {"region_id": world["moscow"].id, "amount": 148750, "type": "expense", "comment": "Бумага для урока"}
    url = "/api/finance/transactions"
    headers = {"Idempotency-Key": str(uuid4())}
    first = await client.post(url, json=data, headers=headers)
    assert first.status_code == 200, first.text
    tx_id = first.json()["id"]
    monkeypatch.setattr(idempotency_store, "_entries", IdempotencyStore()._entries)
    retry = await client.post(url, json=data, headers=headers)
    assert retry.status_code == 200 and retry.json()["id"] == tx_id
    changed = await client.post(url, json={**data, "comment": "Другая операция"}, headers=headers)
    assert changed.status_code == 409
    edited = await client.patch(f"{url}/{tx_id}", json={"amount": 150000})
    assert edited.status_code == 200
    assert (await client.post(url, json=data, headers=headers)).json()["id"] == tx_id
    raw = (await session.execute(text("SELECT request_ref, signature FROM finance_transaction_requests"))).one()
    assert data["comment"] not in str(raw) and headers["Idempotency-Key"] not in str(raw)
    assert "Бумага" not in (await session.execute(text("SELECT comment FROM transactions WHERE id=:id"), {"id": tx_id})).scalar_one()
    assert (await client.delete(f"{url}/{tx_id}")).status_code == 200
    replacement = await client.post(url, json=data, headers={"Idempotency-Key": str(uuid4())})
    assert replacement.status_code == 200
    assert (await client.post(url, json=data, headers=headers)).status_code == 410
    assert await session.scalar(select(func.count()).select_from(Transaction)) == 1


@pytest.mark.parametrize("conflicting", [False, True])
async def test_concurrent_ledger_writes_and_auth_on_replay(client, world, session, conflicting):
    leader = world["leader_moscow"]
    login(leader)
    region = world["moscow"]
    url = "/api/finance/transactions"
    headers = {"Idempotency-Key": str(uuid4())}
    data = {"region_id": region.id, "type": "income", "amount": 125}
    a, b = await asyncio.gather(
        client.post(url, headers=headers, json=data),
        client.post(url, headers=headers, json={**data, "amount": 126 if conflicting else 125}),
    )
    assert sorted([a.status_code, b.status_code]) == ([200, 409] if conflicting else [200, 200])
    if not conflicting:
        assert a.json()["id"] == b.json()["id"]
    assert await session.scalar(select(func.count()).select_from(Transaction)) == 1
    assert await session.scalar(select(func.count()).select_from(FinanceTransactionRequest)) == 1
    region.leader_user_id = None
    await session.commit()
    assert (await client.post(url, headers=headers, json=data)).status_code == 403
    login(world["superuser"])
    assert (await client.post(url, headers=headers, json=data)).status_code == 200
    assert await session.scalar(select(func.count()).select_from(Transaction)) == 2


async def test_legacy_client_and_repeatable_schema_upgrade(client, world, tmp_path, monkeypatch):
    login(world["leader_moscow"])
    data = {"region_id": world["moscow"].id, "amount": 800, "type": "expense"}
    first = await client.post("/api/finance/transactions", json=data)
    second = await client.post("/api/finance/transactions", json=data)
    assert first.status_code == second.status_code == 200
    assert first.json()["id"] != second.json()["id"]
    assert (await client.post("/api/finance/transactions", json=data, headers={"Idempotency-Key": "bad"})).status_code == 400

    old = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'old.db'}")
    monkeypatch.setattr(migrate_finance_requests, "engine", old)
    try:
        async with old.begin() as conn:
            await conn.execute(text("CREATE TABLE transactions(id INTEGER PRIMARY KEY, amount INTEGER NOT NULL)"))
            await conn.execute(text("INSERT INTO transactions VALUES (1, 500)"))
        await migrate_finance_requests.migrate()
        await migrate_finance_requests.migrate()
        async with old.connect() as conn:
            rows = (await conn.execute(text("SELECT id, amount, request_ref FROM transactions"))).all()
            assert rows == [(1, 500, None)]
            assert (await conn.execute(text("SELECT count(*) FROM finance_transaction_requests"))).scalar_one() == 0
            indexes = (await conn.execute(text("PRAGMA index_list('transactions')"))).all()
            assert any(row.name == "ix_transactions_request_ref" and row[2] == 1 for row in indexes)
    finally:
        await old.dispose()


async def test_correction_is_versioned_and_private(client, world, session):
    login(world["leader_moscow"])
    url = "/api/finance/transactions"
    data = {"region_id": world["moscow"].id, "type":"income", "amount":3000, "comment":"Первый вариант"}
    async def balance():
        return (await client.get("/api/finance/overview", params={"region_id": data["region_id"]})).json()["balance"]

    baseline = await balance()
    entry = (await client.post(url, json=data)).json()
    assert await balance() == baseline + 3000
    path = f"{url}/{entry['id']}"
    change = {"revision":0,"amount":2500,"comment":"Исправленный вариант"}
    first = await client.patch(path,json=change)
    assert first.status_code == 200 and first.json()["revision"] == 1
    assert (await client.patch(path,json=change)).json()["revision"] == 1
    assert (await client.patch(path,json={**change,"amount":3001})).status_code == 409
    assert await balance() == baseline + 2500
    listed = (await client.get(url, params={"region_id":data["region_id"]})).json()["items"]
    assert next(item for item in listed if item["id"] == entry["id"])["revision"] == 1
    history = (await session.execute(text("SELECT actor_id, payload FROM finance_transaction_changes WHERE transaction_id=:id"),{"id":entry["id"]})).all()
    assert len(history) == 1 and history[0][0] == world["leader_moscow"].id
    assert data["comment"] not in str(history) and change["comment"] not in str(history)
    audit = (await client.get(path + "/changes")).json()
    assert audit["next_before"] is None
    assert audit["items"][0]["changes"]["amount"] == {"before":3000, "after":2500}
    assert audit["items"][0]["actor"] == world["leader_moscow"].full_name
    login(world["leader_tula"])
    assert (await client.patch(path, json={"amount":1})).status_code == 403
    assert (await client.get(path + "/changes")).status_code == 403
    login(world["leader_moscow"])
    assert (await client.delete(path)).status_code == 200
    assert await balance() == baseline
    assert await session.scalar(text("SELECT count(*) FROM finance_transaction_changes WHERE transaction_id IS NULL")) == 1


async def test_delete_uses_the_revision_shown_to_the_leader(client, world):
    login(world["leader_moscow"])
    url = "/api/finance/transactions"
    first = await client.post(url, json={"region_id": world["moscow"].id, "type": "income", "amount": 1000})
    path = f"{url}/{first.json()['id']}"
    edited = await client.patch(path, json={"revision": 0, "amount": 1500})
    assert edited.status_code == 200
    stale = await client.delete(path, params={"revision": 0})
    assert stale.status_code == 409
    listed = (await client.get(url, params={"region_id": world["moscow"].id})).json()["items"]
    assert len(listed) == 1 and listed[0]["amount"] == 1500
    assert (await client.delete(path, params={"revision": listed[0]["revision"]})).status_code == 200


async def test_list_revision_describes_the_values_read_during_concurrent_edit(client, world, monkeypatch):
    from api.routers import finance

    login(world["leader_moscow"])
    url = "/api/finance/transactions"
    region_id = world["moscow"].id
    entry = (await client.post(url, json={"region_id": region_id, "type": "income", "amount": 1000})).json()
    path = f"{url}/{entry['id']}"
    read_rows = finance._transaction_rows

    async def read_then_correct(*args, **kwargs):
        rows = await read_rows(*args, **kwargs)
        corrected = await client.patch(path, json={"revision": 0, "amount": 1500})
        assert corrected.status_code == 200
        return rows

    monkeypatch.setattr(finance, "_transaction_rows", read_then_correct)
    old_view = (await client.get(url, params={"region_id": region_id})).json()["items"][0]
    assert (old_view["amount"], old_view["revision"]) == (1000, 0)
    assert (await client.patch(path, json={"revision": old_view["revision"], "amount": 800})).status_code == 409

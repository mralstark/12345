from datetime import date

from sqlalchemy import event as sqlalchemy_event

from database.db import engine
from database.models import Event, Transaction, UniversityCell
from tests.conftest import login


async def test_events_list_reads_budget_totals_in_one_query(client, session, world):
    region_id = world["moscow"].id
    other_region_id = world["tula"].id
    cell_id = world["mgimo"].id
    day = date(2026, 12, 15)
    other_cell = UniversityCell(region_id=region_id, name="Другая учебная ячейка")
    session.add(other_cell)
    await session.flush()

    events = [
        Event(region_id=region_id, cell_id=cell_id, title=f"Учебное мероприятие {index}",
              date=day, planned_budget=0)
        for index in range(10)
    ]
    open_event = Event(region_id=region_id, cell_id=cell_id, title="Без бюджета", date=day)
    other_event = Event(region_id=region_id, cell_id=other_cell.id, title="Событие другой ячейки",
                        date=day, planned_budget=100)
    session.add_all([*events, open_event, other_event])
    await session.flush()

    def operation(target, amount, *, region=region_id, cell=cell_id, type_="expense"):
        return Transaction(region_id=region, cell_id=cell, event_id=target.id,
                           date=day, type=type_, amount=amount)

    session.add_all([
        operation(events[0], 100),
        operation(events[0], 25, cell=None),
        operation(events[0], 40, cell=other_cell.id),
        operation(events[0], 900, type_="income"),
        operation(events[0], 990, region=other_region_id, cell=None),
        operation(open_event, 600),
        operation(other_event, 33, cell=other_cell.id),
    ])
    await session.commit()

    ledger_query_count = 0

    def count_ledger(_conn, _cursor, statement, _params, _context, _many):
        nonlocal ledger_query_count
        sql = statement.strip().lower()
        if sql.startswith("select") and "transactions" in sql:
            ledger_query_count += 1

    async def open_list(actor):
        nonlocal ledger_query_count
        ledger_query_count = 0
        login(actor)
        response = await client.get("/api/events", params={"region_id": region_id, "scope": "all"})
        assert response.status_code == 200
        items = response.json()["items"]
        assert [item["id"] for item in items] == sorted((item["id"] for item in items), reverse=True)
        assert ledger_query_count == 1
        return {item["id"]: item["fact_expense"] for item in items}

    sqlalchemy_event.listen(engine.sync_engine, "before_cursor_execute", count_ledger)
    try:
        regional_totals = await open_list(world["leader_moscow"])
        cell_totals = await open_list(world["cell_leader"])
    finally:
        sqlalchemy_event.remove(engine.sync_engine, "before_cursor_execute", count_ledger)

    assert regional_totals == {
        **{row.id: 0 for row in events}, events[0].id: 165, other_event.id: 33, open_event.id: None,
    }
    assert cell_totals == {**{row.id: 0 for row in events}, events[0].id: 100, open_event.id: None}

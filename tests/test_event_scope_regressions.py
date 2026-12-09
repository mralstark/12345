from datetime import date

import pytest

from database.models import Event, Transaction, UniversityCell
from tests.conftest import login


@pytest.mark.parametrize("with_series", [False, True])
async def test_delete_uses_current_scope_of_each_occurrence(client, session, world, with_series):
    region_id = world["moscow"].id
    own_cell = world["mgimo"]
    other_cell = UniversityCell(region_id=region_id, name="Другая учебная ячейка")
    session.add(other_cell)
    await session.flush()
    template = Event(region_id=region_id, cell_id=own_cell.id, title="Учебная серия",
                     date=date(2026, 8, 14), is_recurring=True, recurrence_rule="weekly")
    session.add(template)
    await session.flush()
    occurrence = Event(region_id=region_id, cell_id=other_cell.id, title="Проведение серии",
                       date=date(2026, 8, 21), recurrence_parent_id=template.id)
    session.add(occurrence)
    await session.commit()

    login(world["cell_leader"])
    response = await client.delete(f"/api/events/{template.id}", params={"with_series": with_series})
    assert response.status_code == 403
    await session.refresh(template)
    await session.refresh(occurrence)
    assert occurrence.recurrence_parent_id == template.id
    assert occurrence.cell_id == other_cell.id


async def test_cell_event_delete_preserves_financial_links_outside_scope(client, session, world):
    region_id = world["moscow"].id
    event = Event(region_id=region_id, cell_id=world["mgimo"].id,
                  title="Учебное мероприятие", date=date(2026, 8, 14))
    session.add(event)
    await session.flush()
    transaction = Transaction(region_id=region_id, event_id=event.id, amount=100,
                              type="expense", date=event.date)
    session.add(transaction)
    await session.commit()
    event_id = event.id

    login(world["cell_leader"])
    assert (await client.delete(f"/api/events/{event_id}")).status_code == 403
    await session.refresh(transaction)
    assert transaction.event_id == event_id

    login(world["leader_moscow"])
    assert (await client.delete(f"/api/events/{event_id}")).status_code == 200
    await session.refresh(transaction)
    assert transaction.event_id is None
    assert transaction.amount == 100


async def test_cell_leader_can_delete_an_entire_in_scope_series(client, session, world):
    region_id = world["moscow"].id
    cell_id = world["mgimo"].id
    original = Event(region_id=region_id, cell_id=cell_id, title="Учебная серия",
                     date=date(2026, 8, 14), is_recurring=True, recurrence_rule="weekly")
    session.add(original)
    await session.flush()
    occurrence = Event(region_id=region_id, cell_id=cell_id, title="Проведение серии",
                       date=date(2026, 8, 21), recurrence_parent_id=original.id)
    session.add(occurrence)
    await session.commit()
    original_id, occurrence_id = original.id, occurrence.id

    login(world["cell_leader"])
    response = await client.delete(f"/api/events/{original_id}", params={"with_series": True})
    assert response.status_code == 200
    assert (await client.get(f"/api/events/{original_id}")).status_code == 404
    assert (await client.get(f"/api/events/{occurrence_id}")).status_code == 404

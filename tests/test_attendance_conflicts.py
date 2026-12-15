"""Only explicit, current roster edits may replace participants' answers."""

import asyncio

import pytest

from database.models import Member
from tests.conftest import login
from tests.test_participant_events import _make_event, participant


def change(member_id, previous=None, attended=True):
    return {"member_id": member_id, "previous": previous, "attended": attended}


async def test_two_open_checklists_merge_members_but_conflict_on_headcount(client, session, world, participant):
    other = Member(region_id=world["moscow"].id, full_name="Другой Участник")
    session.add(other)
    await session.commit()
    login(world["leader_moscow"])
    event = await _make_event(client, world["moscow"].id)
    path = f"/api/events/{event['id']}"
    writes = await asyncio.gather(*(
        client.put(path + "/attendance", json={"changes": [change(mid)]})
        for mid in (participant.member_id, other.id)
    ))
    assert [r.status_code for r in writes] == [200, 200]
    totals = await asyncio.gather(*(
        client.put(path + "/attendance", json={"total_attendees": total, "previous_total_attendees": None})
        for total in (8, 11)
    ))
    assert sorted(r.status_code for r in totals) == [200, 409]
    card = (await client.get(path)).json()
    assert set(card["attended_member_ids"]) == {participant.member_id, other.id}
    assert card["total_attendees"] == next(r.json()["total_attendees"] for r in totals if r.status_code == 200)


async def test_independent_edits_and_replay_preserve_unrelated_answers(client, session, world, participant):
    other = Member(region_id=world["moscow"].id, full_name="Другой Участник")
    session.add(other)
    await session.commit()
    login(world["leader_moscow"])
    event = await _make_event(client, world["moscow"].id)
    path = f"/api/events/{event['id']}"
    mark_other = {"changes": [change(other.id)]}

    login(participant)
    assert (await client.put(path + "/rsvp", json={"going": True})).status_code == 200
    login(world["leader_moscow"])
    submitted = await client.put(path + "/attendance", json=mark_other)
    assert submitted.status_code == 200
    assert set(submitted.json()["attended"]) == {participant.member_id, other.id}
    repeated = await client.put(path + "/attendance", json=mark_other)
    assert repeated.json() == submitted.json()

    login(participant)
    assert (await client.put(path + "/rsvp", json={"going": False})).status_code == 200
    login(world["leader_moscow"])
    replay = (await client.put(path + "/attendance", json=mark_other)).json()
    assert replay["attended"] == [other.id]
    assert replay["declined_member_ids"] == [participant.member_id]
    assert (await client.get(path)).json()["declined_member_ids"] == [participant.member_id]


async def test_declined_answer_rejects_stale_delta_without_partial_save(client, session, world, participant):
    other = Member(region_id=world["moscow"].id, full_name="Учебный Участник")
    session.add(other)
    await session.commit()
    login(world["leader_moscow"])
    event = await _make_event(client, world["moscow"].id)
    path = f"/api/events/{event['id']}"
    login(participant)
    await client.put(path + "/rsvp", json={"going": False})
    login(world["leader_moscow"])
    stale = {
        "changes": [change(other.id), change(participant.member_id)],
        "total_attendees": 18, "previous_total_attendees": None,
    }
    assert (await client.put(path + "/attendance", json=stale)).status_code == 409
    current = (await client.get(path)).json()
    assert current["attended_member_ids"] == []
    assert current["declined_member_ids"] == [participant.member_id]
    assert current["total_attendees"] is None
    # A fresh, explicit change can override a refusal when marking actual attendance.
    fresh = {"changes": [change(participant.member_id, previous=False)]}
    assert (await client.put(path + "/attendance", json=fresh)).json()["attended"] == [participant.member_id]


async def test_old_checklist_cannot_resurrect_cancelled_rsvp(client, world, participant):
    login(world["leader_moscow"])
    event = await _make_event(client, world["moscow"].id)
    path = f"/api/events/{event['id']}"
    login(participant)
    await client.put(path + "/rsvp", json={"going": True})
    login(world["leader_moscow"])
    snapshot = (await client.get(path)).json()["attended_member_ids"]
    assert snapshot == [participant.member_id]
    assert (await client.put(path + "/attendance", json={"member_ids": snapshot})).status_code == 200
    login(participant)
    await client.put(path + "/rsvp", json={"going": None})
    login(world["leader_moscow"])
    old = await client.put(path + "/attendance", json={"member_ids": snapshot, "total_attendees": 77})
    assert old.status_code == 409
    assert (await client.put(path + "/attendance", json={
        "changes": [change(participant.member_id, previous=True, attended=False)]
    })).status_code == 409
    saved = (await client.get(path)).json()
    assert saved["attended_member_ids"] == saved["declined_member_ids"] == []
    assert saved["total_attendees"] is None


async def test_stale_headcount_rejects_all_edits_and_accepts_replay(client, world, participant):
    login(world["leader_moscow"])
    event = await _make_event(client, world["moscow"].id)
    path = f"/api/events/{event['id']}/attendance"
    payload = {"total_attendees": 0, "previous_total_attendees": None}
    assert (await client.put(path, json=payload)).json()["total_attendees"] == 0
    assert (await client.put(path, json=payload)).status_code == 200
    stale = {**payload, "total_attendees": 25, "changes": [change(participant.member_id)]}
    assert (await client.put(path, json=stale)).status_code == 409
    cleared = await client.put(path, json={"total_attendees": None, "previous_total_attendees": 0})
    assert cleared.json()["total_attendees"] is None
    assert cleared.json()["attended"] == []


async def test_out_of_scope_change_does_not_apply_even_valid_rows(client, session, world, participant):
    local = Member(region_id=world["moscow"].id, cell_id=world["mgimo"].id, full_name="Участник ячейки")
    session.add(local)
    await session.commit()
    login(world["cell_leader"])
    event = await _make_event(client, world["moscow"].id)
    path = f"/api/events/{event['id']}"
    login(participant)
    await client.put(path + "/rsvp", json={"going": False})
    login(world["cell_leader"])
    data = {"changes": [change(local.id), change(participant.member_id, previous=False)]}
    assert (await client.put(path + "/attendance", json=data)).status_code == 409
    card = (await client.get(path)).json()
    assert card["attended_member_ids"] == card["declined_member_ids"] == []


@pytest.mark.parametrize("body", [
    {"changes": [change(1), change(1)]},
    {"changes": [change(True)]},
    {"changes": [change(1, previous=1)]},
    {"changes": [change(1, attended=0)]},
    {"member_ids": [], "changes": [change(1)]},
    {"changes": [{"member_id": 1, "attended": True}]},
    {"total_attendees": 3},
    {"previous_total_attendees": None},
])
async def test_attendance_requires_unique_typed_edits_and_original_values(client, world, body):
    login(world["leader_moscow"])
    assert (await client.put("/api/events/1/attendance", json=body)).status_code == 422

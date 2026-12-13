"""Календарь мероприятий глазами обычного участника (role=participant):
видит только мероприятия своего региона без бюджета, отмечается «иду/не иду»
через ту же EventAttendance, что и чек-лист руководителя (api/routers/events.py
::list_my_events, set_rsvp)."""

from datetime import timedelta
from urllib.parse import parse_qs, urlsplit

import pytest
from httpx import ASGITransport, AsyncClient

from api.main import app
from config import APP_TIMEZONE
from database.models import EVENT_STATUS_CANCELLED, ROLE_PARTICIPANT, Member, User
from tests.conftest import login
from utils.tz import today


@pytest.fixture
async def participant(session, world):
    """Саморегистрированный участник — то, что оставляет после себя
    services/applications.py::approve_application (telegram_id уже есть)."""
    member = Member(region_id=world["moscow"].id, full_name="Волков Михаил")
    session.add(member)
    await session.flush()
    user = User(full_name=member.full_name, role=ROLE_PARTICIPANT, member_id=member.id, telegram_id=910001)
    session.add(user)
    await session.commit()
    await session.refresh(user)
    return user


async def _make_event(client, region_id, title="Собрание отделения", date="2026-09-01"):
    created = await client.post(
        "/api/events", json={"region_id": region_id, "title": title, "date": date, "description": "Описание"}
    )
    assert created.status_code == 200, created.text
    return created.json()


async def test_participant_sees_only_own_region_without_budget(client, world, participant):
    login(world["leader_moscow"])
    moscow_event = await _make_event(client, world["moscow"].id, title="Московское собрание")
    updated = await client.patch(f"/api/events/{moscow_event['id']}", json={"planned_budget": 500000, "location": "Аудитория 305"})
    assert updated.json()["location"] == "Аудитория 305"

    login(world["leader_tula"])
    tula_event = await _make_event(client, world["tula"].id, title="Тульское собрание")

    login(participant)
    resp = await client.get("/api/events/mine?scope=all")
    assert resp.status_code == 200, resp.text
    assert resp.json()["time_zone"] == APP_TIMEZONE
    items = resp.json()["items"]

    assert [i["title"] for i in items] == ["Московское собрание"]
    item = items[0]
    assert item["location"] == "Аудитория 305"
    assert "planned_budget" not in item
    assert "fact_expense" not in item
    assert "responsible_member_id" not in item
    assert item["going"] is None

    exact = await client.get("/api/events/mine", params={"scope": "all", "event_id": moscow_event["id"]})
    assert exact.status_code == 200
    assert exact.json()["items"] == [item]
    foreign = await client.get("/api/events/mine", params={"scope": "all", "event_id": tula_event["id"]})
    assert foreign.status_code == 200
    assert foreign.json()["items"] == []


async def test_participant_rsvp_reflected_for_organizer(client, world, participant):
    login(world["leader_moscow"])
    event = await _make_event(client, world["moscow"].id)

    login(participant)
    resp = await client.put(f"/api/events/{event['id']}/rsvp", json={"going": True})
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"ok": True, "going": True}

    mine = (await client.get("/api/events/mine?scope=all")).json()["items"]
    assert mine[0]["going"] is True

    login(world["leader_moscow"])
    card = (await client.get(f"/api/events/{event['id']}")).json()
    assert participant.member_id in card["attended_member_ids"]

    login(participant)
    cleared = await client.put(f"/api/events/{event['id']}/rsvp", json={"going": None})
    assert cleared.status_code == 200
    mine_after = (await client.get("/api/events/mine?scope=all")).json()["items"]
    assert mine_after[0]["going"] is None


async def test_rsvp_confirms_before_telegram_notification(client, world, participant, monkeypatch):
    monkeypatch.setattr("config.WEBAPP_URL", "https://cabinet.test")
    login(world["leader_moscow"])
    event = await _make_event(client, world["moscow"].id)
    login(participant)
    order = []

    async def notify(telegram_id, message, *, reply_markup):
        order.append("telegram")
        assert telegram_id == participant.telegram_id
        assert event["title"] in message
        button = reply_markup.inline_keyboard[0][0]
        assert button.text == "Открыть событие"
        assert parse_qs(urlsplit(button.web_app.url).query)["event"] == [str(event["id"])]

    async def observe_response(scope, receive, send):
        async def send_and_record(message):
            if message["type"] == "http.response.body" and not message.get("more_body"):
                order.append("response")
            await send(message)

        await app(scope, receive, send_and_record)

    monkeypatch.setattr("api.routers.events.notify_telegram", notify)
    async with AsyncClient(transport=ASGITransport(app=observe_response), base_url="http://test") as observed:
        response = await observed.put(f"/api/events/{event['id']}/rsvp", json={"going": True})
    assert response.json() == {"ok": True, "going": True}
    assert order == ["response", "telegram"]


async def test_participant_cannot_rsvp_other_region(client, world, participant):
    login(world["leader_tula"])
    event = await _make_event(client, world["tula"].id)

    login(participant)
    resp = await client.put(f"/api/events/{event['id']}/rsvp", json={"going": True})
    assert resp.status_code == 403


async def test_cell_attendance_preserves_rsvp_outside_its_roster(client, session, world, participant):
    local_member = Member(region_id=world["moscow"].id, cell_id=world["mgimo"].id, full_name="Участник ячейки")
    session.add(local_member)
    await session.commit()
    login(world["cell_leader"])
    event = await _make_event(client, world["moscow"].id)
    url = f"/api/events/{event['id']}"
    login(participant)
    assert (await client.put(url + "/rsvp", json={"going": True})).status_code == 200

    login(world["cell_leader"])
    assert (await client.get(url)).json()["attended_member_ids"] == []
    saved = await client.put(url + "/attendance", json={"member_ids": [local_member.id], "total_attendees": 60})
    assert saved.status_code == 200
    cell_detail = (await client.get(url)).json()
    assert cell_detail["attended_member_ids"] == [local_member.id]
    assert cell_detail["total_attendees"] == 60

    login(participant)
    assert (await client.get("/api/events/mine?scope=all")).json()["items"][0]["going"] is True
    login(world["leader_moscow"])
    assert set((await client.get(url)).json()["attended_member_ids"]) == {local_member.id, participant.member_id}


async def test_participant_cannot_rsvp_non_planned_event(client, world, participant):
    login(world["leader_moscow"])
    event = await _make_event(client, world["moscow"].id)
    await client.patch(f"/api/events/{event['id']}", json={"status": EVENT_STATUS_CANCELLED})

    login(participant)
    resp = await client.put(f"/api/events/{event['id']}/rsvp", json={"going": True})
    assert resp.status_code == 400


async def test_personal_calendar_and_rsvp_close_when_region_is_archived(client, world, participant):
    region_id = world["moscow"].id
    login(world["leader_moscow"])
    event = await _make_event(client, region_id, date=(today() + timedelta(days=1)).isoformat())
    attendance = f"/api/events/{event['id']}/rsvp"
    read_cursor = {"section": "events", "cursor": event["id"]}

    login(participant)
    assert (await client.get("/api/me")).json()["counters"]["personal_events"] == 1
    assert (await client.put(attendance, json={"going": True})).status_code == 200
    login(world["federal"])
    assert (await client.delete(f"/api/regions/{region_id}")).status_code == 200

    login(participant)
    assert (await client.get("/api/events/mine?scope=all")).status_code == 404
    assert (await client.put(attendance, json={"going": False})).status_code == 404
    context = await client.get("/api/me")
    assert context.status_code == 200
    assert context.json()["counters"]["personal_events"] == 0
    assert (await client.post("/api/me/seen", json=read_cursor)).status_code == 403

    login(world["federal"])
    assert (await client.post(f"/api/regions/{region_id}/restore")).status_code == 200
    login(participant)
    response = await client.get("/api/events/mine?scope=all")
    assert response.status_code == 200
    assert [item["going"] for item in response.json()["items"]] == [True]
    assert (await client.get("/api/me")).json()["counters"]["personal_events"] == 1
    assert (await client.post("/api/me/seen", json=read_cursor)).status_code == 200

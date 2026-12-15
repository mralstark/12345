"""Two independent browser sessions and failed/retried event creation on the test DB."""
from datetime import timedelta
import logging
from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from api.routers import events
from database.db import async_session
from database.models import Event, EventAttendance
from services.browser_login import COOKIE_NAME, approve, create_session
from tests.conftest import app
from tests.test_participant_events import participant
from utils.tz import today


async def browser(actor):
    cookie, grant, _ = await create_session()
    assert await approve(grant, actor)
    return AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False),
        base_url="http://test",
        headers={"Origin": "http://test"},
        cookies={COOKIE_NAME: cookie},
    )


def sample_event(region, title):
    return {"region_id": region.id, "title": title, "description": "Учебная встреча",
            "date": (today() + timedelta(days=1)).isoformat()}


@pytest.mark.parametrize("client_version", ["count_only", "legacy_stale", "legacy_fresh"])
async def test_guest_count_cannot_cancel_later_rsvp(world, participant, client_version):
    async with await browser(world["leader_moscow"]) as manager, await browser(participant) as member:
        created = await manager.post("/api/events", json=sample_event(world["moscow"], "Собрание"))
        assert created.status_code == 200
        eid = created.json()["id"]
        path = f"/api/events/{eid}"

        async def my_rsvp():
            response = await member.get("/api/events/mine", params={"scope": "all", "event_id": eid})
            assert response.status_code == 200
            return response.json()["items"][0]["going"]

        old = (await manager.get(path)).json()
        assert old["attended_member_ids"] == [] and await my_rsvp() is None
        rsvp = await member.put(path + "/rsvp", json={"going": True})
        assert rsvp.status_code == 200 and await my_rsvp() is True
        fresh = (await manager.get(path)).json()
        assert fresh["attended_member_ids"] == [participant.member_id]
        edit = {"total_attendees": 3}
        if client_version == "count_only":
            edit["previous_total_attendees"] = old["total_attendees"]
        else:
            snapshot = old if client_version == "legacy_stale" else fresh
            edit["member_ids"] = snapshot["attended_member_ids"]
        saved = await manager.put(path + "/attendance", json=edit)
        assert saved.status_code == (409 if client_version == "legacy_stale" else 200)
        assert await my_rsvp() is True
        async with async_session() as db:
            assert await db.scalar(select(EventAttendance.attended).where(
                EventAttendance.event_id == eid, EventAttendance.member_id == participant.member_id,
            )) is True
            total = await db.scalar(select(Event.total_attendees).where(Event.id == eid))
            assert total == (old["total_attendees"] if client_version == "legacy_stale" else 3)


async def test_retry_after_recurrence_failure_keeps_one_series(world, monkeypatch, caplog):
    async with await browser(world["leader_moscow"]) as manager:
        body = {
            **sample_event(world["moscow"], "Еженедельное собрание"),
            "is_recurring": True, "recurrence_rule": "weekly",
            "recurrence_until": (today() + timedelta(days=15)).isoformat(),
        }
        key = {"Idempotency-Key": str(uuid4())}

        async def counts():
            async with async_session() as db:
                rows = (await db.execute(select(Event.is_recurring, Event.recurrence_parent_id))).all()
            return sum(1 for flag, parent in rows if flag and parent is None), sum(
                1 for _, parent in rows if parent is not None
            )

        called = []

        async def transient_failure(db, event):
            called.append(True)
            raise TimeoutError("Synthetic failure before occurrence generation")

        with monkeypatch.context() as scoped:
            scoped.setattr(events, "materialize_event", transient_failure)
            first = await manager.post("/api/events", json=body, headers=key)
        assert called == [True] and first.status_code == 500
        assert await counts() == (0, 0)
        caplog.clear()
        caplog.set_level(logging.INFO, logger="uvicorn.error")
        second = await manager.post("/api/events", json=body, headers=key)
        assert second.status_code == 200
        assert await counts() == (1, 2)
        third = await manager.post("/api/events", json=body, headers=key)
        assert third.status_code == 200 and second.json()["id"] == third.json()["id"]
        assert await counts() == (1, 2)
        writes = [r for r in caplog.records if r.message.startswith("security-audit ")]
        assert len(writes) == 1

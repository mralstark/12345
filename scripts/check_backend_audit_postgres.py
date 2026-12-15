"""Verify the backend audit upgrade against a disposable PostgreSQL cluster."""

import argparse
import asyncio
from datetime import date, timedelta
import json
import os
from pathlib import Path
import subprocess
import sys

from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, insert, select, text

from api.auth import get_current_user
from api.main import app
from database.db import async_session, engine
from database.models import (
    CoordinatorRegion, Event, EventAttendance, EventCreateReceipt, Member,
    MembershipApplication, Region, Task, University, UniversityCell, User,
)
from scripts.migrate_application_choice import migrate as migrate_application_choice
from scripts.migrate_document_list_index import migrate as migrate_documents
from scripts.migrate_event_create_receipts import migrate as migrate_event_receipts
from scripts.migrate_event_occurrence import migrate as migrate_events
from scripts.migrate_task_create_receipts import migrate as migrate_tasks
from scripts.migrate_university_key import migrate as migrate_university_key
from scripts.release_migrations import run as migrate_release
from services.applications import approve_application
from services.recurring_events import materialize_event
from services.university_catalog import find_or_add, suggestions


def require_preview() -> None:
    if (
        os.environ.get("APP_ENV") != "test"
        or not os.environ.get("CABINET_TEST_PG_WORK")
        or engine.dialect.name != "postgresql"
        or engine.url.host != "127.0.0.1"
        or engine.url.database != "cabinet_rebuild_test"
    ):
        raise RuntimeError("Run via scripts.preview_postgres in a fresh disposable cluster")


def revision(root: Path) -> str:
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()


def legacy_command(source: Path, code: str) -> None:
    subprocess.run([sys.executable, "-B", "-c", code], cwd=source, check=True, timeout=60)


async def seed_legacy_rows() -> tuple[User, int, int]:
    async with async_session() as session:
        leader = User(full_name="Учебный руководитель", role="leader")
        assignee = User(full_name="Учебный координатор", role="coordinator")
        session.add_all((leader, assignee))
        await session.flush()
        region = Region(name="Учебный регион", leader_user_id=leader.id)
        session.add(region)
        await session.flush()
        session.add(CoordinatorRegion(coordinator_user_id=assignee.id, region_id=region.id))
        event = Event.__table__
        parent_id = (await session.execute(insert(event).values(
            region_id=region.id, title="Учебная серия", date=date(2026, 1, 1),
            is_recurring=True, recurrence_rule="weekly", recurrence_until=date(2026, 1, 22),
        ).returning(event.c.id))).scalar_one()
        # Preserve both historical rows even though they describe the same date.
        for title in ("Учебное проведение", "Старая дополнительная запись"):
            await session.execute(insert(event).values(
                region_id=region.id, title=title, date=date(2026, 1, 8),
                is_recurring=False, recurrence_parent_id=parent_id,
            ))
        await session.execute(insert(Task.__table__).values(
            from_user_id=leader.id, to_user_id=assignee.id, title="Прежняя задача",
        ))
        await session.commit()
        return leader, assignee.id, parent_id


async def check_events(parent_id: int) -> None:
    async def extend():
        async with async_session() as session:
            template = await session.get(Event, parent_id)
            await materialize_event(session, template, today=date(2026, 1, 1))

    await asyncio.wait_for(asyncio.gather(extend(), extend()), timeout=20)
    async with async_session() as session:
        children = (await session.scalars(
            select(Event).where(Event.recurrence_parent_id == parent_id)
        )).all()
        planned = {child.recurrence_occurrence_key: child for child in children
                   if not child.recurrence_occurrence_key.startswith("legacy:")}
        assert len(children) == 4 and len(planned) == 3
        assert set(planned) == {"2026-01-08", "2026-01-15", "2026-01-22"}
        moved = planned["2026-01-22"]
        moved_id = moved.id
        moved.date = date(2026, 1, 25)
        template = await session.get(Event, parent_id)
        template.recurrence_until = date(2026, 1, 29)
        await session.commit()
    await extend()
    async with async_session() as session:
        moved = await session.get(Event, moved_id)
        assert moved.date == date(2026, 1, 25) and moved.recurrence_occurrence_key == "2026-01-22"
        keys = (await session.scalars(select(Event.recurrence_occurrence_key).where(
            Event.recurrence_parent_id == parent_id
        ))).all()
        assert len(keys) == 5 and "2026-01-29" in keys


async def check_event_creation(leader: User, parent_id: int) -> None:
    async with async_session() as session:
        region_id = (await session.get(Event, parent_id)).region_id
    app.dependency_overrides[get_current_user] = lambda: leader
    start = date.today() + timedelta(days=1)
    payload = {
        "region_id": region_id, "title": "Проверка квитанции", "description": "Учебная серия",
        "date": start.isoformat(), "is_recurring": True, "recurrence_rule": "weekly",
        "recurrence_until": (start + timedelta(days=14)).isoformat(),
    }
    headers = {"Idempotency-Key": "backend-audit-event-creation"}
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            responses = await asyncio.wait_for(asyncio.gather(*(
                client.post("/api/events", json=payload, headers=headers) for _ in range(4)
            )), timeout=20)
            assert [r.status_code for r in responses] == [200] * 4
            event_id = responses[0].json()["id"]
            assert {r.json()["id"] for r in responses} == {event_id}
            other = await client.post("/api/events", json={**payload, "title": "Другая серия"}, headers=headers)
            assert other.status_code == 409
        await engine.dispose()
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            retry = await client.post("/api/events", json=payload, headers=headers)
            assert retry.status_code == 200 and retry.json()["id"] == event_id
        async with async_session() as session:
            assert await session.scalar(select(func.count()).select_from(EventCreateReceipt)) == 1
            assert await session.scalar(select(func.count()).select_from(Event).where(
                Event.recurrence_parent_id == event_id
            )) == 2
    finally:
        app.dependency_overrides.pop(get_current_user, None)


async def check_participation(leader: User) -> None:
    """Keep the enrolment choice and the RSVP across real database connections."""
    async with async_session() as session:
        event = (await session.scalars(select(Event).where(Event.create_request_ref.is_not(None)))).one()
        university = University(name="Учебный университет", region_id=event.region_id)
        row = MembershipApplication(
            full_name="Участник Проверки", telegram_id=9815558, region_id=event.region_id,
            cell_choice="region", university=university, faculty="Учебный факультет",
            phone="+79000001000", birth_date=date(2000, 2, 29), course=2, education_level="bachelor",
        )
        session.add(row)
        await session.commit()
        member_user = await approve_application(session, row.id, leader.id)
        member = await session.get(Member, member_user.member_id)
        assert member.cell_id is None and member.university_id == university.id
        assert not await session.scalar(select(UniversityCell.id).where(UniversityCell.university_id == university.id))

    path = f"/api/events/{event.id}"
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            app.dependency_overrides[get_current_user] = lambda: member_user
            assert (await client.put(path + "/rsvp", json={"going": True})).status_code == 200
            app.dependency_overrides[get_current_user] = lambda: leader
            stale = await client.put(path + "/attendance", json={"member_ids": [], "total_attendees": 3})
            assert stale.status_code == 409
            edits = await asyncio.wait_for(asyncio.gather(*(
                client.put(path + "/attendance", json={"previous_total_attendees": None, "total_attendees": total})
                for total in (3, 5)
            )), timeout=20)
            assert sorted(r.status_code for r in edits) == [200, 409]
            async with async_session() as db:
                assert await db.scalar(select(EventAttendance.attended).where(
                    EventAttendance.member_id == member.id, EventAttendance.event_id == event.id,
                )) is True
                assert (await db.get(Event, event.id)).total_attendees == next(
                    r.json()["total_attendees"] for r in edits if r.status_code == 200
                )
    finally:
        app.dependency_overrides.pop(get_current_user, None)


async def check_tasks(leader: User, assignee_id: int) -> None:
    app.dependency_overrides[get_current_user] = lambda: leader
    payload = {"to_user_id": assignee_id, "title": "Учебное поручение"}
    headers = {"Idempotency-Key": "backend-audit-assignment-1"}
    transport = ASGITransport(app=app)
    try:
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            responses = await asyncio.wait_for(asyncio.gather(*(
                client.post("/api/tasks", json=payload, headers=headers) for _ in range(4)
            )), timeout=20)
            assert [response.status_code for response in responses] == [200] * 4
            task_id = responses[0].json()["id"]
            assert {response.json()["id"] for response in responses} == {task_id}
        await engine.dispose()
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            retry = await client.post("/api/tasks", json=payload, headers=headers)
            assert retry.status_code == 200 and retry.json()["id"] == task_id
        async with async_session() as session:
            assert await session.scalar(select(func.count()).select_from(Task)) == 2
            assert await session.scalar(select(func.count()).select_from(Task).where(
                Task.create_request_ref.is_not(None)
            )) == 1
    finally:
        app.dependency_overrides.pop(get_current_user, None)


async def check_universities(region_id: int) -> None:
    async def add(name):
        async with async_session() as session:
            row = await find_or_add(session, name, region_id)
            await session.commit()
            return row.id

    ids = await asyncio.wait_for(asyncio.gather(
        add("Университет  Проверки"), add("  УНИВЕРСИТЕТ проверки "), add("университет проверки"),
    ), timeout=20)
    assert len(set(ids)) == 1
    async with async_session() as session:
        rows = await suggestions(session, "УниверСИТЕТ   ПровЕрКи")
        assert [row.id for row in rows] == [ids[0]]
        old = await suggestions(session, "исторический каталог")
        assert len(old) == 1 and old[0].name == "Исторический   Каталог"


async def check_roster(leader: User, region_id: int) -> None:
    # check_participation has already enrolled one regional member.
    async with async_session() as db:
        db.add_all(Member(region_id=region_id, full_name=f"Учебная запись {n // 2:04d}") for n in range(1000))
        await db.commit()
        people = list(await db.execute(select(Member.id, Member.full_name).where(Member.region_id == region_id)))
        expected = [r.id for r in sorted(people, key=lambda row: (row.full_name.casefold(), row.id))]
    assert len(expected) == 1001
    app.dependency_overrides[get_current_user] = lambda: leader
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            params = {"region_id":region_id, "limit":50, "view":"summary"}
            for start in range(0, len(expected), 50):
                result = await client.get("/api/members", params=params)
                assert result.status_code == 200
                page = result.json()
                assert [r["id"] for r in page["items"]] == expected[start:start + 50]
                assert bool(page["next_after"]) == (start + 50 < len(expected))
                params["after"] = page["next_after"]
    finally:
        app.dependency_overrides.pop(get_current_user, None)


async def verify(baseline: Path, out: Path) -> None:
    require_preview()
    async with engine.connect() as conn:
        assert await conn.scalar(text("SELECT to_regclass('public.events')")) is None, "Use an empty cluster"
        postgres = await conn.scalar(text("SHOW server_version"))
    legacy_command(baseline, """
import asyncio
from database.db import async_session, check_database_encryption, engine, init_db
from database.models import University
async def setup():
    await init_db()
    await check_database_encryption()
    async with async_session() as db:
        db.add(University(name="Исторический   Каталог"))
        await db.commit()
    await engine.dispose()
asyncio.run(setup())
""")
    leader, assignee_id, parent_id = await seed_legacy_rows()
    await migrate_release()
    await migrate_tasks()
    await migrate_events()
    await migrate_event_receipts()
    await migrate_application_choice()
    await migrate_university_key()
    await migrate_documents()
    await check_events(parent_id)
    async with async_session() as session:
        region_id = (await session.get(Event, parent_id)).region_id
    await check_universities(region_id)
    await check_event_creation(leader, parent_id)
    await check_participation(leader)
    await check_roster(leader, region_id)
    await check_tasks(leader, assignee_id)
    # The previous reader can still open the migrated data without restoring a snapshot.
    legacy_command(baseline, """
import asyncio
from sqlalchemy import select
from database.db import async_session, engine
from database.models import Event, Task
async def check():
    async with async_session() as db:
        events = (await db.scalars(select(Event))).all()
        assert len(events) == 9
        assert sum(row.title == "Проверка квитанции" for row in events) == 3
        assert {task.title for task in (await db.scalars(select(Task))).all()} == {"Прежняя задача", "Учебное поручение"}
    await engine.dispose()
asyncio.run(check())
""")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({
        "revision": revision(Path(__file__).resolve().parents[1]),
        "legacy_revision": revision(baseline),
        "postgres": postgres,
        "checks": ["upgrade", "repeat migration", "concurrent recurrence", "reschedule",
                   "concurrent event creation", "event retry", "concurrent task creation",
                   "task retry", "regional enrolment", "stale attendance", "concurrent guest count",
                   "prior university keys", "concurrent university creation", "1001 members in order", "previous reader"],
        "passed": True,
    }, indent=2) + "\n", encoding="utf-8")


async def main(baseline: Path, out: Path) -> None:
    try:
        await verify(baseline, out)
    finally:
        await engine.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    asyncio.run(main(args.baseline.resolve(), args.out))

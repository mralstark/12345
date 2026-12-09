"""Regression checks for stable publication of recurring events."""
import asyncio
from datetime import date

from sqlalchemy import select, text

from database.db import async_session, engine
from database.models import Event, EventAttendance, Member, Region
from scripts.migrate_event_occurrence import migrate_on_connection
from services.recurring_events import materialize_event


async def check_stable_occurrence_writes(make_session):
    """Exercise parallel writers and a rescheduled event on a disposable database."""
    start = date(2026, 1, 5)
    async with make_session() as session:
        region = Region(name="Регион проверки серий")
        session.add(region)
        await session.flush()
        template = Event(
            region_id=region.id, title="Проверка календаря", date=start,
            is_recurring=True, recurrence_rule="weekly", recurrence_until=date(2026, 1, 19),
        )
        session.add(template)
        await session.flush()
        template_id = template.id
        await session.commit()

    simultaneous = asyncio.Barrier(2)

    async def writer():
        async with make_session() as session:
            template = await session.get(Event, template_id)
            await simultaneous.wait()
            return await materialize_event(session, template, today=start)

    first, second = await asyncio.wait_for(asyncio.gather(writer(), writer()), timeout=20)
    assert sorted(event.date for event in [*first, *second]) == [date(2026, 1, 12), date(2026, 1, 19)]

    async with make_session() as session:
        children_query = select(Event).where(Event.recurrence_parent_id == template_id)
        children = (await session.scalars(children_query.order_by(Event.date))).all()
        assert [event.date for event in children] == [date(2026, 1, 12), date(2026, 1, 19)]
        moved = children[-1]
        moved.date = date(2026, 1, 26)
        template = await session.get(Event, template_id)
        template.recurrence_until = date(2026, 2, 2)
        await session.commit()

        extended = await materialize_event(session, template, today=start)
        assert sorted(event.date for event in extended) == [date(2026, 1, 26), date(2026, 2, 2)]
        assert moved.recurrence_occurrence_key == "2026-01-19"
        assert await materialize_event(session, template, today=start) == []
        keys = [event.recurrence_occurrence_key for event in await session.scalars(children_query)]
        assert sorted(keys) == ["2026-01-12", "2026-01-19", "2026-01-26", "2026-02-02"]


async def test_parallel_materialization_stays_unique_after_rescheduling():
    await check_stable_occurrence_writes(async_session)


async def check_legacy_occurrence_backfill(make_session, database_engine):
    """Start from persisted legacy rows and keep their identities and links."""
    start = date(2026, 2, 2)
    slot = date(2026, 2, 9)
    async with make_session() as session:
        region = Region(name="Регион проверки миграции серий")
        session.add(region)
        await session.flush()
        template = Event(
            region_id=region.id, title="Серия", date=start,
            is_recurring=True, recurrence_rule="weekly", recurrence_until=slot,
        )
        attendee = Member(region_id=region.id, full_name="Участник Учебный")
        session.add_all([template, attendee])
        await session.flush()
        earlier = Event(region_id=region.id, title="Первая запись", date=slot, recurrence_parent_id=template.id)
        duplicate = Event(region_id=region.id, title="Исторический дубль", date=slot, recurrence_parent_id=template.id)
        session.add_all([earlier, duplicate])
        await session.flush()
        attendance = EventAttendance(event_id=duplicate.id, member_id=attendee.id, attended=True)
        session.add(attendance)
        await session.flush()
        earlier_id, duplicate_id, attendance_id = earlier.id, duplicate.id, attendance.id
        template_id, region_id = template.id, region.id
        await session.commit()

    # The fixture initially creates the latest schema. Restore the exact
    # relevant legacy shape and run the real upgrade on it twice.
    async with database_engine.begin() as conn:
        await conn.execute(text("DROP INDEX uq_events_recurrence_occurrence"))
        await conn.execute(text("ALTER TABLE events DROP COLUMN recurrence_occurrence_key"))
        await migrate_on_connection(conn)
    async with database_engine.begin() as conn:
        await migrate_on_connection(conn)

    async with make_session() as session:
        earlier = await session.get(Event, earlier_id)
        duplicate = await session.get(Event, duplicate_id)
        assert earlier.recurrence_occurrence_key == "2026-02-09"
        assert duplicate.recurrence_occurrence_key == f"legacy:{duplicate_id}"
        assert (await session.get(EventAttendance, attendance_id)).event_id == duplicate_id
        duplicate.date = date(2026, 3, 10)
        reopened_slot = Event(region_id=region_id, title="Записано старой версией", date=slot,
                              recurrence_parent_id=template_id)
        session.add(reopened_slot)
        await session.flush()
        reopened_id = reopened_slot.id
        await session.commit()

    async with database_engine.begin() as conn:
        await migrate_on_connection(conn)
    async with make_session() as session:
        assert (await session.get(Event, earlier_id)).recurrence_occurrence_key == "2026-02-09"
        assert (await session.get(Event, duplicate_id)).recurrence_occurrence_key == f"legacy:{duplicate_id}"
        assert (await session.get(Event, reopened_id)).recurrence_occurrence_key == f"legacy:{reopened_id}"
        template = await session.get(Event, template_id)
        template.recurrence_until = date(2026, 2, 16)
        await session.commit()
        created = await materialize_event(session, template, today=start)
        assert [event.date for event in created] == [date(2026, 2, 16)]


async def test_migration_preserves_historical_duplicate_events_and_links():
    await check_legacy_occurrence_backfill(async_session, engine)

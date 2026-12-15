"""Aggregate, read-only review of synthetic historical anomalies."""
from contextlib import closing
from datetime import date
import json
from pathlib import Path
import sqlite3

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import create_async_engine

from database.db import engine
from database.models import (
    Event, EventAttendance, Member, MembershipApplication, UniversityCell,
)
from scripts.report_data_quality import inspect_copy, local_copy_url
from services.data_quality import quality_counts


def fixture_path():
    assert engine.url.get_backend_name() == "sqlite"
    path = Path(engine.url.database).resolve(strict=True)
    assert path.name == "bratstvo_test.db" and path.parent.name.startswith("cabinet-pytest-")
    return path


async def test_reject_normal_writable_connections():
    async with engine.connect() as conn:
        with pytest.raises(ValueError, match="чтения"):
            await quality_counts(conn)


async def test_report_flags_unknown_history_without_leaking_or_rewriting_rows(session, world):
    region = world["moscow"].id
    other = UniversityCell(region_id=world["tula"].id, name="Пример")
    session.add(other)
    await session.flush()
    person = Member(region_id=region, cell_id=other.id, full_name="Учебный Участник",
                    phone="короткий", course=2, graduated_university=True, birth_date=date(1880, 1, 1))
    # A member may have graduated from the association while still studying.
    student = Member(region_id=region, status="alumni", full_name="Тестовая Мария", course=4)
    legacy = MembershipApplication(region_id=region, telegram_id=7700551, full_name="Первая Заявка")
    modern = MembershipApplication(region_id=region, telegram_id=7700552, full_name="Вторая Заявка",
                                   cell_choice="cell", cell_id=None, birth_date=date(2100,1,1))
    def template(title):
        return Event(region_id=region, title=title, date=date(2026,1,1),
                     is_recurring=True, recurrence_rule="weekly")
    event = template("Учебный вальс")
    session.add_all([person,student,legacy,modern,event,template("УЧЕБНЫЙ   вальс")])
    await session.flush()
    session.add(EventAttendance(member_id=person.id,event_id=event.id,attended=False))
    await session.commit()
    copy_url = local_copy_url(fixture_path())
    report = await inspect_copy(copy_url)
    assert report == await inspect_copy(copy_url)
    assert report["similar_series_groups_for_review"] == 1
    assert report["templates_in_those_groups"] == 2
    assert report["negative_answers_without_history"] == 1
    assert report["members"]["cell_not_in_region"] == 1
    assert report["members"]["graduated_with_course_or_level"] == 1
    assert report["members"]["phone_format_for_review"] == 1
    assert report["members"]["birth_out_of_range"] == 1
    assert report["applications"]["unknown_original_choice"] == 1
    assert report["applications"]["legacy_without_cell"] == 1
    assert report["applications"]["legacy_with_cell"] == 0
    assert report["applications"]["legacy_pending_without_cell"] == 1
    assert report["applications"]["birth_out_of_range"] == 1
    assert report["applications"]["choice_conflict"] == 1
    serialized = json.dumps(report, ensure_ascii=False)
    for private in [person.full_name, person.phone, "7700551", "1880", event.title]:
        assert private not in serialized
    assert await session.scalar(select(EventAttendance.attended)) is False
    assert len(list(await session.scalars(select(Event.id)))) == 2
    await session.refresh(legacy)
    assert legacy.cell_choice is None


async def test_snapshot_without_new_columns_is_not_modified(tmp_path):
    source = tmp_path / "earlier snapshot.db"
    db = create_async_engine(f"sqlite+aiosqlite:///{source.as_posix()}")
    try:
        # Simulate the encrypted schema before the explicit cell choice.
        with closing(sqlite3.connect(fixture_path())) as origin, closing(sqlite3.connect(source)) as target:
            origin.backup(target)
        async with db.begin() as conn:
            await conn.exec_driver_sql("ALTER TABLE membership_applications DROP COLUMN cell_choice")
            await conn.exec_driver_sql("DROP INDEX ix_universities_name_key")
            await conn.exec_driver_sql("ALTER TABLE universities DROP COLUMN name_key")
    finally:
        await db.dispose()
    before = source.read_bytes()
    report = await inspect_copy(local_copy_url(source))
    assert report["applications"]["total"] == 0
    assert source.read_bytes() == before

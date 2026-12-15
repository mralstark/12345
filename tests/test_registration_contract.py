"""Application rules shared by new signups, editing and approval."""
from datetime import date

import pytest
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import create_async_engine

from api.routers import register
from database.models import (
    APPLICATION_STATE_PENDING, Member, MembershipApplication, University, UniversityCell, User,
)
from scripts import migrate_application_choice
from scripts.release_migrations import STEPS
from services.application_validation import normalize_application_name, validate_application
from services.applications import approve_application
from tests.conftest import login, login_as_identity


def enrollment(world, **overrides):
    return {
        "region_id": world["moscow"].id,
        "full_name": "  О’Коннор    Анна-Мария ",
        "birth_date": "29.02.2000",
        "phone": "+79000001100",
        "university_name": "Фиктивный вуз для проверки",
        "faculty": "Факультет 12",
        "course": 2,
        "education_level": "bachelor",
        "status": "activist",
        **overrides,
    }


@pytest.mark.parametrize("automatic", [False, True])
@pytest.mark.parametrize("choose_cell", [False, True])
async def test_location_independent_of_studies_on_approval_and_later_edit(
    client, session, world, monkeypatch, automatic, choose_cell,
):
    # Neither a different university nor a different city implies a new cell.
    elsewhere = University(name="Тульский учебный вуз", region_id=world["tula"].id)
    session.add(elsewhere)
    await session.commit()
    expected = world["mgimo"].id if choose_cell else None
    before = set(await session.scalars(select(UniversityCell.id)))
    uid = 9881201
    login_as_identity(uid)
    if automatic:
        monkeypatch.setattr(register, "AUTO_FEDERAL_TELEGRAM_IDS", {uid})
    payload = enrollment(world, cell_id=expected, university_id=elsewhere.id, university_name=elsewhere.name)
    response = await client.post("/api/register/submit", json=payload)
    assert response.status_code == 200, response.text
    submitted = (await session.scalars(select(MembershipApplication))).one()
    assert submitted.cell_choice == ("cell" if choose_cell else "region")
    assert submitted.full_name == "О’Коннор Анна-Мария"
    if automatic:
        user = (await session.scalars(select(User).where(User.telegram_id == uid))).one()
    else:
        user = await approve_application(session, submitted.id, world["leader_moscow"].id)
    member = await session.get(Member, user.member_id)
    assert member.cell_id == expected
    assert member.university_id == elsewhere.id
    login(world["leader_moscow"])
    edited = await client.patch(f"/api/members/{member.id}", json={"faculty":"Другой факультет"})
    assert edited.status_code == 200, edited.text
    await session.refresh(member)
    assert member.cell_id == expected and member.faculty == "Другой факультет"
    assert set(await session.scalars(select(UniversityCell.id))) == before


@pytest.mark.parametrize("action", ["archive", "move"])
async def test_changed_cell_stops_approval_and_preserves_pending_application(client, session, world, action):
    cell = world["mgimo"]
    login_as_identity(9881202)
    response = await client.post("/api/register/submit", json=enrollment(world, cell_id=cell.id))
    assert response.status_code == 200
    application = (await session.scalars(select(MembershipApplication))).one()
    if action == "archive":
        cell.is_active = False
    else:
        cell.region_id = world["tula"].id
    await session.commit()

    login(world["leader_moscow"])
    result = await client.post(f"/api/applications/{application.id}/approve")
    assert result.status_code == 400
    await session.refresh(application)
    assert application.state == APPLICATION_STATE_PENDING
    assert not (await session.scalars(select(Member))).all()
    assert not await session.scalar(select(User.id).where(User.telegram_id == 9881202))


@pytest.mark.parametrize("invalid", [
    {"course":True}, {"course":2.0}, {"course":"2"}, {"course":0},
    {"graduated_university":"false"}, {"faculty":"2026"},
])
async def test_invalid_contract_creates_neither_application_nor_university(client, session, world, invalid):
    login_as_identity(9881203)
    response = await client.post("/api/register/submit", json=enrollment(world, **invalid))
    assert response.status_code in {400,422}
    assert await session.scalar(select(MembershipApplication.id)) is None
    assert await session.scalar(select(University.id)) is None


def test_final_validation_keeps_old_incomplete_records_editable_but_checks_new_ones():
    legacy = MembershipApplication(full_name="Иван Петров", member_status="activist")
    validate_application(legacy, {"faculty":"История"})
    modern = MembershipApplication(
        cell_choice="region", full_name="Иван Петров", faculty="История", member_status="activist",
        phone="+79000001100", birth_date=date(2000,1,1), course=2, education_level="bachelor",
    )
    for field in ("phone", "faculty", "birth_date", "course", "education_level"):
        with pytest.raises(ValueError):
            validate_application(modern, {field:None})
    with pytest.raises(ValueError):
        validate_application(modern, {"graduated_university":True, "workplace":"Фирма"})
    validate_application(modern, {
        "graduated_university":True, "workplace":"Фирма", "course":None, "education_level":None,
    })
    assert modern.course == 2  # validation is side-effect free
    assert normalize_application_name("  李   小明 ") == "李 小明"


async def test_approval_rechecks_existing_conflicting_course(session, world):
    malformed = MembershipApplication(
        full_name="Выпускник Иван", region_id=world["moscow"].id, telegram_id=9881204,
        graduated_university=True, course=3, workplace="Фирма",
    )
    session.add(malformed)
    await session.commit()
    with pytest.raises(ValueError, match="курс"):
        await approve_application(session, malformed.id, world["leader_moscow"].id)
    assert malformed.state == APPLICATION_STATE_PENDING
    assert not (await session.scalars(select(Member))).all()


async def test_choice_migration_preserves_historical_rows_and_replays(tmp_path, monkeypatch):
    assert ("migrate_application_choice", {}) in STEPS
    db = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path / 'old-applications.db').as_posix()}")
    monkeypatch.setattr(migrate_application_choice, "engine", db)
    try:
        async with db.begin() as conn:
            await conn.execute(text("CREATE TABLE membership_applications (id INTEGER PRIMARY KEY, cell_id INTEGER)"))
            await conn.execute(text("INSERT INTO membership_applications VALUES (1,NULL),(2,9)"))
        await migrate_application_choice.migrate()
        async with db.begin() as conn:
            await conn.execute(text("INSERT INTO membership_applications VALUES (3,NULL,'region'),(4,9,'cell')"))
        await migrate_application_choice.migrate()
        async with db.connect() as conn:
            rows = await conn.execute(text("SELECT id,cell_id,cell_choice FROM membership_applications ORDER BY id"))
            assert rows.all() == [(1,None,None),(2,9,None),(3,None,'region'),(4,9,'cell')]
            # Additive schema remains readable by a release without the new column.
            legacy = await conn.execute(text("SELECT id,cell_id FROM membership_applications ORDER BY id"))
            assert legacy.all() == [(1,None),(2,9),(3,None),(4,9)]
    finally:
        await db.dispose()

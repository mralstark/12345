"""Личный кабинет и назначение управленческой роли: только повышение уже
саморегистрированного человека из состава (services/admin_actions.py::
_resolve_or_promote) — назначить роль тому, кто ещё не проходил
саморегистрацию, нельзя. self-service правка своих же данных через
/api/profile."""

import asyncio

import pytest
from fastapi import HTTPException
from sqlalchemy import select, update

from api.routers.profile import _own_member
from database.db import async_session
from database.models import ROLE_LEADER, ROLE_PARTICIPANT, Member, Region, University, UniversityCell, User
from services.admin_actions import create_leader
from tests.conftest import login


@pytest.fixture
async def plain_member(session, world):
    """Человек в составе Москвы без какого-либо аккаунта — ещё не проходил
    саморегистрацию."""
    member = Member(region_id=world["moscow"].id, full_name="Волков Михаил")
    session.add(member)
    await session.commit()
    await session.refresh(member)
    return member


async def _self_register(session, member, telegram_id=555555):
    """То, что реально оставляет после себя саморегистрация
    (services/applications.py::approve_application) — участник с аккаунтом
    и уже известным telegram_id."""
    user = User(full_name=member.full_name, role=ROLE_PARTICIPANT, member_id=member.id, telegram_id=telegram_id)
    session.add(user)
    await session.commit()
    await session.refresh(user)
    return user


async def test_create_leader_rejects_member_without_account(session, world, plain_member):
    """Человек есть в «Составе», но ещё не саморегистрировался — назначить
    роль нельзя, пока он сам не пройдёт регистрацию по ссылке региона."""
    region = await session.get(Region, world["moscow"].id)

    with pytest.raises(ValueError):
        await create_leader(session, region.id, member_id=plain_member.id)


async def test_create_leader_promotes_existing_cabinet_in_place(session, world, plain_member):
    """У человека уже есть аккаунт (саморегистрация) — назначение
    руководителем не создаёт второй, а повышает роль на месте."""
    cabinet_user = await _self_register(session, plain_member)

    region = await session.get(Region, world["moscow"].id)

    promoted = await create_leader(session, region.id, member_id=plain_member.id)

    assert promoted.id == cabinet_user.id  # тот же самый User, не новый
    assert promoted.role == ROLE_LEADER
    assert promoted.telegram_id == cabinet_user.telegram_id  # не тронут

    users_for_member = (
        await session.execute(select(User).where(User.member_id == plain_member.id))
    ).scalars().all()
    assert len(users_for_member) == 1


async def test_create_leader_rejects_promoting_superuser(session, world, plain_member):
    su_member = Member(region_id=world["moscow"].id, full_name="Другой Суперюзер")
    session.add(su_member)
    await session.flush()
    world["superuser"].member_id = su_member.id
    await session.commit()

    region = await session.get(Region, world["moscow"].id)

    with pytest.raises(ValueError):
        await create_leader(session, region.id, member_id=su_member.id)


# --- API /profile -----------------------------------------------------------


async def test_profile_self_edit_persists_to_same_member(client, session, world, plain_member):
    user = await _self_register(session, plain_member)
    login(user)

    resp = await client.get("/api/profile/me")
    assert resp.status_code == 200
    assert resp.json()["full_name"] == plain_member.full_name
    assert resp.json()["region_name"] == "Москва"

    patched = await client.patch("/api/profile/me", json={"workplace": "Тестовая компания"})
    assert patched.status_code == 200
    assert patched.json()["workplace"] == "Тестовая компания"

    await session.refresh(plain_member)
    assert plain_member.workplace == "Тестовая компания"


async def test_profile_concurrent_edits_compare_only_written_fields(client, session, plain_member):
    user = await _self_register(session, plain_member)
    login(user)
    current = (await client.get("/api/profile/me")).json()

    def edit(field, value):
        return client.patch("/api/profile/me", json={
            field: value, "expected": {"id": current["id"], field: current[field]},
        })

    first, second = await asyncio.gather(edit("faculty", "Первый"), edit("faculty", "Второй"))
    assert sorted([first.status_code, second.status_code]) == [200, 409]
    saved = next(r.json()["faculty"] for r in (first, second) if r.status_code == 200)
    assert saved not in next(r.text for r in (first, second) if r.status_code == 409)
    replay = await edit("faculty", saved)
    assert replay.status_code == 200
    separate = await asyncio.gather(edit("workplace", " Библиотека "), edit("telegram_username", "example_user"))
    assert [r.status_code for r in separate] == [200, 200]
    refreshed = (await client.get("/api/profile/me")).json()
    assert (refreshed["faculty"], refreshed["workplace"], refreshed["telegram_username"]) == (saved, "Библиотека", "@example_user")


async def test_profile_guard_checks_related_fields_and_current_access(client, session, plain_member):
    plain_member.course = 2
    plain_member.education_level = "master"
    plain_member.workplace = "Работа"
    user = await _self_register(session, plain_member)
    login(user)
    url = "/api/profile/me"
    expected = {"id": plain_member.id, "course": 2, "education_level": "bachelor", "graduated_university": False}
    stale = await client.patch(url, json={"course": None, "graduated_university": True, "expected": expected})
    assert stale.status_code == 409
    assert (await client.get(url)).json()["course"] == 2
    expected["education_level"] = "master"
    ok = await client.patch(url, json={"course": None, "graduated_university": True, "expected": expected})
    assert ok.status_code == 200 and ok.json()["education_level"] is None
    wrong_region = {"id": plain_member.id, "region_id": -1, "university_id": None}
    assert (await client.patch(url, json={"university_id": None, "expected": wrong_region})).status_code == 409

    payload = {"faculty": "Первый", "expected": {"id": plain_member.id, "faculty": None}}
    headers = {"Idempotency-Key": "synthetic-profile-retry-1"}
    assert (await client.patch(url, json=payload, headers=headers)).status_code == 200
    user.is_active = False
    await session.commit()
    denied = await client.patch(url, json=payload, headers=headers)
    assert denied.status_code == 403 and "Первый" not in denied.text


async def test_profile_relinked_while_authenticated_user_is_in_session(session, world, plain_member):
    user = await _self_register(session, plain_member)
    replacement = Member(region_id=world["moscow"].id, full_name="Другой Участник")
    session.add(replacement)
    await session.commit()
    async with async_session() as other:
        await other.execute(update(User).where(User.id == user.id).values(member_id=replacement.id))
        await other.commit()
    assert user.member_id == plain_member.id
    with pytest.raises(HTTPException) as denied:
        await _own_member(user, session, lock=True)
    assert denied.value.status_code == 403


async def test_own_profile_shows_saved_education_and_workplace(client, session, world, plain_member):
    university = University(name="Профильный университет", region_id=world["moscow"].id)
    session.add(university)
    await session.flush()
    plain_member.university_id = university.id
    plain_member.faculty = "Экономический"
    plain_member.graduated_university = True
    plain_member.workplace = "Тестовая компания"
    user = await _self_register(session, plain_member)
    login(user)

    profile = (await client.get("/api/profile/me")).json()
    rows = {(row["label"], row["value"]) for row in profile["education"]}
    assert ("Обучение", "вуз окончен") in rows
    assert ("Место работы", "Тестовая компания") in rows


async def test_profile_rejects_foreign_university_and_invalid_education(client, session, world, plain_member):
    user = await _self_register(session, plain_member)
    foreign = University(name="Вуз другого региона", region_id=world["tula"].id)
    session.add(foreign)
    await session.commit()
    await session.refresh(foreign)
    login(user)

    wrong_university = await client.patch("/api/profile/me", json={"university_id": foreign.id})
    assert wrong_university.status_code == 400
    wrong_level = await client.patch("/api/profile/me", json={"education_level": "unknown"})
    assert wrong_level.status_code == 400


async def test_graduated_profile_cannot_clear_workplace(client, session, world, plain_member):
    plain_member.graduated_university = True
    plain_member.workplace = "Работа"
    user = await _self_register(session, plain_member)
    login(user)

    response = await client.patch("/api/profile/me", json={"workplace": None})
    assert response.status_code == 400
    await session.refresh(plain_member)
    assert plain_member.workplace == "Работа"


async def test_profile_404_without_member_link(client, world):
    """superuser не привязан ни к одному Member — у него личного кабинета нет."""
    login(world["superuser"])
    resp = await client.get("/api/profile/me")
    assert resp.status_code == 404


async def test_context_me_reports_has_personal_cabinet(client, session, world, plain_member):
    user = await _self_register(session, plain_member)
    login(user)
    resp = await client.get("/api/me")
    assert resp.status_code == 200
    assert resp.json()["has_personal_cabinet"] is True
    assert resp.json()["personal_status"] == plain_member.status
    assert resp.json()["role"] == ROLE_PARTICIPANT

    login(world["superuser"])
    resp2 = await client.get("/api/me")
    assert resp2.json()["has_personal_cabinet"] is False
    assert resp2.json()["personal_status"] is None


@pytest.mark.parametrize("status", ["activist", "member", "alumni"])
async def test_personal_status_tracks_membership_regardless_of_management_role(
    client, session, world, plain_member, status,
):
    plain_member.status = status
    user = await _self_register(session, plain_member)
    login(user)
    assert (await client.get("/api/me")).json()["personal_status"] == status
    await create_leader(session, world["moscow"].id, member_id=plain_member.id)
    await session.refresh(user)
    login(user)
    me = (await client.get("/api/me")).json()
    assert me["role"] == ROLE_LEADER
    assert me["personal_status"] == status
    assert me["has_personal_cabinet"] is True


async def test_profile_university_edit_preserves_authorized_cell(client, session, world, plain_member):
    original_cell = world["mgimo"]
    other_university = University(region_id=original_cell.region_id, name="Учебный вуз")
    session.add(other_university)
    await session.flush()
    session.add(UniversityCell(
        region_id=original_cell.region_id, university_id=other_university.id, name=other_university.name,
    ))
    plain_member.cell_id = original_cell.id
    await session.commit()
    user = await _self_register(session, plain_member)

    login(user)
    response = await client.patch("/api/profile/me", json={"university_id": other_university.id})
    assert response.status_code == 200
    assert response.json()["university_id"] == other_university.id
    assert response.json()["cell_id"] == original_cell.id

    response = await client.patch("/api/profile/me", json={"university_id": None})
    assert response.status_code == 200
    assert response.json()["university_id"] is None
    await session.refresh(plain_member)
    assert plain_member.cell_id == original_cell.id

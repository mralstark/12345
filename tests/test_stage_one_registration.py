"""Form and reviewer integration checks derived from the December readiness audit."""
from datetime import date
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select

import handlers.apply as editor
from database.models import (
    ExternalIdentity, Member, MembershipApplication, TelegramPhoneVerification, University, User,
)
from tests.conftest import login, login_as_identity
from utils.parser import normalize_phone


@pytest.fixture
async def signup(session, world):
    university = University(name="Учебный университет проверки", region_id=world["moscow"].id)
    session.add(university)
    await session.commit()
    return dict(
        full_name="Иванова Анна", birth_date="29.02.2000", phone="+79000001000",
        faculty="Исторический", course=2, education_level="bachelor", status="activist",
        region_id=world["moscow"].id, university_id=university.id,
        university_name=university.name, cell_id=None,
    )


@pytest.mark.parametrize("changes", [
    {"full_name":"12345"}, {"full_name":"Я"}, {"birth_date":"29.02.2025"},
    {"birth_date":"01.01.2090"}, {"course":7}, {"faculty":"   "},
    {"graduated_university":True, "workplace":"Учебный центр", "status":"alumni"},
])
async def test_invalid_signup_never_reaches_queue(client, session, signup, changes):
    login_as_identity(9911200)
    response = await client.post("/api/register/submit", json={**signup, **changes})
    assert response.status_code in {400,422}
    assert not await session.scalar(select(MembershipApplication.id))


async def test_partial_review_checks_final_record_and_keeps_region(client, session, world, signup):
    login_as_identity(9911201)
    response = await client.post("/api/register/submit", json=signup)
    assert response.status_code == 200
    application = (await session.scalars(select(MembershipApplication))).one()
    login(world["leader_moscow"])
    url = f"/api/applications/{application.id}"
    for field, value in [("full_name","12345"), ("faculty"," "), ("phone",None), ("birth_date",None),
                         ("birth_date",0), ("birth_date","27"), ("birth_date","2025-02-29")]:
        invalid = await client.patch(url, json={field:value, "workplace":"Не сохранять"})
        assert invalid.status_code in {400,422}
        await session.refresh(application)
        assert application.workplace is None
    changed = await client.patch(url, json={"full_name":"  О’Коннор    Анна-Мария "})
    assert changed.status_code == 200
    assert (await client.post(url+"/approve")).status_code == 200
    user = await session.scalar(select(User).where(User.telegram_id == 9911201))
    member = await session.get(Member, user.member_id)
    assert member.full_name == user.full_name == "О’Коннор Анна-Мария"
    assert member.cell_id is None and member.university_id == signup["university_id"]


@pytest.fixture
async def review(session, world):
    row = MembershipApplication(
        full_name="Учебная Анна", region_id=world["moscow"].id, telegram_id=9911555,
        phone="+442079460958", birth_date=date(2000,2,20), faculty="Исторический",
    )
    session.add_all([row, TelegramPhoneVerification(telegram_id=row.telegram_id, phone=row.phone)])
    await session.commit()
    return row


@pytest.mark.parametrize("raw,canonical", [
    ("+44 20 7946 0958","+442079460958"), ("8 (900) 000-00-01","+79000000001"),
    ("+7 900 000 00 01","+79000000001"), ("9000000001","+79000000001"),
    ("+81 312 345 678","+81312345678"), ("+45 12 34 56 78","+4512345678"),
])
def test_phone_with_explicit_country_code_is_not_local(raw, canonical):
    assert normalize_phone(raw) == canonical


async def test_faculty_edit_leaves_phone_and_manual_change_does_not_inherit_proof(client, session, world, review):
    login(world["leader_moscow"])
    url = f"/api/applications/{review.id}"
    before = review.phone
    response = await client.patch(url, json={"faculty":"Другой факультет"})
    assert response.status_code == 200
    assert response.json()["phone_verified"] is True
    assert response.json()["phone"] == before
    for invalid in ("+44 letters 2079460958", "++79000000000", "12"):
        bad = await client.patch(url, json={"phone":invalid})
        assert bad.status_code in {400,422}
    await session.refresh(review)
    assert review.phone == before and review.faculty == "Другой факультет"

    changed = await client.patch(url, json={"phone":"8 (900) 000-00-01"})
    assert changed.status_code == 200
    assert changed.json()["phone"] == "+79000000001"
    assert changed.json()["phone_verified"] is False
    current = (await client.get("/api/applications/pending")).json()["items"][0]
    assert current["contact_note"] and current["phone_verified"] is False
    assert (await session.get(TelegramPhoneVerification, review.telegram_id)).phone == before


async def test_manual_phone_never_inherits_a_different_identity_verification(client, session, world, review):
    person = ExternalIdentity(provider="vk", subject="editor-qa", verified_phone="+79000000002")
    session.add(person)
    await session.flush()
    request = MembershipApplication(full_name="Вторая Заявка", region_id=review.region_id,
                                    external_identity_id=person.id, phone=review.phone)
    session.add(request)
    await session.commit()
    login(world["leader_moscow"])
    pending = (await client.get("/api/applications/pending")).json()["items"]
    assert {item["id"]:item["phone_verified"] for item in pending} == {review.id:True, request.id:False}
    result = await client.patch(f"/api/applications/{request.id}", json={"phone":person.verified_phone})
    assert result.json()["phone_verified"] is True


def bot_context(world, row, field, raw):
    leader = world["leader_moscow"]
    state = SimpleNamespace(
        get_data=AsyncMock(return_value={"field":field, "application_id":row.id}),
        clear=AsyncMock(),
    )
    message = SimpleNamespace(text=raw, answer=AsyncMock(),
                              from_user=SimpleNamespace(id=leader.telegram_id, full_name=leader.full_name))
    return message, state


@pytest.mark.parametrize("bad", ["27","31.12.2027","01.01.1899","29.02.2025","не помню",""])
async def test_bot_retries_birth_edit_on_same_application(session, world, review, bad, monkeypatch):
    monkeypatch.setattr(editor, "tz_today", lambda:date(2026,12,15))
    message, state = bot_context(world, review, "birth", bad)
    await editor.edit_field_apply(message, state)
    state.clear.assert_not_awaited()
    assert "ещё раз" in message.answer.await_args.args[0]
    await session.refresh(review)
    assert review.birth_date == date(2000,2,20)
    message.text = "29.02.2000"
    await editor.edit_field_apply(message, state)
    state.clear.assert_awaited_once()
    await session.refresh(review)
    assert review.birth_date == date(2000,2,29)


@pytest.mark.parametrize("field,bad", [("name","111"),("phone","123"),("faculty","123")])
async def test_bot_invalid_change_keeps_form_until_cancel(session, world, review, field, bad):
    message, state = bot_context(world, review, field, bad)
    await editor.edit_field_apply(message, state)
    state.clear.assert_not_awaited()
    message.text = "Отмена"
    await editor.edit_field_apply(message, state)
    state.clear.assert_awaited_once()
    await session.refresh(review)
    assert review.full_name == "Учебная Анна" and review.phone == "+442079460958"
    assert review.faculty == "Исторический"


async def test_bot_cancel_button_leaves_other_edit_untouched(world, review):
    callback = SimpleNamespace(
        from_user=SimpleNamespace(id=world["leader_moscow"].telegram_id, full_name="Иванов Иван"),
        data=f"apply:back:{review.id}", answer=AsyncMock(), message=SimpleNamespace(edit_text=AsyncMock()),
    )
    _, state = bot_context(world, review, "birth", "27")
    state.get_state = AsyncMock(return_value=editor.ApplicationEditStates.waiting_value.state)
    state.get_data.return_value = {"application_id":review.id + 1}
    await editor.back_to_review(callback, state)
    state.clear.assert_not_awaited()
    state.get_data.return_value = {"application_id":review.id}
    await editor.back_to_review(callback, state)
    state.clear.assert_awaited_once()


async def test_bot_corrected_contact_requires_own_verification(session, world, review):
    message, state = bot_context(world, review, "phone", "+81 312 345 678")
    await editor.edit_field_apply(message, state)
    state.clear.assert_awaited_once()
    await session.refresh(review)
    assert review.phone == "+81312345678"
    assert "Уточните номер" in message.answer.await_args.args[0]
    verified = await session.get(TelegramPhoneVerification, review.telegram_id)
    assert verified.phone == "+442079460958"

"""Ordinary role changes and text round trips on isolated user fixtures."""
from datetime import date
import csv
import html
import io
import logging

from openpyxl import load_workbook
import pytest
from sqlalchemy import select

from database.models import Member, MembershipApplication, University, User
from handlers.apply import _render_application_text
from tests.conftest import login
from tests.test_export_security import _report
from tests.test_vk_login import tma
from utils.csv_export import build_transactions_csv
from utils.report_export import build_region_xlsx


@pytest.mark.parametrize("role,can_view,can_edit", [
    ("leader_moscow", True, True), ("leader_tula", False, False),
    ("coordinator", True, False), ("federal", True, False),
    ("cell_leader", True, True), ("superuser", True, True),
    ("participant", False, False),
])
async def test_roster_read_and_save_matrix(client, session, world, role, can_view, can_edit):
    region = world["moscow"].id
    own = Member(region_id=region, cell_id=world["mgimo"].id, full_name="Участник Учебный")
    other = Member(region_id=region, full_name="Региональная Участница")
    session.add_all((own, other))
    await session.flush()
    if role == "participant":
        user = User(role=role, full_name=own.full_name, member_id=own.id, telegram_id=9914567)
        session.add(user)
    else:
        user = world[role]
    await session.commit()
    login(user)
    for view in ("summary","options","full"):
        response = await client.get("/api/members",params={"region_id":region,"view":view})
        assert response.status_code == (200 if can_view else 403)
        if can_view:
            keys = {item["id"] for item in response.json()["items"]}
            assert keys == ({own.id} if role == "cell_leader" else {own.id,other.id})
        else:
            assert own.full_name not in response.text
    card = f"/api/members/{own.id}"
    assert (await client.get(card,params={"region_id":region})).status_code == (200 if can_view else 403)
    saved = await client.patch(card, json={"faculty":"Обновлённый факультет"})
    assert saved.status_code == (200 if can_edit else 403)
    await session.refresh(own)
    assert own.faculty == ("Обновлённый факультет" if can_edit else None)


async def test_roster_links_and_pending_writes_after_region_change(client, session, world):
    who = world["leader_moscow"]
    region = world["moscow"]
    entry = Member(region_id=region.id, full_name="Учебный Пётр", comment="Без изменений")
    school = University(region_id=region.id, name="Вуз «Образец»")
    session.add_all([entry, school])
    await session.commit()
    login(who)
    path = f"/api/members/{entry.id}"
    params = {"region_id":region.id}
    assert (await client.get(path,params=params)).status_code == 200
    assert (await client.get("/api/universities/manage",params=params)).status_code == 200
    region.leader_user_id = None
    await session.commit()
    assert (await client.get(path,params=params)).status_code == 403
    for _ in range(2):
        assert (await client.patch(path,json={"comment":"Исправить"})).status_code == 403
    assert (await client.get("/api/universities/manage",params=params)).status_code == 403
    assert (await client.patch(f"/api/universities/{school.id}",json={"is_active":False})).status_code == 403
    await session.refresh(entry)
    await session.refresh(school)
    assert entry.comment == "Без изменений" and school.is_active


async def test_catalogue_and_roster_require_a_session(client):
    for path in ("/api/members?region_id=1", "/api/members/1?region_id=1",
                 "/api/universities", "/api/universities/manage?region_id=1", "/api/register/universities"):
        assert (await client.get(path)).status_code == 401


async def test_literal_names_survive_api_bot_and_exports_without_entering_audit(client, session, world, caplog):
    actor = world["leader_moscow"]
    region = world["moscow"].id
    caplog.set_level(logging.INFO, logger="uvicorn.error")
    name = "О’Коннор-Иванова Анна <Группа> & «Вальс»"
    note = "Зал № 2, 'первый' ряд"
    payload = {"region_id":region,"full_name":name, "comment":note, "faculty":"Ф" * 255}
    created = await client.post("/api/members", json=payload, headers=tma(actor))
    assert created.status_code == 200
    item = created.json()
    assert item["full_name"] == name and item["comment"] == note and item["faculty"] == "Ф"*255
    rows = (await client.get("/api/members",params={"region_id":region,"q":"О’Коннор-Иванова","view":"summary"},
                             headers=tma(actor))).json()["items"]
    assert [row["full_name"] for row in rows] == [name] and "comment" not in rows[0]
    entry = MembershipApplication(region_id=region, telegram_id=9945214, full_name=name, faculty=note)
    session.add(entry)
    await session.commit()
    message = await _render_application_text(entry)
    assert html.escape(name) in message and html.escape(note) in message
    assert "<Группа>" not in message
    book = load_workbook(io.BytesIO(build_region_xlsx(_report(name))), data_only=False)
    assert book["Состав"]["A2"].value == name and book["Состав"]["A2"].data_type == "s"
    exported = build_transactions_csv([(date(2026,1,1),"expense","Учебная",None,100,note,name)])
    assert list(csv.reader(io.StringIO(exported.decode("utf-8-sig")),delimiter=";"))[1][5:7] == [note,name]
    audit = [r.getMessage() for r in caplog.records if r.getMessage().startswith("security-audit ")]
    assert audit and all(name not in line and note not in line and "Authorization" not in line for line in audit)


@pytest.mark.parametrize("fields", [
    {"full_name":"    "}, {"full_name":"1123"}, {"full_name":"А"*129},
    {"birth_date":"2025-02-29"}, {"birth_date":"1899-12-31"}, {"birth_date":0},
    {"phone":"123"}, {"faculty":"А"*256}, {"course":True}, {"education_level":"пусто"},
    {"graduated_university":True,"course":2,"workplace":"Театр"},
])
async def test_invalid_member_values_are_rejected_on_write(client, session, world, fields):
    login(world["leader_moscow"])
    base = {"region_id":world["moscow"].id, "full_name":"Учебная Карточка"}
    assert (await client.post("/api/members", json={**base, **fields})).status_code in (400,422)
    assert not await session.scalar(select(Member.id))
    entry = Member(**base)
    session.add(entry)
    await session.commit()
    rejected = await client.patch(f"/api/members/{entry.id}",json={**fields,"comment":"Отменённая правка"})
    assert rejected.status_code in (400,422)
    await session.refresh(entry)
    assert entry.comment is None

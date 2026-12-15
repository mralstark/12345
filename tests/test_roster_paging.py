"""Regional roster read contracts, including the selectors and the editor."""
import pytest
from sqlalchemy import event as sqlalchemy_event

from database.db import engine
from database.models import Member
from services.browser_login import BROWSER_ACTOR_HEADER, COOKIE_NAME, approve, create_session
from tests.conftest import login
from utils.users import start_impersonation, stop_impersonation


@pytest.fixture
async def people(session, world):
    region_id, cell_id = world["moscow"].id, world["mgimo"].id
    names = ["Яковлев Иван", "Анна О'Коннор & «Вуз»", "Анна О'Коннор & «Вуз»", "Ёжов Юрий", "Вне ячейки"]
    rows = [
        Member(full_name=name, region_id=region_id, cell_id=None if index == 4 else cell_id,
               comment="Запись для карточки", about="Отдельная биография", phone="+79000001000",
               telegram_username="@testcard", status="activist")
        for index, name in enumerate(names)
    ]
    rows.append(Member(full_name="Закрытая запись", region_id=region_id, is_active=False))
    rows.append(Member(full_name="Другое отделение", region_id=world["tula"].id))
    session.add_all(rows)
    await session.commit()
    return rows


async def test_roster_alphabetical_pages_and_legacy_fields(client, world, people):
    login(world["leader_moscow"])
    base = {"region_id": world["moscow"].id}
    params = {**base, "view": "summary", "limit": 1}
    selected = []

    def columns(conn, cursor, statement, params, ctx, many):
        if "from members" in " ".join(statement.lower().split()):
            selected.append({item[0] for item in cursor.description})

    sqlalchemy_event.listen(engine.sync_engine, "after_cursor_execute", columns)
    try:
        for index in range(5):
            result = await client.get("/api/members", params=params)
            assert result.status_code == 200
            page = result.json()
            assert len(page["items"]) == 1
            row = page["items"][0]
            assert row["id"] == sorted(people[:5], key=lambda m: (m.full_name.casefold(), m.id))[index].id
            assert not {"comment", "about", "telegram_username", "member_inducted_at"}.intersection(row)
            assert page["total"] == 5
            assert page["has_more"] is bool(page["next_after"]) is (index < 4)
            if page["has_more"]:
                assert row["full_name"] not in page["next_after"]
                params["after"] = page["next_after"]
        assert selected and all(not {"comment", "telegram_username", "about"}.intersection(s) for s in selected)
    finally:
        sqlalchemy_event.remove(engine.sync_engine, "after_cursor_execute", columns)
    old = (await client.get("/api/members", params=base)).json()["items"][0]
    assert old["telegram_username"] == "@testcard" and old["comment"] == "Запись для карточки"
    filtered = (await client.get("/api/members", params={**base, "q":"ежов", "view":"summary"})).json()
    assert [row["id"] for row in filtered["items"]] == [people[3].id]


async def test_picker_does_not_expose_extra_fields_or_drop_later_pages(client, world, people):
    login(world["cell_leader"])
    params = {"region_id":world["moscow"].id, "limit":2, "view":"options"}
    ids = []
    for _ in range(2):
        result = await client.get("/api/members", params=params)
        page = result.json()
        for row in page["items"]:
            assert set(row) == {"id","full_name"}
            ids.append(row["id"])
        params["after"] = page["next_after"]
    assert params["after"] is None
    assert ids == [row.id for row in people[:4]]


async def test_continuation_rejects_changed_filters_scope_or_anchor(client, session, world, people):
    login(world["leader_moscow"])
    params = {"region_id": world["moscow"].id, "limit":1, "view":"summary"}
    page = (await client.get("/api/members", params=params)).json()
    params["after"] = page["next_after"]
    for change in ({"q":"анна"}, {"status":"activist"}, {"view":"options"}):
        assert (await client.get("/api/members", params={**params, **change})).status_code == 409
    login(world["coordinator"])
    assert (await client.get("/api/members", params=params)).status_code == 409
    login(world["leader_moscow"])
    people[1].full_name = "Изменённая фамилия"
    await session.commit()
    assert (await client.get("/api/members", params=params)).status_code == 409


async def test_roster_revocation_hides_next_page_and_card(client, session, world, people):
    login(world["cell_leader"])
    region = world["moscow"].id
    card = f"/api/members/{people[1].id}"
    params = {"region_id":region, "limit":1, "view":"summary"}
    for _ in range(2):
        response = await client.get("/api/members", params=params)
        assert response.status_code == 200
        params["after"] = response.json()["next_after"]
    info = await client.get(card,params={"region_id":region})
    assert info.json()["comment"] == "Запись для карточки"
    for other in people[4:]:
        assert (await client.get(f"/api/members/{other.id}",params={"region_id":region})).status_code == 404
    people[1].cell_id = None
    await session.commit()
    assert (await client.get(card,params={"region_id":region})).status_code == 404
    world["mgimo"].is_active = False
    await session.commit()
    assert (await client.get("/api/members", params=params)).status_code == 403
    assert (await client.get(card,params={"region_id":region})).status_code == 403
    assert (await client.get("/api/members", params={"region_id":region,"view":"options"})).status_code == 403


async def test_roster_continuation_does_not_cross_browser_accounts_or_view_as(client, session, world, people):
    async def sign_in(user):
        secret, grant, _ = await create_session()
        assert await approve(grant, user)
        client.cookies.set(COOKIE_NAME, secret)

    owner, leader = world["superuser"], world["cell_leader"]
    params = {"region_id":world["moscow"].id, "limit":1, "view":"summary"}
    await sign_in(owner)
    await start_impersonation(session, owner, leader.id)
    headers = {BROWSER_ACTOR_HEADER:str(leader.id), "Origin":"http://test"}
    first = await client.get("/api/members", params=params, headers=headers)
    assert first.status_code == 200 and first.json()["total"] == 4
    params["after"] = first.json()["next_after"]
    second = await client.get("/api/members", params=params, headers=headers)
    assert second.status_code == 200 and second.json()["items"][0]["id"] == people[2].id
    await stop_impersonation(session, owner)
    changed = await client.get("/api/members", params=params, headers=headers)
    assert changed.status_code == 409 and "items" not in changed.json()
    await sign_in(leader)
    assert (await client.get("/api/members", params=params, headers=headers)).status_code == 409

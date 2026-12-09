from sqlalchemy import event as sqlalchemy_event

from database.db import engine
from database.models import Member, UniversityCell, User
from tests.conftest import login


async def test_member_picker_projects_names_and_preserves_search_scope(client, session, world):
    region_id = world["moscow"].id
    other_region_id = world["tula"].id
    own_cell = world["mgimo"].id
    sibling = UniversityCell(region_id=region_id, name="Другая учебная ячейка")
    session.add(sibling)
    await session.flush()

    def person(name, *, cell=own_cell, region=region_id, active=True):
        return Member(
            full_name=name, region_id=region, cell_id=cell, is_active=active,
            about="Учебное описание, которое поиску не нужно",
        )

    first = person("Ёлкин Алексей")
    duplicate = person("Ёлкин Алексей")
    plain_spelling = person("Елкин Борис")
    same_region = person("Ёлкин Кирилл", cell=sibling.id)
    foreign = person("Ёлкин Николай", cell=None, region=other_region_id)
    archived_member = person("Ёлкин Сергей", active=False)
    session.add_all((first, duplicate, plain_spelling, same_region, foreign, archived_member))
    await session.flush()
    session.add(User(full_name=first.full_name, member_id=first.id, role="participant", is_active=False))
    await session.commit()

    selections = []

    def selected_columns(_conn, cursor, statement, _params, _context, _many):
        sql = " ".join(statement.lower().split())
        if sql.startswith("select") and "from members" in sql:
            selections.append([column[0] for column in cursor.description])

    async def search(actor, selected_region=None):
        selections.clear()
        login(actor)
        params = {"q": " еЛКИН "}
        if selected_region is not None:
            params["region_id"] = selected_region
        response = await client.get("/api/members/search", params=params)
        assert response.status_code == 200
        assert selections == [["id", "full_name", "region_id"]]
        return response.json()["items"]

    def expected(member, account=False):
        return {"id": member.id, "full_name": member.full_name, "region_id": member.region_id,
                "has_account": account}

    sqlalchemy_event.listen(engine.sync_engine, "after_cursor_execute", selected_columns)
    try:
        own = [expected(plain_spelling), expected(first, True), expected(duplicate)]
        assert await search(world["cell_leader"], region_id) == own
        assert await search(world["leader_moscow"], region_id) == [*own, expected(same_region)]
        assert await search(world["federal"]) == [*own, expected(same_region), expected(foreign)]
    finally:
        sqlalchemy_event.remove(engine.sync_engine, "after_cursor_execute", selected_columns)

    login(world["cell_leader"])
    denied = await client.get("/api/members/search", params={"q": "ёлкин", "region_id": other_region_id})
    assert denied.status_code == 403

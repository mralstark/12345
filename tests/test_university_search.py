"""One catalogue across registration and regional administration."""
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import create_async_engine
import pytest

from database.models import MembershipApplication, University
from scripts import migrate_university_key
from scripts.release_migrations import STEPS
from tests.conftest import login, login_as_identity
from tests.test_registration_contract import enrollment


async def test_exact_unicode_match_precedes_limit_and_preserves_catalog_scope(client, session, world):
    region = world["tula"].id
    original = "Институт № 7 «Наука»"
    campus = University(name=original, region_id=region)
    session.add(campus)
    session.add_all(University(name=f"{n} {original}", region_id=region) for n in range(31))
    session.add(University(name="Архив " + original, region_id=region, is_active=False))
    await session.commit()
    login_as_identity(9911240)
    query = "   иНСТИТУТ   №\u00a07 «НАУКА» "
    found = await client.get("/api/register/universities", params={"q":query, "region_id":world["moscow"].id})
    assert found.status_code == 200 and len(found.json()["items"]) == 20
    assert found.json()["items"][0]["id"] == campus.id
    result = await client.post("/api/register/submit", json=enrollment(world, university_name=query))
    assert result.status_code == 200
    assert await session.scalar(select(MembershipApplication.university_id)) == campus.id

    login(world["leader_moscow"])
    assert (await client.get("/api/universities", params={
        "q":query, "region_id":world["moscow"].id,
    })).json()["items"] == []
    assert (await client.post("/api/universities", json={
        "name":query, "region_id":world["moscow"].id,
    })).status_code == 409
    login(world["leader_tula"])
    repeated = await client.post("/api/universities", json={"name":query, "region_id":region})
    assert repeated.json()["id"] == campus.id
    assert (await client.get("/api/register/universities", params={"q":"Архив "})).json()["items"] == []


async def test_search_uses_literal_text_and_renames_the_key(client, session, world):
    campus = University(name="Наука 100% и _практика", region_id=world["moscow"].id)
    session.add_all([campus, University(name="Наука 100 и практика")])
    await session.commit()
    login(world["leader_moscow"])
    for query in ["%", "_", "100%", "100% и _ПРАКТИКА"]:
        response = await client.get("/api/universities", params={"q":query})
        assert [x["id"] for x in response.json()["items"]] == [campus.id]
    url = f"/api/universities/{campus.id}"
    assert (await client.patch(url, json={"name":"  Академия   О’Брайена  "})).status_code == 200
    assert (await client.get("/api/universities", params={"q":"практика"})).json()["items"][0]["id"] != campus.id
    assert (await client.patch(url, json={"name":None})).status_code in (400,422)
    assert (await client.patch(url, json={"name":"НАУКА 100 И ПРАКТИКА"})).status_code == 409
    assert (await client.get("/api/universities", params={"q":"О’БРАЙЕНА"})).json()["items"][0]["id"] == campus.id


async def test_catalogue_upgrade_replays_and_keeps_old_ids(tmp_path, monkeypatch):
    assert ("migrate_university_key", {}) in STEPS
    db = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path/'catalogue.db').as_posix()}")
    monkeypatch.setattr(migrate_university_key, "engine", db)
    try:
        async with db.begin() as conn:
            await conn.execute(text("CREATE TABLE universities (id INTEGER PRIMARY KEY, name TEXT UNIQUE)"))
            await conn.execute(text("INSERT INTO universities VALUES(7,'Институт   Науки')"))
        await migrate_university_key.migrate()
        async with db.begin() as conn:
            assert await conn.scalar(text("SELECT name_key FROM universities WHERE id=7")) == "институт науки"
            await conn.execute(text("UPDATE universities SET name='Институт Техники' WHERE id=7"))
            await conn.execute(text("INSERT INTO universities(id,name) VALUES(8,'ИНСТИТУТ науки')"))
        await migrate_university_key.migrate()
        await migrate_university_key.migrate()
        async with db.begin() as conn:
            rows = (await conn.execute(text("SELECT id,name_key FROM universities ORDER BY id"))).all()
            assert rows == [(7,"институт техники"),(8,"институт науки")]
            await conn.execute(text("INSERT INTO universities(id,name) VALUES(9,'институт  НАУКИ')"))
        with pytest.raises(RuntimeError, match="нормализованные"):
            await migrate_university_key.migrate()
        async with db.connect() as conn:
            assert await conn.scalar(text("SELECT count(*) FROM universities")) == 3
    finally:
        await db.dispose()

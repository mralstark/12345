"""Roster forms use cabinet authentication and the effective regional scope."""

import pytest

from database.models import UniversityCell
from services.browser_login import BROWSER_ACTOR_HEADER, COOKIE_NAME, approve, create_session
from tests.test_auth import build_init_data
from utils.users import start_impersonation


async def _browser(client, account):
    secret, grant, _ = await create_session()
    assert await approve(grant, account)
    client.cookies.set(COOKIE_NAME, secret)
    return {BROWSER_ACTOR_HEADER: str(account.id), "Origin": "http://test"}


@pytest.mark.parametrize("browser", [True, False])
async def test_member_cell_options_and_assignment(client, session, world, browser):
    region = world["moscow"].id
    own = world["mgimo"]
    empty = UniversityCell(region_id=region, name="Академия")
    archived = UniversityCell(region_id=region, name="Архив", is_active=False)
    other = UniversityCell(region_id=world["tula"].id, name="Другой вуз")
    session.add_all([empty, archived, other])
    await session.commit()
    route = f"/api/cells/options?region_id={region}"
    assert (await client.get(route)).status_code == 401
    headers = (await _browser(client, world["leader_moscow"]) if browser else
               {"Authorization": "tma " + build_init_data()})
    result = await client.get(route, headers=headers)
    assert result.status_code == 200, result.text
    assert result.json() == {"items": [{"id": cell.id, "name": cell.name} for cell in (empty, own)]}
    denied = await client.get(f"/api/cells/options?region_id={world['tula'].id}", headers=headers)
    assert denied.status_code == 403
    assert other.name not in denied.text

    created = await client.post("/api/members", headers=headers, json={
        "region_id": region, "full_name": "Участник Учебный", "cell_id": empty.id,
    })
    assert created.status_code == 200, created.text
    assert created.json()["cell_id"] == empty.id
    member = f"/api/members/{created.json()['id']}"
    for cell in (other, archived):
        assert (await client.patch(member, headers=headers, json={"cell_id": cell.id})).status_code == 400
    updated = await client.patch(member, headers=headers, json={"cell_id": own.id})
    assert updated.json()["cell_id"] == own.id


async def test_options_follow_effective_account_and_allow_read_only_access(client, session, world):
    region = world["moscow"].id
    own = world["mgimo"]
    session.add(UniversityCell(region_id=region, name="Соседняя ячейка"))
    await session.commit()
    route = f"/api/cells/options?region_id={region}"
    headers = await _browser(client, world["coordinator"])
    assert len((await client.get(route, headers=headers)).json()["items"]) == 2
    data = {"region_id": region, "full_name": "Участник Учебный", "cell_id": own.id}
    assert (await client.post("/api/members", headers=headers, json=data)).status_code == 403

    headers = await _browser(client, world["superuser"])
    await start_impersonation(session, world["superuser"], world["cell_leader"].id)
    headers[BROWSER_ACTOR_HEADER] = str(world["cell_leader"].id)
    result = await client.get(route, headers=headers)
    assert result.json() == {"items": [{"id": own.id, "name": own.name}]}
    assert (await client.post("/api/members", headers=headers, json=data)).status_code == 403
    own.is_active = False
    await session.commit()
    assert (await client.get(route, headers=headers)).status_code == 403

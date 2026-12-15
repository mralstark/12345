"""Regression checks for the two original list cutoffs on synthetic data."""
import pytest

from database.models import Member, University
from tests.conftest import login, login_as_identity


async def test_university_lookup_includes_last_exact_match(client, session, world):
    region = world["moscow"].id
    login_as_identity(9911240)
    session.add_all(University(name=f"Campus {n:05d}", region_id=region) for n in range(5001))
    await session.commit()
    for title in ("Campus 00000", "Campus 05000"):
        result = await client.get("/api/register/universities", params={"q": title})
        assert result.status_code == 200
        assert [row["name"] for row in result.json()["items"]] == [title]


@pytest.mark.parametrize("mobile", [False, True])
async def test_roster_can_reach_all_1001_members_without_name_search(client, session, world, mobile):
    region = world["moscow"].id
    login(world["leader_moscow"])
    session.add_all(Member(full_name=f"Учебный Участник {n:05d}", region_id=region) for n in range(1001))
    await session.commit()
    tail = await client.get("/api/members", params={"region_id":region, "q":"Участник 01000"})
    assert tail.status_code == 200 and len(tail.json()["items"]) == 1
    ids = set()
    params = {"region_id": region}
    sizes = []
    if mobile:
        params.update(view="summary", limit=50)
    while True:
        response = await client.get("/api/members", params=params)
        assert response.status_code == 200
        page = response.json()
        assert page["total"] == 1001
        sizes.append(len(page["items"]))
        for row in page["items"]:
            assert row["id"] not in ids
            ids.add(row["id"])
        if not page.get("next_after"):
            break
        assert page["items"] and len(ids) <= 1001
        params["after"] = page["next_after"]
    assert len(ids) == 1001
    if mobile:
        assert sizes == [50] * 20 + [1]

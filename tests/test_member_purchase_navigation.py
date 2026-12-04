from database.models import Member, ShopPurchase
from tests.conftest import login


async def test_purchase_badges_use_the_same_region_and_cell_as_the_unread_list(client, session, world):
    region, cell = world["moscow"], world["mgimo"]
    inside = Member(region_id=region.id, cell_id=cell.id, full_name="В ячейке")
    outside = Member(region_id=region.id, full_name="В регионе")
    other = Member(region_id=world["tula"].id, full_name="В Туле")
    session.add_all([inside, outside, other])
    await session.flush()
    session.add(ShopPurchase(member_id=inside.id, item_id="badge", kind="physical", price_stars=7))
    for member in (inside, outside, other):
        session.add(ShopPurchase(member_id=member.id, item_id="gift", kind="physical", price_stars=5))
    await session.commit()
    url = f"/api/members?region_id={region.id}&new_purchases=true"
    login(world["cell_leader"])
    counters = (await client.get("/api/me")).json()["counters"]
    assert counters["regions"][str(region.id)]["new_purchases"] == counters["new_purchases"] == 2
    result = (await client.get(url)).json()
    assert result["new_purchases"] == 2 and [row["id"] for row in result["items"]] == [inside.id]
    assert (await client.get(f"/api/members/{outside.id}/shop-purchases")).status_code == 403
    purchases_url = f"/api/members/{inside.id}/shop-purchases"
    purchases = (await client.get(purchases_url + "?preview=true")).json()["items"]
    assert len(purchases) == 2 and all(not item["fulfilled"] for item in purchases)
    assert (await client.get(url)).json()["new_purchases"] == 2
    assert (await client.post(purchases_url + "/seen", json={"ids":[purchases[0]["id"]]})).status_code == 200
    remaining = (await client.get(url)).json()
    assert remaining["new_purchases"] == 1 and [row["id"] for row in remaining["items"]] == [inside.id]
    assert (await client.post(purchases_url + "/seen", json={"ids":[purchases[1]["id"]]})).status_code == 200
    assert (await client.get(url)).json()["new_purchases"] == 0
    leader = world["leader_moscow"]
    leader.is_federal = True
    await session.commit()
    login(leader)
    result = (await client.get(url)).json()
    assert result["new_purchases"] == 1 and [row["id"] for row in result["items"]] == [outside.id]
    other_region = world["tula"].id
    counters = (await client.get("/api/me")).json()["counters"]
    assert counters["regions"][str(other_region)]["new_purchases"] == 0 and counters["new_purchases"] == 1
    observed = (await client.get(f"/api/members?region_id={other_region}")).json()
    assert not observed["items"][0]["has_unseen_purchases"]
    observed_url = f"/api/members/{other.id}/shop-purchases"
    purchase = (await client.get(observed_url)).json()["items"][0]
    assert (await client.post(observed_url + "/seen", json={"ids":[purchase["id"]]})).status_code == 200
    login(world["leader_tula"])
    assert (await client.get(f"/api/members?region_id={other_region}")).json()["new_purchases"] == 1

"""Authors in search are derived from the caller's readable, non-deleted history."""

from services import messaging
from tests.conftest import login


async def test_authors_include_self_and_external_peer_and_follow_history_grants(client, session, world):
    reader, peer, group_owner = world["leader_moscow"], world["leader_tula"], world["coordinator"]
    code = (await messaging.invite_code(session, peer))["code"]
    room = await messaging.create_room(session, reader, "direct", invite_code=code)
    await messaging.membership(session, peer, room["id"], "accept")
    await messaging.send(session, reader, room["id"], "mine", "Моя запись")
    await messaging.send(session, peer, room["id"], "theirs", "Ответ")
    group = await messaging.create_room(session, group_owner, "group", "Обсуждение", [reader.id])
    await messaging.send(session, group_owner, group["id"], "before", "До вступления")
    await messaging.membership(session, reader, group["id"], "accept")
    await session.commit()

    login(reader)
    authors = "/api/messenger/search/authors"
    coords = {"conversation_id": group["id"]}
    assert (await client.get(authors, params=coords)).json() == {"items": [], "next_after": None}
    page = (await client.get(authors, params={"limit": 1})).json()
    following = (await client.get(authors, params={"limit": 1, "after": page["next_after"]})).json()
    assert following["next_after"] is None
    available = page["items"] + following["items"]
    assert {item["id"] for item in available} == {reader.id, peer.id}
    assert len(available) == 2
    matching = await client.get("/api/messenger/search", params={"author_id": peer.id})
    assert [item["text"] for item in matching.json()["items"]] == ["Ответ"]
    await messaging.preferences(session, reader, room["id"], hidden=True)
    await session.commit()
    directory = (await client.get("/api/messenger/conversations")).json()["items"]
    assert room["id"] not in [item["id"] for item in directory]
    grants = "/api/messenger/conversations/check-access"
    assert (await client.post(grants, json={"ids": [room["id"]]})).json() == {"ids": [room["id"]]}
    assert (await client.post(grants, json={"ids": [room["id"]] * 51})).status_code == 422

    sent = await messaging.send(session, group_owner, group["id"], "after", "Видимая запись")
    await session.commit()
    assert (await client.get(authors, params=coords)).json()["items"] == [
        {"id": group_owner.id, "name": group_owner.full_name}
    ]
    await messaging.change_message(session, group_owner, group["id"], sent["id"], "delete", version=1)
    await messaging.block(session, reader, peer.id)
    await session.commit()
    assert (await client.get(authors)).json()["items"] == []
    assert (await client.post(grants, json={"ids": [room["id"]]})).json() == {"ids": []}
    assert (await client.get(authors, params={"conversation_id": room["id"]})).status_code in (403, 404)

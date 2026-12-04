"""Authors in search are derived from the caller's readable, non-deleted history."""

from datetime import datetime

from sqlalchemy import update

from database.messaging_models import MessagingMessage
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


async def test_calendar_seeks_first_visible_message_between_local_midnights(client, session, world):
    author, reader = world["leader_moscow"], world["coordinator"]
    room = await messaging.create_room(session, author, "group", "Календарь", [reader.id])
    cid = room["id"]
    prior = await messaging.send(session, author, cid, "prior-membership", "До вступления")
    await session.execute(update(MessagingMessage).where(MessagingMessage.id == prior["id"])
                          .values(created_at=datetime(2026, 3, 28, 23)))
    await messaging.membership(session, reader, cid, "accept")
    times = [
        "2026-03-28T22:59:59",  # Previous calendar day in Europe/Berlin.
        "2026-03-28T23:00:00",  # Midnight at +01:00.
        "2026-03-29T21:59:59.999999",
        "2026-03-29T22:00:00",  # Next midnight at +02:00.
    ]
    mids = []
    for i, stamp in enumerate(times):
        message = await messaging.send(session, author, cid, f"day-{i}", f"Запись {i}")
        mids.append(message["id"])
        await session.execute(update(MessagingMessage).where(MessagingMessage.id == message["id"])
                              .values(created_at=datetime.fromisoformat(stamp)))
    await session.commit()
    login(reader)
    endpoint = f"/api/messenger/conversations/{cid}/day"
    day = {"start": "2026-03-29T00:00:00+01:00", "end": "2026-03-30T00:00:00+02:00"}
    assert (await client.get(endpoint, params=day)).json() == {"message_id": mids[1]}
    empty = {"start": "2026-03-27T00:00:00+01:00", "end": "2026-03-28T00:00:00+01:00"}
    assert (await client.get(endpoint, params=empty)).json() == {"message_id": None}
    await messaging.membership(session, author, cid, "remove", user_id=reader.id)
    await session.commit()
    assert (await client.get(endpoint, params=day)).status_code == 404

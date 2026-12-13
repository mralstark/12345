"""A feed page must not fetch a full member record for each author."""

import pytest
from sqlalchemy import event

from database.db import engine
from database.models import Member, NewsPost, ROLE_PARTICIPANT, User
from services.news import BYLINE_LOGOS, BYLINE_OTDELENIE, BYLINE_PERSONAL
from tests.conftest import login


@pytest.mark.parametrize(("path", "size"), [("/api/news", 50), ("/api/news/search", 20)])
async def test_feed_batches_distinct_authors_and_reader(client, session, world, record_property, path, size):
    reader = world["leader_moscow"]
    people = [Member(region_id=world["moscow"].id, full_name=f"Автор {i}") for i in range(size)]
    people[0].avatar_path = "avatars/fixture.jpg"
    people[0].avatar_outfit = "stolypin"
    people[1].avatar_outfit = "nicholas2"
    people[2].avatar_outfit = "stolypin"
    reader.member = Member(region_id=world["moscow"].id, full_name=reader.full_name, avatar_outfit="alexander")
    authors = [User(role=ROLE_PARTICIPANT, member=person, full_name=person.full_name) for person in people]
    posts = [
        NewsPost(author=author, text=f"Встреча {i}", byline_kind=BYLINE_OTDELENIE if i == 2 else BYLINE_PERSONAL)
        for i, author in enumerate(authors)
    ]
    session.add_all(posts)
    await session.commit()
    login(reader)
    selects = []

    def observe(connection, cursor, statement, params, context, many):
        if statement.lstrip().upper().startswith("SELECT"):
            selects.append(statement)

    event.listen(engine.sync_engine, "before_cursor_execute", observe)
    try:
        params = {"personal": True}
        if path.endswith("/search"):
            params["query"] = "Встреча"
        response = await client.get(path, params=params)
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", observe)
    assert response.status_code == 200
    data = response.json()
    items = {item["id"]: item for item in data["items"]}
    assert len(items) == size
    assert data["me_avatar"] == "/static/avatars/alexander.png"
    assert items[posts[0].id]["avatar"].startswith(f"/api/profile/avatar/{people[0].id}?t=")
    assert items[posts[1].id]["avatar"] == "/static/avatars/nicholas2.png"
    assert items[posts[2].id]["avatar"] == BYLINE_LOGOS[BYLINE_OTDELENIE]
    assert items[posts[3].id]["avatar"] is None
    assert not any(item["can_delete"] for item in items.values())
    member_reads = [stmt for stmt in selects if "FROM members" in stmt or "JOIN members" in stmt]
    record_property("selects", len(selects))
    record_property("member_reads", len(member_reads))
    assert len(member_reads) == 1, (len(member_reads), len(selects))
    assert not any(field in member_reads[0] for field in ("phone", "birth_date", "telegram_id"))


async def test_empty_feed_and_own_link_keep_current_avatar(client, session, world):
    reader = world["leader_moscow"]
    reader.member = Member(region_id=world["moscow"].id, full_name=reader.full_name, avatar_outfit="alexander")
    await session.commit()
    login(reader)
    feed = (await client.get("/api/news")).json()
    assert feed["items"] == []
    assert feed["me_avatar"] == "/static/avatars/alexander.png"

    reader.member.avatar_outfit = "nicholas2"
    post = NewsPost(author=reader, text="План заседания", byline_kind=BYLINE_PERSONAL)
    session.add(post)
    await session.commit()
    linked = (await client.get(f"/api/news/posts/{post.id}", params={"personal": True})).json()
    assert linked["me_avatar"] == linked["items"][0]["avatar"] == "/static/avatars/nicholas2.png"
    assert linked["items"][0]["can_delete"] is True

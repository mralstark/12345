import asyncio

from sqlalchemy import select

from database.models import NewsPost, NewsView
from services import news
from tests.conftest import login


async def test_concurrent_view_receipts_count_one_visible_post(client, session, world, monkeypatch):
    author = world["leader_tula"]
    reader = world["leader_moscow"]
    post = NewsPost(author_user_id=author.id, text="Учебная новость")
    draft = NewsPost(
        author_user_id=author.id, text="Учебный черновик",
        content_kind="article", publication_state="draft",
    )
    session.add_all((post, draft))
    await session.commit()

    checked = 0
    ready = asyncio.Event()
    real_can_see = news.can_see_post

    async def check_together(session, user, candidate):
        nonlocal checked
        visible = await real_can_see(session, user, candidate)
        if candidate.id == post.id:
            checked += 1
            if checked == 2:
                ready.set()
            await asyncio.wait_for(ready.wait(), timeout=10)
        return visible

    monkeypatch.setattr(news, "can_see_post", check_together)
    login(reader)
    payload = {"post_ids": [post.id, draft.id, post.id]}
    responses = await asyncio.gather(*(
        client.post("/api/news/views", json=payload) for _ in range(2)
    ))
    assert [response.status_code for response in responses] == [200, 200]
    assert all(response.json() == {"ok": True} for response in responses)
    records = (await session.execute(select(NewsView.post_id, NewsView.user_id))).all()
    assert records == [(post.id, reader.id)]

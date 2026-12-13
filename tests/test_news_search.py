"""Archive search must find encrypted published content without exposing drafts."""

import json
from datetime import datetime, timedelta

import pytest

from database.models import NewsPost
from tests.conftest import login


@pytest.fixture(autouse=True)
def reset_search_cache():
    from services.news_search import clear_search_cache
    clear_search_cache()
    yield
    clear_search_cache()


async def search(client, query, **options):
    response = await client.get("/api/news/search", params={"query": query, **options})
    assert response.status_code == 200, response.text
    return response.json()


def article(author, title, body, **values):
    return NewsPost(
        author_user_id=author.id,
        text=title + "\nКраткое описание",
        article_title=title,
        article_summary="Краткое описание",
        article_content=json.dumps(body, ensure_ascii=False),
        content_kind="article",
        publication_state="published",
        byline="Братство Академистов",
        **values,
    )


async def test_feed_loads_metadata_for_the_page_in_bounded_queries(client, session, world, record_property):
    from sqlalchemy import event
    from database.db import engine
    from database.models import NEWS_REACTIONS, NewsPhoto, NewsReaction, NewsView

    reader = world["leader_tula"]
    author = world["federal"]
    posts = [NewsPost(author_user_id=author.id, text=f"Объявление {i}") for i in range(50)]
    session.add_all(posts)
    await session.flush()
    first, second = posts[:2]
    session.add_all([
        NewsPhoto(post_id=first.id, stored_path="news/second", original_name="b.png", sort_order=1, description="Вторая"),
        NewsPhoto(post_id=first.id, stored_path="news/first", original_name="a.png", sort_order=0, description="Первая"),
        NewsReaction(post_id=first.id, user_id=reader.id, emoji=NEWS_REACTIONS[0]),
        NewsReaction(post_id=first.id, user_id=author.id, emoji=NEWS_REACTIONS[0]),
        NewsReaction(post_id=second.id, user_id=author.id, emoji=NEWS_REACTIONS[0]),
        NewsView(post_id=first.id, user_id=reader.id),
    ])
    await session.commit()
    login(reader)
    queries = []

    def count_select(connection, cursor, statement, params, context, many):
        if statement.lstrip().upper().startswith("SELECT"):
            queries.append(statement)

    event.listen(engine.sync_engine, "before_cursor_execute", count_select)
    try:
        response = await client.get("/api/news", params={"personal": True})
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", count_select)
    assert response.status_code == 200
    by_id = {post["id"]: post for post in response.json()["items"]}
    assert len(by_id) == 50
    assert [photo["description"] for photo in by_id[first.id]["photos"]] == ["Первая", "Вторая"]
    assert by_id[first.id]["reactions"] == [{"emoji": NEWS_REACTIONS[0], "count": 2, "mine": True}]
    assert by_id[second.id]["reactions"] == [{"emoji": NEWS_REACTIONS[0], "count": 1, "mine": False}]
    assert by_id[first.id]["views"] == 1 and by_id[second.id]["views"] == 0
    assert not by_id[first.id]["can_delete"] and not by_id[posts[-1].id]["reactions"]
    record_property("page_selects", len(queries))
    assert len(queries) <= 10, f"50 публикаций потребовали {len(queries)} отдельных чтений"


async def test_search_includes_excerpt_when_first_400_characters_span_many_lines(client, session, world):
    post = NewsPost(author_user_id=world["federal"].id,
                    text="строка\n" * 8 + "Репетиция танца\n" + "продолжение " * 36)
    session.add(post)
    await session.commit()
    login(world["leader_moscow"])
    result = await search(client, "репетиция")
    item = next(row for row in result["items"] if row["id"] == post.id)
    assert "Репетиция" in item["search_excerpt"]


async def test_search_finds_old_posts_and_articles_outside_the_latest_fifty(client, session, world):
    author = world["federal"]
    old_time = datetime(2020, 1, 1)
    old_post = NewsPost(author_user_id=author.id, text="Архивная встреча выпускников", created_at=old_time)
    old_article = article(author, "Устав старого братства", [{"tag": "p", "children": ["Исторический текст"]}], created_at=old_time)
    session.add_all([old_post, old_article])
    session.add_all([
        NewsPost(author_user_id=author.id, text=f"Свежая публикация {i}", created_at=old_time + timedelta(days=i + 1))
        for i in range(60)
    ])
    await session.commit()
    login(world["leader_tula"])
    feed = (await client.get("/api/news")).json()
    assert len(feed["items"]) == 50
    assert {old_post.id, old_article.id}.isdisjoint({item["id"] for item in feed["items"]})

    found_post = await search(client, "встреча выпускников")
    found_article = await search(client, "устав старого")
    assert [item["id"] for item in found_post["items"]] == [old_post.id]
    assert [item["id"] for item in found_article["items"]] == [old_article.id]
    assert found_post["seen_cursor"] == 0
    assert found_article["items"][0]["content_kind"] == "article"
    assert found_post["has_more"] is False
    assert found_post["items"][0]["search_excerpt"] == ""

    last = feed["items"][-1]
    older = (await client.get("/api/news", params={"before_time": last["created_at"], "before_id": last["id"]})).json()
    assert feed["has_more"] and not older["has_more"] and not older["seen_cursor"]
    assert len(older["items"]) == 12
    assert set(p["id"] for p in older["items"]).isdisjoint(p["id"] for p in feed["items"])
    assert {old_post.id, old_article.id} <= {p["id"] for p in older["items"]}


async def test_news_title_and_photo_description_survive_publication(client, world, monkeypatch):
    from io import BytesIO
    from PIL import Image
    from api.routers import news

    async def skip_delivery(*args):
        pass

    monkeypatch.setattr(news, "_send_news_notifications", skip_delivery)
    login(world["federal"])
    buffer = BytesIO()
    Image.new("RGB", (20, 20), "white").save(buffer, format="PNG")
    response = await client.post("/api/news", data={"text":"Сбор в холле", "title":"Лекция об архитектуре",
        "descriptions":"Афиша с временем лекции в 19:00"}, files={"files":("poster.png", buffer.getvalue(), "image/png")})
    assert response.status_code == 200, response.text
    item = (await search(client, "архитектуре"))["items"][0]
    assert item["content_kind"] == "post" and item["article_title"] == "Лекция об архитектуре"
    assert item["photos"][0]["description"] == "Афиша с временем лекции в 19:00"
    bad = await client.post("/api/news", data={"text":"Запись без изображения", "descriptions":"Лишнее описание"})
    assert bad.status_code in {400,422}


async def test_search_finds_the_full_article_body_but_does_not_search_attributes(client, session, world):
    post = article(world["federal"], "Обычный заголовок", [
        {"tag": "p", "children": ["Вводный абзац. " * 100]},
        {"tag": "blockquote", "children": [
            {"tag": "p", "children": ["Уникальная ", {"tag": "strong", "children": ["экспедиция"]}, " на Камчатку"]},
        ]},
        {"tag": "p", "children": [{"tag": "a", "attrs": {"href": "https://example.org/attributeonlytoken"}, "children": ["Открыть источник"]}]},
    ])
    session.add(post)
    await session.commit()
    login(world["leader_moscow"])

    result = await search(client, "уникальная экспедиция камчатку", kind="articles")
    assert [item["id"] for item in result["items"]] == [post.id]
    assert "экспедиция" in result["items"][0]["search_excerpt"]
    assert (await search(client, "attributeonlytoken"))["items"] == []
    assert (await search(client, "blockquote"))["items"] == []


async def test_search_normalizes_russian_case_and_whitespace_and_requires_every_term(client, session, world):
    post = NewsPost(author_user_id=world["federal"].id, text="Подготовка к балу", byline="Ёлочный Совет")
    session.add(post)
    await session.commit()
    login(world["leader_tula"])

    result = await search(client, "  ЕЛОЧНЫЙ\t подготовка\nБАЛУ  ")
    assert [item["id"] for item in result["items"]] == [post.id]
    assert (await search(client, "бал отсутствующийфрагмент"))["items"] == []


@pytest.mark.parametrize("query", ["100%", "код_номер", "'цитата'"])
async def test_search_treats_wildcards_and_quotes_as_literal_text(client, session, world, query):
    literal = NewsPost(author_user_id=world["federal"].id, text="Выполнение на 100%, код_номер и 'цитата'")
    unrelated = NewsPost(author_user_id=world["federal"].id, text="Выполнение на 1000, кодАномер и цитата")
    session.add_all([literal, unrelated])
    await session.commit()
    login(world["leader_tula"])
    assert [item["id"] for item in (await search(client, query))["items"]] == [literal.id]


async def test_search_excludes_own_and_other_drafts_and_honors_article_filter(client, session, world):
    author = world["federal"]
    public = article(author, "Тематический выпуск", [{"tag": "p", "children": ["Материал"]}])
    own_draft = article(author, "Тематический секрет", [{"tag": "p", "children": ["Рабочие заметки"]}])
    own_draft.publication_state = "draft"
    foreign_draft = article(world["leader_tula"], "Тематический другой секрет", [])
    foreign_draft.publication_state = "draft"
    ordinary = NewsPost(author_user_id=author.id, text="Тематический пост")
    session.add_all([public, own_draft, foreign_draft, ordinary])
    await session.commit()
    for user in (author, world["leader_tula"]):
        login(user)
        found = await search(client, "тематический")
        assert {item["id"] for item in found["items"]} == {public.id, ordinary.id}
        only_articles = await search(client, "тематический", kind="articles")
        assert [item["id"] for item in only_articles["items"]] == [public.id]
        article_archive = await search(client, "", kind="articles")
        assert [item["id"] for item in article_archive["items"]] == [public.id]


async def test_search_pages_have_stable_date_and_id_order_without_duplicates(client, session, world):
    time = datetime(2024, 1, 1)
    posts = [NewsPost(author_user_id=world["federal"].id, text=f"Пагинация архива {i}", created_at=time + timedelta(days=i % 3)) for i in range(45)]
    session.add_all(posts)
    await session.commit()
    expected = [post.id for post in sorted(posts, key=lambda p: (p.created_at, p.id), reverse=True)]
    login(world["leader_tula"])
    actual = []
    for offset, count in ((0, 20), (20, 20), (40, 5)):
        result = await search(client, "пагинация архива", offset=offset)
        assert len(result["items"]) == count
        actual.extend(item["id"] for item in result["items"])
        assert result["has_more"] is (offset < 40)
        if result["has_more"]:
            assert result["next_offset"] == offset + count
    assert actual == expected
    assert len(set(actual)) == len(actual)


async def test_search_refreshes_after_article_republication_and_deletion(client, session, world):
    author = world["federal"]
    post = article(author, "Прежнийзаголовок", [{"tag": "p", "children": ["Прежнийтекст"]}])
    session.add(post)
    await session.commit()
    login(author)
    assert [item["id"] for item in (await search(client, "прежнийзаголовок"))["items"]] == [post.id]
    edit_response = await client.post(f"/api/news/articles/{post.id}/edit")
    assert edit_response.status_code == 200, edit_response.text
    draft = edit_response.json()
    saved_response = await client.put(f"/api/news/articles/{draft['id']}", json={
        "revision": draft["revision"], "title": "Новыйзаголовок", "summary": "Описание",
        "content": [{"tag": "p", "children": ["Обновленныйтекст"]}], "official": True,
    })
    assert saved_response.status_code == 200, saved_response.text
    saved = saved_response.json()
    # A working copy must not alter search until the author publishes it.
    assert (await search(client, "новыйзаголовок"))["items"] == []
    published_response = await client.post(f"/api/news/articles/{saved['id']}/publish", json={"revision": saved["revision"]})
    assert published_response.status_code == 200, published_response.text
    assert (await search(client, "прежнийзаголовок"))["items"] == []
    assert [item["id"] for item in (await search(client, "обновленныйтекст"))["items"]] == [post.id]
    removed = await client.delete(f"/api/news/{post.id}")
    assert removed.status_code == 200, removed.text
    assert (await search(client, "обновленныйтекст"))["items"] == []


@pytest.mark.parametrize("payload", [
    {"query": "д" * 129}, {"query": "текст", "offset": -1},
    {"query": "текст", "limit": 0}, {"query": "текст", "limit": 21},
    {"query": "текст", "kind": "drafts"},
])
async def test_search_rejects_unbounded_or_invalid_parameters(client, world, payload):
    login(world["leader_tula"])
    response = await client.get("/api/news/search", params=payload)
    assert response.status_code == 422


async def test_search_requires_authentication(client):
    response = await client.get("/api/news/search", params={"query": "текст"})
    assert response.status_code == 401


async def test_warm_search_reuses_documents_and_detects_new_publications(client, session, world, monkeypatch):
    from services import news_search

    posts = [NewsPost(author_user_id=world["federal"].id, text=f"Сохраненный документ {i}") for i in range(6)]
    session.add_all(posts)
    await session.commit()
    login(world["leader_tula"])
    assert (await search(client, "отсутствующееслово"))["items"] == []
    build_document = news_search._document

    def reject_unnecessary_decryption(row):
        raise AssertionError("Warm search unexpectedly rebuilt a cached document")

    monkeypatch.setattr(news_search, "_document", reject_unnecessary_decryption)
    reused = await search(client, "сохраненный документ")
    assert {item["id"] for item in reused["items"]} == {post.id for post in posts}
    monkeypatch.setattr(news_search, "_document", build_document)

    added = NewsPost(author_user_id=world["federal"].id, text="Новаяпубликация после прогрева")
    session.add(added)
    await session.commit()
    assert [item["id"] for item in (await search(client, "новаяпубликация"))["items"]] == [added.id]


async def test_search_stays_complete_when_documents_exceed_cache_budget(client, session, world, monkeypatch):
    from services import news_search

    monkeypatch.setattr(news_search, "CACHE_BYTES", 64)
    post = article(world["federal"], "Большая статья", [
        {"tag": "p", "children": ["Вводный текст. " * 1000 + "Финальнаядеталь"]},
    ])
    session.add(post)
    await session.commit()
    login(world["leader_tula"])

    for query in ("большая статья", "финальнаядеталь"):
        result = await search(client, query)
        assert [item["id"] for item in result["items"]] == [post.id]
    assert news_search._caches[session.bind].size <= 64


async def test_search_normalizes_unicode_compatibility_characters(client, session, world):
    post = article(world["federal"], "Академия ＣＬＵＢ", [{"tag": "p", "children": ["Сезон 2026"]}])
    session.add(post)
    await session.commit()
    login(world["leader_tula"])
    assert [item["id"] for item in (await search(client, "club ２０２６"))["items"]] == [post.id]


async def test_disconnected_search_stops_before_loading_article_text(session, world, monkeypatch):
    from services import news_search

    post = article(world["federal"], "Закрытое окно", [{"tag": "p", "children": ["Материал для поиска"]}])
    session.add(post)
    await session.commit()

    async def disconnected():
        return True

    def reject_document_loading(row):
        raise AssertionError("A disconnected search continued building document text")

    monkeypatch.setattr(news_search, "_document", reject_document_loading)
    matches, has_more = await news_search.search_news(session, query="материал", disconnected=disconnected)
    assert matches == []
    assert has_more is False

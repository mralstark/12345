"""A retried multipart post confirms only the gallery that actually reached the feed."""
import asyncio
from datetime import datetime, timedelta, timezone
from io import BytesIO

from PIL import Image
from sqlalchemy import select

from api.routers import news as news_api
from config import STORAGE_DIR
from database.models import NewsPhoto, NewsPost
from tests.conftest import login
from utils.private_files import read_private_file


def jpeg(color):
    buffer = BytesIO()
    Image.new("RGB", (1920, 40), color).save(buffer, "JPEG")
    return buffer.getvalue()


async def test_album_retry_matches_confirmed_photos_and_notifies_once(client, world, session, monkeypatch):
    login(world["leader_moscow"])
    notifications = []

    async def record_notification(post_id):
        notifications.append(post_id)

    monkeypatch.setattr(news_api, "_send_news_notifications", record_notification)
    originals = [jpeg("red"), jpeg("blue")]
    captions = ["Первая фотография", "Вторая фотография"]
    key = {"Idempotency-Key": "synthetic-album-retry-001"}

    async def send(images=originals, alts=captions, headers=None):
        parts = [("files", ("image.jpg", photo, "image/jpeg")) for photo in images]
        data = {"text": "Учебное объявление", "title": "Фотоотчёт", "official": "true", "descriptions": alts}
        return await client.post("/api/news", data=data, files=parts, headers=headers)

    initial, concurrent = await asyncio.gather(send(headers=key), send())
    assert initial.status_code == concurrent.status_code == 200
    published = initial.json()
    assert concurrent.json() == published
    assert published["photos"] == 2
    rows = (await session.scalars(select(NewsPhoto).order_by(NewsPhoto.sort_order))).all()
    assert len(rows) == 2 and read_private_file(STORAGE_DIR / rows[0].stored_path) != originals[0]
    assert [photo.description for photo in rows] == captions
    for images, alts in [(originals, ["Новая подпись", captions[1]]),
                         (originals[::-1], captions), ([originals[0], jpeg("green")], captions),
                         (originals[:1], captions[:1]), ([], [])]:
        for headers in [key, None]:
            response = await send(images, alts, headers)
            assert response.status_code == 409, response.text
            assert "Проверьте ленту" in response.json()["detail"]
    assert (await send(headers=key)).json() == published
    assert notifications == [published["id"]]

    post = await session.get(NewsPost, published["id"])
    post.created_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(minutes=3)
    await session.commit()
    separate = await send(originals[::-1], captions)
    assert separate.status_code == 200 and separate.json()["id"] != published["id"]
    assert notifications == [published["id"], separate.json()["id"]]


async def test_old_client_without_descriptions_matches_blank_alt(client, world, monkeypatch):
    login(world["leader_moscow"])
    notifications = []

    async def record_notification(post_id):
        notifications.append(post_id)

    monkeypatch.setattr(news_api, "_send_news_notifications", record_notification)
    form = {"text": "Учебная фотография"}
    files = {"files": ("synthetic.jpg", jpeg("blue"), "image/jpeg")}
    legacy = await client.post("/api/news", data=form, files=files)
    assert legacy.status_code == 200
    retry = await client.post("/api/news", data={**form, "descriptions": " "}, files=files)
    assert retry.status_code == 200 and retry.json() == legacy.json()
    assert notifications == [legacy.json()["id"]]

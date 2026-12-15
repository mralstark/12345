"""Regression tests for exports, expiring media, browser sessions and headcounts."""
import asyncio
import io
import uuid
import time
from datetime import date, timedelta
from threading import Event as ThreadEvent
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
from openpyxl import load_workbook
from sqlalchemy import select, update

from api.auth import ensure_impersonation_read_only
from api.main import app
from api.rate_limit import _limiter
from api.routers import reports
from database.db import async_session
from database.models import BrowserSession, Event, NewsPhoto, NewsPost, Region, User
from services.browser_login import (
    BROWSER_ACTOR_HEADER, BROWSER_CHANGED_HEADER, COOKIE_NAME, approve, create_session, digest, pending_code,
)
from services.recurring_events import materialize_event
from services.report_downloads import decode_ticket
from tests.conftest import login


@pytest.fixture(autouse=True)
def fresh_limits():
    _limiter._events.clear()


async def event(client, world, **fields):
    login(world["leader_moscow"])
    response = await client.post("/api/events", json={
        "region_id": world["moscow"].id, "title": "Открытая встреча",
        "date": date.today().isoformat(), "description": "Встреча клуба", **fields,
    })
    assert response.status_code == 200, response.text
    return response.json()


async def test_headcount_is_separate_and_survives_old_attendance_client(client, world):
    item = await event(client, world, total_attendees=60)
    assert item["total_attendees"] == 60
    url = f"/api/events/{item['id']}"
    assert (await client.put(url + "/attendance", json={"member_ids": []})).status_code == 200
    assert (await client.get(url)).json()["total_attendees"] == 60
    assert (await client.put(url + "/attendance", json={"member_ids": [], "total_attendees": 0})).status_code == 200
    assert (await client.get(url)).json()["total_attendees"] == 0
    await client.put(url + "/attendance", json={"member_ids": [], "total_attendees": None})
    assert (await client.get(url)).json()["total_attendees"] is None


@pytest.mark.parametrize("value", [-1, 1_000_001, 2.5, True, "60"])
async def test_invalid_headcounts_rejected(client, world, value):
    item = await event(client, world)
    response = await client.put(f"/api/events/{item['id']}/attendance", json={"member_ids": [], "total_attendees": value})
    assert response.status_code == 422


async def test_headcount_scoped_to_region(client, world):
    item = await event(client, world, total_attendees=60)
    login(world["leader_tula"])
    assert (await client.patch(f"/api/events/{item['id']}", json={"total_attendees": 99})).status_code == 403


async def test_recurrences_do_not_copy_attendance(session, world):
    template = Event(region_id=world["moscow"].id, title="Встреча", date=date.today(),
                     description="Встреча", is_recurring=True, recurrence_rule="weekly", total_attendees=60)
    session.add(template)
    await session.commit()
    children = await materialize_event(session, template)
    assert children and all(child.total_attendees is None for child in children)


async def test_export_contains_both_counts_and_downloads_without_tma(client, world, tmp_path, monkeypatch):
    monkeypatch.setattr("services.report_downloads.STORAGE_DIR", tmp_path)
    monkeypatch.setattr("utils.private_files.STORAGE_DIR", tmp_path)
    monkeypatch.setattr("api.routers.documents.STORAGE_DIR", tmp_path)
    item = await event(client, world, total_attendees=60)
    member = (await client.post("/api/members", json={"region_id": world["moscow"].id, "full_name": "Участник встречи"})).json()
    response = await client.put(f"/api/events/{item['id']}/attendance", json={
        "changes": [{"member_id": member["id"], "previous": None, "attended": True}]
    })
    assert response.status_code == 200
    base = f"/api/reports/region/file?region_id={world['moscow'].id}&period=all"
    prepared = await client.post(base + "&format=xlsx")
    assert prepared.status_code == 200, prepared.text
    url = prepared.json()["url"]
    app.dependency_overrides.clear()
    response = await client.get(url)
    assert response.status_code == 200, response.text
    assert 'attachment; filename="report.xlsx"' in response.headers["content-disposition"]
    assert int(response.headers["content-length"]) == len(response.content)
    workbook = load_workbook(io.BytesIO(response.content))
    rows = list(workbook["Мероприятия"].values)
    assert rows[0][-2:] == ("Отмечено членов", "Всего посетителей")
    assert rows[1][-2:] == (1, 60)
    login(world["leader_moscow"])
    pdf = await client.post(base + "&format=pdf")
    assert pdf.status_code == 200, pdf.text
    assert (await client.get(pdf.json()["url"])).content.startswith(b"%PDF")


async def test_export_tickets_tampering_expiry_and_revocation(client, world, tmp_path, monkeypatch, session):
    monkeypatch.setattr("services.report_downloads.STORAGE_DIR", tmp_path)
    monkeypatch.setattr("utils.private_files.STORAGE_DIR", tmp_path)
    monkeypatch.setattr("api.routers.documents.STORAGE_DIR", tmp_path)
    login(world["leader_moscow"])
    base = f"/api/reports/region/file?region_id={world['moscow'].id}"
    response = await client.post(base)
    assert response.status_code == 200
    url = response.json()["url"]
    parsed = urlsplit(url)
    token = parse_qs(parsed.query)["t"][0]
    assert (await client.get(parsed.path)).status_code == 403
    assert (await client.get(url + "x")).status_code == 403
    assert (await client.get(parsed.path.replace(".xlsx", "a.xlsx") + "?t=" + token)).status_code == 403
    login(world["leader_tula"])
    assert (await client.post(base)).status_code == 403
    login(world["cell_leader"])
    assert (await client.post(base)).status_code == 403
    login(world["leader_moscow"])
    await session.execute(update(User).where(User.id == world["leader_moscow"].id).values(is_active=False))
    await session.commit()
    assert (await client.get(url)).status_code == 403
    current = time.time()
    monkeypatch.setattr("services.report_downloads.time.time", lambda: current + 700)
    with pytest.raises(Exception) as exc:
        decode_ticket(token)
    assert exc.value.status_code == 403


async def test_unknown_headcount_is_not_reported_as_zero(client, world):
    await event(client, world)
    response = await client.get(f"/api/reports/region?region_id={world['moscow'].id}&period=all")
    rows = list(load_workbook(io.BytesIO(response.content))["Мероприятия"].values)
    assert rows[1][-2:] == (0, "Не указано")


async def test_photo_url_refresh_requires_auth_and_a_live_post(client, world, session):
    post = NewsPost(author_user_id=world["federal"].id, byline="Братство", text="Новость")
    session.add(post)
    await session.flush()
    photo = NewsPhoto(post_id=post.id, stored_path="news/test.jpg", original_name="test.jpg", content_type="image/jpeg")
    session.add(photo)
    await session.commit()
    url = f"/api/news/photos/{photo.id}/url"
    assert (await client.get(url)).status_code == 401
    login(world["leader_moscow"])
    data = (await client.get(url)).json()
    assert data["url"].startswith(f"/api/news/photos/{photo.id}?t=")
    assert (await client.get("/api/news/photos/999999/url")).status_code == 404


async def test_browser_approval_one_time_and_cookie_bound(client, world, session):
    secret, grant, code = await create_session()
    assert await pending_code(grant) == code
    assert (await client.get("/api/me")).status_code == 401
    assert "pending" not in (await client.get("/api/auth/browser/status")).json()
    client.cookies.set(COOKIE_NAME, secret)
    waiting = (await client.get("/api/auth/browser/status")).json()
    assert not waiting["authenticated"]
    assert waiting["pending"]["code"] == code
    assert 0 < waiting["pending"]["expires_in"] <= 300
    assert set(waiting["pending"]) == {"code", "expires_in"}
    assert await approve(grant, world["leader_moscow"])
    assert not await approve(grant, world["leader_tula"])
    assert await pending_code(grant) is None
    confirmed = (await client.get("/api/auth/browser/status")).json()
    assert confirmed["authenticated"] and "pending" not in confirmed
    assert (await client.get("/api/me")).json()["id"] == world["leader_moscow"].id
    # Invalid signed credentials must not silently fall back to a cookie.
    assert (await client.get("/api/me", headers={"Authorization": "tma invalid"})).status_code == 401
    assert (await client.post("/api/auth/browser/logout")).status_code == 403
    assert (await client.post("/api/auth/browser/logout", headers={"Origin": "https://evil.invalid"})).status_code == 403
    assert (await client.post("/api/auth/browser/logout", headers={"Origin": "http://test"})).status_code == 200
    assert (await client.get("/api/me")).status_code == 401


async def test_browser_start_cookie_options_and_origin(client, world, monkeypatch):
    class FakeBot:
        async def get_me(self): return SimpleNamespace(username="test_bot")
    monkeypatch.setattr("api.routers.browser_login.get_notifier_bot", lambda: FakeBot())
    assert (await client.post("/api/auth/browser/start")).status_code == 403
    response = await client.post("/api/auth/browser/start", headers={"Origin": "http://test"})
    assert response.status_code == 200, response.text
    assert "HttpOnly" in response.headers["set-cookie"]
    assert "SameSite=strict" in response.headers["set-cookie"]
    assert response.json()["url"].startswith("https://t.me/test_bot?start=web_")
    assert len(response.json()["code"]) == 6
    old_grant = response.json()["url"].split("web_", 1)[1]
    second = await client.post("/api/auth/browser/start", headers={"Origin": "http://test"})
    assert second.status_code == 200 and second.json()["url"] != response.json()["url"]
    assert await pending_code(old_grant) is None
    assert (await client.get("/api/auth/browser/status")).json()["pending"]["code"] == second.json()["code"]


async def test_expired_and_inactive_browser_sessions_are_denied(client, world, session):
    secret, grant, _ = await create_session()
    await session.execute(update(BrowserSession).where(BrowserSession.secret_hash == digest(secret)).values(expires_at=1))
    await session.commit()
    assert not await approve(grant, world["leader_moscow"])
    client.cookies.set(COOKIE_NAME, secret)
    assert (await client.get("/api/me")).status_code == 401
    assert "pending" not in (await client.get("/api/auth/browser/status")).json()
    secret, grant, _ = await create_session()
    assert await approve(grant, world["leader_moscow"])
    client.cookies.set(COOKIE_NAME, secret)
    await session.execute(update(User).where(User.id == world["leader_moscow"].id).values(is_active=False))
    await session.commit()
    assert (await client.get("/api/me")).status_code == 401


async def test_browser_cookie_mutations_require_origin(client, world):
    secret, grant, _ = await create_session()
    assert await approve(grant, world["leader_moscow"])
    client.cookies.set(COOKIE_NAME, secret)
    data = {"region_id": world["moscow"].id, "full_name": "Новый Участник"}
    assert (await client.post("/api/members", json=data)).status_code == 403
    assert (await client.post("/api/members", json=data, headers={"Origin": "https://evil.invalid"})).status_code == 403
    assert (await client.post("/api/members", json=data, headers={"Origin": "http://test"})).status_code == 200


async def test_browser_idempotency_is_scoped_to_the_session(client, world):
    url = "/api/members"
    headers = {"Origin": "http://test", "Idempotency-Key": "browser-session-test-same-key"}
    for role, region, name in [("leader_moscow", "moscow", "Московский Участник"),
                               ("leader_tula", "tula", "Тульский Участник")]:
        secret, grant, _ = await create_session()
        assert await approve(grant, world[role])
        client.cookies.set(COOKIE_NAME, secret)
        response = await client.post(url, json={"region_id": world[region].id, "full_name": name}, headers=headers)
        assert response.status_code == 200, response.text
        assert response.json()["full_name"] == name


async def test_browser_tab_keeps_its_actor_on_mutation_and_logout(client, world):
    old_actor = world["leader_moscow"]
    new_actor = world["leader_tula"]
    secret, grant, _ = await create_session()
    assert await approve(grant, new_actor)
    client.cookies.set(COOKIE_NAME, secret)
    expected = {"Origin": "http://test", BROWSER_ACTOR_HEADER: str(old_actor.id)}
    data = {"region_id": world["tula"].id, "full_name": "Новая запись для Тулы"}
    for path in ("/api/members", "/api/auth/browser/logout"):
        denied = await client.post(path, headers=expected, json=data)
        assert denied.status_code == 409
        assert denied.headers[BROWSER_CHANGED_HEADER] == "1"
    expected[BROWSER_ACTOR_HEADER] = str(new_actor.id)
    assert (await client.get("/api/me", headers=expected)).json()["id"] == new_actor.id
    assert (await client.post("/api/members", headers=expected, json=data)).status_code == 200


async def test_cached_event_receipt_requires_current_scope(client, world, session):
    leader = world["leader_moscow"]
    secret, grant, _ = await create_session()
    assert await approve(grant, leader)
    client.cookies.set(COOKIE_NAME, secret)
    headers = {"Origin": "http://test", "Idempotency-Key": str(uuid.uuid4())}
    data = {"region_id": world["moscow"].id, "title": "Учебная встреча", "description": "Программа",
            "date": date.today().isoformat()}
    first = await client.post("/api/events", headers=headers, json=data)
    assert first.status_code == 200
    repeat = await client.post("/api/events", headers=headers, json=data)
    assert repeat.status_code == 200 and repeat.json()["id"] == first.json()["id"]
    await session.execute(update(Region).where(Region.id == world["moscow"].id).values(leader_user_id=None))
    await session.commit()
    denied = await client.post("/api/events", headers=headers, json=data)
    assert denied.status_code == 403
    await session.execute(update(User).where(User.id == leader.id).values(is_active=False))
    await session.commit()
    denied = await client.post("/api/events", headers=headers, json=data)
    assert denied.status_code in {401, 403}


async def test_excluding_a_member_revokes_browser_sessions(client, world, session):
    from database.models import Member
    from services.admin_actions import exclude_member
    member = Member(region_id=world["moscow"].id, full_name="Удаляемый Участник")
    session.add(member)
    await session.flush()
    user = User(telegram_id=77777, full_name=member.full_name, role="participant", member_id=member.id)
    session.add(user)
    await session.commit()
    secret, grant, _ = await create_session()
    assert await approve(grant, user)
    client.cookies.set(COOKIE_NAME, secret)
    assert (await client.get("/api/me")).status_code == 200
    await exclude_member(session, member.id)
    assert (await client.get("/api/me")).status_code == 401
    assert not (await session.execute(select(BrowserSession).where(BrowserSession.secret_hash == digest(secret)))).first()


def test_read_only_impersonation_can_prepare_export_but_not_mutate(world):
    user = world["leader_moscow"]
    user._impersonated_by = 1
    ensure_impersonation_read_only(user, "POST", "/api/reports/region/file")
    with pytest.raises(Exception) as error:
        ensure_impersonation_read_only(user, "POST", "/api/events")
    assert error.value.status_code == 403


async def test_migration_preserves_old_events_and_can_run_twice(tmp_path, monkeypatch):
    from sqlalchemy import text
    from sqlalchemy.ext.asyncio import create_async_engine
    from scripts import migrate_service_reliability as migration
    engine = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path / 'old.db').as_posix()}")
    async with engine.begin() as connection:
        await connection.execute(text("CREATE TABLE events (id INTEGER PRIMARY KEY, title TEXT)"))
        await connection.execute(text("INSERT INTO events VALUES (1, 'Old event')"))
        await connection.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY)"))
    monkeypatch.setattr(migration, "engine", engine)
    await migration.migrate()
    await migration.migrate()
    async with engine.connect() as connection:
        assert (await connection.execute(text("SELECT title, total_attendees FROM events"))).one() == ("Old event", None)
        assert (await connection.execute(text("SELECT count(*) FROM browser_sessions"))).scalar() == 0
    await engine.dispose()


async def test_finance_download_is_scoped_and_supports_head(client, world, tmp_path, monkeypatch):
    monkeypatch.setattr("services.report_downloads.STORAGE_DIR", tmp_path)
    monkeypatch.setattr("utils.private_files.STORAGE_DIR", tmp_path)
    monkeypatch.setattr("api.routers.documents.STORAGE_DIR", tmp_path)
    login(world["leader_moscow"])
    response = await client.post("/api/downloads/prepare", json={"kind": "finance", "region_id": world["moscow"].id})
    assert response.status_code == 200, response.text
    url = response.json()["url"]
    app.dependency_overrides.clear()
    response = await client.get(url)
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/csv")
    head = await client.head(url)
    assert head.status_code == 200 and head.content == b""
    assert head.headers["content-length"] == response.headers["content-length"]
    login(world["leader_tula"])
    assert (await client.post("/api/downloads/prepare", json={"kind": "finance", "region_id": world["moscow"].id})).status_code == 403


async def test_document_download_revoked_when_document_is_deleted(client, world, tmp_path, monkeypatch):
    monkeypatch.setattr("services.report_downloads.STORAGE_DIR", tmp_path)
    monkeypatch.setattr("utils.private_files.STORAGE_DIR", tmp_path)
    monkeypatch.setattr("api.routers.documents.STORAGE_DIR", tmp_path)
    login(world["leader_moscow"])
    upload = await client.post("/api/documents", data={"region_id": world["moscow"].id, "title": "Памятка"},
                               files={"file": ("Памятка.txt", "Проверка документа".encode(), "text/plain")})
    assert upload.status_code == 200, upload.text
    document_id = upload.json()["id"]
    response = await client.post("/api/downloads/prepare", json={"kind": "document", "document_id": document_id})
    assert response.status_code == 200, response.text
    url = response.json()["url"]
    data = await client.get(url)
    assert data.status_code == 200, data.text
    assert data.content.decode() == "Проверка документа"
    login(world["leader_tula"])
    assert (await client.post("/api/downloads/prepare", json={"kind": "document", "document_id": document_id})).status_code == 403
    login(world["leader_moscow"])
    assert (await client.delete(f"/api/documents/{document_id}")).status_code == 200
    assert (await client.get(url)).status_code == 404


async def test_export_limit_covers_legacy_and_new_routes(client, world):
    from services.report_downloads import generation_slots
    login(world["leader_moscow"])
    await generation_slots.acquire()
    await generation_slots.acquire()
    try:
        region_id = world["moscow"].id
        assert (await client.get(f"/api/reports/region?region_id={region_id}")).status_code == 429
        assert (await client.post(f"/api/reports/region/file?region_id={region_id}")).status_code == 429
        assert (await client.post("/api/downloads/prepare", json={"kind": "finance", "region_id": region_id})).status_code == 429
        assert (await client.get("/api/me")).status_code == 200
    finally:
        generation_slots.release()
        generation_slots.release()


async def test_cancelled_report_holds_its_slot_until_the_renderer_finishes(client, world, monkeypatch, tmp_path):
    from services import report_downloads

    user = world["leader_moscow"]
    region_id = world["moscow"].id
    login(user)
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    finished = asyncio.Event()
    release = ThreadEvent()
    payload = b"synthetic report bytes"

    def render(_report):
        if not started.is_set():
            loop.call_soon_threadsafe(started.set)
            assert release.wait(10)
            loop.call_soon_threadsafe(finished.set)
        return payload

    monkeypatch.setattr(reports, "build_region_xlsx", render)
    monkeypatch.setattr(report_downloads, "STORAGE_DIR", tmp_path)
    monkeypatch.setattr("utils.private_files.STORAGE_DIR", tmp_path)

    async def prepare():
        async with async_session() as request_session:
            return await reports.prepare_region_report(region_id=region_id, format="xlsx", period="year",
                                                       offset=0, user=user, session=request_session)

    slots = report_downloads.generation_slots
    await slots.acquire()
    request = asyncio.create_task(prepare())
    url = f"/api/reports/region/file?region_id={region_id}"
    try:
        await asyncio.wait_for(started.wait(), 5)
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(request, 3)
        assert not finished.is_set()
        assert (await client.post(url)).status_code == 429
        assert not list(tmp_path.rglob("*.xlsx"))
    finally:
        release.set()
        slots.release()

    await asyncio.wait_for(finished.wait(), 5)
    retry = await client.post(url)
    assert retry.status_code == 200
    assert len(list(tmp_path.rglob("*.xlsx"))) == 1
    download = await client.get(retry.json()["url"])
    assert download.status_code == 200 and download.content == payload


async def test_report_recovers_when_cache_directory_is_available_again(client, world, monkeypatch, tmp_path):
    from services import report_downloads
    from utils import private_files

    login(world["leader_moscow"])
    region_id = world["moscow"].id
    payload = b"synthetic report bytes"
    monkeypatch.setattr(reports, "build_region_xlsx", lambda _report: payload)
    monkeypatch.setattr(report_downloads, "STORAGE_DIR", tmp_path)
    monkeypatch.setattr(private_files, "STORAGE_DIR", tmp_path)
    directory = report_downloads.cache_dir()
    directory.write_bytes(b"synthetic volume unavailable")
    url = f"/api/reports/region/file?region_id={region_id}"
    failed = await client.post(url)
    assert failed.status_code == 503 and "url" not in failed.json()
    assert not report_downloads._cache_lock.locked()
    assert not report_downloads.generation_slots.locked()

    directory.unlink()
    retry = await client.post(url)
    assert retry.status_code == 200
    download = await client.get(retry.json()["url"])
    assert download.status_code == 200 and download.content == payload


@pytest.mark.parametrize("fsync_fails", [False, True])
async def test_cancelled_export_cache_write_removes_only_unpublished_file(
    client, world, monkeypatch, tmp_path, fsync_fails,
):
    from services import report_downloads
    from utils import private_files

    user = world["leader_moscow"]
    region_id = world["moscow"].id
    login(user)
    payload = b"synthetic report bytes"
    monkeypatch.setattr(reports, "build_region_xlsx", lambda _report: payload)
    monkeypatch.setattr(report_downloads, "STORAGE_DIR", tmp_path)
    monkeypatch.setattr(private_files, "STORAGE_DIR", tmp_path)
    url = f"/api/reports/region/file?region_id={region_id}"
    requested_at = int(time.time())
    prior = await client.post(url)
    assert prior.status_code == 200 and prior.json()["expires_in"] == report_downloads.TTL
    signed = parse_qs(urlsplit(prior.json()["url"]).query)["t"][0]
    expiration = decode_ticket(signed)["exp"]
    assert requested_at <= expiration - report_downloads.TTL <= int(time.time())
    existing = set(tmp_path.rglob("*.xlsx"))
    assert len(existing) == 1

    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    write_finished = asyncio.Event()
    release = ThreadEvent()
    fsync = private_files.os.fsync

    def stalled_fsync(descriptor):
        if started.is_set():
            fsync(descriptor)
            return
        loop.call_soon_threadsafe(started.set)
        assert release.wait(10)
        try:
            if fsync_fails:
                raise OSError("synthetic report fsync failure")
            fsync(descriptor)
        finally:
            loop.call_soon_threadsafe(write_finished.set)

    monkeypatch.setattr(private_files.os, "fsync", stalled_fsync)

    async def prepare():
        async with async_session() as request_session:
            return await reports.prepare_region_report(region_id=region_id, format="xlsx", period="year",
                                                       offset=0, user=user, session=request_session)

    slots = report_downloads.generation_slots
    await slots.acquire()
    request = asyncio.create_task(prepare())
    try:
        try:
            await asyncio.wait_for(started.wait(), 5)
            abandoned, = set(tmp_path.rglob("*.xlsx")) - existing
            request.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(request, 3)
            assert not write_finished.is_set()
            slot_held = slots.locked()
            cache_lock_held = report_downloads._cache_lock.locked()
            cached = await client.get(prior.json()["url"])
            assert cached.status_code == 200 and cached.content == payload
        finally:
            release.set()

        await asyncio.wait_for(write_finished.wait(), 5)
        deadline = loop.time() + 2
        while (abandoned.exists() or slots.locked()) and loop.time() < deadline:
            await asyncio.sleep(.01)
        assert set(tmp_path.rglob("*.xlsx")) == existing
        assert slot_held and cache_lock_held
        assert not slots.locked() and not report_downloads._cache_lock.locked()
        retry = await client.post(url)
        assert retry.status_code == 200 and retry.json()["expires_in"] == report_downloads.TTL
        assert len(set(tmp_path.rglob("*.xlsx")) - existing) == 1
        for ticket in (prior, retry):
            downloaded = await client.get(ticket.json()["url"])
            assert downloaded.status_code == 200 and downloaded.content == payload
    finally:
        slots.release()

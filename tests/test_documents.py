"""Document pagination and upload lifecycle with synthetic data."""

import asyncio
from datetime import date, timedelta
from io import BytesIO
from threading import Event as ThreadEvent

import pytest
from sqlalchemy import delete, func, insert, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import UploadFile

from api.routers import documents
from database.db import async_session, engine
from database.models import Document, Event
from tests.conftest import login


async def test_documents_paginate_through_tied_timestamps_in_scope(client, session, world):
    region_id = world["moscow"].id
    other_region_id = world["tula"].id
    event = Event(region_id=region_id, title="Учебная встреча", date=date.today())
    other_event = Event(region_id=region_id, title="Другое мероприятие", date=date.today())
    session.add_all([event, other_event])
    await session.flush()

    row = {
        "region_id": region_id,
        "event_id": event.id,
        "title": "Учебный документ",
        "original_name": "sample.txt",
        "stored_path": f"{region_id}/sample.txt",
        "size_bytes": 1,
    }
    await session.execute(insert(Document), [row.copy() for _ in range(1_003)])
    timestamp = await session.scalar(select(func.max(Document.created_at)))
    await session.execute(insert(Document), [row | {"created_at": timestamp} for _ in range(27)])
    await session.execute(insert(Document), [
        row | {"event_id": other_event.id},
        row | {"region_id": other_region_id, "event_id": None},
    ])
    await session.commit()

    expected_ids = (await session.scalars(
        select(Document.id).where(Document.region_id == region_id, Document.event_id == event.id)
        .order_by(Document.created_at.desc(), Document.id.desc())
    )).all()
    login(world["leader_moscow"])
    scope = {"region_id": region_id, "event_id": event.id}
    legacy = await client.get("/api/documents", params=scope)
    assert legacy.status_code == 200
    assert len(legacy.json()["items"]) == 1_000 and legacy.json()["next_cursor"]

    params = {**scope, "limit": 73}
    first = await client.get("/api/documents", params=params)
    assert first.status_code == 200
    page = first.json()
    cursor = page["next_cursor"]
    assert len(page["items"]) == 73 and cursor
    assert (await client.get("/api/documents", params={**params, "event_id": other_event.id, "cursor": cursor})).status_code == 422
    assert (await client.get("/api/documents", params={**params, "region_id": other_region_id, "cursor": cursor})).status_code == 403
    assert (await client.get("/api/documents", params={**params, "cursor": "invalid"})).status_code == 422

    # A missing boundary row and an insertion before the boundary leave the
    # remainder readable in the same order as before.
    await session.execute(delete(Document).where(Document.id == page["items"][-1]["id"]))
    await session.execute(insert(Document), [row | {"created_at": timestamp + timedelta(seconds=1)}])
    await session.commit()

    login(world["coordinator"])
    ids = []
    while True:
        assert all(item["region_id"] == region_id and item["event_id"] == event.id for item in page["items"])
        ids.extend(item["id"] for item in page["items"])
        assert len(ids) <= len(expected_ids)
        cursor = page["next_cursor"]
        if cursor is None:
            break
        response = await client.get("/api/documents", params={**params, "cursor": cursor})
        assert response.status_code == 200
        page = response.json()
        assert 0 < len(page["items"]) <= 73
    assert ids == expected_ids
    assert len(ids) == len(set(ids)) == 1_030


@pytest.fixture
def document_storage(tmp_path, monkeypatch):
    monkeypatch.setattr(documents, "STORAGE_DIR", tmp_path)
    monkeypatch.setattr("utils.private_files.STORAGE_DIR", tmp_path)
    return tmp_path


async def test_document_upload_rollback_keeps_existing_download(client, session, world, monkeypatch, document_storage):
    owner = world["leader_moscow"]
    region_id = world["moscow"].id
    login(owner)

    def upload(title, payload):
        return client.post("/api/documents", data={"region_id": region_id, "title": title},
                           files={"file": ("sample.txt", payload, "text/plain")})

    existing = await upload("Первый документ", b"first synthetic document")
    assert existing.status_code == 200
    old_files = list(document_storage.glob("*/*"))
    assert len(old_files) == 1
    assert old_files[0].read_bytes() != b"first synthetic document"

    commit = AsyncSession.commit

    async def fail_document_commit(request_session):
        if any(isinstance(row, Document) for row in request_session.identity_map.values()):
            assert len(list(document_storage.glob("*/*"))) == 2
            raise RuntimeError("synthetic commit failure")
        await commit(request_session)

    with monkeypatch.context() as patch:
        patch.setattr(AsyncSession, "commit", fail_document_commit)
        with pytest.raises(RuntimeError, match="synthetic commit failure"):
            await upload("Второй документ", b"second synthetic document")

    assert list(document_storage.glob("*/*")) == old_files
    assert await session.scalar(select(func.count()).select_from(Document)) == 1
    response = await client.get(existing.json()["download_url"])
    assert response.status_code == 200
    assert response.content == b"first synthetic document"


async def _upload_in_session(world, payload=b"synthetic document"):
    async with async_session() as request_session:
        await documents.upload_document(
            region_id=world["moscow"].id,
            title="Учебный документ",
            doc_type=None,
            event_id=None,
            file=UploadFile(BytesIO(payload), filename="sample.txt"),
            user=world["leader_moscow"],
            session=request_session,
        )


async def test_cancelled_document_upload_is_removed_after_worker_finishes(world, session, monkeypatch, document_storage):
    loop = asyncio.get_running_loop()
    started = loop.create_future()
    written = asyncio.Event()
    release = ThreadEvent()
    write = documents.write_private_file

    def delayed_write(path, payload):
        loop.call_soon_threadsafe(started.set_result, path)
        assert release.wait(5)
        write(path, payload)
        loop.call_soon_threadsafe(written.set)

    monkeypatch.setattr(documents, "write_private_file", delayed_write)

    request = asyncio.create_task(_upload_in_session(world))
    try:
        path = await asyncio.wait_for(started, 5)
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request
    finally:
        release.set()

    await asyncio.wait_for(written.wait(), 5)
    async with asyncio.timeout(5):
        while path.exists():
            await asyncio.sleep(.01)
    assert not list(document_storage.glob("*/*"))
    assert await session.scalar(select(func.count()).select_from(Document)) == 0


async def test_document_upload_keeps_file_when_request_is_cancelled_during_commit(client, session, world, monkeypatch, document_storage):
    commit_started = asyncio.Event()
    release_commit = asyncio.Event()
    commit = AsyncSession.commit

    async def delayed_commit(request_session):
        commit_started.set()
        await release_commit.wait()
        await commit(request_session)

    with monkeypatch.context() as patch:
        patch.setattr(AsyncSession, "commit", delayed_commit)
        request = asyncio.create_task(_upload_in_session(world))
        try:
            await asyncio.wait_for(commit_started.wait(), 5)
            request.cancel("first cancellation")
            await asyncio.sleep(0)
            assert not request.done()
            request.cancel("second cancellation")
            await asyncio.sleep(0)
            assert not request.done()
        finally:
            release_commit.set()
            with pytest.raises(asyncio.CancelledError, match="first cancellation"):
                await request

    document_id = (await session.scalars(select(Document.id))).one()
    assert len(list(document_storage.glob("*/*"))) == 1
    login(world["leader_moscow"])
    response = await client.get(f"/api/documents/{document_id}/download")
    assert response.status_code == 200 and response.content == b"synthetic document"


@pytest.mark.parametrize("driver_cancelled", [False, True])
async def test_document_upload_keeps_file_when_commit_acknowledgement_is_lost(
    client, session, world, monkeypatch, document_storage, driver_cancelled,
):
    dialect = engine.sync_engine.dialect
    commit = dialect.do_commit

    def lose_acknowledgement(connection):
        # The database commits but SQLAlchemy never receives a successful result.
        commit(connection)
        if driver_cancelled:
            raise asyncio.CancelledError("synthetic driver cancellation")
        raise OperationalError("COMMIT", None, ConnectionError("synthetic disconnect"), connection_invalidated=True)

    with monkeypatch.context() as patch:
        patch.setattr(dialect, "do_commit", lose_acknowledgement)
        with pytest.raises(asyncio.CancelledError if driver_cancelled else OperationalError):
            await _upload_in_session(world)

    document_id = (await session.scalars(select(Document.id))).one()
    assert len(list(document_storage.glob("*/*"))) == 1
    login(world["leader_moscow"])
    response = await client.get(f"/api/documents/{document_id}/download")
    assert response.status_code == 200 and response.content == b"synthetic document"

"""Document pagination and upload lifecycle with synthetic data."""

import asyncio
from datetime import date, timedelta
from io import BytesIO
from threading import Event as ThreadEvent
from threading import get_ident
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, func, insert, select, text, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from starlette.datastructures import UploadFile

from api.routers import documents
from database.db import async_session, engine
from database.models import Document, DocumentUploadReceipt, Event, Region
from scripts import migrate_document_upload_receipts
from tests.conftest import login
from utils import storage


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


@pytest.mark.parametrize("size", [None, 3])
async def test_document_read_keeps_entire_file_at_limit(size, monkeypatch):
    monkeypatch.setattr(documents, "MAX_UPLOAD_BYTES", 3)
    assert await documents._read_limited(UploadFile(BytesIO(b"abc"), size=size)) == b"abc"


@pytest.mark.parametrize(
    "content,size,status", [(b"abcd", None, 413), (b"abcd", 4, 413), (b"abc", 2, 400), (b"a", 3, 400)],
)
async def test_document_read_rejects_larger_or_incomplete_file(content, size, status, monkeypatch):
    monkeypatch.setattr(documents, "MAX_UPLOAD_BYTES", 3)
    with pytest.raises(HTTPException) as error:
        await documents._read_limited(UploadFile(BytesIO(content), size=size))
    assert error.value.status_code == status


async def test_retry_after_lost_document_response_reuses_committed_file(
    client, session, world, monkeypatch, document_storage,
):
    login(world["leader_moscow"])
    region_id = world["moscow"].id
    headers = {"Idempotency-Key": str(uuid4())}
    data = {"region_id": region_id, "title": "Учебная памятка"}
    files = {"file": ("sample.txt", b"synthetic document", "text/plain")}
    commit = documents.commit_upload

    async def lose_reply(request_session, target):
        await commit(request_session, target)
        raise HTTPException(503, "Synthetic response failure after commit")

    with monkeypatch.context() as patch:
        patch.setattr(documents, "commit_upload", lose_reply)
        failed = await client.post("/api/documents", data=data, files=files, headers=headers)
    assert failed.status_code == 503
    stored_id = (await session.scalars(select(Document.id))).one()
    retry = await client.post("/api/documents", data=data, files=files, headers=headers)
    assert retry.status_code == 200 and retry.json()["id"] == stored_id
    assert (await session.scalars(select(Document.id))).all() == [stored_id]
    assert len(list(document_storage.glob("*/*"))) == 1
    downloaded = await client.get(retry.json()["download_url"])
    assert downloaded.status_code == 200 and downloaded.content == b"synthetic document"


async def test_concurrent_document_retries_are_bound_to_the_same_intent(
    client, session, world, document_storage,
):
    login(world["leader_moscow"])
    data = {"region_id": world["moscow"].id, "title": "Учебная памятка"}
    headers = {"Idempotency-Key": str(uuid4())}
    files = {"file": ("sample.txt", b"unclassified fixture", "text/plain")}
    first, repeat = await asyncio.gather(*(
        client.post("/api/documents", data=data, files=files, headers=headers) for _ in range(2)
    ))
    assert first.status_code == repeat.status_code == 200
    document_id = first.json()["id"]
    assert repeat.json()["id"] == document_id
    assert len(list(document_storage.glob("*/*"))) == 1
    receipt = (await session.scalars(select(DocumentUploadReceipt))).one()
    assert headers["Idempotency-Key"] not in receipt.request_ref
    assert data["title"] not in receipt.signature

    changed = {"file": ("sample.txt", b"second version", "text/plain")}
    assert (await client.post("/api/documents", data=data, files=changed, headers=headers)).status_code == 409
    assert (await client.delete(f"/api/documents/{document_id}")).status_code == 200
    assert (await client.post("/api/documents", data=data, files=files, headers=headers)).status_code == 410
    assert await session.scalar(select(func.count()).select_from(Document)) == 0
    assert not list(document_storage.glob("*/*"))


async def test_document_delete_preserves_success_when_only_file_cleanup_fails(
    client, session, world, monkeypatch, document_storage,
):
    login(world["leader_moscow"])
    data = {"region_id": world["moscow"].id, "title": "Учебная памятка"}
    files = {"file": ("sample.txt", b"synthetic document", "text/plain")}
    headers = {"Idempotency-Key": str(uuid4())}
    created = await client.post("/api/documents", data=data, files=files, headers=headers)
    assert created.status_code == 200
    document_id = created.json()["id"]
    stored, = document_storage.glob("*/*")
    cleanup_calls = []

    def temporarily_locked(*, missing_ok):
        cleanup_calls.append(missing_ok)
        raise PermissionError("synthetic document file is temporarily busy")

    with monkeypatch.context() as patch:
        patch.setattr(documents, "_regional_file", lambda *_: SimpleNamespace(
            is_file=stored.is_file, unlink=temporarily_locked,
        ))
        deleted = await client.delete(f"/api/documents/{document_id}")

    assert deleted.status_code == 200 and deleted.json() == {"ok": True}
    assert cleanup_calls == [True] and stored.is_file()
    assert await session.get(Document, document_id) is None
    assert (await client.get(created.json()["download_url"])).status_code == 404
    retried = await client.post("/api/documents", data=data, files=files, headers=headers)
    assert retried.status_code == 410
    assert list(document_storage.glob("*/*")) == [stored]


async def test_document_quota_checks_once_off_event_loop_and_releases_retry_key(
    client, session, world, monkeypatch, document_storage,
):
    login(world["leader_moscow"])
    data = {"region_id": world["moscow"].id, "title": "Проверка хранилища"}
    files = {"file": ("sample.txt", b"synthetic document", "text/plain")}
    headers = {"Idempotency-Key": str(uuid4())}
    scans = []
    event_loop_thread = get_ident()
    full = True

    def folder_size():
        scans.append(get_ident())
        return storage.MAX_STORAGE_BYTES if full else 0

    monkeypatch.setattr(storage, "storage_size_bytes", folder_size)
    refused = await client.post("/api/documents", data=data, files=files, headers=headers)
    assert refused.status_code == 507
    assert await session.scalar(select(func.count()).select_from(DocumentUploadReceipt)) == 0
    assert not list(document_storage.glob("*/*"))

    full = False
    retry = await client.post("/api/documents", data=data, files=files, headers=headers)
    assert retry.status_code == 200
    assert len(scans) == 2 and all(scan != event_loop_thread for scan in scans)
    download = await client.get(retry.json()["download_url"])
    assert download.status_code == 200 and download.content == b"synthetic document"


async def test_saved_document_retry_requires_current_region_access(client, session, world, document_storage):
    owner = world["leader_moscow"]
    region_id = world["moscow"].id
    login(owner)
    data = {"region_id": region_id, "title": "Учебный протокол"}
    headers = {"Idempotency-Key": str(uuid4())}
    files = {"file": ("sample.txt", b"synthetic record", "text/plain")}
    assert (await client.post("/api/documents", data=data, files=files, headers=headers)).status_code == 200
    await session.execute(update(Region).where(Region.id == region_id).values(leader_user_id=None))
    await session.commit()
    assert (await client.post("/api/documents", data=data, files=files, headers=headers)).status_code == 403
    assert await session.scalar(select(func.count()).select_from(Document)) == 1


@pytest.mark.parametrize("with_key", [False, True])
async def test_upload_rechecks_scope_after_waiting_before_its_first_write(
    client, session, world, monkeypatch, document_storage, with_key,
):
    login(world["leader_moscow"])
    region_id = world["moscow"].id
    ready, resume = asyncio.Event(), asyncio.Event()
    headers = {"Idempotency-Key": str(uuid4())} if with_key else {}
    if with_key:
        execute = AsyncSession.execute

        async def wait_on_receipt(request_session, statement, *args, **kwargs):
            if getattr(statement, "is_insert", False) and getattr(
                getattr(statement, "table", None), "name", None,
            ) == DocumentUploadReceipt.__tablename__:
                ready.set()
                await resume.wait()
            return await execute(request_session, statement, *args, **kwargs)

        monkeypatch.setattr(AsyncSession, "execute", wait_on_receipt)
    else:
        read = documents._read_limited

        async def wait_on_input(file):
            payload = await read(file)
            ready.set()
            await resume.wait()
            return payload

        monkeypatch.setattr(documents, "_read_limited", wait_on_input)

    pending = asyncio.create_task(client.post(
        "/api/documents", data={"region_id": region_id, "title": "Учебный протокол"},
        files={"file": ("sample.txt", b"synthetic upload", "text/plain")}, headers=headers,
    ))
    try:
        await asyncio.wait_for(ready.wait(), 5)
        await session.execute(update(Region).where(Region.id == region_id).values(leader_user_id=None))
        await session.commit()
    finally:
        resume.set()
    assert (await pending).status_code == 403
    assert await session.scalar(select(func.count()).select_from(Document)) == 0
    assert await session.scalar(select(func.count()).select_from(DocumentUploadReceipt)) == 0
    assert not list(document_storage.glob("*/*"))


async def test_document_upload_receipt_migration_keeps_older_writes_working(tmp_path, monkeypatch):
    old = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path / 'old.db').as_posix()}")
    monkeypatch.setattr(migrate_document_upload_receipts, "engine", old)
    try:
        async with old.begin() as conn:
            await conn.execute(text("CREATE TABLE documents (id INTEGER PRIMARY KEY, title TEXT NOT NULL)"))
            await conn.execute(text("INSERT INTO documents (title) VALUES ('old document')"))
        await migrate_document_upload_receipts.migrate()
        await migrate_document_upload_receipts.migrate()
        async with old.begin() as conn:
            await conn.execute(text("INSERT INTO documents (title) VALUES ('old release write')"))
            assert (await conn.execute(text("SELECT title, upload_request_ref FROM documents ORDER BY id"))).all() == [
                ("old document", None), ("old release write", None),
            ]
            assert (await conn.execute(text("SELECT count(*) FROM document_upload_receipts"))).scalar_one() == 0
    finally:
        await old.dispose()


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


async def _upload_in_session(world, payload=b"synthetic document", *, request_key=None):
    async with async_session() as request_session:
        await documents.upload_document(
            region_id=world["moscow"].id,
            title="Учебный документ",
            doc_type=None,
            event_id=None,
            file=UploadFile(BytesIO(payload), filename="sample.txt"),
            user=world["leader_moscow"],
            session=request_session,
            request_key=request_key,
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
@pytest.mark.parametrize("with_key", [False, True])
async def test_document_upload_keeps_file_when_commit_acknowledgement_is_lost(
    client, session, world, monkeypatch, document_storage, driver_cancelled, with_key,
):
    dialect = engine.sync_engine.dialect
    commit = dialect.do_commit
    request_key = str(uuid4()) if with_key else None

    def lose_acknowledgement(connection):
        # The database commits but SQLAlchemy never receives a successful result.
        commit(connection)
        if driver_cancelled:
            raise asyncio.CancelledError("synthetic driver cancellation")
        raise OperationalError("COMMIT", None, ConnectionError("synthetic disconnect"), connection_invalidated=True)

    with monkeypatch.context() as patch:
        patch.setattr(dialect, "do_commit", lose_acknowledgement)
        with pytest.raises(asyncio.CancelledError if driver_cancelled else OperationalError):
            await _upload_in_session(world, request_key=request_key)

    document_id = (await session.scalars(select(Document.id))).one()
    assert len(list(document_storage.glob("*/*"))) == 1
    login(world["leader_moscow"])
    if with_key:
        retry = await client.post(
            "/api/documents",
            data={"region_id": world["moscow"].id, "title": "Учебный документ"},
            files={"file": ("sample.txt", b"synthetic document", "text/plain")},
            headers={"Idempotency-Key": request_key},
        )
        assert retry.status_code == 200 and retry.json()["id"] == document_id
        assert len(list(document_storage.glob("*/*"))) == 1
    response = await client.get(f"/api/documents/{document_id}/download")
    assert response.status_code == 200 and response.content == b"synthetic document"

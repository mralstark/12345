"""Модуль «Документы» (ТЗ §9): файлы лежат на диске сервера, в БД — метаданные."""

import asyncio
import logging
import re
import uuid
import zipfile
from datetime import datetime
from io import BytesIO
from pathlib import Path
from xml.parsers import expat

from anyio import CancelScope
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import Response
from sqlalchemy import String, select, tuple_, type_coerce
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from api.auth import get_current_user, get_db
from api.serializers import document_dict
from config import MAX_UPLOAD_BYTES, STORAGE_DIR
from database.models import Document, Event, User
from utils.access import require_edit, require_regional_documents
from utils.private_files import private_file_response, write_private_file
from utils.storage import ensure_storage_capacity
from utils.upload_transaction import track_upload, untrack_upload

router = APIRouter(prefix="/documents", tags=["documents"])
logger = logging.getLogger(__name__)

_SAFE_NAME_RE = re.compile(r"[^\w.\- ]", re.UNICODE)
_CURSOR_POSITION_RE = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?)\|([1-9][0-9]{0,9})"
)
_CHUNK_SIZE = 1024 * 1024
_ZIP_MAX_FILES = 2_000
_ZIP_MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024
_OFFICE_TYPES = {
    ".docx": ("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "word/"),
    ".xlsx": ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xl/"),
    ".pptx": ("application/vnd.openxmlformats-officedocument.presentationml.presentation", "ppt/"),
}
_TEXT_TYPES = {".txt": "text/plain", ".csv": "text/csv"}
_OFFICE_ACTIVE_PARTS = ("vbaproject.bin", "/embeddings/", "/activex/", "/externallinks/")
_MAX_RELATIONSHIP_BYTES = 1024 * 1024


def _validate_relationships(payload: bytes) -> None:
    """Parse encodings and character references without allowing DTD/entities."""
    if len(payload) > _MAX_RELATIONSHIP_BYTES:
        raise HTTPException(400, "Слишком большой список связей Office-документа")
    parser = expat.ParserCreate(namespace_separator="}")
    def reject_dtd(*_args):
        raise ValueError("DTD and entities are not supported")
    def element(_name, attrs):
        if any(key.rsplit("}", 1)[-1].lower() == "targetmode" and value.lower() == "external"
               for key, value in attrs.items()):
            raise ValueError("External relationship")
    parser.StartDoctypeDeclHandler = reject_dtd
    parser.EntityDeclHandler = reject_dtd
    parser.ExternalEntityRefHandler = reject_dtd
    parser.StartElementHandler = element
    try:
        parser.Parse(payload, True)
    except (ValueError, expat.ExpatError) as exc:
        raise HTTPException(400, "Некорректные или внешние связи в Office-документе") from exc


def _safe_original_name(name: str) -> str:
    """Имя файла приходит от пользователя: вычищаем слэши и прочее, чем можно
    выйти из каталога хранения. Само хранимое имя всё равно генерируется заново."""
    cleaned = _SAFE_NAME_RE.sub("_", Path(name).name).strip()
    return cleaned[:255] or "file"


def _regional_file(region_id: int, stored_path: str) -> Path | None:
    root = STORAGE_DIR.resolve()
    relative = Path(stored_path)
    if relative.is_absolute() or len(relative.parts) != 2 or relative.parts[0] != str(region_id):
        return None
    expected_dir = root / str(region_id)
    path = root / relative
    if path.is_symlink() or path.resolve().parent != expected_dir:
        return None
    return path


async def _read_limited(upload: UploadFile) -> bytes:
    chunks: list[bytes] = []
    size = 0
    while chunk := await upload.read(_CHUNK_SIZE):
        size += len(chunk)
        if size > MAX_UPLOAD_BYTES:
            raise HTTPException(413, f"Файл больше допустимых {MAX_UPLOAD_BYTES // (1024 * 1024)} МБ")
        chunks.append(chunk)
    if not chunks:
        raise HTTPException(400, "Пустой файл")
    return b"".join(chunks)


def _validated_document(payload: bytes, original_name: str) -> tuple[str, str]:
    """Возвращает серверный MIME и каноническое расширение. Content-Type от
    клиента не используется: его может указать атакующий."""
    suffix = Path(original_name).suffix.lower()
    if suffix == ".pdf":
        if not payload.startswith(b"%PDF-") or b"%%EOF" not in payload[-4096:]:
            raise HTTPException(400, "Файл не является корректным PDF")
        return "application/pdf", suffix

    if suffix in _TEXT_TYPES:
        if b"\x00" in payload:
            raise HTTPException(400, "Текстовый файл содержит двоичные данные")
        try:
            payload.decode("utf-8-sig")
        except UnicodeDecodeError:
            try:
                payload.decode("cp1251")
            except UnicodeDecodeError as exc:
                raise HTTPException(400, "Не удалось определить кодировку текста") from exc
        return _TEXT_TYPES[suffix], suffix

    if suffix in _OFFICE_TYPES:
        try:
            with zipfile.ZipFile(BytesIO(payload)) as archive:
                entries = archive.infolist()
                if len(entries) > _ZIP_MAX_FILES:
                    raise HTTPException(400, "Слишком много файлов внутри документа")
                if sum(item.file_size for item in entries) > _ZIP_MAX_UNCOMPRESSED_BYTES:
                    raise HTTPException(400, "Слишком большой распакованный документ")
                if any(item.flag_bits & 1 for item in entries):
                    raise HTTPException(400, "Зашифрованные Office-документы не поддерживаются")
                names = {item.filename.replace("\\", "/") for item in entries}
                lowered_names = {name.lower() for name in names}
                if any("\\" in item.filename for item in entries) or any(
                    name.startswith("/") or "../" in f"/{name}" for name in names
                ):
                    raise HTTPException(400, "Некорректные пути внутри Office-документа")
                if any(part in name for name in lowered_names for part in _OFFICE_ACTIVE_PARTS):
                    raise HTTPException(400, "Office-документы с активным содержимым не поддерживаются")
                if "[Content_Types].xml" not in names:
                    raise HTTPException(400, "Некорректная структура Office-документа")
                expected_mime, required_prefix = _OFFICE_TYPES[suffix]
                if not any(name.startswith(required_prefix) for name in names):
                    raise HTTPException(400, "Расширение не соответствует содержимому документа")
                if expected_mime.encode() not in archive.read("[Content_Types].xml"):
                    raise HTTPException(400, "Расширение не соответствует типу Office-документа")
                for name in names:
                    if name.lower().endswith(".rels"):
                        _validate_relationships(archive.read(name))
        except (zipfile.BadZipFile, zipfile.LargeZipFile) as exc:
            raise HTTPException(400, "Файл не является корректным Office-документом") from exc
        return _OFFICE_TYPES[suffix][0], suffix

    raise HTTPException(400, "Разрешены PDF, DOCX, XLSX, PPTX, TXT и CSV")


@router.get("")
async def list_documents(
    region_id: int,
    event_id: int | None = None,
    limit: int = Query(default=1_000, ge=1, le=1_000),
    cursor: str | None = Query(default=None, max_length=100),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    await require_regional_documents(session, user, region_id)

    # SQLite stores a database-generated timestamp without the trailing .000000
    # that SQLAlchemy adds to datetime parameters. Keep its exact stored value.
    sqlite = session.get_bind().dialect.name == "sqlite"
    created_at = type_coerce(Document.created_at, String) if sqlite else Document.created_at
    scope = f"{region_id}|{event_id if event_id is not None else ''}|"
    stmt = (
        select(Document, User.full_name, Event.id, Event.title, created_at.label("cursor_created_at"))
        .join(User, User.id == Document.author_id, isouter=True)
        .join(Event, (Event.id == Document.event_id) & (Event.region_id == Document.region_id), isouter=True)
        .where(Document.region_id == region_id)
    )
    if event_id is not None:
        stmt = stmt.where(Event.id == event_id)

    if cursor is not None:
        match = _CURSOR_POSITION_RE.fullmatch(cursor[len(scope):]) if cursor.startswith(scope) else None
        if match is None or int(match[2]) > 2_147_483_647:
            raise HTTPException(422, "Некорректный курсор документов")
        try:
            timestamp = datetime.fromisoformat(match[1])
        except ValueError as exc:
            raise HTTPException(422, "Некорректный курсор документов") from exc
        stmt = stmt.where(tuple_(created_at, Document.id) < (match[1] if sqlite else timestamp, int(match[2])))

    rows = (await session.execute(stmt.order_by(Document.created_at.desc(), Document.id.desc()).limit(limit + 1))).all()
    next_cursor = None
    if len(rows) > limit:
        rows = rows[:limit]
        document, _, _, _, position = rows[-1]
        if not sqlite:
            position = position.isoformat(sep=" ")
        next_cursor = f"{scope}{position}|{document.id}"
    return {
        "items": [
            document_dict(document, author_name=author, event_title=event_title) | {"event_id": linked_event_id}
            for document, author, linked_event_id, event_title, _ in rows
        ],
        "next_cursor": next_cursor,
    }


async def _commit_document_upload(session: AsyncSession, target: Path) -> None:
    # Separate the INSERT from COMMIT so an INSERT failure always rolls back
    # the file. A lost COMMIT acknowledgement can leave a committed reference.
    await session.flush()

    async def commit() -> None:
        try:
            await session.commit()
        except (DBAPIError, ConnectionError, TimeoutError, asyncio.CancelledError) as exc:
            if (
                not isinstance(exc, DBAPIError)
                or exc.connection_invalidated
                or getattr(exc.orig, "sqlstate", None) in {"08007", "40003"}
            ):
                untrack_upload(session, target)
                logger.warning("Kept a document file after an indeterminate database commit")
            raise

    committing = asyncio.create_task(commit())
    try:
        await asyncio.shield(committing)
    except asyncio.CancelledError:
        # Keep the transaction alive until COMMIT finishes even if the request
        # receives another cancellation. The caller still receives its first one.
        with CancelScope(shield=True):
            while not committing.done():
                try:
                    await asyncio.shield(committing)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break
            if not committing.cancelled():
                committing.exception()
        raise


@router.post("")
async def upload_document(
    region_id: int = Form(...),
    title: str = Form(..., min_length=1, max_length=255),
    doc_type: str | None = Form(default=None, max_length=32),
    event_id: int | None = Form(default=None),
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    await require_edit(session, user, region_id)
    await require_regional_documents(session, user, region_id)

    if event_id is not None:
        event = await session.get(Event, event_id)
        if event is None or event.region_id != region_id:
            raise HTTPException(400, "Мероприятие не принадлежит этому региону")

    original_name = _safe_original_name(file.filename or "file")
    payload = await _read_limited(file)
    content_type, suffix = _validated_document(payload, original_name)
    try:
        ensure_storage_capacity(len(payload))
    except ValueError as exc:
        raise HTTPException(507, str(exc)) from exc
    clean_doc_type = (doc_type or "").strip()
    if len(clean_doc_type) > 32:
        raise HTTPException(422, "Тип документа длиннее 32 символов")
    stored_name = f"{uuid.uuid4().hex}{suffix}"
    relative_path = Path(str(region_id)) / stored_name

    target = _regional_file(region_id, relative_path.as_posix())
    if target is None:
        raise HTTPException(503, "Хранилище документов региона недоступно")

    document = Document(
        region_id=region_id,
        event_id=event_id,
        title=title.strip()[:255] or original_name,
        stored_path=relative_path.as_posix(),
        original_name=original_name,
        content_type=content_type,
        size_bytes=len(payload),
        doc_type=clean_doc_type or None,
        author_id=user.id,
    )
    session.add(document)
    writing = asyncio.create_task(asyncio.to_thread(write_private_file, target, payload))
    try:
        await asyncio.shield(writing)
    except asyncio.CancelledError:
        # A request can end while the worker is still writing. Clean up after
        # the worker finishes, only if it successfully created this file.
        def remove_cancelled_upload(task):
            if task.cancelled() or task.exception() is not None:
                return
            try:
                target.unlink(missing_ok=True)
            except OSError:
                logger.warning("Could not remove a cancelled document upload")

        writing.add_done_callback(remove_cancelled_upload)
        raise
    track_upload(session, target)
    await _commit_document_upload(session, target)
    await session.refresh(document)
    return document_dict(document, author_name=user.full_name)


async def authorized_document(document_id: int, user: User, session: AsyncSession) -> tuple[Document, Path]:
    document = await session.get(Document, document_id)
    if document is None:
        raise HTTPException(404, "Документ не найден")
    await require_regional_documents(session, user, document.region_id)

    path = _regional_file(document.region_id, document.stored_path)
    if path is None or not path.is_file():
        raise HTTPException(404, "Файл отсутствует на диске")
    return document, path


@router.get("/{document_id}/download")
async def download_document(
    document_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> Response:
    document, path = await authorized_document(document_id, user, session)
    return await private_file_response(
        path,
        filename=document.original_name,
        media_type=document.content_type or "application/octet-stream",
    )


@router.delete("/{document_id}")
async def delete_document(
    document_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    document = await session.get(Document, document_id)
    if document is None:
        raise HTTPException(404, "Документ не найден")
    await require_edit(session, user, document.region_id)
    await require_regional_documents(session, user, document.region_id)

    path = _regional_file(document.region_id, document.stored_path)
    await session.delete(document)
    await session.commit()
    if path is not None and path.is_file():
        path.unlink(missing_ok=True)
    return {"ok": True}

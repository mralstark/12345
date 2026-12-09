"""Модуль «Документы» (ТЗ §9): файлы лежат на диске сервера, в БД — метаданные."""

import hashlib
import hmac
import json
import re
import uuid
import zipfile
from datetime import datetime
from io import BytesIO
from pathlib import Path
from typing import Annotated
from xml.parsers import expat

from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, Query, UploadFile
from fastapi.responses import Response
from sqlalchemy import String, select, tuple_, type_coerce
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from api.auth import get_current_user, get_db
from api.serializers import document_dict
from config import MAX_UPLOAD_BYTES, STORAGE_DIR
from database.models import ROLE_SUPERUSER, Document, DocumentUploadReceipt, Event, User
from utils.access import require_edit, require_regional_documents
from utils.data_crypto import keyring
from utils.permissions import has_role
from utils.private_files import private_file_response, write_private_file
from utils.storage import StorageCapacityError
from utils.upload_transaction import commit_upload, write_tracked_upload

router = APIRouter(prefix="/documents", tags=["documents"])

_SAFE_NAME_RE = re.compile(r"[^\w.\- ]", re.UNICODE)
_CURSOR_POSITION_RE = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?)\|([1-9][0-9]{0,9})"
)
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
    size = upload.size
    limit = MAX_UPLOAD_BYTES
    too_large = f"Файл больше допустимых {limit // (1024 * 1024)} МБ"
    if size is not None and size > limit:
        raise HTTPException(413, too_large)
    # Multipart parsing already filled a regular spooled file. Its measured
    # size avoids a second full-size allocation and repeated thread dispatch.
    payload = await upload.read((limit if size is None else max(0, size)) + 1)
    if len(payload) > limit:
        raise HTTPException(413, too_large)
    if size is not None and len(payload) != size:
        raise HTTPException(400, "Размер файла изменился. Выберите файл заново")
    if not payload:
        raise HTTPException(400, "Пустой файл")
    return payload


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


async def _check_current_uploader(session: AsyncSession, actor_id: int, region_id: int) -> None:
    actor = await session.get(User, actor_id, populate_existing=True)
    if actor is None or not actor.is_active or (
        actor.view_as_user_id is not None and has_role(actor, ROLE_SUPERUSER)
    ):
        raise HTTPException(403, "Доступ к загрузке документа изменился")
    await require_edit(session, actor, region_id)
    await require_regional_documents(session, actor, region_id)


async def _claim_document_upload(
    session: AsyncSession,
    actor_id: int,
    region_id: int,
    request_key: str,
    intent: list[str | int | None],
) -> tuple[str, Document | None]:
    request_ref = hashlib.sha256(f"{actor_id}:{request_key}".encode()).hexdigest()
    active, keys = keyring()
    message = json.dumps([request_ref, region_id, *intent], separators=(",", ":"), ensure_ascii=False).encode()

    def signature(key_id: str) -> str:
        signing_key = hmac.digest(keys[key_id], b"documents.upload.request.v1", "sha256")
        return key_id + ":" + hmac.new(signing_key, message, hashlib.sha256).hexdigest()

    insert = sqlite_insert if session.get_bind().dialect.name == "sqlite" else pg_insert
    claim = (
        insert(DocumentUploadReceipt).values(request_ref=request_ref, signature=signature(active))
        .on_conflict_do_nothing(index_elements=["request_ref"])
        .returning(DocumentUploadReceipt.request_ref)
    )
    claimed = (await session.execute(claim)).scalar_one_or_none()
    # Even a successful insert might have waited for a prior attempt to roll back.
    await _check_current_uploader(session, actor_id, region_id)
    if claimed is not None:
        return request_ref, None

    receipt = await session.get(DocumentUploadReceipt, request_ref)
    key_id = receipt.signature.partition(":")[0]
    if key_id not in keys or not hmac.compare_digest(receipt.signature, signature(key_id)):
        raise HTTPException(409, "Этот запрос уже использован для другого документа")
    document = await session.scalar(select(Document).where(
        Document.upload_request_ref == request_ref, Document.author_id == actor_id, Document.region_id == region_id,
    ))
    if document is None:
        raise HTTPException(410, "Ранее загруженный документ удалён")
    target = _regional_file(document.region_id, document.stored_path)
    if target is None or not target.is_file():
        raise HTTPException(503, "Файл сохранённого документа временно недоступен")
    return request_ref, document


@router.post("")
async def upload_document(
    region_id: int = Form(...),
    title: str = Form(..., min_length=1, max_length=255),
    doc_type: str | None = Form(default=None, max_length=32),
    event_id: int | None = Form(default=None),
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
    request_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
) -> dict:
    await require_edit(session, user, region_id)
    await require_regional_documents(session, user, region_id)

    original_name = _safe_original_name(file.filename or "file")
    clean_title = title.strip()[:255] or original_name
    clean_doc_type = (doc_type or "").strip() or None
    if clean_doc_type and len(clean_doc_type) > 32:
        raise HTTPException(422, "Тип документа длиннее 32 символов")
    payload = await _read_limited(file)
    request_ref = None
    if request_key:
        request_ref, existing = await _claim_document_upload(
            session, user.id, region_id, request_key,
            [event_id, clean_title, clean_doc_type, original_name, hashlib.sha256(payload).hexdigest()],
        )
        if existing is not None:
            return document_dict(existing, author_name=user.full_name)
    else:
        await _check_current_uploader(session, user.id, region_id)

    if event_id is not None:
        event = await session.get(Event, event_id)
        if event is None or event.region_id != region_id:
            raise HTTPException(400, "Мероприятие не принадлежит этому региону")

    content_type, suffix = _validated_document(payload, original_name)
    stored_name = f"{uuid.uuid4().hex}{suffix}"
    relative_path = Path(str(region_id)) / stored_name

    target = _regional_file(region_id, relative_path.as_posix())
    if target is None:
        raise HTTPException(503, "Хранилище документов региона недоступно")

    document = Document(
        upload_request_ref=request_ref,
        region_id=region_id,
        event_id=event_id,
        title=clean_title,
        stored_path=relative_path.as_posix(),
        original_name=original_name,
        content_type=content_type,
        size_bytes=len(payload),
        doc_type=clean_doc_type,
        author_id=user.id,
    )
    session.add(document)
    try:
        await write_tracked_upload(session, target, payload, write_private_file)
    except StorageCapacityError as exc:
        raise HTTPException(507, str(exc)) from exc
    except OSError as exc:
        raise HTTPException(503, "Хранилище документов временно недоступно. Повторите загрузку") from exc
    await commit_upload(session, target)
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
    await commit_upload(session, None, superseded=path if path is not None and path.is_file() else None)
    return {"ok": True}

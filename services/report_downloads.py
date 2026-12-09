"""Short-lived private export files for Telegram's native download dialog.

The signed capability contains no Telegram credentials. Permissions and account
activity are checked again on download. Files expire in ten minutes; disk usage
and generation concurrency are bounded.
"""
import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import HTTPException

from config import BOT_TOKEN, MEDIA_SIGNING_KEY, STORAGE_DIR
from utils.storage import StorageCapacityError
from utils.private_files import write_private_file
from utils.data_crypto import DataEncryptionError, decrypt_bytes, encrypt_bytes

logger = logging.getLogger(__name__)
TTL = 600
MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_CACHE_BYTES = 256 * 1024 * 1024
generation_slots = asyncio.Semaphore(2)
_cache_lock = asyncio.Lock()
_FORMATS = {"xlsx": "xlsx", "pdf": "pdf", "csv": "csv", "docx": "docx", "pptx": "pptx", "txt": "txt"}
_FILE_ID = re.compile(r"[a-f0-9]{48}\.(xlsx|pdf|csv|docx|pptx|txt)")


async def _await_worker(worker, on_cancel):
    try:
        return await asyncio.shield(worker)
    except asyncio.CancelledError:
        if on_cancel is not None:
            on_cancel(worker)
        raise


@asynccontextmanager
async def generation_slot(detail: str):
    if generation_slots.locked():
        raise HTTPException(429, detail)
    await generation_slots.acquire()
    worker = None

    async def render(function, *args, on_cancel=None):
        nonlocal worker
        if worker is not None and not worker.done():
            raise RuntimeError("An export worker is already running in this slot")
        worker = asyncio.create_task(asyncio.to_thread(function, *args))
        return await _await_worker(worker, on_cancel)

    def release(completed):
        if not completed.cancelled():
            completed.exception()  # A disconnected client no longer awaits the result.
        generation_slots.release()

    try:
        yield render
    finally:
        # Cancelling the request must stop publication immediately. The thread
        # cannot be cancelled, and still owns capacity until it finishes.
        if worker is None:
            generation_slots.release()
        elif worker.done():
            release(worker)
        else:
            worker.add_done_callback(release)


def _signature(raw: str) -> str:
    key = MEDIA_SIGNING_KEY or BOT_TOKEN
    if not key:
        raise RuntimeError("Ключ подписи не настроен")
    return hmac.new(key.encode(), ("report-download:" + raw).encode(), hashlib.sha256).hexdigest()


def decode_ticket(ticket: str) -> dict:
    try:
        if len(ticket) > 2048:
            raise ValueError
        raw, signature = ticket.split(".")
        if not hmac.compare_digest(signature, _signature(raw)):
            raise ValueError
        data = json.loads(decrypt_bytes(raw, "download-ticket"))
        if (data["exp"] <= time.time() or data["exp"] > time.time() + TTL + 5 or
                not _FILE_ID.fullmatch(data["file"])):
            raise ValueError
        return data
    except (ValueError, TypeError, KeyError, DataEncryptionError):
        raise HTTPException(403, "Ссылка устарела. Подготовьте файл заново") from None


def cache_dir() -> Path:
    return STORAGE_DIR / "report_downloads"


def export_path(file_id: str) -> Path:
    """Filesystem boundary independent of the signed-ticket decoder."""
    if not isinstance(file_id, str) or not _FILE_ID.fullmatch(file_id):
        raise HTTPException(403, "Недопустимое имя файла")
    directory = cache_dir().resolve()
    if STORAGE_DIR.resolve() not in directory.parents:
        raise HTTPException(403, "Недопустимое хранилище отчётов")
    # Normalize and check a separator-terminated prefix before any file lookup.
    # The strict ID check still defines the only accepted filename grammar.
    normalized = os.path.normpath(os.path.join(directory, os.path.basename(file_id)))
    if not normalized.startswith(str(directory) + os.sep):
        raise HTTPException(403, "Недопустимый путь отчёта")
    path = Path(normalized)
    if path.is_symlink() or path.resolve().parent != directory:
        raise HTTPException(403, "Недопустимый путь отчёта")
    return path


async def save_export(payload: bytes, user_id: int, region_id: int, format: str, filename: str,
                      *, kind: str = "report", cell_id: int | None = None,
                      document_id: int | None = None, book_id: int | None = None,
                      book_revision: str | None = None, region_ids: list[int] | None = None,
                      includes_department: bool = False, run_worker=None) -> str:
    if not isinstance(format, str) or format not in _FORMATS:
        raise HTTPException(400, "Формат файла не поддерживается")
    suffix = _FORMATS[format]
    if len(payload) > MAX_FILE_BYTES:
        raise HTTPException(413, "Отчёт слишком большой. Выберите более короткий период")
    await _cache_lock.acquire()
    cleanup_owns_lock = False
    try:
        # Verify the cache parent before creating or cleaning any files.
        export_path("0" * 48 + "." + suffix)
        directory = cache_dir()
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        now = time.time()
        used = 0
        for file in directory.iterdir():
            if file.is_symlink() or not file.is_file():
                continue
            if file.stat().st_mtime < now - TTL:
                file.unlink(missing_ok=True)
            else:
                used += file.stat().st_size
        if used + len(payload) + 128 > MAX_CACHE_BYTES:
            raise HTTPException(503, "Сейчас формируется много отчётов. Попробуйте через несколько минут")
        file_id = secrets.token_hex(24) + "." + suffix
        path = export_path(file_id)

        def finish_after_cancel(worker):
            nonlocal cleanup_owns_lock

            def cleanup(completed):
                try:
                    if not completed.cancelled() and completed.exception() is None:
                        path.unlink(missing_ok=True)
                except OSError:
                    logger.warning("Could not remove a cancelled report export")
                finally:
                    _cache_lock.release()

            # Keep quota accounting serialized until the actual write and
            # cleanup finish. The request returns without issuing a ticket.
            worker.add_done_callback(cleanup)
            cleanup_owns_lock = True

        if run_worker is None:
            worker = asyncio.create_task(asyncio.to_thread(write_private_file, path, payload))
            await _await_worker(worker, finish_after_cancel)
        else:
            await run_worker(write_private_file, path, payload, on_cancel=finish_after_cancel)
        data = {"uid": user_id, "rid": region_id, "file": file_id, "name": filename, "exp": int(now) + TTL,
                "kind": kind, "cell_id": cell_id, "document_id": document_id,
                "book_id": book_id, "book_revision": book_revision}
        if region_ids is not None:
            data["region_ids"] = region_ids
        if includes_department:
            data["includes_department"] = True
        raw = encrypt_bytes(json.dumps(data, ensure_ascii=False).encode(), "download-ticket")
        return raw + "." + _signature(raw)
    except StorageCapacityError as exc:
        raise HTTPException(507, str(exc)) from exc
    except OSError as exc:
        raise HTTPException(503, "Хранилище отчётов временно недоступно. Попробуйте ещё раз") from exc
    finally:
        if not cleanup_owns_lock:
            _cache_lock.release()

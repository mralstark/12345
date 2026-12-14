"""Quarantine in bounded memory; only validated content enters encrypted private storage."""

import asyncio
import io
import os
import re
import shutil
import subprocess
import uuid
import wave
from contextlib import asynccontextmanager
from datetime import timedelta, timezone
from pathlib import Path
from urllib.parse import quote, unquote

from fastapi import HTTPException
from sqlalchemy import delete, func, or_, select
from starlette.requests import ClientDisconnect

import config
from api.routers.documents import _safe_original_name, _validated_document
from database.messaging_models import MessagingAttachment as Attachment, MessagingMessage as Message
from services.images import PHOTO_MAX_SIDE, prepare_image, suffix_for
from services.messaging.access import access, missing, now, visible_message, writer
from utils.private_files import private_file_response, write_private_file
from utils.upload_transaction import track_upload

PENDING_TTL = timedelta(hours=24)
_uploads = asyncio.Semaphore(2)
_mime_demuxer = {
    ".webm": "matroska",
    ".ogg": "ogg",
    ".oga": "ogg",
    ".opus": "ogg",
    ".mp4": "mov",
    ".m4a": "mov",
    ".mp3": "mp3",
    ".wav": "wav",
}


def _ffmpeg():
    configured = os.environ.get("MESSENGER_FFMPEG_PATH", "")
    if configured and Path(configured).is_absolute() and Path(configured).is_file():
        return configured
    return shutil.which("ffmpeg")


def capabilities():
    formats = ["audio/wav"]
    if _ffmpeg():
        formats += ["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg"]
    return {
        "voice_formats": formats,
        "file_bytes": config.MESSENGER_FILE_BYTES,
        "voice_bytes": config.MESSENGER_VOICE_BYTES,
        "voice_seconds": config.MESSENGER_VOICE_SECONDS,
        "max_attachments": 5,
        "max_text": config.MESSENGER_TEXT_LIMIT,
    }


def _wav(data, channels, width, rate):
    dest = io.BytesIO()
    with wave.open(dest, "wb") as stream:
        stream.setparams((channels, width, rate, 0, "NONE", "not compressed"))
        stream.writeframes(data)
    return dest.getvalue()


def _voice(payload, suffix):
    seconds = config.MESSENGER_VOICE_SECONDS
    if suffix == ".wav":
        try:
            with wave.open(io.BytesIO(payload)) as stream:
                ch, width, rate, frames, compression, _ = stream.getparams()
                if (
                    compression != "NONE"
                    or ch not in (1, 2)
                    or width not in (1, 2, 3, 4)
                    or not 8000 <= rate <= 48000
                    or frames <= 0
                    or frames > seconds * rate
                ):
                    raise ValueError
                data = stream.readframes(frames)
                if len(data) != frames * ch * width:
                    raise ValueError
                return _wav(data, ch, width, rate)
        except (wave.Error, EOFError, ValueError):
            raise HTTPException(422, "Проверьте WAV-файл и длительность записи") from None
    demuxer = _mime_demuxer.get(suffix)
    if not demuxer:
        raise HTTPException(415, "Выберите аудиофайл WAV, WebM, Ogg, MP4 или MP3")
    binary = _ffmpeg()
    if not binary:
        raise HTTPException(415, "Здесь доступны голосовые в формате WAV. Выберите WAV-файл")
    try:
        proc = subprocess.run(
            [
                binary,
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-xerror",
                "-max_alloc",
                "33554432",
                "-threads",
                "1",
                "-protocol_whitelist",
                "pipe",
                "-f",
                demuxer,
                "-i",
                "pipe:0",
                "-map",
                "0:a:0",
                "-vn",
                "-sn",
                "-dn",
                "-t",
                str(seconds + 1),
                "-ac",
                "1",
                "-ar",
                "16000",
                "-f",
                "s16le",
                "pipe:1",
            ],
            input=payload,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=25,
            check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired):
        raise HTTPException(
            422, "Не удалось обработать запись. Попробуйте WAV или более короткую запись"
        ) from None
    if proc.returncode or not proc.stdout or len(proc.stdout) > seconds * 32000:
        raise HTTPException(422, "Аудиозапись повреждена или слишком длинная")
    return _wav(proc.stdout, 1, 2, 16000)


@asynccontextmanager
async def _upload_slot():
    try:
        await asyncio.wait_for(_uploads.acquire(), timeout=0.15)
    except TimeoutError:
        raise HTTPException(
            429, "Загружаются другие файлы. Повторите немного позже", headers={"Retry-After": "2"}
        ) from None
    try:
        yield
    finally:
        _uploads.release()


async def _work(fn, *args):
    # Do not release input/decoder capacity until the actual thread has stopped,
    # including when the client closes its connection during validation.
    task = asyncio.create_task(asyncio.to_thread(fn, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise


async def _body(request, maximum):
    size = request.headers.get("content-length")
    if size and (
        not size.isascii() or not size.isdecimal() or len(size) > 12 or int(size) > maximum
    ):
        raise HTTPException(413, "Файл слишком большой")
    payload = bytearray()
    try:
        async for chunk in request.stream():
            if len(payload) + len(chunk) > maximum:
                raise HTTPException(413, "Файл слишком большой")
            payload.extend(chunk)
    except ClientDisconnect:
        # A cancelled upload has no recipient for a response. Report the
        # cancellation to the request log and discard the partial body.
        raise HTTPException(499, "Загрузка прервана") from None
    if not payload:
        raise HTTPException(422, "В файле нет данных")
    return bytes(payload)


def _attachment_id(value: str) -> uuid.UUID:
    if not re.fullmatch(r"[a-f0-9]{32}", value):
        raise missing()
    return uuid.UUID(hex=value)


def _file_path(attachment_id: uuid.UUID) -> Path:
    directory = config.STORAGE_DIR / "messaging"
    if directory.is_symlink() or directory.resolve().parent != config.STORAGE_DIR.resolve():
        raise missing()
    path = directory / (attachment_id.hex + ".bin")
    if path.is_symlink():
        raise missing()
    return path


async def upload(session, actor, cid, request, kind, encoded_name):
    await access(session, actor, cid, write=True)
    await session.commit()  # do not hold the admission lock while reading the network
    name = _safe_original_name(unquote(encoded_name).replace("\\", "/"))
    suffix = Path(name).suffix.lower()
    maximum = config.MESSENGER_VOICE_BYTES if kind == "voice" else config.MESSENGER_FILE_BYTES
    async with _upload_slot():
        payload = await _body(request, maximum)
        if kind == "voice":
            payload = await _work(_voice, payload, suffix)
            mime, suffix = "audio/wav", ".wav"
        elif kind == "image":
            if suffix not in {".jpg", ".jpeg", ".png", ".webp", ".gif"}:
                raise HTTPException(415, "Выберите изображение JPG, PNG, GIF или WebP")
            payload, mime = await prepare_image(payload, PHOTO_MAX_SIDE)
            suffix = suffix_for(mime)
        else:
            mime, suffix = await _work(_validated_document, payload, name)
        if len(payload) > maximum:
            raise HTTPException(413, "Подготовленный файл превышает разрешённый размер")
        if getattr(request.state, "audit_actor_id", None) is not None:
            from api.auth import get_current_user
            from api.messenger_access import messenger_actor

            current = await get_current_user(request, request.headers.get("authorization", ""))
            actor = await messenger_actor(request, current, actor.id)
        # Check again under the transaction gate after potentially lengthy decoding.
        await access(session, actor, cid, write=True)
        count, total = (
            await session.execute(
                select(func.count(), func.sum(Attachment.size_bytes)).where(
                    Attachment.uploader_id == actor.id, Attachment.message_id.is_(None)
                )
            )
        ).one()
        if count >= 20 or (total or 0) + len(payload) > 60 * 1024 * 1024:
            raise HTTPException(
                429,
                "Слишком много неотправленных вложений. Удалите лишние",
                headers={"Retry-After": "60"},
            )
        attachment_id = uuid.uuid4()
        aid = attachment_id.hex
        path = _file_path(attachment_id)
        track_upload(session, path)
        await _work(write_private_file, path, payload)
        filename = Path(name).stem[:140] + suffix
        item = Attachment(
            id=aid,
            conversation_id=cid,
            uploader_id=actor.id,
            message_id=None,
            storage_key=f"messaging/{aid}.bin",
            filename=filename,
            kind=kind,
            mime_type=mime,
            size_bytes=len(payload),
            created_at=now(),
        )
        session.add(item)
        await session.commit()
        return {
            "id": aid,
            "filename": filename,
            "mime_type": mime,
            "size_bytes": item.size_bytes,
            "kind": kind,
        }


async def download(session, actor, cid, aid, byte_range):
    await access(session, actor, cid)
    obj = await session.scalar(
        select(Attachment).where(
            Attachment.id == _attachment_id(aid).hex, Attachment.conversation_id == cid
        )
    )
    if not obj or obj.storage_key != f"messaging/{obj.id}.bin":
        raise missing()
    if obj.message_id:
        await visible_message(session, actor, cid, obj.message_id)
    elif obj.uploader_id != actor.id or obj.created_at < now() - PENDING_TTL:
        raise missing()
    path = _file_path(_attachment_id(obj.id))
    if not path.is_file():
        raise missing()
    disposition = "inline" if obj.kind in {"image", "voice"} else "attachment"
    return await private_file_response(
        path,
        media_type=obj.mime_type,
        byte_range=byte_range,
        headers={
            "Content-Disposition": disposition
            + "; filename*=utf-8''"
            + quote(obj.filename, safe=""),
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Accept-Ranges": "bytes",
            "Cross-Origin-Resource-Policy": "same-origin",
        },
    )


async def cancel(session, actor, cid, aid):
    await access(session, actor, cid, write=True)
    result = await session.execute(
        delete(Attachment)
        .where(
            Attachment.id == _attachment_id(aid).hex,
            Attachment.conversation_id == cid,
            Attachment.uploader_id == actor.id,
            Attachment.message_id.is_(None),
        )
        .returning(Attachment.id)
    )
    removed_id = result.scalar_one_or_none()
    if removed_id is None:
        raise missing()
    path = _file_path(_attachment_id(removed_id))
    await session.commit()
    path.unlink(missing_ok=True)
    return {"ok": True}


async def purge(session):
    """Bound each sweep; expired uploads, tombstoned attachments and files orphaned by crashes."""
    await writer(session)
    cutoff = now() - PENDING_TTL
    stale = select(Message.id).where(Message.deleted_at.is_not(None))
    ids = list(
        await session.scalars(
            select(Attachment.id)
            .where(
                or_(
                    Attachment.message_id.in_(stale),
                    Attachment.message_id.is_(None) & (Attachment.created_at < cutoff),
                )
            )
            .limit(100)
        )
    )
    if ids:
        await session.execute(delete(Attachment).where(Attachment.id.in_(ids)))
    await session.commit()
    for aid in ids:
        _file_path(_attachment_id(aid)).unlink(missing_ok=True)
    directory = config.STORAGE_DIR / "messaging"
    if not directory.is_dir() or directory.is_symlink():
        return
    candidates = []
    with os.scandir(directory) as entries:
        for entry in entries:
            if re.fullmatch(r"[a-f0-9]{32}\.bin", entry.name) and entry.is_file(
                follow_symlinks=False
            ):
                if (
                    entry.stat(follow_symlinks=False).st_mtime
                    < cutoff.replace(tzinfo=timezone.utc).timestamp()
                ):
                    candidates.append(entry.name[:-4])
    for index in range(0, len(candidates), 200):
        chunk = candidates[index : index + 200]
        present = set(await session.scalars(select(Attachment.id).where(Attachment.id.in_(chunk))))
        for aid in set(chunk) - present:
            _file_path(_attachment_id(aid)).unlink(missing_ok=True)

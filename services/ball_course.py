"""Account-bound lessons, signed media and personal practice marks."""
import base64
import hmac
import ipaddress
import json
import os
import re
import stat
import struct
import time
from functools import lru_cache
from pathlib import Path

from fastapi import HTTPException
from fastapi.responses import FileResponse
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESSIV
from sqlalchemy import text
from sqlalchemy.exc import OperationalError

import config
from database.models import BallCourseProgress
from services.ball_access import require_course_access


_MEDIA_TYPE = {
    ".mp4": "video/mp4", ".jpg": "image/jpeg", ".webp": "image/webp",
    ".png": "image/png", ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
}
_ASSET = re.compile(r"[a-z0-9][a-z0-9_-]{0,100}\.(?:mp4|jpg|png|webp|mp3|m4a)")
_PRIVATE = {"Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin", "X-Accel-Buffering": "no",
            "X-Content-Type-Options": "nosniff", "Vary": "Authorization, Cookie"}
MEDIA_COOKIE = "__Secure-ball_media" if config.IS_PRODUCTION else "ball_media"
MEDIA_COOKIE_PATH = "/api/ball/course/media/"
MEDIA_TTL = 600
PLAYBACK_TTL = 135


def _key():
    key = config.MEDIA_SIGNING_KEY or (config.BOT_TOKEN if not config.IS_PRODUCTION else "")
    if not key:
        raise _unavailable()
    return key.encode()


def _signature(payload):
    return hmac.digest(_key(), ("ball.media.v1:" + payload).encode("ascii"), "sha256").hex()


def set_media_cookie(response, user, grant):
    actor = getattr(user, "_impersonated_by", None) or user
    fields = (actor.id, user.id, grant.id, grant.revision, int(time.time()) + MEDIA_TTL)
    payload = ".".join(str(field) for field in fields)
    response.set_cookie(MEDIA_COOKIE, payload + "." + _signature(payload), path=MEDIA_COOKIE_PATH,
                        max_age=MEDIA_TTL, httponly=True, secure=config.IS_PRODUCTION, samesite="strict")


def media_identity(token):
    unauthorized = HTTPException(401, "Откройте курс, чтобы обновить доступ к видео")
    # Actor, effective account and expiry are always positive. With no
    # invitation record the signed invitation ID and revision are both zero.
    if not re.fullmatch(r"(?:[1-9][0-9]{0,18}\.){2}(?:0\.0\.|(?:[1-9][0-9]{0,18}\.){2})"
                        r"[1-9][0-9]{0,18}\.[0-9a-f]{64}", token):
        raise unauthorized
    payload, signature = token.rsplit(".", 1)
    if not hmac.compare_digest(_signature(payload), signature):
        raise unauthorized
    actor, effective, grant, revision, expires = map(int, payload.split("."))
    now = int(time.time())
    if not now < expires <= now + MEDIA_TTL:
        raise unauthorized
    return actor, effective, grant, revision


def _playback_binding(request, asset):
    # Uvicorn resolves request.client at the trusted loopback proxy boundary.
    # Never select an address from raw Forwarded / X-Real-IP headers here.
    if not _ASSET.fullmatch(asset) or Path(asset).suffix not in {".mp4", ".mp3", ".m4a"}:
        raise HTTPException(404, "Материал недоступен")
    try:
        address = ipaddress.ip_address(request.client.host if request.client else "")
    except ValueError:
        raise HTTPException(401, "Откройте видео ещё раз") from None
    return [asset.encode("ascii"), address.packed]


def _playback_cipher():
    return AESSIV(hmac.digest(_key(), b"ball.playback.file.v1", "sha512"))


async def playback(session, user, asset, request):
    grant = await require_course_access(session, user)
    binding = _playback_binding(request, asset)
    _asset_file(asset)
    actor = getattr(user, "_impersonated_by", None) or user
    claims = struct.pack("!5Q", actor.id, user.id, grant.id, grant.revision, int(time.time()) + PLAYBACK_TTL)
    sealed = _playback_cipher().encrypt(claims, binding)
    token = base64.urlsafe_b64encode(sealed).rstrip(b"=").decode("ascii")
    return {"url": MEDIA_COOKIE_PATH + asset + "?ticket=" + token, "expires_in": PLAYBACK_TTL}


def playback_identity(request, asset, ticket):
    binding = _playback_binding(request, asset)
    invalid = HTTPException(401, "Откройте видео ещё раз")
    if not re.fullmatch(r"[a-zA-Z0-9_-]{75}", ticket):
        raise invalid
    sealed = base64.urlsafe_b64decode(ticket + "=")
    if base64.urlsafe_b64encode(sealed).rstrip(b"=").decode("ascii") != ticket:
        raise invalid
    try:
        actor, effective, grant, revision, expires = struct.unpack("!5Q", _playback_cipher().decrypt(sealed, binding))
    except (InvalidTag, ValueError, struct.error):
        raise invalid from None
    now = int(time.time())
    if not now < expires <= now + PLAYBACK_TTL:
        raise invalid
    return actor, effective, grant, revision


def _directory():
    return Path(os.getenv("BALL_COURSE_MEDIA_DIR") or config.STORAGE_DIR / "ball-course").resolve()


def _unavailable():
    return HTTPException(503, "Не удалось загрузить материалы. Попробуйте ещё раз.")


@lru_cache(maxsize=2)
def _read_catalog(path, timestamp, size):
    with path.open(encoding="utf-8") as source:
        catalog = json.load(source)
    if not isinstance(catalog.get("dances"), list) or not catalog["dances"]:
        raise ValueError("Empty course catalog")
    media = {}
    items = {}
    for dance in catalog["dances"]:
        did = dance["id"]
        chapters = {row["id"] for row in dance["chapters"]}
        questions = {row["id"] for row in dance["questions"]}
        if did in items or not chapters or len(chapters) != len(dance["chapters"]) or len(questions) != len(dance["questions"]):
            raise ValueError("Duplicate or missing course identifiers")
        items[did] = chapters, questions
        assets = [dance["video"], dance["poster"], dance.get("audio")]
        for chapter in dance["chapters"]:
            assets.extend((chapter.get("clip"), chapter.get("still")))
        for question in dance["questions"]:
            if question["chapter_id"] not in chapters:
                raise ValueError("Question without chapter")
            assets.append(question.get("clip"))
            assets.extend(option.get("image") for option in question["options"])
        for name in assets:
            if name is None:
                continue
            if not isinstance(name, str) or not _ASSET.fullmatch(name):
                raise ValueError("Invalid media identifier")
            media[name] = path.parent / name
    return catalog, items, media


def catalog_files():
    root = _directory()
    path = root / "catalog.json"
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
            raise _unavailable()
        return _read_catalog(path, info.st_mtime_ns, info.st_size)
    except (OSError, ValueError, UnicodeError, KeyError, TypeError, AttributeError):
        raise _unavailable() from None


def _empty_marks():
    return {"resume": None, "review": [], "completed": [], "practiced": []}


def _progress(row):
    return {"revision": row.revision, **row.marks} if row else {"revision": 0, **_empty_marks()}


async def course(session, user, response, *, issue_cookie):
    grant = await require_course_access(session, user)
    catalog, _, _ = catalog_files()
    if issue_cookie:
        set_media_cookie(response, user, grant)
    return {**catalog, "progress": _progress(await session.get(BallCourseProgress, user.id))}


def _asset_file(asset):
    _, _, approved = catalog_files()
    # Use only the server-authored path returned by the allowlist. The request
    # cannot select a path by concatenation or discover neighboring files.
    path = approved.get(asset)
    if path is None:
        raise HTTPException(404, "Материал недоступен")
    try:
        info = path.lstat()
    except OSError:
        raise HTTPException(404, "Материал недоступен") from None
    if not stat.S_ISREG(info.st_mode) or path.resolve().parent != _directory():
        raise HTTPException(404, "Материал недоступен")
    return path, info


async def media_response(session, user, asset, expected_grant=None):
    grant = await require_course_access(session, user)
    if expected_grant is not None and (grant.id, grant.revision) != expected_grant:
        raise HTTPException(404, "Материал недоступен")
    path, info = _asset_file(asset)
    return FileResponse(path, media_type=_MEDIA_TYPE[path.suffix], stat_result=info, headers=_PRIVATE)


async def mark(session, user, action, dance_id, item_id, value, revision):
    if session.get_bind().dialect.name == "sqlite":
        try:
            await session.execute(text("BEGIN IMMEDIATE"))
        except OperationalError:
            await session.rollback()
            raise HTTPException(409, "Прогресс изменяется. Обновите урок.") from None
    await require_course_access(session, user, lock=True)
    _, items, _ = catalog_files()
    if dance_id not in items:
        raise HTTPException(404, "Урок недоступен")
    chapters, questions = items[dance_id]
    if action == "resume":
        if not value or (item_id is not None and item_id not in chapters):
            raise HTTPException(422, "Выберите часть урока")
    elif item_id not in (questions if action == "completed" else chapters):
        raise HTTPException(422, "Выберите часть урока")

    row = await session.get(BallCourseProgress, user.id)
    marks = dict(row.marks) if row else _empty_marks()
    current_revision = row.revision if row else 0
    if action == "resume":
        desired = {"dance_id": dance_id, "chapter_id": item_id}
    else:
        pair = {"dance_id": dance_id, "item_id": item_id}
        desired = [item for item in marks[action] if item != pair]
        if value:
            desired.append(pair)
        desired.sort(key=lambda item: (item["dance_id"], item["item_id"]))
    if marks[action] == desired and revision <= current_revision:
        return _progress(row)
    if revision != current_revision:
        raise HTTPException(409, "Прогресс уже изменился. Обновите урок.")
    marks[action] = desired
    if row is None:
        row = BallCourseProgress(user_id=user.id)
        session.add(row)
    row.marks = marks
    row.revision = current_revision + 1
    await session.commit()
    return _progress(row)

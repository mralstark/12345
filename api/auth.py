"""Авторизация Mini App через подписанные Telegram initData (ТЗ §2).

Отдельного логина и пароля нет: клиент присылает строку initData, которую ему
выдал Telegram, в заголовке `Authorization: tma <initData>`. Подпись проверяется
секретом, производным от токена бота, — подделать её, не зная токена, нельзя.
"""

import hashlib
import hmac
import logging
import os
import re
import time
from urllib.parse import parse_qsl

from fastapi import Depends, Header, HTTPException, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from api.rate_limit import enforce_user_rate_limit
from config import BOT_TOKEN
from database.db import async_session
from database.models import User
from utils.users import resolve_user, resolve_user_by_id

logger = logging.getLogger(__name__)

# Подписанные данные Telegram — краткоживущая учётная информация, а не
# бессрочный bearer-токен. Часа достаточно для обычной сессии Mini App.
MAX_AUTH_AGE_SECONDS = 60 * 60
MAX_FUTURE_SKEW_SECONDS = 60
MAX_INIT_DATA_BYTES = 8 * 1024
MAX_INIT_DATA_FIELDS = 64
_INIT_DATA_KEY = re.compile(r"[a-zA-Z0-9_]+")

# Только для локальной разработки интерфейса без Telegram: подставляет указанный
# telegram_id вместо проверки подписи. В проде переменная должна быть пустой.
DEV_TELEGRAM_ID = os.getenv("DEV_TELEGRAM_ID", "").strip()


class InitDataError(Exception):
    pass


def validate_init_data(init_data: str, bot_token: str, max_age: int = MAX_AUTH_AGE_SECONDS) -> dict:
    """Проверяет подпись initData и возвращает разобранные поля.
    Алгоритм из документации Telegram: secret = HMAC(«WebAppData», token),
    подпись = HMAC(secret, строка «ключ=значение», отсортированная по ключу)."""
    if not init_data:
        raise InitDataError("Пустые initData")
    if len(init_data.encode("utf-8")) > MAX_INIT_DATA_BYTES:
        raise InitDataError("initData слишком велики")

    try:
        parsed_pairs = parse_qsl(
            init_data,
            keep_blank_values=True,
            max_num_fields=MAX_INIT_DATA_FIELDS,
            errors="strict",
        )
    except ValueError as exc:
        raise InitDataError("Некорректные initData") from exc
    pairs = dict(parsed_pairs)
    if len(pairs) != len(parsed_pairs):
        raise InitDataError("initData содержат повторяющиеся поля")
    received_hash = pairs.pop("hash", None)
    if not received_hash or len(received_hash) != 64 or not received_hash.isascii():
        raise InitDataError("Некорректная подпись initData")
    if any(not _INIT_DATA_KEY.fullmatch(key) or "\n" in value or "\r" in value
           for key, value in pairs.items()):
        raise InitDataError("Некорректные поля initData")

    data_check_string = "\n".join(f"{key}={pairs[key]}" for key in sorted(pairs))
    secret_key = hmac.new(b"WebAppData", bot_token.encode(), hashlib.sha256).digest()
    computed = hmac.new(secret_key, data_check_string.encode(), hashlib.sha256).hexdigest()

    if not hmac.compare_digest(computed, received_hash):
        raise InitDataError("Подпись initData не сходится")

    try:
        auth_date = int(pairs.get("auth_date", ""))
    except (TypeError, ValueError) as exc:
        raise InitDataError("Некорректная дата авторизации") from exc
    now = time.time()
    if auth_date <= 0:
        raise InitDataError("В initData нет даты авторизации")
    if auth_date > now + MAX_FUTURE_SKEW_SECONDS:
        raise InitDataError("Дата авторизации находится в будущем")
    if max_age and (now - auth_date) > max_age:
        raise InitDataError("initData устарели, переоткройте кабинет")

    return pairs


def _parse_user_field(raw_user: str) -> dict:
    import json

    try:
        value = json.loads(raw_user)
    except (ValueError, TypeError) as exc:
        raise InitDataError("Не удалось разобрать поле user") from exc
    if not isinstance(value, dict):
        raise InitDataError("Поле user должно быть объектом")
    return value


def _telegram_id(user_field: dict) -> int:
    try:
        telegram_id = int(user_field.get("id", 0))
    except (TypeError, ValueError) as exc:
        raise InitDataError("Некорректный Telegram ID") from exc
    if telegram_id <= 0:
        raise InitDataError("В initData нет Telegram ID")
    return telegram_id


def ensure_impersonation_read_only(user: User, method: str, path: str) -> None:
    """«Войти как» предназначен для диагностики интерфейса и не даёт права
    менять данные от имени цели. Доступны выход и подготовка разрешённых выгрузок."""
    if getattr(user, "_impersonated_by", None) is None:
        return
    if method.upper() in {"GET", "HEAD", "OPTIONS"}:
        return
    if path in {"/api/me/stop-impersonation", "/api/auth/browser/logout"}:
        return
    if method.upper() == "POST" and path in {"/api/reports/region/file", "/api/downloads/prepare"}:
        # Preparing a short-lived export only reads the target's regional data.
        return
    raise HTTPException(status.HTTP_403_FORBIDDEN, "Режим «Войти как» доступен только для просмотра")


async def get_current_user(request: Request, authorization: str = Header(default="")) -> User:
    """Пользователь Mini App. Регионы и права дальше считает utils/access.py."""
    admitted_actor_id = getattr(request.state, "admitted_mutation_actor_id", None)
    telegram_id: int | None
    browser_user = None
    external_user_id = None
    full_name = ""

    if DEV_TELEGRAM_ID:
        # Режим локальной отладки — включается только явной переменной окружения.
        telegram_id = int(DEV_TELEGRAM_ID)
    elif not authorization:
        from services.browser_login import require_expected_actor, same_origin, session_user
        browser_user = await session_user(request)
        if browser_user is None:
            require_expected_actor(request, None)
            raise HTTPException(401, "Войдите в личный кабинет")
        if request.method.upper() not in {"GET", "HEAD", "OPTIONS"}:
            same_origin(request)
        telegram_id = browser_user.telegram_id
        full_name = browser_user.full_name
    elif authorization.partition(" ")[0].lower() == "vkma":
        from services.vk_mini import launch_from_header, require_identity
        launch = launch_from_header(authorization)
        if admitted_actor_id is None:
            enforce_user_rate_limit("vkmini:" + launch["subject"], request.method, request.url.path)
        async with async_session() as session:
            external = await require_identity(session, launch)
            external_user_id = external.user_id
        if external_user_id is None:
            raise HTTPException(403, "Заполните анкету и дождитесь одобрения руководителя")
        telegram_id = None
    else:
        scheme, _, raw = authorization.partition(" ")
        if scheme.lower() != "tma" or not raw:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Нужен заголовок Authorization: tma <initData>")
        if not BOT_TOKEN:
            raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "BOT_TOKEN не задан на сервере")

        try:
            data = validate_init_data(raw, BOT_TOKEN)
            user_field = _parse_user_field(data.get("user", ""))
            telegram_id = _telegram_id(user_field)
        except InitDataError as exc:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, str(exc)) from exc

        full_name = " ".join(
            part for part in (user_field.get("first_name"), user_field.get("last_name")) if part
        )

    if external_user_id is None and admitted_actor_id is None:
        enforce_user_rate_limit(telegram_id if telegram_id is not None else f'user:{browser_user.id}', request.method, request.url.path)
    async with async_session() as session:
        user = (await resolve_user_by_id(session, external_user_id) if external_user_id is not None else
                await resolve_user(session, telegram_id, full_name) if telegram_id is not None else
                await resolve_user_by_id(session, browser_user.id))
        if browser_user is not None:
            require_expected_actor(request, user.id if user and user.is_active else None)
        if user is None or not user.is_active:
            raise HTTPException(
                status.HTTP_403_FORBIDDEN,
                "Доступ не открыт. Напишите боту /start — там либо ссылка на подачу заявки, "
                "либо создание личного кабинета, если вы уже приняты.",
            )
        if admitted_actor_id is not None and user.id != admitted_actor_id:
            raise HTTPException(409, "Аккаунт изменился. Откройте кабинет заново")
        actor = getattr(user, "_impersonated_by", None) or user
        request.state.audit_actor_id = actor.id
        request.state.audit_effective_user_id = user.id
        ensure_impersonation_read_only(user, request.method, request.url.path)
        session.expunge(user)
        return user


class TelegramIdentity:
    """Личность из initData без резолва в существующего User — для формы
    регистрации (api/routers/register.py), где человека ещё нет в системе.
    В остальном — тот же разбор, что и get_current_user."""

    def __init__(self, telegram_id: int | None, full_name: str, *, external_identity_id: int | None = None,
                 verified_phone: str | None = None, user_id: int | None = None, provider: str | None = None) -> None:
        self.telegram_id = telegram_id
        self.full_name = full_name
        self.external_identity_id = external_identity_id
        self.verified_phone = verified_phone
        self.user_id = user_id
        self.provider = provider or ("vk" if external_identity_id is not None else "telegram")


async def get_telegram_identity(request: Request, authorization: str = Header(default="")) -> TelegramIdentity:
    if DEV_TELEGRAM_ID:
        return TelegramIdentity(int(DEV_TELEGRAM_ID), "")

    if authorization.partition(" ")[0].lower() == "vkma":
        from services.vk_mini import launch_from_header, require_identity
        launch = launch_from_header(authorization)
        enforce_user_rate_limit("vkmini:" + launch["subject"], request.method, request.url.path)
        async with async_session() as session:
            external = await require_identity(session, launch)
            return TelegramIdentity(None, external.full_name, external_identity_id=external.id,
                                    verified_phone=external.verified_phone, user_id=external.user_id, provider="vk_mini")

    if not authorization:
        from services.browser_login import same_origin
        from services.vk_login import registration_identity
        external = await registration_identity(request)
        if external is not None:
            if request.method.upper() not in {'GET','HEAD','OPTIONS'}:
                same_origin(request)
            enforce_user_rate_limit(f'vk:{external.id}', request.method, request.url.path)
            return TelegramIdentity(None, external.full_name, external_identity_id=external.id,
                                    verified_phone=external.verified_phone, user_id=external.user_id)

    scheme, _, raw = authorization.partition(" ")
    if scheme.lower() != "tma" or not raw:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Нужен заголовок Authorization: tma <initData>")
    if not BOT_TOKEN:
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "BOT_TOKEN не задан на сервере")

    try:
        data = validate_init_data(raw, BOT_TOKEN)
        user_field = _parse_user_field(data.get("user", ""))
        telegram_id = _telegram_id(user_field)
    except InitDataError as exc:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, str(exc)) from exc

    enforce_user_rate_limit(telegram_id, request.method, request.url.path)
    full_name = " ".join(
        part for part in (user_field.get("first_name"), user_field.get("last_name")) if part
    )
    return TelegramIdentity(telegram_id, full_name)


async def get_db() -> AsyncSession:
    async with async_session() as session:
        yield session


CurrentUser = Depends(get_current_user)
Db = Depends(get_db)

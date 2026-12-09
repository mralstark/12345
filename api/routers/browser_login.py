"""Same-origin browser login, approved in the bot, without passwords."""
import asyncio
from fastapi import APIRouter, HTTPException, Request, Response
from sqlalchemy import delete

from api.auth import get_current_user
from api.rate_limit import _limiter
from config import IS_PRODUCTION
from database.db import async_session
from database.models import BrowserSession, OAuthLoginAttempt
from services.browser_login import (
    APPROVAL_TTL, BROWSER_ACTOR_HEADER, COOKIE_NAME, SESSION_TTL, browser_pending_approval, create_session,
    digest, same_origin, session_user,
)
from utils.notify import get_notifier_bot

router = APIRouter(prefix="/auth/browser", tags=["browser login"])


@router.post("/start")
async def start(request: Request, response: Response) -> dict:
    same_origin(request)
    # The public endpoint must also be bounded before there is a Telegram ID.
    retry = _limiter.check("browser-login", request.client.host if request.client else "", 5, 60)
    retry = retry or _limiter.check("browser-login-global", 0, 60, 60)
    if retry:
        raise HTTPException(429, "Подождите минуту перед повторным входом")
    bot = get_notifier_bot()
    if bot is None:
        raise HTTPException(503, "Вход временно недоступен")
    try:
        me = await asyncio.wait_for(bot.get_me(), timeout=10)
    except Exception:
        raise HTTPException(503, "Нет связи с Telegram. Попробуйте позже") from None
    secret, grant, code = await create_session(request.cookies.get(COOKIE_NAME, ""))
    response.set_cookie(COOKIE_NAME, secret, max_age=SESSION_TTL, httponly=True,
                        secure=IS_PRODUCTION, samesite="strict", path="/")
    return {"url": f"https://t.me/{me.username}?start=web_{grant}", "code": code, "expires_in": APPROVAL_TTL}


@router.get("/status")
async def status(request: Request) -> dict:
    retry = _limiter.check("browser-status", request.client.host if request.client else "", 120, 60)
    if retry:
        raise HTTPException(429, "Слишком много проверок входа")
    from api.auth import DEV_TELEGRAM_ID
    if DEV_TELEGRAM_ID and not IS_PRODUCTION:
        return {"authenticated": True, "registration": False}
    pending = await browser_pending_approval(request)
    if pending:
        return {"authenticated": False, "registration": False, "pending": pending}
    authenticated = await session_user(request) is not None
    from services.vk_login import registration_identity
    return {"authenticated": authenticated, "registration": not authenticated and await registration_identity(request) is not None}


@router.post("/logout")
async def logout(request: Request, response: Response) -> dict:
    same_origin(request)
    if BROWSER_ACTOR_HEADER in request.headers:
        await get_current_user(request, authorization="")
    from services.vk_login import BINDING_COOKIE
    async with async_session() as session:
        await session.execute(delete(BrowserSession).where(
            BrowserSession.secret_hash == digest(request.cookies.get(COOKIE_NAME, "")),
        ))
        await session.execute(delete(OAuthLoginAttempt).where(
            OAuthLoginAttempt.binding_hash == digest(request.cookies.get(BINDING_COOKIE, "")),
        ))
        await session.commit()
    response.delete_cookie(COOKIE_NAME, path="/", secure=IS_PRODUCTION, httponly=True, samesite="strict")
    response.delete_cookie(BINDING_COOKIE, path="/", secure=IS_PRODUCTION, httponly=True, samesite="lax")
    return {"ok": True}

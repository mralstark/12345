"""Бэкенд Mini App (ТЗ §2). Общая с ботом БД и общий код в services/ и utils/.

Запуск:  uvicorn api.main:app --host 0.0.0.0 --port 8000
"""

import asyncio
import logging
import json
import re
import time
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware

from api.routers import (
    ball,
    academy,
    academy_materials,
    mentor_preparation,
    analytics,
    applications,
    articles,
    bureau,
    browser_login,
    cells,
    character,
    context,
    documents,
    downloads,
    event_tasks,
    events,
    finance,
    funding,
    members,
    messenger,
    news,
    profile,
    quests,
    regions,
    register,
    reports,
    shop,
    tasks,
    universities,
    vk_login,
    vk_mini,
)
from api.auth import get_current_user
from api.idempotency import idempotency_store
from api.static_compression import PublicAssetCompression
from api.client_release import ClientRelease
from config import (
    ALLOWED_HOSTS,
    BASE_DIR,
    CORS_ALLOWED_ORIGINS,
    IS_PRODUCTION,
    STORAGE_DIR,
    validate_security_config,
)
from database.db import async_session, init_db, check_database_encryption
from database.models import Event
from utils.access import AccessDenied, actor_cell, require_edit, require_same_cell
from services.articles import get_article
from services.browser_login import BROWSER_ACTOR_HEADER, BROWSER_CHANGED_HEADER
from services.images import ImageProcessorBusy
from services.messaging.access import MessagingError
from utils.notify import close_notifier_bot

logger = logging.getLogger(__name__)
audit_logger = logging.getLogger("uvicorn.error")

WEBAPP_DIR = BASE_DIR / "webapp"
LANDING_DIR = BASE_DIR / "landing"


@asynccontextmanager
async def lifespan(app: FastAPI):
    from utils.safe_logging import install_secret_redaction
    install_secret_redaction()
    validate_security_config()
    await init_db()
    await check_database_encryption()
    STORAGE_DIR.mkdir(parents=True, exist_ok=True)
    from config import MESSENGER_ENABLED
    from services.messenger_notifications import run as messaging_worker
    worker = asyncio.create_task(messaging_worker()) if MESSENGER_ENABLED else None
    try:
        yield
    finally:
        if worker:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
        await close_notifier_bot()


app = FastAPI(
    title="Личный кабинет Братства Академистов",
    lifespan=lifespan,
    docs_url=None if IS_PRODUCTION else "/docs",
    redoc_url=None if IS_PRODUCTION else "/redoc",
    openapi_url=None if IS_PRODUCTION else "/openapi.json",
)
app.add_middleware(PublicAssetCompression)

if ALLOWED_HOSTS:
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=list(ALLOWED_HOSTS))

# По умолчанию Mini App и API находятся на одном origin и CORS не требуется.
# Для туннеля разработчик перечисляет точные origin явно.
if CORS_ALLOWED_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(CORS_ALLOWED_ORIGINS),
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=[
            "Authorization", "Content-Type", "Idempotency-Key", "X-Messenger-Actor",
            "X-Upload-Name", "Range", BROWSER_ACTOR_HEADER,
        ],
        expose_headers=[BROWSER_CHANGED_HEADER],
    )


_CONTENT_SECURITY_POLICY = "; ".join(
    (
        "default-src 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "form-action 'self'",
        "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org https://vk.com https://m.vk.com https://vk.ru https://m.vk.ru",
        "script-src 'self' https://telegram.org 'sha256-riitXBKGtl5y5ccA7GF6ccqJuwEVP5tm8j0ff/fbw9U='",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "connect-src 'self'",
    )
)


async def authenticate_cached_mutation(request: Request) -> int | JSONResponse:
    try:
        user = await get_current_user(request, request.headers.get("authorization", ""))
    except HTTPException as error:
        return JSONResponse(status_code=error.status_code, content={"detail": error.detail}, headers=error.headers)
    # A slow body or an in-flight replay may outlast a grant. Recheck auth
    # where the result will be used without charging this request twice.
    request.state.admitted_mutation_actor_id = user.id
    return user.id


async def check_cached_mutation_access(request: Request, body: bytes) -> JSONResponse | None:
    request.state.idempotency_replay = True
    try:
        user = await get_current_user(request, request.headers.get("authorization", ""))
        result = json.loads(body)
        async with async_session() as session:
            if request.url.path == "/api/events":
                event = await session.get(Event, result["id"])
                if event is None:
                    raise HTTPException(404, "Мероприятие не найдено")
                if (event.region_id, event.cell_id) != (result["region_id"], result["cell_id"]):
                    raise HTTPException(409, "Область мероприятия изменилась. Обновите календарь")
                await require_edit(session, user, event.region_id)
                require_same_cell(await actor_cell(session, user), event.cell_id)
            else:
                post = await get_article(session, user, result["id"], edit=True)
                if post.region_id != result["region_id"]:
                    raise HTTPException(409, "Область статьи изменилась. Откройте её заново")
                await articles.require_saved_identity(session, user, post)
    except HTTPException as error:
        return JSONResponse(status_code=error.status_code, content={"detail": error.detail}, headers=error.headers)
    except AccessDenied as error:
        return JSONResponse(status_code=403, content={"detail": str(error)})
    return None


def _client_signal(raw: str) -> dict | None:
    # This is optional telemetry, never an identity or a security decision.
    match = re.fullmatch(r"(0|[1-9][0-9]{0,2}00)/(ok|runtime|promise)", raw)
    if not match:
        return None
    ready_ms, problem = int(match[1]), match[2]
    if ready_ms > 60000 or (ready_ms == 0 and problem == "ok"):
        return None
    return {"ready_ms": ready_ms or None, "problem": problem}


@app.middleware("http")
async def security_headers(request: Request, call_next):
    status_code = 500
    operation = uuid.uuid4().hex if request.url.path.startswith("/api/") else None
    started = time.monotonic()
    try:
        response = await idempotency_store.execute(
            request, call_next, authenticate=authenticate_cached_mutation, check_replay=check_cached_mutation_access,
        )
        status_code = response.status_code
    finally:
        actor_id = getattr(request.state, "audit_actor_id", None)
        if operation:
            elapsed = round((time.monotonic() - started) * 1000)
            wait_ms = getattr(request.state, "poll_wait_seconds", 0) * 1000
            if status_code >= 500 or elapsed >= 1500 + wait_ms:
                # Only server-defined route templates can enter diagnostics.
                route = getattr(request.scope.get("route"), "path", "unmatched")
                audit_logger.warning("cabinet-api %s", json.dumps({
                    "operation": operation, "route": route, "status": status_code, "elapsed_ms": elapsed,
                }))
            if actor_id is not None and request.method == "GET" and status_code == 200:
                signal = _client_signal(request.headers.get("X-Cabinet-Signal", ""))
                if signal:
                    audit_logger.info("cabinet-client %s", json.dumps(signal))
        if (actor_id is not None and not getattr(request.state, "idempotency_replay", False)
                and request.method in {"POST", "PUT", "PATCH", "DELETE"}):
            route = request.scope.get("route")
            route_path = getattr(route, "path", "unmatched")
            if request.url.path.startswith("/api/") and not route_path.startswith("/api/"):
                route_path = "/api" + route_path
            # Route templates exclude attacker-supplied path/query/body values.
            audit_logger.info("security-audit %s", json.dumps({
                "version": 1, "actor_id": actor_id,
                "effective_user_id": getattr(request.state, "audit_effective_user_id", actor_id),
                "method": request.method, "route": route_path,
                "status": status_code,
                **({"operation": operation} if operation else {}),
            }))
    if operation:
        response.headers["X-Request-ID"] = operation
    response.headers.setdefault("Content-Security-Policy", _CONTENT_SECURITY_POLICY)
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Permitted-Cross-Domain-Policies", "none")
    from config import MESSENGER_ENABLED
    microphone = "(self)" if request.url.path == "/" and MESSENGER_ENABLED else "()"
    response.headers.setdefault("Permissions-Policy", f"camera=(), microphone={microphone}, geolocation=()")
    if request.url.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    if IS_PRODUCTION:
        response.headers.setdefault("Strict-Transport-Security", "max-age=31536000")
    return response


@app.exception_handler(AccessDenied)
async def access_denied_handler(request: Request, exc: AccessDenied) -> JSONResponse:
    return JSONResponse(status_code=403, content={"detail": str(exc)})


@app.exception_handler(MessagingError)
async def messaging_error(request: Request, exc: MessagingError) -> JSONResponse:
    headers = {"Retry-After": "60"} if exc.status_code == 429 else {}
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail}, headers=headers)


@app.exception_handler(ValueError)
async def value_error_handler(request: Request, exc: ValueError) -> JSONResponse:
    return JSONResponse(status_code=400, content={"detail": str(exc)})


@app.exception_handler(ImageProcessorBusy)
async def image_busy_handler(request: Request, exc: ImageProcessorBusy) -> JSONResponse:
    return JSONResponse(status_code=429, content={"detail": str(exc)}, headers={"Retry-After": "2"})


for router in (
    ball.router,
    vk_mini.router,
    vk_login.router,
    browser_login.router,
    academy.router,
    academy_materials.router,
    mentor_preparation.router,
    context.router,
    applications.router,
    bureau.router,
    members.router,
    messenger.router,
    finance.router,
    funding.router,
    events.router,
    event_tasks.router,
    documents.router,
    downloads.router,
    cells.router,
    universities.router,
    profile.router,
    register.router,
    regions.router,
    tasks.router,
    articles.router,
    news.router,
    analytics.router,
    reports.router,
    character.router,
    quests.router,
    shop.router,
):
    app.include_router(router, prefix="/api")


@app.get("/healthz")
async def healthz() -> dict:
    return {"status": "ok"}


@app.get("/readyz")
async def readyz() -> JSONResponse:
    from api.readiness import ready
    available = await ready()
    return JSONResponse({"status": "ok" if available else "unavailable"},
                        status_code=200 if available else 503,
                        headers={"Cache-Control": "no-store"})


if LANDING_DIR.exists():
    # Отдельная статичная страница-шлюз: архивный снимок Братства в герое,
    # прокрутка проявляет его и приводит к ссылке на бота. Не путать с самим
    # Mini App ниже: WEBAPP_URL по-прежнему указывает на корень "/".
    app.mount("/welcome", StaticFiles(directory=LANDING_DIR, html=True), name="landing")

if WEBAPP_DIR.exists():
    client_release = ClientRelease(WEBAPP_DIR)
    app.mount("/static", client_release, name="static")

    @app.get("/favicon.ico", include_in_schema=False)
    async def favicon() -> FileResponse:
        return FileResponse(WEBAPP_DIR / "entry-mark.webp", media_type="image/webp",
                            headers={"Cache-Control": "public, max-age=86400"})

    @app.get("/webapp-version")
    async def webapp_version() -> JSONResponse:
        return JSONResponse({"version": client_release.version}, headers={"Cache-Control": "no-store"})

    @app.get("/")
    async def index() -> HTMLResponse:
        return HTMLResponse(client_release.html, headers={"Cache-Control": "no-store"})

"""Бэкенд Mini App (ТЗ §2). Общая с ботом БД и общий код в services/ и utils/.

Запуск:  uvicorn api.main:app --host 0.0.0.0 --port 8000
"""

import logging
import json
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse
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
from api.idempotency import idempotency_store
from api.static_compression import PublicAssetCompression
from config import (
    ALLOWED_HOSTS,
    BASE_DIR,
    CORS_ALLOWED_ORIGINS,
    IS_PRODUCTION,
    STORAGE_DIR,
    validate_security_config,
)
from database.db import init_db, check_database_encryption
from utils.access import AccessDenied
from services.images import ImageProcessorBusy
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
    yield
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
        allow_headers=["Authorization", "Content-Type", "Idempotency-Key"],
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
        "media-src 'self'",
        "connect-src 'self'",
    )
)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    status_code = 500
    try:
        response = await idempotency_store.execute(request, call_next)
        status_code = response.status_code
    finally:
        actor_id = getattr(request.state, "audit_actor_id", None)
        if actor_id is not None and request.method in {"POST", "PUT", "PATCH", "DELETE"}:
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
            }))
    response.headers.setdefault("Content-Security-Policy", _CONTENT_SECURITY_POLICY)
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Permitted-Cross-Domain-Policies", "none")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    if request.url.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    if IS_PRODUCTION:
        response.headers.setdefault("Strict-Transport-Security", "max-age=31536000")
    return response


@app.exception_handler(AccessDenied)
async def access_denied_handler(request: Request, exc: AccessDenied) -> JSONResponse:
    return JSONResponse(status_code=403, content={"detail": str(exc)})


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


def _asset_version(name: str) -> int:
    return int((WEBAPP_DIR / name).stat().st_mtime)


if LANDING_DIR.exists():
    # Отдельная статичная страница-шлюз: архивный снимок Братства в герое,
    # прокрутка проявляет его и приводит к ссылке на бота. Не путать с самим
    # Mini App ниже: WEBAPP_URL по-прежнему указывает на корень "/".
    app.mount("/welcome", StaticFiles(directory=LANDING_DIR, html=True), name="landing")

if WEBAPP_DIR.exists():
    app.mount("/static", StaticFiles(directory=WEBAPP_DIR), name="static")

    @app.get("/webapp-version")
    async def webapp_version() -> JSONResponse:
        """Для самопроверки версии в app.js (см. webapp/app.js, самое начало
        файла) — некоторые клиенты Telegram (замечено на телефонах) держат
        собственный кэш WebView настолько цепко, что не спасают ни версия в
        адресе app.js, ни Cache-Control: no-store на index.html, ни даже
        очистка кэша в настройках Telegram — WebView просто не перезагружается
        заново. Этот эндпоинт всегда бьёт по сети напрямую (сам no-store),
        и app.js при расхождении версий сам форсирует жёсткий переход на новый
        адрес — так до WebView достучаться получается, когда обычное
        кэширование HTTP бессильно."""
        return JSONResponse({"version": _asset_version("app.js")}, headers={"Cache-Control": "no-store"})

    @app.get("/")
    async def index() -> HTMLResponse:
        """Подставляем в ссылки на app.js/styles.css версию по mtime файла —
        адрес меняется сам при каждом деплое. index.html отдаём с no-store."""
        html = (WEBAPP_DIR / "index.html").read_text(encoding="utf-8")
        if getattr(app.state, "chat_preview", False):
            html = html.replace('<body class="product-ui">', '<body class="product-ui" data-chat-preview>')
        for asset in (
            "app.js", "styles.css", "product-ui.css", "liquid-glass.css",
            "liquid-glass.js", "liquid-glass-motion.js", "cabinet-chats.js", "cabinet-chats.css", "articles.js", "funding.js",
            "ball.js", "ball.css", "bootstrap.js", "vk-platform.js",
            "vendor/vk-bridge.min.js", "vendor/telegram-web-app.js",
        ):
            html = html.replace(f"/static/{asset}", f"/static/{asset}?v={_asset_version(asset)}")
        return HTMLResponse(html, headers={"Cache-Control": "no-store"})

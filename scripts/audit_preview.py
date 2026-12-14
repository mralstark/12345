"""Локальный кабинет с вымышленными аккаунтами. Запуск: python scripts/audit_preview.py"""

import argparse
import asyncio
import base64
import json
import multiprocessing
import os
import secrets
import socket
import sys
import tempfile
from contextlib import ExitStack
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
ACCOUNTS = {
    "participant": 900006,
    "leader": 900001,
    "superuser": 900007,
    "coordinator": 900003,
    "federal": 900004,
    "cell-leader": 900008,
    "corporant": 900005,
    "alumni": 900009,
    "guest": None,
}


def configure(directory: Path, role: str, port: int, course_media: Path | None = None) -> None:
    # The preview needs OS paths for fonts, libraries and temporary files.
    # Everything else, including application secrets or provider settings, is fresh.
    keep = {
        "PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "WINDIR",
        "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMDRIVE", "COMSPEC",
        "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE",
    }
    for name in list(os.environ):
        if name.upper() not in keep:
            del os.environ[name]
    os.environ.update(
        APP_ENV="test",
        DATABASE_URL=f"sqlite+aiosqlite:///{(directory / 'demo.db').as_posix()}",
        STORAGE_DIR=str(directory / "storage"),
        DATA_ENCRYPTION_KEY_FILE=str(directory / "key.json"),
        MEDIA_SIGNING_KEY=(directory / "media.key").read_text(encoding="ascii"),
        DEV_TELEGRAM_ID=str(ACCOUNTS[role] or ""),
        WEBAPP_URL=f"http://{HOST}:{port}",
        ALLOWED_HOSTS=HOST,
        MIN_FREE_STORAGE_MB="0",
        PYTHON_DOTENV_DISABLED="1",
        PYTHONDONTWRITEBYTECODE="1",
    )
    if course_media:
        os.environ["BALL_COURSE_MEDIA_DIR"] = str(course_media)
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(ROOT))
    # config calls load_dotenv() at import time. Older supported python-dotenv
    # releases ignore PYTHON_DOTENV_DISABLED, so suppress the call there too.
    with patch("dotenv.load_dotenv", return_value=False):
        import config  # noqa: F401


async def seed(directory: Path) -> None:
    from sqlalchemy import select

    from database.db import async_session, engine
    from database.models import (
        BallParticipant, Member, NewsPost, Region, Task, UniversityCell, User,
    )
    from reportlab.pdfgen.canvas import Canvas
    from scripts.academy_content import import_catalog
    from scripts.seed_demo import main as seed_demo
    from services.articles import validate_content
    from utils.report_export import _register_fonts
    from utils.tz import today

    await seed_demo()
    async with async_session() as session:
        region = (await session.scalars(select(Region).where(Region.name == "Москва"))).one()
        cell = (await session.scalars(select(UniversityCell).where(
            UniversityCell.region_id == region.id,
        ).order_by(UniversityCell.id))).first()
        users = {u.telegram_id: u for u in await session.scalars(select(User))}
        for key, name, role, status in (
            ("participant", "Анна Тестова", "participant", "member"),
            ("corporant", "Даниил Учебный", "participant", "activist"),
            ("alumni", "Ирина Примерова", "participant", "alumni"),
            ("cell-leader", "Илья Примеров", "cell_leader", "member"),
            ("superuser", "Администратор стенда", "superuser", "member"),
        ):
            user = User(telegram_id=ACCOUNTS[key], full_name=name, role=role)
            session.add(user)
            users[user.telegram_id] = user
            user.member = Member(region_id=region.id, cell_id=cell.id, full_name=name, status=status)
        # The stock demo assigns management powers, but does not link a personal profile.
        for key in ("leader", "coordinator", "federal"):
            user = users[ACCOUNTS[key]]
            user.member = Member(region_id=region.id, full_name=user.full_name, status="member")
        await session.flush()
        cell.leader_user_id = users[ACCOUNTS["cell-leader"]].id
        member = users[ACCOUNTS["participant"]]
        leader = users[ACCOUNTS["leader"]]
        content, article_text = validate_content([
            {"tag": "p", "children": ["В начале встречи выберите секретаря и запишите повестку."]},
            {"tag": "p", "children": ["Для каждого решения укажите ответственного и срок. Разошлите протокол участникам."]},
        ], set(), publishing=True)
        session.add_all([
            NewsPost(author_user_id=leader.id, text="В субботу встречаемся в учебной библиотеке. Обсудим программу встречи и распределим вопросы.",
                     byline="Учебное отделение", byline_kind="otdelenie", region_id=region.id),
            NewsPost(author_user_id=leader.id, content_kind="article", article_title="Как вести протокол встречи",
                     article_summary="Памятка для регионального отделения", article_content=content, text=article_text,
                     byline="Учебное отделение", byline_kind="otdelenie", region_id=region.id),
            Task(from_user_id=leader.id, to_user_id=member.id, title="Подготовить вопросы к встрече",
                 text="Выберите два вопроса для обсуждения.", deadline=today() + timedelta(days=4)),
            BallParticipant(user_id=member.id, updated_by_user_id=leader.id),
        ])
        pdf = directory / "meeting.pdf"
        document = Canvas(str(pdf))
        document.setFont(_register_fonts()[0], 14)
        document.drawString(54, 780, "Как подготовиться к встрече")
        document.drawString(54, 745, "Прочитайте программу и запишите два вопроса для обсуждения.")
        document.save()
        catalog = directory / "catalog.json"
        catalog.write_text(json.dumps({
            "books": [{"key": "meeting", "title": "Как подготовиться к встрече", "file": pdf.name}],
            "terms": [{"key": "cell", "term": "Вузовская ячейка",
                       "definition": "Группа участников одного вуза в региональном отделении."}],
        }, ensure_ascii=False), encoding="utf-8")
        await import_catalog(catalog, session, apply=True)
    await engine.dispose()


def register_gallery(app) -> None:
    from starlette.responses import FileResponse

    @app.get("/audit/components", include_in_schema=False)
    async def component_examples():
        return FileResponse(ROOT / "docs/rebuild/components.html")

    @app.get("/audit/components.js", include_in_schema=False)
    async def component_controls():
        return FileResponse(ROOT / "docs/rebuild/components.js", media_type="text/javascript")


def serve(directory: Path, role: str, listener: socket.socket, course_media: Path | None = None) -> None:
    configure(directory, role, listener.getsockname()[1], course_media)
    import uvicorn
    from api.main import app

    register_gallery(app)
    server = uvicorn.Server(uvicorn.Config(app, host=HOST, proxy_headers=False, access_log=False))
    server.run(sockets=[listener])


def main() -> None:
    parser = argparse.ArgumentParser(description="Запускает настоящий UI и API с временной общей демобазой. Ctrl+C завершает сеанс.")
    parser.add_argument("--role", nargs="+", choices=ACCOUNTS, default=["participant", "leader", "superuser"],
                        help="Аккаунты по порядку портов. По умолчанию participant leader superuser.")
    parser.add_argument("--port", type=int, default=8761, help="Первый порт на 127.0.0.1 (по умолчанию 8761).")
    parser.add_argument("--ball-course-media", type=Path, help="Локальная папка курса подготовки к балу с catalog.json и медиа")
    args = parser.parse_args()
    if args.ball_course_media:
        args.ball_course_media = args.ball_course_media.resolve()
        if not (args.ball_course_media / "catalog.json").is_file():
            parser.error("В указанной папке курса отсутствует catalog.json")
    if not 1 <= args.port <= 65536 - len(args.role) or len(set(args.role)) != len(args.role):
        parser.error("Нужны разные роли и свободные порты в диапазоне 1–65535.")

    with ExitStack() as stack:
        listeners = []
        for i, role in enumerate(args.role):
            listener = stack.enter_context(socket.socket())
            try:
                listener.bind((HOST, args.port + i))
            except OSError as exc:
                parser.exit(1, f"Не удалось занять порт {args.port + i}: {exc}\n")
            listeners.append(listener)

        directory = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="cabinet-audit-"))).resolve()
        encoded = base64.urlsafe_b64encode(secrets.token_bytes(64)).decode("ascii")
        key = directory / "key.json"
        with os.fdopen(os.open(key, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
            json.dump({"active": "demo", "keys": {"demo": encoded}}, stream)
        (directory / "media.key").write_text(secrets.token_hex(32), encoding="ascii")
        configure(directory, args.role[0], args.port)
        asyncio.run(seed(directory))
        workers = []
        try:
            for role, listener in zip(args.role, listeners):
                worker = multiprocessing.get_context("spawn").Process(
                    target=serve, args=(directory, role, listener, args.ball_course_media)
                )
                worker.start()
                workers.append(worker)
                print(f"{role}: http://{HOST}:{listener.getsockname()[1]}/", flush=True)
            while all(worker.is_alive() for worker in workers):
                workers[0].join(timeout=0.5)
            if any(worker.exitcode for worker in workers):
                raise SystemExit("Один из процессов API завершился с ошибкой.")
        except KeyboardInterrupt:
            pass
        finally:
            for worker in workers:
                if worker.is_alive():
                    worker.terminate()
            for worker in workers:
                worker.join()


if __name__ == "__main__":
    main()

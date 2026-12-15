"""Aggregate a disposable fixture or an authorised, restored local copy. No writes to the source."""
import argparse
import asyncio
import base64
import contextlib
import io
import json
import os
from pathlib import Path
import secrets
import tempfile

from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool


async def inspect_copy(url):
    from services.data_quality import quality_counts

    engine = create_async_engine(url, hide_parameters=True, poolclass=NullPool)
    try:
        async with engine.connect() as conn:
            if conn.dialect.name == "postgresql":
                await conn.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            else:
                await conn.exec_driver_sql("PRAGMA query_only=ON")
                await conn.exec_driver_sql("BEGIN")
            try:
                return await quality_counts(conn)
            finally:
                await conn.rollback()
    finally:
        await engine.dispose()


def local_copy_url(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError("Укажите файл учебной копии")
    return "sqlite+aiosqlite:///" + path.resolve().as_uri() + "?mode=ro&uri=true"


async def demo(directory: Path):
    from scripts.audit_preview import configure

    key = directory / "key.json"
    with os.fdopen(os.open(key, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
        json.dump({"active":"demo", "keys":{"demo":base64.urlsafe_b64encode(secrets.token_bytes(64)).decode()}}, stream)
    (directory / "media.key").write_text(secrets.token_hex(32), encoding="ascii")
    configure(directory, "guest", 0)
    from database.db import engine
    from scripts.seed_demo import main as populate

    try:
        with contextlib.redirect_stdout(io.StringIO()):
            await populate()
    finally:
        await engine.dispose()
    return await inspect_copy(local_copy_url(directory / "demo.db"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--demo", action="store_true", help="generate a temporary project fixture")
    source.add_argument("--sqlite-copy", type=Path, help="authorised, restored SQLite snapshot")
    source.add_argument("--postgres-copy", action="store_true", help="local restored PostgreSQL in a test environment")
    args = parser.parse_args()
    if args.demo:
        with tempfile.TemporaryDirectory(prefix="cabinet-quality-") as work:
            result = asyncio.run(demo(Path(work)))
        label = "synthetic"
    else:
        if os.environ.get("APP_ENV") != "test" or os.environ.get("PYTHON_DOTENV_DISABLED") != "1":
            parser.error("Use a separate test environment with dotenv disabled")
        if args.sqlite_copy:
            url = local_copy_url(args.sqlite_copy)
            label = "sqlite-copy"
        else:
            url = make_url(os.environ.get("DATABASE_URL", ""))
            if (url.drivername != "postgresql+asyncpg" or url.host != "127.0.0.1" or url.query
                    or url.database != "cabinet_rebuild_test"):
                parser.error("Expected the restored loopback cabinet_rebuild_test database")
            label = "postgres-copy"
        result = asyncio.run(inspect_copy(url))
    print(json.dumps({"source":label, "read_only":True, "counts":result}, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Never echo driver text, protected values, URLs or the input path.
        raise SystemExit(f"Quality report stopped ({type(error).__name__}). Check the copy, schema and key.") from None

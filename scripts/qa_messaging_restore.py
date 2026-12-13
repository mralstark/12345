"""Destructive steps are confined to a brand-new cluster from scripts.preview_postgres."""

import argparse
import asyncio
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from time import perf_counter

from sqlalchemy import select, text
from sqlalchemy.engine import make_url

PREVIOUS = "cee5544b6490b316445dced07bca17406b9fdb60"
PERSON = "Участник учебного восстановления"
BODY = "Сверить текст после восстановления"
ATTACHMENT = "messaging/00000000000000000000000000000001.bin"
CONTENT = "Синтетическое содержимое закрытого вложения".encode()


def require_harness(restored=False):
    work = Path(os.environ["CABINET_TEST_PG_WORK"]).resolve()
    db = make_url(os.environ["DATABASE_URL"])
    name = "cabinet_rebuild_restore" if restored else "cabinet_rebuild_test"
    if (
        os.getenv("APP_ENV") != "test"
        or db.database != name
        or db.host != "127.0.0.1"
        or not work.is_dir()
        or not (work / "pgdata" / "PG_VERSION").is_file()
        or not all(
            Path(os.environ[k]).resolve().is_relative_to(work)
            for k in ("DATA_ENCRYPTION_KEY_FILE", "STORAGE_DIR")
        )
    ):
        raise RuntimeError("Run only inside a newly provisioned scripts.preview_postgres cluster")
    return work, db


async def seed():
    from database.db import async_session, check_database_encryption, engine, init_db
    from database.messaging_models import MessagingAttachment
    from database.models import NotificationPreference, User
    from services import messaging
    from services.messaging.access import now
    from utils.private_files import write_private_file

    await init_db()
    await check_database_encryption()
    try:
        async with async_session() as db:
            user = (await db.scalars(select(User))).one()
            assert user.full_name == PERSON
            db.add(NotificationPreference(user_id=user.id, tasks=False))
            room = await messaging.create_room(db, user, "group", title="Учебный разговор")
            blob = Path(os.environ["STORAGE_DIR"]) / ATTACHMENT
            blob.parent.mkdir(parents=True, exist_ok=True)
            write_private_file(blob, CONTENT)
            db.add(
                MessagingAttachment(
                    id="restore-fixture",
                    conversation_id=room["id"],
                    uploader_id=user.id,
                    kind="file",
                    storage_key=ATTACHMENT,
                    filename="Синтетический файл.txt",
                    mime_type="text/plain",
                    size_bytes=len(CONTENT),
                    created_at=now(),
                )
            )
            await db.flush()
            await messaging.send(
                db, user, room["id"], "restore-receipt", BODY, attachment_ids=["restore-fixture"]
            )
            await db.commit()
            raw = await db.scalar(text("SELECT body FROM messaging_messages LIMIT 1"))
            assert raw.startswith("bdb1:") and BODY.encode() not in blob.read_bytes()
    finally:
        await engine.dispose()


async def verify(mode):
    require_harness(restored=True)
    from database.db import async_session, check_database_encryption, engine
    from database.messaging_models import MessagingAttachment
    from database.models import NotificationPreference, User
    from scripts.migrate_messaging import migrate, rollback_inventory
    from scripts.migrate_notification_preferences import migrate as migrate_preferences
    from services import messaging
    from utils.data_crypto import DataEncryptionError
    from utils.private_files import read_private_file

    try:
        if mode == "wrong":
            try:
                await check_database_encryption()
            except DataEncryptionError:
                return
            raise AssertionError("Wrong recovery key passed readiness")
        if mode == "rollback":
            await rollback_inventory()
            await rollback_inventory()
            return
        await migrate()
        await migrate()
        await migrate_preferences()
        await check_database_encryption()
        async with async_session() as db:
            user = (await db.scalars(select(User))).one()
            assert user.full_name == PERSON
            preferences = await db.get(NotificationPreference, user.id)
            assert preferences is not None
            assert (preferences.events, preferences.tasks, preferences.birthdays) == (True, False, True)
            rooms = await messaging.rooms(db, user)
            assert len(rooms) == 1
            rows = (await messaging.history(db, user, rooms[0]["id"]))["items"]
            assert (
                len(rows) == 1
                and rows[0]["text"] == BODY
                and rows[0]["attachments"][0]["id"] == "restore-fixture"
            )
            attached = await db.get(MessagingAttachment, "restore-fixture")
            assert (
                attached.filename == "Синтетический файл.txt" and attached.storage_key == ATTACHMENT
            )
            assert (
                read_private_file(Path(os.environ["STORAGE_DIR"]) / attached.storage_key) == CONTENT
            )
            repeated = await messaging.send(
                db,
                user,
                rooms[0]["id"],
                "restore-receipt",
                BODY,
                attachment_ids=["restore-fixture"],
            )
            assert repeated["id"] == rows[0]["id"]
            await db.commit()
    finally:
        await engine.dispose()


def old_read(work, env, *, create=False):
    directory = work / "previous-source"
    # Only import the pinned previous release's schema, encryption, and settings. No production config.
    files = [
        "config.py",
        "utils/__init__.py",
        "utils/data_crypto.py",
        *[
            "database/" + name + ".py"
            for name in (
                "__init__",
                "db",
                "encrypted",
                "encryption_state",
                "models",
                "protected_fields",
            )
        ],
    ]
    for file in files:
        dest = directory / file
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(subprocess.check_output(["git", "show", PREVIOUS + ":" + file]))
    code = """
import asyncio, os
from sqlalchemy import select
from database.db import async_session, check_database_encryption, init_db, engine
from database.models import User

async def check():
    creating = os.environ.get('CABINET_OLD_SEED') == '1'
    if creating:
        await init_db()
    await check_database_encryption()
    name = os.environ['CABINET_EXPECTED_FIXTURE_NAME']
    async with async_session() as db:
        if creating:
            assert await db.scalar(select(User.id)) is None
            db.add(User(full_name=name, role='participant'))
            await db.commit()
        assert (await db.scalars(select(User.full_name))).one() == name
    await engine.dispose()

asyncio.run(check())
"""
    subprocess.run(
        [sys.executable, "-B", "-c", code],
        cwd=directory,
        env=dict(
            env, CABINET_EXPECTED_FIXTURE_NAME=PERSON, CABINET_OLD_SEED="1" if create else "0"
        ),
        check=True,
    )


def exercise():
    work, db = require_harness()
    if (work / "backup-set").exists():
        raise RuntimeError("Use a fresh throwaway cluster")
    tools = Path(os.environ["CABINET_TEST_PG_BIN"])
    extension = ".exe" if os.name == "nt" else ""
    env = dict(os.environ)
    env.pop("PYTHONPATH", None)
    env["MIN_FREE_STORAGE_MB"] = "0"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    old_read(work, env, create=True)
    subprocess.run(
        [sys.executable, "-B", "-m", "scripts.migrate_messaging", "--structure-only"],
        env=env,
        check=True,
    )
    # Simulate interruption between additive DDL and inventory enrollment.
    old_read(work, env)
    subprocess.run(
        [sys.executable, "-B", "-m", "scripts.migrate_messaging", "--structure-only"],
        env=env,
        check=True,
    )
    subprocess.run(
        [sys.executable, "-B", "-m", "scripts.release_migrations"],
        env=env,
        check=True,
    )
    asyncio.run(seed())
    backup = work / "backup-set"
    backup.mkdir(mode=0o700)
    owner = work / "independent-recovery"
    owner.mkdir(mode=0o700)
    recovery_key = owner / "key.json"
    shutil.copy2(env["DATA_ENCRYPTION_KEY_FILE"], recovery_key)
    subprocess.run(
        [tools / ("pg_dump" + extension), "-Fc", "--file", backup / "cabinet.dump"],
        env=env,
        check=True,
    )
    shutil.copytree(env["STORAGE_DIR"], backup / "private")
    assert set(p.name for p in backup.iterdir()) == {"cabinet.dump", "private"}
    assert CONTENT not in (backup / "private" / ATTACHMENT).read_bytes()
    start = perf_counter()
    name = "cabinet_rebuild_restore"
    subprocess.run([tools / ("createdb" + extension), name], env=env, check=True)
    env["PGDATABASE"] = name
    env["DATABASE_URL"] = db.set(database=name).render_as_string(hide_password=False)
    env["STORAGE_DIR"] = str(work / "restored-private")
    env["DATA_ENCRYPTION_KEY_FILE"] = str(recovery_key)
    subprocess.run(
        [
            tools / ("pg_restore" + extension),
            "--exit-on-error",
            "--no-owner",
            "--dbname",
            name,
            backup / "cabinet.dump",
        ],
        env=env,
        check=True,
    )
    shutil.copytree(backup / "private", env["STORAGE_DIR"])
    wrong = owner / "wrong.json"
    from scripts.data_encryption import generate_key

    generate_key(wrong)

    def stage(mode, local_env):
        subprocess.run(
            [sys.executable, "-B", "-m", "scripts.qa_messaging_restore", "--stage", mode],
            env=local_env,
            check=True,
        )

    stage("wrong", dict(env, DATA_ENCRYPTION_KEY_FILE=str(wrong)))
    stage("verify", env)
    verified = perf_counter()
    stage("rollback", env)
    old_read(work, env)
    stage("verify", env)
    return {
        "postgres_major": (work / "pgdata" / "PG_VERSION").read_text().strip(),
        "old_revision_verified": PREVIOUS,
        "started_with_previous_populated_schema": True,
        "old_reader_after_partial_upgrade": True,
        "private_file_bytes_verified": len(CONTENT),
        "restored_protected_old_field": True,
        "restored_message_and_receipt": True,
        "restored_reminder_opt_out": True,
        "wrong_key_rejected": True,
        "old_release_opened_after_inventory_rollback": True,
        "reenrolled_without_message_loss": True,
        "seconds_restore_to_verified": round(verified - start, 2),
        "seconds_including_rollback_and_return": round(perf_counter() - start, 2),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--stage", choices=["wrong", "verify", "rollback"], help=argparse.SUPPRESS)
    options = parser.parse_args()
    if options.stage:
        asyncio.run(verify(options.stage))
    else:
        report = json.dumps(exercise(), indent=2)
        print(report)
        if options.out:
            options.out.parent.mkdir(parents=True, exist_ok=True)
            options.out.write_text(report + "\n", encoding="utf-8")

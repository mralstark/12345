"""Only compatible writers may resume against a migrated cabinet database."""

from pathlib import Path
import tarfile

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from scripts import check_rollback_compatibility as rollback


@pytest.fixture
async def isolated(tmp_path, monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    monkeypatch.setattr(rollback, "engine", engine)
    old, current = tmp_path / "old.tar.gz", tmp_path / "current.tar.gz"
    root = Path(__file__).resolve().parents[1]
    for path in (old, current):
        with tarfile.open(path, "w:gz") as archive:
            for name in ("services/news.py", "services/navigation.py", "api/routers/profile.py"):
                archive.add(root / name, arcname=name)
            if path == current:
                for name in ("services/applications.py", "api/routers/events.py", "services/event_mutations.py",
                             "services/notifier.py", "services/reminder_delivery.py"):
                    archive.add(root / name, arcname="./" + name)
    try:
        yield engine, old, current
    finally:
        await engine.dispose()


@pytest.mark.parametrize(("table", "rows", "blocks"), [
    ("membership_applications (state TEXT)", "('pending')", False),
    ("membership_applications (state TEXT, cell_choice TEXT)", "('pending',NULL)", False),
    ("membership_applications (state TEXT, cell_choice TEXT)", "('approved','region')", False),
    ("membership_applications (state TEXT, cell_choice TEXT)", "('pending','region')", True),
    ("membership_applications (state TEXT, cell_choice TEXT)", "('pending','cell')", True),
    ("reminder_deliveries (state TEXT)", "('pending'),('leased'),('failed')", False),
    ("reminder_deliveries (state TEXT)", "('sending')", True),
    ("reminder_deliveries (state TEXT)", "('unknown')", True),
    ("event_create_receipts (request_ref TEXT)", "('retained')", True),
    ("event_attendance (attended BOOLEAN)", "(false)", True),
    ("event_attendance (attended BOOLEAN)", "(true)", True),
])
async def test_old_writers_cannot_restart_over_new_state(isolated, table, rows, blocks):
    engine, old, current = isolated
    async with engine.begin() as conn:
        await conn.execute(text("CREATE TABLE " + table))
    assert await rollback.safe_to_restore(old)
    async with engine.begin() as conn:
        await conn.execute(text("INSERT INTO " + table.split()[0] + " VALUES " + rows))
    for preflight in (False, True):
        assert await rollback.safe_to_restore(old, before_messaging_inventory=preflight) is not blocks
        assert await rollback.safe_to_restore(current, before_messaging_inventory=preflight)

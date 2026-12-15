"""Confirm on an isolated PostgreSQL cluster that provider delays hold no locks."""
import argparse
import asyncio
from datetime import timedelta
import json
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import select, text, update

from database.db import async_session, check_database_encryption, engine, init_db
from database.models import Event, EventAttendance, Member, Region, Task, User
from scripts.check_backend_audit_postgres import require_preview
from scripts.migrate_reminder_delivery import migrate
from services import notifier, reminder_delivery
from utils.tz import now


async def verify(out):
    require_preview()
    async with engine.connect() as conn:
        assert await conn.scalar(text("SELECT to_regclass('public.events')")) is None, "Use an empty cluster"
        version = await conn.scalar(text("SHOW server_version"))
    await init_db()
    await check_database_encryption()
    await migrate()
    await migrate()
    start = now() + timedelta(hours=5)
    async with async_session.begin() as s:
        region = Region(name="Учебный регион")
        s.add(region)
        await s.flush()
        member = Member(full_name="Учебный участник", region_id=region.id)
        event = Event(region_id=region.id, title="Встреча", date=start.date(), time=start.time())
        s.add_all((member, event))
        await s.flush()
        actor = User(full_name=member.full_name, member_id=member.id, role="participant", telegram_id=992451)
        attendance = EventAttendance(member_id=member.id, event_id=event.id, attended=True)
        s.add_all((actor, attendance))
        await s.flush()
        task = Task(title="Проверка", to_user_id=actor.id, from_user_id=actor.id, deadline=now().date())
        s.add(task)
        await s.flush()

    async def delayed(check, mutation):
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold(*args, **kwargs):
            assert not engine.pool.checkedout(), "A database connection remained checked out during the provider call"
            entered.set()
            await release.wait()
            return True

        with patch.object(notifier, "notify_telegram", side_effect=hold) as provider:
            worker = asyncio.create_task(check(None))
            try:
                await asyncio.wait_for(entered.wait(), 10)
                # Re-enter through the public checker. A simultaneous worker
                # must neither send the same message nor block the editor.
                assert await asyncio.wait_for(check(None), 3) == 0
                async with async_session.begin() as db:
                    await db.execute(text("SET LOCAL lock_timeout = '1s'"))
                    assert (await db.execute(mutation)).rowcount == 1
            finally:
                release.set()
                sent = await worker
            assert sent == provider.await_count == 1

    await delayed(notifier.check_event_reminders, update(EventAttendance).where(
        EventAttendance.id == attendance.id,
    ).values(attended=False))
    await delayed(notifier.check_deadlines, update(Task).where(Task.id == task.id).values(
        deadline=task.deadline - timedelta(days=1),
    ))
    await delayed(notifier.check_overdue, update(Task).where(Task.id == task.id).values(status="done"))
    async with async_session() as s:
        row = await s.get(EventAttendance, attendance.id)
        assert not row.attended and row.reminder_sent_on is None
        row = await s.get(Task, task.id)
        assert row.status == "done" and row.deadline_notified_on is None and not row.overdue_notified
        metrics = await reminder_delivery.reminder_metrics(s)
        assert not any(metrics.values())
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({
        "passed": True, "postgres": version,
        "checks": ["repeat migration", "RSVP withdrawal", "deadline change", "overdue completion",
                   "no connection across send", "concurrent worker", "empty queue"],
    }, indent=2) + "\n", encoding="utf-8")


async def main(out):
    try:
        await verify(out)
    finally:
        await engine.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    asyncio.run(main(parser.parse_args().out))

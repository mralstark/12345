"""Only an unstarted lease is safe to retry automatically."""
import asyncio
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

from aiogram.exceptions import TelegramNetworkError, TelegramServerError
from aiogram.methods import SendMessage
import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import create_async_engine

from database.db import async_session
from database.models import (
    Event, EventAttendance, Member, NotificationPreference, ReminderDelivery, Task, User,
)
from scripts import migrate_reminder_delivery
from scripts.release_migrations import STEPS
from services import notifier, reminder_delivery as queue
from utils.tz import now


async def metrics():
    async with async_session() as db:
        return await queue.reminder_metrics(db)


async def event_fixture(session, world):
    start = now() + timedelta(hours=5)
    region = world["moscow"].id
    event = Event(region_id=region, title="Проверка очереди", date=start.date(), time=start.time())
    member = Member(full_name="Учебный участник", region_id=region)
    session.add_all((event, member))
    await session.flush()
    user = User(role="participant", full_name=member.full_name, member_id=member.id, telegram_id=991578)
    mark = EventAttendance(event_id=event.id, member_id=member.id, attended=True)
    session.add_all((user, mark))
    await session.commit()
    return event, mark, user


@pytest.mark.parametrize("reason", ["withdraw", "opt_out", "move", "disable", "reschedule"])
async def test_recheck_after_reservation_cancels_stale_delivery(session, world, monkeypatch, reason):
    event, mark, user = await event_fixture(session, world)
    original = queue.claim
    sender = AsyncMock(return_value=True)
    monkeypatch.setattr(notifier, "notify_telegram", sender)

    async def intervening_edit(key):
        token = await original(key)
        assert token
        if reason == "withdraw":
            mark.attended = False
        elif reason == "opt_out":
            session.add(NotificationPreference(user_id=user.id, events=False))
        elif reason == "move":
            (await session.get(Member, mark.member_id)).region_id = world["tula"].id
        elif reason == "disable":
            user.is_active = False
        else:
            event.date += timedelta(days=1)
        await session.commit()
        return token

    monkeypatch.setattr(queue, "claim", intervening_edit)
    assert await notifier.check_event_reminders(None) == 0
    sender.assert_not_called()
    assert not any((await metrics()).values())
    await session.refresh(mark)
    assert mark.reminder_sent_on is None


async def test_expired_lease_is_reclaimed_and_previous_worker_cannot_send(monkeypatch):
    stamp = 1000
    monkeypatch.setattr(queue, "_now", lambda: stamp)
    key = queue.delivery_key("event", 1)
    await queue.schedule("event", [key])
    original = queue.claim
    first = await original(key)
    assert first and not await original(key)
    stamp += queue.LEASE_SECONDS + 1
    assert (await metrics())["expired"] == 1
    second = await original(key)
    assert second and second != first
    sender = AsyncMock(return_value=True)
    prepare = AsyncMock(return_value=(12345, "Учебная встреча"))
    confirm = AsyncMock()
    monkeypatch.setattr(queue, "claim", AsyncMock(return_value=first))
    assert not await queue.deliver(key, prepare, confirm, sender)
    prepare.assert_not_awaited()
    sender.assert_not_awaited()
    monkeypatch.setattr(queue, "claim", AsyncMock(return_value=second))
    assert await queue.deliver(key, prepare, confirm, sender)
    assert sender.await_count == confirm.await_count == 1
    assert not any((await metrics()).values())


async def test_expired_in_flight_delivery_is_not_replayed(monkeypatch):
    stamp = 1000
    monkeypatch.setattr(queue, "_now", lambda: stamp)
    key = queue.delivery_key("event", 1)
    await queue.schedule("event", [key])
    assert await queue.claim(key)
    async with async_session.begin() as db:
        await db.execute(update(ReminderDelivery).values(state="sending"))
    stamp += queue.LEASE_SECONDS + 1
    assert (await metrics())["unknown"] == 1
    await queue.schedule("event", [key])
    assert not await queue.claim(key)
    assert (await metrics())["unknown"] == 1


async def test_failed_ack_transaction_cannot_trigger_a_second_send(monkeypatch):
    stamp = 1000
    monkeypatch.setattr(queue, "_now", lambda: stamp)
    key = queue.delivery_key("deadline", 123)
    await queue.schedule("deadline", [key])
    prepare = AsyncMock(return_value=(12345, "Учебная задача"))
    sender = AsyncMock(return_value=True)
    with pytest.raises(RuntimeError, match="receipt unavailable"):
        await queue.deliver(key, prepare, AsyncMock(side_effect=RuntimeError("receipt unavailable")), sender)
    # The receipt and the queue deletion rolled back together. The original
    # dispatch intent remains committed, even if the worker has restarted.
    stamp += queue.LEASE_SECONDS + 1
    await queue.schedule("deadline", [key])
    assert not await queue.deliver(key, prepare, AsyncMock(), sender)
    assert sender.await_count == 1
    assert (await metrics())["unknown"] == 1


async def test_quarantine_survives_restart_but_completed_work_expires(monkeypatch):
    stamp = 1000
    monkeypatch.setattr(queue, "_now", lambda: stamp)
    key = queue.delivery_key("overdue", 1)
    await queue.schedule("overdue", [key])
    assert not await queue.deliver(
        key, AsyncMock(return_value=(12345, "Учебная задача")), AsyncMock(), AsyncMock(side_effect=TimeoutError()),
    )
    stamp += 7 * 86400
    await queue.schedule("overdue", [key])
    assert (await metrics())["unknown"] == 1
    assert not await queue.claim(key)
    stamp += 3 * 86400
    await queue.schedule("overdue", [])
    assert not any((await metrics()).values())


@pytest.mark.parametrize("error", [TelegramNetworkError, TelegramServerError, TimeoutError])
async def test_lost_provider_reply_is_quarantined_once(session, world, monkeypatch, error, caplog):
    _, mark, _ = await event_fixture(session, world)
    method = SendMessage(chat_id=991578, text="Проверка очереди")
    failure = error("private-test") if error is TimeoutError else error(method=method, message="private-test")
    bot = SimpleNamespace(send_message=AsyncMock(side_effect=failure))
    assert await notifier.check_event_reminders(bot) == 0
    assert await notifier.check_event_reminders(bot) == 0
    assert bot.send_message.await_count == 1
    assert await metrics() == dict(pending=0, unknown=1, expired=0, failed=0, oldest_pending_seconds=0)
    await session.refresh(mark)
    assert not mark.reminder_sent_on
    assert all(value not in caplog.text for value in ("private-test", "991578", "Проверка очереди"))


async def test_cancellation_after_dispatch_is_not_retried(session, world, monkeypatch):
    await event_fixture(session, world)
    entered = asyncio.Event()

    async def delayed(*args, **kwargs):
        entered.set()
        await asyncio.Event().wait()

    provider = AsyncMock(side_effect=delayed)
    monkeypatch.setattr(notifier, "notify_telegram", provider)
    job = asyncio.create_task(notifier.check_event_reminders(None))
    await asyncio.wait_for(entered.wait(), 4)
    job.cancel()
    with pytest.raises(asyncio.CancelledError):
        await job
    assert await notifier.check_event_reminders(None) == 0
    assert provider.await_count == (await metrics())["unknown"] == 1


async def test_deadline_edit_during_send_is_nonblocking_and_old_receipt_is_not_copied(
    session, world, monkeypatch,
):
    task = Task(title="Учебный срок", from_user_id=world["coordinator"].id,
                to_user_id=world["leader_moscow"].id, deadline=now().date())
    session.add(task)
    await session.commit()
    started, release = asyncio.Event(), asyncio.Event()

    async def slow(*args, **kwargs):
        started.set()
        await release.wait()
        return True

    sender = AsyncMock(side_effect=slow)
    monkeypatch.setattr(notifier, "notify_telegram", sender)
    current = asyncio.create_task(notifier.check_deadlines(None))
    try:
        await asyncio.wait_for(started.wait(), 5)
        assert await asyncio.wait_for(notifier.check_deadlines(None), 3) == 0
        async with asyncio.timeout(3):
            task.deadline += timedelta(days=1)
            await session.commit()
    finally:
        release.set()
        await current
    assert sender.await_count == 1
    await session.refresh(task)
    assert task.deadline_notified_on is None
    assert await notifier.check_deadlines(None) == 1


async def test_unknown_does_not_block_independent_jobs_or_leak_data(session, world, monkeypatch):
    now_day = now().date()
    session.add_all([
        Task(title="Задание", from_user_id=world["coordinator"].id, to_user_id=world[role].id, deadline=now_day)
        for role in ("leader_moscow", "leader_tula", "federal")
    ])
    await session.commit()
    fake = AsyncMock(side_effect=[TimeoutError(), None, True, True])
    monkeypatch.setattr(notifier, "notify_telegram", fake)
    assert await notifier.check_deadlines(None) == 1
    assert (await metrics())["unknown"] == (await metrics())["failed"] == 1
    assert await notifier.check_deadlines(None) == 1
    assert await notifier.check_deadlines(None) == 0
    assert fake.await_count == 4
    assert (await metrics())["unknown"] == 1
    assert (await metrics())["pending"] == 0


async def test_repeatable_reminder_upgrade_preserves_reservations(tmp_path, monkeypatch):
    assert ("migrate_reminder_delivery", {}) in STEPS
    db = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path / 'old.db').as_posix()}")
    monkeypatch.setattr(migrate_reminder_delivery, "engine", db)
    try:
        await migrate_reminder_delivery.migrate()
        async with db.begin() as conn:
            await conn.execute(ReminderDelivery.__table__.insert().values(
                delivery_key="key", kind="event", state="unknown", lease="token",
                created_at=1, last_seen=1, lease_until=2,
            ))
        await migrate_reminder_delivery.migrate()
        async with db.connect() as conn:
            assert await conn.scalar(select(ReminderDelivery.state)) == "unknown"
    finally:
        await db.dispose()

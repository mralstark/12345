"""Stage isolation, progress freshness and private, read-only queue diagnostics."""
import asyncio
import json
import time
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select

import bot
from database.models import Region, ReminderDelivery
from scripts import operations_watch
from services import notifier, reminder_delivery
from services.operations_alerts import alert_health
from utils.bot_health import BotHealth, NOTIFIER_MAX_AGE, NOTIFIER_STAGES, readiness_issues


def polling(tmp_path):
    health = BotHealth(tmp_path / "health.json")
    now = time.time()
    health.data.update(phase="polling", last_poll_success_at=now, updated_at=now,
                       setup_pending=False, notifier_running=True, notifier_stages={})
    return health


async def test_empty_cycle_records_all_steps_without_sending(tmp_path, monkeypatch):
    sender = AsyncMock()
    monkeypatch.setattr(notifier, "notify_telegram", sender)
    health = polling(tmp_path)
    await notifier.run_checks(None, health)
    stages = health.data["notifier_stages"]
    assert set(stages) == set(NOTIFIER_STAGES)
    assert readiness_issues(health.data) == []
    assert all(not s["running"] and s["last_count"] == 0 for s in stages.values())
    sender.assert_not_awaited()


async def test_failure_does_not_skip_other_checks_or_share_a_transaction(tmp_path, monkeypatch, caplog):
    health = polling(tmp_path)
    for operation in ("check_birthdays", "check_deadlines", "check_overdue", "check_event_reminders"):
        monkeypatch.setattr(notifier, operation, AsyncMock(return_value=0))
    monkeypatch.setattr(notifier, "materialize_all", AsyncMock(return_value=0))
    monkeypatch.setattr(notifier, "bump_courses", AsyncMock(return_value=1))
    await notifier.run_checks(None, health)
    stages = health.data["notifier_stages"]
    assert set(stages) == set(NOTIFIER_STAGES)
    assert readiness_issues(health.data) == []
    last_success = stages["birthdays"]["last_success_at"]
    assert stages["birthdays"]["last_count"] == 0
    notifier.check_birthdays.side_effect = ValueError("SYNTHETIC-PRIVATE-CONTEXT")

    async def broken_generation(session):
        session.add(Region(name="Не должна сохраниться"))
        await session.flush()
        raise RuntimeError("SYNTHETIC-PRIVATE-CONTEXT")

    notifier.materialize_all.side_effect = broken_generation
    await notifier.run_checks(None, health)
    assert notifier.check_deadlines.await_count == notifier.check_event_reminders.await_count == 2
    assert notifier.check_overdue.await_count == notifier.bump_courses.await_count == 2
    assert notifier.materialize_all.await_args.args[0] is not notifier.bump_courses.await_args.args[0]
    async with notifier.async_session() as session:
        assert await session.scalar(select(Region.id)) is None
    assert stages["birthdays"]["last_success_at"] == last_success
    assert stages["birthdays"]["last_failure_at"] >= last_success
    assert stages["courses"]["last_count"] == 1
    assert readiness_issues(health.data) == ["bot-notifier-birthdays-failed", "bot-notifier-recurrences-failed"]
    health.write()
    assert "SYNTHETIC-PRIVATE-CONTEXT" not in health.path.read_text() + caplog.text
    notifier.check_birthdays.side_effect = notifier.materialize_all.side_effect = None
    await notifier.run_checks(None, health)
    assert readiness_issues(health.data) == []
    assert stages["birthdays"]["last_success_at"] >= stages["birthdays"]["last_failure_at"]


async def test_blocked_stage_does_not_block_events_and_shutdown_cancels_the_worker(tmp_path, monkeypatch):
    health = polling(tmp_path)
    finished = asyncio.Event()
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def blocked(_):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    async def events(_):
        await started.wait()
        finished.set()
        return 2

    monkeypatch.setattr(notifier, "check_birthdays", blocked)
    monkeypatch.setattr(notifier, "check_event_reminders", events)
    task = asyncio.create_task(bot.observed_notifier(None, health))
    try:
        await asyncio.wait_for(finished.wait(), 3)
        stages = health.data["notifier_stages"]
        assert stages["birthdays"]["running"]
        assert stages["events"]["last_count"] == 2
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert not health.data["notifier_running"] and cancelled.is_set()
    assert not any(stage["running"] for stage in health.data["notifier_stages"].values())


async def test_timeout_marks_just_one_stage(tmp_path, monkeypatch):
    async def hung(_):
        await asyncio.Event().wait()

    health = polling(tmp_path)
    monkeypatch.setattr(notifier, "CHECK_INTERVAL_SECONDS", .15)
    for operation in ("check_deadlines", "check_overdue", "check_event_reminders", "materialize_all", "bump_courses"):
        monkeypatch.setattr(notifier, operation, AsyncMock(return_value=0))
    monkeypatch.setattr(notifier, "check_birthdays", hung)
    await notifier.run_checks(None, health)
    assert readiness_issues(health.data) == ["bot-notifier-birthdays-failed"]


def test_fresh_polling_cannot_mask_one_stale_stage_and_legacy_files_remain_readable(tmp_path):
    health = polling(tmp_path)
    assert readiness_issues(health.data) == []  # startup grace, no complete cycle yet
    for name in NOTIFIER_STAGES:
        health.stage_started(name)
        health.stage_finished(name, 0)
    state = health.data
    stages = state["notifier_stages"]
    stages["events"]["last_success_at"] = time.time() - NOTIFIER_MAX_AGE - 1
    assert readiness_issues(state) == ["bot-notifier-events-stale"]
    state["started_at"] = time.time() - NOTIFIER_MAX_AGE - 1
    del stages["deadlines"]
    assert readiness_issues(state) == ["bot-notifier-deadlines-stale", "bot-notifier-events-stale"]
    del state["notifier_stages"]
    assert readiness_issues(state) == []


async def test_live_queue_even_when_the_bot_is_fresh(tmp_path, session, monkeypatch, capsys):
    health = polling(tmp_path)
    assert readiness_issues(health.data) == []
    issues, empty = await operations_watch.database_health()
    assert issues == [] and empty["pending"] == empty["oldest_pending_seconds"] == 0

    now = int(time.time())
    monkeypatch.setattr(reminder_delivery, "_now", lambda: now)
    overdue = NOTIFIER_MAX_AGE + 1
    for status in ("pending", "failed", "leased", "sending"):
        session.add(ReminderDelivery(
            delivery_key="FIXTURE-KEY-" + status, kind="events", state=status,
            lease="PRIVATE-LEASE", lease_until=now - 1, created_at=now - overdue, last_seen=now,
        ))
    await session.commit()
    problems, snapshot = await operations_watch.database_health()
    assert set(problems) == {"reminder-queue-overdue", "reminder-delivery-failed",
                             "reminder-outcome-unknown", "reminder-lease-expired"}
    assert snapshot == dict(pending=3, failed=1, expired=1, unknown=1, oldest_pending_seconds=overdue)
    directory = tmp_path / "monitor"
    for _ in range(2):
        report = operations_watch.record_state(directory, problems, reminder_queue=snapshot)
    raw = (directory / "status.json").read_text()
    assert json.loads(raw)["reminder_queue"] == snapshot
    assert "FIXTURE-KEY" not in raw and "PRIVATE-LEASE" not in raw
    assert "oldest_pending_seconds" not in capsys.readouterr().out
    sender = AsyncMock()
    assert not await alert_health(directory, report, "", sender=sender)
    sender.assert_not_awaited()


async def test_broken_probe_is_not_an_empty_queue(monkeypatch, caplog):
    monkeypatch.setattr(reminder_delivery, "reminder_metrics", AsyncMock(side_effect=RuntimeError("PRIVATE-LEASE")))
    assert await operations_watch.database_health() == (["reminder-queue-unavailable"], None)
    assert "PRIVATE-LEASE" not in caplog.text

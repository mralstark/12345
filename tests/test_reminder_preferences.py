"""Scheduled reminders use current scope, explicit per-account choices and per-recipient receipts."""
import asyncio
from datetime import datetime, timedelta
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit

import pytest
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import create_async_engine

from database.models import Event, EventAttendance, Member, NotificationPreference, Task, User
from scripts import migrate_notification_preferences as migration
from services import notifier
from tests.conftest import login
from utils.tz import now as tz_now


URL = "/api/me/notifications"


@pytest.fixture
def send(monkeypatch):
    transport = AsyncMock(return_value=True)
    monkeypatch.setattr("config.WEBAPP_URL", "https://cabinet.test")
    monkeypatch.setattr(notifier, "notify_telegram", transport)
    return transport


def assert_target(call, name, value):
    button = call.kwargs["reply_markup"].inline_keyboard[0][0]
    query = parse_qs(urlsplit(button.web_app.url).query)
    assert set(query) == {name, "_r"}
    assert query[name] == [str(value)]


async def participant(session, region, telegram_id):
    member = Member(full_name="Учебный участник", region_id=region.id)
    session.add(member)
    await session.flush()
    user = User(role="participant", member_id=member.id, full_name=member.full_name, telegram_id=telegram_id)
    session.add(user)
    await session.flush()
    return member, user


async def test_preferences_are_private_explicit_and_role_scoped(client, session, world):
    _, user = await participant(session, world["moscow"], 40001)
    await session.commit()
    login(user)
    assert (await client.get("/api/me")).json()["can_set_reminders"] is True
    assert (await client.get(URL)).json() == {"events": True, "tasks": True}
    assert await session.get(NotificationPreference, user.id) is None
    disable = {"category": "events", "enabled": False}
    for payload in [dict(disable, enabled="false"), dict(disable, category="other"),
                    dict(disable, user_id=world["leader_moscow"].id)]:
        assert (await client.patch(URL, json=payload)).status_code == 422
    assert (await client.patch(URL, json=dict(disable, category="birthdays"))).status_code == 403
    for _ in range(2):
        assert (await client.patch(URL, json=disable)).json() == {"events": False, "tasks": True}
    assert (await client.patch(URL, json=dict(disable, category="tasks"))).json() == {"events": False, "tasks": False}
    assert (await client.patch(URL, json=dict(disable, enabled=True))).json() == {"events": True, "tasks": False}
    login(world["leader_moscow"])
    assert (await client.get(URL)).json() == {"tasks": True, "birthdays": True}
    login(user)
    assert (await client.get(URL)).json() == {"events": True, "tasks": False}
    user._impersonated_by = world["superuser"]
    assert (await client.get(URL)).status_code == 403
    assert (await client.patch(URL, json=disable)).status_code == 403
    del user._impersonated_by
    user.telegram_id = None
    assert (await client.get("/api/me")).json()["can_set_reminders"] is False
    assert (await client.get(URL)).status_code == 403
    assert (await client.patch(URL, json=disable)).status_code == 403


async def test_one_rsvp_receipt_across_midnight_and_late_joiners(client, session, world, monkeypatch, send):
    now = datetime(2026, 12, 10, 21, tzinfo=tz_now().tzinfo)
    monkeypatch.setattr(notifier, "tz_now", lambda: now)
    region = world["moscow"]
    moment = now + timedelta(hours=15)
    event = Event(region_id=region.id, title="Проверка", date=moment.date(), time=moment.time())
    session.add(event)
    first, _ = await participant(session, region, 41001)
    session.add(EventAttendance(event_id=event.id, member_id=first.id))
    await session.commit()
    results = await asyncio.gather(notifier.check_event_reminders(None), notifier.check_event_reminders(None))
    assert sum(results) == 1
    assert_target(send.await_args, "event", event.id)
    second, _ = await participant(session, region, 41002)
    session.add(EventAttendance(event_id=event.id, member_id=second.id))
    await session.commit()
    assert await notifier.check_event_reminders(None) == 1
    assert [call.args[0] for call in send.await_args_list] == [41001, 41002]
    now += timedelta(hours=4)
    assert await notifier.check_event_reminders(None) == 0
    login(world["leader_moscow"])
    url = f"/api/events/{event.id}"
    assert (await client.patch(url, json={"title": "Новое название", "time": "12:00"})).status_code == 200
    assert await notifier.check_event_reminders(None) == 0
    assert (await client.patch(url, json={"time": "13:00"})).status_code == 200
    assert await notifier.check_event_reminders(None) == 2
    assert "13:00" in send.await_args.args[1]
    assert await notifier.check_event_reminders(None) == 0


async def test_event_requires_current_region_membership_active_account_and_consent(
    session, world, send, client,
):
    region = world["moscow"]
    moment = tz_now() + timedelta(hours=8)
    event = Event(region_id=region.id, title="Учебное событие", date=moment.date(), time=moment.time())
    session.add(event)
    moved, _ = await participant(session, region, 42001)
    inactive, _ = await participant(session, region, 42002)
    disabled, account = await participant(session, region, 42003)
    opted_out, user = await participant(session, region, 42004)
    moved.region_id = world["tula"].id
    inactive.is_active = False
    account.is_active = False
    session.add_all(EventAttendance(event_id=event.id, member_id=member.id)
                    for member in [moved, inactive, disabled, opted_out])
    await session.commit()
    login(user)
    assert (await client.patch(URL, json={"category": "events", "enabled": False})).status_code == 200
    assert await notifier.check_event_reminders(None) == 0
    send.assert_not_awaited()
    assert (await client.patch(URL, json={"category": "events", "enabled": True})).status_code == 200
    assert await notifier.check_event_reminders(None) == 1
    assert send.await_args.args[0] == 42004


async def test_task_reminders_and_birthdays_are_independent(client, world, session, send):
    leader, author = world["leader_moscow"], world["coordinator"]
    today = notifier.tz_today()
    task = Task(title="Скоро", from_user_id=author.id, to_user_id=leader.id, deadline=today)
    overdue = Task(title="Вчера", from_user_id=author.id, to_user_id=leader.id, deadline=today - timedelta(days=1))
    session.add_all([task, overdue, Member(full_name="Участник", region_id=world["moscow"].id, birth_date=today)])
    await session.commit()
    login(leader)
    for category in ("tasks", "birthdays"):
        assert (await client.patch(URL, json={"category": category, "enabled": False})).status_code == 200
    assert await notifier.check_birthdays(None) == 0
    assert await notifier.check_deadlines(None) == 0
    assert await notifier.check_overdue(None) == 1
    assert send.await_count == 1 and send.await_args.args[0] == author.telegram_id
    assert_target(send.await_args, "task", overdue.id)
    await client.patch(URL, json={"category": "tasks", "enabled": True})
    assert await notifier.check_overdue(None) == 0
    assert await notifier.check_birthdays(None) == 0
    assert await notifier.check_deadlines(None) == 1
    assert send.await_args.args[0] == leader.telegram_id
    assert_target(send.await_args, "task", task.id)
    await client.patch(URL, json={"category": "birthdays", "enabled": True})
    assert await notifier.check_birthdays(None) == 1


async def test_migration_preserves_opt_out_and_old_reader(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path / 'old.db').as_posix()}")
    monkeypatch.setattr(migration, "engine", engine)
    try:
        async with engine.begin() as db:
            await db.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY, label TEXT)"))
            await db.execute(text("INSERT INTO users VALUES (42, 'Synthetic')"))
        await migration.migrate()
        async with engine.begin() as db:
            await db.execute(text("INSERT INTO notification_preferences(user_id, events) VALUES (42, 0)"))
        await migration.migrate()
        async with engine.begin() as db:
            assert (await db.execute(text("SELECT * FROM users"))).one() == (42, "Synthetic")
            assert (await db.execute(select(NotificationPreference.__table__))).one() == (42, False, True, True)
    finally:
        await engine.dispose()


@pytest.mark.parametrize("bad_schema", ["missing", "no_pk", "null", "false", "no_fk"])
async def test_partial_migration_fails_closed_without_overwriting_data(tmp_path, monkeypatch, bad_schema):
    engine = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path / 'partial.db').as_posix()}")
    monkeypatch.setattr(migration, "engine", engine)
    schema = """CREATE TABLE notification_preferences (
        user_id INTEGER NOT NULL PRIMARY KEY,
        tasks BOOLEAN NOT NULL DEFAULT 1,
        birthdays BOOLEAN NOT NULL DEFAULT 1,
        events BOOLEAN NOT NULL DEFAULT 1,
        FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
    )"""
    schema = {
        "missing": schema.replace("birthdays BOOLEAN NOT NULL DEFAULT 1,", ""),
        "no_pk": schema.replace("PRIMARY KEY", ""),
        "null": schema.replace("events BOOLEAN NOT NULL", "events BOOLEAN"),
        "false": schema.replace("DEFAULT 1", "DEFAULT 0"),
        "no_fk": schema.replace("ON DELETE CASCADE", ""),
    }[bad_schema]
    try:
        async with engine.begin() as db:
            await db.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY)"))
            await db.execute(text("INSERT INTO users VALUES (1)"))
            await db.execute(text(schema))
            await db.execute(text("INSERT INTO notification_preferences(user_id, events) VALUES (1, 0)"))
        with pytest.raises(RuntimeError, match="notification_preferences"):
            await migration.migrate()
        async with engine.connect() as db:
            assert await db.scalar(text("SELECT events FROM notification_preferences WHERE user_id = 1")) == 0
    finally:
        await engine.dispose()

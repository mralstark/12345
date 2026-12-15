"""Scheduled Telegram reminders. Commit a receipt only after confirmed delivery."""

import asyncio
import logging
from datetime import datetime, timedelta
from datetime import time as time_
from functools import partial

from aiogram import Bot
from sqlalchemy import or_, select, update

from database.db import async_session
from database.models import (
    EVENT_STATUS_PLANNED,
    TASK_STATUSES_OPEN,
    BirthdayNotice,
    Event,
    EventAttendance,
    Member,
    NotificationPreference,
    Region,
    Task,
    User,
)
from services import reminder_delivery
from services.education import bump_courses
from services.recurring_events import materialize_all
from utils.bot_health import BotHealth, NOTIFIER_INTERVAL
from utils.notify import escape_telegram_html, notify_telegram
from utils.parser import first_and_patronymic, format_date_ru
from utils.tz import now as tz_now
from utils.tz import today as tz_today
from utils.webapp_entry import entry_keyboard

logger = logging.getLogger(__name__)

CHECK_INTERVAL_SECONDS = NOTIFIER_INTERVAL
DEADLINE_WARNING_DAYS = 1
EVENT_REMINDER_LEAD = timedelta(hours=24)
# The rollback guard checks which opt-outs this worker enforces.
NOTIFICATION_PREFERENCE_CATEGORIES = ("events", "tasks", "birthdays")


def _enabled(statement, category):
    # A missing preference row means the original opt-in defaults.
    return statement.outerjoin(NotificationPreference, NotificationPreference.user_id == User.id).where(
        User.is_active.is_(True), User.telegram_id.is_not(None), category.is_not(False),
    )


async def _send(bot, recipient, text, keyboard=None):
    return await notify_telegram(
        recipient, text, bot=bot, reply_markup=keyboard, retries=0, raise_uncertain=True,
    )


async def _dispatch(kind, jobs, bot, prepare, confirm):
    await reminder_delivery.schedule(kind, jobs)
    sent = 0
    for key, args in jobs.items():
        sent += await reminder_delivery.deliver(
            key, partial(prepare, *args), partial(confirm, *args), partial(_send, bot),
        )
    return sent


def _birthday_due(today):
    return select(Member.id, Member.birth_date).where(
        Member.is_active.is_(True), Member.birth_date.is_not(None),
        ~select(BirthdayNotice.id).where(
            BirthdayNotice.member_id == Member.id, BirthdayNotice.year == today.year,
        ).exists(),
    )


async def _birthday_message(member_id, today, session):
    if today != tz_today():
        return None
    recipient = _enabled(
        _birthday_due(today).where(Member.id == member_id, Region.is_active.is_(True))
        .join(Region, Region.id == Member.region_id)
        .join(User, User.id == Region.leader_user_id)
        .add_columns(Member.full_name, Member.phone, Region.name, User.telegram_id),
        NotificationPreference.birthdays,
    )
    row = (await session.execute(recipient)).one_or_none()
    if not row:
        return None
    _, birth, full_name, phone, region_name, address = row
    if (birth.month, birth.day) != (today.month, today.day):
        return None
    return (address,
            f"🎂 <b>День рождения</b>\n\n"
            f"Сегодня {today.year - birth.year} лет — {escape_telegram_html(full_name)} "
            f"({escape_telegram_html(region_name)}).\n"
            f"{escape_telegram_html('Телефон: ' + phone) if phone else ''}")


async def _birthday_receipt(member_id, today, session):
    # A member may have been removed during the external provider call.
    if await session.get(Member, member_id, with_for_update=True):
        session.add(BirthdayNotice(member_id=member_id, year=today.year))


async def check_birthdays(bot: Bot) -> int:
    today = tz_today()
    async with async_session() as session:
        jobs = {
            reminder_delivery.delivery_key("birthday", member_id, today.year): (member_id, today)
            for member_id, birth in await session.execute(_birthday_due(today))
            if (birth.month, birth.day) == (today.month, today.day)
        }
    return await _dispatch("birthday", jobs, bot, _birthday_message, _birthday_receipt)


def _deadline_due(today):
    return _enabled(
        select(Task.id, Task.deadline, Task.to_user_id).join(User, User.id == Task.to_user_id).where(
            Task.status.in_(TASK_STATUSES_OPEN),
            Task.deadline.between(today, today + timedelta(days=DEADLINE_WARNING_DAYS)),
            Task.deadline_notified_on.is_distinct_from(today),
        ),
        NotificationPreference.tasks,
    )


async def _deadline_message(task_id, deadline, user_id, today, session):
    if today != tz_today():
        return None
    row = (await session.execute(_deadline_due(today).where(
        Task.id == task_id, Task.deadline == deadline, Task.to_user_id == user_id,
    ).add_columns(Task.title, User.telegram_id))).one_or_none()
    if not row:
        return None
    when = "сегодня" if deadline == today else format_date_ru(deadline)
    return (row.telegram_id,
            f"⏰ <b>Приближается срок</b>\n\n«{escape_telegram_html(row.title)}» — "
            f"до {escape_telegram_html(when)}.", entry_keyboard("Открыть задачу", task=task_id))


async def _deadline_receipt(task_id, deadline, user_id, today, session):
    await session.execute(update(Task).where(
        Task.id == task_id, Task.deadline == deadline, Task.to_user_id == user_id,
        or_(Task.deadline_notified_on.is_(None), Task.deadline_notified_on < today),
    ).values(deadline_notified_on=today))


async def check_deadlines(bot: Bot) -> int:
    today = tz_today()
    async with async_session() as session:
        jobs = {
            reminder_delivery.delivery_key("deadline", *row, today): (*row, today)
            for row in await session.execute(_deadline_due(today))
        }
    return await _dispatch("deadline", jobs, bot, _deadline_message, _deadline_receipt)


def _overdue_due():
    return select(Task).where(
        Task.status.in_(TASK_STATUSES_OPEN), Task.deadline < tz_today(), Task.overdue_notified.is_(False),
    )


async def _overdue_task(session, task_id, deadline, author_id, assignee_id, reviewed_at):
    return await session.scalar(_overdue_due().where(
        Task.id == task_id, Task.from_user_id == author_id, Task.to_user_id == assignee_id,
        Task.deadline == deadline, Task.reviewed_at == reviewed_at,
    ).with_for_update())


def _ack_overdue(task, author):
    if author:
        task.overdue_author_notified = True
    else:
        task.overdue_assignee_notified = True
        if task.from_user_id == task.to_user_id:
            task.overdue_author_notified = True
    task.overdue_notified = task.overdue_assignee_notified and task.overdue_author_notified


async def _overdue_message(identity, author, session):
    task = await _overdue_task(session, *identity)
    if task is None or (task.overdue_author_notified if author else task.overdue_assignee_notified):
        return None
    if author and task.from_user_id == task.to_user_id:
        if task.overdue_assignee_notified:
            _ack_overdue(task, author)
        return None
    user_id = task.from_user_id if author else task.to_user_id
    address = await session.scalar(_enabled(
        select(User.telegram_id).where(User.id == user_id), NotificationPreference.tasks,
    ))
    if not address:
        # Keep the original opt-out policy: never build up an overdue backlog.
        _ack_overdue(task, author)
        return None
    text = (f"🔴 <b>Задача просрочена</b>\n\n"
            f"«{escape_telegram_html(task.title)}»\nСрок был: {format_date_ru(task.deadline)}")
    if author:
        name = await session.scalar(select(User.full_name).where(User.id == task.to_user_id))
        text += f"\nИсполнитель: {escape_telegram_html(name or '—')}"
    return address, text, entry_keyboard("Открыть задачу", task=task.id)


async def _overdue_receipt(identity, author, session):
    task = await _overdue_task(session, *identity)
    if task is not None:
        _ack_overdue(task, author)


async def check_overdue(bot: Bot) -> int:
    jobs = {}
    async with async_session() as session:
        rows = await session.execute(_overdue_due().with_only_columns(
            Task.id, Task.deadline, Task.from_user_id, Task.to_user_id, Task.reviewed_at,
            Task.overdue_assignee_notified, Task.overdue_author_notified,
        ))
        for row in rows:
            identity = row[:5]
            for author, done in ((False, row.overdue_assignee_notified), (True, row.overdue_author_notified)):
                if not done:
                    jobs[reminder_delivery.delivery_key("overdue", *identity, author)] = (identity, author)
    return await _dispatch("overdue", jobs, bot, _overdue_message, _overdue_receipt)


def _event_pending():
    return _enabled(
        select(Event.id, Event.date, Event.time, EventAttendance.id, Member.id, User.id)
        .select_from(EventAttendance)
        .join(Event, Event.id == EventAttendance.event_id)
        .join(Region, Region.id == Event.region_id)
        .join(Member, Member.id == EventAttendance.member_id)
        .join(User, User.member_id == Member.id)
        .where(
            Event.status == EVENT_STATUS_PLANNED,
            Region.is_active.is_(True), Member.is_active.is_(True), Member.region_id == Event.region_id,
            EventAttendance.attended.is_(True), EventAttendance.reminder_sent_on.is_(None),
        ),
        NotificationPreference.events,
    )


def _within_window(date, time, now):
    start = datetime.combine(date, time or time_(0, 0), tzinfo=now.tzinfo)
    return now < start <= now + EVENT_REMINDER_LEAD


async def _event_message(event_id, date, time, attendance_id, member_id, user_id, session):
    if not _within_window(date, time, tz_now()):
        return None
    row = (await session.execute(_event_pending().where(
        Event.id == event_id, Event.date == date, Event.time == time,
        EventAttendance.id == attendance_id, Member.id == member_id, User.id == user_id,
    ).add_columns(User.telegram_id, User.full_name, Event.title))).one_or_none()
    if not row:
        return None
    when = format_date_ru(date) + (time.strftime(' в %H:%M') if time else '')
    return (row.telegram_id,
            f"📅 <b>Напоминание</b>\n\n{escape_telegram_html(first_and_patronymic(row.full_name))}, "
            f"мероприятие «{escape_telegram_html(row.title)}» состоится "
            f"{escape_telegram_html(when)}. Вы отметились как «иду».",
            entry_keyboard("Открыть событие", event=event_id))


async def _event_receipt(event_id, date, time, attendance_id, member_id, user_id, session):
    # The leader can reschedule while the network is busy. Lock in the
    # same order as edits (event first), and never stamp a replacement RSVP.
    event = await session.scalar(select(Event).where(
        Event.id == event_id, Event.date == date, Event.time == time, Event.status == EVENT_STATUS_PLANNED,
    ).with_for_update())
    if not event:
        return
    today = tz_now().date()
    accepted = await session.scalar(update(EventAttendance).where(
        EventAttendance.id == attendance_id, EventAttendance.event_id == event_id,
        EventAttendance.member_id == member_id, EventAttendance.attended.is_(True),
        EventAttendance.reminder_sent_on.is_(None),
        select(User.id).where(User.id == user_id, User.member_id == member_id).exists(),
    ).values(reminder_sent_on=today).returning(EventAttendance.id))
    if accepted and not await session.scalar(_event_pending().where(Event.id == event_id).limit(1)):
        # Compatibility marker only. Late joiners still get their own receipts.
        event.reminder_sent_on = today


async def check_event_reminders(bot: Bot) -> int:
    now = tz_now()
    today = now.date()
    async with async_session() as session:
        due = _event_pending().where(Event.date.in_([today, today + timedelta(days=1)]))
        jobs = {
            reminder_delivery.delivery_key("event", *row): tuple(row)
            for row in await session.execute(due) if _within_window(row.date, row.time, now)
        }
    return await _dispatch("event", jobs, bot, _event_message, _event_receipt)


async def _database_step(operation) -> int:
    # An aborted transaction in one job must not poison the next one.
    async with async_session() as session:
        return await operation(session)


async def run_checks(bot: Bot, health: BotHealth | None = None) -> None:
    async def run_stage(name, operation):
        if health is not None:
            health.stage_started(name)
        try:
            # Bound a stuck stage while keeping sibling checks independent.
            async with asyncio.timeout(CHECK_INTERVAL_SECONDS):
                count = await operation()
        except Exception as exc:
            # Exception messages can contain names, phone numbers and URLs.
            logger.error("notifier-stage-failed %s %s", name, type(exc).__name__)
            count = None
        if health is not None:
            health.stage_finished(name, count)

    async with asyncio.TaskGroup() as group:
        group.create_task(run_stage("birthdays", lambda: check_birthdays(bot)))
        group.create_task(run_stage("deadlines", lambda: check_deadlines(bot)))
        group.create_task(run_stage("overdue", lambda: check_overdue(bot)))
        group.create_task(run_stage("events", lambda: check_event_reminders(bot)))
        group.create_task(run_stage("recurrences", lambda: _database_step(materialize_all)))
        group.create_task(run_stage("courses", lambda: _database_step(bump_courses)))


async def notifier_loop(bot: Bot, health: BotHealth | None = None) -> None:
    loop = asyncio.get_running_loop()
    while True:
        next_check = loop.time() + CHECK_INTERVAL_SECONDS
        try:
            await run_checks(bot, health)
        except Exception as exc:
            logger.error("notifier-cycle-failed %s", type(exc).__name__)
        # A slow provider should not add another full interval to the cycle.
        await asyncio.sleep(max(0, next_check - loop.time()))

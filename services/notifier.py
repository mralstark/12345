"""Scheduled Telegram reminders. Commit a receipt only after confirmed delivery."""

import asyncio
import logging
from datetime import datetime, timedelta
from datetime import time as time_
from functools import wraps

from aiogram import Bot
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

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
from services.education import bump_courses
from services.recurring_events import materialize_all
from utils.notify import escape_telegram_html, notify_telegram
from utils.parser import first_and_patronymic, format_date_ru
from utils.tz import now as tz_now
from utils.tz import today as tz_today
from utils.webapp_entry import entry_keyboard

logger = logging.getLogger(__name__)

CHECK_INTERVAL_SECONDS = 15 * 60
DEADLINE_WARNING_DAYS = 1
EVENT_REMINDER_LEAD = timedelta(hours=24)
# The rollback guard checks which opt-outs this worker enforces.
NOTIFICATION_PREFERENCE_CATEGORIES = ("events", "tasks", "birthdays")


def _single_run(check):
    # SQLite has no row locks. Avoid overlapping runs inside the bot process.
    running = asyncio.Lock()

    @wraps(check)
    async def run(bot: Bot) -> int:
        if running.locked():
            return 0
        async with running:
            return await check(bot)
    return run


def _enabled(statement, category):
    # A missing preference row means the original opt-in defaults.
    return statement.outerjoin(NotificationPreference, NotificationPreference.user_id == User.id).where(
        User.is_active.is_(True), User.telegram_id.is_not(None), category.is_not(False),
    )


async def check_birthdays(bot: Bot) -> int:
    """Уведомление руководителю в сам день рождения члена состава (ТЗ §6)."""
    today = tz_today()
    sent = 0

    async with async_session() as session:
        # Birth dates are protected fields. Decrypt only dates while scanning,
        # then resolve the current leader and their preference just before sending.
        members = select(Member.id, Member.birth_date).where(
            Member.is_active.is_(True), Member.birth_date.is_not(None)
        )
        birthdays = [
            member_id for member_id, birth in (await session.execute(members))
            if (birth.month, birth.day) == (today.month, today.day)
        ]
        for member_id in birthdays:
            recipient = _enabled(
                select(Member.full_name, Member.phone, Member.birth_date, Region.name, User.telegram_id)
                .select_from(Member)
                .join(Region, Region.id == Member.region_id)
                .join(User, User.id == Region.leader_user_id)
                .where(Member.id == member_id, Member.is_active.is_(True), Region.is_active.is_(True)),
                NotificationPreference.birthdays,
            )
            row = (await session.execute(recipient)).one_or_none()
            if row is None:
                continue
            full_name, phone, birth_date, region_name, leader_telegram_id = row
            if not birth_date or (birth_date.month, birth_date.day) != (today.month, today.day):
                continue
            existing = await session.scalar(select(BirthdayNotice.id).where(
                BirthdayNotice.member_id == member_id, BirthdayNotice.year == today.year,
            ))
            if existing is not None:
                continue
            session.add(BirthdayNotice(member_id=member_id, year=today.year))
            try:
                # The unique key excludes other workers until commit or rollback.
                await session.flush()
            except IntegrityError:
                await session.rollback()
                continue
            age = today.year - birth_date.year
            receipt = await notify_telegram(
                leader_telegram_id,
                f"🎂 <b>День рождения</b>\n\n"
                f"Сегодня {age} лет — {escape_telegram_html(full_name)} "
                f"({escape_telegram_html(region_name)}).\n"
                f"{escape_telegram_html('Телефон: ' + phone) if phone else ''}",
                bot=bot,
            )
            if receipt:
                await session.commit()
                sent += 1
            else:
                await session.rollback()
    return sent


@_single_run
async def check_deadlines(bot: Bot) -> int:
    """Напоминание исполнителю о приближающемся сроке."""
    today = tz_today()
    threshold = today + timedelta(days=DEADLINE_WARNING_DAYS)
    sent = 0

    due = _enabled(
        select(Task, User.telegram_id).join(User, User.id == Task.to_user_id).where(
            Task.status.in_(TASK_STATUSES_OPEN),
            Task.deadline.between(today, threshold),
            Task.deadline_notified_on.is_distinct_from(today),
        ),
        NotificationPreference.tasks,
    )
    async with async_session() as session:
        ids = (await session.scalars(due.with_only_columns(Task.id))).all()
        for task_id in ids:
            # Recheck recipients and claim just one delivery, never the whole batch.
            claim = due.where(Task.id == task_id).with_for_update(of=Task, skip_locked=True)
            row = (await session.execute(claim)).one_or_none()
            if row is None:
                continue
            task, recipient = row
            when = "сегодня" if task.deadline == today else format_date_ru(task.deadline)
            receipt = await notify_telegram(
                recipient,
                f"⏰ <b>Приближается срок</b>\n\n«{escape_telegram_html(task.title)}» — "
                f"до {escape_telegram_html(when)}.",
                bot=bot, reply_markup=entry_keyboard("Открыть задачу", task=task.id),
            )
            if receipt:
                task.deadline_notified_on = today
                sent += 1
            await session.commit()
    return sent


@_single_run
async def check_overdue(bot: Bot) -> int:
    """Просрочка — уведомление и исполнителю, и постановщику (ТЗ §14)."""
    sent = 0
    due = select(Task).where(
        Task.status.in_(TASK_STATUSES_OPEN), Task.deadline < tz_today(), Task.overdue_notified.is_(False),
    )
    recipients = _enabled(select(User.telegram_id), NotificationPreference.tasks)
    async with async_session() as session:
        ids = (await session.scalars(due.with_only_columns(Task.id))).all()
        for task_id in ids:
            for author in (False, True):
                flag = Task.overdue_author_notified if author else Task.overdue_assignee_notified
                claim = due.where(Task.id == task_id, flag.is_(False)).with_for_update(skip_locked=True)
                task = await session.scalar(claim.execution_options(populate_existing=True))
                if task is None:
                    continue
                if author and task.from_user_id == task.to_user_id:
                    task.overdue_author_notified = task.overdue_assignee_notified
                else:
                    user_id = task.from_user_id if author else task.to_user_id
                    recipient = await session.scalar(recipients.where(User.id == user_id))
                    # An opted-out or missing recipient should not build up a backlog.
                    done = not recipient
                    if recipient:
                        text = (
                            f"🔴 <b>Задача просрочена</b>\n\n"
                            f"«{escape_telegram_html(task.title)}»\nСрок был: {format_date_ru(task.deadline)}"
                        )
                        if author:
                            name = await session.scalar(select(User.full_name).where(User.id == task.to_user_id))
                            text += f"\nИсполнитель: {escape_telegram_html(name or '—')}"
                        receipt = await notify_telegram(
                            recipient, text, bot=bot, reply_markup=entry_keyboard("Открыть задачу", task=task.id),
                        )
                        if receipt:
                            done = True
                            sent += 1
                    setattr(task, flag.key, done)
                task.overdue_notified = task.overdue_assignee_notified and task.overdue_author_notified
                await session.commit()
    return sent


@_single_run
async def check_event_reminders(bot: Bot) -> int:
    """One receipt per RSVP and scheduled start, including late RSVPs and midnight."""
    now = tz_now()
    today = now.date()
    sent = 0
    pending = _enabled(
        select(EventAttendance, User.telegram_id, User.full_name, Event.title)
        .select_from(EventAttendance)
        .join(Event, Event.id == EventAttendance.event_id)
        .join(Region, Region.id == Event.region_id)
        .join(Member, Member.id == EventAttendance.member_id)
        .join(User, User.member_id == Member.id)
        .where(
            Event.date.in_([today, today + timedelta(days=1)]),
            Event.status == EVENT_STATUS_PLANNED,
            Region.is_active.is_(True), Member.is_active.is_(True), Member.region_id == Event.region_id,
            EventAttendance.attended.is_(True), EventAttendance.reminder_sent_on.is_(None),
        ),
        NotificationPreference.events,
    )
    async with async_session() as session:
        candidates = pending.with_only_columns(Event.id, Event.date, Event.time, EventAttendance.id)
        deliveries = {}
        for event_id, date, time, attendance_id in await session.execute(candidates):
            starts_at = datetime.combine(date, time or time_(0, 0), tzinfo=now.tzinfo)
            if now < starts_at <= now + EVENT_REMINDER_LEAD:
                deliveries.setdefault((event_id, date, time), []).append(attendance_id)

        for (event_id, date, time), attendance_ids in deliveries.items():
            when = format_date_ru(date) + (time.strftime(' в %H:%M') if time else '')
            same_start = (Event.id == event_id, Event.date == date, Event.time == time)
            all_delivered = True
            for attendance_id in attendance_ids:
                claim = pending.where(*same_start, EventAttendance.id == attendance_id).with_for_update(
                    of=EventAttendance, skip_locked=True,
                )
                row = (await session.execute(claim)).one_or_none()
                if row is None:
                    all_delivered = False
                    continue
                attendance, telegram_id, full_name, title = row
                receipt = await notify_telegram(
                    telegram_id,
                    f"📅 <b>Напоминание</b>\n\n{escape_telegram_html(first_and_patronymic(full_name))}, "
                    f"мероприятие «{escape_telegram_html(title)}» состоится "
                    f"{escape_telegram_html(when)}. Вы отметились как «иду».",
                    bot=bot, reply_markup=entry_keyboard("Открыть событие", event=event_id),
                )
                if receipt:
                    attendance.reminder_sent_on = today
                    sent += 1
                else:
                    all_delivered = False
                await session.commit()
            if all_delivered:
                # Compatibility marker for older readers. New deliveries never
                # depend on it because someone can join later the same day.
                await session.execute(update(Event).where(*same_start).values(reminder_sent_on=today))
                await session.commit()
    return sent


async def run_checks(bot: Bot) -> None:
    await check_birthdays(bot)
    await check_deadlines(bot)
    await check_overdue(bot)
    await check_event_reminders(bot)
    async with async_session() as session:
        await materialize_all(session)
        await bump_courses(session)


async def notifier_loop(bot: Bot) -> None:
    while True:
        try:
            await run_checks(bot)
        except Exception:  # noqa: BLE001 — цикл не должен умирать от единичной ошибки
            logger.exception("Ошибка в цикле уведомлений")
        await asyncio.sleep(CHECK_INTERVAL_SECONDS)

"""Повторяющиеся мероприятия (ТЗ §8): система сама создаёт записи по расписанию.

Запись, у которой стоит is_recurring, играет роль шаблона: она же — первое
проведение. Порождённые ею записи обычные (is_recurring=False) и ссылаются
на шаблон через recurrence_parent_id — их можно править и отменять поштучно,
не ломая расписание. recurrence_occurrence_key фиксирует исходную дату
проведения, даже если его дата в календаре впоследствии изменится.
"""

import calendar
import logging
from datetime import date, timedelta
from itertools import batched

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import EVENT_STATUS_PLANNED, Event, Region
from utils.tz import today as tz_today

logger = logging.getLogger(__name__)

# На сколько вперёд материализуем повторы. Больше — незачем: список мероприятий
# засорится записями на год вперёд, меньше — руководитель не увидит ближайшие.
HORIZON_DAYS = 90
# Keep a single statement below both databases’ parameter limits.
INSERT_BATCH_SIZE = 50

RECURRENCE_RULES = ("weekly", "biweekly", "monthly")
RECURRENCE_LABELS = {"weekly": "Еженедельно", "biweekly": "Раз в две недели", "monthly": "Ежемесячно"}


def next_occurrence(current: date, rule: str) -> date:
    if rule == "weekly":
        return current + timedelta(days=7)
    if rule == "biweekly":
        return current + timedelta(days=14)
    if rule == "monthly":
        # Номер следующего месяца сквозной нумерацией: year*12 + (month-1) + 1.
        year, month_index = divmod(current.year * 12 + current.month, 12)
        month = month_index + 1
        # 31 января + месяц = 28/29 февраля: день подрезается по длине месяца.
        last_day = calendar.monthrange(year, month)[1]
        return date(year, month, min(current.day, last_day))
    raise ValueError(f"Неизвестное правило повтора: {rule}")


async def materialize_event(session: AsyncSession, template: Event, today: date | None = None) -> list[Event]:
    """Фоновый запуск фиксирует повторы каждого шаблона отдельно."""
    created = await stage_occurrences(session, template, today)
    if created:
        await session.commit()
        logger.info("Повторяющееся мероприятие #%s: создано записей — %s", template.id, len(created))
    return created


async def stage_occurrences(session: AsyncSession, template: Event, today: date | None = None) -> list[Event]:
    """Добавляет даты в транзакцию вызывающего кода без промежуточного коммита."""
    if not template.is_recurring or template.recurrence_rule not in RECURRENCE_RULES:
        return []

    today = today or tz_today()
    horizon = today + timedelta(days=HORIZON_DAYS)
    if template.recurrence_until and template.recurrence_until < horizon:
        horizon = template.recurrence_until

    last_key = await session.scalar(
        select(func.max(Event.recurrence_occurrence_key)).where(
            Event.recurrence_parent_id == template.id,
            Event.recurrence_occurrence_key.not_like("legacy:%"),
        )
    )
    last_date = date.fromisoformat(last_key) if last_key else template.date

    dates: list[date] = []
    cursor = next_occurrence(last_date, template.recurrence_rule)
    while cursor <= horizon:
        dates.append(cursor)
        cursor = next_occurrence(cursor, template.recurrence_rule)

    if not dates:
        return []

    fields = {
        "region_id": template.region_id,
        "cell_id": template.cell_id,
        "title": template.title,
        "time": template.time,
        "location": template.location,
        "description": template.description,
        "responsible_member_id": template.responsible_member_id,
        "status": EVENT_STATUS_PLANNED,
        "planned_budget": template.planned_budget,
        "is_recurring": False,
        "recurrence_parent_id": template.id,
    }
    insert = sqlite_insert if session.get_bind().dialect.name == "sqlite" else pg_insert
    created: list[Event] = []
    for batch in batched(dates, INSERT_BATCH_SIZE):
        statement = (
            insert(Event)
            .values([dict(fields, date=day, recurrence_occurrence_key=day.isoformat()) for day in batch])
            .on_conflict_do_nothing(index_elements=[Event.recurrence_parent_id, Event.recurrence_occurrence_key])
            .returning(Event)
        )
        # The bot and the API can read the same last key. The unique index
        # lets only one of their writers claim each next occurrence.
        created.extend((await session.scalars(statement)).all())

    return created


async def materialize_all(session: AsyncSession, today: date | None = None) -> int:
    result = await session.execute(
        select(Event).join(Region, Region.id == Event.region_id)
        .where(Event.is_recurring.is_(True), Region.is_active.is_(True))
    )
    total = 0
    for template in result.scalars().all():
        total += len(await materialize_event(session, template, today=today))
    return total

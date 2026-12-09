"""Shared controls for event writes and personal assignments."""

from fastapi import HTTPException
from sqlalchemy import select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import Event, EventTask, EventTaskAssignee, Region


async def reserve_event_write(session: AsyncSession) -> None:
    if session.get_bind().dialect.name == "sqlite":
        try:
            await session.execute(text("BEGIN IMMEDIATE"))
        except OperationalError:
            await session.rollback()
            raise HTTPException(409, "Мероприятие изменяется. Повторите запрос.") from None


def active_event_assignment_scope():
    return (
        select(1)
        .select_from(EventTask)
        .join(Event, Event.id == EventTask.event_id)
        .join(Region, Region.id == Event.region_id)
        .where(EventTask.id == EventTaskAssignee.task_id, Region.is_active.is_(True))
        .correlate(EventTaskAssignee)
        .exists()
    )

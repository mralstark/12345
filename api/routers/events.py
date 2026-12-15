"""Модуль «Мероприятия» (ТЗ §8): CRUD, повторы, план/факт бюджета, участники."""

from datetime import date as date_
from datetime import time as time_

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator
from sqlalchemy import and_, case, func, select, tuple_, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from api.auth import get_current_user, get_db
from api.calendar_window import calendar_window
from api.routers.cells import validate_region_cell
from api.serializers import event_dict, event_public_dict, event_task_dict, member_dict
from config import APP_TIMEZONE
from database.models import (
    EVENT_STATUS_LABELS,
    EVENT_STATUS_PLANNED,
    Event,
    EventAttendance,
    EventTask,
    EventTaskAssignee,
    Member,
    Region,
    Transaction,
    UniversityCell,
    User,
)
from services.event_mutations import claim_event_creation, reserve_event_write
from services.recurring_events import RECURRENCE_RULES, stage_occurrences as materialize_event
from utils.access import actor_cell, require_edit, require_same_cell, require_view
from utils.balance_calc import get_event_fact, get_event_facts, get_event_income
from utils.notify import escape_telegram_html, notify_telegram
from utils.parser import format_date_ru
from utils.tz import today as tz_today
from utils.webapp_entry import entry_keyboard

router = APIRouter(prefix="/events", tags=["events"])


class EventIn(BaseModel):
    total_attendees: int | None = Field(default=None, ge=0, le=1_000_000, strict=True)
    region_id: int
    cell_id: int | None = None
    title: str = Field(min_length=2, max_length=128)
    date: date_
    time: time_ | None = None
    description: str = Field(min_length=1, max_length=4000)
    location: str | None = Field(default=None, max_length=256)
    responsible_member_id: int | None = None
    status: str = Field(default="planned", max_length=16)
    planned_budget: int | None = Field(default=None, ge=0, le=2_147_483_647, description="Копейки")
    is_recurring: bool = False
    recurrence_rule: str | None = Field(default=None, max_length=16)
    recurrence_until: date_ | None = None


class EventPatch(BaseModel):
    total_attendees: int | None = Field(default=None, ge=0, le=1_000_000, strict=True)
    cell_id: int | None = None
    title: str | None = Field(default=None, min_length=2, max_length=128)
    date: date_ | None = None
    time: time_ | None = None
    description: str | None = Field(default=None, max_length=4000)
    location: str | None = Field(default=None, max_length=256)
    responsible_member_id: int | None = None
    status: str | None = Field(default=None, max_length=16)
    planned_budget: int | None = Field(default=None, ge=0, le=2_147_483_647)
    is_recurring: bool | None = None
    recurrence_rule: str | None = Field(default=None, max_length=16)
    recurrence_until: date_ | None = None


class AttendanceChange(BaseModel):
    model_config = ConfigDict(extra="forbid")

    member_id: int = Field(strict=True, gt=0, le=2**63 - 1)
    previous: StrictBool | None
    attended: StrictBool


class AttendanceIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Older clients submit a complete list without its original values.
    member_ids: list[int] | None = Field(default=None, max_length=500)
    changes: list[AttendanceChange] = Field(default_factory=list, max_length=500)
    total_attendees: int | None = Field(default=None, ge=0, le=1_000_000, strict=True)
    previous_total_attendees: int | None = Field(default=None, ge=0, le=1_000_000, strict=True)

    @model_validator(mode="after")
    def check_form(self) -> "AttendanceIn":
        fields = self.model_fields_set
        if "member_ids" in fields:
            if self.member_ids is None or {"changes", "previous_total_attendees"} & fields:
                raise ValueError("Обновите список участников")
            return self
        if ("total_attendees" in fields) != ("previous_total_attendees" in fields):
            raise ValueError("Укажите прежнее и новое число посетителей")
        if not self.changes and "total_attendees" not in fields:
            raise ValueError("Нет изменений")
        if len({item.member_id for item in self.changes}) != len(self.changes):
            raise ValueError("Участник указан несколько раз")
        return self


class RsvpIn(BaseModel):
    going: bool | None


def _validate_recurrence(is_recurring: bool, rule: str | None) -> None:
    if is_recurring and rule not in RECURRENCE_RULES:
        raise HTTPException(400, f"Правило повтора — одно из: {', '.join(RECURRENCE_RULES)}")


async def _validate_responsible(
    session: AsyncSession,
    member_id: int | None,
    region_id: int,
    cell_id: int | None = None,
) -> None:
    if member_id is None:
        return
    member = await session.get(Member, member_id)
    if member is None or member.region_id != region_id:
        raise HTTPException(400, "Ответственный должен быть из состава этого региона")
    if cell_id is not None and member.cell_id != cell_id:
        raise HTTPException(400, "Ответственный должен быть из состава этой вузовской ячейки")


async def _own_member(user: User, session: AsyncSession) -> Member:
    if user.member_id is None:
        raise HTTPException(404, "У этого аккаунта нет личного кабинета — он не привязан к «Составу»")
    member = await session.get(Member, user.member_id)
    if member is None or not member.is_active:
        raise HTTPException(404, "Календарь недоступен")
    region = await session.get(Region, member.region_id)
    if region is None or not region.is_active:
        raise HTTPException(404, "Календарь недоступен")
    return member


def _scope_filter(stmt, scope: str, today: date_):
    """scope: upcoming — от сегодня вперёд, past — прошедшие, all — все."""
    if scope == "upcoming":
        return stmt.where(Event.date >= today).order_by(Event.date, Event.time.asc().nulls_last(), Event.id)
    if scope == "past":
        stmt = stmt.where(Event.date < today)
    return stmt.order_by(Event.date.desc(), Event.time.desc().nulls_first(), Event.id.desc())


def _event_cursor(after_date: date_ | None = None, after_time: time_ | None = None,
                  after_id: int | None = Query(None, ge=1, le=2**63 - 1),
                  through_id: int | None = Query(None, ge=1, le=2**63 - 1)):
    if all(value is None for value in (after_date, after_time, after_id, through_id)):
        return None
    if not after_date or not after_id or not through_id or after_id > through_id or (after_time and after_time.tzinfo):
        raise HTTPException(422, "Проверьте позицию в списке мероприятий")
    return after_date, after_time, after_id, through_id


async def _event_page(session, stmt, scope, cursor, *, acknowledge, offset):
    # Page by the same chronological keys as _scope_filter. Exclude new arrivals
    # from subsequent pages and acknowledge only a complete, unfiltered list.
    if cursor and offset:
        raise HTTPException(422, "Укажите только одну позицию списка")
    if cursor:
        stmt = stmt.where(Event.id <= cursor[3])
    planned = and_(Event.status == EVENT_STATUS_PLANNED, Event.date >= tz_today())
    ceiling, seen = (await session.execute(stmt.order_by(None).with_only_columns(
        func.max(Event.id), func.max(case((planned, Event.id))),
    ))).one()
    if not ceiling:
        return [], None, 0
    stmt = stmt.where(Event.id <= ceiling)
    if cursor:
        day, clock, event_id, _ = cursor
        key = tuple_(Event.date, Event.time.is_(None), func.coalesce(Event.time, time_()), Event.id)
        edge = tuple_(day, clock is None, clock or time_(), event_id)
        stmt = stmt.where(key > edge if scope == "upcoming" else key < edge)
    # Older clients may resume a numeric offset. Such a page cannot certify
    # that the previous range was complete after edits or removals.
    page = (await session.execute(stmt.offset(offset).limit(201))).all()
    if len(page) <= 200:
        return page, None, (seen or 0) if acknowledge and not offset else 0
    if offset:
        return page[:200], {"offset": offset + 200}, 0
    last = page[199][0]
    next_page = {"after_date": last.date.isoformat(), "after_id": last.id, "through_id": ceiling}
    if last.time is not None:
        next_page["after_time"] = last.time.isoformat()
    return page[:200], next_page, 0


@router.get("")
async def list_events(
    region_id: int,
    scope: str = Query(default="upcoming", max_length=16),
    status: str | None = Query(default=None, max_length=16),
    start_date: date_ | None = None,
    end_date: date_ | None = None,
    cursor: tuple | None = Depends(_event_cursor),
    offset: int = Query(0, ge=0, le=2**31 - 1),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    await require_view(session, user, region_id)

    stmt = select(Event, Member.full_name).join(
        Member, (Member.id == Event.responsible_member_id) & (Member.region_id == Event.region_id), isouter=True
    ).where(Event.region_id == region_id)
    cell = await actor_cell(session, user)
    if cell is not None:
        stmt = stmt.where(Event.cell_id == cell.id)

    stmt = _scope_filter(stmt, scope, tz_today())
    if status:
        stmt = stmt.where(Event.status == status)

    if calendar_window(start_date, end_date):
        stmt = stmt.where(Event.date.between(start_date, end_date))
    rows, continuation, seen = await _event_page(
        session, stmt, scope, cursor, acknowledge=start_date is None and not status, offset=offset,
    )
    budgeted_ids = [event.id for event, _ in rows if event.planned_budget is not None]
    facts = await get_event_facts(session, budgeted_ids, cell.id if cell else None)
    items = [
        event_dict(
            event, responsible_name=responsible,
            fact=facts.get(event.id, 0) if event.planned_budget is not None else None,
        )
        for event, responsible in rows
    ]

    return {"items": items, "time_zone": APP_TIMEZONE,
            "next_page": continuation,
            "seen_cursor": seen,
            "statuses": [{"value": k, "label": v} for k, v in EVENT_STATUS_LABELS.items()]}


@router.get("/mine")
async def list_my_events(
    scope: str = Query(default="upcoming", max_length=16),
    event_id: int | None = Query(default=None, ge=1),
    start_date: date_ | None = None,
    end_date: date_ | None = None,
    cursor: tuple | None = Depends(_event_cursor),
    offset: int = Query(0, ge=0, le=2**31 - 1),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Календарь мероприятий своего региона глазами обычного участника —
    без бюджета, только для просмотра + своя отметка «иду». Регистрируется
    выше GET /{event_id}, иначе Starlette попробует привести "mine" к int."""
    member = await _own_member(user, session)

    stmt = select(Event).where(Event.region_id == member.region_id)
    if event_id is not None:
        stmt = stmt.where(Event.id == event_id)
    stmt = _scope_filter(stmt, scope, tz_today())
    if calendar_window(start_date, end_date):
        stmt = stmt.where(Event.date.between(start_date, end_date))
    rows, continuation, seen = await _event_page(
        session, stmt, scope, cursor, acknowledge=start_date is None and event_id is None, offset=offset,
    )
    events = [row[0] for row in rows]

    going_result = await session.execute(
        select(EventAttendance.event_id, EventAttendance.attended).where(
            EventAttendance.member_id == member.id,
            EventAttendance.event_id.in_([e.id for e in events]),
        )
    )
    going_by_event = dict(going_result.all())

    # Кто проводит и с кем связаться (план: показывать это и участнику, не
    # только руководителю) — тот же набор данных, что и в event_dict/get_event.
    region = await session.get(Region, member.region_id)
    cell_ids = {e.cell_id for e in events if e.cell_id is not None}
    cells_by_id = {}
    if cell_ids:
        cells_by_id = {
            c.id: c.name
            for c in (await session.execute(select(UniversityCell).where(
                UniversityCell.region_id == member.region_id, UniversityCell.id.in_(cell_ids)
            ))).scalars()
        }
    responsible_ids = {e.responsible_member_id for e in events if e.responsible_member_id is not None}
    responsible_by_id: dict[int, Member] = {}
    if responsible_ids:
        responsible_by_id = {
            m.id: m
            for m in (await session.execute(select(Member).where(
                Member.region_id == member.region_id, Member.id.in_(responsible_ids)
            ))).scalars()
        }

    items = []
    for e in events:
        responsible = responsible_by_id.get(e.responsible_member_id) if e.responsible_member_id else None
        items.append(
            event_public_dict(
                e,
                going_by_event.get(e.id),
                region_name=region.name if region else None,
                cell_name=cells_by_id.get(e.cell_id),
                responsible_name=responsible.full_name if responsible else None,
                responsible_phone=responsible.phone if responsible else None,
                responsible_telegram=responsible.telegram_username if responsible else None,
            )
        )
    return {"items": items, "time_zone": APP_TIMEZONE,
            "next_page": continuation, "seen_cursor": seen}


@router.get("/{event_id}")
async def get_event(
    event_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    event = await session.get(Event, event_id)
    if event is None:
        raise HTTPException(404, "Мероприятие не найдено")
    await require_view(session, user, event.region_id)
    cell = await actor_cell(session, user)
    require_same_cell(cell, event.cell_id)

    responsible = await session.scalar(select(Member).where(
        Member.id == event.responsible_member_id, Member.region_id == event.region_id
    )) if event.responsible_member_id else None
    region = await session.get(Region, event.region_id)
    org_cell = await session.scalar(select(UniversityCell).where(
        UniversityCell.id == event.cell_id, UniversityCell.region_id == event.region_id
    )) if event.cell_id else None
    scope_cell_id = cell.id if cell else None
    fact = await get_event_fact(session, event.id, scope_cell_id)
    income = await get_event_income(session, event.id, scope_cell_id)

    members_stmt = select(Member).where(Member.region_id == event.region_id, Member.is_active.is_(True))
    if cell is not None:
        members_stmt = members_stmt.where(Member.cell_id == cell.id)
    members_result = await session.execute(members_stmt.order_by(Member.id))
    members = sorted(members_result.scalars().all(), key=lambda m: (m.full_name.casefold(), m.id))
    attendance_result = await session.execute(
        select(EventAttendance.member_id, EventAttendance.attended).where(
            EventAttendance.event_id == event.id,
            EventAttendance.member_id.in_(members_stmt.with_only_columns(Member.id)),
        )
    )
    answers = dict(attendance_result.all())

    transactions = select(Transaction).where(Transaction.event_id == event.id, Transaction.region_id == event.region_id)
    if cell is not None:
        transactions = transactions.where(Transaction.cell_id == cell.id)
    tx_result = await session.execute(transactions.order_by(Transaction.date.desc(), Transaction.id.desc()))

    tasks_result = await session.execute(
        select(EventTask).where(EventTask.event_id == event.id).order_by(EventTask.position)
    )
    tasks = tasks_result.scalars().all()
    # Исполнитель у задачи один, он же ответственный: берём его вместе с именем,
    # чтобы карточка мероприятия не ходила за ним отдельно на каждой строке.
    assignees_result = await session.execute(
        select(EventTaskAssignee.task_id, EventTaskAssignee.member_id, Member.full_name)
        .join(Member, Member.id == EventTaskAssignee.member_id)
        .where(EventTaskAssignee.task_id.in_([t.id for t in tasks]), Member.region_id == event.region_id)
    )
    assignee_by_task: dict[int, tuple[int, str]] = {
        task_id: (member_id, name) for task_id, member_id, name in assignees_result.all()
    }

    data = event_dict(
        event,
        responsible_name=responsible.full_name if responsible else None,
        fact=fact,
        region_name=region.name if region else None,
        cell_name=org_cell.name if org_cell else None,
        responsible_phone=responsible.phone if responsible else None,
        responsible_telegram=responsible.telegram_username if responsible else None,
    )
    data.update(
        {
            "fact_income": income,
            "budget_diff": (event.planned_budget - fact) if event.planned_budget is not None else None,
            "attended_member_ids": [mid for mid, answer in answers.items() if answer],
            "declined_member_ids": [mid for mid, answer in answers.items() if not answer],
            "members": [member_dict(m) for m in members],
            "tasks": [event_task_dict(t, *assignee_by_task.get(t.id, (None, None))) for t in tasks],
            "transactions": [
                {
                    "id": tx.id,
                    "amount": tx.amount,
                    "type": tx.type,
                    "date": tx.date.isoformat(),
                    "comment": tx.comment,
                }
                for tx in tx_result.scalars().all()
            ],
        }
    )
    return data


@router.post("")
async def create_event(
    payload: EventIn,
    request: Request,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
    request_key: str | None = Header(default=None, alias="Idempotency-Key"),
) -> dict:
    await reserve_event_write(session)
    request_ref = None
    if request_key:
        request_ref, existing = await claim_event_creation(
            session, user.id, request_key, payload.model_dump(mode="json"),
        )
        if existing is not None:
            request.state.idempotency_replay = True
            return event_dict(existing)
    await require_edit(session, user, payload.region_id)
    if not payload.description.strip():
        raise HTTPException(400, "Укажите описание")
    _validate_recurrence(payload.is_recurring, payload.recurrence_rule)
    cell = await actor_cell(session, user)
    await _validate_responsible(
        session,
        payload.responsible_member_id,
        payload.region_id,
        cell.id if cell is not None else None,
    )
    if payload.status not in EVENT_STATUS_LABELS:
        raise HTTPException(400, f"Неизвестный статус: {payload.status}")

    payload_data = payload.model_dump()
    if cell is not None:
        # Сервер не доверяет cell_id от клиента, если пишет руководитель ячейки.
        payload_data["cell_id"] = cell.id
    else:
        await validate_region_cell(session, payload.region_id, payload.cell_id)
    event = Event(**payload_data, create_request_ref=request_ref)
    session.add(event)
    await session.flush()
    if event.is_recurring:
        await materialize_event(session, event)
    await session.commit()
    return event_dict(event)


@router.patch("/{event_id}")
async def update_event(
    event_id: int,
    payload: EventPatch,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    await reserve_event_write(session)
    event = await session.get(Event, event_id, with_for_update=True)
    if event is None:
        raise HTTPException(404, "Мероприятие не найдено")
    await require_edit(session, user, event.region_id)
    cell = await actor_cell(session, user)
    require_same_cell(cell, event.cell_id)

    data = payload.model_dump(exclude_unset=True)
    if cell is not None:
        data.pop("cell_id", None)
    elif "cell_id" in data:
        await validate_region_cell(session, event.region_id, data["cell_id"])
    if "description" in data and not (data["description"] or "").strip():
        raise HTTPException(400, "Укажите описание")
    if data.get("status") and data["status"] not in EVENT_STATUS_LABELS:
        raise HTTPException(400, f"Неизвестный статус: {data['status']}")
    if "responsible_member_id" in data:
        await _validate_responsible(
            session,
            data["responsible_member_id"],
            event.region_id,
            cell.id if cell is not None else None,
        )

    if any(field in data and data[field] != getattr(event, field) for field in ("date", "time")):
        # A delivery belongs to one scheduled start, including across midnight.
        event.reminder_sent_on = None
        await session.execute(
            update(EventAttendance).where(EventAttendance.event_id == event.id).values(reminder_sent_on=None)
        )
    for field, value in data.items():
        setattr(event, field, value)
    _validate_recurrence(event.is_recurring, event.recurrence_rule)

    if event.is_recurring:
        await materialize_event(session, event)
    await session.commit()
    return event_dict(event, fact=await get_event_fact(session, event.id, cell.id if cell else None))


@router.delete("/{event_id}")
async def delete_event(
    event_id: int,
    with_series: bool = False,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    await reserve_event_write(session)
    event = await session.get(Event, event_id, with_for_update=True)
    if event is None:
        raise HTTPException(404, "Мероприятие не найдено")
    await require_edit(session, user, event.region_id)
    cell = await actor_cell(session, user)
    require_same_cell(cell, event.cell_id)

    # Lock parents before their dependents: PostgreSQL also locks the referenced
    # row when a new child or financial operation is attached by foreign key.
    children = (await session.scalars(
        select(Event).where(Event.recurrence_parent_id == event.id).order_by(Event.id).with_for_update()
    )).all()
    removed = [event]
    detached = children
    if with_series and event.is_recurring and children:
        removed.extend(children)
        # An occurrence may have become the template of its own series.
        detached = (await session.scalars(
            select(Event).where(Event.recurrence_parent_id.in_([child.id for child in children]))
            .order_by(Event.id).with_for_update()
        )).all()

    removed_ids = [item.id for item in removed]
    try:
        # A ledger edit may already hold its row while changing the event FK.
        # Release our event locks on conflict instead of waiting in the opposite order.
        transactions = (await session.execute(
            select(Transaction.region_id, Transaction.cell_id)
            .where(Transaction.event_id.in_(removed_ids)).order_by(Transaction.id).with_for_update(nowait=True)
        )).all()
    except DBAPIError as exc:
        if getattr(exc.orig, "sqlstate", None) != "55P03":
            raise
        raise HTTPException(409, "Финансовая операция изменяется. Повторите удаление.") from None

    affected_scopes = {(item.region_id, item.cell_id) for item in (*removed, *detached)}
    affected_scopes.update((row.region_id, row.cell_id) for row in transactions)
    for region_id in {region_id for region_id, _ in affected_scopes} - {event.region_id}:
        await require_edit(session, user, region_id)
    for _, cell_id in affected_scopes:
        require_same_cell(cell, cell_id)

    # Linked ledger entries keep their amounts and history.
    await session.execute(update(Transaction).where(Transaction.event_id.in_(removed_ids)).values(event_id=None))
    # Detach internal references before deleting either side of the self-FK.
    for item in (*detached, *removed[1:]):
        item.recurrence_parent_id = None
    await session.flush()
    for item in removed:
        await session.delete(item)
    await session.commit()
    return {"ok": True}


@router.put("/{event_id}/attendance")
async def set_attendance(
    event_id: int,
    payload: AttendanceIn,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Apply only the changes made in this checklist, under the same lock as RSVP."""
    await reserve_event_write(session)
    event = await session.get(Event, event_id, with_for_update=True)
    if event is None:
        raise HTTPException(404, "Мероприятие не найдено")
    await require_edit(session, user, event.region_id)
    cell = await actor_cell(session, user)
    require_same_cell(cell, event.cell_id)

    members_stmt = select(Member.id).where(Member.region_id == event.region_id, Member.is_active.is_(True))
    if cell is not None:
        members_stmt = members_stmt.where(Member.cell_id == cell.id)
    changed_ids = {item.member_id for item in payload.changes}
    if changed_ids:
        allowed = set(await session.scalars(members_stmt.where(Member.id.in_(changed_ids))))
        if allowed != changed_ids:
            raise HTTPException(409, "Состав изменился. Обновите список участников.")

    existing_result = await session.execute(
        select(EventAttendance).where(
            EventAttendance.event_id == event.id, EventAttendance.member_id.in_(members_stmt)
        )
    )
    existing = {row.member_id: row for row in existing_result.scalars().all()}

    answers = {mid: row.attended for mid, row in existing.items()}
    if payload.member_ids is not None:
        # A stale snapshot cannot distinguish a new RSVP from an explicit
        # uncheck, or a cancelled RSVP from a new check. Never guess.
        if set(payload.member_ids) != {mid for mid, answer in answers.items() if answer}:
            raise HTTPException(409, "Обновите кабинет и заново откройте список участников.")

    for item in payload.changes:
        current = answers.get(item.member_id)
        if current == item.attended:
            continue  # Safe to replay after the first response was lost.
        if current != item.previous:
            raise HTTPException(409, "Ответ участника изменился. Проверьте свежие отметки.")

    if "total_attendees" in payload.model_fields_set:
        if payload.member_ids is None and event.total_attendees not in (
            payload.previous_total_attendees, payload.total_attendees
        ):
            raise HTTPException(409, "Число посетителей изменилось. Проверьте новое значение.")
        event.total_attendees = payload.total_attendees

    for item in payload.changes:
        if item.member_id in existing:
            existing[item.member_id].attended = item.attended
        else:
            session.add(EventAttendance(event_id=event.id, member_id=item.member_id, attended=item.attended))
        answers[item.member_id] = item.attended
    total = event.total_attendees
    await session.commit()
    return {
        "ok": True,
        "attended": sorted(mid for mid, answer in answers.items() if answer),
        "declined_member_ids": sorted(mid for mid, answer in answers.items() if not answer),
        "total_attendees": total,
    }


@router.put("/{event_id}/rsvp")
async def set_rsvp(
    event_id: int,
    payload: RsvpIn,
    background_tasks: BackgroundTasks,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Самостоятельная отметка участника «иду/не иду» — пишет в ту же
    EventAttendance, что и чек-лист руководителя (см. set_attendance выше):
    отсутствие строки значит «не отвечал», True/False — «иду»/«не иду». Если
    участник отметился заранее, attendanceModal руководителя уже покажет его
    предзаполненным."""
    await reserve_event_write(session)
    member = await _own_member(user, session)
    event = await session.get(Event, event_id, with_for_update=True)
    if event is None:
        raise HTTPException(404, "Мероприятие не найдено")
    if event.region_id != member.region_id:
        raise HTTPException(403, "Мероприятие другого региона")
    if event.status != EVENT_STATUS_PLANNED:
        raise HTTPException(400, "Отметиться можно только на запланированное мероприятие")

    existing = (
        await session.execute(
            select(EventAttendance).where(
                EventAttendance.event_id == event.id, EventAttendance.member_id == member.id
            )
        )
    ).scalar_one_or_none()

    newly_going = payload.going is True and (existing is None or not existing.attended)
    if payload.going is None:
        if existing is not None:
            await session.delete(existing)
    elif existing is not None:
        existing.attended = payload.going
    else:
        session.add(EventAttendance(event_id=event.id, member_id=member.id, attended=payload.going))

    await session.commit()

    if newly_going:
        background_tasks.add_task(
            notify_telegram,
            user.telegram_id,
            f"✅ Вы записались на «{escape_telegram_html(event.title)}» — {format_date_ru(event.date)}.",
            reply_markup=entry_keyboard("Открыть событие", event=event.id),
        )

    return {"ok": True, "going": payload.going}

"""«Задачи» в Mini App (ТЗ §10.2): вкладки входящих и исходящих, смена статуса.

Во входящих лежит вся работа человека — и то, что поручили напрямую, и задачи
мероприятий. Раньше вторые приходили в «Академии», рядом с заданиями про килу и
книги, и две разные вещи мешали друг другу: задание — про то, кем человек
становится, с наградой по общей лесенке; задача — рядовая работа от
руководителя. Стоя рядом, они делали лесенку похожей на договорённость."""

from datetime import date, datetime
import re
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import and_, func, literal, or_, select, tuple_, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from api.auth import get_current_user, get_db
from api.calendar_window import calendar_window
from api.serializers import task_dict, user_brief
from database.models import (
    EVENT_STATUS_CANCELLED,
    EVENT_STATUS_DONE,
    EVENT_STATUS_PLANNED,
    EVENT_TASK_STATUS_LABELS,
    TASK_STATUS_LABELS,
    TASK_STATUSES_OPEN,
    Event,
    EventTask,
    EventTaskAssignee,
    Task,
    Member,
    User,
)
from services.event_mutations import active_event_assignment_scope, reserve_event_write
from services.tasks import change_status, create_task, delete_task, mark_read
from utils.access import AccessDenied, correspondents, require_view

router = APIRouter(prefix="/tasks", tags=["tasks"])


class TaskIn(BaseModel):
    to_user_id: int
    title: str = Field(min_length=2, max_length=255)
    # Карточка целиком должна помещаться в одно сообщение Telegram вместе с
    # заголовком, исполнителем и кнопками.
    text: str | None = Field(default=None, max_length=3000)
    deadline: date | None = None


class StatusIn(BaseModel):
    status: str = Field(max_length=16)
    review_note: str | None = Field(default=None, max_length=1000)


@router.get("/assignees")
async def assignees(
    personal: bool = False,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    if personal:
        return {"items": []}
    return {"items": [{**await user_brief(session, person), "member_id": person.member_id}
                      for person in await correspondents(session, user)]}


async def _event_task_items(session: AsyncSession, member_id: int, before: int | None, task_id: int | None = None,
                            *, arrivals_only=False, ids=None, include_done=False) -> list[dict]:
    """Задачи мероприятий этого человека — в том же ящике, что и обычные.

    Раньше они приходили в «Академии», к заданиям про килу и книги, и мешали
    двум разным вещам ужиться: задание — про то, кем человек становится, и
    награда за него взята из общей лесенки; задача — рядовая работа, которую
    поручил руководитель. Рядом они делали лесенку похожей на договорённость.
    Теперь вся работа лежит в «Задачах», а «Академия» осталась про достижения.
    """
    rows = (
        await session.execute(
            select(EventTask, Event.title, EventTaskAssignee.is_read, EventTaskAssignee.section_seen)
            .join(EventTaskAssignee, EventTaskAssignee.task_id == EventTask.id)
            .join(Event, Event.id == EventTask.event_id)
            .where(
                EventTaskAssignee.member_id == member_id,
                active_event_assignment_scope(),
                EventTask.status != EVENT_STATUS_CANCELLED,
            )
            .where(EventTask.id < before if before is not None else True)
            .where(EventTask.id == task_id if task_id is not None else True)
            .where(EventTask.id.in_(ids) if ids is not None else True)
            .where(EventTask.status != EVENT_STATUS_DONE if ids is not None and not include_done else True)
            .where(and_(EventTaskAssignee.is_read.is_(False), EventTaskAssignee.section_seen.is_(False),
                        EventTask.status != EVENT_STATUS_DONE) if arrivals_only else True)
            .order_by(EventTask.id.desc())
            .limit(201)
        )
    ).all()

    items = []
    for task, event_title, is_read, section_seen in rows:
        done = task.status == EVENT_STATUS_DONE
        items.append({
            "id": "event-" + str(task.id),
            "kind": "event",
            "title": task.title,
            "text": None,
            "deadline": task.due_date.isoformat(),
            "status": task.status,
            "effective_status": task.status if task.status in ("done", "in_progress") else "new",
            "status_label": EVENT_TASK_STATUS_LABELS.get(task.status, task.status),
            "is_read": is_read,
            "is_new_arrival": not done and not is_read and not section_seen,
            # Исполнитель у задачи один, он же ответственный, — статус ставит
            # он сам, отсюда же (api/routers/event_tasks.py::update_event_task).
            "can_report": not done,
            "from_name": event_title,
            "to_name": None,
            "created_at": None,
            "event_id": task.event_id,
        })
    return items


async def _task_people(session: AsyncSession, user: User, tasks) -> dict[int, User]:
    # The current account has already been resolved. A row or detail needs
    # only the other person's display name, never their contact fields.
    people = {user.id: user}
    ids = {person for task in tasks for person in (task.from_user_id, task.to_user_id)}
    ids.discard(user.id)
    if ids:
        stmt = select(User).where(User.id.in_(ids)).options(load_only(User.id, User.full_name))
        people.update((person.id, person) for person in await session.scalars(stmt))
    return people


@router.get("/entry/{reference}")
async def task_entry(
    reference: str,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Resolve a notification using current ownership, including old task pages."""
    if not re.fullmatch(r"(?:event-)?[1-9][0-9]{0,15}", reference):
        raise HTTPException(404, "Задача недоступна")
    if reference.startswith("event-"):
        items = await _event_task_items(session, user.member_id, None, int(reference[6:])) if user.member_id else []
        if not items:
            raise HTTPException(404, "Задача недоступна")
        item = items[0]
        item["is_unread"] = not item["is_read"] and item["status"] != "done"
        return {"item": item, "box": "inbox"}
    task = await session.get(Task, int(reference))
    if task is None or user.id not in (task.from_user_id, task.to_user_id):
        raise HTTPException(404, "Задача недоступна")
    people = await _task_people(session, user, [task])
    item = task_dict(task, people.get(task.from_user_id), people.get(task.to_user_id))
    box = "inbox" if task.to_user_id == user.id else "outbox"
    item.update(kind="task", is_unread=(not task.is_read if box == "inbox" else task.status == "review" and not task.review_is_read))
    return {"item": item, "box": box}


@router.get("")
async def list_tasks(
    box: str = "inbox",
    # Из какого кабинета смотрят. В личном «Задачи» — почтовый ящик: человек
    # там получает работу, а не раздаёт. Раздают из кабинета управления, куда
    # заходят именно за этим.
    personal: bool = False,
    cabinet: str | None = None,
    region_id: int | None = None,
    before_task: int | None = Query(default=None, ge=0),
    before_event: int | None = Query(default=None, ge=0),
    arrivals_only: bool = False,
    order: Literal["recent", "deadline"] = "recent",
    start_date: date | None = None,
    end_date: date | None = None,
    after_id: int | None = Query(default=None, ge=1, le=2**63 - 1),
    after_due: date | None = None,
    after_event: bool = False,
    after_closed: bool = False,
    offset: int = Query(default=0, ge=0, le=2**31 - 1),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    return await _task_page(session, user, box, personal, cabinet, region_id,
                            before_task, before_event, arrivals_only,
                            order=order, start_date=start_date, end_date=end_date, offset=offset,
                            cursor=(after_closed, after_due, after_event, after_id) if after_id else None)


@router.get("/queue-page")
async def refresh_queue_page(
    ids: Annotated[
        list[Annotated[str, Field(pattern=r"^(event-)?[1-9][0-9]{0,17}$")]],
        Query(min_length=1, max_length=100),
    ],
    box: str = "inbox", personal: bool = False,
    cabinet: str | None = None, region_id: int | None = None,
    user: User = Depends(get_current_user), session: AsyncSession = Depends(get_db),
) -> dict:
    """Re-read visible rows by ID after a section visit, with current mailbox authorization."""
    return await _task_page(session, user, box, personal, cabinet, region_id, ids=ids)


async def _deadline_page(session, stmt, member_id, start_date, end_date, cursor, offset):
    """Pick a single ordered page before loading the bodies of either kind of task."""
    calendar = start_date is not None
    if calendar:
        stmt = stmt.where(Task.deadline.between(start_date, end_date), Task.status.in_(TASK_STATUSES_OPEN))
    combined = stmt.with_only_columns(
        Task.id.label("id"), Task.deadline.label("due"), literal(False).label("event"),
        Task.status.not_in(TASK_STATUSES_OPEN).label("closed"),
    )
    if member_id is not None:
        events = select(EventTask.id, EventTask.due_date, literal(True), EventTask.status == EVENT_STATUS_DONE).join(
            EventTaskAssignee, EventTaskAssignee.task_id == EventTask.id
        ).where(EventTaskAssignee.member_id == member_id, active_event_assignment_scope(),
                EventTask.status != EVENT_STATUS_CANCELLED)
        if calendar:
            events = events.where(EventTask.due_date.between(start_date, end_date), EventTask.status != EVENT_STATUS_DONE)
        combined = combined.union_all(events)
    rows = combined.subquery()
    ranked = select(rows).order_by(rows.c.closed, rows.c.due.asc().nulls_last(), rows.c.event, rows.c.id.desc())
    if cursor:
        closed, due, event, task_id = cursor
        key = tuple_(rows.c.closed, rows.c.due.is_(None), func.coalesce(rows.c.due, date.min), rows.c.event, -rows.c.id)
        ranked = ranked.where(key > tuple_(closed, due is None, due or date.min, event, -task_id))
    page = (await session.execute(ranked.offset(offset).limit(201))).all()
    if len(page) <= 200:
        return page, None
    if offset:
        return page[:200], {"offset": offset + 200}
    last = page[199]
    continuation = {"after_closed": last.closed, "after_event": last.event, "after_id": last.id}
    if last.due is not None:
        continuation["after_due"] = last.due.isoformat()
    return page[:200], continuation


async def _task_page(session, user, box, personal, cabinet, region_id, before_task=None,
                     before_event=None, arrivals_only=False, ids=None, *,
                     order="recent", start_date=None, end_date=None, cursor=None, offset=0):
    if box not in ("inbox", "outbox") or cabinet not in (None, "management"):
        raise HTTPException(400, "Неизвестный ящик задач")
    if personal and box != "inbox":
        raise HTTPException(400, "Личные задачи находятся во входящих")
    column = Task.to_user_id if box == "inbox" else Task.from_user_id
    stmt = select(Task).where(column == user.id)
    if ids is not None:
        stmt = stmt.where(Task.id.in_([int(reference) for reference in ids if reference.isdigit()]))
        stmt = stmt.where(Task.status.in_(TASK_STATUSES_OPEN) if box == "inbox" else Task.status == "review")
    if cabinet == "management" and box == "inbox" and user.member_id is not None:
        stmt = stmt.where(Task.id < 0)  # Входящие доступны один раз, в личном кабинете.
    if region_id is not None:
        await require_view(session, user, region_id)
        stmt = stmt.join(User, User.id == Task.to_user_id).join(Member, Member.id == User.member_id).where(Member.region_id == region_id)
    unread = (and_(Task.is_read.is_(False), Task.section_seen.is_(False), Task.status.in_(TASK_STATUSES_OPEN))
              if box == "inbox" else
              and_(Task.review_is_read.is_(False), Task.review_section_seen.is_(False), Task.status == "review"))
    if arrivals_only:
        stmt = stmt.where(unread)
    calendar = calendar_window(start_date, end_date)
    by_deadline = calendar or order == "deadline"
    include_events = box == "inbox" and user.member_id is not None and cabinet != "management" and region_id is None
    if by_deadline:
        if arrivals_only or before_task is not None or before_event is not None or ids is not None or (cursor and offset):
            raise HTTPException(422, "Выберите один порядок задач")
        page, continuation = await _deadline_page(
            session, stmt, user.member_id if include_events else None, start_date, end_date, cursor, offset,
        )
        stmt = stmt.where(Task.id.in_([item.id for item in page if not item.event]))
    page_stmt = stmt.where(Task.id < before_task) if before_task is not None else stmt
    rows = (await session.scalars(page_stmt.order_by(Task.id.desc()).limit(201))).all()
    tasks = rows[:200]
    next_task = tasks[-1].id if len(rows) > 200 else 0
    next_event = 0
    older_arrivals = []
    if next_task and before_task is None and not arrivals_only:
        # Only identifiers of older arrivals travel with the first page, never extra decrypted task bodies.
        older = await session.execute(stmt.with_only_columns(Task.id, Task.submitted_at).where(Task.id < next_task, unread))
        older_arrivals = [{"id": str(task_id), "submitted_at": stamp} for task_id, stamp in older]

    people = await _task_people(session, user, tasks)
    items = [task_dict(t, people.get(t.from_user_id), people.get(t.to_user_id)) for t in tasks]
    for item in items:
        item["kind"] = "task"
    for item, task in zip(items, tasks):
        item["is_unread"] = (box == "inbox" and not task.is_read and task.status in TASK_STATUSES_OPEN
                             or box == "outbox" and task.status == "review" and not task.review_is_read)
        item["is_new_arrival"] = item["is_unread"] and not (
            task.section_seen if box == "inbox" else task.review_section_seen
        )
    # Поставленные мной — только обычные: задачи мероприятия живут на своём
    # мероприятии, и оттуда ими и управляют.
    if include_events:
        event_ids = [int(i[6:]) for i in ids if i.startswith("event-")] if ids is not None else None
        if by_deadline:
            event_ids = [item.id for item in page if item.event]
        event_rows = await _event_task_items(session, user.member_id, before_event,
                                            arrivals_only=arrivals_only, ids=event_ids, include_done=by_deadline and not calendar)
        items += event_rows[:200]
        if len(event_rows) > 200:
            next_event = int(event_rows[199]["id"][6:])
            if before_event is None and not arrivals_only:
                older_events = await session.scalars(select(EventTask.id).join(EventTaskAssignee).where(
                    EventTaskAssignee.member_id == user.member_id, EventTaskAssignee.is_read.is_(False),
                    active_event_assignment_scope(),
                    EventTaskAssignee.section_seen.is_(False), EventTask.id < next_event,
                    EventTask.status.not_in((EVENT_STATUS_CANCELLED, EVENT_STATUS_DONE))))
                older_arrivals.extend({"id": f"event-{i}"} for i in older_events)
    for item in items:
        if item["kind"] == "event":
            item["is_unread"] = not item["is_read"] and item["status"] != "done"

    if ids is not None:
        return {"items": items}
    if by_deadline:
        indexed = {item["id"]: item for item in items}
        keys = [f"event-{row.id}" if row.event else row.id for row in page]
        items = [indexed[key] for key in keys if key in indexed]
    else:
        continuation = {"before_task": next_task, "before_event": next_event} if next_task or next_event else None
    if calendar:
        return {"items": items, "next_page": continuation}
    return {
        "items": items,
        "next_page": continuation,
        "older_arrivals": older_arrivals,
        "has_inbox": cabinet != "management" or user.member_id is None,
        "statuses": [{"value": k, "label": v} for k, v in TASK_STATUS_LABELS.items()],
        # Кнопку «Поставить задачу» показываем только тому, кому есть кому её
        # поставить, и только в кабинете управления.
        "can_assign": not personal and bool(await correspondents(session, user)),
    }


class SeenTaskIn(BaseModel):
    id: str = Field(pattern=r"^(event-)?[0-9]{1,18}$")
    submitted_at: datetime | None = None


class SeenTasksIn(BaseModel):
    items: list[SeenTaskIn] = Field(max_length=400)
    box: Literal["inbox", "outbox"] | None = None


@router.post("/visit")
async def visit_tasks(payload: SeenTasksIn, user: User = Depends(get_current_user),
                      session: AsyncSession = Depends(get_db)) -> dict:
    """Acknowledge only arrivals in this list snapshot. Task cards keep their dots."""
    if payload.box is None:
        raise HTTPException(400, "Выберите ящик задач")
    task_ids = {int(item.id) for item in payload.items if item.id.isdigit()}
    event_ids = {int(item.id[6:]) for item in payload.items if item.id.startswith("event-")}
    if event_ids:
        if payload.box != "inbox" or user.member_id is None:
            raise AccessDenied("Задача не ваша")
        await session.execute(update(EventTaskAssignee).where(
            EventTaskAssignee.member_id == user.member_id, EventTaskAssignee.task_id.in_(event_ids),
            active_event_assignment_scope(),
        ).values(section_seen=True))
    if task_ids and payload.box == "inbox":
        await session.execute(update(Task).where(
            Task.to_user_id == user.id, Task.id.in_(task_ids),
        ).values(section_seen=True))
    elif task_ids:
        # A resubmission after GET is a new arrival, even for the same task.
        revisions = [and_(Task.id == int(item.id), Task.submitted_at == (
            item.submitted_at.replace(tzinfo=None) if item.submitted_at else None
        )) for item in payload.items if item.id.isdigit()]
        await session.execute(update(Task).where(
            Task.from_user_id == user.id, Task.status == "review", or_(*revisions),
        ).values(review_section_seen=True))
    await session.commit()
    return {"ok": True}


@router.post("/seen")
async def seen_tasks(payload: SeenTasksIn, user: User = Depends(get_current_user),
                     session: AsyncSession = Depends(get_db)) -> dict:
    # Подтверждаем только показанные записи, не новые задачи, созданные за время загрузки.
    for item in payload.items:
        if item.id.startswith("event-") and item.id[6:].isdigit():
            row = (await session.execute(select(EventTaskAssignee).where(
                EventTaskAssignee.task_id == int(item.id[6:]), EventTaskAssignee.member_id == user.member_id,
                active_event_assignment_scope(),
            ))).scalar_one_or_none() if user.member_id else None
            if row is None:
                raise AccessDenied("Задача не ваша")
            row.is_read = True
        elif item.id.isdigit():
            task = await session.get(Task, int(item.id))
            if task is None or user.id not in (task.to_user_id, task.from_user_id):
                raise AccessDenied("Задача не ваша")
            if task.to_user_id == user.id and payload.box != "outbox":
                task.is_read = True
            if task.from_user_id == user.id and payload.box != "inbox":
                # Повторная сдача после загрузки списка должна остаться непросмотренной.
                await session.execute(update(Task).where(
                    Task.id == task.id, Task.status == "review",
                    Task.submitted_at == (item.submitted_at.replace(tzinfo=None) if item.submitted_at else None),
                ).values(review_is_read=True))
        else:
            raise HTTPException(400, "Некорректный номер задачи")
    await session.commit()
    return {"ok": True}


@router.post("")
async def add_task(
    payload: TaskIn,
    personal: bool = False,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
    request_key: str | None = Header(default=None, alias="Idempotency-Key"),
) -> dict:
    # Отказ приходит и на прямой запрос, не только кнопка спрятана: из личного
    # кабинета задачи не ставят, даже если права на это есть.
    if personal:
        raise AccessDenied("Задачи ставят из кабинета управления")
    task = await create_task(
        session, user, payload.to_user_id, payload.title, payload.text, payload.deadline,
        request_key=request_key or None,
    )
    assignee = await session.get(User, task.to_user_id)
    return task_dict(task, author=user, assignee=assignee)


class EventTaskStatusIn(BaseModel):
    status: str


@router.post("/event/{task_id}/read")
async def mark_event_task_read(
    task_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Задача открыта — кружок гаснет. То же самое, что у обычной задачи
    (services/tasks.py::mark_read), только строка о прочтении лежит рядом с
    назначением, а не в самой задаче: у неё свой исполнитель."""
    if user.member_id is None:
        return {"ok": True}
    row = (
        await session.execute(
            select(EventTaskAssignee).where(
                EventTaskAssignee.task_id == task_id, EventTaskAssignee.member_id == user.member_id,
                active_event_assignment_scope(),
            )
        )
    ).scalar_one_or_none()
    if row is not None and not row.is_read:
        row.is_read = True
        await session.commit()
    return {"ok": True}


@router.post("/event/{task_id}/status")
async def set_event_task_status(
    task_id: int,
    payload: EventTaskStatusIn,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Исполнитель отмечает задачу мероприятия выполненной — и может вернуть
    обратно, если поторопился.

    Раньше это мог только руководитель, на самом мероприятии. Для человека
    задача выходила тупиком: пришла в ящик, а сделать с ней нечего. Отмена
    оставлена намеренно — без неё ошибочное нажатие исправлял бы кто-то
    другой, и человек снова оказывался бы ни при чём.

    Статус у задачи один на всех исполнителей: это одна работа, а не своя у
    каждого, — так же, как когда её закрывает руководитель.
    """
    if payload.status not in (EVENT_STATUS_PLANNED, "in_progress", EVENT_STATUS_DONE):
        raise HTTPException(400, f"Неизвестный статус: {payload.status}")
    if user.member_id is None:
        raise AccessDenied("Задача не ваша")

    await reserve_event_write(session)
    task = await session.get(EventTask, task_id, with_for_update=True)
    if task is None:
        raise HTTPException(404, "Задача не найдена")

    assigned = (
        await session.execute(
            select(EventTaskAssignee).where(
                EventTaskAssignee.task_id == task_id, EventTaskAssignee.member_id == user.member_id,
                active_event_assignment_scope(),
            )
        )
    ).scalar_one_or_none()
    if assigned is None:
        raise AccessDenied("Задача не ваша")
    if task.status == EVENT_STATUS_CANCELLED:
        raise HTTPException(409, "Задача отменена руководителем")

    task.status = payload.status
    # Раз человек её тронул — она точно прочитана. Отметки об этом у задач
    # мероприятий не проставлял никто с тех пор, как они уехали из «Академии»:
    # там её ставил экран категорий, а в «Задачах» ставить было некому. Из-за
    # этого красный кружок горел вечно — даже когда всё уже выполнено.
    assigned.is_read = True
    await session.commit()
    return {"ok": True, "status": task.status, "status_label": EVENT_TASK_STATUS_LABELS[task.status]}


@router.post("/{task_id}/status")
async def set_status(
    task_id: int,
    payload: StatusIn,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    task = await session.get(Task, task_id)
    if task is None:
        raise HTTPException(404, "Задача не найдена")
    task = await change_status(session, task, user, payload.status, review_note=payload.review_note)
    author = await session.get(User, task.from_user_id)
    assignee = await session.get(User, task.to_user_id)
    return task_dict(task, author=author, assignee=assignee)


@router.delete("/{task_id}")
async def remove_task(
    task_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Снять задачу. Отменённых задач у нас нет — снятая исчезает совсем
    (services/tasks.py::delete_task)."""
    task = await session.get(Task, task_id)
    if task is None:
        raise HTTPException(404, "Задача не найдена")
    await delete_task(session, task, user)
    return {"ok": True}


@router.post("/{task_id}/read")
async def read_task(
    task_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    task = await session.get(Task, task_id)
    if task is None:
        raise HTTPException(404, "Задача не найдена")
    await mark_read(session, task, user.id)
    return {"ok": True}

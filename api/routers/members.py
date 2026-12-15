"""Модуль «Состав» (ТЗ §6): список, поиск, фильтр по статусу, CRUD руководителем."""

from datetime import date
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from api.auth import get_current_user, get_db
from api.routers.cells import validate_region_cell
from api.serializers import member_dict
from database.models import (
    EDUCATION_LEVEL_LABELS,
    MEMBER_STATUS_ALUMNI,
    MEMBER_STATUS_LABELS,
    MEMBER_STATUS_MEMBER,
    Member,
    ShopPurchase,
    University,
    User,
)
from services.admin_actions import FundingAuthorConflict, exclude_member
from services.application_validation import normalize_application_name
from services.education import academic_year
from services.member_roster import RosterChanged, member_page
from utils.access import (
    accessible_region_ids,
    actor_cell,
    require_edit,
    require_same_cell,
    require_view,
)
from utils.parser import normalize_phone, normalize_telegram_username, validate_birth_date
from utils.counters import new_purchases_by_region, purchase_notification_scope
from utils.tz import today as tz_today
from utils.university_cells import resolve_member_cell

router = APIRouter(prefix="/members", tags=["members"])


class MemberFields(BaseModel):
    """Same personal data rules for adding a member and changing a single field."""
    phone: str | None = Field(default=None, max_length=32)
    birth_date: date | None = None
    course: int | None = Field(default=None, strict=True, ge=1, le=6)
    education_level: str | None = Field(default=None, max_length=32)

    @field_validator("full_name", check_fields=False)
    @classmethod
    def valid_name(cls, value):
        return normalize_application_name(value)

    @field_validator("phone")
    @classmethod
    def valid_phone(cls, value):
        return normalize_phone(value) if value and value.strip() else None

    @field_validator("birth_date", mode="before")
    @classmethod
    def valid_birth_date(cls, value):
        if value is None:
            return None
        if type(value) is not date:
            if not isinstance(value, str) or len(value) != 10 or value[4] != "-" or value[7] != "-":
                raise ValueError("Укажите дату рождения полностью")
            value = date.fromisoformat(value)
        return validate_birth_date(value, tz_today())

    @field_validator("education_level")
    @classmethod
    def valid_level(cls, value):
        if value is not None and value not in EDUCATION_LEVEL_LABELS:
            raise ValueError("Неизвестный уровень обучения")
        return value


class MemberIn(MemberFields):
    region_id: int
    cell_id: int | None = None
    full_name: str = Field(min_length=2, max_length=128)
    telegram_username: str | None = Field(default=None, max_length=33)
    status: str = "activist"
    activist_joined_at: date | None = None
    member_inducted_at: date | None = None
    alumni_graduated_at: date | None = None
    comment: str | None = Field(default=None, max_length=255)
    university_id: int | None = None
    faculty: str | None = Field(default=None, max_length=255)
    graduated_university: bool = Field(default=False, strict=True)
    # Длительность программы не вводится руками — всегда 4 (see plan §4).
    study_years: int = Field(default=4, ge=1, le=10)
    workplace: str | None = Field(default=None, max_length=255)


class MemberPatch(MemberFields):
    cell_id: int | None = None
    full_name: str | None = Field(default=None, min_length=2, max_length=128)
    telegram_username: str | None = Field(default=None, max_length=33)
    status: str | None = None
    activist_joined_at: date | None = None
    member_inducted_at: date | None = None
    alumni_graduated_at: date | None = None
    comment: str | None = Field(default=None, max_length=255)
    university_id: int | None = None
    faculty: str | None = Field(default=None, max_length=255)
    graduated_university: bool | None = Field(default=None, strict=True)
    study_years: int | None = Field(default=None, ge=1, le=10)
    workplace: str | None = Field(default=None, max_length=255)

    @field_validator("status", "graduated_university", "study_years")
    @classmethod
    def required_if_provided(cls, value):
        if value is None:
            raise ValueError("Обязательное поле не может быть пустым")
        return value


def _validate_status(status: str) -> str:
    if status not in MEMBER_STATUS_LABELS:
        raise HTTPException(400, f"Неизвестный статус: {status}")
    return status


def _normalize_telegram_username(raw: str | None) -> str | None:
    if not raw or not raw.strip():
        return None
    try:
        return normalize_telegram_username(raw)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


def _require_milestone_dates(status: str, member_inducted_at: date | None, alumni_graduated_at: date | None) -> None:
    """Присваивая статус «член Братства»/«выпускник», руководитель обязан
    заполнить соответствующую веху — «Посвящение в Братство» / «Выпуск из
    студенческого Братства» (более ранняя дата активиста не обязательна:
    её можно не знать точно или дозаполнить позже)."""
    if status == MEMBER_STATUS_MEMBER and member_inducted_at is None:
        raise HTTPException(400, "Укажите дату посвящения в Братство")
    if status == MEMBER_STATUS_ALUMNI and alumni_graduated_at is None:
        raise HTTPException(400, "Укажите дату выпуска из студенческого Братства")


def _check_graduation(graduated_university: bool, workplace: str | None, course: int | None) -> None:
    """«Окончил» в выборе курса — не просто пустой курс, а осознанная
    отметка: человек больше не студент. Место работы становится обязательным
    (webapp/app.js повторяет эту же проверку на клиенте)."""
    if graduated_university and not (workplace or "").strip():
        raise HTTPException(400, "Укажите место работы")
    if graduated_university and course is not None:
        raise HTTPException(400, "У окончившего вуз не должно быть текущего курса")


async def _university_name(session: AsyncSession, university_id: int | None) -> str | None:
    if university_id is None:
        return None
    university = await session.get(University, university_id)
    return university.name if university is not None else None


async def _validate_university(
    session: AsyncSession, region_id: int, university_id: int | None
) -> None:
    if university_id is None:
        return
    university = await session.get(University, university_id)
    if university is None or not university.is_active:
        raise HTTPException(400, "Выберите действующий ВУЗ")


@router.get("/search")
async def search_members(
    q: str = Query(min_length=1, max_length=128),
    region_id: int | None = None,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Пикер «выберите человека из состава» для бота (выдача личного кабинета,
    назначение руководителем — services/admin_actions.py) — по ФИО, в
    границах доступных актору регионов. Без region_id ищет по всем сразу
    (нужно федеральному/координатору с несколькими регионами)."""
    region_ids = await accessible_region_ids(session, user)
    if region_id is not None:
        if region_id not in region_ids:
            raise HTTPException(403, "Регион недоступен для этой роли")
        region_ids = [region_id]
    if not region_ids:
        return {"items": []}

    needle = q.strip().casefold().replace("ё", "е")
    if len(needle) < 2:
        return {"items": []}

    stmt = select(Member.id, Member.full_name, Member.region_id).where(
        Member.region_id.in_(region_ids), Member.is_active.is_(True),
    )
    cell = await actor_cell(session, user)
    if cell is not None:
        stmt = stmt.where(Member.cell_id == cell.id)
    matches, _ = await member_page(session, stmt, needle, 15)
    if not matches:
        return {"items": []}

    existing_ids = set(await session.scalars(
        select(User.member_id).where(User.member_id.in_([row.id for row in matches]))
    ))
    return {
        "items": [
            {"id": m.id, "full_name": m.full_name, "region_id": m.region_id, "has_account": m.id in existing_ids}
            for m in matches
        ]
    }


@router.get("")
async def list_members(
    region_id: int,
    q: str | None = Query(default=None, max_length=128),
    status: str | None = Query(default=None, max_length=16),
    new_purchases: bool = False,
    view: Literal["full", "summary", "options"] = "full",
    limit: int = Query(default=1_000, ge=1, le=1_000),
    after: str | None = Query(default=None, max_length=84, pattern=r"^[1-9][0-9]{0,18}\.[a-f0-9]{64}$"),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    await require_view(session, user, region_id)

    stmt = select(Member.id, Member.full_name).where(
        Member.region_id == region_id, Member.is_active.is_(True)
    )
    cell = await actor_cell(session, user)
    if cell is not None:
        # Руководитель ячейки видит только свою ячейку, не весь регион.
        stmt = stmt.where(Member.cell_id == cell.id)
    if status:
        stmt = stmt.where(Member.status == _validate_status(status))
    if new_purchases:
        stmt = stmt.where(purchase_notification_scope(user), Member.id.in_(
            select(ShopPurchase.member_id).where(ShopPurchase.seen_by_leader.is_(False))))

    needle = (q or "").strip().casefold().replace("ё", "е")
    actor = getattr(user, "_impersonated_by", None) or user
    scope = (user.id, actor.id, region_id,
             cell.id if cell is not None else None, status, new_purchases, view, needle)
    try:
        page, next_after = await member_page(
            session, stmt, needle, limit, after=after, scope=scope, by_id=view == "options" and not needle,
        )
    except RosterChanged:
        raise HTTPException(409, "Состав изменился. Обновите список.") from None
    pagination = {"has_more": next_after is not None, "next_after": next_after}
    if view == "options":
        purchases = await new_purchases_by_region(session, user, [region_id]) if new_purchases else {}
        return {
            "items": [{"id": row.id, "full_name": row.full_name} for row in page],
            "new_purchases": purchases.get(region_id, 0),
            **pagination,
        }

    purchase_counts = await new_purchases_by_region(session, user, [region_id])

    counts_stmt = select(Member.status, func.count(Member.id)).where(
        Member.region_id == region_id, Member.is_active.is_(True)
    )
    if cell is not None:
        counts_stmt = counts_stmt.where(Member.cell_id == cell.id)
    counts_result = await session.execute(counts_stmt.group_by(Member.status))
    counts = {key: value for key, value in counts_result.all()}

    # Красный кружок у конкретного человека и его «Покупок» (см.
    # utils/counters.py::new_purchases_count — тот же признак, тут просто
    # разложен по каждому, а не одной суммой на вкладку).
    unseen_ids: set[int] = set()
    ids = [row.id for row in page]
    if purchase_counts and ids:
        unseen_result = await session.execute(
            select(ShopPurchase.member_id)
            .join(Member, Member.id == ShopPurchase.member_id)
            .where(ShopPurchase.member_id.in_(ids), ShopPurchase.seen_by_leader.is_(False),
                   purchase_notification_scope(user))
            .distinct()
        )
        unseen_ids = set(unseen_result.scalars().all())

    by_id = {}
    if ids:
        visible = stmt.where(Member.id.in_(ids)).outerjoin(University, University.id == Member.university_id)
        if view == "summary":
            projected = visible.with_only_columns(
                Member.id, Member.status, Member.phone, Member.birth_date, Member.faculty,
                Member.course, Member.education_level, Member.workplace, University.name.label("university_name"),
            )
            for m in await session.execute(projected):
                by_id[m.id] = {
                    "id": m.id, "status_label": MEMBER_STATUS_LABELS.get(m.status, m.status),
                    "has_unseen_purchases": m.id in unseen_ids, "phone": m.phone,
                    "birth_date": m.birth_date.isoformat() if m.birth_date else None,
                    "university_name": m.university_name, "faculty": m.faculty, "course": m.course,
                    "education_level_label": EDUCATION_LEVEL_LABELS.get(m.education_level),
                    "workplace": m.workplace,
                }
        else:
            for m, u in await session.execute(visible.with_only_columns(Member, University.name)):
                by_id[m.id] = member_dict(m, university_name=u, has_unseen_purchases=m.id in unseen_ids)
        if len(by_id) != len(ids):
            raise HTTPException(409, "Состав изменился. Обновите список.")

    return {
        "items": [by_id[m.id] | {"full_name": m.full_name} for m in page],
        **pagination,
        "new_purchases": purchase_counts.get(region_id, 0),
        "counts": [
            {"status": key, "label": label, "count": counts.get(key, 0)}
            for key, label in MEMBER_STATUS_LABELS.items()
        ],
        "total": sum(counts.values()),
    }


@router.get("/{member_id}")
async def member_card(
    member_id: int,
    region_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    await require_view(session, user, region_id)
    stmt = (
        select(Member, University.name)
        .outerjoin(University, University.id == Member.university_id)
        .where(Member.id == member_id, Member.region_id == region_id, Member.is_active.is_(True))
    )
    cell = await actor_cell(session, user)
    if cell is not None:
        stmt = stmt.where(Member.cell_id == cell.id)
    row = (await session.execute(stmt)).one_or_none()
    if row is None:
        raise HTTPException(404, "Карточка недоступна. Обновите состав.")
    member, university = row
    unseen = await session.scalar(
        select(ShopPurchase.id).join(Member, Member.id == ShopPurchase.member_id)
        .where(ShopPurchase.member_id == member.id, ShopPurchase.seen_by_leader.is_(False),
               purchase_notification_scope(user)).limit(1)
    )
    return member_dict(member, university_name=university, has_unseen_purchases=unseen is not None)


@router.post("")
async def create_member(
    payload: MemberIn,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    await require_edit(session, user, payload.region_id)
    _validate_status(payload.status)
    _require_milestone_dates(payload.status, payload.member_inducted_at, payload.alumni_graduated_at)
    _check_graduation(payload.graduated_university, payload.workplace, payload.course)

    cell = await actor_cell(session, user)
    if cell is not None:
        # Руководитель ячейки: человек всегда в его ячейке и его вузе —
        # сервер не доверяет тому, что прислал клиент (иначе той же формой
        # можно было бы создать человека «в чужой ячейке/вузе»).
        cell_id = cell.id
        university_id = cell.university_id
    else:
        university_id = payload.university_id
        await _validate_university(session, payload.region_id, university_id)
        if "cell_id" in payload.model_fields_set:
            await validate_region_cell(session, payload.region_id, payload.cell_id)
            cell_id = payload.cell_id
        else:
            # Совместимость со старыми клиентами: новый интерфейс всегда
            # присылает cell_id явно, старый по-прежнему получит автопривязку.
            resolved_cell = await resolve_member_cell(session, payload.region_id, university_id)
            cell_id = resolved_cell.id if resolved_cell is not None else None

    member = Member(
        region_id=payload.region_id,
        cell_id=cell_id,
        full_name=payload.full_name.strip(),
        phone=(payload.phone or "").strip() or None,
        telegram_username=_normalize_telegram_username(payload.telegram_username),
        status=payload.status,
        birth_date=payload.birth_date,
        activist_joined_at=payload.activist_joined_at,
        member_inducted_at=payload.member_inducted_at,
        alumni_graduated_at=payload.alumni_graduated_at,
        comment=(payload.comment or "").strip() or None,
        university_id=university_id,
        faculty=(payload.faculty or "").strip() or None,
        course=payload.course,
        graduated_university=payload.graduated_university,
        # Окончил — уровень обучения больше не актуален, даже если пришёл
        # в теле запроса (устаревший клиент и т.п.) — та же логика, что и
        # в api/routers/register.py.
        education_level=None if payload.graduated_university else payload.education_level,
        study_years=payload.study_years,
        workplace=(payload.workplace or "").strip() or None,
        # Иначе ближайший цикл автообновления курса (services/education.py)
        # тут же «повысит» свежедобавленного студента, не дожидаясь 1 сентября.
        course_bumped_year=academic_year(tz_today()) if payload.course is not None else None,
    )
    session.add(member)
    await session.commit()
    await session.refresh(member)
    return member_dict(member, university_name=await _university_name(session, member.university_id))


@router.patch("/{member_id}")
async def update_member(
    member_id: int,
    payload: MemberPatch,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    member = await session.get(Member, member_id)
    if member is None:
        raise HTTPException(404, "Человек не найден")
    await require_edit(session, user, member.region_id)
    cell = await actor_cell(session, user)
    require_same_cell(cell, member.cell_id)

    data = payload.model_dump(exclude_unset=True)
    if cell is not None:
        # Не даём руководителю ячейки перевесить человека на другой вуз —
        # он правит только свою ячейку.
        data.pop("university_id", None)
        data.pop("cell_id", None)
    else:
        if "university_id" in data:
            await _validate_university(session, member.region_id, data["university_id"])
        if "cell_id" in data:
            await validate_region_cell(session, member.region_id, data["cell_id"])
    if "status" in data and data["status"] is not None:
        _validate_status(data["status"])
    if "telegram_username" in data:
        data["telegram_username"] = _normalize_telegram_username(data["telegram_username"])
    final_status = data.get("status", member.status)
    final_member_inducted_at = data.get("member_inducted_at", member.member_inducted_at)
    final_alumni_graduated_at = data.get("alumni_graduated_at", member.alumni_graduated_at)
    _require_milestone_dates(final_status, final_member_inducted_at, final_alumni_graduated_at)
    final_graduated_university = data.get("graduated_university", member.graduated_university)
    final_workplace = data.get("workplace", member.workplace)
    _check_graduation(final_graduated_university, final_workplace, data.get("course", member.course))
    if final_graduated_university:
        data["education_level"] = None
    for field, value in data.items():
        if isinstance(value, str):
            value = value.strip() or None
        setattr(member, field, value)

    if "course" in data and data["course"] is not None:
        # Курс проставлен/исправлен рукой — считаем его актуальным на этот
        # учебный год, иначе ближайший автобамп (или следующее 1 сентября,
        # если сегодня уже после него) снова сдвинет курс.
        member.course_bumped_year = academic_year(tz_today())

    await session.commit()
    await session.refresh(member)
    return member_dict(member, university_name=await _university_name(session, member.university_id))


@router.delete("/{member_id}")
async def delete_member(
    member_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """«Исключить» — полное и необратимое удаление (план §5): один и тот же
    результат для человека без личного кабинета и с ним, не мягкое скрытие."""
    member = await session.get(Member, member_id)
    if member is None:
        raise HTTPException(404, "Человек не найден")
    await require_edit(session, user, member.region_id)
    require_same_cell(await actor_cell(session, user), member.cell_id)

    try:
        await exclude_member(session, member_id)
    except FundingAuthorConflict as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"ok": True}

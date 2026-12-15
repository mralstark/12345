"""Вкладка «Заявки» в Mini App — подтверждение анкет саморегистрации без
захода в чат бота (handlers/apply.py по-прежнему работает, это второй вход
в тот же MembershipApplication, не замена).

Область доступа проверяется при каждом чтении и изменении анкеты.

Правка полей анкеты — те же поля, что и у «Исправить» в боте (handlers/apply.py
::_EDIT_FIELDS): ФИО, телефон, дата рождения, факультет, место работы."""

from datetime import date
import re

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from api.auth import get_current_user, get_db
from api.serializers import application_dict
from database.models import (
    APPLICATION_STATE_PENDING,
    ROLE_LEADER,
    SUPERVISOR_ROLES,
    BureauMember,
    MembershipApplication,
    Region,
    University,
    User,
)
from services.application_edits import apply_application_edit, applications_with_verified_phone
from services.applications import approve_application as svc_approve_application
from services.applications import reject_application as svc_reject_application
from utils.notify import notify_telegram, send_cabinet_welcome
from utils.access import accessible_region_ids
from utils.permissions import has_any_role
from utils.parser import validate_birth_date
from utils.tz import today as tz_today

router = APIRouter(prefix="/applications", tags=["applications"])


async def _reviewable_regions(session: AsyncSession, user: User) -> list[int]:
    in_bureau = (await session.execute(select(BureauMember.id).where(BureauMember.user_id == user.id))).first()
    if user.role != ROLE_LEADER and not has_any_role(user, SUPERVISOR_ROLES) and in_bureau is None:
        raise HTTPException(403, "Недоступно")
    return await accessible_region_ids(session, user)


async def _require_application_access(session: AsyncSession, user: User, application: MembershipApplication) -> None:
    if application.region_id not in await _reviewable_regions(session, user):
        raise HTTPException(403, "Заявка другого региона недоступна")


class ApplicationPatch(BaseModel):
    full_name: str | None = Field(default=None, min_length=2, max_length=128)
    phone: str | None = Field(default=None, max_length=32)
    birth_date: date | None = None
    faculty: str | None = Field(default=None, max_length=255)
    workplace: str | None = Field(default=None, max_length=255)

    @field_validator("birth_date", mode="before")
    @classmethod
    def require_date_not_timestamp(cls, value):
        if value is not None and type(value) is not date:
            if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
                raise ValueError("Укажите дату рождения полностью")
        return value

    @field_validator("birth_date")
    @classmethod
    def valid_birth_date(cls, value):
        return validate_birth_date(value, tz_today()) if value is not None else value


@router.get("/pending")
async def list_pending_applications(
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0, le=1_000_000),
    after: int | None = Query(default=None, gt=0),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    region_ids = await _reviewable_regions(session, user)

    app = MembershipApplication
    query = select(app).where(app.state == APPLICATION_STATE_PENDING, app.region_id.in_(region_ids))
    if after is not None:
        cursor = await session.scalar(select(app.created_at).where(app.id == after, app.region_id.in_(region_ids)))
        if cursor is None:
            raise HTTPException(409, "Очередь изменилась. Обновите список.")
        query = query.where(or_(app.created_at > cursor, and_(app.created_at == cursor, app.id > after)))
    else:
        query = query.offset(offset)
    page = (await session.scalars(query.order_by(app.created_at, app.id).limit(limit + 1))).all()
    rows = page[:limit]

    region_ids = {a.region_id for a in rows}
    university_ids = {a.university_id for a in rows if a.university_id is not None}
    regions = {}
    if region_ids:
        regions = {
            r.id: r.name
            for r in (await session.execute(select(Region).where(Region.id.in_(region_ids)))).scalars().all()
        }
    universities = {}
    if university_ids:
        universities = {
            u.id: u.name
            for u in (await session.execute(select(University).where(University.id.in_(university_ids)))).scalars().all()
        }

    verified = await applications_with_verified_phone(session, (a.id for a in rows))
    return {
        "has_more": len(page) > limit,
        "next_after": rows[-1].id if len(page) > limit else None,
        "items": [
            application_dict(a, regions.get(a.region_id), universities.get(a.university_id), phone_verified=a.id in verified)
            for a in rows
        ]
    }


@router.patch("/{application_id}")
async def edit_application(
    application_id: int,
    payload: ApplicationPatch,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    application = await session.get(
        MembershipApplication, application_id, with_for_update=True, populate_existing=True,
    )
    if application is None:
        raise HTTPException(404, "Анкета не найдена")
    await _require_application_access(session, user, application)
    apply_application_edit(application, payload.model_dump(exclude_unset=True))
    await session.commit()
    await session.refresh(application)

    region = await session.get(Region, application.region_id)
    university = await session.get(University, application.university_id) if application.university_id else None
    verified = await applications_with_verified_phone(session, [application.id])
    return application_dict(
        application, region.name if region else None, university.name if university else None,
        phone_verified=application.id in verified,
    )


@router.post("/{application_id}/approve")
async def approve_application(
    application_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    application = await session.get(MembershipApplication, application_id)
    if application is None:
        raise HTTPException(404, "Анкета не найдена")
    await _require_application_access(session, user, application)

    approved_user = await svc_approve_application(session, application_id, user.id)
    await send_cabinet_welcome(approved_user)
    return {"ok": True}


@router.post("/{application_id}/reject")
async def reject_application(
    application_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    application = await session.get(MembershipApplication, application_id)
    if application is None:
        raise HTTPException(404, "Анкета не найдена")
    await _require_application_access(session, user, application)

    await svc_reject_application(session, application_id, user.id)
    await notify_telegram(
        application.telegram_id,
        "❌ Подтверждение личного кабинета отклонено. Если это ошибка — напишите администратору.",
    )
    return {"ok": True}

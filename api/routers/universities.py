"""Региональный каталог вузов и его управление."""

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from api.auth import get_current_user, get_db
from database.models import (
    ROLE_FEDERAL,
    ROLE_LEADER,
    ROLE_SUPERUSER,
    Member,
    Region,
    University,
    UniversityCell,
    User,
)
from services.university_catalog import find_or_add, suggestions
from utils.access import AccessDenied
from utils.permissions import has_any_role
from utils.university_names import university_key, university_name

router = APIRouter(prefix="/universities", tags=["universities"])


def _university_dict(university: University) -> dict:
    return {
        "id": university.id,
        "name": university.name,
        "region_id": university.region_id,
        "is_active": university.is_active,
    }


async def _require_catalog_manager(
    session: AsyncSession, user: User, region_id: int
) -> Region:
    region = await session.get(Region, region_id)
    if region is None or not region.is_active:
        raise HTTPException(400, "Регион не найден или архивирован")
    if has_any_role(user, (ROLE_SUPERUSER, ROLE_FEDERAL)):
        return region
    if user.role == ROLE_LEADER and region.leader_user_id == user.id:
        return region
    raise AccessDenied("Каталог вузов доступен руководителю этого отделения и федеральному руководству")


async def _member_count(session: AsyncSession, university_id: int) -> int:
    return (
        await session.scalar(
            select(func.count(Member.id)).where(
                Member.university_id == university_id,
                Member.is_active.is_(True),
            )
        )
    ) or 0


@router.get("")
async def search_universities(
    q: str = Query(default="", max_length=255),
    region_id: int | None = None,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Активные вузы для автодополнения. Формы передают region_id и поэтому
    не могут случайно привязать человека к вузу другого отделения."""
    items = await suggestions(session, q, region_id=region_id)
    return {"items": [_university_dict(u) for u in items]}


class UniversityIn(BaseModel):
    name: str = Field(min_length=2, max_length=128)
    region_id: int | None = None


class UniversityPatch(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=128)
    is_active: bool | None = None


@router.get("/manage")
async def manage_universities(
    region_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Полный список региона, включая архив, для руководящего интерфейса."""
    await _require_catalog_manager(session, user, region_id)
    rows = await session.execute(
        select(University, func.count(Member.id))
        .outerjoin(Member, (Member.university_id == University.id) & Member.is_active.is_(True))
        .where(University.region_id == region_id)
        .group_by(University.id)
        .order_by(University.is_active.desc(), University.name_key, University.id)
    )
    items = []
    for university, count in rows:
        item = _university_dict(university)
        item["members_total"] = count
        items.append(item)
    return {"items": items}


@router.post("")
async def create_university(
    payload: UniversityIn,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Создаёт вуз в регионе без дублей по регистру и пробелам.

    Повторное добавление архивной записи восстанавливает её. Запись старого
    каталога без региона можно привязать к выбранному региону; запись другого
    региона перехватить нельзя.
    """
    if payload.region_id is None:
        if not has_any_role(user, (ROLE_FEDERAL, ROLE_SUPERUSER)):
            raise HTTPException(403, "Создавать записи общего каталога может только федеральный координатор")
    else:
        await _require_catalog_manager(session, user, payload.region_id)

    university = await find_or_add(session, payload.name, payload.region_id)
    if payload.region_id is not None:
        if university.region_id not in (None, payload.region_id):
            raise HTTPException(409, "ВУЗ уже относится к другому региону")
        university.region_id = payload.region_id
        university.is_active = True
    await session.commit()
    return _university_dict(university)


@router.patch("/{university_id}")
async def update_university(
    university_id: int,
    payload: UniversityPatch,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    university = await session.get(University, university_id)
    if university is None:
        raise HTTPException(404, "ВУЗ не найден")
    if university.region_id is None:
        if not has_any_role(user, (ROLE_FEDERAL, ROLE_SUPERUSER)):
            raise AccessDenied("Записи без региона доступны только федеральному руководству")
    else:
        await _require_catalog_manager(session, user, university.region_id)

    data = payload.model_dump(exclude_unset=True)
    if "name" in data:
        name = university_name(data["name"])
        duplicate = await session.scalar(select(University.id).where(
            University.id != university.id, University.name_key == university_key(name),
        ))
        if duplicate is not None:
            raise HTTPException(409, "ВУЗ с таким названием уже существует")
        university.name = name
        # Название ячейки производно от вуза; поддерживаем их в согласованном
        # состоянии во всех регионах, где такая ячейка уже появилась.
        cells = list(
            (
                await session.execute(
                    select(UniversityCell).where(UniversityCell.university_id == university.id)
                )
            ).scalars().all()
        )
        for cell in cells:
            cell.name = name[:128]
    if "is_active" in data:
        university.is_active = data["is_active"]

    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        raise HTTPException(409, "ВУЗ с таким названием уже существует") from None
    await session.refresh(university)
    result = _university_dict(university)
    result["members_total"] = await _member_count(session, university.id)
    return result

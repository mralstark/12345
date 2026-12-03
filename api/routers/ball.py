"""Private ball preparation for invited, registered accounts."""
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from sqlalchemy.ext.asyncio import AsyncSession

from api.auth import get_current_user, get_db
from database.models import User
from services import ball_access

router = APIRouter(prefix="/ball", tags=["ball"])


class InvitationChange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    invited: StrictBool
    revision: int = Field(ge=0, le=2**31 - 2)


@router.get("/preparation")
async def preparation(user: User = Depends(get_current_user), session: AsyncSession = Depends(get_db)):
    return await ball_access.preparation(session, user)


@router.get("/admin")
async def participants(region_id: int | None = Query(None, gt=0), q: str = Query("", max_length=128),
                       status: Literal["invited", "available", "all"] = "invited",
                       offset: int = Query(0, ge=0, le=100000), limit: int = Query(50, ge=1, le=100),
                       user: User = Depends(get_current_user), session: AsyncSession = Depends(get_db)):
    return await ball_access.overview(session, user, region_id, q, status, offset, limit)


@router.put("/admin/participants/{user_id}")
async def change_invitation(user_id: int, data: InvitationChange, user: User = Depends(get_current_user),
                            session: AsyncSession = Depends(get_db)):
    return await ball_access.set_invitation(session, user, user_id, data.invited, data.revision)


@router.get("/admin/participants/{user_id}/history")
async def invitation_history(user_id: int, offset: int = Query(0, ge=0, le=100000),
                             user: User = Depends(get_current_user), session: AsyncSession = Depends(get_db)):
    return await ball_access.history(session, user, user_id, offset)

"""Ball preparation for signed-in accounts and separate invitation management."""
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from sqlalchemy.ext.asyncio import AsyncSession

from api.auth import get_current_user, get_db
from api.rate_limit import enforce_user_rate_limit
from database.models import User
from services import ball_access, ball_course
from services.browser_login import COOKIE_NAME as BROWSER_COOKIE
from utils.users import resolve_user_by_id

router = APIRouter(prefix="/ball", tags=["ball"])


class InvitationChange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    invited: StrictBool
    revision: int = Field(ge=0, le=2**31 - 2)


@router.get("/preparation")
async def preparation(user: User = Depends(get_current_user), session: AsyncSession = Depends(get_db)):
    return await ball_access.preparation(session, user)


class CourseMark(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["resume", "review", "completed", "practiced"]
    dance_id: str = Field(min_length=1, max_length=80)
    item_id: str | None = Field(default=None, min_length=1, max_length=80)
    value: StrictBool = True
    revision: int = Field(strict=True, ge=0, le=2**31 - 2)


@router.get("/course")
async def course(request: Request, response: Response, user: User = Depends(get_current_user),
                 session: AsyncSession = Depends(get_db)):
    # Browser logins already have a same-origin cookie bound to their actual
    # session. Telegram's native video element cannot attach its auth header.
    issue = "authorization" in request.headers or BROWSER_COOKIE not in request.cookies
    return await ball_course.course(session, user, response, issue_cookie=issue)


@router.get("/course/playback/{asset}")
async def playback(asset: str, request: Request, user: User = Depends(get_current_user),
                   session: AsyncSession = Depends(get_db)):
    return await ball_course.playback(session, user, asset, request)


@router.api_route("/course/media/{asset}", methods=["GET", "HEAD"])
async def media(asset: str, request: Request, session: AsyncSession = Depends(get_db, scope="function")):
    header = request.headers.get("authorization")
    scoped = request.cookies.get(ball_course.MEDIA_COOKIE)
    ticket = request.query_params.get("ticket")
    identity = ball_course.playback_identity(request, asset, ticket) if ticket is not None else None
    if header is not None or BROWSER_COOKIE in request.cookies or (not scoped and identity is None):
        # An explicitly supplied credential always wins, even if it is invalid.
        if header is not None and not header.strip():
            raise HTTPException(401, "Войдите в личный кабинет")
        user = await get_current_user(request, header or "")
        if identity is not None:
            actor = getattr(user, "_impersonated_by", None) or user
            if (actor.id, user.id) != identity[:2]:
                raise HTTPException(404, "Материал недоступен")
            return await ball_course.media_response(session, user, asset, identity[2:])
        return await ball_course.media_response(session, user, asset)
    actor, effective, grant_id, revision = identity or ball_course.media_identity(scoped)
    enforce_user_rate_limit(f"ball:{actor}", request.method, request.url.path)
    user = await resolve_user_by_id(session, actor)
    if user is None or not user.is_active or user.id != effective:
        raise HTTPException(404, "Материал недоступен")
    request.state.audit_actor_id = actor
    request.state.audit_effective_user_id = effective
    return await ball_course.media_response(session, user, asset, (grant_id, revision))


@router.put("/course/progress")
async def save_progress(data: CourseMark, user: User = Depends(get_current_user), session: AsyncSession = Depends(get_db)):
    return await ball_course.mark(session, user, **data.model_dump())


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

"""Guards shared by every private messaging HTTP operation, including downloads."""

from typing import Annotated

from fastapi import Depends, Header, HTTPException, Request

import config
from api.auth import get_current_user
from database.models import User


def messaging_available(user: User) -> bool:
    return bool(
        config.MESSENGER_ENABLED
        and user.is_active
        and not (getattr(user, "_impersonated_by", None) or user.view_as_user_id)
    )


async def messenger_actor(
    request: Request,
    user: Annotated[User, Depends(get_current_user)],
    expected: Annotated[int | None, Header(alias="X-Messenger-Actor")] = None,
) -> User:
    if not config.MESSENGER_ENABLED:
        raise HTTPException(404, "Раздел сейчас закрыт")
    if not messaging_available(user):
        raise HTTPException(403, "Переписка доступна только в собственном кабинете")
    if expected is not None and expected != user.id:
        raise HTTPException(403, "Аккаунт изменился. Откройте переписку заново")
    if request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(403, "Откройте переписку в кабинете")
    return user

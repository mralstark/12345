"""Rules shared by the Mini App and the Telegram application reviewer."""
from collections.abc import Iterable
from datetime import date

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import (
    APPLICATION_STATE_PENDING, ExternalIdentity, MembershipApplication, TelegramPhoneVerification,
)
from services.application_validation import normalize_application_name, validate_application
from utils.parser import normalize_phone


def apply_application_edit(
    application: MembershipApplication, changes: dict[str, str | date | None],
) -> None:
    """The caller checks the reviewer and locks the pending row before editing."""
    if application.state != APPLICATION_STATE_PENDING:
        raise ValueError("Анкета уже рассмотрена")
    updates = {}
    for field, raw in changes.items():
        if field == "birth_date":
            if raw is not None and type(raw) is not date:
                raise ValueError("Укажите дату рождения")
            updates[field] = raw
            continue
        if field not in {"full_name", "phone", "faculty", "workplace"}:
            raise ValueError("Поле недоступно для редактирования")
        if raw is not None and not isinstance(raw, str):
            raise ValueError("Укажите текстовое значение")
        value = (raw or "").strip()
        if field == "full_name":
            value = normalize_application_name(value)
        elif field == "phone" and value:
            if len(value) > 32:
                raise ValueError("Слишком длинный номер телефона")
            value = normalize_phone(value)
        elif len(value) > 255:
            raise ValueError("Сократите текст до 255 символов")
        updates[field] = value or None
    validate_application(application, updates)
    for name, value in updates.items():
        setattr(application, name, value)


async def applications_with_verified_phone(
    session: AsyncSession, application_ids: Iterable[int],
) -> set[int]:
    """A reviewer may change a contact but cannot update proof of ownership.

    Both lookup columns use the same encrypted phone domain. Match the exact
    number and the applicant's own identity, without returning provider data.
    """
    ids = list(application_ids)
    if not ids:
        return set()
    app = MembershipApplication
    telegram = TelegramPhoneVerification
    statement = (
        select(app.id)
        .outerjoin(telegram, telegram.telegram_id == app.telegram_id)
        .outerjoin(ExternalIdentity, ExternalIdentity.id == app.external_identity_id)
        .where(
            app.id.in_(ids),
            or_(
                app.phone == telegram.phone,
                app.phone == ExternalIdentity.verified_phone,
            ),
        )
    )
    return set(await session.scalars(statement))

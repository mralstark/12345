"""Бизнес-логика решения по заявке на вступление — общая для бота
(handlers/apply.py) и тестов. Проверку прав (кто вправе рассматривать эту
заявку) сюда не кладём — это забота вызывающего, как и в
services/admin_actions.py (там тоже permission-check в хендлере, не в сервисе)."""

from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, update

from database.models import (
    APPLICATION_STATE_APPROVED,
    APPLICATION_STATE_PENDING,
    APPLICATION_STATE_REJECTED,
    ROLE_PARTICIPANT,
    Member,
    MembershipApplication,
    Region,
    UniversityCell,
    User,
    ExternalIdentity,
    BrowserSession,
)
from services.application_validation import normalize_application_name, validate_application
from services.education import academic_year
from utils.tz import now as tz_now
from utils.tz import today as tz_today
from utils.university_cells import resolve_member_cell


async def _approved_cell_id(session: AsyncSession, application: MembershipApplication) -> int | None:
    # Keep the choice stable until the membership is committed. A cell can
    # have been archived or moved since the applicant sent the form.
    region = await session.get(Region, application.region_id, with_for_update={"read": True}, populate_existing=True)
    if region is None or not region.is_active:
        raise ValueError("Отделение больше не действует")
    choice = application.cell_choice
    if choice is None and application.cell_id is None:
        # Older records did not distinguish an omitted choice from a regional one.
        cell = await resolve_member_cell(session, application.region_id, application.university_id)
        if cell is None:
            return None
        cell_id = cell.id
    elif choice == "region" and application.cell_id is None:
        return None
    elif choice in (None, "cell") and application.cell_id is not None:
        cell_id = application.cell_id
    else:
        raise ValueError("Проверьте выбранное отделение и ячейку в анкете")
    cell = await session.get(UniversityCell, cell_id, with_for_update={"read": True}, populate_existing=True)
    if cell is None or not cell.is_active or cell.region_id != application.region_id:
        raise ValueError("Выбранная ячейка больше не доступна в этом отделении")
    return cell.id


async def approve_application(session: AsyncSession, application_id: int, reviewer_id: int | None) -> User:
    """Create one member preserving the applicant's choice on manual and automatic approval."""
    external_id = (await session.execute(select(MembershipApplication.external_identity_id).where(
        MembershipApplication.id == application_id,
    ))).scalar_one_or_none()
    if external_id is not None:
        # Link, registration and approval serialize on the same identity first.
        await session.execute(select(ExternalIdentity).where(ExternalIdentity.id == external_id)
            .with_for_update().execution_options(populate_existing=True))
    application = (await session.execute(select(MembershipApplication).where(MembershipApplication.id == application_id)
        .with_for_update().execution_options(populate_existing=True))).scalar_one_or_none()
    if application is None:
        raise ValueError("Заявка не найдена")
    if application.state != APPLICATION_STATE_PENDING:
        raise ValueError("Заявка уже рассмотрена")

    validate_application(application)
    cell_id = await _approved_cell_id(session, application)
    member = Member(
        region_id=application.region_id,
        cell_id=cell_id,
        full_name=normalize_application_name(application.full_name),
        phone=application.phone,
        telegram_username=application.telegram_username,
        # Статус человек выбрал сам при регистрации (не всегда «активист» —
        # решение изменено по просьбе, раньше руководитель выставлял статус
        # на своё усмотрение при одобрении).
        status=application.member_status,
        birth_date=application.birth_date,
        # Вехи (вступление/посвящение/выпуск) НЕ проставляются автоматически —
        # только руководитель вручную при редактировании карточки (план,
        # п.6б): дата одобрения анкеты — не то же самое, что дата реального
        # события, автоматика тут больше не угадывает.
        university_id=application.university_id,
        faculty=application.faculty,
        course=application.course,
        graduated_university=application.graduated_university,
        education_level=application.education_level,
        workplace=application.workplace,
        # Иначе ближайший цикл автообновления курса (services/education.py)
        # тут же «повысит» свежепринятого студента, не дожидаясь 1 сентября
        # (та же оговорка, что и в api/routers/members.py::create_member).
        course_bumped_year=academic_year(tz_today()) if application.course is not None else None,
    )
    session.add(member)
    await session.flush()

    user = User(
        full_name=member.full_name,
        role=ROLE_PARTICIPANT,
        member_id=member.id,
        phone=application.phone,
        telegram_id=application.telegram_id,
    )
    session.add(user)
    await session.flush()
    if application.external_identity_id is not None:
        identity = (await session.execute(select(ExternalIdentity).where(
            ExternalIdentity.id == application.external_identity_id,
        ).with_for_update().execution_options(populate_existing=True))).scalar_one_or_none()
        if identity is None or identity.user_id is not None:
            raise ValueError("Идентификатор VK уже связан с кабинетом или недоступен")
        identity.user_id = user.id
        await session.execute(update(BrowserSession).where(BrowserSession.external_identity_id == identity.id)
            .values(user_id=user.id))

    application.state = APPLICATION_STATE_APPROVED
    application.reviewed_by_user_id = reviewer_id
    application.reviewed_at = tz_now().replace(tzinfo=None)

    await session.commit()
    await session.refresh(user)
    return user


async def reject_application(session: AsyncSession, application_id: int, reviewer_id: int) -> MembershipApplication:
    application = await session.get(MembershipApplication, application_id)
    if application is None:
        raise ValueError("Заявка не найдена")
    if application.state != APPLICATION_STATE_PENDING:
        raise ValueError("Заявка уже рассмотрена")

    application.state = APPLICATION_STATE_REJECTED
    application.reviewed_by_user_id = reviewer_id
    application.reviewed_at = tz_now().replace(tzinfo=None)
    await session.commit()
    await session.refresh(application)
    return application

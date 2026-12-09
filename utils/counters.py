"""Счётчики непрочитанного для главного экрана кабинета и меню бота (ТЗ §10.2)."""

from sqlalchemy import and_, false, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import (
    APPLICATION_STATE_PENDING,
    EVENT_STATUS_CANCELLED,
    EVENT_STATUS_DONE,
    ROLE_CELL_LEADER,
    ROLE_FEDERAL,
    ROLE_COORDINATOR,
    ROLE_LEADER,
    ROLE_SUPERUSER,
    TASK_STATUSES_OPEN,
    EventTask,
    EventTaskAssignee,
    Member,
    MembershipApplication,
    Region,
    ShopPurchase,
    Task,
    UniversityCell,
    User,
)
from services.event_mutations import active_event_assignment_scope
from utils.access import accessible_region_ids
from utils.permissions import has_any_role


def _open_tasks_for(user_id: int):
    return and_(Task.to_user_id == user_id, Task.status.in_(TASK_STATUSES_OPEN))


_UNSEEN_TASK = and_(Task.is_read.is_(False), Task.section_seen.is_(False))


async def new_tasks_count(session: AsyncSession, user_id: int) -> int:
    """Непросмотренные входящие задачи — то, что показывается бейджем.

    Закрытые не считаем, даже если их не открывали: законченная задача не
    может звать к себе. Иначе кружок горел вечно у того, кто отметил задачу
    выполненной, ни разу не открыв её карточку.
    """
    return await session.scalar(select(func.count(Task.id)).where(_open_tasks_for(user_id), _UNSEEN_TASK)) or 0


async def open_tasks_count(session: AsyncSession, user_id: int) -> int:
    return await session.scalar(select(func.count(Task.id)).where(_open_tasks_for(user_id))) or 0


def _new_event_tasks_query(member_id: int):
    return (
        select(func.count(EventTaskAssignee.id))
        .join(EventTask, EventTask.id == EventTaskAssignee.task_id)
        .where(
            EventTaskAssignee.member_id == member_id,
            active_event_assignment_scope(),
            EventTaskAssignee.is_read.is_(False),
            EventTaskAssignee.section_seen.is_(False),
            EventTask.status.not_in((EVENT_STATUS_DONE, EVENT_STATUS_CANCELLED)),
        )
    )


async def cabinet_task_counts(
    session: AsyncSession, user_id: int, member_id: int | None,
) -> tuple[int, int, int]:
    """Compute pending reviews, unseen arrivals and open direct tasks together."""
    open_tasks = _open_tasks_for(user_id)
    unseen_reviews = and_(
        Task.from_user_id == user_id,
        Task.status == "review",
        Task.review_is_read.is_(False),
        Task.review_section_seen.is_(False),
    )
    unseen_arrivals = func.count(Task.id).filter(open_tasks, _UNSEEN_TASK)
    if member_id is not None:
        unseen_arrivals += _new_event_tasks_query(member_id).scalar_subquery()

    reviews, arrivals, opened = (await session.execute(
        select(func.count(Task.id).filter(unseen_reviews), unseen_arrivals, func.count(Task.id).filter(open_tasks))
        .where(or_(open_tasks, unseen_reviews))
    )).one()
    return reviews, arrivals, opened


async def new_purchases_count(session: AsyncSession, user: User) -> int:
    """Непросмотренные покупки в магазине среди подопечных этого руководителя —
    красный кружок на вкладке «Состав» (см. api/routers/shop.py::buy_item,
    list_member_purchases). Только для leader/cell_leader — остальным ролям
    «Состав» не принадлежит в этом смысле."""
    counts = await new_purchases_by_region(session, user, await accessible_region_ids(session, user))
    return sum(counts.values())


def purchase_notification_scope(user):
    """The leader receiving new purchases, including when granted additional read-only regions."""
    if user.role == ROLE_LEADER:
        return Member.region_id.in_(select(Region.id).where(Region.leader_user_id == user.id, Region.is_active.is_(True)))
    if user.role == ROLE_CELL_LEADER:
        return Member.cell_id.in_(select(UniversityCell.id).where(
            UniversityCell.leader_user_id == user.id, UniversityCell.is_active.is_(True)))
    return false()


async def new_purchases_by_region(session, user, region_ids) -> dict[int, int]:
    if not region_ids or user.role not in (ROLE_LEADER, ROLE_CELL_LEADER):
        return {}
    stmt = (
        select(Member.region_id, func.count(ShopPurchase.id))
        .select_from(ShopPurchase)
        .join(Member, Member.id == ShopPurchase.member_id)
        .where(ShopPurchase.seen_by_leader.is_(False), Member.is_active.is_(True), Member.region_id.in_(region_ids),
               purchase_notification_scope(user))
        .group_by(Member.region_id)
    )
    result = await session.execute(stmt)
    return dict(result.all())


async def has_pending_application(session: AsyncSession, telegram_id: int) -> bool:
    """Своя анкета этого telegram_id ещё не рассмотрена — пока это так, бот
    не даёт ни подать вторую, ни увидеть обычные тексты «доступ не открыт»/
    приветствие (handlers/fallback.py, handlers/start.py): вместо этого
    напоминание, что решение ещё не принято."""
    result = await session.execute(
        select(MembershipApplication.id).where(
            MembershipApplication.telegram_id == telegram_id,
            MembershipApplication.state == APPLICATION_STATE_PENDING,
        )
    )
    return result.scalar_one_or_none() is not None


async def pending_applications_count(session: AsyncSession, user: User) -> int:
    """Анкеты, ждущие подтверждения — счётчик у кнопки «📝 Подтверждения»
    (handlers/apply.py). Временно (план «Убираем технического superuser») —
    подтверждают federal/superuser, не руководители регионов, поэтому считаем
    для них общее число по всей организации, а не по одному региону."""
    if user.role != ROLE_LEADER and not has_any_role(user, (ROLE_FEDERAL, ROLE_COORDINATOR, ROLE_SUPERUSER)):
        return 0
    region_ids = await accessible_region_ids(session, user)
    if not region_ids:
        return 0
    result = await session.execute(
        select(func.count(MembershipApplication.id)).where(
            MembershipApplication.state == APPLICATION_STATE_PENDING,
            MembershipApplication.region_id.in_(region_ids),
        )
    )
    return result.scalar() or 0

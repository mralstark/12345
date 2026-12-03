"""One scope for reads, history, file downloads, search, events and mutations."""

from datetime import datetime, timedelta, timezone

from sqlalchemy import and_, delete, exists, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import aliased

from database.messaging_models import (
    MessagingBlock as Block,
    MessagingConversation as Conversation,
    MessagingGate as Gate,
    MessagingMembership as Membership,
    MessagingMessage as Message,
    MessagingOutbox as Outbox,
    MessagingRequestLog as RequestLog,
)
from database.models import CoordinatorRegion, Member, NewsPost, Region, Task, UniversityCell, User


class MessagingError(ValueError):
    def __init__(self, status_code, detail):
        self.status_code, self.detail = status_code, detail
        super().__init__(detail)


def missing():
    return MessagingError(404, "Разговор или сообщение недоступны")


def now():
    return datetime.now(timezone.utc).replace(tzinfo=None)


def iso(value):
    return value.isoformat(timespec="milliseconds") + "Z" if value else None


async def writer(session):
    # All Messenger writes, including grants, receipts and ordering, take the same
    # row lock before selecting state. SQLite gets its writer reservation here.
    dialect = session.get_bind().dialect.name
    insert = pg_insert if dialect == "postgresql" else sqlite_insert
    await session.execute(insert(Gate).values(id=1).on_conflict_do_nothing(index_elements=["id"]))
    await session.execute(update(Gate).where(Gate.id == 1).values(id=1))


async def identity(session, actor, *, lock=False):
    if getattr(actor, "_impersonated_by", None) or actor.view_as_user_id is not None:
        raise MessagingError(403, "Переписка недоступна в режиме просмотра чужого кабинета")
    statement = select(User).where(
        User.id == actor.id, User.is_active.is_(True), User.view_as_user_id.is_(None)
    )
    if lock:
        statement = statement.with_for_update()
    user = await session.scalar(statement.execution_options(populate_existing=True))
    if user is None:
        raise MessagingError(403, "Переписка недоступна")
    return user


def region_scope(uid):
    return select(Region.id).where(
        Region.is_active.is_(True),
        or_(
            Region.leader_user_id == uid,
            exists(
                select(1)
                .select_from(CoordinatorRegion)
                .where(
                    CoordinatorRegion.coordinator_user_id == uid,
                    CoordinatorRegion.region_id == Region.id,
                )
            ),
            exists(
                select(1)
                .select_from(Member)
                .join(User, User.member_id == Member.id)
                .where(User.id == uid, Member.region_id == Region.id, Member.is_active.is_(True))
            ),
            exists(
                select(1)
                .select_from(UniversityCell)
                .where(
                    UniversityCell.leader_user_id == uid,
                    UniversityCell.region_id == Region.id,
                    UniversityCell.is_active.is_(True),
                )
            ),
        ),
    )


def cell_scope(uid):
    return (
        select(UniversityCell.id)
        .join(Region, Region.id == UniversityCell.region_id)
        .where(
            UniversityCell.is_active.is_(True),
            Region.is_active.is_(True),
            or_(
                UniversityCell.leader_user_id == uid,
                exists(
                    select(1)
                    .select_from(Member)
                    .join(User, User.member_id == Member.id)
                    .where(
                        User.id == uid,
                        Member.cell_id == UniversityCell.id,
                        Member.is_active.is_(True),
                        Member.region_id == UniversityCell.region_id,
                    )
                ),
            ),
        )
    )


def peer_blocked(uid, peer_id):
    return exists(
        select(1)
        .select_from(Block)
        .where(
            or_(
                and_(Block.owner_id == uid, Block.user_id == peer_id),
                and_(Block.user_id == uid, Block.owner_id == peer_id),
            )
        )
    )


def available(uid):
    """SQL predicate applied before sort/pagination/decryption. Membership is a separate join."""
    peer = aliased(Membership)
    dm_allowed = exists(
        select(1)
        .select_from(peer)
        .join(User, User.id == peer.user_id)
        .where(
            peer.conversation_id == Conversation.id,
            peer.user_id != uid,
            User.is_active.is_(True),
            peer.state.in_(["active", "pending"]),
            ~peer_blocked(uid, peer.user_id),
        )
    )
    return and_(
        Conversation.closed.is_(False),
        or_(
            Conversation.kind == "group",
            and_(Conversation.kind == "direct", dm_allowed),
            and_(
                Conversation.kind == "task",
                Conversation.context_id.in_(
                    select(Task.id).where(or_(Task.from_user_id == uid, Task.to_user_id == uid))
                ),
            ),
            and_(Conversation.kind == "region", Conversation.context_id.in_(region_scope(uid))),
            and_(Conversation.kind == "cell", Conversation.context_id.in_(cell_scope(uid))),
            and_(
                Conversation.kind == "announcements",
                Conversation.context_id.in_(
                    select(NewsPost.id).where(NewsPost.publication_state == "published")
                ),
            ),
        ),
    )


def available_memberships(uid, *, pending=False):
    states = ["active", "pending"] if pending else ["active"]
    return (
        select(Conversation, Membership)
        .join(Membership)
        .where(Membership.user_id == uid, Membership.state.in_(states), available(uid))
    )


async def direct_accepted(session, conversation):
    if conversation.kind != "direct":
        return True
    number = await session.scalar(
        select(func.count())
        .select_from(Membership)
        .where(Membership.conversation_id == conversation.id, Membership.state == "active")
    )
    return number == 2


async def admission(session, actor, conversation_id, *, pending=False, lock=False):
    if lock:
        await writer(session)
    await identity(session, actor, lock=lock)
    pair = (
        await session.execute(
            available_memberships(actor.id, pending=pending)
            .where(Conversation.id == conversation_id)
            .execution_options(populate_existing=True)
        )
    ).first()
    if not pair:
        raise missing()
    if lock and pair[0].kind in {"task", "region", "cell", "announcements"}:
        # Keep the mutable source of the grant stable through commit.
        c = pair[0]
        model = {"task": Task, "region": Region, "cell": UniversityCell, "announcements": NewsPost}[
            c.kind
        ]
        await session.execute(select(model.id).where(model.id == c.context_id).with_for_update())
        if c.kind in {"region", "cell"}:
            if actor.member_id:
                await session.execute(
                    select(Member.id).where(Member.id == actor.member_id).with_for_update()
                )
            if c.kind == "region":
                await session.execute(
                    select(CoordinatorRegion.id)
                    .where(
                        CoordinatorRegion.coordinator_user_id == actor.id,
                        CoordinatorRegion.region_id == c.context_id,
                    )
                    .with_for_update()
                )
                await session.execute(
                    select(UniversityCell.id)
                    .where(
                        UniversityCell.region_id == c.context_id,
                        UniversityCell.leader_user_id == actor.id,
                    )
                    .with_for_update()
                )
            else:
                await session.execute(
                    select(Region.id)
                    .join(UniversityCell, UniversityCell.region_id == Region.id)
                    .where(UniversityCell.id == c.context_id)
                    .with_for_update()
                )
        if not (
            await session.execute(
                available_memberships(actor.id, pending=pending).where(
                    Conversation.id == conversation_id
                )
            )
        ).first():
            raise missing()
    return pair


async def access(session, actor, conversation_id, write=False):
    c, m = await admission(session, actor, conversation_id, pending=True, lock=write)
    if m.state != "active" or not await direct_accepted(session, c):
        raise MessagingError(403, "Для переписки нужно принять запрос")
    if write and c.kind == "announcements":
        from services.news import can_post_news
        source_author=await session.scalar(select(NewsPost.author_user_id).where(NewsPost.id==c.context_id))
        current=await session.get(User,actor.id)
        if source_author != actor.id or not can_post_news(current):
            raise MessagingError(403, "Объявления публикует автор материала с правом публикации")
    return c, m


async def visible_message(session, actor, conversation_id, message_id):
    _, m = await access(session, actor, conversation_id)
    obj = await session.scalar(
        select(Message).where(
            Message.id == message_id,
            Message.conversation_id == conversation_id,
            Message.seq >= m.since_seq,
            Message.deleted_at.is_(None),
        )
    )
    if not obj:
        raise missing()
    return obj


def emit(session, c, kind, message_id=None):
    c.cursor += 1
    if kind == "message" or kind.startswith("task."):
        c.last_activity = now()
    session.add(
        Outbox(
            conversation_id=c.id,
            cursor=c.cursor,
            kind=kind,
            message_id=message_id,
            created_at=now(),
        )
    )


async def rate_limit(session, uid, category, maximum, seconds):
    oldest = now() - timedelta(seconds=seconds)
    await session.execute(
        delete(RequestLog).where(
            RequestLog.user_id == uid,
            RequestLog.category == category,
            RequestLog.created_at < oldest,
        )
    )
    count = await session.scalar(
        select(func.count())
        .select_from(RequestLog)
        .where(RequestLog.user_id == uid, RequestLog.category == category)
    )
    if count >= maximum:
        raise MessagingError(429, "Слишком много попыток. Попробуйте позже")
    session.add(RequestLog(user_id=uid, category=category, created_at=now()))


async def revoke_account(session, user_id):
    await writer(session)
    await session.execute(
        update(Membership)
        .where(Membership.user_id == user_id, Membership.state.in_(["active", "pending"]))
        .values(state="removed")
    )

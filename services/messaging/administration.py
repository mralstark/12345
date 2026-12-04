import logging

from sqlalchemy import select

from database.messaging_models import (
    MessagingBlock as Block,
    MessagingConversation as Conversation,
    MessagingMembership as Membership,
    MessagingReport as Report,
)
from database.models import ROLE_SUPERUSER, User
from services.messaging.access import MessagingError, emit, identity, missing, now, writer
from utils.permissions import has_role

audit_log = logging.getLogger("audit.messaging.moderation")


async def blocked(session, actor):
    await identity(session, actor)
    rows = await session.execute(
        select(User.id, User.full_name)
        .join(Block, Block.user_id == User.id)
        .where(Block.owner_id == actor.id)
        .order_by(User.id)
    )
    return [{"id": uid, "name": name} for uid, name in rows]


async def reviewer(session, actor):
    user = await identity(session, actor)
    if not has_role(user, ROLE_SUPERUSER):
        raise MessagingError(403, "Разбор жалоб доступен модератору")


async def complaints(session, actor):
    await reviewer(session, actor)
    rows = list(
        await session.scalars(
            select(Report).where(Report.resolved_at.is_(None)).order_by(Report.id).limit(100)
        )
    )
    if rows:
        audit_log.info(
            "opened reports actor=%d report_ids=%s", actor.id, ",".join(str(r.id) for r in rows)
        )
    return [
        {"id": r.id, "message_id": r.message_id, "reason": r.reason, "excerpt": r.excerpt}
        for r in rows
    ]


async def resolve_report(session, actor, report_id):
    await writer(session)
    await reviewer(session, actor)
    report = await session.get(Report, report_id)
    if report is None:
        raise missing()
    if not report.resolved_at:
        report.resolved_at = now()
        report.reviewer_id = actor.id
        # The snapshot is only retained while an assigned moderator can act on it.
        report.excerpt = report.reason = ""
    return {"ok": True}


async def task_event(session, task, actor, kind):
    """Call before the task transaction commits, with the messaging gate held."""
    key = f"task:{task.id}"
    c = await session.scalar(select(Conversation).where(Conversation.unique_key == key))
    if c is None:
        c = Conversation(
            kind="task", unique_key=key, title="", context_id=task.id, latest_seq=0, cursor=0
        )
        session.add(c)
        await session.flush()
        for uid in sorted({task.from_user_id, task.to_user_id}):
            session.add(Membership(conversation_id=c.id, user_id=uid, state="active"))
    emit(session, c, "task." + kind)
    if kind == "removed":
        c.closed = True
        c.unique_key = None

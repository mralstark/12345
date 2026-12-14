"""Training for active accounts and separate regional event invitations."""
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import and_, func, or_, select, text, update
from sqlalchemy.exc import IntegrityError, OperationalError

import config
from database.models import (
    BallAudit, BallParticipant, BureauMember, BureauRegion, CoordinatorRegion,
    Member, MEMBER_STATUS_LABELS, Region, User, ROLE_COORDINATOR, ROLE_FEDERAL,
    ROLE_LEADER, ROLE_SUPERUSER,
)
from utils.permissions import has_any_role, has_role
from utils.tz import iso_utc

def require_management_enabled():
    if not config.BALL_MANAGEMENT_ENABLED:
        raise HTTPException(403, "Управление участниками бала временно недоступно")


async def management_scope(session, user):
    if not config.BALL_MANAGEMENT_ENABLED:
        return [], False
    actor = await session.get(User, user.id)
    if actor is None or not actor.is_active:
        return [], False
    global_manager = has_any_role(actor, (ROLE_SUPERUSER, ROLE_FEDERAL))
    statement = select(Region.id).where(Region.is_active.is_(True))
    if not global_manager:
        assignments = [Region.id.in_(select(BureauRegion.region_id).join(
            BureauMember, BureauMember.id == BureauRegion.bureau_member_id,
        ).where(BureauMember.user_id == actor.id))]
        if has_role(actor, ROLE_COORDINATOR):
            assignments.append(Region.id.in_(select(CoordinatorRegion.region_id).where(
                CoordinatorRegion.coordinator_user_id == actor.id)))
        if has_role(actor, ROLE_LEADER):
            assignments.append(Region.leader_user_id == actor.id)
        statement = statement.where(or_(*assignments))
    ids = list((await session.scalars(statement.order_by(Region.id))).all())
    return ids, global_manager or bool(ids)


def active_account_query():
    return select(User, Member, Region).join(Member, Member.id == User.member_id).join(
        Region, Region.id == Member.region_id,
    ).where(User.is_active.is_(True), Member.is_active.is_(True), Region.is_active.is_(True))


async def _course_access(session, user, *, lock=False):
    # A staff account may have no member card. When a card exists it must
    # still belong to an active member and region. No invitation is created.
    # The optional invitation version only invalidates old media links.
    query = (
        select(
            func.coalesce(BallParticipant.id, 0).label("id"),
            func.coalesce(BallParticipant.revision, 0).label("revision"),
            BallParticipant.invited,
        )
        .select_from(User)
        .outerjoin(Member, Member.id == User.member_id)
        .outerjoin(Region, Region.id == Member.region_id)
        .outerjoin(BallParticipant, BallParticipant.user_id == User.id)
        .where(
            User.id == user.id, User.is_active.is_(True),
            or_(User.member_id.is_(None), and_(Member.is_active.is_(True), Region.is_active.is_(True))),
        )
    )
    if lock:
        # Serialize first writes even for a user with no invitation or progress.
        query = query.with_for_update(of=User, key_share=True)
    return (await session.execute(query)).one_or_none()


async def require_course_access(session, user, *, lock=False):
    grant = await _course_access(session, user, lock=lock)
    if grant is None:
        raise HTTPException(404, "Раздел недоступен")
    return grant


async def invitation_summary(session, user):
    _, manager = await management_scope(session, user)
    access = await _course_access(session, user)
    if not manager and access is None:
        return None
    return {"invited": bool(access and access.invited), "can_manage": manager,
            "can_view_course": access is not None}


async def preparation(session, user):
    await require_course_access(session, user)
    return {"title": "Подготовка к балу"}


async def require_manager(session, user):
    require_management_enabled()
    ids, manager = await management_scope(session, user)
    if not manager:
        raise HTTPException(403, "Действие недоступно")
    return ids


async def load_target(session, user, user_id, *, lock=False):
    ids = await require_manager(session, user)
    statement = active_account_query().where(User.id == user_id, Member.region_id.in_(ids))
    if lock:
        # NO KEY UPDATE serializes changes for this account while allowing FK
        # key-share checks when two authorized managers invite one another.
        statement = statement.with_for_update(of=[User, Member], key_share=True)
    target = (await session.execute(statement)).first()
    if target is None:
        raise HTTPException(404, "Участник недоступен")
    return target


def invitation_dict(row):
    return {"invited": bool(row and row.invited), "revision": row.revision if row else 0,
            "invited_at": iso_utc(row.invited_at) if row else None,
            "revoked_at": iso_utc(row.revoked_at) if row else None}


async def overview(session, user, region_id, query, status, offset, limit):
    ids = await require_manager(session, user)
    if region_id is not None and region_id not in ids:
        raise HTTPException(403, "Регион недоступен")
    selected = [region_id] if region_id is not None else ids
    rows = (await session.execute(active_account_query().add_columns(BallParticipant).outerjoin(
        BallParticipant, BallParticipant.user_id == User.id,
    ).where(Member.region_id.in_(selected)))).all()
    invited_count = sum(bool(grant and grant.invited) for _, _, _, grant in rows)
    needle = query.strip().casefold()
    items = []
    for account, member, region, grant in rows:
        invited = bool(grant and grant.invited)
        if status == "invited" and not invited or status == "available" and invited:
            continue
        if needle and needle not in account.full_name.casefold():
            continue
        items.append({"user_id": account.id, "full_name": account.full_name,
                      "region_id": region.id, "region_name": region.name,
                      "status_label": MEMBER_STATUS_LABELS.get(member.status, member.status),
                      **invitation_dict(grant)})
    items.sort(key=lambda row: (row["full_name"].casefold(), row["user_id"]))
    regions = list((await session.scalars(select(Region).where(Region.id.in_(ids)))).all())
    regions.sort(key=lambda row: row.name.casefold())
    return {"items": items[offset:offset + limit], "total": len(items),
            "has_more": offset + limit < len(items),
            "counts": {"invited": invited_count, "available": len(rows) - invited_count},
            "regions": [{"id": row.id, "name": row.name} for row in regions]}


async def set_invitation(session, user, user_id, invited, revision):
    # Fail before reserving a SQLite writer or reading any participant data.
    require_management_enabled()
    # Reserve SQLite's writer before any reads. PostgreSQL locks the account
    # and member, including when this is their first invitation.
    if session.get_bind().dialect.name == "sqlite":
        try:
            await session.execute(text("BEGIN IMMEDIATE"))
        except OperationalError:
            await session.rollback()
            raise HTTPException(409, "Список изменяется. Обновите его и повторите действие") from None
    await load_target(session, user, user_id, lock=True)
    row = await session.scalar(select(BallParticipant).where(BallParticipant.user_id == user_id).with_for_update())
    current = invitation_dict(row)
    if current["revision"] != revision:
        if current["invited"] == invited and current["revision"] == revision + 1:
            return current
        raise HTTPException(409, "Приглашение уже изменилось. Список будет обновлён")
    if current["invited"] == invited:
        return current
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    values = {"invited": invited, "revision": revision + 1,
              "updated_by_user_id": user.id, "updated_at": now,
              "invited_at": now if invited else row.invited_at,
              "revoked_at": None if invited else now}
    if row is None:
        row = BallParticipant(user_id=user_id, **values)
        session.add(row)
    else:
        result = await session.execute(update(BallParticipant).execution_options(synchronize_session=False).where(
            BallParticipant.id == row.id, BallParticipant.revision == revision,
        ).values(**values))
        if result.rowcount != 1:
            await session.rollback()
            raise HTTPException(409, "Приглашение уже изменилось. Обновите список")
    session.add(BallAudit(actor_user_id=user.id, participant_user_id=user_id,
                          action="invited" if invited else "revoked"))
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        raise HTTPException(409, "Приглашение уже изменилось. Обновите список") from None
    await session.refresh(row)
    return invitation_dict(row)


async def history(session, user, user_id, offset):
    await load_target(session, user, user_id)
    rows = (await session.execute(select(BallAudit, User.full_name).outerjoin(
        User, User.id == BallAudit.actor_user_id,
    ).where(BallAudit.participant_user_id == user_id).order_by(
        BallAudit.id.desc(),
    ).offset(offset).limit(51))).all()
    return {"items": [{"action": entry.action, "actor": name or "Руководитель",
                       "at": iso_utc(entry.created_at)} for entry, name in rows[:50]],
            "has_more": len(rows) > 50}

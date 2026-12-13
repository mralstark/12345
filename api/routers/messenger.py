"""Authenticated cabinet conversations. Commit commands before acknowledging them."""

import asyncio
from datetime import date, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy.ext.asyncio import AsyncSession

import config
from api.auth import get_current_user, get_db
from api.messenger_access import messenger_actor
from api.messenger_route import MessengerRoute
from api.rate_limit import SlidingWindowLimiter
from database.models import User
from services import messaging as msg
from services import messenger_media as media
from services.messenger_notifications import claim_inapp, inbox_summary
from services import messenger_presence as presence
from services.messaging.access import access, missing
from database.messaging_models import MessagingConversation, MessagingMessage
from sqlalchemy import select

router = APIRouter(prefix="/messenger", tags=["messenger"], route_class=MessengerRoute)
Actor = Annotated[User, Depends(messenger_actor)]
Db = Annotated[AsyncSession, Depends(get_db)]
Positive = Annotated[int, Field(gt=0)]
Cursor = Annotated[int, Field(ge=0)]
PageLimit = Annotated[int, Query(ge=1, le=100)]
MessageText = Annotated[str, StringConstraints(strip_whitespace=True, max_length=config.MESSENGER_TEXT_LIMIT)]
limits = SlidingWindowLimiter(max_keys=10000)


def limit_action(user: User, name: str, limit: int, window: int = 60) -> None:
    retry = limits.check(name, user.id, limit, window)
    if retry:
        raise HTTPException(
            429, "Подождите немного и повторите", headers={"Retry-After": str(retry)}
        )


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CreateRoom(Input):
    kind: Literal["direct", "group", "task", "region", "cell", "announcements"]
    title: str = Field("", max_length=120)
    user_id: Positive | None = None
    member_ids: list[Positive] = Field(default_factory=list, max_length=64)
    context_id: Positive | None = None
    share_history: bool = False
    invite_code: str | None = Field(None, min_length=16, max_length=128)


class SendMessage(Input):
    client_message_id: str = Field(min_length=8, max_length=80, pattern=r"^[a-zA-Z0-9._:-]+$")
    text: MessageText = ""
    reply_to_id: Positive | None = None
    attachment_ids: list[Annotated[str, Field(max_length=64)]] = Field(
        default_factory=list, max_length=5
    )
    mention_ids: list[Positive] = Field(default_factory=list, max_length=32)
    linked_news_id: Positive | None = None


class EditMessage(Input):
    text: MessageText
    version: Positive


class Revision(Input):
    version: Positive


class Member(Input):
    user_id: Positive


class Read(Input):
    cursor: Cursor


class Report(Input):
    reason: str = Field(min_length=1, max_length=1000)


class Preferences(Input):
    pinned: bool | None = None
    archived: bool | None = None
    hidden: bool | None = None
    notify_mode: Literal["all", "mentions", "off"] | None = None
    sound: bool | None = None
    preview: bool | None = None
    list_preview: bool | None = None
    notification_preview: bool | None = None
    quiet_from: Annotated[int, Field(ge=0, le=23)] | None = None
    quiet_to: Annotated[int, Field(ge=0, le=23)] | None = None
    title: str | None = Field(None, min_length=1, max_length=120)
    share_history: bool | None = None


async def commit(session, action, cid=None):
    result = await action
    await session.commit()
    if cid is not None:
        presence.wake(cid)
    return result if result is not None else {"ok": True}


@router.get("/capabilities")
async def capabilities(actor: Actor):
    return media.capabilities()


@router.get("/contacts")
async def contacts(actor: Actor, session: Db, q: Annotated[str, Query(max_length=120)] = ""):
    limit_action(actor, "contacts", 40)
    return {"items": await msg.contacts(session, actor, q=q)}


@router.get("/contexts")
async def contexts(actor: Actor, session: Db):
    return {"items": await msg.contexts(session, actor)}


class ContactSettings(Input):
    allow_requests: bool


@router.get("/contact-settings")
async def contact_settings(actor: Actor, session: Db):
    return await msg.contact_settings(session, actor)


@router.patch("/contact-settings")
async def contact_update(body: ContactSettings, actor: Actor, session: Db):
    return await commit(
        session, msg.contact_settings(session, actor, allow_requests=body.allow_requests)
    )


@router.post("/invite-code")
async def personal_code(actor: Actor, session: Db):
    limit_action(actor, "personal-invite", 5)
    return await commit(session, msg.invite_code(session, actor))


@router.get("/blocks")
async def blocked(actor: Actor, session: Db):
    return {"items": await msg.blocked(session, actor)}


@router.get("/conversations")
async def conversations(actor: Actor, session: Db, archived: bool = False):
    return {"items": await msg.rooms(session, actor, archived=archived)}


@router.get("/summary")
async def summary(actor: Actor, session: Db):
    return await inbox_summary(session, actor)


@router.post("/notifications/claim")
async def notification_claim(actor: Actor, session: Db):
    return await commit(session, claim_inapp(session, actor))


@router.post("/conversations")
async def create_room(body: CreateRoom, actor: Actor, session: Db):
    limit_action(actor, "new-conversation", 20)
    invited = list(dict.fromkeys(([body.user_id] if body.user_id else []) + body.member_ids))
    return await commit(
        session,
        msg.create_room(
            session,
            actor,
            kind=body.kind,
            title=body.title,
            user_ids=invited,
            context_id=body.context_id,
            share_history=body.share_history,
            invite_code=body.invite_code,
        ),
    )


@router.get("/conversations/{cid}")
async def room(cid: Positive, actor: Actor, session: Db):
    return await msg.room(session, actor, cid)


@router.get("/conversations/{cid}/members")
async def members(cid: Positive, actor: Actor, session: Db):
    return {"items": await msg.members(session, actor, cid)}


@router.post("/conversations/{cid}/members")
async def invite(cid: Positive, body: Member, actor: Actor, session: Db):
    limit_action(actor, "invite", 12)
    return await commit(
        session, msg.membership(session, actor, cid, "invite", user_id=body.user_id)
    )


@router.delete("/conversations/{cid}/members/{uid}")
async def remove(cid: Positive, uid: Positive, actor: Actor, session: Db):
    return await commit(session, msg.membership(session, actor, cid, "remove", user_id=uid))


@router.post("/conversations/{cid}/members/{uid}/transfer")
async def transfer_ownership(cid: Positive, uid: Positive, actor: Actor, session: Db):
    return await commit(session, msg.membership(session, actor, cid, "transfer", user_id=uid), cid)


@router.put("/conversations/{cid}/members/{uid}/admin")
@router.delete("/conversations/{cid}/members/{uid}/admin")
async def admin(cid: Positive, uid: Positive, request: Request, actor: Actor, session: Db):
    action = "promote" if request.method == "PUT" else "demote"
    return await commit(session, msg.membership(session, actor, cid, action, user_id=uid))


@router.post("/conversations/{cid}/accept")
async def accept(cid: Positive, actor: Actor, session: Db):
    return await commit(session, msg.membership(session, actor, cid, "accept"))


@router.post("/conversations/{cid}/decline")
async def decline(cid: Positive, actor: Actor, session: Db):
    return await commit(session, msg.membership(session, actor, cid, "decline"))


@router.post("/conversations/{cid}/leave")
async def leave(cid: Positive, actor: Actor, session: Db):
    return await commit(session, msg.membership(session, actor, cid, "leave"))


@router.patch("/conversations/{cid}/preferences")
async def preferences(cid: Positive, body: Preferences, actor: Actor, session: Db):
    options = body.model_dump(exclude_unset=True)
    if any(v is None and k not in {"quiet_from", "quiet_to"} for k, v in options.items()):
        raise HTTPException(422, "Проверьте настройки уведомлений")
    return await commit(session, msg.preferences(session, actor, cid, **options))


@router.get("/conversations/{cid}/messages")
async def history(
    cid: Positive,
    actor: Actor,
    session: Db,
    before: Positive | None = None,
    after: Cursor | None = None,
    around: Positive | None = None,
    limit: PageLimit = 40,
    start_unread: bool = False,
):
    if sum(value is not None for value in (before, after, around)) + start_unread > 1:
        raise HTTPException(422, "Укажите только одну позицию истории")
    return await msg.history(
        session, actor, cid, before=before, after=after, around=around, limit=limit,
        start_unread=start_unread,
    )


@router.post("/conversations/{cid}/messages")
async def send(cid: Positive, body: SendMessage, actor: Actor, session: Db):
    limit_action(actor, "send", 45)
    return await commit(session, msg.send(session, actor, cid, **body.model_dump()), cid)


@router.get("/conversations/{cid}/receipts/{client_message_id}")
async def receipt(cid: Positive, client_message_id: str, actor: Actor, session: Db):
    _, member = await access(session, actor, cid)
    row = (
        await session.execute(
            select(
                MessagingMessage.id,
                MessagingMessage.seq,
                MessagingMessage.version,
                MessagingMessage.deleted_at,
            ).where(
                MessagingMessage.author_id == actor.id,
                MessagingMessage.conversation_id == cid,
                MessagingMessage.seq >= member.since_seq,
                MessagingMessage.client_message_id == client_message_id,
            )
        )
    ).one_or_none()
    if row is None:
        raise missing()
    return {
        "id": row.id,
        "seq": row.seq,
        "version": row.version,
        "deleted": row.deleted_at is not None,
    }


@router.patch("/conversations/{cid}/messages/{mid}")
async def edit(cid: Positive, mid: Positive, body: EditMessage, actor: Actor, session: Db):
    return await commit(
        session, msg.change_message(session, actor, cid, mid, "edit", **body.model_dump()), cid
    )


@router.delete("/conversations/{cid}/messages/{mid}")
async def delete_message(cid: Positive, mid: Positive, body: Revision, actor: Actor, session: Db):
    return await commit(
        session, msg.change_message(session, actor, cid, mid, "delete", version=body.version), cid
    )


@router.put("/conversations/{cid}/messages/{mid}/reactions/{emoji}")
@router.delete("/conversations/{cid}/messages/{mid}/reactions/{emoji}")
async def reaction(
    cid: Positive, mid: Positive, emoji: str, request: Request, actor: Actor, session: Db
):
    if len(emoji) > 16:
        raise HTTPException(422, "Выберите доступную реакцию")
    return await commit(
        session,
        msg.change_message(
            session, actor, cid, mid, "react", emoji=emoji, enabled=request.method == "PUT"
        ),
    )


@router.put("/conversations/{cid}/messages/{mid}/pin")
@router.delete("/conversations/{cid}/messages/{mid}/pin")
async def pin(cid: Positive, mid: Positive, request: Request, actor: Actor, session: Db):
    return await commit(
        session,
        msg.change_message(session, actor, cid, mid, "pin", enabled=request.method == "PUT"),
    )


@router.post("/conversations/{cid}/messages/{mid}/report")
async def report(cid: Positive, mid: Positive, body: Report, actor: Actor, session: Db):
    limit_action(actor, "report", 10)
    return await commit(session, msg.report(session, actor, cid, mid, reason=body.reason))


@router.post("/conversations/{cid}/read")
async def read(cid: Positive, body: Read, actor: Actor, session: Db):
    return await commit(session, msg.read(session, actor, cid, body.cursor))


@router.post("/conversations/{cid}/delivered")
async def delivered(cid: Positive, body: Read, actor: Actor, session: Db):
    return await commit(session, msg.delivered(session, actor, cid, body.cursor))


@router.get("/reports")
async def reports(actor: Actor, session: Db):
    return {"items": await msg.complaints(session, actor)}


@router.post("/reports/{rid}/resolve")
async def resolve(rid: Positive, actor: Actor, session: Db):
    return await commit(session, msg.resolve_report(session, actor, rid))


class Presence(Input):
    typing: bool = False


@router.post("/conversations/{cid}/presence")
async def presence_update(cid: Positive, body: Presence, actor: Actor, session: Db):
    limit_action(actor, "presence", 30)
    await access(session, actor, cid)
    presence.touch(cid, actor.id, body.typing)
    return {"ok": True}


@router.get("/conversations/{cid}/presence")
async def presence_list(cid: Positive, actor: Actor, session: Db):
    return {"items": await presence.peers(session, actor, cid)}


@router.get("/conversations/{cid}/events")
async def events(
    cid: Positive,
    request: Request,
    actor: Actor,
    session: Db,
    after: Cursor = 0,
    limit: PageLimit = 80,
    wait: Annotated[int, Query(ge=0, le=12)] = 0,
):
    if not wait:
        return await msg.events(session, actor, cid, after=after, limit=limit)
    # Register first to avoid losing the wake-up between the DB read and the wait.
    with presence.watch(cid, actor.id) as signal:
        result = await msg.events(session, actor, cid, after=after, limit=limit)
        if result.get("events") or result.get("reset"):
            return result
        await session.commit()  # release the connection during the bounded wait
        request.state.poll_wait_seconds = wait
        deadline = asyncio.get_running_loop().time() + wait
        while (remaining := deadline - asyncio.get_running_loop().time()) > 0:
            try:
                await asyncio.wait_for(signal.wait(), timeout=min(remaining, 0.8))
                break
            except TimeoutError:
                if remaining <= 0.8:
                    break
            # Other processes commit to the same journal. Check one indexed scalar,
            # then release the DB connection before waiting for the next wake-up.
            cursor = await session.scalar(
                select(MessagingConversation.cursor).where(MessagingConversation.id == cid)
            )
            await session.commit()
            if cursor != after:
                break
        # A cookie may have been revoked or initData may have expired while waiting.
        current = await get_current_user(request, request.headers.get("authorization", ""))
        await messenger_actor(request, current, actor.id)
        return await msg.events(session, current, cid, after=after, limit=limit)


class RoomGrants(Input):
    ids: Annotated[list[Positive], Field(min_length=1, max_length=50)]


@router.post("/conversations/check-access")
async def check_room_grants(body: RoomGrants, actor: Actor, session: Db):
    return {"ids": await msg.readable_rooms(session, actor, body.ids)}


@router.get("/search/authors")
async def search_authors(
    actor: Actor, session: Db, conversation_id: Positive | None = None,
    after: Cursor = 0, limit: PageLimit = 50,
):
    limit_action(actor, "search-authors", 40)
    return await msg.search_authors(session, actor, conversation_id, after, limit)


@router.get("/conversations/{cid}/day")
async def first_message_of_day(cid: Positive, start: datetime, end: datetime, actor: Actor, session: Db):
    return {"message_id": await msg.first_message_of_day(session, actor, cid, start, end)}


@router.get("/search")
async def search(
    actor: Actor,
    session: Db,
    q: Annotated[str, Query(max_length=200)] = "",
    conversation_id: Positive | None = None,
    author_id: Positive | None = None,
    from_date: date | datetime | None = None,
    to_date: date | datetime | None = None,
    has_file: bool = False,
    before: Positive | None = None,
    limit: PageLimit = 30,
):
    limit_action(actor, "search", 20)
    return await msg.search(
        session,
        actor,
        q=q,
        conversation_id=conversation_id,
        author_id=author_id,
        start=from_date,
        end=to_date,
        files=has_file,
        before=before,
        limit=limit,
    )


@router.put("/blocks/{uid}")
@router.delete("/blocks/{uid}")
async def block(uid: Positive, request: Request, actor: Actor, session: Db):
    return await commit(session, msg.block(session, actor, uid, enabled=request.method == "PUT"))


@router.post("/conversations/{cid}/attachments")
async def upload(
    cid: Positive,
    request: Request,
    actor: Actor,
    session: Db,
    kind: Literal["file", "image", "voice"] = "file",
    filename: Annotated[str, Header(alias="X-Upload-Name", max_length=1400)] = "",
):
    limit_action(actor, "upload", 12)
    return await media.upload(session, actor, cid, request, kind, filename)


@router.get("/conversations/{cid}/attachments/{aid}")
async def download(cid: Positive, aid: str, actor: Actor, session: Db, request: Request):
    return await media.download(session, actor, cid, aid, request.headers.get("range"))


@router.delete("/conversations/{cid}/attachments/{aid}")
async def cancel_upload(cid: Positive, aid: str, actor: Actor, session: Db):
    return await media.cancel(session, actor, cid, aid)

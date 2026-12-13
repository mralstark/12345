"""Cross-account grants and durable receipts against real transactional SQLite sessions."""

import pytest
from sqlalchemy import func, select, text

from database.db import async_session, engine
from database.encryption_state import PRE_MESSAGING_HASH, ensure_encryption_ready, write_state
from database.messaging_models import (
    MessagingAttachment as Attachment,
    MessagingMessage as Message,
    MessagingOutbox as Outbox,
)
from scripts.migrate_messaging import migrate, rollback_inventory
from services import messaging as msg
from services.messaging.access import now
from services.tasks import change_status, create_task, delete_task


async def test_migration_initializes_empty_base_and_defers_incomplete_legacy_schema(
    tmp_path, monkeypatch
):
    from sqlalchemy import inspect
    from sqlalchemy.ext.asyncio import create_async_engine
    from scripts import migrate_messaging

    for mode in ("empty", "legacy"):
        local = create_async_engine(
            f"sqlite+aiosqlite:///{(tmp_path / (mode + '.sqlite')).as_posix()}"
        )
        monkeypatch.setattr(migrate_messaging, "engine", local)
        try:
            if mode == "legacy":
                async with local.begin() as conn:
                    await conn.exec_driver_sql("CREATE TABLE users (id INTEGER PRIMARY KEY)")
                    await conn.exec_driver_sql("INSERT INTO users VALUES (27)")
            await migrate_messaging.migrate(structure_only=True)
            if mode == "empty":
                await migrate_messaging.migrate()
                async with local.begin() as conn:
                    await ensure_encryption_ready(conn)
                    tables = await conn.run_sync(lambda sync: inspect(sync).get_table_names())
                    assert {"users", "messaging_messages"} <= set(tables)
            else:
                with pytest.raises(RuntimeError, match="preceding"):
                    await migrate_messaging.migrate()
                async with local.begin() as conn:
                    assert await conn.scalar(text("SELECT id FROM users")) == 27
        finally:
            await local.dispose()


async def test_moderation_and_expired_cursor_show_only_intended_material(session, world):
    from datetime import timedelta
    from sqlalchemy import update
    from services.messaging.messages import prune_events

    a, b = world["leader_moscow"], world["coordinator"]
    admin = world["superuser"]
    cid = await direct(session, a, b)
    m = await msg.send(session, a, cid, "safe-report", "Спорный учебный фрагмент")
    await msg.send(session, a, cid, "never-report", "Посторонний материал")
    await msg.change_message(session, b, cid, m["id"], "pin", enabled=True)
    await session.commit()
    assert (await msg.history(session, b, cid))["items"][0]["pinned"]
    rid = (await msg.report(session, b, cid, m["id"], reason="Просьба рассмотреть"))["id"]
    await session.commit()
    with pytest.raises(msg.MessagingError):
        await msg.complaints(session, b)
    rows = await msg.complaints(session, admin)
    assert len(rows) == 1 and rows[0]["excerpt"] == "Спорный учебный фрагмент"
    with pytest.raises(msg.MessagingError):
        await msg.history(session, admin, cid)
    await msg.resolve_report(session, admin, rid)
    await session.commit()
    assert await msg.complaints(session, admin) == []
    await session.execute(
        update(Outbox)
        .where(Outbox.conversation_id == cid)
        .values(created_at=now() - timedelta(days=8))
    )
    assert await prune_events(session) > 0
    await session.commit()
    reset = await msg.events(session, b, cid, after=1)
    assert reset["reset"] and reset["cursor"] > 1 and not reset["events"]


async def test_removal_of_account_and_region_transfer_preserve_scoped_history(session, world):
    from database.models import User

    leader = world["leader_moscow"]
    region = world["moscow"]
    room = await msg.create_room(session, leader, "region", context_id=region.id)
    await msg.send(session, leader, room["id"], "old", "Ранняя история")
    await session.commit()
    region.leader_user_id = None
    await session.commit()
    region.leader_user_id = leader.id
    await session.commit()
    with pytest.raises(msg.MessagingError):
        await msg.history(session, leader, room["id"])
    await msg.create_room(session, leader, "region", context_id=region.id)
    assert (await msg.history(session, leader, room["id"]))["items"] == []
    removable = User(full_name="Снимаемый автор", role="participant")
    session.add(removable)
    await session.flush()
    code = (await msg.invite_code(session, removable))["code"]
    private = await msg.create_room(session, leader, "direct", invite_code=code)
    await msg.membership(session, removable, private["id"], "accept")
    await msg.send(session, removable, private["id"], "author", "Сохранённая подлинная запись")
    await session.commit()
    await session.delete(removable)
    await session.commit()
    with pytest.raises(msg.MessagingError):
        await msg.history(session, leader, private["id"])
    assert await session.scalar(
        select(Message.id).where(Message.client_message_id == "author", Message.author_id.is_(None))
    )


async def test_addressed_invitation_cannot_read_until_accepted_and_cannot_replay(session, world):
    a, b = world["leader_moscow"], world["leader_tula"]
    assert b.id not in {person["id"] for person in await msg.contacts(session, a)}
    with pytest.raises(msg.MessagingError):
        await msg.create_room(session, a, "direct", user_ids=[b.id])
    await msg.contact_settings(session, b, allow_requests=False)
    with pytest.raises(msg.MessagingError):
        await msg.invite_code(session, b)
    await msg.contact_settings(session, b, allow_requests=True)
    code = (await msg.invite_code(session, b))["code"]
    invitation = await msg.create_room(session, a, "direct", invite_code=code)
    await session.commit()
    with pytest.raises(msg.MessagingError):
        await msg.create_room(session, a, "direct", invite_code=code)
    with pytest.raises(msg.MessagingError):
        await msg.send(session, a, invitation["id"], "premature", "До принятия")
    await msg.membership(session, b, invitation["id"], "accept")
    await session.commit()
    sent = await msg.send(session, b, invitation["id"], "accepted", "Теперь доступно")
    await session.commit()
    assert (await msg.history(session, a, invitation["id"]))["items"][0]["id"] == sent["id"]


async def test_exclusion_cleans_all_private_person_references(session, world):
    from database import messaging_models as models
    from database.models import Member, User
    from services.admin_actions import exclude_member

    other = world["leader_moscow"]
    member = Member(full_name="Учебный участник", region_id=world["moscow"].id)
    session.add(member)
    await session.flush()
    user = User(member_id=member.id, full_name=member.full_name, role="participant")
    session.add(user)
    await session.flush()
    uid, mid = user.id, member.id
    group = await msg.create_room(session, user, "group", title="Учебная группа")
    sent = await msg.send(session, user, group["id"], "exclude-record", "Общая запись")
    message_id = sent["id"]
    await msg.invite_code(session, user)
    await msg.contact_settings(session, user, allow_requests=True)
    uploaded = Attachment(
        id="exclude-example",
        conversation_id=group["id"],
        uploader_id=uid,
        message_id=message_id,
        filename="учебный.txt",
        kind="file",
        size_bytes=1,
        mime_type="text/plain",
        storage_key="messaging/exclude-example",
        created_at=now(),
    )
    report = models.MessagingReport(
        reporter_id=uid,
        reviewer_id=uid,
        message_id=message_id,
        reason="Учебная проверка",
        excerpt="Общая запись",
        created_at=now(),
    )
    session.add_all(
        [
            uploaded,
            report,
            models.MessagingReaction(message_id=message_id, user_id=uid, emoji="👍"),
            models.MessagingMention(message_id=message_id, user_id=uid),
            models.MessagingBlock(owner_id=uid, user_id=other.id),
            models.MessagingBlock(owner_id=other.id, user_id=uid),
            models.MessagingDelivery(
                message_id=message_id, user_id=uid, channel="telegram", available_at=now()
            ),
            models.MessagingRequestLog(user_id=uid, category="contact", created_at=now()),
        ]
    )
    await session.commit()
    report_id = report.id
    private_refs = [
        models.MessagingMembership.user_id,
        models.MessagingReaction.user_id,
        models.MessagingMention.user_id,
        models.MessagingBlock.owner_id,
        models.MessagingBlock.user_id,
        models.MessagingContactCode.user_id,
        models.MessagingContactPreference.user_id,
        models.MessagingDelivery.user_id,
        models.MessagingRequestLog.user_id,
    ]
    for column in private_refs:
        assert await session.scalar(select(func.count()).where(column == uid))

    await exclude_member(session, mid)
    session.expire_all()
    for column in private_refs:
        assert await session.scalar(select(func.count()).where(column == uid)) == 0
    saved = await session.get(Message, message_id)
    assert saved.author_id is None and saved.body == "Общая запись"
    saved_file = await session.get(Attachment, "exclude-example")
    assert saved_file.uploader_id is None and saved_file.message_id == message_id
    saved_report = await session.get(models.MessagingReport, report_id)
    assert saved_report.reporter_id is None and saved_report.reviewer_id is None


async def test_announcement_only_points_to_published_source_and_expires_with_source(session, world):
    from database.models import NewsPost

    author, other = world["leader_moscow"], world["leader_tula"]
    p = NewsPost(text="Учебная новость", author_user_id=author.id, publication_state="published")
    session.add(p)
    await session.flush()
    c = await msg.create_room(session, other, "announcements", context_id=p.id)
    assert not c["can_write"]
    with pytest.raises(msg.MessagingError):
        await msg.send(session, other, c["id"], "fake", "", linked_news_id=p.id)
    await msg.create_room(session, author, "announcements", context_id=p.id)
    sent = await msg.send(session, author, c["id"], "publication", "", linked_news_id=p.id)
    await session.commit()
    assert sent["linked_news_id"] == p.id and not sent["text"]
    with pytest.raises(msg.MessagingError):
        await msg.send(session, author, c["id"], "another", "", linked_news_id=p.id)
    assert (await msg.history(session, other, c["id"]))["items"][0]["linked_news_id"] == p.id
    late = world["coordinator"]
    await msg.create_room(session, late, "announcements", context_id=p.id)
    assert (await msg.history(session, late, c["id"]))["items"][0]["id"] == sent["id"]
    p.publication_state = "draft"
    await session.commit()
    with pytest.raises(msg.MessagingError):
        await msg.history(session, other, c["id"])


async def direct(session, a, b):
    room = await msg.create_room(session, a, "direct", user_ids=[b.id])
    assert room["awaiting_acceptance"] and not room["can_write"]
    await session.commit()
    assert (await msg.room(session, b, room["id"]))["state"] == "pending"
    with pytest.raises(msg.MessagingError, match="принять"):
        await msg.history(session, b, room["id"])
    await msg.membership(session, b, room["id"], "accept")
    await session.commit()
    return room["id"]


@pytest.mark.parametrize("share_history", [False, True])
async def test_acceptance_never_implies_delivery_or_read_of_prior_messages(session, world, share_history):
    author, guest = world["leader_moscow"], world["coordinator"]
    group = await msg.create_room(
        session, author, "group", "Обсуждение", [guest.id], share_history=share_history
    )
    cid = group["id"]
    prior = await msg.send(session, author, cid, "prior", "До вступления")
    await msg.membership(session, guest, cid, "accept")
    await session.commit()
    before = await msg.room(session, guest, cid)
    assert before["unread"] == int(share_history)
    assert before["read_cursor"] == before["delivered_cursor"] == (
        0 if share_history else prior["seq"]
    )

    async def states():
        return [row["delivery"] for row in (await msg.history(session, author, cid))["items"]]

    assert await states() == ["sent"]
    later = await msg.send(session, author, cid, "after", "После вступления")
    page = await msg.history(session, guest, cid, start_unread=True)
    assert page["first_unread"] == (prior["seq"] if share_history else later["seq"])
    assert await states() == ["sent", "sent"]
    await msg.delivered(session, guest, cid, later["seq"])
    await session.commit()
    assert await states() == ["delivered" if share_history else "sent", "delivered"]
    await msg.read(session, guest, cid, later["seq"])
    await session.commit()
    assert await states() == ["read" if share_history else "sent", "read"]


async def test_first_unread_uses_reader_position_across_devices(session, world):
    a, b = world["leader_moscow"], world["coordinator"]
    cid = await direct(session, a, b)
    await msg.send(session, b, cid, "own", "Своя реплика")
    deleted = await msg.send(session, a, cid, "deleted", "Удалённый вопрос")
    await msg.change_message(session, a, cid, deleted["id"], "delete", version=1)
    for i in range(60):
        await msg.send(session, a, cid, f"batch-{i}", f"Вопрос {i + 1}")
    await session.commit()
    page = await msg.history(session, b, cid, start_unread=True)
    assert page["items"][0]["text"] == "Вопрос 1"
    assert page["first_unread"] == page["items"][0]["seq"]
    assert page["next_after"] and len(page["items"]) == 40
    assert (await msg.room(session, b, cid))["unread"] == 60
    await msg.read(session, b, cid, page["items"][4]["seq"])
    await session.commit()
    async with async_session() as other_device:
        page = await msg.history(other_device, b, cid, start_unread=True)
        assert page["items"][0]["text"] == "Вопрос 6"
        assert (await msg.room(other_device, b, cid))["unread"] == 55


async def test_preview_migration_preserves_existing_choices_and_is_repeatable(session, world):
    a, b = world["leader_moscow"], world["coordinator"]
    cid = await direct(session, a, b)
    await msg.preferences(session, a, cid, preview=True)
    await session.commit()
    async with engine.begin() as conn:
        await write_state(conn)
        await conn.execute(text("ALTER TABLE messaging_memberships DROP COLUMN preview_only"))
    await migrate(structure_only=True)
    await migrate()
    async with async_session() as fresh:
        for actor, choice in ((a, True), (b, False)):
            room = await msg.room(fresh, actor, cid)
            assert room["list_preview"] is room["notification_preview"] is choice


async def test_dm_receipt_survives_edit_delete_and_different_connection(session, world):
    a, b = world["leader_moscow"], world["coordinator"]
    cid = await direct(session, a, b)
    sent = await msg.send(session, a, cid, "once", "Исходный текст")
    await session.commit()
    await msg.change_message(
        session, a, cid, sent["id"], "edit", text="Исправленный текст", version=1
    )
    await session.commit()
    async with async_session() as fresh:
        replay = await msg.send(fresh, a, cid, "once", "Исходный текст")
        assert replay["text"] == "Исправленный текст" and replay["version"] == 2
        with pytest.raises(msg.MessagingError) as err:
            await msg.send(fresh, a, cid, "once", "Другое")
        assert err.value.status_code == 409
    deleted = await msg.change_message(session, a, cid, sent["id"], "delete", version=2)
    await session.commit()
    assert deleted["deleted"]
    replay = await msg.send(session, a, cid, "once", "Исходный текст")
    assert replay["deleted"] and not replay["text"]
    assert not (await msg.search(session, b, q="Исходный"))["items"]
    assert await session.scalar(select(func.count()).select_from(Message)) == 1
    assert (await msg.events(session, b, cid, after=2))["cursor"] >= 5
    with pytest.raises(msg.MessagingError):
        await msg.history(session, world["superuser"], cid)
    await msg.block(session, b, a.id)
    await session.commit()
    with pytest.raises(msg.MessagingError):
        await msg.send(session, a, cid, "once", "Исходный текст")
    assert not await msg.rooms(session, a)


async def test_group_join_floor_file_reply_visibility_and_impersonation(session, world):
    owner, guest = world["leader_moscow"], world["coordinator"]
    room = await msg.create_room(session, owner, "group", "Редакция", [guest.id])
    cid = room["id"]
    session.add(
        Attachment(
            id="test-f",
            conversation_id=cid,
            uploader_id=owner.id,
            filename="План.pdf",
            kind="document",
            size_bytes=7,
            mime_type="application/pdf",
            storage_key="messaging/demo",
            created_at=now(),
        )
    )
    await session.flush()
    prior = await msg.send(session, owner, cid, "doc", "закрытая часть", attachment_ids=["test-f"])
    await session.commit()
    await msg.membership(session, guest, cid, "accept")
    await session.commit()
    public = await msg.send(
        session,
        owner,
        cid,
        "next",
        "После вступления",
        reply_to_id=prior["id"],
        mention_ids=[guest.id],
    )
    await session.commit()
    page = await msg.history(session, guest, cid)
    assert [r["text"] for r in page["items"]] == ["После вступления"]
    assert (await msg.room(session, guest, cid))["last_preview"] == ""
    await msg.preferences(session, guest, cid, preview=True)
    assert (await msg.room(session, guest, cid))["last_preview"] == "После вступления"
    assert page["items"][0]["reply"] is None
    with pytest.raises(msg.MessagingError):
        await msg.visible_message(session, guest, cid, prior["id"])
    assert not (await msg.search(session, guest, "закрытая"))["items"]
    await msg.change_message(session, guest, cid, public["id"], "react", emoji="👍")
    await msg.change_message(session, guest, cid, public["id"], "react", emoji="👍")
    await session.commit()
    assert (await msg.history(session, owner, cid))["items"][-1]["reactions"][0]["count"] == 1
    await msg.read(session, guest, cid, public["seq"])
    assert (await msg.read(session, guest, cid, 0))["read_cursor"] == public["seq"]
    await session.commit()
    guest._impersonated_by = world["superuser"]
    with pytest.raises(msg.MessagingError) as err:
        await msg.search(session, guest, "После")
    assert err.value.status_code == 403
    del guest._impersonated_by
    await msg.membership(session, owner, cid, "remove", guest.id)
    await session.commit()
    with pytest.raises(msg.MessagingError):
        await msg.events(session, guest, cid)
    assert not (await msg.search(session, guest, "После"))["items"]


async def test_scope_and_task_lifecycle(session, world):
    assigned, author = world["leader_moscow"], world["coordinator"]
    assert world["leader_tula"].id not in {r["id"] for r in await msg.contacts(session, assigned)}
    regional = await msg.create_room(session, assigned, "region", context_id=world["moscow"].id)
    with pytest.raises(msg.MessagingError):
        await msg.create_room(
            session, world["leader_tula"], "region", context_id=world["moscow"].id
        )
    task = await create_task(session, author, assigned.id, "Проверить программу")
    room = await msg.create_room(session, assigned, "task", context_id=task.id)
    await msg.send(session, assigned, room["id"], "study", "Готовлю")
    await session.commit()
    await change_status(session, task, assigned, "review")
    await change_status(session, task, author, "in_progress", review_note="Уточните место")
    assert task.review_note == "Уточните место"
    await change_status(session, task, assigned, "review")
    await change_status(session, task, author, "done")
    assert (await msg.room(session, assigned, room["id"]))["task"]["status"] == "done"
    assert (
        await session.scalar(
            select(func.count())
            .select_from(Outbox)
            .where(Outbox.conversation_id == room["id"], Outbox.kind == "task.review")
        )
        == 2
    )
    await delete_task(session, task, author)
    assert not [r for r in await msg.rooms(session, assigned) if r["id"] == room["id"]]
    with pytest.raises(msg.MessagingError):
        await msg.history(session, assigned, room["id"])
    assert await session.scalar(select(func.count()).select_from(Message)) == 1
    world["moscow"].leader_user_id = None
    await session.commit()
    with pytest.raises(msg.MessagingError):
        await msg.history(session, assigned, regional["id"])


async def test_encrypted_inventory_reenrollment_preserves_data_and_refuses_plaintext(
    session, world
):
    actor = world["leader_moscow"]
    c = await msg.create_room(session, actor, "group", title="Закрытая группа")
    await msg.send(session, actor, c["id"], "origin", "Приватная запись")
    await session.commit()
    async with engine.begin() as conn:
        await write_state(conn)
        raw = (await conn.execute(text("SELECT body,request_digest FROM messaging_messages"))).one()
        assert raw.body.startswith("bdb1:") and raw.request_digest.startswith("bdb1:")
    await rollback_inventory()
    await rollback_inventory()
    await migrate()
    await migrate()
    assert (await msg.history(session, actor, c["id"]))["items"][0]["text"] == "Приватная запись"
    async with engine.begin() as conn:
        await conn.execute(
            text("UPDATE data_encryption_state SET schema_hash=:old"), {"old": PRE_MESSAGING_HASH}
        )
        await conn.execute(text("UPDATE messaging_messages SET body='synthetic invalid value'"))
        from utils.data_crypto import DataEncryptionError

        with pytest.raises(DataEncryptionError):
            await ensure_encryption_ready(conn)
        assert (
            await conn.scalar(text("SELECT schema_hash FROM data_encryption_state"))
            == PRE_MESSAGING_HASH
        )

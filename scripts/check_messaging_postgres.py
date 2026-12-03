"""Run via scripts.preview_postgres: real independent transactions, ordering, and encrypted search."""

import argparse
import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path
from time import perf_counter
import tracemalloc

from sqlalchemy import func, insert, select, text

from database.db import async_session, check_database_encryption, engine, init_db
from database.messaging_models import (
    MessagingAttachment as Attachment,
    MessagingConversation as Conversation,
    MessagingMembership as Membership,
    MessagingMessage as Message,
)
from database.models import CoordinatorRegion, Region, User
from services import messaging as msg
from services.messaging.access import now


def require_cluster():
    if (
        engine.dialect.name != "postgresql"
        or engine.url.host != "127.0.0.1"
        or engine.url.database != "cabinet_rebuild_test"
        or os.getenv("APP_ENV") != "test"
        or not os.getenv("CABINET_TEST_PG_WORK")
    ):
        raise RuntimeError("Run only inside the disposable scripts.preview_postgres cluster")


async def restart_retry():
    require_cluster()
    async with async_session() as db:
        owner = (await db.scalars(select(User).where(User.role == "leader"))).one()
        conversation = (
            await db.scalars(select(Conversation).where(Conversation.kind == "direct"))
        ).one()
        replay = await msg.send(db, owner, conversation.id, "duplicate", "Один результат")
        assert replay["deleted"] and not replay["text"]
        try:
            await msg.send(db, owner, conversation.id, "duplicate", "Другой результат")
        except msg.MessagingError as e:
            assert e.status_code == 409
        else:
            raise AssertionError("A restarted sender accepted a different payload")
        assert (
            await db.scalar(
                select(func.count())
                .select_from(Message)
                .where(
                    Message.conversation_id == conversation.id,
                    Message.client_message_id == "duplicate",
                )
            )
            == 1
        )
    await engine.dispose()


async def run():
    require_cluster()
    await init_db()
    await check_database_encryption()
    async with async_session() as session:
        server = await session.scalar(text("SHOW server_version"))
        if await session.scalar(select(func.count()).select_from(User)):
            raise RuntimeError("Use a new empty preview database")
        owner = User(full_name="Тестовый руководитель", role="leader")
        peer = User(full_name="Тестовый координатор", role="coordinator")
        session.add_all([owner, peer])
        await session.flush()
        region = Region(name="Учебный регион", leader_user_id=owner.id)
        session.add(region)
        await session.flush()
        session.add(CoordinatorRegion(region_id=region.id, coordinator_user_id=peer.id))
        await session.commit()

    async def open_dm(actor, other):
        async with async_session() as db:
            room = await msg.create_room(db, actor, "direct", user_ids=[other.id])
            await db.commit()
            return room["id"]

    result = await asyncio.gather(open_dm(owner, peer), open_dm(peer, owner))
    assert result[0] == result[1]
    direct = result[0]
    async with async_session() as db:
        grant = await db.scalar(
            select(Membership).where(
                Membership.conversation_id == direct, Membership.state == "pending"
            )
        )
        await msg.membership(db, owner if grant.user_id == owner.id else peer, direct, "accept")
        await db.commit()
        group = await msg.create_room(db, owner, "group", "Временная группа", [peer.id])
        group_id = group["id"]
        await msg.membership(db, peer, group_id, "accept")
        await db.commit()

    async def independent_send(actor, room_id, key, body):
        async with async_session() as db:
            result = await msg.send(db, actor, room_id, key, body)
            await db.commit()
            return result

    async with async_session() as early:
        first = await msg.send(early, owner, direct, "first", "Первая")
        later = asyncio.create_task(independent_send(peer, direct, "second", "Вторая"))
        await asyncio.sleep(0.2)
        assert not later.done(), "A later transaction crossed an uncommitted order reservation"
        await early.commit()
        second = await asyncio.wait_for(later, 6)
    assert second["seq"] == first["seq"] + 1
    same = await asyncio.gather(
        *(independent_send(owner, direct, "duplicate", "Один результат") for _ in range(4))
    )
    assert len({r["id"] for r in same}) == 1
    saved = perf_counter()
    async with async_session() as revoke:
        await msg.membership(revoke, owner, group_id, "remove", peer.id)
        waiting = asyncio.create_task(
            independent_send(peer, group_id, "blocked", "Не должно сохраниться")
        )
        await asyncio.sleep(0.2)
        assert not waiting.done()
        await revoke.commit()
        try:
            await asyncio.wait_for(waiting, 6)
        except msg.MessagingError as e:
            assert e.status_code == 404
        else:
            raise AssertionError("A send survived a committed membership revocation")
    async with async_session() as db:
        sync = await msg.events(db, owner, direct, after=0)
        assert [evt["message_id"] for evt in sync["events"] if evt["kind"] == "message"] == [
            first["id"],
            second["id"],
            same[0]["id"],
        ]
        for i in range(98):
            c = Conversation(kind="group", title=f"Группа {i:03d}", latest_seq=0, cursor=0)
            db.add(c)
            await db.flush()
            db.add(Membership(conversation_id=c.id, user_id=owner.id, role="owner"))
        start = now()
        target = await db.get(Conversation, group_id)
        for block in range(0, 10000, 500):
            rows = []
            for j in range(block + 1, block + 501):
                content = (
                    "Первая страница очень давней переписки" if j == 1 else f"Учебная запись {j}"
                )
                rows.append(
                    dict(
                        conversation_id=group_id,
                        seq=j,
                        author_id=owner.id,
                        client_message_id=f"fixture-{j}",
                        request_digest="synthetic receipt",
                        body=None if j % 111 == 0 else content,
                        created_at=start,
                        edited_at=start if j % 171 == 0 else None,
                        deleted_at=start if j % 111 == 0 else None,
                    )
                )
            await db.execute(insert(Message), rows)
        latest = await db.scalar(
            select(Message.id).where(Message.conversation_id == group_id, Message.seq == 10000)
        )
        db.add(
            Attachment(
                id="test-img",
                conversation_id=group_id,
                message_id=latest,
                uploader_id=owner.id,
                storage_key="messaging/testonly",
                kind="image",
                filename="Учебное.png",
                mime_type="image/png",
                size_bytes=120,
                created_at=start,
            )
        )
        target.latest_seq = 10000
        await db.commit()
    async with async_session() as db:
        timings = {}

        async def measured(key, action):
            begin = perf_counter()
            value = await action
            timings[key] = round((perf_counter() - begin) * 1000, 1)
            return value

        room_list = await measured("inbox_ms", msg.rooms(db, owner))
        assert len(room_list) == 100
        page = await measured("latest_40_ms", msg.history(db, owner, group_id))
        assert len(page["items"]) == 40
        result = await measured(
            "history_search_ms", msg.search(db, owner, "очень давней", conversation_id=group_id)
        )
        assert len(result["items"]) == 1 and result["items"][0]["seq"] == 1
        assert not (await msg.search(db, peer, "очень давней"))["items"]
        files = await msg.search(db, owner, conversation_id=group_id, files=True)
        assert len(files["items"]) == 1 and files["items"][0]["attachments"][0]["id"] == "test-img"
        await measured("sync_ms", msg.events(db, owner, direct, after=0))
        tracemalloc.start()
        await msg.search(db, owner, "Ненайденная строка", conversation_id=group_id)
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        await msg.change_message(
            db, owner, direct, same[0]["id"], "edit", text="Текст уточнён", version=1
        )
        await msg.change_message(db, owner, direct, same[0]["id"], "delete", version=2)
        await db.commit()
    await engine.dispose()
    await asyncio.sleep(max(0, 31 - (perf_counter() - saved)))
    subprocess.run(
        [sys.executable, "-B", "-m", "scripts.check_messaging_postgres", "--retry-child"],
        check=True,
    )
    return {
        "postgresql": server,
        "database": engine.url.database,
        "rooms": 100,
        "messages_in_group": 10000,
        "concurrent_dm_and_retry": True,
        "retry_after_seconds": round(perf_counter() - saved, 1),
        "restart_returned_tombstone_and_rejected_conflict": True,
        "delayed_commit_order": True,
        "revocation_before_send": True,
        "search_peak_python_mib": round(peak / 1048576, 2),
        "timings": timings,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--retry-child", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.retry_child:
        asyncio.run(restart_retry())
        sys.exit(0)
    output = json.dumps(asyncio.run(run()), ensure_ascii=False, indent=2)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(output + "\n", encoding="utf-8")
    print(output)

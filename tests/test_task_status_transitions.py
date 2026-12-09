import asyncio
from unittest.mock import AsyncMock

import pytest

import config
from database.db import async_session
from database.models import Task
from services.tasks import change_status
from tests.conftest import login
from utils.access import AccessDenied


async def test_task_status_retries_and_stale_tabs_follow_review_workflow(client, session, world, monkeypatch):
    author = world["coordinator"]
    assignee = world["leader_moscow"]
    task = Task(from_user_id=author.id, to_user_id=assignee.id, title="Учебное поручение")
    session.add(task)
    await session.commit()
    path = f"/api/tasks/{task.id}/status"
    notices = AsyncMock()
    monkeypatch.setattr("services.tasks.notify_telegram", notices)

    login(assignee)
    assert (await client.get("/api/tasks/entry/" + str(task.id))).json()["item"]["status"] == "new"
    submitted = await client.post(path, json={"status": "review"})
    submitted_again = await client.post(path, json={"status": "review"})
    assert submitted.status_code == submitted_again.status_code == 200
    assert submitted.json()["submitted_at"] == submitted_again.json()["submitted_at"]
    assert (await client.post(path, json={"status": "in_progress"})).status_code == 403
    assert notices.await_count == 1

    login(author)
    accepted = await client.post(path, json={"status": "done"})
    accepted_again = await client.post(path, json={"status": "done"})
    assert accepted.status_code == accepted_again.status_code == 200
    assert accepted.json()["reviewed_at"] == accepted_again.json()["reviewed_at"]

    login(assignee)
    for stale_status in ("in_progress", "review"):
        assert (await client.post(path, json={"status": stale_status})).status_code == 403
    assert (await client.get("/api/tasks/entry/" + str(task.id))).json()["item"]["status"] == "done"
    assert notices.await_count == 2

    login(author)
    reopened = await client.post(path, json={"status": "in_progress", "review_note": "Уточните место"})
    assert reopened.status_code == 200
    assert reopened.json()["review_note"] == "Уточните место"
    login(assignee)
    assert (await client.post(path, json={"status": "review"})).status_code == 200
    assert notices.await_count == 4


async def test_legacy_self_assigned_task_can_be_closed_and_reopened(client, session, world):
    owner = world["leader_moscow"]
    task = Task(from_user_id=owner.id, to_user_id=owner.id, title="Старая задача себе")
    session.add(task)
    await session.commit()
    login(owner)

    path = f"/api/tasks/{task.id}/status"
    for status in ("done", "in_progress", "done"):
        response = await client.post(path, json={"status": status})
        assert response.status_code == 200
        assert response.json()["status"] == status


async def test_task_status_reads_fresh_state_and_serializes_without_messenger(session, world, monkeypatch):
    monkeypatch.setattr(config, "MESSENGER_ENABLED", False)
    notices = AsyncMock()
    monkeypatch.setattr("services.tasks.notify_telegram", notices)
    author = world["coordinator"]
    assignee = world["leader_moscow"]
    task = Task(from_user_id=author.id, to_user_id=assignee.id, title="Проверка двух вкладок")
    session.add(task)
    await session.commit()

    ready = asyncio.Event()
    reads = 0

    async def submit():
        nonlocal reads
        async with async_session() as local:
            snapshot = await local.get(Task, task.id)
            assert snapshot.status == "new"
            reads += 1
            if reads == 2:
                ready.set()
            await asyncio.wait_for(ready.wait(), timeout=10)
            result = await change_status(local, snapshot, assignee, "review")
            return result.submitted_at

    first, second = await asyncio.gather(submit(), submit())
    assert first is not None and first == second
    assert notices.await_count == 1

    async with async_session() as stale, async_session() as approving:
        old_snapshot = await stale.get(Task, task.id)
        assert old_snapshot.status == "review"
        current = await approving.get(Task, task.id)
        await change_status(approving, current, author, "done")
        with pytest.raises(AccessDenied):
            await change_status(stale, old_snapshot, assignee, "review")
        assert old_snapshot.status == "done"
    assert notices.await_count == 2

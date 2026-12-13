from datetime import timedelta

from database.models import Event, EventTask, EventTaskAssignee, Member, Task
from tests.conftest import login
from utils.tz import now, today


async def test_deadline_order_and_calendar_use_all_authorized_tasks(client, session, world):
    owner, author = world["leader_moscow"], world["federal"]
    day = today()
    member = Member(region_id=world["moscow"].id, full_name="Исполнитель поручения")
    event = Event(region_id=world["moscow"].id, title="Собрание", date=day)
    session.add_all([member, event])
    await session.flush()
    owner.member_id = member.id
    old = Task(from_user_id=author.id, to_user_id=owner.id, title="Старое поручение", deadline=day)
    event_task = EventTask(event_id=event.id, title="Задача мероприятия", due_date=day - timedelta(days=1))
    session.add_all([old, event_task])
    await session.flush()
    session.add(EventTaskAssignee(task_id=event_task.id, member_id=member.id))
    later = [Task(from_user_id=author.id, to_user_id=owner.id, title=f"Позже {i}",
                  deadline=day + timedelta(days=7)) for i in range(200)]
    no_due = Task(from_user_id=author.id, to_user_id=owner.id, title="Без срока")
    done = Task(from_user_id=author.id, to_user_id=owner.id, title="Завершено", status="done", deadline=day)
    unrelated = Task(from_user_id=author.id, to_user_id=world["leader_tula"].id, title="Чужая задача", deadline=day)
    session.add_all([*later, no_due, done, unrelated])
    await session.commit()
    login(owner)
    params = {"personal": True, "order": "deadline"}
    first = (await client.get("/api/tasks", params=params)).json()
    last = (await client.get("/api/tasks", params={**params, **first["next_page"]})).json()
    assert len(first["items"]) == 200 and last["next_page"] is None
    assert [row["id"] for row in first["items"] + last["items"]] == [
        f"event-{event_task.id}", old.id, *(item.id for item in reversed(later)), no_due.id, done.id,
    ]
    await session.delete(later[-1])
    await session.commit()
    repeated = (await client.get("/api/tasks", params={**params, **first["next_page"]})).json()
    assert [row["id"] for row in repeated["items"]] == [row["id"] for row in last["items"]]
    window = {"start_date": day - timedelta(days=1), "end_date": day}
    calendar = (await client.get("/api/tasks", params={"personal": True, **window})).json()
    assert [row["id"] for row in calendar["items"]] == [f"event-{event_task.id}", old.id]
    assert calendar["next_page"] is None
    assert (await client.get("/api/tasks", params={"start_date": day})).status_code == 422
    assert (await client.get("/api/tasks", params={**window, "end_date": day + timedelta(days=42)})).status_code == 422
    login(author)
    outbox = {"cabinet": "management", "box": "outbox", "region_id": world["moscow"].id}
    calendar = (await client.get("/api/tasks", params={**outbox, **window})).json()
    assert [row["id"] for row in calendar["items"]] == [old.id]
    login(world["leader_tula"])
    assert (await client.get("/api/tasks", params={**outbox, **window})).status_code == 403


async def test_section_visit_migration_preserves_existing_reads_and_can_run_twice(monkeypatch):
    from sqlalchemy import text
    from sqlalchemy.ext.asyncio import create_async_engine
    from scripts import migrate_task_section_seen
    legacy = create_async_engine("sqlite+aiosqlite:///:memory:")
    monkeypatch.setattr(migrate_task_section_seen, "engine", legacy)
    try:
        async with legacy.begin() as conn:
            for table in ("tasks", "event_task_assignees"):
                await conn.execute(text(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY, is_read BOOLEAN)"))
                await conn.execute(text(f"INSERT INTO {table} VALUES (1, TRUE)"))
        await migrate_task_section_seen.migrate()
        await migrate_task_section_seen.migrate()
        async with legacy.connect() as conn:
            assert (await conn.execute(text("SELECT is_read, section_seen, review_section_seen FROM tasks"))).one() == (1,0,0)
            assert (await conn.execute(text("SELECT is_read, section_seen FROM event_task_assignees"))).one() == (1,0)
    finally:
        await legacy.dispose()


async def test_visiting_inbox_keeps_18_other_cards_unread_and_next_arrival_counts(client, session, world):
    owner, author = world["leader_moscow"], world["federal"]
    session.add_all([Task(from_user_id=author.id, to_user_id=owner.id, title=f"Задача {n}") for n in range(19)])
    await session.commit()
    login(owner)
    rows = (await client.get("/api/tasks")).json()["items"]
    assert len(rows) == 19 and all(row["is_new_arrival"] and row["is_unread"] for row in rows)
    receipt = {"box": "inbox", "items": [{"id": str(row["id"])} for row in rows]}
    assert (await client.post("/api/tasks/visit", json=receipt)).status_code == 200
    assert (await client.get("/api/me")).json()["counters"]["new_tasks"] == 0
    await client.post("/api/tasks/seen", json={"box": "inbox", "items": receipt["items"][:1]})
    rows = (await client.get("/api/tasks")).json()["items"]
    assert sum(r["is_unread"] for r in rows) == 18 and not any(r["is_new_arrival"] for r in rows)
    session.add(Task(from_user_id=author.id, to_user_id=owner.id, title="Двадцатая задача"))
    await session.commit()
    await client.post("/api/tasks/visit", json=receipt)
    assert (await client.get("/api/me")).json()["counters"]["new_tasks"] == 1


async def test_overdue_tasks_seen_without_completing_and_new_task_stays_unread(client, session, world):
    author, owner = world['federal'], world['leader_moscow']
    old = Task(from_user_id=author.id, to_user_id=owner.id, title='Просрочено', deadline=today()-timedelta(days=5))
    session.add(old)
    await session.commit()
    login(owner)
    listed = (await client.get('/api/tasks')).json()['items']
    assert listed[0]['is_unread']
    new = Task(from_user_id=author.id, to_user_id=owner.id, title='Добавлена после просмотра')
    session.add(new)
    await session.commit()
    assert (await client.post('/api/tasks/seen', json={'items': [{'id': str(old.id)}]})).status_code == 200
    listed = {t['id']: t for t in (await client.get('/api/tasks')).json()['items']}
    assert not listed[old.id]['is_unread'] and listed[old.id]['effective_status'] == 'overdue'
    assert listed[new.id]['is_unread']
    assert (await client.get('/api/me')).json()['counters']['new_tasks'] == 1
    await client.post('/api/tasks/seen', json={'items': [{'id': str(new.id)}]})
    assert (await client.get('/api/me')).json()['counters']['new_tasks'] == 0


async def test_old_unread_behind_200_completed_tasks_remains_accessible(client, session, world):
    owner, author = world["leader_moscow"], world["federal"]
    old = Task(from_user_id=author.id, to_user_id=owner.id, title="Старое поручение")
    session.add(old)
    await session.flush()
    session.add_all([Task(from_user_id=author.id, to_user_id=owner.id, title="Закрыто", status="done") for _ in range(200)])
    await session.commit()
    login(owner)
    first = (await client.get("/api/tasks")).json()
    assert len(first["items"]) == 200 and first["older_arrivals"] == [{"id":str(old.id), "submitted_at":None}]
    await client.post("/api/tasks/visit", json={"box":"inbox","items":first["older_arrivals"]})
    assert (await client.get("/api/me")).json()["counters"]["new_tasks"] == 0
    older = (await client.get("/api/tasks", params=first["next_page"])).json()
    assert len(older["items"]) == 1 and older["items"][0]["id"] == old.id
    assert older["items"][0]["is_unread"] and not older["items"][0]["is_new_arrival"] and not older["next_page"]


async def test_personal_work_queue_pages_only_unseen_assignments_and_event_tasks(client, session, world):
    author, owner = world["federal"], world["leader_moscow"]
    member = Member(region_id=world["moscow"].id, full_name="Получатель задания")
    event = Event(region_id=world["moscow"].id, title="Общее собрание", date=today())
    session.add_all([member, event])
    await session.flush()
    owner.member_id = member.id
    assignments = [Task(from_user_id=author.id, to_user_id=owner.id, title=f"Задание {i}") for i in range(201)]
    foreign = Task(from_user_id=author.id, to_user_id=world["leader_tula"].id, title="Другому исполнителю")
    event_task = EventTask(event_id=event.id, title="Подготовить помещение", due_date=today())
    old_event_task = EventTask(event_id=event.id, title="Уведомление уже видели", due_date=today())
    session.add_all([*assignments, event_task, old_event_task])
    await session.flush()
    session.add_all([
        EventTaskAssignee(task_id=event_task.id, member_id=member.id),
        EventTaskAssignee(task_id=old_event_task.id, member_id=member.id, section_seen=True),
        Task(from_user_id=author.id, to_user_id=owner.id, title="Уже в разделе", section_seen=True),
        Task(from_user_id=author.id, to_user_id=owner.id, title="Закрыто", status="done"),
        foreign,
    ])
    await session.commit()
    login(owner)
    params = {"box": "inbox", "personal": "true", "arrivals_only": "true"}
    first = (await client.get("/api/tasks", params=params)).json()
    assert first["next_page"]
    second = (await client.get("/api/tasks", params={**params, **first["next_page"]})).json()
    rows = first["items"] + second["items"]
    assert not second["next_page"]
    assert all(row["is_new_arrival"] for row in rows)
    expected = {str(t.id) for t in assignments} | {f"event-{event_task.id}"}
    assert {str(row["id"]) for row in rows} == expected and len(rows) == len(expected)
    assert (await client.post("/api/tasks/visit", json={"box": "inbox", "items": [{"id": i} for i in expected]})).is_success
    assert not (await client.get("/api/tasks", params=params)).json()["items"]
    own_ids = [str(assignments[0].id), f"event-{event_task.id}"]
    snapshot = await client.get("/api/tasks/queue-page", params={
        "box": "inbox", "personal": "true", "ids": [*own_ids, str(foreign.id)],
    })
    assert snapshot.is_success
    refreshed = snapshot.json()["items"]
    assert {str(row["id"]) for row in refreshed} == set(own_ids)
    assert all(not row["is_new_arrival"] for row in refreshed)


async def test_management_work_queue_contains_only_authors_unseen_submissions(client, session, world):
    author, owner = world["federal"], world["leader_moscow"]
    review = Task(from_user_id=author.id, to_user_id=owner.id, title="Новая сдача",
                  status="review", submitted_at=now().replace(tzinfo=None))
    session.add_all([
        review,
        Task(from_user_id=author.id, to_user_id=owner.id, title="В работе", status="in_progress"),
        Task(from_user_id=author.id, to_user_id=owner.id, title="Посещённый раздел", status="review", review_section_seen=True),
        Task(from_user_id=owner.id, to_user_id=author.id, title="Чужой отправитель", status="review"),
    ])
    await session.commit()
    login(author)
    params = {"box": "outbox", "cabinet": "management", "arrivals_only": "true"}
    page = (await client.get("/api/tasks", params=params)).json()
    assert [row["id"] for row in page["items"]] == [review.id]
    item = page["items"][0]
    assert item["is_new_arrival"] and not page["next_page"]
    receipt = {"box": "outbox", "items": [{"id": str(review.id), "submitted_at": item["submitted_at"]}]}
    assert (await client.post("/api/tasks/visit", json=receipt)).is_success
    assert not (await client.get("/api/tasks", params=params)).json()["items"]


async def test_review_view_is_separate_and_repeat_submission_not_lost(client, session, world):
    author, owner = world['federal'], world['leader_moscow']
    task = Task(from_user_id=author.id, to_user_id=owner.id, title='На проверке', status='review', submitted_at=now().replace(tzinfo=None))
    session.add(task)
    await session.commit()
    login(author)
    listed = (await client.get('/api/tasks?box=outbox')).json()['items'][0]
    assert listed['is_unread'] and (await client.get('/api/me')).json()['counters']['management_tasks'] == 1
    body = {'items': [{'id': str(task.id), 'submitted_at': listed['submitted_at']}]}
    await client.post('/api/tasks/visit', json={**body, 'box':'outbox'})
    assert (await client.get('/api/me')).json()['counters']['management_tasks'] == 0
    assert (await client.get('/api/tasks?box=outbox')).json()['items'][0]['is_unread']
    await client.post('/api/tasks/seen', json=body)
    assert (await client.get('/api/me')).json()['counters']['management_tasks'] == 0
    assert (await client.get('/api/tasks?box=outbox')).json()['items'][0]['status'] == 'review'
    await client.post(f'/api/tasks/{task.id}/status', json={'status': 'in_progress'})
    login(owner)
    await client.post(f'/api/tasks/{task.id}/status', json={'status': 'review'})
    login(author)
    await client.post('/api/tasks/visit', json={**body, 'box':'outbox'})
    await client.post('/api/tasks/seen', json=body)
    assert (await client.get('/api/me')).json()['counters']['management_tasks'] == 1
    await client.post(f'/api/tasks/{task.id}/read')
    assert (await client.get('/api/me')).json()['counters']['management_tasks'] == 0


async def test_legacy_review_can_be_seen_and_foreign_task_cannot(client, session, world):
    task = Task(from_user_id=world['federal'].id, to_user_id=world['leader_moscow'].id, title='Старый тест', status='review')
    session.add(task)
    await session.commit()
    login(world['leader_tula'])
    assert (await client.post('/api/tasks/seen', json={'items':[{'id':str(task.id)}]})).status_code == 403
    assert (await client.post(f'/api/tasks/{task.id}/read')).status_code == 403
    login(world['federal'])
    assert (await client.post('/api/tasks/seen', json={'items':[{'id':str(task.id)}]})).status_code == 200
    assert (await client.get('/api/me')).json()['counters']['management_tasks'] == 0


async def test_telegram_card_opened_before_resubmission_cannot_read_the_new_revision(session, world):
    from sqlalchemy import update
    from services.tasks import mark_read
    author = world["federal"]
    task = Task(from_user_id=author.id, to_user_id=world["leader_moscow"].id, title="Сдача",
                status="review", submitted_at=now().replace(tzinfo=None))
    session.add(task)
    await session.commit()
    first = task.submitted_at
    # Keep the same already-loaded ORM row used by the Telegram callback while its
    # SQL row receives a new submission. The old snapshot can no longer acknowledge it.
    await session.execute(update(Task).where(Task.id == task.id).values(submitted_at=first + timedelta(seconds=1))
                          .execution_options(synchronize_session=False))
    assert task.submitted_at == first
    await mark_read(session, task, author.id)
    await session.refresh(task)
    assert not task.review_is_read


async def test_ball_is_in_honor_branch():
    from api.routers.character import _quest_dict
    from database.models import Quest
    quest = Quest(id=1, title='Принять участие в балу / танцевальном вечере', emoji='💃', thresholds='1', rewards='')
    assert _quest_dict(quest, 0)['branch_id'] == 'honor'

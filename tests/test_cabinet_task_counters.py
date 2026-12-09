from datetime import date

from sqlalchemy import event as sqlalchemy_event

from database.db import engine
from database.models import Event, EventTask, EventTaskAssignee, Member, Task
from tests.conftest import login


async def test_me_counts_tasks_in_one_statement_and_respects_assignment_scope(client, session, world):
    leader = world["leader_moscow"]
    sender = world["coordinator"]
    other = world["leader_tula"]
    region = world["moscow"]
    member = Member(full_name="Учебный участник", region_id=region.id)
    event = Event(region_id=region.id, title="Учебное мероприятие", date=date(2026, 12, 15))
    session.add_all((member, event))
    await session.flush()

    def task(from_user, to_user, title, **fields):
        return Task(from_user_id=from_user.id, to_user_id=to_user.id, title=title, **fields)

    session.add_all([
        task(sender, leader, "Новое поручение"),
        task(sender, leader, "Прочитано", is_read=True),
        task(sender, leader, "Просмотрено в ящике", status="in_progress", section_seen=True),
        task(sender, leader, "Завершено", status="done"),
        task(leader, sender, "Новая проверка", status="review"),
        task(leader, sender, "Просмотренная проверка", status="review", review_section_seen=True),
        task(sender, other, "Поручение другого человека"),
    ])
    assigned = EventTask(event_id=event.id, title="Задача мероприятия", due_date=event.date)
    closed = EventTask(event_id=event.id, title="Завершённое дело", due_date=event.date, status="done")
    session.add_all((assigned, closed))
    await session.flush()
    session.add_all(EventTaskAssignee(task_id=row.id, member_id=member.id) for row in (assigned, closed))
    await session.commit()

    statements = []

    def count_tasks(_conn, _cursor, statement, _params, _context, _many):
        sql = " ".join(statement.lower().split())
        if sql.startswith("select") and ("from tasks" in sql or "from event_task_assignees" in sql):
            statements.append(sql)

    login(leader)

    async def counts():
        statements.clear()
        response = await client.get("/api/me")
        assert response.status_code == 200
        assert len(statements) == 1
        data = response.json()["counters"]
        return [data[name] for name in ("unseen_reviews", "new_tasks", "open_tasks", "management_tasks")]

    sqlalchemy_event.listen(engine.sync_engine, "before_cursor_execute", count_tasks)
    try:
        assert await counts() == [1, 1, 3, 2]
        assert "event_task_assignees" not in statements[0]
        leader.member_id = member.id
        await session.commit()
        assert await counts() == [1, 2, 3, 1]
        region.is_active = False
        await session.commit()
        assert await counts() == [1, 1, 3, 1]
        region.is_active = True
        await session.commit()
        assert await counts() == [1, 2, 3, 1]

        login(sender)
        assert await counts() == [0, 2, 2, 2]
        login(other)
        assert await counts() == [0, 1, 1, 1]
    finally:
        sqlalchemy_event.remove(engine.sync_engine, "before_cursor_execute", count_tasks)

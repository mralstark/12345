"""Names in a task do not require reading either participant's contacts."""

from sqlalchemy import event

from database.db import engine
from database.models import Task
from tests.conftest import login


async def test_task_list_and_card_fetch_only_other_people_names(client, session, world):
    reader = world["leader_moscow"]
    authors = [world["federal"], world["coordinator"]]
    tasks = [Task(from_user_id=author.id, to_user_id=reader.id, title="Проверка") for author in authors]
    session.add_all(tasks)
    await session.commit()
    login(reader)
    reads = []

    def observe(connection, cursor, statement, params, context, many):
        if statement.lstrip().upper().startswith("SELECT") and "FROM users" in statement:
            reads.append(statement)

    event.listen(engine.sync_engine, "before_cursor_execute", observe)
    try:
        page = await client.get("/api/tasks", params={"personal": True})
        card = await client.get(f"/api/tasks/entry/{tasks[0].id}")
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", observe)
    assert page.status_code == card.status_code == 200
    by_id = {item["id"]: item for item in page.json()["items"]}
    assert [by_id[task.id]["from_name"] for task in tasks] == [author.full_name for author in authors]
    assert all(item["to_name"] == reader.full_name for item in by_id.values())
    assert card.json()["item"]["from_name"] == authors[0].full_name
    assert card.json()["item"]["to_name"] == reader.full_name
    assert len(reads) == 2
    assert all("phone" not in stmt and "telegram_id" not in stmt for stmt in reads)

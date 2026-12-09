"""Add durable task creation receipts without rewriting existing tasks."""

import asyncio

from sqlalchemy import inspect, text

from database.db import engine
from database.models import TaskCreateReceipt


async def migrate() -> None:
    async with engine.begin() as connection:
        await connection.run_sync(lambda c: TaskCreateReceipt.__table__.create(c, checkfirst=True))
        columns = await connection.run_sync(lambda c: {col["name"] for col in inspect(c).get_columns("tasks")})
        if "create_request_ref" not in columns:
            await connection.execute(text(
                "ALTER TABLE tasks ADD COLUMN create_request_ref VARCHAR(64) "
                "REFERENCES task_create_receipts(request_ref)"
            ))
        await connection.execute(text(
            "CREATE UNIQUE INDEX IF NOT EXISTS ix_tasks_create_request_ref ON tasks(create_request_ref)"
        ))


if __name__ == "__main__":
    asyncio.run(migrate())

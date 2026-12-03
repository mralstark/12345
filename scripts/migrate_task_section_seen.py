"""Keep list visits separate from reading a task or reviewing a submission."""
import asyncio

from sqlalchemy import inspect, text

from database.db import engine


async def migrate():
    async with engine.begin() as conn:
        for table, columns in (("tasks", ("section_seen", "review_section_seen")),
                               ("event_task_assignees", ("section_seen",))):
            existing = await conn.run_sync(lambda sync: {c["name"] for c in inspect(sync).get_columns(table)})
            for column in columns:
                if column not in existing:
                    await conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {column} BOOLEAN NOT NULL DEFAULT FALSE"))


if __name__ == "__main__":
    asyncio.run(migrate())

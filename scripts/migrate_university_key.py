"""Populate Unicode catalogue keys without merging or renaming existing universities."""
import asyncio

from sqlalchemy import inspect, text

from database.db import engine
from utils.university_names import university_key


async def migrate() -> None:
    async with engine.begin() as conn:
        columns = await conn.run_sync(lambda c: {col["name"] for col in inspect(c).get_columns("universities")})
        if "name_key" not in columns:
            await conn.execute(text("ALTER TABLE universities ADD COLUMN name_key TEXT"))
        # PostgreSQL cannot build this index with an active streaming cursor
        # on the same table. Old rows still have a nullable key at this point.
        await conn.execute(text(
            "CREATE UNIQUE INDEX IF NOT EXISTS ix_universities_name_key ON universities(name_key)"
        ))
        # Recheck on re-upgrade: a previous version could also rename a record
        # while leaving its key untouched. Never choose between historical IDs.
        seen = set()
        changes = []
        async with conn.stream(text("SELECT id, name, name_key FROM universities ORDER BY id")) as rows:
            async for uid, name, stored in rows:
                key = university_key(name)
                if key in seen:
                    raise RuntimeError(
                        "В справочнике есть совпадающие нормализованные названия вузов. "
                        "Проверьте дубликаты перед обновлением. Связи не изменены."
                    )
                seen.add(key)
                if key != stored:
                    changes.append({"uid": uid, "key": key})
        if changes:
            # Release old values first, including historical swaps of names.
            await conn.execute(text("UPDATE universities SET name_key=NULL WHERE id=:uid"), changes)
            await conn.execute(text("UPDATE universities SET name_key=:key WHERE id=:uid"), changes)


if __name__ == "__main__":
    asyncio.run(migrate())

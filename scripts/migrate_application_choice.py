"""Preserve historical applications as unknown without inferring their choice."""
import asyncio

from sqlalchemy import inspect, text

from database.db import engine


async def migrate() -> None:
    async with engine.begin() as connection:
        columns = await connection.run_sync(
            lambda c: {col["name"] for col in inspect(c).get_columns("membership_applications")}
        )
        if "cell_choice" not in columns:
            await connection.execute(text("ALTER TABLE membership_applications ADD COLUMN cell_choice VARCHAR(8)"))


if __name__ == "__main__":
    asyncio.run(migrate())

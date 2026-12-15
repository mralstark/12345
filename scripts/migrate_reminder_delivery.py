"""Add cross-worker reminder reservations, preserving existing delivery markers."""
import asyncio

from database.db import engine
from database.models import ReminderDelivery


async def migrate() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(lambda db: ReminderDelivery.__table__.create(db, checkfirst=True))


if __name__ == "__main__":
    asyncio.run(migrate())

"""Support durable event creation retries without rewriting legacy events."""

import asyncio

from sqlalchemy import inspect, text

from database.db import engine
from database.models import EventCreateReceipt


async def migrate() -> None:
    async with engine.begin() as connection:
        await connection.run_sync(lambda c: EventCreateReceipt.__table__.create(c, checkfirst=True))
        columns = await connection.run_sync(lambda c: {col["name"] for col in inspect(c).get_columns("events")})
        if "create_request_ref" not in columns:
            await connection.execute(text(
                "ALTER TABLE events ADD COLUMN create_request_ref VARCHAR(64) "
                "REFERENCES event_create_receipts(request_ref)"
            ))
        await connection.execute(text(
            "CREATE UNIQUE INDEX IF NOT EXISTS ix_events_create_request_ref ON events(create_request_ref)"
        ))


if __name__ == "__main__":
    asyncio.run(migrate())

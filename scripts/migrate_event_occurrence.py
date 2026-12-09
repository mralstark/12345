"""Add stable occurrence keys without deleting existing events or their links."""
import asyncio

from sqlalchemy import String, case, cast, func, inspect, literal, select, text, update
from sqlalchemy.ext.asyncio import AsyncConnection

from database.db import engine
from database.models import Event


async def migrate_on_connection(connection: AsyncConnection) -> None:
    columns = await connection.run_sync(lambda conn: {
        column["name"] for column in inspect(conn).get_columns("events")
    })
    if "recurrence_occurrence_key" not in columns:
        await connection.execute(text("ALTER TABLE events ADD COLUMN recurrence_occurrence_key VARCHAR(32)"))

    # Old rows do not contain the original slot, so use their currently
    # recorded date. Keep the oldest ID for each observed slot and explicitly
    # mark other rows as historical duplicates without detaching their data.
    # A previous release may add NULL keys after rollback. An already claimed
    # scheduled key always wins when filling these rows on a future upgrade.
    events = Event.__table__
    if connection.dialect.name == "sqlite":
        iso_date = cast(events.c.date, String)
    else:
        iso_date = func.to_char(events.c.date, "YYYY-MM-DD")

    pending = select(
        events.c.id,
        events.c.recurrence_parent_id,
        iso_date.label("date_key"),
        func.row_number().over(
            partition_by=(events.c.recurrence_parent_id, events.c.date), order_by=events.c.id,
        ).label("position"),
    ).where(events.c.recurrence_parent_id.is_not(None), events.c.recurrence_occurrence_key.is_(None)).cte("pending")
    occupied = events.alias("occupied")
    slot_exists = select(1).where(
        occupied.c.recurrence_parent_id == pending.c.recurrence_parent_id,
        occupied.c.recurrence_occurrence_key == pending.c.date_key,
    ).exists()
    assigned = select(
        pending.c.id,
        case(
            ((pending.c.position == 1) & ~slot_exists, pending.c.date_key),
            else_=literal("legacy:").concat(cast(pending.c.id, String)),
        ).label("occurrence_key"),
    ).cte("assigned")
    await connection.execute(
        update(events).where(events.c.id == assigned.c.id)
        .values(recurrence_occurrence_key=assigned.c.occurrence_key)
    )
    await connection.execute(text(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_events_recurrence_occurrence "
        "ON events (recurrence_parent_id, recurrence_occurrence_key)"
    ))


async def migrate() -> None:
    async with engine.begin() as connection:
        await migrate_on_connection(connection)


if __name__ == "__main__":
    asyncio.run(migrate())

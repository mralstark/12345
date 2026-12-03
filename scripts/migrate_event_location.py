"""Add the nullable encrypted venue without rewriting existing events."""
import asyncio
import sys

from sqlalchemy import inspect, text

from database.db import engine


async def migrate() -> None:
    async with engine.begin() as connection:
        found = await connection.run_sync(
            lambda c: "location" in {column["name"] for column in inspect(c).get_columns("events")}
        )
        if not found:
            await connection.execute(text("ALTER TABLE events ADD COLUMN location TEXT"))


async def rollback_inventory() -> None:
    """With services stopped, prepare the retained data for the pre-location binary."""
    from database.encryption_state import PRE_LOCATION_SCHEMA_HASH, schema_hash, verify_event_locations
    from utils.data_crypto import DataEncryptionError, decrypt_bytes, keyring

    async with engine.begin() as connection:
        row = (await connection.execute(text(
            "SELECT key_id,schema_hash,canary FROM data_encryption_state WHERE id=1"
        ))).first()
        active, _ = keyring()
        if (not row or row.key_id != active or row.schema_hash not in (schema_hash(), PRE_LOCATION_SCHEMA_HASH)
                or decrypt_bytes(row.canary, "database-canary") != b"bratstvo-database-ready-v1"):
            raise DataEncryptionError("Cannot roll back an unknown database key or inventory")
        has_location = await connection.run_sync(
            lambda c: any(column["name"] == "location" for column in inspect(c).get_columns("events"))
        )
        if not has_location:
            if row.schema_hash == PRE_LOCATION_SCHEMA_HASH:
                return  # Deployment stopped before the additive DDL.
            raise DataEncryptionError("Event location column is missing")
        await verify_event_locations(connection)
        if row.schema_hash == schema_hash():
            changed = await connection.execute(text(
                "UPDATE data_encryption_state SET schema_hash=:previous WHERE id=1 AND schema_hash=:current"
            ), {"previous": PRE_LOCATION_SCHEMA_HASH, "current": row.schema_hash})
            if changed.rowcount != 1:
                raise DataEncryptionError("Database encryption inventory changed during rollback")


if __name__ == "__main__":
    asyncio.run(rollback_inventory() if sys.argv[1:] == ["--rollback-inventory"] else migrate())

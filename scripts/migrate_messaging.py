"""Add the private messaging schema. Inventory rollback preserves every chat and file."""

import argparse
import asyncio

from sqlalchemy import inspect, text

from database.db import engine
from database.encryption_state import (
    PRE_MESSAGING_HASH,
    ensure_encryption_ready,
    schema_hash,
    verify_messaging_fields,
)
from database.models import Base
from database.messaging_lifecycle import lifecycle_ready
from utils.data_crypto import DataEncryptionError, decrypt_bytes, keyring


def create_tables(conn, structure_only=False):
    if not inspect(conn).get_table_names():
        Base.metadata.create_all(conn)
        return
    if not lifecycle_ready(conn):
        if structure_only:
            # The common manifest runs legacy upgrades between this pass and final enrollment.
            return
        raise RuntimeError(
            "Complete the preceding user, cell and region migrations before messaging."
        )
    tables = [
        table for table in Base.metadata.tables.values() if table.name.startswith("messaging_")
    ]
    Base.metadata.create_all(conn, tables=tables, checkfirst=True)
    columns = inspect(conn).get_columns("messaging_memberships")
    if not any(column["name"] == "preview_only" for column in columns):
        # NULL keeps the previous all-or-nothing choice intact on existing accounts.
        conn.execute(text("ALTER TABLE messaging_memberships ADD COLUMN preview_only VARCHAR(12)"))


async def migrate(*, structure_only=False):
    async with engine.begin() as conn:
        await conn.run_sync(create_tables, structure_only)
        if not structure_only:
            await ensure_encryption_ready(conn)


async def rollback_inventory():
    async with engine.begin() as conn:
        row = (
            await conn.execute(
                text("SELECT key_id,schema_hash,canary FROM data_encryption_state WHERE id=1")
            )
        ).one()
        if (
            row.key_id != keyring()[0]
            or row.schema_hash not in {PRE_MESSAGING_HASH, schema_hash()}
            or decrypt_bytes(row.canary, "database-canary") != b"bratstvo-database-ready-v1"
        ):
            raise DataEncryptionError("Cannot roll back unknown encryption inventory")
        if row.schema_hash == PRE_MESSAGING_HASH:
            return
        await verify_messaging_fields(conn)
        changed = await conn.execute(
            text(
                "UPDATE data_encryption_state SET schema_hash=:old WHERE id=1 AND schema_hash=:new"
            ),
            {"old": PRE_MESSAGING_HASH, "new": schema_hash()},
        )
        if changed.rowcount != 1:
            raise DataEncryptionError("Inventory changed during rollback")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    args = parser.add_mutually_exclusive_group()
    args.add_argument("--structure-only", action="store_true")
    args.add_argument("--rollback-inventory", action="store_true")
    options = parser.parse_args()
    asyncio.run(
        rollback_inventory()
        if options.rollback_inventory
        else migrate(structure_only=options.structure_only)
    )

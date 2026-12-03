"""Enroll photo descriptions and financial corrections without rewriting existing records."""
import asyncio
import sys

from sqlalchemy import text

from database.db import check_database_encryption, engine
from database.encryption_state import PRE_NEWS_FINANCE_HASH, schema_hash, verify_news_finance_fields
from database.models import FinanceTransactionChange
from scripts.migrate_articles import migrate as migrate_articles
from utils.data_crypto import DataEncryptionError, decrypt_bytes, keyring


async def migrate():
    await migrate_articles()
    async with engine.begin() as conn:
        await conn.run_sync(lambda sync: FinanceTransactionChange.__table__.create(sync, checkfirst=True))
    await check_database_encryption()


async def rollback_inventory():
    """Keep both additive fields and all data when switching back to the previous binary."""
    async with engine.begin() as conn:
        row = (await conn.execute(text("SELECT key_id,schema_hash,canary FROM data_encryption_state WHERE id=1"))).one()
        if (row.key_id != keyring()[0] or row.schema_hash not in {PRE_NEWS_FINANCE_HASH,schema_hash()}
                or decrypt_bytes(row.canary, "database-canary") != b"bratstvo-database-ready-v1"):
            raise DataEncryptionError("Cannot roll back unknown encryption inventory")
        if row.schema_hash == PRE_NEWS_FINANCE_HASH:
            return
        await verify_news_finance_fields(conn)
        changed = await conn.execute(text("UPDATE data_encryption_state SET schema_hash=:old WHERE id=1 AND schema_hash=:new"),
                                     {"old":PRE_NEWS_FINANCE_HASH, "new":schema_hash()})
        if changed.rowcount != 1:
            raise DataEncryptionError("Inventory changed during rollback")


if __name__ == "__main__":
    asyncio.run(rollback_inventory() if sys.argv[1:] == ["--rollback-inventory"] else migrate())

"""Add the index used by region-scoped document pagination."""
import asyncio

from database.db import engine
from database.models import Document


async def migrate() -> None:
    index = next(index for index in Document.__table__.indexes if index.name == "ix_documents_region_created_id")
    async with engine.begin() as conn:
        await conn.run_sync(lambda sync_conn: index.create(sync_conn, checkfirst=True))


if __name__ == "__main__":
    asyncio.run(migrate())

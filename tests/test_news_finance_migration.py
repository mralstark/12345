import pytest
from sqlalchemy import select, text

from database.db import engine
from database.encryption_state import PRE_NEWS_FINANCE_HASH, ensure_encryption_ready, write_state
from database.models import NewsPhoto, NewsPost
from scripts.migrate_news_finance import migrate, rollback_inventory
from utils.data_crypto import DataEncryptionError


async def test_photo_description_survives_inventory_rollback(session, world):
    post = NewsPost(text="Объявление", author_user_id=world["leader_moscow"].id)
    session.add(post)
    await session.flush()
    session.add(NewsPhoto(post_id=post.id, stored_path="local", original_name="poster.png",
                          description="Встреча в пятницу в 18 часов"))
    await session.commit()
    async with engine.begin() as conn:
        await write_state(conn)
    await rollback_inventory()
    await rollback_inventory()
    await migrate()
    await migrate()
    assert await session.scalar(select(NewsPhoto.description)) == "Встреча в пятницу в 18 часов"


async def test_unverified_finance_history_is_not_enrolled(session, world):
    async with engine.begin() as conn:
        await write_state(conn)
        await conn.execute(text("UPDATE data_encryption_state SET schema_hash=:old"), {"old":PRE_NEWS_FINANCE_HASH})
        await conn.execute(text("INSERT INTO finance_transaction_changes (actor_id,revision,payload) VALUES (:id,1,:payload)"),
                           {"id":world["leader_moscow"].id, "payload":"test-only unencrypted value"})
        with pytest.raises(DataEncryptionError):
            await ensure_encryption_ready(conn)
        assert await conn.scalar(text("SELECT schema_hash FROM data_encryption_state")) == PRE_NEWS_FINANCE_HASH

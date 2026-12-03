from datetime import date

import pytest
from sqlalchemy import text

from database.db import engine
from database.encryption_state import PRE_LOCATION_SCHEMA_HASH, ensure_encryption_ready, schema_hash, write_state
from database.models import Event, FundingPlan
from scripts import migrate_event_location as migration
from utils.data_crypto import DataEncryptionError, decrypt_bytes, encrypt_bytes


async def test_venue_upgrade_and_rollback_preserve_a_populated_ledger(session, world):
    session.add(FundingPlan(month=date(2026, 11, 1), region_id=world["moscow"].id, amount=13500,
                            updated_by_id=world["leader_moscow"].id, note="Сохранённый план"))
    await session.commit()
    async with engine.begin() as conn:
        await write_state(conn)
        await conn.execute(text("UPDATE data_encryption_state SET schema_hash=:old"), {"old": PRE_LOCATION_SCHEMA_HASH})
        await conn.execute(text("ALTER TABLE events DROP COLUMN location"))
        old_plan = (await conn.execute(text("SELECT amount,note FROM funding_plans"))).one()
    await migration.rollback_inventory()  # The release could stop before its first DDL.
    await migration.migrate()
    await migration.migrate()
    async with engine.begin() as conn:
        await ensure_encryption_ready(conn)
    event = Event(region_id=world["moscow"].id, title="Встреча", date=date(2026, 11, 2), location="Актовый зал")
    session.add(event)
    await session.commit()
    await migration.rollback_inventory()
    await migration.rollback_inventory()
    async with engine.begin() as conn:
        assert await conn.scalar(text("SELECT schema_hash FROM data_encryption_state")) == PRE_LOCATION_SCHEMA_HASH
        encrypted = await conn.scalar(text("SELECT location FROM events WHERE id=:id"), {"id": event.id})
        assert decrypt_bytes(encrypted, "events.location").decode() == "Актовый зал"
        await ensure_encryption_ready(conn)
        assert await conn.scalar(text("SELECT schema_hash FROM data_encryption_state")) == schema_hash()
        assert (await conn.execute(text("SELECT amount,note FROM funding_plans"))).one() == old_plan


@pytest.mark.parametrize("wrong_domain", [False, True])
async def test_unverified_location_never_joins_the_inventory(session, world, wrong_domain):
    event = Event(region_id=world["moscow"].id, title="Встреча", date=date(2026, 11, 2))
    session.add(event)
    await session.commit()
    async with engine.begin() as conn:
        await write_state(conn)
        await conn.execute(text("UPDATE data_encryption_state SET schema_hash=:old"), {"old": PRE_LOCATION_SCHEMA_HASH})
        value = encrypt_bytes(b"x", "events.description") if wrong_domain else "open text"
        await conn.execute(text("UPDATE events SET location=:value WHERE id=:id"), {"value": value, "id": event.id})
        with pytest.raises(DataEncryptionError):
            await ensure_encryption_ready(conn)
        assert await conn.scalar(text("SELECT schema_hash FROM data_encryption_state")) == PRE_LOCATION_SCHEMA_HASH

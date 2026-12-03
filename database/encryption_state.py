"""Reject an unmigrated database or a mismatched key before serving traffic."""
import hashlib
import json

from sqlalchemy import Text, column, inspect, literal, or_, select, table as sql_table, text

from database.protected_fields import DATE_FIELDS, FIELDS, LOOKUPS
from utils.data_crypto import DataEncryptionError, decrypt_bytes, encrypt_bytes, keyring


def schema_hash() -> str:
    value = {"fields": FIELDS, "lookups": LOOKUPS, "dates": sorted(DATE_FIELDS)}
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def previous_schema_hash() -> str:
    # Exactly the shipped pre-preparation inventory, not an arbitrary older schema.
    return "d624012c2fdf209f2808e7f2bed2d84e6637fe888465a6c695e24312e2a97cfc"


FUNDING_TABLES = ("funding_plans", "funding_entries", "funding_plan_audits")
# Exact inventory of the deployed funding release, before events.location.
PRE_LOCATION_SCHEMA_HASH = "7f70d3d51e10832c3a9da1bd34a910284bc757d8d2db836e4a224f1a2785a319"
# Inventory deployed before news photo descriptions and finance corrections.
PRE_NEWS_FINANCE_HASH = "5d4e611d4b12e25fb1df3ffdcee024045964f54252ef0036e59a9a6292bdee0a"
PRE_MESSAGING_HASH = "4487c3b2ba2555a4db2f8fed84da143d1e02ce06617b8c62e2ad62b302864c90"


def legacy_empty_tables() -> dict[str, tuple[str, ...]]:
    return {
        previous_schema_hash(): ("mentor_preparations", *FUNDING_TABLES),
        "7dac02060a32993c6d10dba40f55e8c5d0a143435975a0b383a0d7aeb242cafa": FUNDING_TABLES,
        PRE_LOCATION_SCHEMA_HASH: (),
        PRE_NEWS_FINANCE_HASH: (),
        PRE_MESSAGING_HASH: (),
    }


async def write_state(conn) -> None:
    active, _ = keyring()
    await conn.execute(text("DELETE FROM data_encryption_state"))
    await conn.execute(text("INSERT INTO data_encryption_state (id,key_id,schema_hash,canary) VALUES (1,:key,:schema,:canary)"), {
        "key": active, "schema": schema_hash(),
        "canary": encrypt_bytes(b"bratstvo-database-ready-v1", "database-canary"),
    })


async def verify_event_locations(conn) -> None:
    # A previous binary can run against the additive schema after rollback.
    # Authenticate any venues left by the newer binary before re-enrolling them.
    async with conn.stream(text("SELECT location FROM events WHERE location IS NOT NULL")) as rows:
        async for value in rows.scalars():
            try:
                decrypt_bytes(value, "events.location").decode("utf-8")
            except UnicodeDecodeError as error:
                raise DataEncryptionError("Invalid encrypted event location") from error


async def verify_news_finance_fields(conn) -> None:
    # A previous binary ignores these additive fields, including records
    # retained over a rollback. Authenticate each populated value on enrollment.
    for relation, name in (("news_photos","description"), ("finance_transaction_changes","payload")):
        field = sql_table(relation, column(name, Text())).c[name]
        async with conn.stream(select(field).where(field.is_not(None))) as result:
            async for value in result.scalars():
                decrypt_bytes(value, relation + "." + name).decode("utf-8")


async def verify_messaging_fields(conn) -> None:
    # A previous release can run beside preserved, populated additive tables after rollback.
    # Re-enrol only authenticated records before advancing the inventory again.
    for relation, names in FIELDS.items():
        if not relation.startswith("messaging_"):
            continue
        columns = [column(name, Text()) for name in names.split()]
        table = sql_table(relation, *columns)
        async with conn.stream(select(table)) as rows:
            async for row in rows.mappings():
                for name, value in row.items():
                    if value is not None:
                        decrypt_bytes(value, relation + "." + name).decode("utf-8")


async def ensure_encryption_ready(conn) -> None:
    active, _ = keyring()
    for table, names in FIELDS.items():
        columns = await conn.run_sync(lambda sync, table=table: inspect(sync).get_columns(table))
        by_name = {c["name"]: c for c in columns}
        if any(name not in by_name or not isinstance(by_name[name]["type"], Text) for name in names.split()):
            raise DataEncryptionError("Database encryption migration is required")
    row = (await conn.execute(text("SELECT key_id,schema_hash,canary FROM data_encryption_state WHERE id=1"))).first()
    if row is None:
        # Only a genuinely empty new database can initialize itself.
        for table, names in FIELDS.items():
            raw = sql_table(table, *(column(name, Text()) for name in names.split()))
            statement = select(literal(1)).select_from(raw).where(or_(*(c.is_not(None) for c in raw.c))).limit(1)
            if (await conn.execute(statement)).first():
                raise DataEncryptionError("Database encryption migration is required")
        await conn.execute(text("INSERT INTO data_encryption_state (id,key_id,schema_hash,canary) VALUES (1,:key,:schema,:canary) ON CONFLICT (id) DO NOTHING"), {
            "key": active, "schema": schema_hash(),
            "canary": encrypt_bytes(b"bratstvo-database-ready-v1", "database-canary"),
        })
        row = (await conn.execute(text("SELECT key_id,schema_hash,canary FROM data_encryption_state WHERE id=1"))).one()
    if row.key_id != active or row.schema_hash not in {schema_hash(), *legacy_empty_tables()}:
        raise DataEncryptionError("Database encryption key or schema does not match; migrate offline")
    if decrypt_bytes(row.canary, "database-canary") != b"bratstvo-database-ready-v1":
        raise DataEncryptionError("Database encryption key verification failed")
    if row.schema_hash != schema_hash():
        # Only an EMPTY newly created table may join an existing authenticated
        # inventory automatically. Never bless existing unknown/plaintext values.
        for table in legacy_empty_tables()[row.schema_hash]:
            statement = select(literal(1)).select_from(sql_table(table)).limit(1)
            if (await conn.execute(statement)).first():
                raise DataEncryptionError("Offline encryption migration is required")
        if row.schema_hash not in {PRE_NEWS_FINANCE_HASH, PRE_MESSAGING_HASH}:
            await verify_event_locations(conn)
        if row.schema_hash != PRE_MESSAGING_HASH:
            await verify_news_finance_fields(conn)
        await verify_messaging_fields(conn)
        await conn.execute(text("UPDATE data_encryption_state SET schema_hash=:new WHERE id=1 AND schema_hash=:old"),
                           {"new": schema_hash(), "old": row.schema_hash})

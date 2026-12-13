"""Add per-user reminder settings. Existing users need no backfill."""
import asyncio

from sqlalchemy import Boolean, Integer, inspect

from database.db import engine
from database.models import NotificationPreference


def _ensure_schema(connection) -> None:
    table = NotificationPreference.__table__
    table.create(connection, checkfirst=True)
    # checkfirst alone would silently accept an interrupted or incompatible
    # upgrade. Never recreate/drop a table containing existing opt-outs.
    inspector = inspect(connection)
    columns = {column["name"]: column for column in inspector.get_columns(table.name)}
    for field in table.columns:
        column = columns.get(field.name)
        if not column or column["nullable"]:
            raise RuntimeError(f"{table.name}.{field.name} must exist and be NOT NULL")
        if field.primary_key:
            if not isinstance(column["type"], Integer):
                raise RuntimeError(f"{table.name}.{field.name} must be an integer")
            continue
        default = str(column["default"]).strip().lower().strip("()")
        if not isinstance(column["type"], Boolean) or default not in {"1", "true"}:
            raise RuntimeError(f"{table.name}.{field.name} must be BOOLEAN DEFAULT TRUE")
    if inspector.get_pk_constraint(table.name)["constrained_columns"] != ["user_id"]:
        raise RuntimeError(f"{table.name}.user_id must be the primary key for upsert")
    if not any(
        fk["constrained_columns"] == ["user_id"] and fk["referred_table"] == "users"
        and fk["referred_columns"] == ["id"] and fk["options"].get("ondelete", "").upper() == "CASCADE"
        for fk in inspector.get_foreign_keys(table.name)
    ):
        raise RuntimeError(f"{table.name}.user_id must reference users.id ON DELETE CASCADE")


async def migrate() -> None:
    async with engine.begin() as connection:
        await connection.run_sync(_ensure_schema)


if __name__ == "__main__":
    asyncio.run(migrate())

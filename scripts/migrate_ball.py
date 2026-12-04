"""Install the invitation registry and let history outlive a manager's account."""
import asyncio
import re

from sqlalchemy import inspect

from database.db import engine
from database.models import BallAudit, BallCourseProgress, BallParticipant


def _relax_sqlite_actor(conn, table, column):
    # SQLite cannot drop NOT NULL in place. Keep the original table's other
    # constraints, columns, indexes and triggers, including existing row IDs.
    inspector = inspect(conn)
    if any(fk["referred_table"] == table for name in inspector.get_table_names()
           for fk in inspector.get_foreign_keys(name)):
        raise RuntimeError(f"Cannot rebuild {table} while other tables reference it")
    definition = conn.exec_driver_sql(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,)
    ).scalar_one()
    definition, matches = re.subn(rf"(?i)(\b{column}\s+INTEGER)\s+NOT\s+NULL\b", r"\1", definition)
    if matches != 1:
        raise RuntimeError(f"Unrecognized SQLite definition for {table}.{column}")
    temporary = table + "_actor_migration"
    definition, matches = re.subn(rf'(?i)^CREATE TABLE\s+["`\[]?{table}["`\]]?(?=\s*\()',
                                  f"CREATE TABLE {temporary}", definition)
    if matches != 1:
        raise RuntimeError(f"Unrecognized SQLite table definition for {table}")
    indexes_and_triggers = conn.exec_driver_sql(
        "SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL",
        (table,),
    ).scalars().all()
    conn.exec_driver_sql(definition)
    # Both identifiers derive from the two fixed model names in _upgrade.
    conn.exec_driver_sql(f"INSERT INTO {temporary} SELECT * FROM {table}")  # nosec B608
    conn.exec_driver_sql(f"DROP TABLE {table}")
    conn.exec_driver_sql(f"ALTER TABLE {temporary} RENAME TO {table}")
    for statement in indexes_and_triggers:
        conn.exec_driver_sql(statement)


def _upgrade(conn):
    sqlite = conn.dialect.name == "sqlite"
    if sqlite:
        conn.exec_driver_sql("BEGIN IMMEDIATE")
    for model, actor_column in ((BallParticipant, "updated_by_user_id"), (BallAudit, "actor_user_id")):
        table = model.__table__
        table.create(conn, checkfirst=True)
        actor = next(col for col in inspect(conn).get_columns(table.name) if col["name"] == actor_column)
        if not actor["nullable"]:
            if sqlite:
                _relax_sqlite_actor(conn, table.name, actor_column)
            else:
                conn.exec_driver_sql(f"ALTER TABLE {table.name} ALTER COLUMN {actor_column} DROP NOT NULL")
    BallCourseProgress.__table__.create(conn, checkfirst=True)


async def migrate():
    async with engine.begin() as connection:
        await connection.run_sync(_upgrade)
    print("Ball invitation registry ready")


if __name__ == "__main__":
    asyncio.run(migrate())

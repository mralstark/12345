"""Persist grant boundaries even when older code or an administrative SQL update changes the source."""

from sqlalchemy import event, inspect

from database.base import Base


# Earlier migrations call create_all() while upgrading populated legacy tables.
# SQLite accepts a trigger with missing columns and then rejects unrelated ALTERs.
SOURCE_COLUMNS = {
    "users": {"id", "member_id", "is_active"},
    "members": {"id", "region_id", "cell_id", "is_active"},
    "regions": {"id", "leader_user_id", "is_active"},
    "university_cells": {"id", "region_id", "leader_user_id", "is_active"},
    "coordinator_regions": {"region_id", "coordinator_user_id"},
    "tasks": {"id"},
    "news_posts": {"id"},
}


def lifecycle_ready(conn):
    columns = inspect(conn).get_multi_columns(filter_names=list(SOURCE_COLUMNS))
    available = {table: {col["name"] for col in fields} for (_, table), fields in columns.items()}
    return all(
        required <= available.get(table, set()) for table, required in SOURCE_COLUMNS.items()
    )


# Every template below is application-owned DDL. Identifiers and predicates never use request data.
def revoke(kind, context, uid):
    return (
        "UPDATE messaging_memberships SET state='expired' WHERE state IN ('active','pending') "  # nosec B608
        f"AND user_id IN ({uid}) AND conversation_id IN "
        f"(SELECT id FROM messaging_conversations WHERE kind='{kind}' AND context_id={context})"
    )


def retire(kind):
    return (
        "UPDATE messaging_conversations SET closed=TRUE,unique_key=NULL "  # nosec B608
        f"WHERE kind='{kind}' AND context_id=OLD.id"
    )


def specs():
    member = "SELECT id FROM users WHERE member_id=OLD.id"
    succession = (
        "UPDATE messaging_memberships SET role='owner' WHERE role='admin' AND state='active' "
        "AND conversation_id IN (SELECT conversation_id FROM messaging_memberships WHERE user_id=OLD.id AND role='owner') "
        "AND user_id=(SELECT MIN(other.user_id) FROM messaging_memberships other WHERE other.conversation_id=messaging_memberships.conversation_id "
        "AND other.state='active' AND other.role='admin' AND other.user_id<>OLD.id) "
        "AND NOT EXISTS (SELECT 1 FROM messaging_memberships assigned WHERE assigned.conversation_id=messaging_memberships.conversation_id "
        "AND assigned.role='owner' AND assigned.state='active' AND assigned.user_id<>OLD.id)"
    )
    yield (
        "members",
        "member_region",
        "UPDATE",
        "OLD.region_id <> NEW.region_id OR (OLD.is_active AND NOT NEW.is_active)",
        [revoke("region", "OLD.region_id", member)],
    )
    yield (
        "members",
        "member_cell",
        "UPDATE",
        "OLD.cell_id IS DISTINCT FROM NEW.cell_id OR OLD.region_id <> NEW.region_id OR (OLD.is_active AND NOT NEW.is_active)",
        [revoke("cell", "OLD.cell_id", member)],
    )
    yield (
        "regions",
        "region_lead",
        "UPDATE",
        "OLD.leader_user_id IS DISTINCT FROM NEW.leader_user_id",
        [revoke("region", "OLD.id", "OLD.leader_user_id")],
    )
    yield (
        "regions",
        "region_archive",
        "UPDATE",
        "OLD.is_active AND NOT NEW.is_active",
        [
            "UPDATE messaging_memberships SET state='expired' WHERE conversation_id IN "
            "(SELECT id FROM messaging_conversations WHERE (kind='region' AND context_id=OLD.id) OR "
            "(kind='cell' AND context_id IN (SELECT id FROM university_cells WHERE region_id=OLD.id)))"
        ],
    )
    yield (
        "university_cells",
        "cell_move_archive",
        "UPDATE",
        "OLD.region_id <> NEW.region_id OR (OLD.is_active AND NOT NEW.is_active)",
        [
            "UPDATE messaging_memberships SET state='expired' WHERE conversation_id IN "
            "(SELECT id FROM messaging_conversations WHERE kind='cell' AND context_id=OLD.id)"
        ],
    )
    yield (
        "university_cells",
        "cell_lead",
        "UPDATE",
        "OLD.leader_user_id IS DISTINCT FROM NEW.leader_user_id",
        [
            revoke("cell", "OLD.id", "OLD.leader_user_id"),
            revoke("region", "OLD.region_id", "OLD.leader_user_id"),
        ],
    )
    yield (
        "coordinator_regions",
        "coord_remove",
        "DELETE",
        "TRUE",
        [revoke("region", "OLD.region_id", "OLD.coordinator_user_id")],
    )
    yield (
        "coordinator_regions",
        "coord_change",
        "UPDATE",
        "OLD.region_id <> NEW.region_id OR OLD.coordinator_user_id <> NEW.coordinator_user_id",
        [revoke("region", "OLD.region_id", "OLD.coordinator_user_id")],
    )
    for source, kind in [
        ("regions", "region"),
        ("university_cells", "cell"),
        ("tasks", "task"),
        ("news_posts", "announcements"),
    ]:
        yield (source, kind + "_remove", "DELETE", "TRUE", [retire(kind)])
    yield (
        "users",
        "user_deactivate",
        "UPDATE",
        "OLD.is_active AND NOT NEW.is_active",
        [
            succession,
            "UPDATE messaging_memberships SET state='removed' WHERE user_id=OLD.id AND state IN ('active','pending')",
            "DELETE FROM messaging_contact_codes WHERE user_id=OLD.id",
        ],
    )
    yield (
        "users",
        "user_delete",
        "DELETE",
        "TRUE",
        [
            "UPDATE messaging_conversations SET closed=TRUE, unique_key=NULL WHERE kind='direct' AND id IN "
            "(SELECT conversation_id FROM messaging_memberships WHERE user_id=OLD.id)",
            succession,
            "UPDATE messaging_messages SET author_id=NULL WHERE author_id=OLD.id",
            "UPDATE messaging_attachments SET uploader_id=NULL WHERE uploader_id=OLD.id",
            "UPDATE messaging_reports SET reporter_id=NULL WHERE reporter_id=OLD.id",
            "UPDATE messaging_reports SET reviewer_id=NULL WHERE reviewer_id=OLD.id",
            "DELETE FROM messaging_blocks WHERE owner_id=OLD.id OR user_id=OLD.id",
            *[
                "DELETE FROM " + name + " WHERE user_id=OLD.id"  # nosec B608
                for name in (
                    "messaging_memberships",
                    "messaging_reactions",
                    "messaging_mentions",
                    "messaging_contact_codes",
                    "messaging_contact_preferences",
                    "messaging_notification_deliveries",
                    "messaging_request_log",
                )
            ],
        ],
    )


@event.listens_for(Base.metadata, "after_create")
def install(metadata, conn, **kw):
    dialect = conn.dialect.name
    if dialect not in {"sqlite", "postgresql"}:
        return
    tables = set(inspect(conn).get_table_names())
    if not {"messaging_messages", "messaging_memberships", "messaging_contact_codes"} <= tables:
        return
    if not lifecycle_ready(conn):
        if dialect == "sqlite":
            # Repair an interrupted upgrade that already installed invalid legacy triggers.
            for _, name, *_ in specs():
                conn.exec_driver_sql(f"DROP TRIGGER IF EXISTS cabinet_msg_{name}")
        return
    for relation, name, action, condition, statements in specs():
        if relation not in tables:
            continue
        name = "cabinet_msg_" + name
        body = "; ".join(statements) + ";"
        # BEFORE DELETE runs while the original user and group ownership are still present.
        timing = "BEFORE" if action == "DELETE" else "AFTER"
        if dialect == "sqlite":
            conn.exec_driver_sql(
                f"CREATE TRIGGER IF NOT EXISTS {name} {timing} {action} ON {relation} "
                f"FOR EACH ROW WHEN {condition} BEGIN {body} END"
            )
        else:
            returned = "OLD" if action == "DELETE" else "NEW"
            conn.exec_driver_sql(
                f"CREATE OR REPLACE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql "
                f"AS $$ BEGIN {body} RETURN {returned}; END $$"
            )
            conn.exec_driver_sql(
                f"CREATE OR REPLACE TRIGGER {name} {timing} {action} ON {relation} "
                f"FOR EACH ROW WHEN ({condition}) EXECUTE FUNCTION {name}()"
            )

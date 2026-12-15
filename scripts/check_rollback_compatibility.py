"""Refuse a rollback that would ignore opt-outs or expose incompatible data."""
import ast
import asyncio
import hashlib
import json
import sys
import tarfile

from sqlalchemy import inspect, text

from database.db import engine


def archive_filters_drafts(path):
    with tarfile.open(path, "r:gz") as archive:
        names = {name.removeprefix("./"): name for name in archive.getnames()}
        for name in ("services/news.py", "services/navigation.py", "api/routers/profile.py"):
            source = archive.extractfile(names[name])
            if source is None or b"publication_state" not in source.read():
                return False
    return True


def archive_supports_web_identities(path):
    with tarfile.open(path, 'r:gz') as archive:
        names = {name.removeprefix('./'):name for name in archive.getnames()}
        name = names.get('api/auth.py')
        if name is None or 'services/vk_login.py' not in names:
            return False
        source = archive.extractfile(name)
        return source is not None and b'resolve_user_by_id' in source.read()


def archive_honors_notification_preferences(path):
    """Read the archived notifier's compatibility declaration without importing it."""
    with tarfile.open(path, "r:gz") as archive:
        member = next((item for item in archive if item.name.removeprefix("./") == "services/notifier.py"), None)
        if member is None or not member.isfile():
            return False
        try:
            tree = ast.parse(archive.extractfile(member).read().decode("utf-8-sig"))
            for node in tree.body:
                if (isinstance(node, ast.Assign) and len(node.targets) == 1
                        and isinstance(node.targets[0], ast.Name)
                        and node.targets[0].id == "NOTIFICATION_PREFERENCE_CATEGORIES"):
                    categories = ast.literal_eval(node.value)
                    return isinstance(categories, (tuple, list)) and {"events", "tasks", "birthdays"} <= set(categories)
        except (ValueError, TypeError, SyntaxError, UnicodeError):
            return False
    return False


def archive_supports_writes(path, needed):
    """Look for the write paths in the prior release without executing it."""
    if not needed:
        return True
    with tarfile.open(path, "r:gz") as archive:
        files = {m.name.removeprefix("./"): m for m in archive if m.isfile()}
        for filename, feature in needed:
            member = files.get(filename)
            if member is None:
                return False
            tree = ast.parse(archive.extractfile(member).read().decode("utf-8-sig"))
            # A matching comment, migration or model alone is not a writer.
            if not any(
                (isinstance(node, ast.Attribute) and node.attr == feature)
                or (isinstance(node, ast.Name) and node.id == feature)
                for node in ast.walk(tree)
            ):
                return False
    return True


async def required_writers(conn, tables):
    needed = []
    if "membership_applications" in tables:
        columns = await conn.run_sync(lambda c: {col["name"] for col in inspect(c).get_columns("membership_applications")})
        if "cell_choice" in columns and await conn.scalar(text(
            "SELECT 1 FROM membership_applications WHERE state='pending' AND cell_choice IS NOT NULL LIMIT 1"
        )):
            needed.append(("services/applications.py", "cell_choice"))
    if "event_create_receipts" in tables and await conn.scalar(text(
        "SELECT 1 FROM event_create_receipts LIMIT 1"
    )):
        # A receipt is still meaningful after the event was deleted.
        needed.extend([("api/routers/events.py", "claim_event_creation"),
                       ("services/event_mutations.py", "EventCreateReceipt")])
    if "event_attendance" in tables and await conn.scalar(text("SELECT 1 FROM event_attendance LIMIT 1")):
        # A stale attendance sheet must not replace an independent RSVP.
        needed.extend([("api/routers/events.py", "previous_total_attendees"),
                       ("api/routers/events.py", "changes")])
    if "reminder_deliveries" in tables and await conn.scalar(text(
        "SELECT 1 FROM reminder_deliveries WHERE state IN ('sending','unknown') LIMIT 1"
    )):
        needed.extend([("services/notifier.py", "reminder_delivery"),
                       ("services/reminder_delivery.py", "Delivery")])
    return needed


async def safe_to_restore(path, *, before_messaging_inventory=False):
    filters_drafts = archive_filters_drafts(path)
    supports_web = archive_supports_web_identities(path)
    async with engine.connect() as conn:
        tables = await conn.run_sync(lambda c:set(inspect(c).get_table_names()))
        # Both normal and pre-inventory recovery would resume the old API
        # and bot. Neither may silently undo newer write guarantees.
        if not archive_supports_writes(path, await required_writers(conn, tables)):
            print("Rollback refused: check application choices, attendance, event receipts and reminder delivery")
            return False
        # Both recovery paths restart the previous bot after switching code.
        if "notification_preferences" in tables:
            opted_out = await conn.scalar(text(
                "SELECT 1 FROM notification_preferences "
                "WHERE events IS FALSE OR tasks IS FALSE OR birthdays IS FALSE LIMIT 1"
            ))
            if opted_out and not archive_honors_notification_preferences(path):
                print("Rollback refused: previous notifier cannot honor saved reminder opt-outs")
                return False
        if "data_encryption_state" in tables and (await conn.execute(text("SELECT 1 FROM data_encryption_state LIMIT 1"))).first():
            with tarfile.open(path, "r:gz") as archive:
                names = {name.removeprefix("./") for name in archive.getnames()}
                if not {"database/encrypted.py", "database/protected_fields.py", "utils/data_crypto.py", "utils/private_files.py"} <= names:
                    return False
            # Having encryption helpers is insufficient: an older reader may
            # reject the new authenticated inventory after an additive release.
            state = (await conn.execute(text("SELECT schema_hash FROM data_encryption_state WHERE id=1"))).scalar_one_or_none()
            wanted = archive_encryption_schema(path)
            if before_messaging_inventory:
                from database.encryption_state import PRE_MESSAGING_HASH, schema_hash
                if wanted != PRE_MESSAGING_HASH or state != schema_hash():
                    return False
            elif state != wanted:
                return False
        if not supports_web and {'external_identities','users'} <= tables:
            web_users = await conn.scalar(text("SELECT count(*) FROM external_identities e JOIN users u ON u.id=e.user_id WHERE u.telegram_id IS NULL"))
            if web_users:
                return False
        if filters_drafts:
            return True
        columns = await conn.run_sync(lambda c: {x["name"] for x in inspect(c).get_columns("news_posts")})
        if "publication_state" not in columns:
            return True
        drafts = (await conn.execute(text("SELECT COUNT(*) FROM news_posts WHERE publication_state = 'draft'"))).scalar()
        return not drafts


def archive_encryption_schema(path):
    """Read literal inventory declarations without executing archived code."""
    try:
        with tarfile.open(path, "r:gz") as archive:
            name = next(x for x in archive.getnames() if x.removeprefix('./') == 'database/protected_fields.py')
            source = archive.extractfile(name)
            tree = ast.parse(source.read().decode('utf-8-sig'))
        values = {node.targets[0].id: ast.literal_eval(node.value) for node in tree.body
                  if isinstance(node, ast.Assign) and len(node.targets) == 1
                  and isinstance(node.targets[0], ast.Name)
                  and node.targets[0].id in {'FIELDS', 'LOOKUPS', 'DATE_FIELDS'}}
        payload = {'fields': values['FIELDS'], 'lookups': values['LOOKUPS'], 'dates': sorted(values['DATE_FIELDS'])}
        return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    except (ValueError, KeyError, AttributeError, SyntaxError, StopIteration, UnicodeError):
        return None


async def main():
    try:
        preflight = sys.argv[1:2] == ["--pre-messaging"]
        safe = await safe_to_restore(sys.argv[2] if preflight else sys.argv[1],
                                     before_messaging_inventory=preflight)
    except Exception:
        safe = False
    finally:
        await engine.dispose()
    if not safe:
        print("Rollback refused: check reminder preferences, drafts, identities and the encrypted field inventory")
        raise SystemExit(1)


if __name__ == "__main__":
    asyncio.run(main())

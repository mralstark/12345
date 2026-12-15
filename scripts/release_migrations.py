"""Ordered incremental upgrade used by initial setup and all update entry points."""
import argparse
import asyncio
import hashlib
from importlib import import_module
from pathlib import Path

STEPS = (
    ("migrate_messaging", {"structure_only": True}),
    ("migrate_security_constraints", {}), ("migrate_web_identity", {}),
    ("migrate_articles", {}), ("migrate_university_active", {}),
    ("migrate_university_key", {}),
    ("migrate_operational_roles_and_reviews", {}), ("migrate_cabinet_revisions", {}),
    ("migrate_gamification", {}), ("migrate_service_reliability", {}),
    ("migrate_cell_status", {}), ("migrate_ball", {}),
    ("migrate_event_location", {}), ("migrate_funding", {}),
    ("migrate_task_section_seen", {}), ("migrate_finance_requests", {}),
    ("migrate_task_create_receipts", {}), ("migrate_event_occurrence", {}),
    ("migrate_event_create_receipts", {}),
    ("migrate_document_list_index", {}),
    ("migrate_document_upload_receipts", {}),
    ("migrate_application_choice", {}),
    ("migrate_notification_preferences", {}),
    ("migrate_reminder_delivery", {}),
    ("migrate_messaging", {}),
)


async def run(*, plan_only=False):
    for name, options in STEPS:
        path = Path(__file__).with_name(name + ".py")
        checksum = hashlib.sha256(path.read_bytes()).hexdigest()
        print(f"{name} {options} sha256={checksum}", flush=True)
        if not plan_only:
            await import_module(f"scripts.{name}").migrate(**options)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", action="store_true", help="show ordered steps and checksums without opening a DB")
    asyncio.run(run(plan_only=parser.parse_args().plan))

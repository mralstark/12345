"""Aggregate observations only. Never return names, contacts, titles, IDs or full rows."""
from collections import Counter
import hashlib

from sqlalchemy import func, inspect, literal, select

from database.models import (
    APPLICATION_STATE_PENDING, EDUCATION_LEVEL_LABELS, MEMBER_STATUS_LABELS, Event, EventAttendance,
    Member, MembershipApplication, University, UniversityCell,
)
from utils.parser import normalize_phone
from utils.tz import today
from utils.university_names import university_key


async def quality_counts(connection):
    """Call on a read-only connection to an explicitly selected offline snapshot."""
    dialect = connection.dialect.name
    if dialect == "postgresql":
        locked = await connection.scalar(select(func.current_setting("transaction_read_only"))) == "on"
    elif dialect == "sqlite":
        locked = (await connection.exec_driver_sql("PRAGMA query_only")).scalar_one() == 1
    else:
        locked = False
    if not locked:
        raise ValueError("Для отчёта нужна транзакция только для чтения")

    cutoff = today()
    # Title is encrypted at rest. Compare it only inside this process. Two
    # identical schedules may be intentional, so these are review candidates.
    series = Counter()
    query = select(
        Event.region_id, Event.cell_id, Event.date, Event.time, Event.recurrence_rule,
        Event.recurrence_until, Event.title,
    ).where(Event.is_recurring.is_(True), Event.recurrence_parent_id.is_(None))
    async with connection.stream(query) as rows:
        async for row in rows:
            title = " ".join(row.title.casefold().split())
            series[(*row[:-1], hashlib.sha256(title.encode()).digest())] += 1

    keys = Counter()
    async with connection.stream(select(University.name)) as schools:
        async for name in schools.scalars():
            keys[university_key(name)] += 1
    result = {
        "recurring_templates": sum(series.values()),
        "similar_series_groups_for_review": sum(n > 1 for n in series.values()),
        "templates_in_those_groups": sum(n for n in series.values() if n > 1),
        "university_key_collisions": sum(n > 1 for n in keys.values()),
        # A negative response has no provenance in old snapshots. Do not
        # report this number as cancelled registrations or as an error count.
        "negative_answers_without_history": await connection.scalar(
            select(func.count()).select_from(EventAttendance).where(EventAttendance.attended.is_(False))
        ),
    }
    app_columns = await connection.run_sync(
        lambda c: {col["name"] for col in inspect(c).get_columns("membership_applications")}
    )
    for model, label in ((Member, "members"), (MembershipApplication, "applications")):
        app = model is MembershipApplication
        choice = model.cell_choice if app and "cell_choice" in app_columns else literal(None)
        query = select(
            model.member_status if app else model.status, model.course, model.graduated_university,
            model.education_level, model.birth_date, model.phone, model.region_id, model.cell_id,
            UniversityCell.region_id.label("cell_region"), UniversityCell.is_active.label("cell_active"),
            choice.label("choice"),
            (model.state if app else literal(None)).label("application_state"),
        ).outerjoin(UniversityCell, model.cell_id == UniversityCell.id)
        counters = Counter(dict.fromkeys([
            "total", "unknown_membership_status", "graduated_with_course_or_level",
            "course_outside_1_to_6", "unknown_education_level", "birth_out_of_range",
            "phone_format_for_review", "cell_not_in_region", "archived_cell_for_review",
        ], 0))
        if app:
            counters.update({
                "unknown_original_choice":0, "legacy_without_cell":0, "legacy_with_cell":0,
                "legacy_pending_without_cell":0, "choice_conflict":0,
            })
        async with connection.stream(query) as rows:
            async for row in rows:
                counters["total"] += 1
                # Graduation from the association is independent of university graduation.
                counters["unknown_membership_status"] += int(row[0] not in MEMBER_STATUS_LABELS)
                counters["graduated_with_course_or_level"] += int(bool(
                    row.graduated_university and (row.course is not None or row.education_level is not None)
                ))
                counters["course_outside_1_to_6"] += int(row.course is not None and not 1 <= row.course <= 6)
                counters["unknown_education_level"] += int(
                    row.education_level is not None and row.education_level not in EDUCATION_LEVEL_LABELS
                )
                if row.birth_date and (row.birth_date.year < 1900 or row.birth_date > cutoff):
                    counters["birth_out_of_range"] += 1
                if row.phone:
                    try:
                        normalize_phone(row.phone)
                    except ValueError:
                        counters["phone_format_for_review"] += 1
                if row.cell_id is not None:
                    if row.cell_region != row.region_id:
                        counters["cell_not_in_region"] += 1
                    elif not row.cell_active:
                        counters["archived_cell_for_review"] += 1
                if app:
                    if row.choice is None:
                        counters["unknown_original_choice"] += 1
                        counters["legacy_without_cell" if row.cell_id is None else "legacy_with_cell"] += 1
                        if row.cell_id is None and row.application_state == APPLICATION_STATE_PENDING:
                            counters["legacy_pending_without_cell"] += 1
                    elif row.choice != ("cell" if row.cell_id is not None else "region"):
                        counters["choice_conflict"] += 1
        result[label] = dict(counters)
    return result

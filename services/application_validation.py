"""Shared registration rules for submission, partial edits and approval."""
from collections.abc import Mapping

from database.models import EDUCATION_LEVEL_LABELS, MEMBER_STATUS_LABELS, MembershipApplication
from utils.parser import normalize_phone, validate_birth_date
from utils.tz import today as tz_today


def normalize_application_name(value: str | None) -> str:
    name = " ".join((value or "").split())
    if not 2 <= len(name) <= 128 or not any(ch.isalpha() for ch in name):
        raise ValueError("Укажите ФИО буквами")
    return name


def validate_application(
    application: MembershipApplication, changes: Mapping[str, object] | None = None,
) -> None:
    """Check the proposed final row before assigning any changed values."""
    updates = changes or {}

    def field(name):
        return updates[name] if name in updates else getattr(application, name)

    # Older, shorter applications can lack fields added to the Mini App later.
    # Validate what they contain without fabricating missing personal data.
    legacy = application.cell_choice is None
    normalize_application_name(field("full_name"))
    if field("member_status") not in MEMBER_STATUS_LABELS:
        raise ValueError("Неизвестный статус")

    faculty = field("faculty")
    if not legacy or faculty:
        if not faculty or not any(ch.isalpha() for ch in faculty):
            raise ValueError("Укажите название факультета")
    phone = field("phone")
    if not legacy or phone:
        if not phone:
            raise ValueError("Укажите номер телефона")
        normalize_phone(phone)
    birth_date = field("birth_date")
    if not legacy or birth_date is not None:
        if birth_date is None:
            raise ValueError("Укажите дату рождения")
        validate_birth_date(birth_date, tz_today())

    course, level = field("course"), field("education_level")
    if field("graduated_university"):
        if course is not None or level is not None:
            raise ValueError("После окончания вуза курс и уровень обучения должны быть пустыми")
        if not (field("workplace") or "").strip():
            raise ValueError("Укажите место работы")
    else:
        if not legacy and course is None:
            raise ValueError("Укажите курс")
        if course is not None and (type(course) is not int or not 1 <= course <= 6):
            raise ValueError("Укажите целый курс от 1 до 6")
        if (not legacy or level is not None) and level not in EDUCATION_LEVEL_LABELS:
            raise ValueError("Неизвестный уровень обучения")

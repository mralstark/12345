"""One spelling rule for the public catalogue on SQLite and PostgreSQL."""
import unicodedata


def compact_name(raw: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", raw).split())


def university_key(raw: str) -> str:
    return compact_name(raw).casefold()


def university_name(raw: str | None) -> str:
    name = compact_name(raw or "")
    if len(name) < 2:
        raise ValueError("Напишите название вуза полностью")
    if len(name) > 128:
        raise ValueError("Сократите название вуза до 128 символов")
    return name

"""Inclusive dates for the visible weeks of a monthly calendar."""

from datetime import date

from fastapi import HTTPException


def calendar_window(start: date | None, end: date | None) -> bool:
    if start is None and end is None:
        return False
    if start is None or end is None or not 0 <= (end - start).days < 42:
        raise HTTPException(422, "Выберите период календаря до шести недель")
    return True

"""Public entry URLs change with the UI release, including after bot restarts."""
from functools import lru_cache
from utils.client_assets import asset_names, release_id
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

ASSET_ROOT = Path(__file__).resolve().parents[1] / 'webapp'
@lru_cache(maxsize=1)
def entry_revision():
    return release_id(ASSET_ROOT, asset_names(ASSET_ROOT))


def entry_url(base_url, **values):
    parts = urlsplit(base_url)
    query = dict(parse_qsl(parts.query, keep_blank_values=True))
    query.update({name: str(value) for name, value in values.items() if value is not None})
    query['_r'] = entry_revision()
    return urlunsplit((parts.scheme, parts.netloc, parts.path or '/', urlencode(query), ''))


def entry_keyboard(label, **values):
    """Point a notification at its own record without embedding account data."""
    from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup, WebAppInfo
    from config import WEBAPP_URL

    if not WEBAPP_URL:
        return None
    return InlineKeyboardMarkup(inline_keyboard=[[
        InlineKeyboardButton(text=label, web_app=WebAppInfo(url=entry_url(WEBAPP_URL, **values)))
    ]])

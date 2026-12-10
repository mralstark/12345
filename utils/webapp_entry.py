"""Public entry URLs change with the UI release, including after bot restarts."""
from functools import lru_cache
import hashlib
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

ASSET_ROOT = Path(__file__).resolve().parents[1] / 'webapp'
ENTRY_ASSETS = ('index.html', 'bootstrap.js', 'app.js', 'styles.css', 'product-ui.css',
                'liquid-glass.css', 'liquid-glass.js', 'liquid-glass-motion.js', 'cabinet-chats.js', 'cabinet-chats.css',
                'articles.js', 'funding.js', 'ball.js', 'ball.css',
                'vendor/telegram-web-app.js', 'entry-mark.webp',
                'backgrounds/entry-graphite.webp', 'fonts/forum-entry-v1.woff2')


@lru_cache(maxsize=1)
def entry_revision():
    digest = hashlib.sha256()
    for name in ENTRY_ASSETS:
        digest.update(name.encode())
        try:
            digest.update((ASSET_ROOT / name).read_bytes())
        except OSError:
            # Bot startup must remain available if interface files are missing.
            digest.update(b'missing')
    return digest.hexdigest()[:12]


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

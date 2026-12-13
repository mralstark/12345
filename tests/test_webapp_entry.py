from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit

from database.models import User
from keyboards import main_menu
from services import articles
from utils import webapp_entry


async def test_browser_approval_offers_registration_only_to_newcomers(monkeypatch):
    from handlers import start
    from services import browser_login

    approve = AsyncMock()
    monkeypatch.setattr(browser_login, "approve", approve)
    monkeypatch.setattr(main_menu, "WEBAPP_URL", "https://cabinet.example/")
    newcomer = SimpleNamespace(id=99001, full_name="Учебный Участник")
    for existing, pending, welcome in [(None, False, True), (None, True, False),
                                       (SimpleNamespace(is_active=False), False, False)]:
        monkeypatch.setattr(start, "resolve_user", AsyncMock(return_value=existing))
        monkeypatch.setattr(start, "has_pending_application", AsyncMock(return_value=pending))
        reply = AsyncMock()
        callback = SimpleNamespace(
            from_user=newcomer, answer=AsyncMock(), data="weblogin:fixture",
            message=SimpleNamespace(chat=SimpleNamespace(type="private"), answer=reply),
        )
        await start.confirm_browser_login(callback)
        callback.answer.assert_awaited_once()
        if welcome:
            reply.assert_awaited_once()
            markup = reply.await_args.kwargs["reply_markup"]
            url = markup.inline_keyboard[1][0].web_app.url
            assert parse_qs(urlsplit(url).query)["view"] == ["register"]
        else:
            reply.assert_not_awaited()
    approve.assert_not_awaited()


def test_entry_revision_changes_with_ui_content_not_file_timestamp(tmp_path, monkeypatch):
    monkeypatch.setattr(webapp_entry, 'ASSET_ROOT', tmp_path)
    webapp_entry.entry_revision.cache_clear()
    try:
        (tmp_path / 'app.js').write_text('first release')
        first = webapp_entry.entry_revision()
        webapp_entry.entry_revision.cache_clear()
        (tmp_path / 'app.js').touch()
        assert webapp_entry.entry_revision() == first
        (tmp_path / 'app.js').write_text('next release')
        webapp_entry.entry_revision.cache_clear()
        assert webapp_entry.entry_revision() != first
        nested = tmp_path / "features"
        nested.mkdir()
        (nested / "tasks.js").write_text("export const current = 1")
        webapp_entry.entry_revision.cache_clear()
        grouped = webapp_entry.entry_revision()
        (nested / "tasks.js").write_text("export const current = 2")
        webapp_entry.entry_revision.cache_clear()
        assert webapp_entry.entry_revision() != grouped
    finally:
        webapp_entry.entry_revision.cache_clear()


def test_entry_preserves_query_and_replaces_revision_without_auth_fragments(monkeypatch):
    monkeypatch.setattr(webapp_entry, 'entry_revision', lambda: 'release2')
    url = webapp_entry.entry_url('https://cabinet.test/?existing=1&_r=old#discard', view='register', region_id=42)
    parsed = urlsplit(url)
    assert parsed.scheme == 'https' and parsed.netloc == 'cabinet.test' and not parsed.fragment
    assert parse_qs(parsed.query) == {'existing': ['1'], '_r': ['release2'], 'view': ['register'], 'region_id': ['42']}


def test_start_registration_and_article_links_share_release_revision(monkeypatch):
    monkeypatch.setattr(main_menu, 'WEBAPP_URL', 'https://cabinet.test')
    monkeypatch.setattr(articles, 'WEBAPP_URL', 'https://cabinet.test')
    revision = webapp_entry.entry_revision()
    user = User(id=1, role='superuser', is_superuser=True)
    start = main_menu.main_menu_keyboard(user).inline_keyboard[0][0].web_app.url
    register = main_menu.register_welcome_keyboard(5).inline_keyboard[1][0].web_app.url
    article = articles.article_link(9)
    for value in [start, register, article]:
        assert parse_qs(urlsplit(value).query)['_r'] == [revision]
    assert parse_qs(urlsplit(register).query)['view'] == ['register']
    assert parse_qs(urlsplit(register).query)['region_id'] == ['5']
    assert parse_qs(urlsplit(article).query)['article'] == ['9']

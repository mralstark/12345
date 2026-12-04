from api.rate_limit import SlidingWindowLimiter
from api import rate_limit
from fastapi import HTTPException
import pytest
from utils.bot_rate_limit import BotRateLimitMiddleware


def test_sliding_window_limiter_rejects_request_after_budget():
    limiter = SlidingWindowLimiter()
    assert limiter.check("write", 1001, limit=2, window_seconds=60) is None
    assert limiter.check("write", 1001, limit=2, window_seconds=60) is None
    assert limiter.check("write", 1001, limit=2, window_seconds=60) is not None


def test_sliding_window_budgets_are_separate_by_user_and_scope():
    limiter = SlidingWindowLimiter()
    assert limiter.check("upload", 1001, limit=1, window_seconds=60) is None
    assert limiter.check("read", 1001, limit=1, window_seconds=60) is None
    assert limiter.check("upload", 1002, limit=1, window_seconds=60) is None


def test_sliding_window_limiter_has_hard_key_bound():
    limiter = SlidingWindowLimiter(max_keys=2)
    for subject in range(10):
        assert limiter.check("read", subject, limit=2, window_seconds=60) is None

    assert len(limiter._events) == 2


async def test_bot_rate_limit_stops_spam_before_handler():
    middleware = BotRateLimitMiddleware()
    event = type("Event", (), {"from_user": type("Actor", (), {"id": 123})()})()
    calls = 0

    async def handler(_event, _data):
        nonlocal calls
        calls += 1
        return "handled"

    for _ in range(60):
        assert await middleware(handler, event, {}) == "handled"
    assert await middleware(handler, event, {}) is None
    assert calls == 60


def test_chat_receipts_leave_capacity_for_user_commands(monkeypatch):
    monkeypatch.setattr(rate_limit, "_limiter", SlidingWindowLimiter())
    room = "/api/messenger/conversations/7/"
    for action in ["read", "delivered", "presence"] * 20:
        rate_limit.enforce_user_rate_limit(42, "POST", room + action)
    with pytest.raises(HTTPException) as limited:
        rate_limit.enforce_user_rate_limit(42, "POST", room + "delivered")
    assert limited.value.status_code == 429 and limited.value.headers["Retry-After"]
    rate_limit.enforce_user_rate_limit(42, "POST", room + "messages")
    rate_limit.enforce_user_rate_limit(42, "PATCH", room + "preferences")

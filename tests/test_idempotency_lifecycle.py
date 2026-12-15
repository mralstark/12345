import asyncio

import pytest
from starlette.requests import Request
from starlette.responses import Response, StreamingResponse

from api.idempotency import IdempotencyStore


def request(key="article-upload-lifecycle-test", path="/api/news/articles/1/photos"):
    return Request({
        "type": "http", "method": "POST", "path": path,
        "headers": [(b"idempotency-key", key.encode()), (b"authorization", b"tma test")],
        "query_string": b"", "server": ("test", 80), "scheme": "http",
    })


async def authenticated_actor(_request):
    return 1


@pytest.mark.parametrize("temporary_status", [422, 429, 500, 502, 503, 504])
async def test_error_does_not_poison_same_key_retry(temporary_status):
    store = IdempotencyStore()
    calls = 0

    async def handle(_request):
        nonlocal calls
        replay = _request.state.article_operation.claim_or_replay(1, b"photo-digest")
        if replay is not None:
            return replay
        calls += 1
        status = temporary_status if calls == 1 else 200
        return StreamingResponse(iter([b"result"]), status_code=status, headers={"content-length": "6"})

    assert (await store.execute(request(), handle, authenticate=authenticated_actor)).status_code == temporary_status
    assert (await store.execute(request(), handle, authenticate=authenticated_actor)).status_code == 200
    assert calls == 2
    assert (await store.execute(request(), handle, authenticate=authenticated_actor)).status_code == 200
    assert calls == 2


async def test_live_request_cannot_expire_or_be_evicted_by_new_keys():
    store = IdempotencyStore(ttl_seconds=0, max_entries=1)
    started, release = asyncio.Event(), asyncio.Event()
    calls = 0

    async def handle(_request):
        nonlocal calls
        replay = _request.state.article_operation.claim_or_replay(1, b"photo-digest")
        if replay is not None:
            return replay
        calls += 1
        started.set()
        await release.wait()
        return StreamingResponse(iter([b"ok"]), headers={"content-length": "2"})

    first = asyncio.create_task(store.execute(request(), handle, authenticate=authenticated_actor))
    await started.wait()
    duplicate = asyncio.create_task(store.execute(request(), handle, authenticate=authenticated_actor))
    await asyncio.sleep(0)
    blocked = await store.execute(
        request("a-different-upload-lifecycle-key"), handle, authenticate=authenticated_actor,
    )
    assert blocked.status_code == 503
    assert calls == 1 and not duplicate.done()
    release.set()
    responses = await asyncio.gather(first, duplicate)
    assert [r.status_code for r in responses] == [200, 200]
    assert [r.body for r in responses] == [b"ok", b"ok"]
    assert calls == 1


async def test_session_responses_keep_all_cookie_headers_without_replay():
    store = IdempotencyStore()
    calls = 0

    async def handle(_request):
        nonlocal calls
        calls += 1
        response = StreamingResponse(iter([b"logged-out"]))
        response.delete_cookie("browser-session", httponly=True, samesite="strict")
        response.delete_cookie("oauth-attempt", httponly=True, samesite="lax")
        return response

    for _ in range(2):
        response = await store.execute(
            request(path="/api/auth/browser/logout"), handle, authenticate=authenticated_actor,
        )
        cookies = response.headers.getlist("set-cookie")
        assert len(cookies) == 2
        assert any(cookie.startswith("browser-session=") and "Max-Age=0" in cookie for cookie in cookies)
        assert any(cookie.startswith("oauth-attempt=") and "Max-Age=0" in cookie for cookie in cookies)
    assert calls == 2
    assert not store._entries


async def test_response_above_bound_is_left_to_the_original_request():
    store = IdempotencyStore(max_body_bytes=4)
    consumed = False

    async def content():
        nonlocal consumed
        consumed = True
        yield b"result"

    async def handle(_request):
        return StreamingResponse(content(), headers={"content-length": "6"})

    result = await store.execute(request(), handle, authenticate=authenticated_actor)
    assert not consumed
    assert not store._entries
    assert b"".join([part async for part in result.body_iterator]) == b"result"


async def test_authentication_precedes_keeping_an_inflight_entry():
    store = IdempotencyStore()

    async def unauthorized(_request):
        return Response(status_code=401)

    async def handle(_request):
        pytest.fail("Unauthenticated requests cannot reserve a replay entry")

    for _ in range(2):
        reply = await store.execute(request(), handle, authenticate=unauthorized)
        assert reply.status_code == 401
        assert not store._entries

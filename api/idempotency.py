"""Bounded replay of successful writes with a current access check."""

import asyncio
import hashlib
import re
from collections import OrderedDict
from dataclasses import dataclass, field
from time import monotonic

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse, Response


_KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{16,128}$")
_ARTICLE_WRITE = re.compile(r"/api/news/articles/[1-9][0-9]*/(photos|publish)")


@dataclass
class _Entry:
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    intent: tuple[int, bytes | None] | None = None
    status_code: int | None = None
    body: bytes = b""
    headers: list[tuple[bytes, bytes]] = field(default_factory=list)
    error: BaseException | None = None
    finished_at: float | None = None

    def claim_or_replay(self, revision: int, photo_digest: bytes | None = None) -> Response | None:
        """Only the first request can set the intent. Retries arrive after ready."""
        intent = (revision, photo_digest)
        if not self.ready.is_set():
            self.intent = intent
            return None
        if self.intent != intent:
            raise HTTPException(409, "С этим ключом уже выполнен другой запрос. Проверьте статью.")
        replay = Response(content=self.body, status_code=self.status_code)
        replay.raw_headers = list(self.headers)
        return replay


class IdempotencyStore:
    def __init__(
        self, ttl_seconds: int = 30, max_entries: int = 128, max_body_bytes: int = 192 * 1024
    ) -> None:
        self.ttl_seconds = ttl_seconds
        self.max_entries = max_entries
        self.max_body_bytes = max_body_bytes
        self._entries: OrderedDict[tuple[int, str, str, str], _Entry] = OrderedDict()
        self._lock = asyncio.Lock()

    async def execute(self, request: Request, call_next, *, authenticate) -> Response:
        path = request.url.path
        method = request.method
        if (method not in {"POST", "PUT", "PATCH", "DELETE"}
                or path.startswith(("/api/ball/", "/api/messenger/"))
                or (method == "PATCH" and path == "/api/profile/me")):
            return await call_next(request)
        raw_key = request.headers.get("Idempotency-Key", "")
        if not raw_key:
            return await call_next(request)
        if not _KEY_RE.fullmatch(raw_key):
            return JSONResponse(status_code=400, content={"detail": "Некорректный ключ идемпотентности"})
        # Event creation now uses a transaction-bound receipt. Let the endpoint
        # check the current body and permissions even on an immediate retry.
        if method != "POST" or not _ARTICLE_WRITE.fullmatch(path):
            return await call_next(request)
        actor_id = await authenticate(request)
        if isinstance(actor_id, Response):
            return actor_id
        credential = hashlib.sha256((request.headers.get("Authorization", "") + "\0" +
                                     request.headers.get("Cookie", "")).encode()).hexdigest()
        cache_key = (actor_id, credential, path, raw_key)
        async with self._lock:
            cutoff = monotonic() - self.ttl_seconds
            for key, cached in list(self._entries.items()):
                if cached.finished_at is not None and cached.finished_at < cutoff:
                    self._entries.pop(key)
            entry = self._entries.get(cache_key)
            owner = entry is None
            if owner:
                # The same account can have multiple valid login credentials.
                active = sum(k[0] == actor_id and not v.ready.is_set() for k, v in self._entries.items())
                if active >= 8:
                    return JSONResponse(
                        status_code=429, content={"detail": "Дождитесь завершения предыдущих запросов"},
                        headers={"Retry-After": "2"},
                    )
                # A long upload may outlive the TTL. Never evict active work.
                while len(self._entries) >= self.max_entries:
                    completed = next((k for k, v in self._entries.items() if v.ready.is_set()), None)
                    if completed is None:
                        return JSONResponse(
                            status_code=503, content={"detail": "Сервер занят. Повторите запрос через несколько секунд"},
                            headers={"Retry-After": "2"},
                        )
                    self._entries.pop(completed)
                entry = _Entry()
                self._entries[cache_key] = entry
            else:
                self._entries.move_to_end(cache_key)

        request.state.article_operation = entry
        if not owner:
            await entry.ready.wait()
            if entry.error is not None:
                raise entry.error
            if entry.status_code is None:
                return JSONResponse(status_code=409, content={"detail": "Проверьте результат перед повтором запроса"})
            # Reuse the route's normal body parsing, validation and authentication.
            # The article handler checks permission on the resulting article and
            # verifies the submitted revision and file before returning the reply.
            request.state.idempotency_replay = True
            return await call_next(request)

        try:
            response = await call_next(request)
            length = response.headers.get("content-length", "")
            # Only explicit JSON routes reach the store. Their serializer states
            # the length before streaming, so retained bodies have a fixed cap.
            if (not 200 <= response.status_code < 300 or "set-cookie" in response.headers
                    or not length.isascii() or not length.isdecimal() or len(length) > 9
                    or int(length) > self.max_body_bytes):
                async with self._lock:
                    self._entries.pop(cache_key)
                return response
            body = b"".join([chunk async for chunk in response.body_iterator])
            result = Response(content=body, status_code=response.status_code, background=response.background)
            result.raw_headers = list(response.raw_headers)
            if len(body) <= self.max_body_bytes:
                entry.status_code = response.status_code
                entry.body = body
                entry.headers = list(result.raw_headers)
            else:
                async with self._lock:
                    self._entries.pop(cache_key)
            return result
        except BaseException as exc:
            entry.error = exc
            async with self._lock:
                self._entries.pop(cache_key, None)
            raise
        finally:
            entry.finished_at = monotonic()
            entry.ready.set()


idempotency_store = IdempotencyStore()

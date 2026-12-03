"""Search published encrypted content without a plaintext index on disk."""
import asyncio
from collections import OrderedDict
import json
import sys
import time
import unicodedata
from weakref import WeakKeyDictionary

from sqlalchemy import select

from database.models import NewsPost


CACHE_BYTES = 16 * 1024 * 1024
CACHE_SECONDS = 300
BATCH_SIZE = 25
_caches = WeakKeyDictionary()


def normalize(value: str) -> str:
    return unicodedata.normalize("NFKC", value).casefold().replace("\u0451", "\u0435")


def article_text(encoded: str | None) -> str:
    """Read visible text, including captions, but never URLs or media metadata."""
    try:
        nodes = json.loads(encoded or "[]")
    except (ValueError, TypeError):
        return ""
    parts = []

    def walk(node, depth=0):
        if depth > 12:
            return
        if isinstance(node, str):
            parts.append(node)
        elif isinstance(node, dict):
            for child in node.get("children", []):
                walk(child, depth + 1)
            if node.get("tag") in {"p", "h3", "h4", "blockquote", "li", "figcaption", "br", "hr"}:
                parts.append("\n")

    if isinstance(nodes, list):
        for node in nodes:
            walk(node)
    return "".join(parts)


class SearchCache:
    def __init__(self):
        self.documents = OrderedDict()
        self.size = 0

    def get(self, version):
        entry = self.documents.get(version)
        if entry is None:
            return None
        text, normalized, size, expires = entry
        if expires <= time.monotonic():
            self.documents.pop(version)
            self.size -= size
            return None
        self.documents.move_to_end(version)
        return text, normalized

    def put(self, version, text):
        normalized = normalize(text)
        size = sys.getsizeof(text) + sys.getsizeof(normalized) + 256
        if size <= CACHE_BYTES:
            previous = self.documents.pop(version, None)
            if previous:
                self.size -= previous[2]
            while self.documents and self.size + size > CACHE_BYTES:
                _, removed = self.documents.popitem(last=False)
                self.size -= removed[2]
            self.documents[version] = (text, normalized, size, time.monotonic() + CACHE_SECONDS)
            self.size += size
        return text, normalized


def clear_search_cache():
    _caches.clear()


def _document(row):
    return "\n".join(value for value in (
        row.article_title, row.article_summary, row.byline, row.text,
        article_text(row.article_content) if row.content_kind == "article" else None,
    ) if value)


def _excerpt(text, normalized, terms):
    if not terms:
        return ""
    position = max(normalized.find(term) for term in terms)
    start = max(0, position - 65)
    end = min(len(text), start + 240)
    return ("\u2026" if start else "") + " ".join(text[start:end].split()) + ("\u2026" if end < len(text) else "")


async def search_news(session, *, query, kind="all", offset=0, limit=20, disconnected=None):
    """Validate publication/version metadata each time; decrypt only cache misses.

    Metadata is streamed in newest-first order. Full article documents and media
    are never sent to the browser by this function. The shared cache has a hard
    memory limit and belongs to the database engine of the current process.
    """
    terms = normalize(query).split()
    cache = _caches.setdefault(session.bind, SearchCache())
    metadata = select(NewsPost.id, NewsPost.article_revision, NewsPost.article_updated_at, NewsPost.created_at).where(
        NewsPost.publication_state == "published"
    ).order_by(NewsPost.created_at.desc(), NewsPost.id.desc())
    if kind == "articles":
        metadata = metadata.where(NewsPost.content_kind == "article")
    if not terms:
        rows = (await session.execute(metadata.offset(offset).limit(limit + 1))).all()
        return [(row.id, "") for row in rows[:limit]], len(rows) > limit
    matches = []
    skipped = 0
    stream = await session.stream(metadata.execution_options(yield_per=BATCH_SIZE))
    try:
        async for batch in stream.partitions(BATCH_SIZE):
            if disconnected and await disconnected():
                return [], False
            versions = {row.id: tuple(row) for row in batch}
            documents = {row.id: cache.get(versions[row.id]) for row in batch}
            missing = [post_id for post_id, document in documents.items() if document is None]
            if missing:
                rows = (await session.execute(select(
                    NewsPost.id, NewsPost.text, NewsPost.article_title, NewsPost.article_summary,
                    NewsPost.byline, NewsPost.content_kind, NewsPost.article_content,
                    NewsPost.article_revision, NewsPost.article_updated_at, NewsPost.created_at,
                ).where(NewsPost.id.in_(missing), NewsPost.publication_state == "published"))).all()
                for row in rows:
                    version = (row.id, row.article_revision, row.article_updated_at, row.created_at)
                    # Do not cache a concurrent edit under its previous revision.
                    document = cache.put(version, _document(row))
                    documents[row.id] = document
            for row in batch:
                document = documents[row.id]
                if document is None or not all(term in document[1] for term in terms):
                    continue
                if skipped < offset:
                    skipped += 1
                    continue
                matches.append((row.id, _excerpt(*document, terms)))
                if len(matches) > limit:
                    return matches[:limit], True
            # Give other requests time between bounded decryption batches.
            await asyncio.sleep(0)
    finally:
        await stream.close()
    return matches, False

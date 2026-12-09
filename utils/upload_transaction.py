"""Remove new upload files if their database transaction is rolled back/closed."""
import asyncio
import logging

from anyio import CancelScope
from sqlalchemy import event
from sqlalchemy.exc import DBAPIError

logger = logging.getLogger(__name__)
_KEY = "new_upload_paths"


def track_upload(session, path):
    sync = session.sync_session
    if not sync.info.get("upload_cleanup_installed"):
        sync.info["upload_cleanup_installed"] = True
        event.listen(sync, "after_commit", _committed)
        event.listen(sync, "after_transaction_end", _ended)
    sync.info.setdefault(_KEY, set()).add(path)


def untrack_upload(session, path):
    """Keep this file when the database may already reference it."""
    paths = session.sync_session.info.get(_KEY)
    if paths is not None:
        paths.discard(path)


async def write_tracked_upload(session, path, payload, writer):
    writing = asyncio.create_task(asyncio.to_thread(writer, path, payload))
    try:
        await asyncio.shield(writing)
    except asyncio.CancelledError:
        # A worker may still be writing after the request session closes.
        def cleanup(completed):
            if not completed.cancelled() and completed.exception() is None:
                _remove_file(path, "Could not remove a cancelled upload")

        writing.add_done_callback(cleanup)
        raise
    track_upload(session, path)


async def commit_upload(session, target, *, superseded=None):
    # A failed flush has not committed. A lost COMMIT acknowledgement may
    # still leave the database pointing at the new file.
    await session.flush()

    async def commit():
        try:
            await session.commit()
        except (DBAPIError, ConnectionError, TimeoutError, asyncio.CancelledError) as error:
            if target is not None and (
                not isinstance(error, DBAPIError)
                or error.connection_invalidated
                or getattr(error.orig, "sqlstate", None) in {"08007", "40003"}
            ):
                untrack_upload(session, target)
                logger.warning("Kept an upload after an indeterminate database commit")
            raise
        if superseded is not None:
            _remove_file(superseded, "Could not remove a superseded upload")

    committing = asyncio.create_task(commit())
    try:
        await asyncio.shield(committing)
    except asyncio.CancelledError:
        # Keep the transaction alive until COMMIT settles, including on a
        # repeated cancellation of the request.
        with CancelScope(shield=True):
            while not committing.done():
                try:
                    await asyncio.shield(committing)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break
            if not committing.cancelled():
                committing.exception()
        raise


def _remove_file(path, failure):
    try:
        path.unlink(missing_ok=True)
    except OSError:
        logger.warning(failure)


def _committed(session):
    session.info.pop(_KEY, None)


def _ended(session, transaction):
    if transaction.parent is not None:
        return
    for path in session.info.pop(_KEY, set()):
        _remove_file(path, "Could not remove a rolled-back upload")

"""Measure real browser history paging on a new loopback-only encrypted demo database."""
import argparse
import asyncio
import base64
import http.client
import json
import multiprocessing
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time

from scripts import audit_preview

COUNT = 10_000
NEEDLE_AT = 401
NEEDLE = "Архивная смета декабрьского бала"


async def populate(directory: Path):
    from database.db import async_session, engine
    from database.messaging_models import MessagingConversation, MessagingMessage
    from database.models import User
    from services import messaging
    from services.messaging.access import now
    from sqlalchemy import insert, select

    await audit_preview.seed(directory)
    async with async_session() as db:
        participant = await db.scalar(select(User).where(User.telegram_id == audit_preview.ACCOUNTS["participant"]))
        leader = await db.scalar(select(User).where(User.telegram_id == audit_preview.ACCOUNTS["leader"]))
        room = await messaging.create_room(db, leader, "group", "Архив учебного региона", [participant.id])
        await messaging.membership(db, participant, room["id"], "accept")
        conversation = await db.get(MessagingConversation, room["id"])
        created = now()
        for start in range(1, COUNT + 1, 250):
            await db.execute(insert(MessagingMessage), [
                {
                    "author_id": leader.id if seq % 2 else participant.id,
                    "conversation_id": room["id"],
                    "seq": seq,
                    "client_message_id": f"history-fixture-{seq}",
                    "request_digest": "synthetic history fixture",
                    "body": NEEDLE if seq == NEEDLE_AT else f"Запись учебной переписки № {seq}",
                    "created_at": created,
                }
                for seq in range(start, min(start + 250, COUNT + 1))
            ])
        conversation.latest_seq = COUNT
        await db.commit()
    await engine.dispose()
    return room["id"]


def wait_ready(worker, port):
    deadline = time.monotonic() + 40
    while worker.is_alive() and time.monotonic() < deadline:
        connection = http.client.HTTPConnection(audit_preview.HOST, port, timeout=1)
        try:
            connection.request("GET", "/readyz")
            if connection.getresponse().status == 200:
                return
        except OSError:
            pass
        finally:
            connection.close()
        time.sleep(0.1)
    raise RuntimeError("The temporary cabinet API did not become ready")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path("test-artifacts/messenger-history"))
    args = parser.parse_args()
    output = args.out.resolve()
    output.mkdir(parents=True, exist_ok=True)
    browser_settings = {key: value for key, value in os.environ.items() if key in {
        "NODE_PATH", "CABINET_PLAYWRIGHT_PATH", "PLAYWRIGHT_CHROMIUM_CHANNEL", "PLAYWRIGHT_BROWSERS_PATH",
    }}
    with tempfile.TemporaryDirectory(prefix="cabinet-history-") as raw, socket.socket() as listener:
        directory = Path(raw)
        listener.bind((audit_preview.HOST, 0))
        port = listener.getsockname()[1]
        key = base64.urlsafe_b64encode(secrets.token_bytes(64)).decode("ascii")
        with os.fdopen(os.open(directory / "key.json", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
            json.dump({"active": "demo", "keys": {"demo": key}}, stream)
        (directory / "media.key").write_text(secrets.token_hex(32), encoding="ascii")
        audit_preview.configure(directory, "participant", port)
        room_id = asyncio.run(populate(directory))
        worker = multiprocessing.get_context("spawn").Process(
            target=audit_preview.serve, args=(directory, "participant", listener)
        )
        worker.start()
        try:
            wait_ready(worker, port)
            subprocess.run(
                ["node", str(audit_preview.ROOT / "scripts" / "qa_messenger_history.cjs"),
                 str(output), str(port), str(room_id), str(COUNT), NEEDLE, str(NEEDLE_AT)],
                check=True, cwd=audit_preview.ROOT, env={**os.environ, **browser_settings},
            )
        finally:
            if worker.is_alive():
                worker.terminate()
            worker.join()


if __name__ == "__main__":
    main()

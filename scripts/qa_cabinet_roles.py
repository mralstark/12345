"""Exercise browser sessions on ONE loopback API, with synthetic DB, accounts and keys."""
import argparse
import asyncio
import base64
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--source", type=Path, default=ROOT, help="also accepts the clean baseline checkout")
    parser.add_argument("--measure-only", action="store_true")
    args = parser.parse_args()
    source = args.source.resolve()
    output = args.out.resolve()
    output.mkdir(parents=True, exist_ok=True)
    sys.path.insert(0, str(source))
    # Running via -m already imports the current checkout's scripts package.
    # A separate checkout needs its own namespace, config and asset path.
    sys.modules.pop("scripts", None)
    from scripts import audit_preview
    if Path(audit_preview.__file__).resolve().parents[1] != source:
        raise RuntimeError("Role fixture imported from a different checkout")
    ACCOUNTS, configure, seed = audit_preview.ACCOUNTS, audit_preview.configure, audit_preview.seed

    browser_env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "WINDIR",
        "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "TEMP", "TMP", "TMPDIR", "SYSTEMDRIVE", "COMSPEC", "NODE_PATH", "CABINET_PLAYWRIGHT_PATH",
        "PLAYWRIGHT_BROWSERS_PATH", "PLAYWRIGHT_CHROMIUM_CHANNEL", "PRODUCT_BROWSER"}}
    with tempfile.TemporaryDirectory(prefix="cabinet-role-audit-") as raw, socket.socket() as listener, ExitStack() as fixtures:
        directory = Path(raw).resolve()
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        browser_env["CABINET_QA_ORIGIN"] = f"http://127.0.0.1:{port}"
        key = directory / "key.json"
        with os.fdopen(os.open(key, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
            json.dump({"active":"demo","keys":{"demo":base64.urlsafe_b64encode(secrets.token_bytes(64)).decode()}}, stream)
        (directory/"media.key").write_text(secrets.token_hex(32), encoding="ascii")
        configure(directory, "guest", port)
        from database.db import async_session, engine
        from database.models import User
        from services.browser_login import approve, COOKIE_NAME, create_session
        from sqlalchemy import select
        import uvicorn
        from api.main import app, WEBAPP_DIR
        if not args.measure_only:
            audit_preview.register_gallery(app)
            from fastapi import HTTPException
            from api.routers import documents

            commit = getattr(documents, "commit_upload", None)
            if commit is not None:
                failed_reply = False

                async def fail_first_document_reply(session, target, *, superseded=None):
                    nonlocal failed_reply
                    await commit(session, target, superseded=superseded)
                    if target is not None and not failed_reply:
                        failed_reply = True
                        raise HTTPException(503, "Учебный обрыв ответа после сохранения")

                fixtures.enter_context(patch.object(documents, "commit_upload", fail_first_document_reply))
                browser_env["CABINET_QA_DOCUMENT_RETRY"] = "1"
        if WEBAPP_DIR.resolve() != source / 'webapp':
            raise RuntimeError('Serving assets from a different checkout')

        async def create_accounts():
            await seed(directory)
            accounts = {}
            async with async_session() as session:
                for role, identity in ACCOUNTS.items():
                    if identity is None:
                        continue
                    user = await session.scalar(select(User).where(User.telegram_id == identity))
                    if user is None:
                        raise AssertionError(f"Missing fixture for {role}")
                    cookie, grant, _ = await create_session()
                    assert await approve(grant, user)
                    accounts[role] = {"name":COOKIE_NAME,"value":cookie, "id":user.id, "role":user.role}
            await engine.dispose()
            return accounts

        accounts = asyncio.run(create_accounts())
        server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", access_log=False, log_level="warning"))
        thread = threading.Thread(target=server.run, kwargs={"sockets":[listener]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 30
            while not server.started and thread.is_alive() and time.monotonic() < deadline:
                time.sleep(.1)
            if not server.started:
                raise RuntimeError("The isolated test API did not start")
            browser_env["CABINET_QA_REVISION"] = subprocess.check_output(
                ["git","rev-parse","HEAD"], cwd=source, text=True).strip()
            command = ["node", str(ROOT/"scripts/check_cabinet_roles.cjs"), str(output)]
            if args.measure_only:
                command.append("--measure-only")
            # Secrets from this disposable DB are passed over stdin, never to the log or URL.
            result = subprocess.run(command, input=json.dumps(accounts).encode(), env=browser_env, cwd=ROOT)
        finally:
            server.should_exit = True
            thread.join(30)
            if thread.is_alive():
                raise RuntimeError("Test API did not stop")
            asyncio.run(engine.dispose())
        return result.returncode


if __name__ == "__main__":
    sys.exit(main())

"""Optional real reverse proxy acceptance: opt in with MESSENGER_TEST_NGINX pointing to nginx."""

import asyncio
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
from time import monotonic

import httpx
import pytest
import pytest_asyncio
import uvicorn

from api.main import app
from database.db import check_database_encryption
from tests.test_auth import build_init_data

ROOT = Path(__file__).resolve().parents[1]
BINARY = os.getenv("MESSENGER_TEST_NGINX")
pytestmark = pytest.mark.skipif(
    not BINARY, reason="Set MESSENGER_TEST_NGINX to a local nginx binary for proxy acceptance"
)


@pytest_asyncio.fixture
async def encryption_header(clean_db):
    await check_database_encryption()


def listener():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    return sock


async def test_real_nginx_upload_long_poll_and_grant_revocation(encryption_header, world, tmp_path):
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    version = subprocess.run(
        [BINARY, "-v"], capture_output=True, timeout=8, check=True, creationflags=flags
    )
    version = (version.stderr + version.stdout).decode().strip()
    for folder in ("logs", "temp", "conf"):
        (tmp_path / folder).mkdir()
    with listener() as api, listener() as proxy:
        backend = api.getsockname()[1]
        port = proxy.getsockname()[1]
        proxy.close()
        template = (ROOT / "deploy/nginx-bratstvo.conf").read_text(encoding="utf-8")
        # Production directives are tested intact. Substitute the host, loopback listener,
        # upstream and log location for this isolated, unprivileged process.
        host = (
            template.replace("listen 80;", "listen 127.0.0.1:" + str(port) + ";")
            .replace("listen [::]:80;", "")
            .replace("__DOMAIN__", "localhost")
            .replace("__PORT__", str(backend))
            .replace("/var/log/nginx/bratstvo.access.log", "logs/access.log")
        )
        conf = (
            "daemon off; master_process off; worker_processes 1; pid logs/nginx.pid; "
            "error_log logs/error.log; events { worker_connections 128; }\nhttp {\n"
            "access_log logs/access.log; client_body_temp_path temp/client; proxy_temp_path temp/proxy; "
            "fastcgi_temp_path temp/fastcgi; uwsgi_temp_path temp/uwsgi; scgi_temp_path temp/scgi;\n"
            + host
            + "\n}\n"
        )
        (tmp_path / "conf/nginx.conf").write_text(conf, encoding="utf-8")
        cmd = [BINARY, "-p", tmp_path.as_posix() + "/", "-c", "conf/nginx.conf"]
        tested = subprocess.run(
            cmd + ["-t"], cwd=tmp_path, capture_output=True, timeout=12, creationflags=flags
        )
        assert tested.returncode == 0, tested.stderr.decode(errors="replace")
        server = uvicorn.Server(
            uvicorn.Config(app, access_log=False, lifespan="off", log_level="critical")
        )
        running = asyncio.create_task(server.serve(sockets=[api]))
        nginx = subprocess.Popen(
            cmd,
            cwd=tmp_path,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
        )
        result = {"nginx": version, "vhost_sha256": hashlib.sha256(template.encode()).hexdigest()}
        try:
            async with httpx.AsyncClient(
                base_url=f"http://127.0.0.1:{port}", timeout=10, trust_env=False
            ) as c:
                deadline = monotonic() + 8
                while True:
                    try:
                        resp = await c.get("/readyz")
                        if resp.status_code == 200:
                            break
                    except httpx.TransportError:
                        pass
                    assert monotonic() < deadline, "Local API/proxy did not become ready"
                    await asyncio.sleep(0.2)
                result["ready"] = resp.status_code
                assert (await c.get("/api/messenger/conversations")).status_code == 401
                assert "microphone=(self)" in (await c.get("/")).headers["permissions-policy"]

                def headers(tid):
                    return {"Authorization": "tma " + build_init_data(user=json.dumps({"id": tid}))}

                author = headers(world["leader_moscow"].telegram_id)
                reader = headers(world["coordinator"].telegram_id)
                create = await c.post(
                    "/api/messenger/conversations",
                    headers=author,
                    json={
                        "kind": "group",
                        "title": "Проверка прокси",
                        "member_ids": [world["coordinator"].id],
                    },
                )
                assert create.status_code == 200, create.text
                base = "/api/messenger/conversations/" + str(create.json()["id"])
                assert (await c.post(base + "/accept", headers=reader)).status_code == 200
                content = b"synthetic-check\n" * 50000
                file = await c.post(
                    base + "/attachments",
                    content=content,
                    headers={**author, "X-Upload-Name": "check.txt"},
                )
                assert file.status_code == 200, file.text
                link = base + "/attachments/" + file.json()["id"]
                cursor = (await c.get(base, headers=reader)).json()["cursor"]
                waiting = asyncio.create_task(
                    c.get(base + "/events", headers=reader, params={"after": cursor, "wait": 5})
                )
                await asyncio.sleep(0.15)
                t = monotonic()
                sent = await c.post(
                    base + "/messages",
                    headers=author,
                    json={
                        "text": "Файл для проверки",
                        "client_message_id": "proxy-exchange-01",
                        "attachment_ids": [file.json()["id"]],
                    },
                )
                assert sent.status_code == 200, sent.text
                received = await waiting
                assert received.status_code == 200
                assert any(
                    e.get("message_id") == sent.json()["id"] for e in received.json()["events"]
                )
                result.update(
                    upload_bytes=len(content), event_after_send_ms=round((monotonic() - t) * 1000)
                )
                part = await c.get(link, headers={**reader, "Range": "bytes=10-23"})
                assert part.status_code == 206 and part.content == content[10:24]
                result.update(range_status=part.status_code, range_verified=True)
                waiting = asyncio.create_task(
                    c.get(
                        base + "/events",
                        headers=reader,
                        params={"after": received.json()["cursor"], "wait": 1},
                    )
                )
                await asyncio.sleep(0.15)
                removed = await c.delete(
                    base + f"/members/{world['coordinator'].id}", headers=author
                )
                assert removed.status_code == 200
                revoked = (await waiting).status_code
                file_revoked = (
                    await c.get(link, headers={**reader, "Range": "bytes=0-8"})
                ).status_code
                assert revoked == 404 and file_revoked == 404
                result.update(
                    revoked_open_subscription=revoked, revoked_range=file_revoked, anonymous=401
                )
        finally:
            server.should_exit = True
            try:
                await asyncio.wait_for(running, 10)
            finally:
                nginx.terminate()
                nginx.wait(timeout=8)
    output = os.getenv("REBUILD_PROXY_EVIDENCE")
    if output:
        evidence = Path(output)
        evidence.parent.mkdir(parents=True, exist_ok=True)
        evidence.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")

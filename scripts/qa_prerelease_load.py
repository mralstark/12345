"""Bounded read-only HTTP exercise of one disposable cabinet, never a remote site.

Run from the checkout with python -B -m scripts.qa_prerelease_load --out <directory>.
Each measured stage replays the same set of synthetic sessions. The concurrency
limit is the number of people navigating at once, with one request per person.
"""

import argparse
import asyncio
import base64
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
from math import ceil
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
from time import perf_counter

from scripts import audit_preview


ROOT = Path(__file__).resolve().parents[1]
LEVELS = (1, 4, 8, 16)


@dataclass(frozen=True)
class Visit:
    name: str
    path: str
    expected: int
    check: Callable[[dict], bool] = field(repr=False)


@dataclass(frozen=True)
class Session:
    cookie: str = field(repr=False)
    screens: tuple[Visit, ...]
    boundaries: tuple[Visit, ...]


def same_ids(rows, expected):
    return len(rows) == len(expected) and {row["id"] for row in rows} == expected


def plan(user, cookie, member, moscow, petersburg, members, tasks, events, shared):
    """Expected memberships come from the fixture, independently of the API."""
    participant = user.role == "participant"
    all_regions = user.role in {"superuser", "coordinator", "federal"}
    regions = {moscow, petersburg} if all_regions else {moscow}
    if participant:
        regions = set()
    editable = regions if user.role in {"leader", "cell_leader", "superuser"} else set()
    inbox = {t.id for t in tasks if t.to_user_id == user.id}
    calendar = {e.id for e in events if e.region_id == member.region_id}

    def roster(region):
        url = f"/api/members?region_id={region}"
        if region not in regions:
            name = "participant_roster" if participant else "other_region"
            return Visit(name, url, 403, denied)
        cell = member.cell_id if user.role == "cell_leader" else None
        visible = {m.id for m in members if m.region_id == region and (cell is None or m.cell_id == cell)}
        return Visit("cell_roster" if cell else "region_roster", url, 200,
                     lambda d: same_ids(d["items"], visible) and all(
                         row["region_id"] == region and (cell is None or row["cell_id"] == cell)
                         for row in d["items"]))

    def denied(data):
        return set(data) == {"detail"} and isinstance(data["detail"], str)

    screens = (
        Visit("account", "/api/me", 200, lambda d:
              d["id"] == user.id and d["role"] == user.role and same_ids(d["regions"], regions)
              and set(d["editable_region_ids"]) == editable),
        Visit("feed", "/api/news?personal=true", 200,
              lambda d: isinstance(d["items"], list) and d["can_post"] is False),
        Visit("tasks", "/api/tasks?personal=true", 200, lambda d:
              same_ids(d["items"], inbox) and all(row["to_user_id"] == user.id for row in d["items"])),
        Visit("events", "/api/events/mine?scope=all", 200, lambda d:
              same_ids(d["items"], calendar) and all("planned_budget" not in row for row in d["items"])),
        Visit("profile", "/api/profile/me", 200,
              lambda d: d["id"] == member.id and d["region_id"] == member.region_id)
        if participant else roster(moscow),
    )
    task_path = f"/api/tasks/entry/{shared.id}"
    box = "inbox" if user.id == shared.to_user_id else "outbox" if user.id == shared.from_user_id else None
    task = (Visit("own_task", task_path, 200, lambda d: d["item"]["id"] == shared.id and d["box"] == box)
            if box else Visit("unrelated_task", task_path, 404, denied))
    return Session(cookie, screens, (task, roster(petersburg), roster(moscow)))


async def prepare(directory):
    from database.db import async_session
    from database.models import Event, Member, Region, Task, User
    from services.browser_login import approve, create_session
    from sqlalchemy import select

    await audit_preview.seed(directory)
    async with async_session() as db:
        regions = {r.name: r.id for r in await db.scalars(select(Region))}
        moscow, petersburg = regions["Москва"], regions["Санкт-Петербург"]
        users = {u.telegram_id: u for u in await db.scalars(select(User))}
        actors = [users[number] for number in audit_preview.ACCOUNTS.values() if number is not None]
        for index in range(max(LEVELS) - len(actors)):
            name = f"Учебный участник {index + 1}"
            actor = User(telegram_id=910000 + index, full_name=name, role="participant")
            actor.member = Member(region_id=petersburg, full_name=name, status="member")
            db.add(actor)
            actors.append(actor)
        await db.commit()
        members = {m.id: m for m in await db.scalars(select(Member).where(Member.is_active.is_(True)))}
        tasks = list(await db.scalars(select(Task)))
        events = list(await db.scalars(select(Event)))
        recipient = users[audit_preview.ACCOUNTS["participant"]]
        shared = next(t for t in tasks if t.to_user_id == recipient.id)
    sessions = []
    for actor in actors:
        cookie, grant, _ = await create_session()
        if not await approve(grant, actor):
            raise RuntimeError("Could not approve a synthetic session")
        sessions.append(plan(actor, cookie, members[actor.member_id], moscow, petersburg,
                             members.values(), tasks, events, shared))
    return sessions


def summarize(samples):
    elapsed = sorted(ms for status, ms, error in samples if not error)
    return {
        "attempts": len(samples),
        "passed": len(elapsed),
        "failed": len(samples) - len(elapsed),
        "statuses": dict(Counter(status for status, _, _ in samples)),
        "errors": dict(Counter(error for _, _, error in samples if error)),
        "ms": {f"p{q}": round(elapsed[ceil(len(elapsed) * q / 100) - 1], 2) if elapsed else None
               for q in (50, 75, 95)},
    }


async def stage(client, sessions, limit, rounds, *, access=False):
    from aiohttp import ClientError
    from services.browser_login import COOKIE_NAME

    samples = []
    gate = asyncio.Semaphore(limit)

    async def visit(actor):
        async with gate:
            for case in actor.boundaries if access else actor.screens:
                status, error = None, None
                start = perf_counter()
                try:
                    async with client.get(case.path, headers={"Cookie": f"{COOKIE_NAME}={actor.cookie}"},
                                          allow_redirects=False) as response:
                        status = response.status
                        raw = await response.read()
                        if status != case.expected:
                            error = "unexpected_status"
                        elif not case.check(json.loads(raw)):
                            error = "unexpected_scope_or_payload"
                except (TimeoutError, ClientError) as exc:
                    error = "timeout" if isinstance(exc, TimeoutError) else "transport"
                except (ValueError, KeyError, TypeError):
                    error = "invalid_response"
                latency = (perf_counter() - start) * 1000
                samples.append((case.name, (str(status or "none"), latency, error)))

    started = perf_counter()
    for _ in range(rounds):
        await asyncio.gather(*(visit(actor) for actor in sessions))
    duration = perf_counter() - started
    result = summarize([row for _, row in samples])
    result.update(concurrency=limit, rounds=rounds, elapsed_s=round(duration, 3),
                  attempts_per_s=round(len(samples) / duration, 2),
                  by_scenario={name: summarize([row for key, row in samples if key == name])
                               for name in sorted({key for key, _ in samples})})
    label = "permissions" if access else "screens"
    print(f"{label} concurrency={limit} passed={result['passed']}/{result['attempts']} ms={result['ms']}", flush=True)
    return result


async def run(directory, listener, rounds):
    import aiohttp
    import config
    import uvicorn
    from api.auth import DEV_TELEGRAM_ID
    from api.main import app
    from database.db import engine

    host, port = listener.getsockname()
    if (host != "127.0.0.1" or config.APP_ENV != "test" or config.BOT_TOKEN or DEV_TELEGRAM_ID
            or engine.url.drivername != "sqlite+aiosqlite"
            or Path(engine.url.database).resolve() != (directory / "demo.db").resolve()):
        raise RuntimeError("The isolated test configuration was not applied")

    sessions = await prepare(directory)
    server = uvicorn.Server(uvicorn.Config(app, host=host, access_log=False, proxy_headers=False, log_level="warning"))
    worker = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(30):
            while not server.started:
                if worker.done():
                    raise RuntimeError("The isolated server stopped during startup")
                await asyncio.sleep(.05)
        async with aiohttp.ClientSession(
            base_url=f"http://127.0.0.1:{port}", trust_env=False, cookie_jar=aiohttp.DummyCookieJar(),
            timeout=aiohttp.ClientTimeout(total=15), connector=aiohttp.TCPConnector(limit=max(LEVELS)),
        ) as client:
            async def ready():
                async with client.get("/readyz", allow_redirects=False) as response:
                    return response.status == 200 and await response.json() == {"status": "ok"}

            if not await ready():
                raise RuntimeError("Database or encryption readiness failed")
            async with client.get("/api/me", allow_redirects=False) as response:
                guest = response.status
            print("Warm-up", flush=True)
            warmup = await stage(client, sessions, max(LEVELS), 1)
            stages = [await stage(client, sessions, level, rounds) for level in LEVELS]
            permissions = await stage(client, sessions, max(LEVELS), 1, access=True)
            final_ready = await ready()
            return {
                "passed": guest == 401 and final_ready and not any(s["failed"] for s in [warmup, *stages, permissions]),
                "environment": "Single local process, synthetic sessions, Uvicorn loopback HTTP, SQLite",
                "accounts": len(sessions), "anonymous_me_status": guest, "ready_after": final_ready,
                "latency": "Nearest-rank milliseconds for requests matching expectations, including payload checks",
                "warmup": warmup, "stages": stages, "permissions": permissions,
            }
    finally:
        server.should_exit = True
        await worker
        await engine.dispose()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="directory for the aggregate report")
    parser.add_argument("--rounds", type=int, choices=range(1, 6), default=2)
    args = parser.parse_args()
    output = args.out.resolve()
    output.mkdir(parents=True, exist_ok=True)
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    modified = bool(subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT))
    start = datetime.now(timezone.utc).isoformat()
    with tempfile.TemporaryDirectory(prefix="cabinet-load-") as raw, socket.socket() as listener:
        directory = Path(raw).resolve()
        listener.bind(("127.0.0.1", 0))
        key = base64.urlsafe_b64encode(secrets.token_bytes(64)).decode("ascii")
        with os.fdopen(os.open(directory / "key.json", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
            json.dump({"active": "demo", "keys": {"demo": key}}, stream)
        (directory / "media.key").write_text(secrets.token_hex(32), encoding="ascii")
        audit_preview.configure(directory, "guest", listener.getsockname()[1])
        report = asyncio.run(run(directory, listener, args.rounds))
    report.update(started_utc=start, revision=revision, working_tree_modified=modified)
    (output / "load.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())

"""Use only synthetic lesson IDs, media and accounts in release checks."""
import asyncio
import json

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from api.main import app
from database.models import BallCourseProgress, BallParticipant, Member, User
from tests.conftest import login
from tests.test_ball import participants  # noqa: F401 — shared synthetic participant fixture
from tests.test_auth import build_init_data
from services import ball_course


@pytest.fixture
def library(tmp_path, monkeypatch):
    root = tmp_path / "course"
    root.mkdir()
    monkeypatch.setenv("BALL_COURSE_MEDIA_DIR", str(root))
    for name in ("full.mp4", "section.mp4", "poster.jpg", "start.jpg", "end.jpg", "count.mp4", "choice.jpg"):
        (root / name).write_bytes(b"0123456789abcdefgh")
    dance = {"id": "sample", "video": "full.mp4", "poster": "poster.jpg", "audio": None,
             "chapters": [{"id": "first", "still": "start.jpg", "clip": "section.mp4"},
                          {"id": "last", "still": "end.jpg"}],
             "questions": [{"id": "hands", "chapter_id": "first", "clip": "count.mp4",
                            "options": [{"label": "A", "image": "choice.jpg"}, {"label": "B"}]}]}
    (root / "catalog.json").write_text(json.dumps({"version": 1, "dances": [dance]}), encoding="utf-8")
    return root


@pytest.fixture
async def invited(session, participants):
    grant = BallParticipant(user_id=participants["corporant"].id, invited=True)
    session.add(grant)
    await session.commit()
    return grant


COURSE = "/api/ball/course"


async def save(client, action="review", item="first", revision=0, value=True):
    return await client.put(COURSE + "/progress", json={
        "action": action, "item_id": item, "dance_id": "sample", "revision": revision, "value": value,
    })


async def test_first_login_after_course_launch_needs_no_provisioning(client, library, session, world):
    login(world["leader_moscow"])
    assert (await client.get(COURSE)).status_code == 200
    member = Member(region_id=world["moscow"].id, full_name="Новый участник", status="activist")
    session.add(member)
    await session.flush()
    user = User(member_id=member.id, full_name=member.full_name, role="participant", telegram_id=770021)
    session.add(user)
    await session.commit()
    login(user)
    profile = (await client.get("/api/me")).json()
    assert "can_manage_preparation" not in profile
    assert profile["ball"] == {"can_view_course": True, "can_manage": False, "invited": False}
    assert (await client.get(COURSE)).json()["progress"]["revision"] == 0
    assert (await save(client)).status_code == 200
    assert await session.scalar(select(BallParticipant.id)) is None
    assert (await client.get("/api/ball/admin")).status_code == 403


@pytest.mark.parametrize("role", ["academist", "cell_leader", "leader_moscow", "coordinator", "federal", "superuser"])
async def test_all_roles_can_learn_and_save_without_an_invitation(
    client, library, session, world, participants, role, monkeypatch,
):
    monkeypatch.setattr("config.BALL_MANAGEMENT_ENABLED", False)
    user = participants["academist"] if role == "academist" else world[role]
    if role != "academist":
        assert user.member_id is None
    header = {"Authorization": "tma " + build_init_data(user=json.dumps({"id": user.telegram_id}))}
    issued = await client.get(COURSE, headers=header)
    assert issued.status_code == 200 and issued.json()["progress"]["revision"] == 0
    assert ball_course.MEDIA_COOKIE in issued.cookies
    stream = await client.get(COURSE + "/media/section.mp4", headers={"Range": "bytes=3-5"})
    assert (stream.status_code, stream.content) == (206, b"345")
    ticket = await client.get(COURSE + "/playback/section.mp4", headers=header)
    assert ticket.status_code == 200
    client.cookies.clear()
    assert (await client.get(ticket.json()["url"])).status_code == 200
    assert (await client.get(COURSE + "/media/section.mp4")).status_code == 401
    login(user)
    result = await save(client, "practiced", "first")
    assert result.status_code == 200
    assert result.json()["practiced"] == [{"dance_id": "sample", "item_id": "first"}]
    assert (await client.get(COURSE)).json()["progress"] == result.json()
    login(participants["other_region"])
    assert (await client.get(COURSE)).json()["progress"]["practiced"] == []
    assert await session.scalar(select(BallParticipant.id)) is None


@pytest.mark.parametrize("scope", ["account", "member", "region"])
async def test_uninvited_account_loses_access_to_open_lesson_when_deactivated(
    client, library, session, world, participants, scope,
):
    user = participants["academist"]
    login(user)
    assert (await client.get(COURSE)).status_code == 200
    playback = COURSE + "/playback/section.mp4"
    ticket = (await client.get(playback)).json()["url"]
    assert (await client.get(ticket)).status_code == 200
    assert (await save(client)).status_code == 200
    member = await session.get(Member, user.member_id)
    scope_owner = {"account": user, "member": member, "region": world["moscow"]}[scope]
    scope_owner.is_active = False
    await session.commit()
    for path in (COURSE, playback, ticket, COURSE + "/media/section.mp4"):
        assert (await client.get(path)).status_code == 404
    assert (await save(client, revision=1, value=False)).status_code == 404
    assert (await session.get(BallCourseProgress, user.id)).revision == 1


async def test_catalog_ranges_and_retries_recheck_account_access(client, library, session, participants, invited):
    assert (await client.get(COURSE)).status_code == 401
    assert (await save(client)).status_code == 401
    login(participants["corporant"])
    catalog = (await client.get(COURSE)).json()
    assert len(catalog["dances"]) == 1 and catalog["progress"]["revision"] == 0
    for name in ("full.mp4", "poster.jpg", "start.jpg", "section.mp4", "count.mp4", "choice.jpg"):
        response = await client.get(COURSE + "/media/" + name, headers={"Range": "bytes=3-5"})
        assert (response.status_code, response.content) == (206, b"345")
        assert "no-store" in response.headers["cache-control"]
        assert response.headers["content-range"] == "bytes 3-5/18"
    assert (await client.head(COURSE + "/media/full.mp4")).content == b""
    (library / "unlisted.jpg").write_bytes(b"unlisted")
    for path in ("catalog.json", "unlisted.jpg"):
        assert (await client.get(COURSE + "/media/" + path)).status_code == 404
    assert (await save(client)).status_code == 200
    member = await session.get(Member, participants["corporant"].member_id)
    member.is_active = False
    await session.commit()
    for method, path in (("get", COURSE), ("head", COURSE + "/media/poster.jpg"), ("get", COURSE + "/media/full.mp4")):
        assert (await getattr(client, method)(path, headers={"Range": "bytes=0-4"})).status_code == 404
    assert (await save(client)).status_code == 404


async def test_private_asset_failure_keeps_catalog_and_other_materials_available(client, library, participants, invited):
    login(participants["corporant"])
    assert (await client.get(COURSE)).status_code == 200
    (library / "section.mp4").unlink()
    assert (await client.get(COURSE + "/media/section.mp4")).status_code == 404
    assert (await client.get(COURSE + "/media/start.jpg")).status_code == 200
    assert (await client.get(COURSE)).status_code == 200
    try:
        (library / "section.mp4").symlink_to(library.parent / "other-file")
    except OSError:
        return  # Windows accounts without symlink privileges still cover the missing-file behavior.
    (library.parent / "other-file").write_bytes(b"private")
    assert (await client.get(COURSE + "/media/section.mp4")).status_code == 404


async def test_marks_resume_reload_concurrent_retries_and_independent_participants(client, library, session, participants):
    login(participants["corporant"])
    first, retry = await asyncio.gather(save(client), save(client))
    assert [first.status_code, retry.status_code] == [200, 200]
    assert first.json() == retry.json()
    assert first.json()["review"] == [{"dance_id": "sample", "item_id": "first"}]
    assert (await save(client, "completed", "first", 1)).status_code == 422
    assert (await save(client, "completed", "hands", 1)).json()["revision"] == 2
    assert (await save(client, "practiced", "last", 2)).json()["revision"] == 3
    assert (await save(client, "resume", "last", 3)).json()["resume"]["chapter_id"] == "last"
    assert (await save(client, revision=4, value=False)).json()["review"] == []
    assert (await save(client, revision=0)).status_code == 409
    mine = (await client.get(COURSE)).json()["progress"]
    assert mine["revision"] == 5 and len(mine["completed"]) == len(mine["practiced"]) == 1
    assert mine["resume"] == {"dance_id": "sample", "chapter_id": "last"}
    assert not mine["review"]
    login(participants["academist"])
    other = (await client.get(COURSE)).json()["progress"]
    assert other == {"revision": 0, "resume": None, "review": [], "completed": [], "practiced": []}
    assert len((await session.scalars(select(BallCourseProgress))).all()) == 1


async def test_missing_manifest_is_visible_only_to_authenticated_accounts(client, library, participants, invited):
    (library / "catalog.json").unlink()
    assert (await client.get(COURSE)).status_code == 401
    login(participants["academist"])
    assert (await client.get(COURSE)).status_code == 503
    login(participants["corporant"])
    assert (await client.get(COURSE)).status_code == 503


async def test_native_video_cookie_scope_integrity_expiry_and_actor_priority(client, library, session,
                                                                           participants, invited, monkeypatch):
    target = participants["corporant"]
    path = COURSE + "/media/section.mp4"
    assert (await client.get(path)).status_code == 401
    header = {"Authorization": "tma " + build_init_data(user=json.dumps({"id": target.telegram_id}))}
    issued = await client.get(COURSE, headers=header)
    assert issued.status_code == 200
    cookie = issued.headers["set-cookie"]
    assert "HttpOnly" in cookie and "Max-Age=600" in cookie and "SameSite=strict" in cookie
    assert "Path=/api/ball/course/media/" in cookie
    token = issued.cookies[ball_course.MEDIA_COOKIE]
    stream = await client.get(path, headers={"Range": "bytes=0-4"})
    assert stream.status_code == 206 and stream.content == b"01234"
    assert stream.headers["x-accel-buffering"] == "no"
    assert (await client.get(COURSE)).status_code == 401
    assert (await client.get("/api/me", headers={"Cookie": f"{ball_course.MEDIA_COOKIE}={token}"})).status_code == 401
    assert (await client.get(path, headers={"Authorization": "bad credential"})).status_code == 401
    other = {"Authorization": "tma " + build_init_data(user=json.dumps({"id": participants["academist"].telegram_id}))}
    assert (await client.get(path, headers=other)).status_code == 200
    participants["academist"].is_active = False
    await session.commit()
    assert (await client.get(path, headers=other)).status_code == 403
    tampered = token[:-1] + ("a" if token[-1] != "a" else "b")
    assert (await client.get(path, headers={"Cookie": f"{ball_course.MEDIA_COOKIE}={tampered}"})).status_code == 401
    with monkeypatch.context() as patch:
        from types import SimpleNamespace
        expires = int(token.split(".")[-2])
        patch.setattr(ball_course, "time", SimpleNamespace(time=lambda: expires))
        assert (await client.get(path)).status_code == 401
    invited.invited = False
    invited.revision += 1
    await session.commit()
    assert (await client.get(path, headers={"Range": "bytes=1-2"})).status_code == 404
    renewed = await client.get(COURSE, headers=header)
    assert renewed.status_code == 200 and renewed.cookies[ball_course.MEDIA_COOKIE] != token
    assert (await client.get(path)).status_code == 200
    invited.invited = True
    invited.revision += 1
    await session.commit()
    assert (await client.get(path)).status_code == 404
    assert (await client.get(COURSE, headers=header)).status_code == 200
    assert (await client.get(path)).status_code == 200


async def test_native_ticket_only_streams_issued_file_for_source_client_and_current_revision(
    client, library, session, participants, invited, monkeypatch,
):
    target, other = participants["corporant"], participants["academist"]
    header = {"Authorization": "tma " + build_init_data(user=json.dumps({"id": target.telegram_id}))}
    issue = COURSE + "/playback/section.mp4"
    assert (await client.get(issue)).status_code == 401
    for asset in ("poster.jpg", "unknown.mp4", "catalog.json"):
        assert (await client.get(COURSE + "/playback/" + asset, headers=header)).status_code == 404
    load = await client.get(issue, headers=header)
    assert load.status_code == 200 and "no-store" in load.headers["cache-control"]
    assert load.json()["expires_in"] == ball_course.PLAYBACK_TTL
    url = load.json()["url"]
    assert not client.cookies
    assert (await client.get(url, headers={"Range": "bytes=3-5"})).content == b"345"
    assert (await client.head(url)).status_code == 200
    assert (await client.get(url.replace("section.mp4", "full.mp4"))).status_code == 401
    assert (await client.get(url.replace("section.mp4", "poster.jpg"))).status_code == 404
    assert (await client.get(url + "x")).status_code == 401
    assert (await client.get(url, headers={"Authorization": "invalid"})).status_code == 401
    session.add(BallParticipant(user_id=other.id, invited=True))
    await session.commit()
    different = {"Authorization": "tma " + build_init_data(user=json.dumps({"id": other.telegram_id}))}
    assert (await client.get(url, headers=different)).status_code == 404
    foreign_peer = ASGITransport(app=app, client=("192.0.2.34", 12345))
    async with AsyncClient(transport=foreign_peer, base_url="http://test") as foreign:
        assert (await foreign.get(url, headers={"X-Forwarded-For": "127.0.0.1",
                                               "X-Real-IP": "127.0.0.1"})).status_code == 401
    assert (await client.get(url, headers={"X-Forwarded-For": "192.0.2.34"})).status_code == 200
    with monkeypatch.context() as patch:
        from types import SimpleNamespace
        after = int(ball_course.time.time()) + ball_course.PLAYBACK_TTL + 1
        patch.setattr(ball_course, "time", SimpleNamespace(time=lambda: after))
        assert (await client.get(url)).status_code == 401
    invited.invited = False
    invited.revision += 1
    await session.commit()
    assert (await client.get(url, headers={"Range": "bytes=1-2"})).status_code == 404
    renewed = await client.get(issue, headers=header)
    assert renewed.status_code == 200
    current_url = renewed.json()["url"]
    assert (await client.get(current_url)).status_code == 200
    invited.invited = True
    invited.revision += 1
    await session.commit()
    assert (await client.get(url)).status_code == 404
    assert (await client.get(current_url)).status_code == 404

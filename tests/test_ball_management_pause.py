"""A reversible management pause must not revoke existing participant access."""
from types import SimpleNamespace
import os
import subprocess
import sys

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select

from database.models import BallAudit, BallParticipant, Member
from services import ball_access
from tests.conftest import login
from tests.test_ball import change, participants


@pytest.mark.parametrize("setting, expected", [(None, "False"), ("0", "False"), ("1", "True")])
def test_management_flag_defaults_closed_and_requires_explicit_enable(setting, expected):
    env = dict(os.environ, APP_ENV="development")
    env.pop("BALL_MANAGEMENT_ENABLED", None)
    if setting is not None:
        env["BALL_MANAGEMENT_ENABLED"] = setting
    # Import fresh configuration without loading a developer's .env file.
    result = subprocess.run([sys.executable, "-c", "from unittest.mock import patch\nwith patch('dotenv.load_dotenv'):\n import config\n print(config.BALL_MANAGEMENT_ENABLED)"],
                            env=env, capture_output=True, text=True, check=True)
    assert result.stdout.strip() == expected


@pytest.fixture(autouse=True)
def paused_management(monkeypatch):
    monkeypatch.setattr("config.BALL_MANAGEMENT_ENABLED", False)


@pytest.mark.parametrize("role", ["leader_moscow", "leader_tula", "coordinator", "federal", "superuser", "cell_leader"])
async def test_pause_blocks_roster_history_and_writes_for_every_role(client, session, world, participants, role):
    login(world[role])
    target = participants["corporant"]
    assert "ball" not in (await client.get("/api/me")).json()
    responses = [
        await client.get("/api/ball/admin?status=all"),
        await client.get(f"/api/ball/admin/participants/{target.id}/history"),
        await change(client, target),
    ]
    assert [response.status_code for response in responses] == [403, 403, 403]
    assert await session.scalar(select(func.count(BallParticipant.id))) == 0
    assert await session.scalar(select(func.count(BallAudit.id))) == 0


async def test_pause_preserves_invitation_materials_and_history_until_reenabled(client, session, world, participants, monkeypatch):
    target = participants["corporant"]
    actor = world["leader_moscow"]
    login(actor)
    headers = {"Idempotency-Key": "pause-must-not-replay-old-success"}
    monkeypatch.setattr("config.BALL_MANAGEMENT_ENABLED", True)
    assert (await change(client, target, headers=headers)).status_code == 200
    monkeypatch.setattr("config.BALL_MANAGEMENT_ENABLED", False)
    assert (await change(client, target, headers=headers)).status_code == 403
    assert (await change(client, target, False, 1)).status_code == 403
    assert (await client.get(f"/api/ball/admin/participants/{target.id}/history")).status_code == 403
    login(target)
    assert (await client.get("/api/me")).json()["ball"] == {"invited": True, "can_manage": False}
    assert (await client.get("/api/ball/preparation")).json()["url"] == ball_access.MATERIALS_URL
    login(participants["academist"])
    assert "ball" not in (await client.get("/api/me")).json()
    assert (await client.get("/api/ball/preparation")).status_code == 404
    grant = await session.scalar(select(BallParticipant).where(BallParticipant.user_id == target.id))
    assert grant.invited and grant.revision == 1
    assert await session.scalar(select(func.count(BallAudit.id))) == 1
    monkeypatch.setattr("config.BALL_MANAGEMENT_ENABLED", True)
    login(actor)
    assert (await client.get("/api/me")).json()["ball"]["can_manage"] is True
    assert (await client.get("/api/ball/admin?status=all")).status_code == 200
    history = await client.get(f"/api/ball/admin/participants/{target.id}/history")
    assert history.status_code == 200 and len(history.json()["items"]) == 1
    assert (await change(client, target, False, 1)).status_code == 200


async def test_invited_superuser_keeps_only_personal_preparation_when_paused(client, session, world, monkeypatch):
    actor = world["superuser"]
    member = Member(full_name="Приглашённый руководитель", region_id=world["moscow"].id, status="member")
    session.add(member)
    await session.flush()
    actor.member_id = member.id
    session.add(BallParticipant(user_id=actor.id, invited=True, revision=1, updated_by_user_id=actor.id))
    await session.commit()
    login(actor)
    assert (await client.get("/api/me")).json()["ball"] == {"invited": True, "can_manage": False}
    assert (await client.get("/api/ball/preparation")).status_code == 200
    assert (await client.get("/api/ball/admin")).status_code == 403


async def test_disabled_management_checks_before_database_access():
    class NoDatabase:
        def __getattr__(self, name):
            raise AssertionError("Paused management accessed the database: " + name)

    session, actor = NoDatabase(), SimpleNamespace(id=1)
    assert await ball_access.management_scope(session, actor) == ([], False)
    operations = [
        ball_access.overview(session, actor, None, "", "all", 0, 50),
        ball_access.history(session, actor, 2, 0),
        ball_access.set_invitation(session, actor, 2, True, 0),
    ]
    for operation in operations:
        with pytest.raises(HTTPException) as denied:
            await operation
        assert denied.value.status_code == 403

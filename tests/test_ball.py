"""Course access is independent of invitations and regional management rights."""
import asyncio
import json

import pytest
from sqlalchemy import Column, Integer, MetaData, Table, func, select, text
from sqlalchemy.ext.asyncio import create_async_engine

from api.auth import get_current_user
from api.main import app
from database.models import BallAudit, BallParticipant, BureauMember, BureauRegion, CoordinatorRegion, Member, User
from tests.conftest import login
from tests.test_auth import build_init_data


async def test_existing_invitations_and_history_survive_actor_schema_upgrade(tmp_path, monkeypatch):
    from scripts import migrate_ball

    old = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'old.db'}")
    monkeypatch.setattr(migrate_ball, "engine", old)
    legacy = MetaData()
    users = Table("users", legacy, Column("id", Integer, primary_key=True))
    invitations = BallParticipant.__table__.to_metadata(legacy)
    history = BallAudit.__table__.to_metadata(legacy)
    invitations.c.updated_by_user_id.nullable = False
    history.c.actor_user_id.nullable = False
    try:
        async with old.begin() as conn:
            await conn.exec_driver_sql("PRAGMA foreign_keys=ON")
            await conn.run_sync(legacy.create_all)
            await conn.execute(users.insert(), [{"id": 1}, {"id": 2}])
            await conn.execute(invitations.insert().values(id=3, user_id=1, updated_by_user_id=2, revision=5))
            await conn.execute(history.insert().values(id=7, participant_user_id=1, actor_user_id=2, action="invited"))
        await migrate_ball.migrate()
        await migrate_ball.migrate()
        async with old.begin() as conn:
            assert (await conn.execute(text("SELECT id,user_id,updated_by_user_id,revision FROM ball_participants"))).one() == (3,1,2,5)
            assert (await conn.execute(text("SELECT id,participant_user_id,actor_user_id,action FROM ball_audits"))).one() == (7,1,2,"invited")
            await conn.execute(text("UPDATE ball_participants SET updated_by_user_id=NULL"))
            await conn.execute(text("UPDATE ball_audits SET actor_user_id=NULL"))
            await conn.execute(text("DELETE FROM users WHERE id=2"))
            assert not (await conn.exec_driver_sql("PRAGMA foreign_key_check")).all()
            indexes = (await conn.exec_driver_sql("PRAGMA index_list('ball_audits')")).all()
            assert any(row.name == "ix_ball_audits_participant_user_id" for row in indexes)
    finally:
        await old.dispose()


@pytest.fixture(autouse=True)
def enabled_ball_management(monkeypatch):
    """Exercise the preserved workflow only under its explicit rollback flag."""
    monkeypatch.setattr("config.BALL_MANAGEMENT_ENABLED", True)


@pytest.fixture
async def participants(session, world):
    result = {}
    for name, region, status in [('corporant', 'moscow', 'activist'), ('academist', 'moscow', 'member'), ('other_region', 'tula', 'member')]:
        member = Member(full_name='Участник ' + name, region_id=world[region].id, status=status)
        session.add(member)
        await session.flush()
        user = User(full_name=member.full_name, telegram_id=72000 + len(result), role='participant', member_id=member.id)
        session.add(user)
        await session.flush()
        result[name] = user
    await session.commit()
    return result


async def change(client, account, invited=True, revision=0, headers=None):
    return await client.put('/api/ball/admin/participants/' + str(account.id),
                            json={'invited': invited, 'revision': revision}, headers=headers)


async def assert_preparation_access(client, *, invited=False, can_manage=False):
    response = await client.get('/api/me')
    assert response.status_code == 200
    assert response.json()['ball'] == {
        'can_view_course': True, 'invited': invited, 'can_manage': can_manage,
    }
    response = await client.get('/api/ball/preparation')
    assert response.status_code == 200
    assert response.json() == {'title': 'Подготовка к балу'}


@pytest.mark.parametrize('name', ['corporant', 'academist', 'other_region'])
async def test_uninvited_accounts_can_prepare_without_joining_roster(client, session, participants, name):
    login(participants[name])
    await assert_preparation_access(client)
    response = await client.get('/api/ball/preparation?invited=true')
    assert response.status_code == 200
    assert 'disk.yandex' not in response.text
    assert (await client.get('/api/ball/admin')).status_code == 403
    assert await session.scalar(select(func.count(BallParticipant.id))) == 0
    assert await session.scalar(select(func.count(BallAudit.id))) == 0


@pytest.mark.parametrize('manager', ['leader_moscow', 'coordinator', 'federal', 'superuser'])
async def test_managers_and_participants_keep_course_access_when_invitation_changes(client, session, world, participants, manager):
    login(world[manager])
    await assert_preparation_access(client, can_manage=True)
    response = await change(client, participants['corporant'])
    assert response.status_code == 200, response.text
    assert response.json()['revision'] == 1
    login(participants['corporant'])
    await assert_preparation_access(client, invited=True)
    login(world[manager])
    assert (await change(client, participants['corporant'], False, 1)).status_code == 200
    login(participants['corporant'])
    await assert_preparation_access(client)
    assert await session.scalar(select(func.count(BallAudit.id))) == 2


async def test_cell_leader_cannot_invite_even_with_personal_invitation(client, session, world, participants):
    login(world['cell_leader'])
    await assert_preparation_access(client)
    member = Member(full_name='Руководитель ячейки', region_id=world['moscow'].id, status='member')
    session.add(member)
    await session.flush()
    world['cell_leader'].member_id = member.id
    await session.commit()
    login(world['superuser'])
    assert (await change(client, world['cell_leader'])).status_code == 200
    login(world['cell_leader'])
    await assert_preparation_access(client, invited=True)
    assert (await change(client, participants['corporant'])).status_code == 403
    assert (await client.get('/api/ball/admin')).status_code == 403


async def test_bureau_assignments_extend_only_the_assigned_regions(client, session, world, participants):
    member = BureauMember(user_id=world['coordinator'].id, title='Куратор регионов')
    session.add(member)
    await session.flush()
    session.add(BureauRegion(bureau_member_id=member.id, region_id=world['tula'].id))
    await session.commit()
    login(world['coordinator'])
    result = (await client.get('/api/ball/admin?status=all')).json()
    assert len(result['items']) == 3
    assert (await change(client, participants['other_region'])).status_code == 200


async def test_combined_coordinator_role_is_respected(client, session, world, participants):
    actor = world['cell_leader']
    actor.is_coordinator = True
    assignment = await session.scalar(select(CoordinatorRegion).where(CoordinatorRegion.region_id == world['moscow'].id))
    assignment.coordinator_user_id = actor.id
    await session.commit()
    login(actor)
    assert (await change(client, participants['corporant'])).status_code == 200
    assert (await change(client, participants['other_region'])).status_code == 404


@pytest.mark.parametrize('manager', ['leader_moscow', 'coordinator'])
async def test_region_boundaries_cover_listing_writes_and_history(client, world, participants, manager):
    login(world[manager])
    rows = (await client.get('/api/ball/admin?status=all')).json()['items']
    assert {row['user_id'] for row in rows} == {participants['corporant'].id, participants['academist'].id}
    foreign = participants['other_region']
    assert (await change(client, foreign)).status_code == 404
    assert (await client.get(f'/api/ball/admin/participants/{foreign.id}/history')).status_code == 404
    assert (await client.get('/api/ball/admin', params={'region_id': world['tula'].id})).status_code == 403
    assert not (await client.get('/api/ball/admin?status=all&q=other_region')).json()['items']


async def test_invitation_is_idempotent_but_old_request_cannot_restore_revoked_invitation(client, session, world, participants):
    login(world['leader_moscow'])
    target = participants['corporant']
    headers = {'Idempotency-Key': 'same-ball-operation-for-retry'}
    for _ in range(2):
        assert (await change(client, target, headers=headers)).status_code == 200
    assert await session.scalar(select(func.count(BallAudit.id))) == 1
    assert (await change(client, target, False, 1)).status_code == 200
    assert (await change(client, target, headers=headers)).status_code == 409
    assert (await change(client, target, False, 1)).status_code == 200
    assert await session.scalar(select(func.count(BallAudit.id))) == 2
    login(target)
    await assert_preparation_access(client)


async def test_concurrent_initial_invitation_has_one_grant_and_one_audit(client, session, world, participants):
    login(world['leader_moscow'])
    results = await asyncio.gather(change(client, participants['corporant']), change(client, participants['corporant']))
    assert all(response.status_code == 200 for response in results)
    assert await session.scalar(select(func.count(BallParticipant.id))) == 1
    assert await session.scalar(select(func.count(BallAudit.id))) == 1


async def test_role_revocation_is_checked_on_same_key_retry(client, session, world, participants):
    actor = world['leader_moscow']
    login(actor)
    headers = {'Idempotency-Key': 'same-ball-request-after-role-change'}
    assert (await change(client, participants['corporant'], headers=headers)).status_code == 200
    actor.role = 'cell_leader'
    await session.commit()
    assert (await change(client, participants['corporant'], headers=headers)).status_code == 403


async def test_archived_region_and_disabled_account_lose_material_access(client, session, world, participants):
    login(world['leader_moscow'])
    assert (await change(client, participants['corporant'])).status_code == 200
    target = participants['corporant']
    login(target)
    target.is_active = False
    await session.commit()
    assert (await client.get('/api/ball/preparation')).status_code == 404
    target.is_active = True
    world['moscow'].is_active = False
    await session.commit()
    assert (await client.get('/api/ball/preparation')).status_code == 404


async def test_new_region_manager_can_manage_transferred_invitee(client, session, world, participants):
    target = participants['corporant']
    login(world['leader_moscow'])
    assert (await change(client, target)).status_code == 200
    member = await session.get(Member, target.member_id)
    member.region_id = world['tula'].id
    await session.commit()
    assert (await change(client, target, False, 1)).status_code == 404
    login(world['leader_tula'])
    assert (await change(client, target, False, 1)).status_code == 200


async def test_roster_filters_and_audit_show_only_required_fields(client, session, world, participants):
    login(world['superuser'])
    target = participants['corporant']
    assert (await change(client, target)).status_code == 200
    result = (await client.get('/api/ball/admin?status=available&q=ACADEMIST')).json()
    assert [item['user_id'] for item in result['items']] == [participants['academist'].id]
    assert result['counts'] == {'invited': 1, 'available': 2}
    assert all('phone' not in item and 'telegram_id' not in item for item in result['items'])
    history = (await client.get(f'/api/ball/admin/participants/{target.id}/history')).json()
    assert history['items'][0]['action'] == 'invited'
    assert history['items'][0]['actor'] == world['superuser'].full_name


async def test_anonymous_unknown_and_impersonation_cannot_mutate(client, session, world, participants):
    assert (await client.get('/api/ball/preparation')).status_code == 401
    unknown = {'Authorization': 'tma ' + build_init_data(user=json.dumps({'id': 99999999, 'first_name': 'Unknown'}))}
    assert (await client.get('/api/ball/preparation', headers=unknown)).status_code == 403
    actor = world['superuser']
    actor.view_as_user_id = world['leader_moscow'].id
    await session.commit()
    headers = {'Authorization': 'tma ' + build_init_data(user=json.dumps({'id': actor.telegram_id, 'first_name': 'Admin'}))}
    app.dependency_overrides.pop(get_current_user, None)
    assert (await change(client, participants['corporant'], headers=headers)).status_code == 403
    assert await session.scalar(select(func.count(BallParticipant.id))) == 0


async def test_payload_cannot_supply_permissions_or_non_boolean_access(client, world, participants):
    login(world['superuser'])
    path = f"/api/ball/admin/participants/{participants['corporant'].id}"
    for payload in [{'invited': 'true', 'revision': 0}, {'invited': True, 'revision': -1},
                    {'invited': True, 'revision': 0, 'actor_user_id': world['federal'].id}]:
        assert (await client.put(path, json=payload)).status_code == 422

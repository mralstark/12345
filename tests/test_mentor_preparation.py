import json

import pytest
from sqlalchemy import select, text

from database.models import Member, MentorPreparation, User
from database.encryption_state import ensure_encryption_ready, previous_schema_hash, schema_hash, write_state
from services.mentor_preparation import initial
from tests.conftest import login
from utils.data_crypto import DataEncryptionError


async def student(session, world, tid=81001, *, region="moscow"):
    member = Member(region_id=world[region].id, full_name="Тест подготовки", status="activist")
    session.add(member); await session.flush()
    user = User(telegram_id=tid, full_name=member.full_name, role="participant", member_id=member.id)
    session.add(user); await session.commit()
    return member, user


async def invited(client, session, world):
    member, user = await student(session, world)
    login(world["leader_moscow"])
    response = await client.post('/api/academy/preparation/invite', json={"member_id":member.id,"note":"Обсудим цели подготовки на встрече"})
    assert response.status_code == 200, response.text
    return member, user, response.json()


async def change(client, item, action, *, step=None, note=""):
    return await client.post('/api/academy/preparation/'+str(item['id']),json={"revision":item['revision'],"action":action,"step":step,"text":note})


async def test_archived_workflow_does_not_send_links_to_replaced_tab(client, session, world, monkeypatch):
    from unittest.mock import AsyncMock
    sender = AsyncMock()
    monkeypatch.setattr("utils.notify.notify_telegram", sender)
    _, user, item = await invited(client, session, world)
    login(user)
    assert (await client.get("/api/me")).json()["ball"]["can_view_course"] is True
    assert (await change(client, item, "withdraw")).status_code == 200
    sender.assert_not_awaited()


async def test_full_path_requires_consent_review_and_manual_recommendation(client, session, world):
    member, user, item = await invited(client,session,world)
    login(user)
    assert (await change(client,item,'submit',step=0,note="Содержательный ответ")).status_code==409
    item=(await change(client,item,'accept')).json()
    assert (await change(client,item,'submit',step=1,note="Пропуск первого шага")).status_code==409
    for step in range(4):
        item=(await change(client,item,'draft',step=step,note="Мой черновик ответа")).json()
        item=(await change(client,item,'submit',step=step,note="Мой результат и выводы по этому шагу")).json()
        assert item['completed']==step
        login(world['leader_moscow'])
        assert (await change(client,item,'approve',step=step)).status_code==422
        if step==0:
            item=(await change(client,item,'changes',step=step,note="Добавьте конкретную цель")).json()
            login(user)
            item=(await change(client,item,'submit',step=step,note="Уточнённая цель и ожидаемый результат")).json()
            login(world['leader_moscow'])
        item=(await change(client,item,'approve',step=step,note="Результат понятен, шаг принят")).json()
        login(user)
    assert item['status']=='ready' and item['completed']==4
    assert (await change(client,item,'recommend',note="Рекомендую себя")).status_code==409
    login(world['leader_moscow'])
    item=(await change(client,item,'waitlist',note="Ожидаем свободного наставника")).json()
    assert item['status']=='waitlist'
    item=(await change(client,item,'recommend',note="Рекомендован после личного обсуждения")).json()
    assert item['status']=='recommended'
    await session.refresh(member)
    assert member.status=='activist' and member.stars==0
    raw=await session.scalar(text('SELECT payload FROM mentor_preparations'))
    assert raw.startswith('bdb1:') and 'Уточнённая' not in raw and 'Ожидаем' not in raw


async def test_scoped_access_duplicate_invitation_and_stale_revisions(client,session,world):
    member,user,item=await invited(client,session,world)
    login(world['leader_moscow'])
    again=await client.post('/api/academy/preparation/invite',json={"member_id":member.id,"note":"Другое приглашение"})
    assert again.json()['id']==item['id'] and again.json()['revision']==1
    login(world['leader_tula'])
    assert (await client.get('/api/academy/preparation/'+str(item['id']))).status_code==403
    assert (await change(client,item,'approve',step=0,note="Недопустимая проверка")).status_code==403
    assert (await client.get('/api/academy/preparation/participants')).json()['items']==[]
    login(user)
    assert (await client.get('/api/academy/preparation/participants')).status_code==403
    assert (await change(client,item,'accept')).status_code==200
    assert (await change(client,item,'accept')).status_code==409
    assert len((await session.execute(select(MentorPreparation))).scalars().all())==1


async def test_pause_withdraw_reinvite_preserves_work_and_membership_change_locks_writes(client,session,world):
    member,user,item=await invited(client,session,world)
    login(user)
    item=(await change(client,item,'accept')).json()
    item=(await change(client,item,'draft',step=0,note="Моя сохранённая цель")).json()
    item=(await change(client,item,'pause')).json()
    assert (await change(client,item,'submit',step=0,note="Не отправится")).status_code==409
    item=(await change(client,item,'resume')).json()
    item=(await change(client,item,'withdraw')).json()
    login(world['coordinator'])
    item=(await change(client,item,'reinvite',note="Новое обсуждение по вашему желанию")).json()
    login(user)
    item=(await change(client,item,'accept')).json()
    assert item['steps'][0]['response']=="Моя сохранённая цель"
    member.status='member';await session.commit()
    assert (await change(client,item,'pause')).status_code==409
    assert (await client.get('/api/academy/preparation/me')).json()['item']['eligible'] is False


async def test_candidates_only_registered_corporants_and_no_self_review(client,session,world):
    member,user,item=await invited(client,session,world)
    login(world['leader_moscow'])
    assert (await client.get('/api/academy/preparation/candidates?region_id='+str(world['tula'].id))).status_code==403
    user.member_id=None;await session.flush()
    world['leader_moscow'].member_id=member.id;await session.commit()
    login(world['leader_moscow'])
    item=(await change(client,item,'accept')).json()
    item=(await change(client,item,'submit',step=0,note="Самостоятельный ответ")).json()
    assert (await change(client,item,'approve',step=0,note="Сам себе проверяющий")).status_code==409


async def test_no_invitation_for_ordinary_participants_or_non_corporants(client,session,world):
    member,user=await student(session,world)
    other,second=await student(session,world,81002)
    login(user)
    assert (await client.post('/api/academy/preparation/invite',json={"member_id":other.id,"note":"Приглашаю другого"})).status_code==403
    login(world['leader_moscow']);other.status='member';await session.commit()
    assert (await client.post('/api/academy/preparation/invite',json={"member_id":other.id,"note":"Приглашаю другого"})).status_code==409
    login(second)
    assert (await client.get('/api/academy/preparation/me')).json()['item'] is None


async def test_additive_encryption_upgrade_is_authenticated_and_empty_only(session,world):
    conn=await session.connection()
    await write_state(conn)
    await conn.execute(text('UPDATE data_encryption_state SET schema_hash=:h'),{'h':previous_schema_hash()})
    await ensure_encryption_ready(conn)
    assert await conn.scalar(text('SELECT schema_hash FROM data_encryption_state'))==schema_hash()
    await conn.execute(text('UPDATE data_encryption_state SET schema_hash=:h'),{'h':previous_schema_hash()})
    await conn.execute(text("INSERT INTO mentor_preparations(member_id,invited_by_user_id,payload,revision) VALUES (999,1,'plaintext',1)"))
    with pytest.raises(DataEncryptionError):await ensure_encryption_ready(conn)


async def test_copied_dossier_cannot_be_presented_as_another_members_work(client,session,world):
    member,user,item=await invited(client,session,world)
    other,second=await student(session,world,81003)
    source=await session.get(MentorPreparation,item['id'])
    session.add(MentorPreparation(member_id=other.id, invited_by_user_id=world['leader_moscow'].id,
                                   payload=source.payload,revision=1))
    await session.commit();login(second)
    assert (await client.get('/api/academy/preparation/me')).status_code==409


async def test_exclusion_deletes_own_dossier_but_preserves_other_participants(session,world):
    from services.admin_actions import exclude_member
    member,user=await student(session,world)
    other,second=await student(session,world,81004)
    own=MentorPreparation(member_id=member.id,invited_by_user_id=world['leader_moscow'].id,
                          payload=json.dumps(initial('Тестовое приглашение',member.id)),revision=1)
    remaining=MentorPreparation(member_id=other.id,invited_by_user_id=user.id,
                                payload=json.dumps(initial('Тестовое приглашение',other.id)),revision=1)
    session.add_all([own,remaining]);await session.commit()
    own_id,remaining_id,other_id=own.id,remaining.id,other.id
    await exclude_member(session,member.id)
    session.expire_all()
    assert await session.get(MentorPreparation,own_id) is None
    row=await session.get(MentorPreparation,remaining_id)
    assert row and row.invited_by_user_id is None and json.loads(row.payload)['member_id']==other_id


async def test_deactivated_account_cannot_receive_new_preparation_decisions(client,session,world):
    member,user,item=await invited(client,session,world)
    login(user);item=(await change(client,item,'accept')).json()
    item=(await change(client,item,'submit',step=0,note="Ответ до деактивации")).json()
    user.is_active=False;await session.commit();login(world['leader_moscow'])
    assert (await change(client,item,'approve',step=0,note="Не должно быть принято")).status_code==409
    detail=(await client.get('/api/academy/preparation/'+str(item['id']))).json()
    assert detail['eligible'] is False and detail['can_review'] is False

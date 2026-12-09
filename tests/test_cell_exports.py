from datetime import date
from io import BytesIO
import pytest
from openpyxl import load_workbook
from sqlalchemy import event as sqlalchemy_event
from database.db import engine
from database.models import Member, Transaction, UniversityCell, User
from services import cell_exports
from tests.conftest import login

async def prepared(client, mode='all', region_id=None):
    return await client.post('/api/downloads/prepare', json={'kind':'cells','mode':mode,'region_id':region_id})

async def test_export_scoped_and_download_revoked(client, session, world):
    user=world['leader_moscow'];login(user)
    region=world['moscow'];cell=world['mgimo']
    session.add(Member(region_id=region.id,cell_id=cell.id,full_name='=HYPERLINK("https://example.com")'))
    await session.commit()
    response=await prepared(client, region_id=region.id)
    assert response.status_code==200
    data=await client.get(response.json()['url']);assert data.status_code==200
    wb=load_workbook(BytesIO(data.content))
    assert set(wb.sheetnames)=={'Ячейки','Состав','Финансы','Операции','О выгрузке'}
    names=[r[2] for r in wb['Состав'].iter_rows(min_row=2)]
    assert any(c.value.startswith('=HYPERLINK') and c.data_type=='s' for c in names)
    assert {r[0] for r in wb['Ячейки'].iter_rows(min_row=2,values_only=True)}=={region.name}
    region.leader_user_id=None;await session.commit()
    assert (await client.get(response.json()['url'])).status_code==403

@pytest.mark.parametrize('actor',['participant','cell_leader'])
async def test_no_bulk_export_for_ordinary_or_cell_roles(client,session,world,actor):
    if actor == 'participant':
        user = User(full_name='Обычный участник',role='participant',telegram_id=991111)
        session.add(user);await session.commit()
    else:
        user=world[actor]
    login(user);assert (await prepared(client)).status_code==403

async def test_coordinator_cannot_export_other_region(client,world):
    login(world['coordinator'])
    assert (await prepared(client,region_id=world['tula'].id)).status_code==403


async def test_single_region_download_for_leader_with_many_regions(client, session, world):
    from database.models import Region
    session.add_all(Region(name=f"Регион {i}") for i in range(50))
    await session.commit()
    login(world["superuser"])
    selected = await prepared(client, region_id=world["moscow"].id)
    assert selected.status_code == 200
    assert (await client.get(selected.json()["url"])).status_code == 200
    assert (await prepared(client)).status_code == 413

async def test_finance_keeps_unassigned_regional_money_out(client,session,world):
    from datetime import date
    r=world['moscow'].id;c=world['mgimo'].id
    session.add_all([Transaction(region_id=r,cell_id=c,type='income',amount=12345,date=date.today()),Transaction(region_id=r,type='income',amount=999999,date=date.today())])
    await session.commit();login(world['leader_moscow'])
    response=await prepared(client,'finance',r)
    file=await client.get(response.json()['url'])
    wb=load_workbook(BytesIO(file.content))
    assert wb['Финансы']['D2'].value==123.45


async def test_cell_workbook_counts_and_order_use_cell_and_region(client, session, world):
    own_region = world["moscow"].id
    other_region = world["tula"].id
    cell = UniversityCell(region_id=own_region, name="Учебная ячейка")
    session.add(cell)
    await session.flush()
    session.add_all([
        Member(region_id=own_region, cell_id=cell.id, full_name="Яков Тестов"),
        Member(region_id=own_region, cell_id=cell.id, full_name="Анна Тестова"),
        Member(region_id=own_region, cell_id=cell.id, full_name="Архив", is_active=False),
        Member(region_id=other_region, cell_id=cell.id, full_name="Старое несогласованное назначение"),
        Transaction(region_id=own_region, cell_id=cell.id, type="expense", amount=100, date=date(2026, 12, 9)),
        Transaction(region_id=own_region, cell_id=cell.id, type="income", amount=300, date=date(2026, 12, 8)),
        Transaction(region_id=other_region, cell_id=cell.id, type="income", amount=500, date=date(2026, 12, 7)),
    ])
    await session.commit()
    login(world["superuser"])
    for mode in ("list", "all"):
        response = await prepared(client, mode)
        assert response.status_code == 200
        file = await client.get(response.json()["url"])
        assert file.status_code == 200
        workbook = load_workbook(BytesIO(file.content))
        record = next(row for row in workbook["Ячейки"].iter_rows(values_only=True) if row[2] == cell.name)
        assert record[6] == 2
        if mode == "all":
            roster = [row[2] for row in workbook["Состав"].iter_rows(values_only=True) if row[1] == cell.name]
            assert roster == ["Анна Тестова", "Яков Тестов"]
            operations = [row[4] for row in workbook["Операции"].iter_rows(values_only=True) if row[1] == cell.name]
            assert operations == [3, 1]

@pytest.mark.parametrize("mode", ["list", "finance"])
async def test_cell_summary_limits_input_before_grouping(client, session, world, monkeypatch, mode):
    monkeypatch.setattr(cell_exports, "MAX_EXPORT_MEMBERS", 2)
    cell = world["mgimo"]
    session.add_all(
        Member(region_id=cell.region_id, cell_id=cell.id, full_name=name)
        for name in ("Учебный участник один", "Учебный участник два")
    )
    await session.commit()
    login(world["leader_moscow"])

    aggregates = []

    def observe_members(_conn, _cursor, statement, params, _context, _many):
        sql = " ".join(statement.lower().split())
        if "count(" in sql and "from members" in sql and "group by" in sql:
            aggregates.append((sql, params))

    sqlalchemy_event.listen(engine.sync_engine, "before_cursor_execute", observe_members)
    try:
        assert (await prepared(client, mode, cell.region_id)).status_code == 200
        session.add(Member(region_id=cell.region_id, cell_id=cell.id, full_name="Учебный участник три"))
        await session.commit()
        denied = await prepared(client, mode, cell.region_id)
        assert denied.status_code == 413
        assert "Слишком большой состав" in denied.json()["detail"]
    finally:
        sqlalchemy_event.remove(engine.sync_engine, "before_cursor_execute", observe_members)

    assert len(aggregates) == 2
    for sql, params in aggregates:
        assert "limit" in sql.split("group by", 1)[0]
        assert 3 in params


async def test_status_validation_and_empty_forming_cell(client, session, world):
    login(world['leader_moscow']);cell=world['mgimo']
    assert (await client.patch(f'/api/cells/{cell.id}',json={'formation_status':'invalid'})).status_code==422
    r=await client.patch(f'/api/cells/{cell.id}',json={'formation_status':'forming'})
    assert r.status_code==200 and r.json()['formation_status']=='forming'
    listing=await client.get('/api/cells',params={'region_id':world['moscow'].id})
    assert any(c['id']==cell.id for c in listing.json()['items'])
    login(world['cell_leader'])
    assert (await client.patch(f'/api/cells/{cell.id}',json={'formation_status':'registered'})).status_code==403

@pytest.mark.parametrize('mode,expected',[('list',{'Ячейки','О выгрузке'}),('members',{'Ячейки','Состав','О выгрузке'}),('finance',{'Ячейки','Финансы','Операции','О выгрузке'})])
async def test_workbook_modes(client,world,mode,expected):
    login(world['leader_moscow']);r=await prepared(client,mode)
    assert r.status_code==200
    file=await client.get(r.json()['url']);assert file.status_code==200
    assert set(load_workbook(BytesIO(file.content)).sheetnames)==expected

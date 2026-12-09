/* Mobile region-leader workflows. All requests are intercepted in the browser. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launchBrowser } = require('./ui_test_runtime.cjs');

const output = path.resolve(process.argv[2] || path.join(__dirname, '../test-artifacts/events'));
const assets = path.resolve(__dirname, '../webapp');
const origin = 'http://127.0.0.1:8358';
const title = 'Межрегиональная читательская встреча северного университетского отделения';
const members = [
  {id: 21, full_name: 'Участница Тестовая Длиннофамильная', status_label: 'Академист'},
  {id: 22, full_name: 'Второй Учебный Участник', status_label: 'Академист'},
];
const result = [];

async function scenario(browser, host, width) {
  const page = await browser.newPage({viewport: {width, height: 740}, hasTouch: true, isMobile: true, reducedMotion: 'reduce'});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const writes = [];
  const first = {id: 7, title, region_name: 'Учебный регион', description: 'Обсуждение прочитанной главы.', date: '2034-01-11',
    status: 'planned', status_label: 'Запланировано', going: null, tasks: [], members, attended_member_ids: [], total_attendees: null};
  const items = [first];
  const past = {...first, id:3, date:'2020-01-11', title:'Прошлая встреча'};
  const personalEvents = [past, first];
  const today = new Date();
  const deadline = [today.getFullYear(), today.getMonth()+1, today.getDate()].map(value => String(value).padStart(2,'0')).join('-');
  const personalTask = {id:91, title:'Подготовить вопросы к встрече', kind:'task', to_user_id:5, from_user_id:20,
    status:'new', effective_status:'new', status_label:'Новая', deadline};
  let seenEvent = 3;
  let handleWrite = null;
  if (host === 'telegram') await page.addInitScript(() => {
    window.Telegram = {WebApp: {initData:'synthetic', ready() {}, expand() {}, onEvent() {}, isVersionAtLeast() { return true; },
      BackButton: {onClick(fn) { window.fixtureBack = fn; }, show() { this.isVisible = true; }, hide() { this.isVisible = false; }}}};
  });
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const p = url.pathname;
    if (p.startsWith('/api/')) {
      const json = body => route.fulfill({json:body});
      if (p === '/api/me') return json({id: 5, role:'leader', roles:['leader'], role_label:'Руководитель региона', full_name:'Учебный Руководитель',
        has_personal_cabinet:true, regions:[{id:1,name:'Учебный регион'}], editable_region_ids:[1],
        counters:{personal_events:personalEvents.filter(e=>e.id>seenEvent).length}});
      if (p === '/api/news') return json({items:[],reaction_set:[]});
      if (p === '/api/dashboard') return json({members:{by_status:[],total:2},finance:{balance:0},upcoming_events:[],birthdays:[],counters:{}});
      if (p === '/api/members') return json({items:members});
      if (p === '/api/cells') return json({items:[]});
      if (p === '/api/tasks') return json({items:url.searchParams.has('personal') ? [personalTask] : []});
      if (p === '/api/tasks/91/status') {
        assert.equal(req.postDataJSON().status, 'in_progress');
        Object.assign(personalTask,{status:'in_progress', effective_status:'in_progress', status_label:'В работе'});
        return json(personalTask);
      }
      if (p === '/api/events/mine') return json({items:personalEvents, seen_cursor:personalEvents.at(-1).id});
      if (p === '/api/me/seen' && req.postDataJSON().section === 'events') {
        seenEvent = req.postDataJSON().cursor;
        if (seenEvent === first.id && personalEvents.length === 2) {
          personalEvents.push({...first,id:8,title:'Ещё одна предстоящая встреча'});
        }
        return json({ok:true});
      }
      if (p === '/api/events' && req.method() === 'GET') return json({items});
      const match = p.match(/^\/api\/events\/(\d+)$/);
      if (match && req.method() === 'GET') return json(items.find(item => item.id === Number(match[1])));
      if (p.startsWith('/api/events') && req.method() !== 'GET') {
        const payload = req.postDataJSON();
        writes.push({method:req.method(), path:p, payload, key:req.headers()['idempotency-key']});
        if (handleWrite) return handleWrite(route,payload);
        if (p.endsWith('/attendance')) {
          first.attended_member_ids = payload.member_ids.filter(id => id !== 22);
          first.total_attendees = payload.total_attendees;
          return json({ok:true,attended:first.attended_member_ids});
        }
        if (p.endsWith('/rsvp')) {
          first.going = payload.going;
          return json({ok:true, going:first.going});
        }
        const item = match ? first : {...first,id:8};
        Object.assign(item,payload);
        if (!match) items.push(item);
        return json(item);
      }
      return json({});
    }
    const relative = p === '/' ? 'index.html' : p.replace(/^\/static\//,'');
    const file = path.resolve(assets,relative);
    if (!file.startsWith(assets + path.sep) || !fs.existsSync(file)) return route.fulfill({status:404});
    const types = {'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.css':'text/css','.woff2':'font/woff2'};
    return route.fulfill({path:file,contentType:types[path.extname(file)]});
  });
  const click = selector => page.locator(selector).click();
  const back = async () => {
    if (host === 'telegram') await page.evaluate(() => window.fixtureBack());
    else { assert(await page.evaluate(() => Boolean(history.state?.academistDetail))); await page.evaluate(() => history.back()); }
  };
  const capture = name => page.screenshot({path:path.join(output,host+'-'+name+'.png')});
  const modalTitle = () => page.locator('#modalTitle').textContent();
  const check = (label, facts) => result.push({host,width,label,...facts});
  const expectText = (selector, value) => page.waitForFunction(([selector,value]) => document.querySelector(selector)?.textContent.includes(value), [selector,value]);
  try {
    await page.goto(origin);
    const queued = page.locator('[data-work-queue="myEvents"]');
    await queued.tap();
    await click('[data-my-scope="past"]');
    await page.locator('#myEventList [data-my-event="3"]').waitFor();
    await click('#tabs [data-tab="home"]');
    await queued.waitFor();
    assert.equal(await queued.locator('span').innerText(), 'Предстоящие события');
    assert.equal(await queued.locator('strong').innerText(), 'Новых: 1');
    await queued.tap();
    await page.locator('[data-my-scope="upcoming"][aria-pressed="true"]').waitFor();
    assert.deepEqual(await page.locator('#myEventList [data-my-event]').evaluateAll(nodes=>nodes.map(n=>n.dataset.myEvent)), ['7','8']);
    check('Из рабочей очереди открыты предстоящие события', {newCount:1, upcomingRows:2});
    await click('#myEventList [data-my-event="7"]');
    await click('#rsvpYes');
    await expectText('#rsvpStatus', 'Вы идёте');
    assert.equal(await modalTitle(), title);
    handleWrite = route => route.fulfill({status:503, json:{detail:'Ответ не сохранился. Попробуйте ещё раз.'}});
    await click('#rsvpNo');
    await expectText('#modal .action-error', 'Ответ не сохранился');
    assert.equal(await page.locator('#rsvpStatus').textContent(), 'Вы идёте');
    handleWrite = null;
    await click('#rsvpNo');
    await expectText('#rsvpStatus', 'Вы не идёте');
    await click('#rsvpYes');
    await expectText('#rsvpStatus', 'Вы идёте');
    assert.equal(await page.locator('#modal .action-error').count(), 0);
    assert.equal(await page.locator('#myEventList [data-my-event="7"] [data-event-answer]').textContent(), 'иду');
    await click('#rsvpCancel');
    await expectText('#rsvpStatus', 'Отметка снята');
    assert.deepEqual(writes.filter(write => write.path.endsWith('/rsvp')).map(write => write.payload.going),
      [true, false, false, true, null]);
    await back();
    await page.locator('#modal').waitFor({state:'hidden'});
    assert.equal(await page.locator('#myEventList [data-my-event="7"] [data-event-answer]').textContent(), 'нет отметки');
    check('Ответ сохраняется в открытой карточке, его можно исправить, повторить и снять', {rsvpWrites:5});
    await click('#calRootMine [data-cal-day="'+deadline+'"]');
    const agendaTitle = await modalTitle();
    await click('[data-agenda-task="91"]');
    await click('#modal [data-status="in_progress"]');
    await expectText('#modal [data-task-status-feedback]', 'Задача в работе');
    assert.equal(await modalTitle(), personalTask.title);
    await back();
    assert.equal(await modalTitle(), agendaTitle);
    await expectText('[data-agenda-task="91"] [data-agenda-task-status]', 'В работе');
    assert(await page.locator('[data-agenda-task="91"]').evaluate(node => document.activeElement === node));
    await click('#agendaClose');
    check('Смена статуса обычной задачи сохраняет выбранный день',{taskStatus:personalTask.status});
    await click('#cabinetSwitch');
    await click('[data-cabinet="region:1"]');
    await page.locator('#view[data-screen="dashboard"]').waitFor();
    if (await page.locator('#tabs [data-tab="events"]').count()) await click('#tabs [data-tab="events"]');
    else { await click('#tabMore'); await click('[data-more="events"]'); }
    await page.locator('#addEvent').waitFor();
    await page.addStyleTag({content:'html {font-size:125% !important} #modal :is(label,input,select,textarea,button,p) {font-size:1.15rem !important}'});
    const days = await page.locator('[data-cal-day]').evaluateAll(nodes => nodes.map(n => n.dataset.calDay));
    const dayA = days[3], dayB = days[5];
    const openDay = day => click('[data-cal-day="'+day+'"]');
    const openCard = () => click('[data-event="7"]');

    await openDay(dayA);
    const previousDay = await modalTitle();
    await click('#agendaAdd');
    await page.locator('#evTitle').fill(title);
    await page.locator('#evDescription').fill('Подготовить вопросы для встречи');
    await back();
    await expectText('#modalTitle',previousDay);
    await click('#agendaClose');
    await openDay(dayB);
    await click('#agendaAdd');
    assert.equal(await page.locator('#evDate').inputValue(),dayB);
    assert.equal(await page.locator('#evTitle').inputValue(),'');
    await click('#evCancel'); await click('#agendaClose');
    await openDay(dayA); await click('#agendaAdd');
    assert.equal(await page.locator('#evTitle').inputValue(),title);
    check('Черновик и возврат привязаны к выбранному дню',{dayA,dayB});

    await page.setViewportSize({width,height:420});
    await page.locator('#evDescription').focus();
    await capture('keyboard-height');
    assert(await page.locator('#modal').evaluate(node => node.scrollWidth <= node.clientWidth+1));
    handleWrite = route => route.abort('failed');
    await click('#evSave');
    await page.locator('#modal .action-error').waitFor();
    assert.equal(await page.locator('#evDescription').inputValue(),'Подготовить вопросы для встречи');
    await capture('retry');
    handleWrite = null;
    await click('#evSave'); await page.locator('[data-event="8"]').waitFor();
    const attempts = writes.filter(w => w.method === 'POST');
    assert.equal(attempts.length,2);
    assert(attempts[0].key && attempts[0].key === attempts[1].key);
    assert.deepEqual(attempts[0].payload,attempts[1].payload);
    assert.equal(items.length,2);
    check('Повтор после сетевой ошибки сохранил один экземпляр',{attempts:attempts.length});

    await page.setViewportSize({width,height:740});
    await openCard(); await click('#evEdit');
    await page.locator('#evLocation').fill('Библиотека учебного отделения');
    await back(); await page.locator('#evEdit').waitFor();
    assert.equal(await modalTitle(),title);
    await click('#evEdit');
    assert.equal(await page.locator('#evLocation').inputValue(),'Библиотека учебного отделения');
    await page.locator('#evTitle').fill('Изменённая читательская встреча');
    let commitEdit, editSent;
    const editPending = new Promise(resolve => { editSent = resolve; });
    handleWrite = async (route,payload) => {
      editSent();
      await new Promise(resolve => {commitEdit=resolve;});
      Object.assign(first,payload);
      return route.fulfill({json:first});
    };
    await click('#evSave');
    await editPending;
    assert(await page.locator('#evLocation').isDisabled());
    await back();
    await page.locator('#evEdit').waitFor();
    await click('#evEdit');
    assert.equal(await page.locator('#evSave').count(),0);
    commitEdit();
    await expectText('#modal','Библиотека учебного отделения');
    handleWrite = null;
    assert.equal(writes.filter(w => w.method === 'PATCH').length,1);
    await click('#evClose');
    await expectText('[data-event="7"]','Изменённая читательская встреча');
    await openCard();
    check('Возврат из редактирования и сохранённое место',{location:first.location});

    await click('#evAttendance');
    await page.locator('#attTotal').fill('36');
    await page.locator('#attList input[value="21"]').check();
    await page.locator('#attList input[value="22"]').check();
    await back(); await click('#evAttendance');
    assert.equal(await page.locator('#attTotal').inputValue(),'36');
    assert.equal(await page.locator('#attList input:checked').count(),2);
    handleWrite = route => route.abort('failed');
    await click('#attSave'); await page.locator('#modal .action-error').waitFor();
    assert.equal(await page.locator('#attList input:checked').count(),2);
    handleWrite = null;
    await click('#attSave');
    await expectText('#modal','1 из 2');
    assert(await page.locator('#modal').textContent().then(t => t.includes('36')));
    await page.getByText('Отмечено членов отделения',{exact:true}).scrollIntoViewIfNeeded();
    await capture('attendance-confirmed');
    check('Карточка отражает только подтверждённые сервером отметки',{requested:2,accepted:1});

    const priorWrites = writes.length;
    for (const total of ['34','35','34']) {
      await click('#evAttendance');
      await page.locator('#attTotal').fill(total);
      await click('#attSave');
      await page.locator('#evAttendance').waitFor();
    }
    assert.deepEqual(writes.slice(priorWrites).map(w => w.payload.total_attendees),[34,35,34]);
    assert.equal(first.total_attendees,34);
    check('Быстрая правка общего числа и возврат к прежнему значению',{serverTotal:first.total_attendees});

    await click('#evAttendance');
    await page.locator('#attTotal').fill('37');
    let complete, arrived;
    const pending = new Promise(resolve => { arrived = resolve; });
    handleWrite = async route => { arrived(); await new Promise(resolve => {complete=resolve;}); return route.fulfill({status:503,json:{detail:'Учебный сбой старого запроса'}}); };
    await click('#attSave'); await pending;
    await back(); await click('#evClose');
    await click('#addEvent');
    await page.locator('#evTitle').fill('Следующее мероприятие');
    const received = page.waitForResponse(r => r.url().endsWith('/attendance'));
    complete(); await received;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(!await page.locator('body').textContent().then(s => s.includes('Учебный сбой старого запроса')));
    assert.equal(await page.locator('#evTitle').inputValue(),'Следующее мероприятие');
    check('Запоздалая ошибка закрытой формы не появилась при создании следующего события',{});
    assert.deepEqual(errors,[]);
  } finally { await page.context().close(); }
}

(async () => {
  fs.mkdirSync(output,{recursive:true});
  const browser = await launchBrowser();
  try {
    for (const [host,width] of [['browser',320],['telegram',390]]) await scenario(browser,host,width);
    fs.writeFileSync(path.join(output,'checks.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result,null,2));
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });

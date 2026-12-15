/* Mobile region-leader workflows. All requests are intercepted in the browser. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launchBrowser, openAccountAction, openSection } = require('./ui_test_runtime.cjs');

const output = path.resolve(process.argv[2] || path.join(__dirname, '../test-artifacts/events'));
const assets = path.resolve(__dirname, '../webapp');
const origin = 'http://127.0.0.1:8358';
const title = 'Межрегиональная читательская встреча северного университетского отделения';
const members = [
  {id: 21, full_name: 'Участница Тестовая Длиннофамильная', status_label: 'Академист'},
  {id: 22, full_name: 'Второй Учебный Участник', status_label: 'Академист'},
];
const result = [];
const loadingMode = process.env.EVENTS_LOADING_CHECK;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function scenario(browser, host, width, loadingCheck = loadingMode) {
  const scheduleZone = loadingCheck === 'time-zone' ? 'Europe/Moscow' : undefined;
  const page = await browser.newPage({viewport: {width, height: 740}, hasTouch: true, isMobile: true,
    reducedMotion: 'reduce', timezoneId: scheduleZone ? 'Asia/Tokyo' : undefined});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const writes = [];
  const readsForConfirmation = [];
  const managerEventScopes = [];
  let failManagedPeriod = false;
  const monthReads = [];
  const first = {id: 7, title, region_name: 'Учебный регион', description: 'Обсуждение прочитанной главы.', date: '2034-01-11',
    status: 'planned', status_label: 'Запланировано', going: null, tasks: [], members, attended_member_ids: [], total_attendees: null};
  const items = [first];
  const past = {...first, id:3, date:'2020-01-11', title:'Прошлая встреча'};
  const personalEvents = [past, first];
  const today = new Date();
  const deadline = [today.getFullYear(), today.getMonth()+1, today.getDate()].map(value => String(value).padStart(2,'0')).join('-');
  const personalTask = {id:91, title:'Подготовить вопросы к встрече', kind:'task', to_user_id:5, from_user_id:20,
    status:'new', effective_status:'new', status_label:'Новая', deadline};
  const managedTask = {...personalTask, from_user_id:5, to_user_id:20, status:'review', effective_status:'review', status_label:'На проверке'};
  const eventTask = {...personalTask, id:'event-9', kind:'event', status:'planned', title:'Открыть зал'};
  const taskOrders = [];
  const taskStates = [];
  const reviewed = {...personalTask, status:'in_progress', effective_status:'in_progress', status_label:'В работе',
    title:'План встречи', text:'Подготовьте план.', review_note:'Укажите время каждого выступления.'};
  const taskList = [reviewed, {...personalTask,id:92,title:'План выступлений',deadline:null},
    ...Array.from({length:13}, (_,n) => ({...personalTask,id:n + 93,title:'Поручение ' + n,deadline:null}))];
  let seenEvent = 3;
  let handleWrite = null;
  let handleDeadlines = null;
  let eventDelay = 0;
  let deadlineDelay = 0;
  if (scheduleZone) {
    await page.clock.setFixedTime(new Date('2034-01-11T15:01:00Z'));
    first.time = '18:00';
    personalEvents.push({...first,id:4,time:'16:00',title:'Встреча уже началась',location:'Аудитория 4'});
    personalEvents.push({...first,id:6,time:'16:00',title:'Завершённая встреча',status:'done',status_label:'Проведено'});
  } else if (loadingCheck) first.date = deadline;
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
      if (url.searchParams.has('start_date')) monthReads.push([p, url.searchParams.get('start_date'), url.searchParams.get('end_date')]);
      if (p === '/api/me') return json({id: 5, role:'leader', roles:['leader'], role_label:'Руководитель региона', full_name:'Учебный Руководитель',
        has_personal_cabinet:true, regions:[{id:1,name:'Учебный регион'}], editable_region_ids:[1],
        counters:{personal_events:personalEvents.filter(e=>e.id>seenEvent).length}});
      if (p === '/api/news') return json({items:[],reaction_set:[]});
      if (p === '/api/dashboard') return json({members:{by_status:[],total:2},finance:{balance:0},upcoming_events:[],birthdays:[],counters:{}});
      if (p === '/api/members') return json({items:members});
      if (p === '/api/cells') return json({items:[]});
      if (p === '/api/tasks') {
        if (loadingCheck === 'task-deadlines') {
          const byDue = url.searchParams.get('order') === 'deadline';
          taskOrders.push(byDue);
          return json({items:byDue ? taskList : taskList.slice().reverse(),has_inbox:true});
        }
        if (!url.searchParams.has('personal')) return json({items:loadingCheck === 'manager-scopes' ? [managedTask] : []});
        if (loadingCheck === 'history') return json({items:[eventTask]});
        if (handleDeadlines) return handleDeadlines(route);
        if (deadlineDelay) await wait(deadlineDelay);
        return json({items:[personalTask]});
      }
      if (p === '/api/tasks/event/9/status') {
        assert.equal(req.postDataJSON().status, 'done');
        return json({ok:true,status:'done',status_label:'Выполнена'});
      }
      if (p === '/api/tasks/91/status') {
        if (loadingCheck === 'manager-scopes') {
          assert.equal(req.postDataJSON().status, 'done');
          return json({...managedTask,status:'done',effective_status:'done',status_label:'Выполнена'});
        }
        if (loadingCheck === 'task-deadlines') {
          taskStates.push(req.postDataJSON().status);
          Object.assign(reviewed,{status:'review', effective_status:'review', status_label:'На проверке', review_note:null});
          return json(reviewed);
        }
        assert.equal(req.postDataJSON().status, 'in_progress');
        Object.assign(personalTask,{status:'in_progress', effective_status:'in_progress', status_label:'В работе'});
        return json(personalTask);
      }
      if (p === '/api/events/mine') {
        if (eventDelay) await wait(eventDelay);
        const eventId = url.searchParams.get('event_id');
        if (eventId) {
          readsForConfirmation.push(Number(eventId));
          return json({items:personalEvents.filter(event => event.id === Number(eventId)), seen_cursor:0});
        }
        if (loadingCheck === 'history') {
          if (url.searchParams.has('start_date')) {
            return json({items:[first, ...[10,11,12].map(id => ({...first,id}))]});
          }
          if (url.searchParams.has('after_id')) return json({items:[{...first,id:8}], next_page:null, seen_cursor:8});
          return json({items:[first], next_page:{after_date:first.date, after_id:first.id, through_id:8},seen_cursor:0});
        }
        const scope = url.searchParams.get('scope');
        const results = personalEvents.filter(event => scope === 'all' || (scope === 'past') === (event.id === past.id));
        return json({items:results, time_zone:scheduleZone, seen_cursor:scope === 'past' ? 0 : scheduleZone ? first.id : personalEvents.at(-1).id});
      }
      if (p === '/api/me/seen' && req.postDataJSON().section === 'events') {
        seenEvent = req.postDataJSON().cursor;
        if (!loadingCheck && seenEvent === first.id && personalEvents.length === 2) {
          personalEvents.push({...first,id:8,title:'Ещё одна предстоящая встреча'});
        }
        return json({ok:true});
      }
      if (p === '/api/events' && req.method() === 'GET') {
        const scope = url.searchParams.get('scope');
        managerEventScopes.push(scope);
        if (failManagedPeriod && !url.searchParams.has('start_date')) {
          failManagedPeriod = false;
          return route.fulfill({status:503,json:{detail:'Учебный сбой фильтра'}});
        }
        if (loadingCheck === 'manager-scopes' && url.searchParams.has('start_date')) {
          return json({items:[{...first,time:'18:00'},{...first,id:12,time:'11:00'}],seen_cursor:0});
        }
        if (scope === 'past') return json({items:[past]});
        if (scope === 'all') return json({items:[...items,past]});
        return json({items});
      }
      const match = p.match(/^\/api\/events\/(\d+)$/);
      if (match && req.method() === 'GET') return json(items.find(item => item.id === Number(match[1])));
      if (p.startsWith('/api/events') && req.method() !== 'GET') {
        const payload = req.postDataJSON();
        writes.push({method:req.method(), path:p, payload, key:req.headers()['idempotency-key']});
        if (handleWrite) return handleWrite(route,payload);
        if (p.endsWith('/attendance')) {
          assert(!Object.hasOwn(payload,'member_ids'));
          const confirmed = new Set(first.attended_member_ids);
          const declined = new Set(first.declined_member_ids);
          for (const change of payload.changes || []) {
            const id = change.member_id;
            if (id === 22 && first.total_attendees == null) continue; // Partial acknowledgement.
            if (change.attended) { confirmed.add(id); declined.delete(id); }
            else { confirmed.delete(id); declined.add(id); }
          }
          first.attended_member_ids = [...confirmed];
          first.declined_member_ids = [...declined];
          if (Object.hasOwn(payload,'total_attendees')) first.total_attendees = payload.total_attendees;
          return json({ok:true,attended:first.attended_member_ids,
            declined_member_ids:first.declined_member_ids,total_attendees:first.total_attendees});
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
  async function openManagedEvents() {
    await openAccountAction(page, 'management');
    await page.locator('#view[data-screen="dashboard"]').waitFor();
    const firstRequest = managerEventScopes.length;
    await openSection(page, 'events');
    await page.locator('#addEvent').waitFor();
    await page.locator('#calRoot .calendar__nav-title').waitFor();
    assert.deepEqual(managerEventScopes.slice(firstRequest).sort(), ['all','upcoming']);
  }
  async function checkManagerScopes() {
    const calendar = page.locator('#calRoot');
    const month = calendar.locator('.calendar__nav-title');
    const initialMonth = await month.textContent();
    const mountedGrid = await calendar.locator('.calendar__grid').elementHandle();
    const calendarReads = monthReads.length;
    const rowIds = () => page.locator('#view [data-event]').evaluateAll(nodes => nodes.map(node => node.dataset.event));
    if (loadingCheck === 'manager-scopes') {
      failManagedPeriod = true;
      await click('[data-scope="past"]');
      await expectText('.agenda-list > [role="status"]', 'Выберите период ещё раз');
      assert.deepEqual(await rowIds(), ['7']);
      assert.equal(await page.locator('[data-scope="upcoming"]').getAttribute('aria-pressed'), 'true');
    }
    for (const [scope, rows] of [
      ['all', ['7','3']],
      ['past', ['3']],
      ['upcoming', ['7']],
    ]) {
      const firstRequest = managerEventScopes.length;
      const filter = '[data-scope="' + scope + '"]';
      await click(filter);
      await page.locator(filter + '[aria-pressed="true"]').waitFor();
      await month.waitFor();
      assert.deepEqual(managerEventScopes.slice(firstRequest), [scope]);
      assert.equal(monthReads.length, calendarReads);
      assert(await mountedGrid.evaluate(node => node === document.querySelector('#calRoot .calendar__grid')));
      assert.equal(await page.locator('.agenda-list > [role="status"]').textContent(), '');
      assert.deepEqual(await rowIds(), rows);
      assert.equal(await month.textContent(), initialMonth);
      if (loadingCheck === 'manager-scopes') {
        const today = calendar.locator('[data-cal-day="' + deadline + '"]');
        assert.equal(await today.locator('.calendar__dot:not(.calendar__dot--task)').count(), 2);
        assert.equal(await today.locator('.calendar__dot--task').count(), 1);
      }
    }
    await mountedGrid.dispose();
    check('Список меняет период без повторной загрузки календаря', {requestsPerChange:1, calendarReloads:0});
    if (loadingCheck === 'manager-scopes') {
      await calendar.locator('[data-cal-day="' + deadline + '"]').click();
      const eventRow = page.locator('#modal [data-agenda-event="7"]');
      assert.deepEqual(await page.locator('#modal [data-agenda-event]').evaluateAll(nodes =>
        nodes.map(node => node.dataset.agendaEvent)), ['12','7']);
      await eventRow.focus();
      await page.keyboard.press('Enter');
      await page.locator('#evAttendance').waitFor();
      await back();
      await page.locator('#modal [data-agenda-task="91"]').click();
      await expectText('#modalTitle', personalTask.title);
      await click('#modal [data-status="done"]');
      await page.locator('#modal').waitFor({state:'hidden'});
      await calendar.locator('[data-cal-day="' + deadline + '"]').click();
      await page.locator('#managerAgenda').waitFor();
      assert.equal(await page.locator('#managerAgenda [data-agenda-task]').count(), 0);
      check('Календарь руководителя открывает событие и задачу', {eventId:7, taskId:91});
    }
  }
  async function checkLoading() {
    const eventRows = page.locator('#myEventList');
    const row = eventRows.locator('[data-my-event="7"]');
    const calendar = page.locator('#calRootMine');
    const day = calendar.locator('[data-cal-day="' + deadline + '"]');
    const openEvents = () => page.locator('#tabs [data-tab="myEvents"]').tap();
    const home = page.locator('#view .feed-empty');
    const openHome = async () => {
      await page.locator('#tabs [data-tab="home"]').tap();
      await home.waitFor();
    };
    await home.waitFor();
    if (loadingCheck === 'measure') {
      eventDelay = 70;
      for (const [delay, count] of [[650, 7], [90, 5]]) {
        deadlineDelay = delay;
        const samples = [];
        for (let index = 0; index < count; index++) {
          const started = performance.now();
          await openEvents();
          const [eventMs, calendarMs] = await Promise.all([row.waitFor(), day.waitFor()]
            .map(pending => pending.then(() => Math.round(performance.now() - started))));
          samples.push({eventMs, calendarMs});
          await openHome();
        }
        check('Время до списка и календаря', {eventDelay, deadlineDelay, samples});
      }
      return;
    }

    function deferDeadlines(status = 200) {
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      handleDeadlines = async route => {
        await gate;
        await route.fulfill({status, json:status === 200 ? {items:[personalTask]} : {detail:'Учебный сбой загрузки'}});
      };
      return release;
    }
    function isDeadline(request) {
      const url = new URL(request.url());
      return url.pathname === '/api/tasks' && url.searchParams.get('personal') === 'true';
    }
    async function openBeforeDeadlines() {
      await Promise.all([page.waitForRequest(isDeadline), openEvents()]);
      await row.waitFor({timeout:1500});
      assert.equal(await calendar.getAttribute('aria-busy'), 'true');
      assert.equal(await day.count(), 0);
    }

    let release = deferDeadlines();
    try {
      await openBeforeDeadlines();
      assert.equal(await calendar.getByRole('status').textContent(), 'Загружаем календарь…');
      await click('[data-my-scope="past"]');
      await eventRows.locator('[data-my-event="3"]').waitFor();
      await click('[data-my-scope="upcoming"]');
      await row.tap();
      await page.locator('#rsvpYes').waitFor();
      release();
      await day.locator('.calendar__dot--task').waitFor();
      assert.equal(await calendar.getAttribute('aria-busy'), null);
      assert.equal(await modalTitle(), title);
      await back();
      await page.locator('#modal').waitFor({state:'hidden'});
      await day.tap();
      await page.locator('[data-agenda-task="91"]').waitFor();
      await click('#modalCloseX');
      check('События доступны до загрузки календаря', {dialogStayedOpen:true, taskDeadlineVisible:true});
    } finally { release(); }
    await openHome();

    release = deferDeadlines(503);
    try {
      await openBeforeDeadlines();
      release();
      await day.locator('.calendar__dot').waitFor();
      assert.equal(await day.locator('.calendar__dot--task').count(), 0);
      assert.equal(await calendar.getAttribute('aria-busy'), null);
      assert.match(await day.getAttribute('aria-label'), /Сроки задач загружены не полностью/);
      const emptyDay = calendar.locator('[data-cal-day]:not(:has(.calendar__dot))').first();
      await emptyDay.tap();
      await expectText('#participantAgenda', 'Сроки задач не загрузились');
      assert.equal(await page.locator('#participantAgenda').getByText('Ничего не назначено').count(), 0);
      await click('#modalCloseX');
      await page.locator('#modal').waitFor({state:'hidden'});
      await day.tap();
      const agenda = page.locator('#participantAgenda');
      await expectText('#participantAgenda', 'Сроки задач не загрузились');
      assert.equal(await agenda.getByText('Ничего не назначено').count(), 0);
      assert.equal(await agenda.locator('[data-agenda-event]').count(), 1);
      const initialTitle = await modalTitle();
      handleDeadlines = null;
      const firstRead = monthReads.length;
      await agenda.locator('[data-calendar-retry]').click();
      await agenda.locator('[data-agenda-task="91"]').waitFor();
      assert.equal(await modalTitle(), initialTitle);
      assert.deepEqual(monthReads.slice(firstRead).map(entry => entry[0]), ['/api/tasks']);
      assert.equal(await agenda.locator('[data-calendar-retry]').count(), 0);
      await click('#modalCloseX');
      await page.locator('#modal').waitFor({state:'hidden'});
      assert.equal(await day.locator('.calendar__dot--task').count(), 1);
      const start = monthReads.length;
      await calendar.locator('[data-cal-nav="1"]').click();
      await calendar.locator('[data-cal-nav="-1"]').waitFor();
      const next = monthReads.slice(start);
      assert.deepEqual(next.map(read => read[0]).sort(), ['/api/events/mine','/api/tasks']);
      assert.notEqual(next[0][1], monthReads[start - 1][1]);
      assert.deepEqual(next[0].slice(1), next[1].slice(1));
      await calendar.getByRole('button', {name:'Сегодня', exact:true}).click();
      await day.waitFor();
      assert(await day.evaluate(node => node === document.activeElement));
      assert.equal(await calendar.locator('[data-cal-today]').count(), 0);
      await row.tap();
      await page.locator('#rsvpYes').waitFor();
      await back();
      await page.locator('#modal').waitFor({state:'hidden'});
      check('Календарь показывает события при сбое задач', {});
    } finally { release(); }
    await openHome();

    release = deferDeadlines();
    try {
      await openBeforeDeadlines();
      await openHome();
      const response = page.waitForResponse(item => isDeadline(item.request()));
      release();
      assert.equal((await response).status(), 200);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await calendar.count(), 0);
      await home.waitFor();
      check('Запоздалый календарь не заменяет открытый раздел', {});
    } finally { release(); }
  }
  async function checkAgendaRefresh() {
    const date = page.locator('#calRootMine [data-cal-day="' + deadline + '"]');
    await click('[data-work-queue="myEvents"]');
    await date.waitFor();
    await date.click();
    const agenda = page.locator('#participantAgenda');
    await agenda.waitFor();
    const eventRow = agenda.locator('[data-agenda-event="7"]');
    await eventRow.click();
    let release, sent;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { sent = resolve; });
    handleWrite = async route => {
      sent();
      await gate;
      const nextDay = new Date(deadline + 'T12:00:00Z');
      nextDay.setUTCDate(nextDay.getUTCDate() + 1);
      first.date = nextDay.toISOString().slice(0, 10);
      return route.fulfill({status:503, json:{detail:'Учебный обрыв подтверждения'}});
    };
    try {
      await click('#rsvpYes');
      await started;
      await back();
      await agenda.waitFor();
      const initial = await agenda.elementHandle();
      const task = agenda.locator('[data-agenda-task="91"]');
      await task.focus();
      release();
      await eventRow.waitFor({state:'hidden'});
      assert(await initial.evaluate(node => node === document.getElementById('participantAgenda')));
      assert(await task.evaluate(node => node === document.activeElement));
      await initial.dispose();
      await click('#modalCloseX');
      await page.locator('#modal').waitFor({state:'hidden'});
      assert(await date.evaluate(node => node === document.activeElement));
      check('Поздний перенос обновляет открытый день на месте и сохраняет фокус', {eventId:7});
    } finally { release(); handleWrite = null; }
  }
  async function checkTasks() {
    await click('#tabs [data-tab="tasks"]');
    const order = page.getByRole('button', {name:'По сроку', exact:true});
    const row = page.locator('#taskList [data-task="91"]');
    const firstTask = page.locator('#taskList [data-task]').first();
    await row.waitFor();
    assert.equal(await firstTask.getAttribute('data-task'), '105');
    await order.click();
    await page.locator('#taskDueOrder[aria-pressed="true"]').waitFor();
    assert.equal(await firstTask.getAttribute('data-task'), '91');
    assert.deepEqual(taskOrders, [false,true]);
    const orderRect = await order.boundingBox();
    const filterRect = await page.locator('.tasks-filters').boundingBox();
    assert(Math.abs(orderRect.y - filterRect.y) < 10, 'Сортировка в той же строке, что и фильтр');
    await page.locator('#taskSearch').fill('доработку  ПЛАН');
    await expectText('#taskSearchFeedback', 'Найдено 1');
    assert.equal(await firstTask.getAttribute('data-task'), '91');
    await page.locator('#taskSearch').fill('План');
    await expectText('#taskSearchFeedback', 'Найдено 2');
    assert(await page.locator('#taskSearchFeedback').isVisible());
    assert.equal(await page.locator('#taskList [data-task]').count(), 2);
    await expectText('[data-task="91"] .badge', 'На доработку');
    await row.click();
    const dialog = page.locator('#modal');
    assert(await dialog.locator('[data-task-review-note]').evaluate(note =>
      Boolean(note.compareDocumentPosition(document.querySelector('#modal .agenda-description')) & Node.DOCUMENT_POSITION_FOLLOWING)));
    const offer = dialog.getByRole('button',{name:'Сдать задачу',exact:true});
    await offer.click();
    await dialog.getByRole('button',{name:'Отмена',exact:true}).click();
    assert.deepEqual(taskStates, []);
    await offer.click();
    const submit = dialog.getByRole('button',{name:'Отправить на проверку',exact:true});
    assert(await submit.evaluate(button => button.scrollWidth <= button.clientWidth + 1));
    await submit.click();
    await expectText('[data-task="91"] .badge', 'На проверке');
    assert.deepEqual(taskStates, ['review']);
    assert(!await dialog.locator('[data-task-review-note]').isVisible());
    await click('#modalCloseX');
    await page.locator('#modal').waitFor({state:'hidden'});
    await page.locator('#taskSearch').fill('Несуществующая строка');
    await expectText('#taskSearchFeedback', 'Найдено 0');
    await page.locator('#taskSearch').fill('');
    await click('#tabs [data-tab="home"]');
    await page.locator('#view .feed-empty').waitFor();
    await click('#tabs [data-tab="tasks"]');
    await page.locator('#taskDueOrder[aria-pressed="true"]').waitFor();
    assert.deepEqual(taskOrders, [false,true,true]);
    check('Сортировка задач, поиск, доработка, отмена и повторная сдача', {taskOrders, taskStates});
  }
  try {
    await page.goto(loadingCheck === 'history' ? origin + '/?event=3' : origin);
    if (loadingCheck === 'task-deadlines') {
      await checkTasks();
      assert.deepEqual(errors, []);
      return;
    }
    if (loadingCheck === 'history') {
      await expectText('#modalTitle', past.title);
      assert.deepEqual(readsForConfirmation, [3]);
      assert.equal(writes.length, 0);
      await click('#modalCloseX');
      await page.locator('#modal').waitFor({state:'hidden'});
      const day = page.locator('#calRootMine [data-cal-day="' + deadline + '"]');
      await day.locator('.calendar__dot--task').waitFor();
      assert.equal(await day.locator('.calendar__dot:not(.calendar__dot--task)').count(), 3);
      assert.match(await day.getAttribute('aria-label'), /Мероприятий: 4. Сроков задач: 1/);
      await day.click();
      await click('#participantAgenda [data-agenda-task="event-9"]');
      await click('#modal [data-status="done"]');
      await page.locator('#modal').waitFor({state:'hidden'});
      await day.click();
      await page.locator('#participantAgenda').waitFor();
      assert.equal(await page.locator('#participantAgenda [data-agenda-task]').count(), 0);
      await click('#modalCloseX');
      await page.locator('#modal').waitFor({state:'hidden'});
      await click('#myEventsMore');
      await page.locator('[data-my-event="8"]').waitFor();
      assert(!await page.locator('#myEventsMore').isVisible());
      assert.equal(writes.length, 0);
      check('Ссылка за пределами списка, оба вида меток на занятой дате и подгрузка с сервера', {events:4, deadlines:1});
      assert.deepEqual(errors, []);
      return;
    }
    if (scheduleZone) {
      await page.locator('[data-work-queue="myEvents"]').tap();
      const eventRows = () => page.locator('#myEventList [data-my-event]').evaluateAll(nodes => nodes.map(node => node.dataset.myEvent));
      await page.locator('#myEventList [data-my-event]').first().waitFor();
      assert.deepEqual(await eventRows(), ['4','7','6']);
      await expectText('.participant-event-group--today', 'Аудитория 4');
      await expectText('.participant-event-group--changes', 'Проведено');
      await click('[data-my-scope="past"]');
      await page.locator('#myEventList [data-my-event="3"]').waitFor();
      assert.deepEqual(await eventRows(), ['3']);
      check('Граница предстоящих событий использует расписание, когда телефон в другом часовом поясе', {scheduleZone, phoneZone:'Asia/Tokyo'});
      assert.deepEqual(errors, []);
      return;
    }
    if (loadingCheck === 'manager-scopes') {
      await openManagedEvents();
      await checkManagerScopes();
      assert.deepEqual(errors, []);
      return;
    }
    if (loadingCheck === 'agenda-refresh') {
      await checkAgendaRefresh();
      assert.deepEqual(errors, []);
      return;
    }
    if (loadingCheck) {
      await checkLoading();
      assert.deepEqual(errors, []);
      return;
    }
    const queued = page.locator('[data-work-queue="myEvents"]');
    await queued.tap();
    await click('[data-my-scope="past"]');
    await page.locator('#myEventList [data-my-event="3"]').waitFor();
    await click('#tabs [data-tab="home"]');
    await queued.waitFor();
    assert.equal(await queued.locator('span').innerText(), 'События');
    assert.equal(await queued.locator('strong').innerText(), '1');
    await queued.tap();
    await page.locator('[data-my-scope="upcoming"][aria-pressed="true"]').waitFor();
    assert.deepEqual(await page.locator('#myEventList [data-my-event]').evaluateAll(nodes=>nodes.map(n=>n.dataset.myEvent)), ['7','8']);
    check('Из рабочей очереди открыты предстоящие события', {newCount:1, upcomingRows:2});
    await click('#myEventList [data-my-event="7"]');
    assert(await page.locator('#rsvpNo').isVisible());
    assert(!await page.locator('#rsvpCancel').isVisible());
    await click('#rsvpYes');
    await expectText('#rsvpStatus', 'Вы записаны');
    assert.equal(await modalTitle(), title);
    handleWrite = route => route.fulfill({status:503, json:{detail:'Ответ не сохранился. Попробуйте ещё раз.'}});
    await click('#rsvpOptions');
    await click('#rsvpNo');
    await page.locator('#rsvpRetry').waitFor();
    assert.equal(await page.locator('#rsvpStatus').textContent(), 'Вы записаны');
    handleWrite = null;
    await click('#rsvpRetry');
    await expectText('#rsvpStatus', 'Вы не идёте');
    await click('#rsvpOptions');
    handleWrite = (route, payload) => {
      first.going = payload.going;
      return route.abort('failed');
    };
    await click('#rsvpYes');
    await expectText('#rsvpStatus', 'Вы записаны');
    handleWrite = null;
    assert.deepEqual(readsForConfirmation, [7, 7]);
    assert.equal(await page.locator('#modal .action-error').count(), 0);
    assert.equal(await page.locator('#myEventList [data-my-event="7"] [data-event-answer]').textContent(), 'иду');
    await click('#rsvpOptions');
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
    await expectText('#modalTitle', agendaTitle);
    assert.equal(await modalTitle(), agendaTitle);
    await expectText('[data-agenda-task="91"] [data-agenda-task-status]', 'В работе');
    assert(await page.locator('[data-agenda-task="91"]').evaluate(node => document.activeElement === node));
    await click('#modalCloseX');
    check('Смена статуса обычной задачи сохраняет выбранный день',{taskStatus:personalTask.status});
    await openManagedEvents();
    await checkManagerScopes();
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
    await click('#modalCloseX');
    await openDay(dayB);
    await click('#agendaAdd');
    assert.equal(await page.locator('#evDate').inputValue(),dayB);
    assert.equal(await page.locator('#evTitle').inputValue(),'');
    await click('#evCancel'); await click('#modalCloseX');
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
    await click('#modalCloseX');
    await expectText('[data-event="7"]','Изменённая читательская встреча');
    await openCard();
    check('Возврат из редактирования и сохранённое место',{location:first.location});

    await click('#evAttendance');
    await page.locator('#attTotal').fill('-1');
    await click('#attSave');
    await page.locator('#attTotalError').waitFor();
    assert(await page.locator('#attTotal').evaluate(node => node === document.activeElement));
    await page.locator('#attTotal').fill('36');
    await page.locator('#attList input[value="21"]').check();
    await page.locator('#attSearch').fill('Никого');
    await expectText('#attCount', 'Никого не нашли. Отмечено 1 из 2');
    await page.locator('#attSearch').fill('учеб  Второй');
    assert.equal(await page.locator('#attList label:visible').count(), 1);
    await page.locator('#attList input[value="22"]').check();
    await page.locator('#modal').getByRole('button', {name:'Очистить поиск'}).click();
    assert.equal(await page.locator('#attList label:visible').count(), 2);
    await expectText('#attCount', 'Отмечено 2 из 2');
    await capture('attendance-filter');
    await back(); await click('#evAttendance');
    assert.equal(await page.locator('#attTotal').inputValue(),'36');
    assert.equal(await page.locator('#attList input:checked').count(),2);
    handleWrite = route => route.abort('failed');
    await click('#attSave'); await page.locator('#modal .action-error').waitFor();
    assert.equal(await page.locator('#attList input:checked').count(),2);
    handleWrite = null;
    await click('#attSave');
    await expectText('#modal .attendance-result','Сохранено отметок — 1 из 2');
    assert.deepEqual(writes.at(-1).payload, {changes:[
      {member_id:21,previous:null,attended:true},{member_id:22,previous:null,attended:true}
    ],total_attendees:36,previous_total_attendees:null});
    await expectText('#modal .event-details','1 из 2');
    assert(await page.locator('#modal').textContent().then(t => t.includes('36')));
    await page.getByText('Отмечено членов отделения',{exact:true}).scrollIntoViewIfNeeded();
    await capture('attendance-confirmed');
    check('Карточка отражает только подтверждённые сервером отметки',{requested:2,accepted:1});

    const priorWrites = writes.length;
    for (const total of ['34','35','34']) {
      await click('#evAttendance');
      if (first.total_attendees === 36) first.attended_member_ids.push(22);
      await page.locator('#attTotal').fill(total);
      await click('#attSave');
      await page.locator('#evAttendance').waitFor();
      await expectText('#modal .event-details','2 из 2');
    }
    assert.deepEqual(writes.slice(priorWrites).map(w => w.payload),[
      {total_attendees:34,previous_total_attendees:36},
      {total_attendees:35,previous_total_attendees:34},
      {total_attendees:34,previous_total_attendees:35},
    ]);
    assert.equal(first.total_attendees,34);
    check('Правка числа гостей не отправляет отметки и сохраняет новую запись',{serverTotal:first.total_attendees});

    await click('#evAttendance');
    const second = page.locator('#attList input[value="22"]');
    await second.uncheck();
    first.attended_member_ids = [21];
    handleWrite = route => route.fulfill({status:409,json:{detail:'Изменились отметки'}});
    await click('#attSave');
    await expectText('#attList','Ответ снят');
    assert.deepEqual(writes.at(-1).payload,{changes:[{member_id:22,previous:true,attended:false}]});
    assert.equal(await second.isChecked(),false);
    await second.check();
    await page.locator('#attTotal').fill('40');
    first.declined_member_ids = [22];
    await click('#attSave');
    await expectText('#attList','Не идёт');
    assert.equal(await second.isChecked(),false);
    assert.equal(await page.locator('#attTotal').inputValue(),'40');
    handleWrite = null;
    await click('#attSave');
    await page.locator('#evAttendance').waitFor();
    assert.deepEqual(writes.at(-1).payload,{total_attendees:40,previous_total_attendees:34});
    assert.deepEqual(first.declined_member_ids,[22]);
    check('Свежий отказ после конфликта виден, остальные правки остаются в черновике',{});

    await click('#evAttendance');
    await page.locator('#attTotal').fill('37');
    let complete, arrived;
    const pending = new Promise(resolve => { arrived = resolve; });
    handleWrite = async route => { arrived(); await new Promise(resolve => {complete=resolve;}); return route.fulfill({status:503,json:{detail:'Учебный сбой старого запроса'}}); };
    await click('#attSave'); await pending;
    await back(); await click('#modalCloseX');
    await click('#addEvent');
    await page.locator('#evTitle').fill('Следующее мероприятие');
    await expectText('#modal .event-form-region', 'Учебный регион');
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
  const browser = await launchBrowser(process.env.PRODUCT_BROWSER || 'chromium');
  try {
    const hosts = ['manager-scopes','agenda-refresh','time-zone','history'].includes(loadingMode) ? [['telegram',390]] : [['browser',320],['telegram',390]];
    for (const [host,width] of hosts) {
      await scenario(browser,host,width);
      if (!loadingMode) await scenario(browser,host,width,'verify');
    }
    if (!loadingMode) {
      await scenario(browser,'telegram',390,'agenda-refresh');
      await scenario(browser,'telegram',390,'manager-scopes');
      await scenario(browser,'telegram',390,'time-zone');
      await scenario(browser,'telegram',390,'history');
      await scenario(browser,'browser',320,'task-deadlines');
      await scenario(browser,'telegram',390,'task-deadlines');
    }
    fs.writeFileSync(path.join(output,'checks.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result,null,2));
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });

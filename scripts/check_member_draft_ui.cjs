/* Mobile regional roster, entirely from local assets and synthetic responses. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launchBrowser, openAccountAction, openSection } = require('./ui_test_runtime.cjs');

const assets = path.resolve(__dirname, '../webapp');
const output = path.resolve(process.argv[2] || path.join(__dirname, '../test-artifacts/member-draft'));
const origin = 'http://127.0.0.1:8358';
const statuses = [{ value: 'activist', label: 'Корпорант' }, { value: 'member', label: 'Член Братства' },
  { value: 'alumni', label: 'Выпускник' }];
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css',
  '.woff2': 'font/woff2', '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml' };

async function walkthrough(browser, telegram, width) {
  const host = telegram ? 'telegram' : 'browser';
  const viewport = { width, height: 760 };
  const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const errors = [], writes = [], checks = [];
  const pages = [];
  let revoked = false;
  let delayed;
  let releaseFirstSave, releasePurchases;
  const people = Array.from({ length: 42 }, (_, index) => {
    const status = statuses[index % 2];
    return { id: index + 1, full_name: 'Контрольная-Демонстрационная Александра ' + (index + 1),
      status: status.value, status_label: status.label, comment: 'Первоначальная запись', region_id:1, cell_id:7 };
  });
  if (telegram) await page.addInitScript(() => {
    window.Telegram = { WebApp: { initData: 'synthetic-only', ready() {}, expand() {}, onEvent() {},
      isVersionAtLeast: version => version === '6.1',
      BackButton: { isVisible: false, onClick(callback) { window.fixtureBack = callback; },
        show() { this.isVisible = true; }, hide() { this.isVisible = false; } } } };
  });
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const method = request.method();
    let result;
    if (url.pathname === '/api/auth/options') result = { vk: false };
    else if (url.pathname === '/api/me') result = {
      id: 21, full_name: 'Руководитель Учебного Региона', role: 'leader', roles: ['leader'],
      role_label: 'Руководитель региона', has_personal_cabinet: true, regions: [{ id: 1, name: 'Учебный регион' }],
      editable_region_ids: [1], counters: {regions: {1: {new_purchases: 2}}}, dictionaries: { member_statuses: statuses }
    };
    else if (url.pathname === '/api/news') result = { items: [], reaction_set: [] };
    else if (url.pathname === '/api/dashboard') result = { members: { by_status: [], total: people.length },
      upcoming_events: [], birthdays: [], finance: { balance: 0 }, counters: {} };
    else if (url.pathname === '/api/cells/options') {
      assert.equal(url.searchParams.get('region_id'), '1');
      if (telegram) assert.match(request.headers().authorization, /^tma /);
      else assert.equal(request.headers()['x-cabinet-actor'], '21');
      result = {items:[{id:7,name:'Учебный вуз'}]};
    }
    else if (url.pathname === '/api/tasks/assignees') result = { items: [] };
    else if (url.pathname === '/api/members' && method === 'GET') {
      const { searchParams } = url;
      if (revoked) return route.fulfill({ status:403, json:{detail:'Нет доступа к составу'} });
      const matches = people.filter(row => row.full_name.toLowerCase().includes((searchParams.get('q') || '').toLowerCase())
        && (!searchParams.get('status') || row.status === searchParams.get('status'))
        && (searchParams.get('new_purchases') !== 'true' || row.id === 2));
      const limit = Number(searchParams.get('limit'));
      assert(limit && ['summary','options'].includes(searchParams.get('view')));
      const start = Number(searchParams.get('after') || 0);
      const items = matches.slice(start,start+limit).map(({id,full_name,status_label}) => ({id,full_name,status_label}));
      const next = start+limit < matches.length ? String(start+limit) : null;
      pages.push({start,limit,query:searchParams.get('q')});
      if (start && delayed) await delayed;
      result = { items, next_after:next, has_more:Boolean(next), new_purchases: 2, total: people.length, counts: statuses.map(s => ({ status: s.value, label: s.label,
        count: people.filter(p => p.status === s.value).length })) };
    } else if (/^\/api\/members\/\d+$/.test(url.pathname) && method === 'GET') {
      if (revoked) return route.fulfill({ status:403, json:{detail:'Нет доступа к составу'} });
      assert.equal(url.searchParams.get('region_id'),'1');
      result = people.find(record => record.id === Number(url.pathname.split('/').at(-1)));
    } else if (url.pathname === '/api/members/31/shop-purchases' && method === 'GET') {
      const status = await new Promise(resolve => { releasePurchases = resolve; });
      return route.fulfill({status, json:status === 200 ? {items:[]} : {detail:'Не удалось открыть покупки'}});
    } else if (url.pathname === '/api/members/31' && method === 'PATCH') {
      const payload = request.postDataJSON();
      writes.push({ method, payload });
      if (writes.length === 1) {
        await new Promise(resolve => { releaseFirstSave = resolve; });
        return route.fulfill({ status: 503, json: { detail: 'Повторите сохранение' } });
      }
      result = Object.assign(people[30], payload);
    } else if (url.pathname === '/api/members' && method === 'POST') {
      const payload = request.postDataJSON();
      writes.push({ method, payload });
      result = { ...payload, id: 43, status_label: statuses[0].label };
      people.push(result);
    } else if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: { detail: 'Нет тестового маршрута' } });
    if (result !== undefined) return route.fulfill({ json: result });
    const file = path.resolve(assets, url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/static\//, ''));
    if (!file.startsWith(assets + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404 });
    return route.fulfill({ path: file, contentType: types[path.extname(file)] || 'application/octet-stream' });
  });

  const screenshot = name => page.screenshot({ path: path.join(output, host + '-' + name + '.png') });
  const back = async () => {
    if (telegram) {
      assert(await page.evaluate(() => Telegram.WebApp.BackButton.isVisible));
      await page.evaluate(() => window.fixtureBack());
    } else {
      await page.waitForFunction(() => Boolean(history.state?.academistDetail));
      await page.evaluate(() => history.back());
    }
    await page.waitForFunction(() => document.querySelector('[data-draft-keep]') || !document.querySelector('#modal'));
  };
  const checkPrompt = async (stage, selector, expected) => {
    const keep = page.locator('[data-draft-keep]'), discard = page.locator('[data-draft-discard]');
    const guarded = await keep.isVisible();
    const check = { stage, guarded };
    checks.push(check);
    await screenshot(stage);
    if (guarded) {
      if (width === 320) {
        const first = await keep.boundingBox(), second = await discard.boundingBox();
        check.stacked = second.y >= first.y + first.height - 1;
        assert(check.stacked, 'Кнопки выбора должны находиться на отдельных строках при 320 px и 125%');
        assert(second.x >= 0 && second.x + second.width <= width + 1);
      }
      await keep.tap();
      assert.equal(await page.locator(selector).inputValue(), expected);
    }
    return guarded;
  };

  try {
    await page.goto(origin + (telegram ? '/' : '/?web=1'));
    await page.addStyleTag({ content: 'html { font-size: 125% !important; }' });
    await openAccountAction(page, 'management', 'tap');
    await page.locator('[data-tab="dashboard"]').waitFor();
    const queued = page.locator('[data-work-queue="members"]');
    await queued.waitFor();
    assert.equal(await queued.locator('strong').innerText(), '2');
    await queued.tap();
    const purchasesList = page.getByRole('dialog');
    await purchasesList.getByRole('heading', {name:'Новые покупки · 2'}).waitFor();
    const purchaseMembers = await purchasesList.locator('[data-purchases-member]').allTextContents();
    assert.deepEqual(purchaseMembers, [people[1].full_name]);
    await page.locator('#modalCloseX').tap();
    await page.locator('#tabs [data-tab="dashboard"]').tap();
    await openSection(page, 'members', 'tap');
    const search = page.getByRole('searchbox', { name: 'Поиск по ФИО' });
    await search.fill('Контрольная');
    const filter = page.locator('#memberFilter');
    await filter.tap();
    await page.getByRole('dialog').getByRole('button', {name:/Корпорант/}).tap();
    await page.waitForFunction(() => document.querySelectorAll('[data-member]').length === 21);
    assert.match(await filter.innerText(), /Корпорант · 21/);
    assert(await page.locator('#memberFilterClear').isVisible());
    const row = page.locator('[data-member="31"]');
    await row.scrollIntoViewIfNeeded();
    const top = await page.evaluate(() => scrollY);
    assert(top > 0);
    await row.tap();
    assert.equal(await page.locator('#mCell').inputValue(), '7');
    const comment = page.locator('#mComment'), purchases = page.locator('#mPurchases');
    let loadingPurchases = page.waitForRequest(request => request.url().includes('shop-purchases?preview'));
    await purchases.tap(); await loadingPurchases;
    assert(!await comment.isEnabled(), 'Чистая форма не должна принимать ввод во время перехода');
    const cancelMove = page.getByRole('button',{name:'Отменить переход'});
    await cancelMove.waitFor();
    if (telegram) await page.evaluate(() => window.fixtureBack()); else await cancelMove.tap();
    await page.waitForFunction(()=>!document.getElementById('mComment').disabled);
    releasePurchases(200);
    await page.locator('#mComment').fill('Отредактировано для учебной проверки');
    await page.setViewportSize({ width, height: 470 });
    await page.locator('#mComment').scrollIntoViewIfNeeded();
    await screenshot('edit');
    await back();
    const edit = await checkPrompt('edit-back', '#mComment', 'Отредактировано для учебной проверки');
    await page.setViewportSize(viewport);
    let restoredFocus;
    if (edit) {
      await page.locator('#mPurchases').tap();
      await page.locator('[data-draft-keep]').waitFor();
      await page.locator('[data-draft-keep]').tap();
      assert.equal(await page.locator('#mComment').inputValue(), 'Отредактировано для учебной проверки');
      loadingPurchases = page.waitForRequest(request => request.url().includes('shop-purchases?preview'));
      await purchases.tap();
      await page.locator('[data-draft-discard]').tap(); await loadingPurchases;
      assert(!await comment.isEditable(), 'После подтверждения перехода ввод должен быть закрыт');
      releasePurchases(503);
      await page.getByText('Не удалось открыть покупки', {exact:true}).waitFor();
      assert(await comment.isEditable());
      assert.equal(await comment.inputValue(), 'Отредактировано для учебной проверки');
      checks.push({stage:'delayed-transition-cancel-and-failure',guarded:true});
      await page.locator('#mSave').tap();
      await page.locator('#mSave:disabled').waitFor();
      await page.locator('#modalCloseX').tap();
      assert(await page.locator('#mSave').isVisible(), 'Пока данные отправляются, введённое остаётся в форме');
      assert(await page.locator('#mComment').isDisabled());
      releaseFirstSave();
      await page.getByRole('alert').filter({ hasText: 'Повторите сохранение' }).first().waitFor();
      assert.equal(await page.locator('#mComment').inputValue(), 'Отредактировано для учебной проверки');
      const previousRow = await row.elementHandle();
      await page.locator('#mSave').tap();
      await page.waitForFunction(() => !document.querySelector('#modal'));
      await page.waitForFunction(element => !element.isConnected, previousRow);
      restoredFocus = await page.evaluate(() => document.activeElement?.dataset.member || document.activeElement?.tagName);
      assert.equal(restoredFocus, '31', 'После сохранения фокус возвращается к изменённому участнику');
      assert.equal(writes.length, 2);
      assert.deepEqual(writes[0], writes[1]);
      assert.deepEqual(Object.keys(writes[1].payload), ['comment'], 'Правка комментария не должна перезаписывать телефон и другие поля');
      await row.tap();
      assert.equal(await page.locator('#mComment').inputValue(), 'Отредактировано для учебной проверки');
      await page.locator('#mClose').tap();
      assert.equal(await page.locator('#modal').count(), 0);
    }
    assert.equal(await search.inputValue(), 'Контрольная');
    assert.equal(await page.locator('[data-status="activist"]').getAttribute('aria-pressed'), 'true');
    await page.waitForFunction(() => window.scrollY > 0);
    const returnedTop = await page.evaluate(() => scrollY);
    assert(Math.abs(returnedTop - top) <= 2, 'Прокрутка списка изменилась');
    await screenshot('return');

    await page.locator('#addMember').tap();
    const newName = 'Контрольная Дарья Учебная';
    await page.locator('#mName').fill('12345');
    await page.locator('#mSave').tap();
    await page.locator('#mNameError').waitFor();
    assert.equal(writes.filter(w => w.method === 'POST').length, 0);
    await page.locator('#mName').fill(newName);
    await page.locator('#mPhone').fill('1234');
    await page.locator('#mSave').tap();
    await page.locator('#mPhoneError').waitFor();
    assert.equal(writes.filter(w => w.method === 'POST').length, 0);
    await page.locator('#mPhone').clear();
    await page.locator('#modalCloseX').tap();
    const added = await checkPrompt('add-close', '#mName', newName);
    if (added) {
      await page.locator('#mClose').tap();
      await page.locator('[data-draft-discard]').tap();
      assert.equal(writes.filter(w => w.method === 'POST').length, 0);
      await page.locator('#addMember').tap();
      assert.equal(await page.locator('#mName').inputValue(), '');
      await page.locator('#mCell').selectOption('7');
      await page.locator('#mName').fill(newName);
      await page.locator('#mSave').tap();
      await page.locator('[data-member="43"]').waitFor();
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'addMember');
      assert.equal(writes.filter(w => w.method === 'POST').length, 1);
      assert.equal(writes.at(-1).payload.cell_id, 7);
      assert.equal(writes.at(-1).payload.region_id, 1);
      await page.locator('[data-member="43"]').tap();
      assert.equal(await page.locator('#mName').inputValue(), newName);
      await back();
      assert.equal(await page.locator('#modal').count(), 0, 'Просмотр карточки не требует подтверждения');
      await page.locator('#memberFilterClear').tap();
      await page.waitForFunction(() => document.querySelectorAll('[data-member]').length === 43);
      assert.equal(await search.inputValue(), 'Контрольная');
      assert.match(await filter.innerText(), /Все · 43/);
    }
    // Narrow roster rows on page two must fetch an authorized, current card.
    const name = "О'Коннор Юлия <Участник> & «Отделение»";
    for (let id=44; id<=122; id++) people.push({
      id, status:'activist', status_label:statuses[0].label, region_id:1, cell_id:7,
      full_name:id===76 ? name : 'Другой Участник ' + id, comment:'Учебный комментарий ' + id,
    });
    await search.fill('');
    const more = page.locator('#membersMore');
    await more.waitFor();
    assert.equal(await page.locator('[data-member]').count(),50);
    await more.tap();
    const second = page.locator('[data-member="76"]');
    await second.waitFor();
    assert.equal(await page.locator('[data-member]').count(),100);
    assert.equal(await second.locator('.row__title').innerText(),name);
    assert.equal(await second.locator('.row__title > *').count(),0);
    await second.scrollIntoViewIfNeeded();
    const pageTwoTop = await page.evaluate(()=>scrollY);
    await second.tap();
    assert.equal(await page.locator('#mName').inputValue(),name);
    assert.equal(await page.locator('#mComment').inputValue(),'Учебный комментарий 76');
    await page.locator('#mClose').tap();
    await page.locator('#modal').waitFor({state:'detached'});
    assert(Math.abs(await page.evaluate(()=>scrollY)-pageTwoTop)<=2);
    let releasePage;
    delayed = new Promise(resolve=>{ releasePage=resolve; });
    const latePage = page.waitForResponse(r=>new URL(r.url()).searchParams.get('after')==='100');
    try {
      await more.tap();
      await search.fill("О'Коннор");
      await page.waitForFunction(()=>document.querySelectorAll('[data-member]').length===1);
    } finally { releasePage(); delayed=null; }
    await latePage;
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(await page.locator('[data-member]').count(),1,'Late response must not replace the filter');
    assert.equal(pages.at(-1).start,0);
    assert.equal(pages.at(-1).limit,50);
    assert(await more.isHidden());
    await search.fill('');
    await more.waitFor();
    await more.tap();
    await second.waitFor();
    revoked=true;
    if (telegram) await more.tap(); else await second.tap();
    await page.locator('#rosterReload').waitFor();
    assert.equal(await page.locator('[data-member], #mComment, #memberSearch').count(),0);
    assert(!(await page.locator('body').innerText()).includes(name));
    checks.push({stage:'second-page-filter-return-and-revocation', guarded:true});
    assert.deepEqual(errors, []);
    return { host, viewport, fontPercent: 125, keyboardViewportHeight: 470, checks,
      purchaseQueue: {newPurchases:2, visibleMembers:purchaseMembers.length}, listScroll: { before: top, after: returnedTop },
      requests: writes.map(w => w.method), restoredFocus, errors };
  } catch (error) {
    await screenshot('interrupted');
    console.error({ host, errors, visible: (await page.locator('body').innerText()).slice(0, 1800) });
    throw error;
  } finally { await context.close(); }
}

(async () => {
  fs.mkdirSync(output, { recursive: true });
  const browser = await launchBrowser();
  try {
    const results = [];
    for (const [telegram, width] of [[true, 320], [false, 390]]) results.push(await walkthrough(browser, telegram, width));
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
    assert(results.every(run => run.checks.every(check => check.guarded)), 'Изменённая карточка закрылась без сохранения ввода');
    console.log('Проверено добавление, редактирование и возврат в состав в браузере и Telegram.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

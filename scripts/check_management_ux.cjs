/* Local cabinet UI with synthetic budgets and no network access. */
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { launchBrowser, openSection, openAccountAction, openWorkChooser } = require('./ui_test_runtime.cjs');

const assets = path.resolve(__dirname, '../webapp');
const output = path.resolve(process.argv[2] || path.join(__dirname, '../test-artifacts/management-ux'));
const origin = 'http://127.0.0.1:8368';
const regions = [{id:1, name:'Москва'}, {id:2, name:'Тула'}];
const snapshot = {
  period_label:'Декабрь 2026',
  items: regions.map(({id, name}) => ({region_id:id, region:name, members_total:10, new_members:2,
    balance:-390000, income:40000, expense:200000, events_done:1, events_total:2})),
  totals: {members:20, new_members:4, income:80000, expense:400000, balance:-780000, events:4}
};
const budgets = {
  month:'2026-12', items:regions.map(({id,name}) => ({region_id:id, name, issued:0, can_manage:id === 1,
    plan:id === 1 ? null : {amount:0, id:2}, remaining:id === 1 ? null : 0})),
  totals:{planned:0, issued:0, remaining:0, without_plan:1}
};
const memberStatus = {status:'member', label:'Член Братства', count:1};
const responses = {
  '/api/auth/options': {vk:false},
  '/api/auth/browser/status': {authenticated:true},
  '/api/me': {id:1, role:'superuser', roles:['superuser'], full_name:'Учебный Администратор',
    regions, editable_region_ids:[1,2], is_supervisor:true, has_personal_cabinet:false, funding_enabled:true, counters:{}},
  '/api/analytics/regions': snapshot,
  '/api/news': {items:[],can_post:false,reaction_set:[]},
  '/api/academy/books': {items:[]},
  '/api/dashboard': {members:{total:1, by_status:[memberStatus]}, finance:{balance:0},
    birthdays:[{full_name:'Анна Тестова',date:'2026-12-18',turns:24}], upcoming_events:[]},
  '/api/members': {total:1, counts:[memberStatus], items:[{id:12, full_name:'Анна Тестова',
    phone:'+7 999 000-00-00', birth_date:'2002-12-18', status_label:memberStatus.label}]},
  '/api/finance/overview': {period:{label:snapshot.period_label,start:'2026-12-01'}, expense_by_category:[],
    income:40000, expense:200000, net:-160000, balance:-390000},
  '/api/finance/categories': {items:[]},
  '/api/finance/transactions': {items:[], has_more:false},
  '/api/events': {items:[]},
  '/api/funding/entries': {month:budgets.month, items:[], has_more:false},
  '/api/cells': {items:[{id:7, name:'Учебный вуз', members_total:17, leader_name:null, formation_status:null}]},
  '/api/cells/7': {id:7, name:'Учебный вуз', members_total:17, members:[], events:[], vk_url:null},
};

async function check(browser, width) {
  const context = await browser.newContext({viewport:{width,height:844}, reducedMotion:'reduce'});
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const errors = [], writes = [], files = [];
  const edits = [];
  const pending = {id:34, full_name:'Учебная Анна', phone:'+442079460958', birth_date:'2000-02-29',
    region_name:'Москва', status_label:'Академист', faculty:'Исторический'};
  let tulaAvailable = true;
  let releaseFile;
  const fileRequested = new Promise(resolve => { releaseFile = resolve; });
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const key = url.pathname;
    if (key === '/api/applications/pending') return route.fulfill({json:{items:[pending]}});
    if (key === '/api/applications/34' && request.method() === 'PATCH') {
      edits.push(request.postDataJSON());
      Object.assign(pending, edits.at(-1));
      return route.fulfill({json:pending});
    }
    if (!tulaAvailable && key === '/api/me') {
      return route.fulfill({json:{...responses[key], regions:[regions[0]], editable_region_ids:[1]}});
    }
    if (!tulaAvailable && key === '/api/analytics/regions') {
      return route.fulfill({json:{...snapshot, items:[snapshot.items[0]]}});
    }
    if (key === '/api/finance/transactions' && request.method() === 'POST') {
      writes.push(request.postDataJSON());
      return route.fulfill({json:{id:4}});
    }
    if (key === '/api/reports/region/file') {
      files.push(url.searchParams.get('format'));
      await fileRequested;
      return route.fulfill({json:{filename:'test.pdf',url:'/fixture.pdf',expires_in:600}});
    }
    if (key === '/api/funding') {
      const id = Number(url.searchParams.get('region_id'));
      return route.fulfill({json:id ? {...budgets, items:budgets.items.filter(row => row.region_id === id)} : budgets});
    }
    if (Object.hasOwn(responses,key)) return route.fulfill({json:responses[key]});
    const file = path.resolve(assets, key === '/' ? 'index.html' : key.replace(/^\/static\//,''));
    if (!file.startsWith(assets + path.sep) || !fs.existsSync(file)) return route.fulfill({status:404});
    return route.fulfill({path:file});
  });
  const shot = name => page.screenshot({path:path.join(output, name + '-' + width + '.png')});
  async function section(id, ready) {
    await openSection(page, id);
    await page.locator(ready).waitFor();
  }
  try {
    await page.goto(origin + '/?web=1');
    const row = page.locator('#view tr[data-region="2"]');
    await row.waitFor();
    // A management account without a linked member still has preferences
    // and must be able to return to its workplace without a profile request.
    const requests = [];
    page.on('request', request => requests.push(new URL(request.url()).pathname));
    await openAccountAction(page, 'profile');
    await page.locator('#profileAppearance').waitFor();
    assert.equal(await page.locator('#pEdit,#pEditPhoto,[data-section-go="shop"]').count(), 0);
    assert(!requests.includes('/api/profile/me'));
    assert(await page.locator('#profileLogout').isVisible());
    await openAccountAction(page, 'management');
    await row.waitFor();
    await openWorkChooser(page);
    assert.deepEqual(await page.locator('#modal [data-cabinet]').evaluateAll(nodes =>
      nodes.map(n => n.dataset.cabinet)), ['own','region:1','region:2']);
    await page.locator('#modalCloseX').click();
    const net = row.locator('td').filter({hasText:'Итог месяца'});
    const balance = row.locator('td').filter({hasText:'Баланс за всё время'});
    assert.match(await net.innerText(), /−1\s?600\s₽/);
    assert.match(await balance.innerText(), /−3\s?900\s₽/);
    const events = await row.locator('.comparison-events').innerText();
    assert.match(events, width === 390 ? /Проведено 1 из 2/ : /1 \/ 2/);
    await shot('analytics');
    await page.locator('[data-section-go="funding"]').click();
    await page.locator('.funding-account').first().waitFor();
    const accounts = page.locator('.funding-account');
    assert.match(await accounts.first().innerText(), /Нет плана/);
    assert.equal(await accounts.first().locator('[data-funding-plan]').innerText(), 'Задать план');
    assert.equal(await accounts.last().locator('[data-funding-plan]').count(), 0);
    assert.match(await accounts.last().locator('dd').first().innerText(), /0\s₽/);
    assert.equal(await page.locator('#fundingScope + .report-choice__value').innerText(), 'Все регионы');
    await shot('plans');
    await page.locator('[data-tab="analytics"]').click();
    await row.locator('button').click();
    await page.getByText('Состав по статусам', {exact:true}).waitFor();
    const regionBack = page.locator('#backToManagement');
    assert.equal(await regionBack.textContent(), 'К аналитике');
    await regionBack.click();
    await row.waitFor();
    await row.locator('button').click();
    await page.getByText('Состав по статусам', {exact:true}).waitFor();
    assert.match(await page.locator('.dashboard-birthdays').innerText(), /24\sгода/);
    const [filtered] = await Promise.all([
      page.waitForRequest(r => new URL(r.url()).pathname === '/api/members'),
      page.locator('[data-summary-status="member"]').click()
    ]);
    assert.equal(new URL(filtered.url()).searchParams.get('status'), memberStatus.status);
    const birthDate = page.locator('[data-member="12"] time');
    await birthDate.waitFor();
    assert.match(await birthDate.textContent(), /18\.12\.2002/);
    assert(await birthDate.evaluate(node => node.getClientRects().length === 1));
    await shot('members-filtered');
    await openAccountAction(page,'profile');
    await page.locator('#profileAppearance').waitFor();
    await openAccountAction(page,'management');
    await birthDate.waitFor();
    assert.equal(await page.locator('#view .screen-region').textContent(),'Тула');
    assert.equal(await regionBack.textContent(),'К аналитике');
    await section('cells','[data-cell="7"]');
    const cell = page.locator('[data-cell="7"]');
    assert.match(await cell.innerText(), /17 человек в составе/);
    assert.match(await cell.innerText(), /Без руководителя/);
    assert.doesNotMatch(await cell.innerText(), /Статус не указан/);
    await cell.click();
    const links = page.locator('[data-ctab="links"]');
    await links.click();
    await page.locator('#cellVkEdit').click();
    const linkDraft = page.locator('#cellVk');
    await linkDraft.fill('https://vk.com/example');
    await links.click();
    assert.equal(await linkDraft.inputValue(), 'https://vk.com/example');
    await page.locator('[data-ctab="events"]').click();
    await links.click();
    assert.equal(await linkDraft.inputValue(), 'https://vk.com/example');
    await page.locator('#cellEditBack').click();
    await page.locator('#cellVkEdit').click();
    assert.equal(await linkDraft.inputValue(), '');
    await page.locator('#cellEditBack').click();
    await page.keyboard.press('Escape');
    await page.locator('#cellBody').waitFor({state:'hidden'});
    await section('finance','#finPeriodLabel');
    await page.locator('#financeOverview .management-metrics').waitFor();
    if (width > 1000) {
      const kinds = await page.locator('.period-selector__kinds').boundingBox();
      const stepper = await page.locator('.period-selector__stepper').boundingBox();
      assert(Math.abs(kinds.y - stepper.y) < 8 && stepper.x - kinds.x - kinds.width < 32);
    }
    await page.locator('#addTx').click();
    await page.locator('#txAmount').waitFor();
    assert.match(await page.locator('#txRegion').innerText(), /Тула/);
    assert.equal(await page.locator('#txAmount').inputValue(), '');
    assert.equal(await page.locator('#txAmount').getAttribute('placeholder'), null);
    await page.locator('#txAmount').fill('2 500,50');
    const save = page.locator('#txSave');
    assert.match(await save.innerText(), /Записать расход · 2\s?500,50\s₽/);
    await shot('expense');
    await page.locator('#txType').selectOption('income');
    assert.match(await save.innerText(), /Записать доход · 2\s?500,50\s₽/);
    await save.click();
    await page.locator('#txAmount').waitFor({state:'hidden'});
    assert.deepEqual(writes.map(r => [r.region_id, r.amount, r.type]), [[2,250050,'income']]);
    await page.locator('#exportCsv').click();
    assert.equal(await page.locator('#reportBack').getAttribute('aria-label'), 'К операциям');
    assert.equal(await page.locator('#rpXlsx').innerText(), 'Скачать CSV');
    await page.locator('#rpKind').selectOption('region');
    assert.equal(await page.locator('#rpXlsx').innerText(), 'Скачать Excel');
    const pdf = page.locator('#rpPdf');
    assert.equal(await pdf.innerText(), 'Скачать PDF');
    await pdf.evaluate(button => {button.click(); button.click();});
    assert.equal(await pdf.innerText(), 'Готовим PDF…');
    assert(await page.locator('#rpXlsx').isDisabled());
    releaseFile();
    await page.locator('#rpDownload').waitFor();
    assert.equal(await pdf.count(), 0, 'Only the prepared PDF link should remain');
    assert(await page.locator('#rpXlsx').isEnabled());
    assert.deepEqual(files, ['pdf']);
    await shot('report');
    await page.locator('#rpPeriod').selectOption('year');
    assert.equal(await page.locator('#rpDownload').count(), 0);
    assert.equal(await pdf.innerText(), 'Скачать PDF');
    await openAccountAction(page,'personal');
    await page.locator('.feed-empty').waitFor();
    await openAccountAction(page,'management');
    await page.locator('#rpKind').waitFor();
    assert.equal(await page.locator('#rpRegion').inputValue(), '2');
    assert.equal(await page.locator('#rpKind').inputValue(), 'region');
    assert.equal(await page.locator('#rpPeriod').inputValue(), 'year');
    assert.equal(await page.locator('#reportBack').getAttribute('aria-label'), 'К операциям');
    await page.locator('#reportBack').click();
    await page.locator('#financeOverview .management-metrics').waitFor();
    assert.equal(await regionBack.textContent(),'К аналитике');
    await regionBack.click();
    await row.waitFor();
    // A refreshed account can lose its former region while the user is away.
    await row.locator('button').click();
    await page.getByText('Состав по статусам', {exact:true}).waitFor();
    await openAccountAction(page,'profile');
    await page.locator('#profileAppearance').waitFor();
    tulaAvailable = false;
    await section('character','.academy-materials');
    const from = requests.length;
    await openAccountAction(page,'management');
    await page.locator('#view tr[data-region="1"]').waitFor();
    assert.equal(await row.count(),0);
    assert(!requests.slice(from).includes('/api/dashboard'));
    await section('applications','[data-edit-application="34"]');
    const edit = page.locator('[data-edit-application="34"]');
    const saveApplication = page.locator('#aeSave');
    const phone = page.locator('#aePhone');
    await edit.click();
    assert.equal(await phone.inputValue(),'+442079460958');
    await phone.focus();
    await page.locator('#aeFaculty').fill('Новый факультет');
    await saveApplication.click();
    await page.getByText('ВУЗ не указан · Новый факультет').waitFor();
    assert.deepEqual(edits,[{faculty:'Новый факультет'}]);
    await edit.click();
    await phone.fill('+79000000001');
    await page.locator('#aeClose').click();
    await edit.click();
    assert.equal(await phone.inputValue(),'+442079460958');
    await saveApplication.click();
    await edit.click();
    await phone.fill('+81 312 345 678');
    await page.locator('#aeFaculty').focus();
    assert.equal(await phone.inputValue(),'+81 312 345 678');
    await saveApplication.click();
    await page.getByText('+81 312 345 678',{exact:false}).first().waitFor();
    await edit.click();
    await page.locator('#aeName').fill('12345');
    await saveApplication.click();
    await page.locator('#aeNameError').waitFor();
    assert.deepEqual(edits,[{faculty:'Новый факультет'},{phone:'+81 312 345 678'}]);
    await page.locator('#aeClose').click();
    assert.deepEqual(errors, []);
  } catch (error) {
    await shot('interrupted');
    console.error(errors, (await page.locator('body').innerText()).slice(0, 1100));
    throw error;
  } finally { releaseFile(); await context.close(); }
}

(async () => {
  fs.mkdirSync(output, {recursive:true});
  const browser = await launchBrowser();
  try {
    for (const width of [390,1366]) await check(browser,width);
    console.log('Management UI checks passed at 390 and 1366 px');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

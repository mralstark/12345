/* Isolated UI fixtures. No production accounts, database or external requests. */
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { launchBrowser } = require('./ui_test_runtime.cjs');

const root = path.resolve(__dirname, '..', 'webapp');
const output = path.resolve(process.argv[2] || path.join(__dirname, '..', 'test-artifacts', 'private-ball'));
const origin = 'http://127.0.0.1:8349';
const materialsUrl = 'https://disk.yandex.ru/d/NJzlnClnjAN-dQ';
fs.mkdirSync(output, { recursive: true });

async function scenario(browser, role, invited, width, browserEntry = false) {
  const manager = ['leader', 'coordinator', 'federal', 'superuser'].includes(role);
  const own = ['coordinator', 'federal', 'superuser'].includes(role);
  const regions = [{ id: 1, name: 'Тестовый регион' }, { id: 2, name: 'Второй регион' }];
  const people = [
    { user_id: 101, full_name: 'Александра Константинопольская-Андреевская', region_id: 1, region_name: regions[0].name, status_label: 'Корпорант', invited: false, revision: 0 },
    { user_id: 102, full_name: 'Тестовый Академист', region_id: 1, region_name: regions[0].name, status_label: 'Член Братства', invited: false, revision: 0 },
  ];
  let materialRequests = 0;
  let mutations = 0;
  const context = await browser.newContext({ viewport: { width, height: 940 }, reducedMotion: 'reduce' });
  await context.addInitScript(() => {
    window.__externalLinks = [];
    window.Telegram = { WebApp: {
      initData: 'synthetic-only', ready() {}, expand() {}, onEvent() {}, isVersionAtLeast() { return false; },
      openLink(url) { window.__externalLinks.push(url); },
    } };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.href === materialsUrl) return route.fulfill({ body: 'Synthetic video folder' });
    if (url.origin !== origin) return route.abort();
    let body;
    let status = 200;
    if (url.pathname === '/api/auth/options') body = { vk: false };
    else if (url.pathname === '/api/me') body = {
      id: 1, full_name: 'Тестовый пользователь', role, roles: [role], role_label: 'Тестовая роль',
      has_personal_cabinet: true, regions: role === 'participant' ? [] : manager && own ? regions : [regions[0]],
      editable_region_ids: [1], counters: {},
      ...(role === 'cell_leader' ? { cell: { id: 1, region_id: 1, name: 'Тестовая ячейка' } } : {}),
      ...(invited || manager ? { ball: { invited, can_manage: manager } } : {}),
    };
    else if (url.pathname === '/api/news') body = { items: [], can_post: false, reaction_set: [] };
    else if (['/api/academy/books', '/api/academy/vocabulary'].includes(url.pathname)) body = { items: [] };
    else if (url.pathname === '/api/academy/preparation/me') body = { item: null, can_manage: false };
    else if (url.pathname === '/api/ball/preparation') {
      materialRequests++;
      status = invited ? 200 : 404;
      body = invited ? { title: 'Подготовка к балу', url: materialsUrl } : { detail: 'Раздел недоступен' };
    } else if (url.pathname === '/api/ball/admin') {
      const selected = url.searchParams.get('status');
      const query = (url.searchParams.get('q') || '').toLowerCase();
      const items = people.filter(person => (selected === 'invited' ? person.invited : !person.invited) && person.full_name.toLowerCase().includes(query));
      body = { items, total: items.length, has_more: false, regions: own ? regions : [regions[0]],
        counts: { invited: people.filter(person => person.invited).length, available: people.filter(person => !person.invited).length } };
    } else if (/^\/api\/ball\/admin\/participants\/\d+$/.test(url.pathname)) {
      mutations++;
      const person = people.find(item => item.user_id === Number(url.pathname.split('/').pop()));
      const input = route.request().postDataJSON();
      assert.equal(input.revision, person.revision);
      person.invited = input.invited;
      person.revision++;
      person.invited_at = new Date().toISOString();
      body = person;
    } else if (url.pathname.endsWith('/history')) body = { items: [{ actor: 'Тестовый руководитель', action: 'invited', at: '2026-11-23T15:00:00Z' }], has_more: false };
    else if (url.pathname === '/api/analytics/regions') body = { items: [], totals: {}, period_label: 'Месяц' };
    else if (url.pathname === '/api/dashboard') body = { members: { by_status: [], total: 0 }, upcoming_events: [], birthdays: [], finance: { balance: 0 }, counters: {} };
    else if (url.pathname.startsWith('/api/')) body = {};
    if (body !== undefined) return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/static\//, '');
    const file = path.resolve(root, relative);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404 });
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.woff2': 'font/woff2' };
    return route.fulfill({ contentType: types[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file) });
  });
  try {
    await page.goto(origin + (browserEntry ? '/?web=1' : '/'));
    await page.locator('.feed-empty').waitFor();
    await page.evaluate(() => document.getElementById('intro')?.remove());
    assert.equal(await page.locator('[data-dance-materials]').count(), 0);
    assert.equal(await page.locator('#view').getByText(/бал/).count(), 0, 'Home must never contain the former public card');
    await page.locator('#tabs [data-tab="character"]').click();
    await page.locator('.academy-layout').waitFor();
    const tab = page.locator('[data-academy-section="ball"]');
    if (invited) {
      await tab.click();
      const link = page.locator('[data-ball-materials]');
      await link.waitFor();
      assert.equal(await link.getAttribute('href'), materialsUrl);
      if (browserEntry) {
        const nextPage = context.waitForEvent('page');
        await link.click();
        const popup = await nextPage;
        await popup.waitForLoadState();
        await popup.close();
      } else {
        await link.click();
        assert.deepEqual(await page.evaluate(() => window.__externalLinks), [materialsUrl]);
      }
      await page.screenshot({ path: path.join(output, `invited-${role}-${width}.png`), fullPage: true });
      invited = false;
      await page.getByRole('button', { name: 'Библиотека', exact: true }).click();
      await page.locator('.academy-materials').waitFor();
      assert.equal(await tab.count(), 0, 'Revoked invitation must disappear on the next Academy render');
      assert.equal(await page.locator('[data-ball-materials]').count(), 0);
    } else {
      assert.equal(await tab.count(), 0);
      assert.equal(materialRequests, 0);
      assert.equal(await page.locator('#view').getByText(/бал/).count(), 0);
      if (role === 'participant') await page.screenshot({ path: path.join(output, `hidden-${width}.png`), fullPage: true });
    }
    if (manager) {
      await page.locator('#cabinetSwitch').click();
      await page.locator('[data-cabinet="' + (own ? 'own' : 'region:1') + '"]').click();
      await page.locator('#tabMore').click();
      await page.getByRole('button', { name: 'Участники бала', exact: true }).click();
      await page.locator('.ball-management').waitFor();
      await page.locator('#ballFirstInvite').click();
      await page.locator('[data-ball-change="101"]').click();
      await page.locator('#confirmYes').evaluate(button => { button.click(); button.click(); });
      await page.waitForFunction(() => document.querySelector('[data-ball-filter="invited"]')?.textContent.includes('(1)'));
      assert.equal(mutations, 1, 'Repeated confirmation must issue one mutation');
      await page.locator('[data-ball-filter="invited"]').click();
      await page.locator('[data-ball-history="101"]').waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: path.join(output, `management-${role}-${width}.png`), fullPage: true });
      await page.locator('[data-ball-history="101"]').click();
      await page.locator('.ball-history').waitFor();
      await page.locator('.modal__close').click();
      await page.locator('[data-ball-change="101"]').click();
      await page.locator('#confirmYes').click();
      await page.locator('#ballFirstInvite').waitFor();
      assert.equal(mutations, 2);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `${role} overflows at ${width}`);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await launchBrowser(process.env.PRODUCT_BROWSER);
  const results = [];
  try {
    for (const role of ['participant', 'cell_leader', 'leader', 'coordinator', 'federal', 'superuser']) {
      if (process.argv[3] && role !== process.argv[3]) continue;
      for (const invited of [false, true]) {
        for (const width of [320, 390, 768, 1440]) {
          if (process.argv[4] && width !== Number(process.argv[4])) continue;
          await scenario(browser, role, invited, width);
          results.push({ role, invited, width, passed: true });
        }
      }
    }
    if (!process.argv[3]) await scenario(browser, 'participant', true, 390, true);
    fs.writeFileSync(path.join(output, process.argv[3] ? 'checks-focused.json' : 'checks.json'), JSON.stringify(results, null, 2));
    console.log(JSON.stringify({ cases: results.length + (process.argv[3] ? 0 : 1), passed: true }));
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });

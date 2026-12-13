/* Synthetic entry checks with all external origins blocked. */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchBrowser } = require('./ui_test_runtime.cjs');
const root = path.resolve(__dirname, '..', 'webapp');
const origin = 'http://127.0.0.1:8351';
const output = path.resolve(process.argv[2] || path.join(__dirname, '..', 'test-artifacts', 'entry'));
fs.mkdirSync(output, { recursive: true });

async function scenario(browser, name, options = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const initData = 'auth_date=1&user=' + encodeURIComponent(JSON.stringify({ id: 123, first_name: 'Test' })) + '&hash=synthetic';
  let bridgeRequests = 0, externalRequests = 0, authenticatedRequests = 0;
  let hang = Boolean(options.hang);
  let publishedVersion = 1;
  const modulesRequested = new Set();
  let coreRequests = 0;
  let pending = null, signedIn = false, statusOffline = false, starts = 0;
  await context.addInitScript(({ hang, denyStorage, optionsHang, bootstrapHang }) => {
    window.__nativeReady = false;
    window.TelegramWebviewProxy = { postEvent(type) { if (type === 'web_app_ready') window.__nativeReady = true; } };
    // Shorten only the tested 30s deadline. The production constant is unchanged.
    if (hang || optionsHang || bootstrapHang) {
      const originalTimeout = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) => originalTimeout(callback,
        delay === 30000 ? 1000 : bootstrapHang && delay === 60000 ? 1200 : delay, ...args);
      const originalFetch = window.fetch;
      window.fetch = (url, opts) => {
        if (hang && url === '/api/me' && !window.__retryReady || optionsHang && url === '/api/auth/options') {
          return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
        }
        return originalFetch(url, opts);
      };
    }
    if (denyStorage) {
      Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Storage blocked', 'SecurityError'); } });
    }
  }, { hang, denyStorage: Boolean(options.denyStorage), optionsHang: Boolean(options.optionsHang), bootstrapHang: Boolean(options.bootstrapHang) });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/static/_release/1/')) url.pathname = url.pathname.replace('/static/_release/1/', '/static/');
    if (url.origin !== origin) { externalRequests++; return route.abort(); }
    if (url.pathname === '/api/auth/options') return route.fulfill({ json: { vk: false } });
    if (url.pathname === '/api/auth/browser/status') return statusOffline ? route.fulfill({status:503,body:'Offline'}) :
      route.fulfill({ json: { authenticated:signedIn, registration:false, ...(pending ? {pending} : {}) } });
    if (url.pathname === '/api/auth/browser/start' && options.approval) {
      starts++;
      pending = {code:'00000' + starts,expires_in:300};
      return route.fulfill({json:{...pending, url:'https://t.me/test_bot?start=test'}});
    }
    if (url.pathname === '/api/me') {
      if (options.browserEntry && !signedIn) return route.fulfill({ status: 401, json: { detail: 'Войдите' } });
      if (!options.browserEntry) assert.equal(route.request().headers().authorization, 'tma ' + initData);
      authenticatedRequests++;
      return route.fulfill({ json: {
        id: 1, full_name: 'Тестовый суперюзер', role: 'superuser', roles: ['superuser'], role_label: 'Суперюзер',
        has_personal_cabinet: true, regions: [{ id: 1, name: 'Тестовый регион' }], editable_region_ids: [1], counters: {},
        ball: { invited: false, can_manage: true },
      } });
    }
    if (url.pathname === '/api/news') return route.fulfill({ json: { items: [], can_post: true, reaction_set: [] } });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    if (url.pathname === '/webapp-version') return route.fulfill({ json: { version: publishedVersion } });
    if (options.noBootstrap && url.pathname === '/static/bootstrap.js') return route.abort();
    if (options.slowStyles && url.pathname === '/static/product-ui.css') {
      await new Promise(resolve => { options.releaseStyle = resolve; });
    }
    if (url.pathname === '/static/vendor/telegram-web-app.js') {
      bridgeRequests++;
      if (options.brokenBridge) return route.fulfill({ contentType: 'application/javascript', body: 'throw new Error("synthetic bridge failure")' });
    }
    if (['/static/articles.js', '/static/funding.js', '/static/ball.js'].includes(url.pathname)) {
      modulesRequested.add(url.pathname);
      if (options.rollout && publishedVersion === 2) return route.fulfill({status:409, body:''});
    }
    if (url.pathname === '/static/app.js') {
      coreRequests++;
      if (options.bootstrapHang) {
        // Released only during cleanup, after the deadline has shown recovery.
        await new Promise(resolve => { options.releaseHung = resolve; });
        return route.abort();
      }
    }
    let relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/static\//, '');
    const file = path.resolve(root, relative);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404 });
    let body = fs.readFileSync(file);
    if (relative === 'index.html') {
      // Simulate release delivery including relative imports, as on FastAPI.
      body = Buffer.from(body.toString().replace('data-cabinet-release=""', 'data-cabinet-release="1"'));
    }
    const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };
    return route.fulfill({ contentType: types[path.extname(file)] || 'application/octet-stream', body });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const hash = new URLSearchParams({ tgWebAppData: initData, tgWebAppVersion: '7.10', tgWebAppPlatform: options.platform || 'android' });
    await page.goto(origin + (options.browserEntry ? '/?web=1' : '/#' + hash), {waitUntil:'domcontentloaded'});
    if (options.noBootstrap) {
      await page.getByRole('link', {name:'Вернуться к боту'}).waitFor({timeout:22000});
      assert.equal(authenticatedRequests, 0);
    } else if (options.slowStyles) {
      await page.waitForFunction(() => window.__nativeReady);
      assert.equal(authenticatedRequests, 0);
      options.releaseStyle();
      await page.locator('.feed-empty').waitFor();
      assert.deepEqual(errors, []);
    } else if (options.approval) {
      await page.getByRole('button', {name:'Войти через Telegram'}).click();
      await page.getByRole('link', {name:'Открыть бота'}).waitFor();
      await page.reload({waitUntil:'domcontentloaded'});
      const code = page.locator('#browserLoginStatus strong');
      assert.match(await page.locator('[data-expiry]').innerText(), /Ждём подтверждения до \d{1,2}:\d{2}:\d{2}/);
      await code.waitFor();
      assert.equal(await code.innerText(), '000001');
      assert.equal(coreRequests, 0);
      if (options.approval === 'resume') {
        statusOffline = true;
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await page.getByText('Нет связи с кабинетом.', {exact:false}).waitFor();
        assert.equal(await code.innerText(), '000001');
        statusOffline = false;
        // The confirmation succeeded before expiry. The browser came back much later.
        signedIn = true; pending = null;
        await page.evaluate(() => { const now = Date.now(); Date.now = () => now + 360000; window.dispatchEvent(new Event('online')); });
        await page.locator('.feed-empty').waitFor();
        assert.equal(starts, 1);
      } else {
        pending = null;
        await page.evaluate(() => { const now = Date.now(); Date.now = () => now + 360000; window.dispatchEvent(new Event('online')); });
        await page.getByRole('button', {name:'Войти через Telegram'}).click();
        await page.getByRole('link', {name:'Открыть бота'}).waitFor();
        assert.equal(await code.innerText(), '000002');
        assert.equal(starts, 2);
      }
      assert.deepEqual(errors, []);
    } else if (options.bootstrapHang) {
      await page.getByText('Открываем ваш кабинет…', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.__nativeReady), true);
      await page.getByText('Не удалось загрузить кабинет.', { exact: false }).waitFor();
      assert.equal(await page.evaluate(() => window.CabinetStartup.cancelled), true);
      assert.equal(authenticatedRequests, 0);
      assert.equal(await page.locator('.topbar').count(), 0);
      assert.equal(await page.locator('#tabs').isVisible(), false);
    } else if (options.brokenBridge) {
      await page.getByText('Не удалось загрузить кабинет.', { exact: false }).waitFor();
      await page.getByRole('button', { name: 'Попробовать снова' }).waitFor();
      assert(errors.includes('synthetic bridge failure'));
      assert.equal(authenticatedRequests, 0);
    } else if (options.rollout) {
      await page.locator('#addNews').click();
      await page.getByRole('button', {name:'Новость', exact:true}).click();
      const field = page.getByRole('dialog').locator('textarea').first();
      const draft = 'Учебный черновик до обновления';
      await field.fill(draft);
      publishedVersion = 2;
      const requestOldAsset = () => page.evaluate(() => window.CabinetModules.ensure('articles')
        .then(() => false, () => true));
      assert.equal(await requestOldAsset(), true);
      const notice = page.locator('.release-notice');
      await notice.getByRole('button', {name:'Позже'}).click();
      assert.equal(await field.inputValue(), draft);
      assert.equal(await requestOldAsset(), true);
      await notice.getByRole('button', {name:'Обновить'}).click();
      await notice.getByText('Сначала сохраните изменения или закройте форму.').waitFor();
      assert.equal(await notice.evaluate(el => getComputedStyle(el).position === 'fixed'), false);
      assert.equal(await field.inputValue(), draft);
      assert.equal(coreRequests, 1);
      assert.deepEqual(errors, []);
    } else if (options.browserEntry) {
      await page.getByRole('button', { name: 'Войти через Telegram' }).waitFor();
      assert.equal(bridgeRequests, 0);
      assert.equal(coreRequests, 0);
      assert.equal(await page.locator('link[data-workspace-style][rel="stylesheet"]').count(), 0);
    } else {
      if (hang) {
        await page.getByText('Сервер не ответил вовремя.', { exact: false }).waitFor();
        await page.evaluate(() => { window.__retryReady = true; });
        hang = false;
        await page.getByRole('button', { name: 'Попробовать снова' }).click();
      }
      await page.locator('.feed-empty').waitFor();
      assert(authenticatedRequests > 0);
      assert.equal(bridgeRequests, 1);
      assert.deepEqual(errors, []);
      assert.equal(await page.evaluate(() => window.Telegram.WebApp.initData), initData);
      assert.equal(await page.locator('#startupStatus').isVisible(), false);
      assert.equal(modulesRequested.size, 0);
    }
    assert.equal(externalRequests, 0, 'No external origin may be necessary for entry');
    await page.screenshot({ path: path.join(output, name + '.png'), fullPage: true });
    return { name, passed: true, externalRequests, bridgeRequests };
  } catch (error) {
    const text = await page.locator('body').innerText().catch(() => '');
    throw new Error(name + ': ' + error.message + ' | ' + text.slice(0,250) + ' | ' + errors.join(', '));
  } finally { options.releaseHung?.(); options.releaseStyle?.(); await context.close(); }
}

(async () => {
  const browser = await launchBrowser(process.env.PRODUCT_BROWSER);
  try {
    const result = [];
    for (const platform of ['android', 'ios', 'tdesktop']) result.push(await scenario(browser, platform, { platform }));
    result.push(await scenario(browser, 'storage-blocked', { denyStorage: true }));
    result.push(await scenario(browser, 'timeout-retry', { hang: true }));
    result.push(await scenario(browser, 'bridge-error', { brokenBridge: true }));
    result.push(await scenario(browser, 'browser-entry', { browserEntry: true }));
    result.push(await scenario(browser, 'browser-resume', { browserEntry:true, approval:'resume' }));
    result.push(await scenario(browser, 'browser-expired', { browserEntry:true, approval:'expired' }));
    result.push(await scenario(browser, 'release-with-open-draft', {rollout:true}));
    result.push(await scenario(browser, 'slow-workspace-styles', {slowStyles:true}));
    result.push(await scenario(browser, 'unavailable-start-script', {noBootstrap:true}));
    result.push(await scenario(browser, 'optional-request-stalled', { optionsHang: true }));
    result.push(await scenario(browser, 'startup-deadline', { bootstrapHang: true }));
    fs.writeFileSync(path.join(output, 'checks.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: true, cases: result.length }));
  } finally { await browser.close(); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });

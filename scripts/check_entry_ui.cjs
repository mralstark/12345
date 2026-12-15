/* Synthetic entry checks with all external origins blocked. */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchBrowser, openAccountAction, openSection } = require('./ui_test_runtime.cjs');
const root = path.resolve(__dirname, '..', 'webapp');
const origin = 'http://127.0.0.1:8351';
const output = path.resolve(process.argv[2] || path.join(__dirname, '..', 'test-artifacts', 'entry'));
fs.mkdirSync(output, { recursive: true });

async function scenario(browser, name, options = {}) {
  const context = await browser.newContext({
    viewport: options.viewport || { width: 390, height: 844 },
    reducedMotion: options.welcome || options.conversation ? 'no-preference' : 'reduce',
  });
  const photos = [];
  const registrations = [];
  const profileReady = options.welcome && new Promise(resolve => { options.releaseProfile = resolve; });
  const feedReady = options.welcome && new Promise(resolve => { options.releaseFeed = resolve; });
  const fontReady = options.font === 'late' && new Promise(resolve => { options.releaseFont = resolve; });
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
    if (options.signup && url.pathname === '/api/register/context') return route.fulfill({json:{
      provider:'telegram', draft_scope:'fixture-signup', verified_phone:'+442079460958',
      regions:[{id:1,label:'Учебный регион'}], birth_date_min:'1900-01-01', birth_date_max:'2026-12-15',
    }});
    if (options.signup && url.pathname === '/api/register/cells') return route.fulfill({json:{
      items:[{id:8,name:'Учебная ячейка'}],
    }});
    if (options.signup && url.pathname === '/api/register/submit') {
      registrations.push(route.request().postDataJSON());
      return route.fulfill({json:{ok:true}});
    }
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
      if (profileReady) await profileReady;
      return route.fulfill({ json: {
        id: 1, full_name: options.fullName || 'Тестовый Алексей', role: 'superuser', roles: ['superuser'], role_label: 'Суперюзер',
        has_personal_cabinet: true, regions: [{ id: 1, name: 'Тестовый регион' }], editable_region_ids: [1], counters: {},
        ball: { invited: false, can_view_course: true, can_manage: true },
      } });
    }
    if (url.pathname === '/api/news') {
      if (feedReady) await feedReady;
      if (options.welcome === 'error') return route.fulfill({status: 503, json: {detail:'Offline'}});
      return route.fulfill({ json: {
        items: [], can_post: url.searchParams.get('personal') !== 'true', reaction_set: [],
      } });
    }
    if (url.pathname === '/api/analytics/regions') return route.fulfill({ json: {
      items: [], totals: {}, period_label: 'Декабрь',
    } });
    if (url.pathname === '/api/news/byline') return route.fulfill({ json: {
      byline: 'Тестовый регион', photo_limit: 10,
    } });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    if (url.pathname === '/webapp-version') return route.fulfill({ json: { version: publishedVersion } });
    if (url.pathname.startsWith('/static/intro-bg-')) {
      photos.push(url.pathname);
      if (options.photoError) return route.abort();
    }
    if (url.pathname.startsWith('/static/fonts/trajan-')) {
      if (fontReady) await fontReady;
      if (options.font === 'missing') return route.abort();
    }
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
    const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2' };
    return route.fulfill({ contentType: types[path.extname(file)] || 'application/octet-stream', body });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const hash = new URLSearchParams({ tgWebAppData: initData, tgWebAppVersion: '7.10', tgWebAppPlatform: options.platform || 'android' });
    const profileRequest = options.welcome && page.waitForRequest('**/api/me');
    const entry = options.signup ? '/?view=register&region_id=1' : options.conversation ? '/?conversation=18' : '/';
    await page.goto(origin + (options.browserEntry ? '/?web=1' : entry + '#' + hash), {waitUntil:'domcontentloaded'});
    if (options.signup) {
      const graduate = options.signup === 'region';
      const submit = page.locator('#rSubmit');
      await page.locator('#rCell:enabled').waitFor({timeout:8000});
      assert.equal(await page.locator('#rPhone').inputValue(),'+442079460958');
      assert.equal(await page.locator('#rCell').inputValue(),'');
      await page.locator('#rName').fill('12345');
      await submit.click();
      await page.locator('#rNameError').waitFor();
      await page.locator('#rName').fill('  О’Коннор    Анна-Мария ');
      await page.locator('#rBirth').fill('29.02.2025');
      await submit.click();
      assert.equal(await page.locator('#rBirth').getAttribute('aria-invalid'),'true');
      await page.locator('#rBirth').fill('29.02.2000');
      await page.locator('#rUniversityInput').fill('Учебный университет');
      await page.locator('#rFaculty').fill('Исторический');
      await page.locator('#rCourse').selectOption('2');
      await page.locator('#rEducationLevel').selectOption('bachelor');
      if (graduate) {
        await page.locator('#rCourse').selectOption('graduated');
        await page.locator('#rStatus').selectOption('alumni');
        await submit.click();
        await page.locator('#rWorkplaceError').waitFor();
        await page.locator('#rWorkplace').fill('Учебный центр');
      } else {
        await page.locator('#rCell').selectOption('8');
        await page.locator('#rStatus').selectOption('activist');
      }
      assert.equal(registrations.length,0);
      await submit.click();
      await page.getByText('Анкета отправлена',{exact:false}).waitFor({timeout:5000});
      assert.equal(registrations.length,1);
      const [sent] = registrations;
      assert.equal(sent.full_name,'О’Коннор Анна-Мария');
      assert.equal(sent.phone,'+442079460958');
      assert.equal(sent.region_id,1);
      assert.equal(sent.cell_id,graduate ? null : 8);
      assert.equal(sent.graduated_university,graduate);
      assert.equal(sent.course,graduate ? null : 2);
      assert.equal(sent.education_level,graduate ? null : 'bachelor');
      assert.equal(sent.workplace,graduate ? 'Учебный центр' : null);
      assert.deepEqual(errors,[]);
    } else if (options.welcome) {
      await profileRequest;
      const intro = page.locator('#intro');
      assert.equal(await intro.isVisible(), false);
      assert.equal(await page.locator('#introGreeting').textContent(), '');
      assert.deepEqual(photos, [], 'Wait for the authenticated profile before showing a photo');
      const fontAvailable = () => page.evaluate(async () => {
        try {
          const faces = await document.fonts.load('400 24px "Trajan Pro 3"', 'Добрый вечер, Алёна');
          return faces.some(face => face.status === 'loaded');
        } catch { return false; }
      });
      assert.equal(await page.locator('link[rel=preload][as=font][crossorigin][href*="trajan-"]').count(), 1);
      if (!fontReady) assert.equal(await fontAvailable(), options.font !== 'missing');
      if (options.fullName) await page.addStyleTag({ content: ':root { font-size: 130%; --top-inset: 88px; }' });
      options.releaseProfile();
      await intro.waitFor({ timeout: 5000 });
      assert.equal(await page.locator('#startupStatus').isVisible(), false);
      const welcome = await page.locator('#introGreeting').innerText();
      const typography = () => intro.evaluate(dialog =>
        [...dialog.querySelectorAll('#introGreeting, #introQuote, #introAuthor')].map(node => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return {font:getComputedStyle(node).fontFamily, lines:[...range.getClientRects()].map(r=>r.width)};
        }));
      const initialText = await typography();
      assert.equal(initialText[0].font.includes('Trajan Pro 3'), !options.font);
      if (fontReady) {
        options.releaseFont();
        assert(await fontAvailable(), 'The delayed font must load while the greeting remains visible');
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.deepEqual(await typography(), initialText, 'Late font must not reflow the greeting or caption');
      }
      assert.match(welcome, /^(Доброй ночи|Доброе утро|Добрый день|Добрый вечер), /);
      assert(welcome.endsWith(options.fullName?.split(' ')[1] || 'Алексей'));
      const enter = page.getByRole('dialog', { name: welcome }).getByRole('button', { name: 'Открыть кабинет' });
      await enter.waitFor({ timeout: 1500 });
      assert.equal(await intro.getByText('Пропустить', {exact:true}).count(), 0);
      assert(await page.locator('#introGreetingWrap').evaluate(group =>
        group === document.activeElement && getComputedStyle(group).outlineStyle === 'none'));
      await page.waitForFunction(() => Number(getComputedStyle(document.getElementById('introBg')).opacity) > .98);
      assert.equal(photos.length, 1);
      const captions = {
        '/static/intro-bg-ball.jpg': 'Весенний Бал Академистов',
        '/static/intro-bg-hangout.jpg': 'Имперские салоны',
        '/static/intro-bg-brat.jpg': 'Братский день',
        '/static/intro-bg-sjezd.jpg': 'Съезд Академистов Сибири',
      };
      assert.equal(await page.locator('#introAuthor').innerText(), captions[photos[0]]);
      assert.match(await page.locator('#introQuote').innerText(), /^«.+»$/);
      assert(await intro.evaluate(dialog => {
        const content = dialog.querySelector('.intro__content');
        const greeting = dialog.querySelector('#introGreetingWrap').getBoundingClientRect();
        const caption = dialog.querySelector('#introCaptionWrap').getBoundingClientRect();
        return content.scrollWidth <= content.clientWidth && greeting.bottom <= caption.top &&
          greeting.top >= parseFloat(getComputedStyle(content).paddingTop) - 1;
      }));
      await page.screenshot({path: path.join(output, name + '-intro.png')});
      if (options.welcome === 'keyboard') {
        await page.keyboard.press('Tab');
        assert(await enter.evaluate(button =>
          button === document.activeElement && getComputedStyle(button).outlineStyle !== 'none'));
        await page.keyboard.press('Enter');
      }
      if (options.welcome === 'tap') await intro.click({position:{x:140,y:300}});
      if (options.welcome === 'escape') await page.keyboard.press('Escape');
      if (options.welcome === 'auto' || options.welcome === 'error') {
        assert(await intro.isVisible());
        options.releaseFeed();
        await page.locator(options.welcome === 'error' ? '#retrySection' : '.feed-empty').waitFor();
      }
      await intro.waitFor({state:'hidden', timeout:1000});
      options.releaseFeed();
      if (options.welcome !== 'error') await page.locator('.feed-empty').waitFor();
      await page.waitForFunction(() => !document.getElementById('introGreeting').textContent);
      assert.equal(await page.locator('#startupStatus').isVisible(), false);
      assert.equal(await page.evaluate(() => window.Telegram.WebApp.BackButton.isVisible), false);
      if (options.welcome === 'auto') {
        await page.reload({waitUntil:'domcontentloaded'});
        await page.locator('.feed-empty').waitFor();
        assert.equal(await intro.isVisible(), false);
        assert.equal(photos.length, 1, 'A rapid return must skip the photo');
      }
      assert.deepEqual(errors, []);
    } else if (options.noBootstrap) {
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
      await page.locator('.feed-empty').waitFor();
      assert.equal(await page.locator('#addNews').count(), 0, 'Publishing belongs to the management feed');
      await openAccountAction(page, 'management');
      await page.locator('body[data-cabinet-mode="own"] #tabWork').waitFor();
      await openSection(page, 'news');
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
    if (!options.welcome) assert.deepEqual(photos, [], 'Skip photos on direct links and reduced-motion launches');
    assert.equal(externalRequests, 0, 'No external origin may be necessary for entry');
    await page.screenshot({ path: path.join(output, name + '.png'), fullPage: true });
    return { name, passed: true, externalRequests, bridgeRequests };
  } catch (error) {
    const text = await page.locator('body').innerText().catch(() => '');
    throw new Error(name + ': ' + error.message + ' | ' + text.slice(0,250) + ' | ' + errors.join(', '));
  } finally {
    options.releaseProfile?.(); options.releaseFeed?.(); options.releaseFont?.();
    options.releaseHung?.(); options.releaseStyle?.();
    await context.close();
  }
}

(async () => {
  const browser = await launchBrowser(process.env.PRODUCT_BROWSER);
  try {
    const result = [];
    result.push(await scenario(browser, 'register-region', {signup:'region', viewport:{width:320,height:680}}));
    result.push(await scenario(browser, 'register-cell', {signup:'cell', platform:'tdesktop', viewport:{width:1366,height:860}}));
    result.push(await scenario(browser, 'welcome', {welcome:'auto'}));
    result.push(await scenario(browser, 'welcome-narrow', {welcome:'keyboard', viewport:{width:320,height:640},
      fullName:'Проверочная Александрина-Екатерина Тестовна'}));
    result.push(await scenario(browser, 'welcome-late-font', {welcome:'tap', font:'late', viewport:{width:320,height:640},
      fullName:'Проверочная Александрина-Екатерина Тестовна'}));
    result.push(await scenario(browser, 'welcome-missing-font', {welcome:'auto', font:'missing'}));
    result.push(await scenario(browser, 'welcome-feed-error', {welcome:'error'}));
    result.push(await scenario(browser, 'welcome-offline-photo', {welcome:'escape', denyStorage:true, photoError:true}));
    result.push(await scenario(browser, 'conversation-entry', {conversation:true}));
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

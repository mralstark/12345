/* The origin, actors, uploads and all API responses are local test fixtures. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launchBrowser, openAccountAction } = require('./ui_test_runtime.cjs');

const assets = path.resolve(__dirname, '../webapp');
const output = path.resolve(process.argv[2] || path.join(__dirname, '../test-artifacts/news-composer'));
const origin = 'http://127.0.0.1:8362';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6qaAAAAAASUVORK5CYII=', 'base64');
const types = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.woff2': 'font/woff2', '.webp': 'image/webp', '.png': 'image/png' };
const photo = name => ({ name, mimeType: 'image/png', buffer: png });
const title = 'Практическая встреча', text = 'Сравниваем два учебных задания.';
const firstDescription = 'Первый вариант описания второго фото';
const finalDescription = 'Исправленное описание второго фото';
const albumConflict = 'Новость с этим текстом уже опубликована с другим альбомом. Проверьте ленту. Если это отдельная новость, попробуйте снова через две минуты.';

async function check(browser, editor) {
  const width = editor ? 320 : 390;
  const context = await browser.newContext({ viewport: { width, height: 760 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const attempts = [], published = new Map(), errors = [], external = [];
  const result = { role: editor ? 'leader' : 'participant', width };
  let releaseRequest, uploadArrived;
  const screenshot = name => page.screenshot({path: path.join(output, name + '.png')});
  await page.addInitScript(() => {
    window.Telegram = { WebApp: { initData: 'synthetic-only', ready() {}, expand() {}, onEvent() {},
      isVersionAtLeast: version => version === '6.1', BackButton: { isVisible: false,
        onClick(fn) { window.fixtureBack = fn; }, show() { this.isVisible = true; }, hide() { this.isVisible = false; } } } };
  });
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { external.push(url.hostname); return route.abort(); }
    if (url.pathname === '/photo.png') return route.fulfill({ contentType: 'image/png', body: png });
    let data;
    if (url.pathname === '/api/auth/options') data = { vk: false };
    else if (url.pathname === '/api/me') data = { id: 21, full_name: 'Учебный Пользователь',
      role: result.role, roles: [result.role], role_label: editor ? 'Руководитель региона' : 'Участник',
      has_personal_cabinet: true, can_post_news: editor, counters: {},
      regions: editor ? [{ id: 1, name: 'Учебный регион' }] : [], editable_region_ids: editor ? [1] : [] };
    else if (url.pathname === '/api/dashboard') data = { members: { by_status: [], total: 0 }, upcoming_events: [],
      birthdays: [], finance: { balance: 0 }, counters: {} };
    else if (url.pathname === '/api/news/byline') data = { byline: 'Учебный регион', photo_limit: 10 };
    else if (url.pathname === '/api/news' && request.method() === 'GET') data = { items: [...published.values()],
      can_post: editor && !url.searchParams.has('personal'), reaction_set: [], seen_cursor: 0 };
    else if (url.pathname === '/api/news' && request.method() === 'POST') {
      const form = await new Response(request.postDataBuffer(), { headers: { 'Content-Type': request.headers()['content-type'] } }).formData();
      const key = request.headers()['idempotency-key'];
      const payload = { title: form.get('title'), text: form.get('text'), descriptions: form.getAll('descriptions'),
        files: form.getAll('files').map(f => f.name), personal: form.get('personal') };
      attempts.push({ key, payload });
      if (attempts.length === 1) return route.fulfill({ status: 503, json: { detail: 'Публикация временно недоступна' } });
      if (attempts.length === 4) return route.fulfill({ status: 409, json: { detail: albumConflict } });
      if (!published.has(key)) published.set(key, { id: 101 + published.size, content_kind: 'post', article_title: payload.title,
        text: payload.text, created_at: '2026-12-03T08:00:00Z', byline: 'Учебный регион', photos: [
          { id: 31, url: '/photo.png', description: payload.descriptions[0] }], reactions: [], views: 0 });
      const number = attempts.length;
      await new Promise(resolve => { releaseRequest = resolve; uploadArrived(); });
      if (number === 2) return route.abort('failed');
      return route.fulfill({ json: { id: published.get(key).id, photos: 1, byline: 'Учебный регион' } });
    } else if (url.pathname === '/api/news/views') data = { ok: true };
    else if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    if (data !== undefined) return route.fulfill({ json: data });
    const file = path.resolve(assets, url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/static\//, ''));
    if (!file.startsWith(assets + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404 });
    return route.fulfill({ path: file, contentType: types[path.extname(file)] || 'application/octet-stream' });
  });

  const openForm = async () => {
    await page.getByRole('button', { name: 'Создать публикацию' }).tap();
    await page.locator('#newPost').tap();
    await page.locator('#newsText').waitFor();
  };
  const closeDuringUpload = async failed => {
    const pending = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Запрос публикации не дошёл до тестового сервера')), 7500);
      uploadArrived = () => { clearTimeout(timer); resolve(); };
    });
    await page.locator('#newsSave').tap();
    await pending;
    await page.evaluate(() => window.fixtureBack());
    await page.waitForFunction(() => !document.querySelector('#newsText'));
    const completed = failed ? page.waitForEvent('requestfailed', req => req.url() === origin + '/api/news')
      : page.waitForResponse(resp => resp.url() === origin + '/api/news' && resp.request().method() === 'POST');
    releaseRequest();
    await completed;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  try {
    await page.goto(origin);
    await page.addStyleTag({ content: 'html { font-size: 125% !important; }' });
    await page.locator('.feed-empty').waitFor();
    assert.equal(await page.locator('#addNews').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Академия', exact: true }).count() >= 1, true);
    result.personalEmpty = true;
    if (!editor) { await screenshot('participant-empty'); return result; }
    await openAccountAction(page, 'switch', 'tap');
    await page.locator('[data-cabinet="region:1"]').tap();
    await page.locator('[data-tab="dashboard"]').waitFor();
    await page.locator('#tabMore').tap();
    await page.locator('[data-more="news"]').tap();
    await page.getByRole('button', { name: 'Создать публикацию' }).waitFor();
    assert.match(await page.locator('#view').innerText(), /Новостей пока нет/);
    await screenshot('editor-empty');
    result.editorEmpty = true;
    await openForm();
    await page.locator('#newsTitle').fill(title);
    await page.locator('#newsText').fill(text);
    await page.setViewportSize({ width, height: 500 });
    await page.locator('#newsPhotos').setInputFiles([photo('first.png'), photo('second.png')]);
    await page.getByLabel('Описание фото 1').fill('Это фото будет убрано');
    await page.getByLabel('Описание фото 2').fill(firstDescription);
    await page.getByRole('button', {name:'Убрать фото 1'}).tap();
    assert.equal(await page.getByLabel('Описание фото 1').inputValue(), firstDescription);
    await page.locator('#newsSave').tap();
    await page.getByText('Публикация временно недоступна', {exact:true}).first().waitFor();
    result.inlineError = await page.locator('#modal [role="alert"]').filter({hasText:'Публикация временно недоступна'}).isVisible();
    await page.getByLabel('Описание фото 1').fill(finalDescription);
    await page.locator('#newsPreviewToggle').tap();
    assert.equal(await page.locator('#newsPreview img[data-news-photo]').getAttribute('alt'), finalDescription);
    await screenshot('corrected-preview');
    await closeDuringUpload(true);
    await openForm();
    assert.equal(await page.locator('#newsTitle').inputValue(), title);
    assert.equal(await page.locator('#newsText').inputValue(), text);
    assert.equal(await page.getByLabel('Описание фото 1').inputValue(), finalDescription);
    assert.equal(await page.locator('.thumb img').count(), 1);
    result.restoredError = await page.locator('#modal [role="alert"]').filter({hasText:'Соединение прервалось'}).isVisible();
    await screenshot('reopened-draft');
    await page.locator('#newsPhotos').setInputFiles({ name:'notes.txt', mimeType:'text/plain', buffer:Buffer.from('fixture') });
    await page.locator('#newsFileErrors').waitFor();
    await closeDuringUpload(false);
    const post = page.locator('#feedRecent [data-post="101"]');
    result.feedUpdated = await post.waitFor({ timeout: 2500 }).then(() => true, () => false);
    await screenshot('after-publish');
    assert.equal(attempts.length, 3);
    assert(attempts[0].key && attempts[0].key !== attempts[1].key);
    assert.deepEqual(attempts[0].payload.descriptions, [firstDescription]);
    assert.deepEqual(attempts[1].payload, { title, text, files:['second.png'], descriptions:[finalDescription], personal:'false' });
    assert.deepEqual(attempts[2].payload, attempts[1].payload);
    result.sameRetryKey = attempts[1].key === attempts[2].key;
    result.committedByKey = published.size;
    if (result.feedUpdated) {
      assert.equal(await post.locator('img[data-news-photo]').getAttribute('alt'), finalDescription);
      await openForm();
      assert.equal(await page.locator('#newsText').inputValue(), '');
      await page.locator('#newsTitle').fill(title);
      await page.locator('#newsText').fill(text);
      await page.locator('#newsPhotos').setInputFiles(photo('second.png'));
      await page.getByLabel('Описание фото 1').fill('Описание для отдельной публикации');
      await page.locator('#newsSave').tap();
      await page.locator('#modal [role="alert"]').filter({hasText:albumConflict}).waitFor();
      await page.getByText('Опубликовано', {exact:true}).waitFor({state:'hidden'});
      const recoveryBounds = await page.locator('#newsCheckFeed').boundingBox();
      assert(recoveryBounds.y >= 0 && recoveryBounds.y + recoveryBounds.height <= 501);
      await screenshot('album-conflict');
      await page.getByRole('button', {name:'К ленте с черновиком'}).tap();
      await post.waitFor();
      await page.getByRole('button', {name:'Создать публикацию'}).tap();
      await page.getByRole('button', {name:'Продолжить черновик новости'}).tap();
      assert.equal(await page.getByLabel('Описание фото 1').inputValue(), 'Описание для отдельной публикации');
      assert.equal(await page.locator('#newsText').inputValue(), text);
      assert.equal(await page.locator('.thumb img').count(), 1);
      result.conflictDraftRetained = true;
      assert.equal(attempts.length, 4);
    }
    result.attempts = attempts.map(({ payload }) => payload);
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    return result;
  } finally { if (releaseRequest) releaseRequest(); await context.close(); }
}

(async () => {
  fs.mkdirSync(output, {recursive:true});
  const browser = await launchBrowser();
  try {
    const results = [await check(browser, false), await check(browser, true)];
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
    const run = results[1];
    assert(run.inlineError && run.restoredError && run.feedUpdated && run.sameRetryKey && run.committedByKey === 1 && run.conflictDraftRetained,
      'Нарушена повторная отправка или восстановление формы новости');
    console.log('Пустая лента, описание фото и повтор публикации проверены.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

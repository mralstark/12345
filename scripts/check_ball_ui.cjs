/* Isolated UI fixtures. No production accounts, database or external requests. */
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { launchBrowser, openAccountAction, openBallCourse } = require('./ui_test_runtime.cjs');
const { installVideoClock, checkCatalog, checkFullDances, checkFragmentReturn } = require('./check_ball_training.cjs');

const root = path.resolve(__dirname, '..', 'webapp');
const output = path.resolve(process.argv[2] || path.join(__dirname, '..', 'test-artifacts', 'private-ball'));
const origin = 'http://127.0.0.1:8349';
const course = {
  dances: [{ id: 'demo', title: 'Учебный танец', duration: 40, video:'synthetic.mp4', chapters: [
    {id:'turn',title:'Поворот в паре',start:0,end:20,tip:'Следите за счётом.',practice:'Повторите в медленном темпе.'},
    {id:'finish',title:'Завершение поворота',start:20,end:40,tip:'Завершите движение вместе.',practice:'Остановитесь на последний счёт.'},
  ], questions: [{id:'check',chapter_id:'turn',prompt:'Когда начать поворот?',options:[{label:'На первый счёт'}],answer:0}] },
  {id:'polka',title:'Учебная полька',duration:20,video:'polka.mp4',chapters:[
    {id:'basic',title:'Основной шаг',start:0,end:20,tip:'Держите ритм.',practice:'Пройдите шаг с партнёром.'},
  ],questions:[]},
  {id:'partial',title:'Показ по частям',duration:20,video:null,chapters:[
    {id:'step',title:'Отдельный фрагмент',start:0,end:20,clip:'step.mp4'},
  ],questions:[]},
  {id:'waltz',title:'Медленный вальс с переменой направления',duration:40,video:'waltz.mp4',chapters:[],questions:[]},
  {id:'final',title:'Финальный танец',duration:40,video:'final.mp4',chapters:[],questions:[]}],
  progress: { revision: 5, resume: {dance_id:'demo',chapter_id:'finish'}, completed: [], practiced: [],
    review: [{dance_id:'demo',item_id:'turn'}, {dance_id:'polka',item_id:'basic'}] },
};
fs.mkdirSync(output, { recursive: true });

// Drive the player with a deterministic 40-second clock. The second lesson
// spans 20…40 seconds of a longer file; controls must expose 0…20 seconds.
async function checkPracticePlayer(page, width) {
  const player = page.locator('[data-course-player="synthetic.mp4"]');
  const open = () => player.locator('[data-play]').click();
  const controls = player.locator('.course-playback');
  const video = player.locator('video');
  const action = id => controls.locator('[data-practice="' + id + '"]');
  const slider = controls.getByRole('slider', {name:'Позиция во фрагменте'});
  const seek = value => slider.evaluate((node, at) => {
    node.value = String(at);
    node.dispatchEvent(new Event('input'));
  }, value);
  const tick = at => video.evaluate((node, value) => {
    node.currentTime = value;
    node.dispatchEvent(new Event('timeupdate'));
  }, at);
  const position = () => video.evaluate(node => node.currentTime);
  await open();
  await controls.getByRole('button', {name:'Пауза'}).waitFor();
  assert.equal(await position(), 20);
  assert.equal(await slider.getAttribute('max'), '20');
  assert.equal(await slider.getAttribute('aria-valuetext'), '0:00 из 0:20');
  await action('play').click();
  assert(await video.evaluate(node => node.paused));
  for (const speed of [.75, .5, 1]) {
    await action('speed').click();
    assert.equal(await video.evaluate(node => node.playbackRate), speed);
  }
  await action('mirror').click();
  assert(await video.evaluate(node => !node.controls && getComputedStyle(node).transform !== 'none'));
  await seek(8);
  await action('rewind').click();
  assert.equal(await position(), 23);
  await action('segment').click();
  await seek(10);
  await action('segment').click();
  assert.equal(await action('loop').getAttribute('aria-pressed'), 'true');
  assert.equal(await position(), 23);
  assert.match(await controls.locator('.practice-hint').textContent(), /0:03.*0:10/);
  await tick(30.1);
  assert.equal(await position(), 23);
  assert(await video.evaluate(node => !node.paused));
  await slider.evaluate(node => node.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles:true, pointerId:23, pointerType:'touch', isPrimary:true,
  })));
  assert(await video.evaluate(node => node.paused), 'Playback pauses during a scrub');
  await seek(1);
  assert.equal(await position(), 23, 'An imprecise drag keeps the active A–B segment');
  await page.evaluate(() => document.dispatchEvent(new PointerEvent('pointerup', {pointerId:23})));
  assert(await video.evaluate(node => !node.paused), 'A release outside the track resumes playback');
  const savedSize = await page.evaluate(() => document.documentElement.style.fontSize);
  if (width === 320) await page.evaluate(() => { document.documentElement.style.fontSize = '125%'; });
  assert(await controls.locator('button,input').evaluateAll(nodes => nodes.length === 8 && nodes.every(node => {
    const rect = node.getBoundingClientRect();
    return rect.width >= 43.5 && rect.height >= 43.5 && rect.left >= 0 && rect.right <= innerWidth + 1 &&
      node.scrollWidth <= node.clientWidth + 1;
  })), 'Practice controls must be reachable and fit the phone');
  await controls.screenshot({path:path.join(output, 'practice-controls-' + width + '.png')});
  await action('expand').click();
  await page.locator('.practice-focus').waitFor();
  assert(!(await page.locator('#tabs').isVisible()));
  if (width === 320) {
    const portrait = page.viewportSize();
    const safeArea = {
      '--top-inset':'32px', '--tg-safe-area-inset-left':'36px', '--tg-safe-area-inset-right':'28px',
      '--dock-safe-bottom':'8px', '--tg-content-safe-area-inset-bottom':'14px',
    };
    await player.evaluate((box, vars) => {
      for (const [k,v] of Object.entries(vars)) box.style.setProperty(k,v);
    },safeArea);
    await page.setViewportSize({width:568,height:264});
    assert(await player.evaluate(box => {
      const bounds = node => node.getBoundingClientRect();
      const film = bounds(box.querySelector('video'));
      return film.height >= 115 && box.scrollHeight <= box.clientHeight + 1 &&
        [...box.querySelectorAll('video, .course-playback button, input')].every(node => {
          const r = bounds(node);
          return r.width >= 43.5 && r.height >= 43.5 && r.left >= 35 && r.right <= innerWidth - 27 &&
            r.top >= 31 && r.bottom <= innerHeight - 21 && (node.tagName === 'VIDEO' ||
              r.left >= film.right - 1 || r.top >= film.bottom - 1);
        });
    }), 'Short landscape player must fit Telegram safe areas without covering the video');
    await page.screenshot({path:path.join(output, 'practice-landscape-568.png')});
    await player.evaluate((box, vars) => {
      for (const k of Object.keys(vars)) box.style.removeProperty(k);
    },safeArea);
    await page.setViewportSize(portrait);
  }
  await page.keyboard.press('Escape');
  assert(await page.locator('#tabs').isVisible());
  assert.equal(await action('mirror').getAttribute('aria-pressed'),'true');
  assert.equal(await action('loop').getAttribute('aria-pressed'),'true');
  assert.equal(await position(),23);
  await page.evaluate(size => { document.documentElement.style.fontSize = size; },savedSize);
  await action('segment').click();
  assert.equal(await action('loop').getAttribute('aria-pressed'), 'false');
  await tick(19);
  assert.equal(await position(), 20);
  await tick(40);
  assert(await video.evaluate(node => node.paused && node.currentTime === 20));
  await action('mirror').click();
  assert(await video.evaluate(node => node.controls));
  await action('loop').click();
  await action('play').click();
  await tick(40);
  assert(await video.evaluate(node => !node.paused && node.currentTime === 20));
  // Replacing a media file with a shorter version must not play another step.
  await video.evaluate(node => {
    node.duration = 10;
    node.dispatchEvent(new Event('loadedmetadata'));
  });
  assert.equal(await controls.count(), 0);
  assert.equal(await video.count(), 0);
  assert(await player.locator('[data-play]').isEnabled());
  assert.match(await player.locator('.course-media-status').innerText(),/недоступна/);
  await open();
  await controls.getByRole('button', {name:'Пауза'}).waitFor();
  assert.equal(await position(),20);
  assert.equal(await player.locator('.course-media-status').textContent(),'');
}

async function checkMeter(page, width) {
  const box = page.locator('.practice-beat');
  const start = box.locator('[data-beat-toggle]');
  const tempo = box.getByRole('slider');
  const saved = await page.evaluate(() => document.documentElement.style.fontSize);
  if (width === 320) await page.evaluate(() => {document.documentElement.style.fontSize='125%'});
  const row = await box.locator('.beat-head').boundingBox();
  assert(row.height <= 49, 'Meter controls fit a single row');
  const track = await tempo.boundingBox();
  await tempo.press('End');
  assert.equal(await tempo.getAttribute('aria-valuetext'),'180 ударов в минуту');
  assert(Math.abs(track.width - (await tempo.boundingBox()).width) < 1, 'Tempo track must not jump at 100 BPM');
  await start.click();
  assert.equal(await start.getAttribute('aria-pressed'),'true');
  assert.equal((await box.locator('.beat-head').boundingBox()).height,row.height);
  await box.screenshot({path:path.join(output, 'beat-controls-' + width + '.png')});
  await start.click();
  await tempo.evaluate(node => { node.value='90'; node.dispatchEvent(new Event('input')); });
  await page.evaluate(size => { document.documentElement.style.fontSize = size; },saved);
}

async function checkBookmark(page, width) {
  const step = page.getByRole('button',{name:/Поворот в паре.*Фрагмент с закладкой/});
  const practice = page.locator('.course-practice');
  const bookmark = pressed => practice.getByRole('button',{name:'Закладка',exact:true,pressed});
  const selected = bookmark(true), clear = bookmark(false);
  const retry = practice.getByRole('button',{name:'Повторить сохранение'});
  const size = page.viewportSize();
  if (width <= 390) await page.setViewportSize({width,height:450});
  await step.evaluate(node => node.scrollIntoView({block:'center',behavior:'instant'}));
  const top = (await step.boundingBox()).y;
  if (width <= 390) assert(await page.evaluate(() => window.scrollY > 0));
  await step.click();
  await selected.waitFor();
  assert.equal(await selected.getAttribute('title'),'Снять закладку с фрагмента');
  const font = await page.evaluate(() => document.documentElement.style.fontSize);
  if (width === 320) await page.evaluate(() => {document.documentElement.style.fontSize='125%';});
  assert(await selected.evaluate(node => {
    const r = node.getBoundingClientRect();
    return r.width >= 44 && r.height >= 44 && node.scrollWidth <= node.clientWidth + 1 &&
      document.documentElement.scrollWidth <= innerWidth + 1;
  }));
  await selected.press('Enter');
  await clear.waitFor();
  assert.equal(await clear.getAttribute('title'),'Поставить закладку на фрагмент');
  await clear.press('Enter');
  await retry.waitFor();
  assert(await clear.isEnabled(), 'Do not show a bookmark after a failed save');
  assert(await retry.evaluate(node => document.activeElement === node));
  await retry.press('Enter');
  await selected.waitFor();
  assert(await selected.evaluate(node => document.activeElement === node));
  assert.equal(await page.locator('.course-media video').count(), 0, 'Bookmark must not start playback');
  if (width === 320) await page.evaluate(value => {document.documentElement.style.fontSize=value;},font);
  await page.evaluate(() => {
    const back = window.Telegram.WebApp.BackButton;
    if (!back.isVisible) throw new Error('Missing Telegram Back');
    back.go();
  });
  await step.locator('.course-bookmark').waitFor();
  assert(await step.evaluate(node => document.activeElement === node));
  if (width <= 390) assert(Math.abs((await step.boundingBox()).y - top) < 2, 'Restore the bookmarked chapter in place');
  assert.equal(await page.locator('.course-media video').count(), 0, 'Returning to a bookmark stays silent');
  await page.setViewportSize(size);
}

async function scenario(browser, role, invited, width, {browserEntry = false, managementEnabled = true} = {}) {
  const supervisor = ['leader', 'coordinator', 'federal', 'superuser'].includes(role);
  const manager = supervisor && managementEnabled;
  const own = ['coordinator', 'federal', 'superuser'].includes(role);
  const regions = [{ id: 1, name: 'Тестовый регион' }, { id: 2, name: 'Второй регион' }];
  const people = [
    { user_id: 101, full_name: 'Александра Константинопольская-Андреевская', region_id: 1, region_name: regions[0].name, status_label: 'Корпорант', invited: false, revision: 0 },
    { user_id: 102, full_name: 'Тестовый Академист', region_id: 1, region_name: regions[0].name, status_label: 'Член Братства', invited: false, revision: 0 },
  ];
  let canView = true;
  let materialRequests = 0, preparationRequests = 0, adminRequests = 0;
  let mutations = 0;
  let markWrites = 0, bookmarkWrites = 0, resumeWrites = 0;
  let markGate;
  let progress = course.progress;
  const context = await browser.newContext({ viewport: { width, height: 940 }, hasTouch: width <= 390, reducedMotion: 'reduce' });
  await context.addInitScript(installVideoClock);
  await context.addInitScript(ios => {
    window.__externalLinks = [];
    if (innerWidth === 320) localStorage.setItem('bratstvo_theme','light');
    window.Telegram = { WebApp: {
      platform: ios ? 'ios' : 'tdesktop',
      initData: 'synthetic-only', ready() {}, expand() {}, onEvent() {}, isVersionAtLeast(version) { return version === '6.1'; },
      BackButton: {isVisible:false, show(){this.isVisible=true;}, hide(){this.isVisible=false;}, onClick(fn){this.go=fn;}},
      openLink(url) { window.__externalLinks.push(url); },
    } };
  }, width === 390 && role === 'participant' && !browserEntry);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    let body;
    let status = 200;
    if (url.pathname.startsWith('/api/academy/preparation')) preparationRequests++;
    if (url.pathname.startsWith('/api/ball/admin')) adminRequests++;
    if (url.pathname === '/api/auth/options') body = { vk: false };
    else if (url.pathname === '/api/me') body = {
      id: 1, full_name: 'Тестовый пользователь', role, roles: [role], role_label: 'Тестовая роль',
      has_personal_cabinet: true, personal_status: 'member', regions: role === 'participant' ? [] : own ? regions : [regions[0]],
      editable_region_ids: [1], counters: {},
      ...(role === 'cell_leader' ? { cell: { id: 1, region_id: 1, name: 'Тестовая ячейка' } } : {}),
      can_manage_preparation: supervisor,
      ball: { invited, can_view_course: canView, can_manage: manager },
    };
    else if (url.pathname === '/api/news') body = { items: [], can_post: false, reaction_set: [] };
    else if (url.pathname === '/api/academy/books') body = {items:[
      {id:1,title:'Учебный сборник',size_bytes:1258291},
      {id:2,title:'Практика чтения',size_bytes:65536},
    ]};
    else if (url.pathname === '/api/academy/vocabulary') body = {items:[]};
    else if (url.pathname === '/api/academy/preparation/me') body = { item: {id: 42}, can_manage: supervisor };
    else if (url.pathname === '/api/ball/course') {
      materialRequests++;
      status = canView ? 200 : 404;
      body = canView ? {...course, progress} : {detail:'Раздел недоступен'};
    } else if (url.pathname.startsWith('/api/ball/course/playback/')) {
      const asset = url.pathname.split('/').pop();
      body = {url:'/api/ball/course/media/' + asset + '?ticket=synthetic', expires_in:300};
    } else if (url.pathname === '/api/ball/course/progress') {
      const {action,dance_id,item_id,value,revision} = route.request().postDataJSON();
      assert.equal(revision,progress.revision);
      if ((action === 'practiced' && ++markWrites === 1) || (action === 'review' && ++bookmarkWrites === 2)) {
        if (action === 'practiced') await markGate;
        status = 503;
        body = {detail:'Учебный сбой сохранения'};
      } else {
        progress = {...progress, revision:revision + 1};
        if (action === 'resume') {
          resumeWrites++;
          progress.resume = {dance_id,chapter_id:item_id};
        }
        if (action === 'practiced' || action === 'review') {
          const others = progress[action].filter(pair => pair.dance_id !== dance_id || pair.item_id !== item_id);
          progress[action] = value ? [...others,{dance_id,item_id}] : others;
        }
        body = progress;
      }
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
    if (role === 'participant' && width <= 390) {
      const books = page.locator('.academy-book');
      await books.first().waitFor();
      assert.equal(await books.count(), 2);
      assert.equal(await books.locator('button').count(), 2);
      await page.getByRole('heading', {name:'Учебный сборник', exact:true}).waitFor();
      const first = books.first().getByRole('button', {name:/Учебный сборник.*Скачать PDF · 1,2 МБ/});
      await first.focus();
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.academyBook), '2');
      assert.match(await books.last().innerText(), /Скачать PDF · 64 КБ/);
    }
    const tab = page.locator('[data-academy-section="ball"]');
    const dance = page.locator('[data-course-action="dance"][data-value="demo"]');
    const assertAcademy = async () => {
      assert.equal(await tab.count(), 1);
      assert.equal(await tab.getAttribute('aria-label'), 'Подготовка к балу');
      assert.equal(await page.locator('[data-academy-section="preparation"], #prepContent').count(), 0);
      assert.equal(await page.locator('#view').getByText(/менторств/i).count(), 0);
    };
    await assertAcademy();
    assert.equal(materialRequests, 0, 'The library should not load the dance course');
    await tab.click();
    await dance.waitFor();
    assert.equal(await tab.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.ball-course a[target="_blank"]').count(), 0);
    assert.equal(await page.locator('[data-section-go="ballManage"]').count(), 0);
    await checkCatalog(page, course.dances.length);
    const variant = browserEntry ? 'browser' : invited ? 'invited' : 'open';
    await page.screenshot({ path: path.join(output, `${variant}-${role}-${width}.png`), fullPage: true });
    if (invited) {
      if (role === 'participant' && !browserEntry) {
        await checkFullDances({page,width,output});
        await dance.click();
        await checkBookmark(page,width);
        assert.equal(bookmarkWrites,3);
        assert.deepEqual(progress.review, [{dance_id:'polka',item_id:'basic'}, {dance_id:'demo',item_id:'turn'}]);
      }
      if (role === 'participant' && width <= 390 && !browserEntry) {
        await checkMeter(page, width);
        await page.getByRole('button',{name:/Поворот в паре/}).click();
        const practice = page.locator('.course-practice');
        const next = practice.getByRole('button',{name:'Следующий фрагмент'});
        const mark = practice.locator('[data-course-action="practiced"]');
        const review = practice.locator('[data-course-action="review"]');
        const feedback = practice.locator('.course-mark-status');
        assert(await next.evaluate(node => Boolean(document.querySelector('.course-instruction').compareDocumentPosition(
          node) & Node.DOCUMENT_POSITION_FOLLOWING)));
        assert.equal(await review.innerText(), 'Закладка');
        assert.equal(await mark.innerText(), 'Пройдено');
        assert.equal(await review.getAttribute('aria-pressed'),'true');
        let releaseFailure;
        markGate = new Promise(resolve => { releaseFailure = resolve; });
        await mark.click();
        await feedback.getByText('Сохраняем отметку…',{exact:true}).waitFor();
        assert(await next.isDisabled());
        await page.locator('.course-back').click();
        await page.getByRole('button',{name:/Поворот в паре/}).click();
        await feedback.getByText('Сохраняем отметку…',{exact:true}).waitFor();
        assert(await next.isDisabled());
        releaseFailure();
        const retry = feedback.getByRole('button',{name:'Повторить сохранение'});
        await retry.waitFor();
        assert(await next.isEnabled());
        assert.equal(await mark.getAttribute('aria-pressed'),'false');
        await retry.click();
        await practice.getByRole('button',{name:'Пройдено',pressed:true}).waitFor();
        assert.equal(markWrites,2);
        assert.equal(await feedback.textContent(),'');
        await page.screenshot({path:path.join(output, 'chapter-' + width + '.png'), fullPage:true});
        await page.getByRole('button',{name:'Библиотека',exact:true}).click();
        await page.locator('.academy-materials').waitFor();
        await tab.click();
        await dance.waitFor();
        await checkCatalog(page, course.dances.length);
        await dance.click();
        const step = page.getByRole('button',{name:/Поворот в паре.*Пройдено.*Фрагмент с закладкой/});
        await step.locator('.course-bookmark').waitFor();
        assert(await step.locator('.course-tick').evaluate(node => {
          const box = node.getBoundingClientRect(), tick = node.querySelector('svg').getBoundingClientRect();
          return tick.left >= box.left && tick.right <= box.right && tick.top >= box.top && tick.bottom <= box.bottom;
        }), 'The checkmark stays inside its box beside the bookmark');
        await page.waitForFunction(() => document.querySelector('.course-stage video')?.paused === false);
        assert.equal(await page.locator('.course-stage video').evaluate(node => node.currentTime),0);
        await page.screenshot({path:path.join(output, 'marks-' + width + '.png'), fullPage:true});
        await step.click();
        await mark.click();
        await practice.getByRole('button',{name:'Пройдено',pressed:false}).waitFor();
        assert.equal(await review.getAttribute('aria-pressed'),'true');
        await page.locator('.course-back').click();
        const reviewOnly = page.getByRole('button',{name:/Поворот в паре.*Фрагмент с закладкой/});
        assert.equal(await reviewOnly.locator('.course-tick').count(),0);
        await reviewOnly.click();
        assert.equal(markWrites,3);
        await page.locator('.course-media').evaluate(node => {
          const video = document.createElement('video');
          video.currentTime = 12;
          node.append(video);
        });
        await page.getByRole('button',{name:'Проверить себя',exact:true}).click();
        await page.getByRole('heading',{name:'Когда начать поворот?'}).waitFor();
        await page.getByRole('button',{name:'К фрагменту',exact:true}).click();
        await page.getByRole('button',{name:'Продолжить просмотр',exact:true}).waitFor();
        assert.equal(await page.locator('.course-media').getAttribute('data-resume-at'),'12');
        await page.getByRole('button',{name:'Проверить себя',exact:true}).click();
        await page.getByRole('button',{name:'К фрагменту',exact:true}).click();
        assert.equal(await page.locator('.course-media').getAttribute('data-resume-at'),'12');
        await next.click();
        await page.getByRole('heading',{name:'Завершение поворота'}).waitFor();
        await checkPracticePlayer(page, width);
        await checkFragmentReturn(page);
      }
      // Losing an event invitation must not affect the right to practise.
      invited = false;
    }
    await page.getByRole('button', { name: 'Библиотека', exact: true }).click();
    await page.locator('.academy-materials').waitFor();
    await assertAcademy();
    await page.locator('#tabMore').click();
    const sections = page.getByRole('dialog', { name:'Разделы', exact:true });
    await sections.waitFor();
    assert.equal(await sections.locator('[data-account-action="ball"]').count(), 0);
    assert.equal(await sections.getByText('Подготовка к балу', {exact:true}).count(),0);
    await page.locator('#modalCloseX').click();
    await sections.waitFor({state:'hidden'});
    await openBallCourse(page);
    await dance.waitFor();
    assert.equal(await tab.getAttribute('aria-pressed'), 'true');
    if (role !== 'participant') {
      await openAccountAction(page, 'management');
      await page.locator('body[data-cabinet-mode="' + (own ? 'own' : 'region') + '"]').waitFor();
      await openBallCourse(page);
      await dance.waitFor();
      await assertAcademy();
      assert.equal(await page.locator('[data-section-go="ballManage"]').count(), Number(manager));
      if (variant !== 'invited') await page.screenshot({ path:path.join(output,`work-${variant}-${role}-${width}.png`), fullPage:true });
    }
    // An account that loses access must not retain an open course, even
    // if an old invitation still exists.
    const previousReads = materialRequests;
    invited = true;
    canView = false;
    await page.getByRole('button', { name:'Библиотека',exact:true }).click();
    await page.locator('.academy-materials').waitFor();
    assert.equal(await tab.count(), 0);
    assert.equal(await page.locator('.ball-course').count(), 0);
    assert.equal(materialRequests, previousReads);
    assert.equal(preparationRequests, 0, 'Mentorship must not load in the background');
    assert.equal(adminRequests, 0, 'Opening the dance catalog must not load participant lists');
    await page.locator(role === 'participant' ? '#tabMore' : '#tabWork').click();
    await page.locator('#modal').waitFor();
    assert.equal(await page.locator('#modal [data-account-action="ball"]').count(), 0);
    assert.equal(await page.locator('#modal [data-more="ballManage"]').count(), Number(manager));
    if (manager) {
      await page.locator('#modal').getByRole('button', { name: 'Участники бала', exact: true }).click();
      await page.locator('.ball-management').waitFor();
      const originalFont = await page.evaluate(() => document.documentElement.style.fontSize);
      if (width === 320) await page.evaluate(() => { document.documentElement.style.fontSize = '125%'; });
      const searchAlignment = await page.locator('.ball-search-row').evaluate(row => {
        const field = row.querySelector('input').getBoundingClientRect();
        const button = row.querySelector('button').getBoundingClientRect();
        return {offset: Math.abs((field.top + field.bottom - button.top - button.bottom) / 2), height: button.height};
      });
      if (width === 320) await page.evaluate(value => { document.documentElement.style.fontSize = value; }, originalFont);
      assert(searchAlignment.offset <= 2 && searchAlignment.height >= 44, 'Ball search controls share a center');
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
    } else {
      assert.equal(mutations, 0);
      await page.locator('#modalCloseX').click();
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `${role} overflows at ${width}`);
    assert.equal(resumeWrites,0, 'Viewing a chapter must not write progress');
    assert.deepEqual(progress.resume,course.progress.resume);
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
    if (!process.argv[3]) {
      await scenario(browser, 'participant', true, 390, {browserEntry:true});
      results.push({role:'participant', invited:true, width:390, browserEntry:true, passed:true});
      await scenario(browser, 'leader', false, 390, {browserEntry:true,managementEnabled:false});
      results.push({role:'leader', invited:false, width:390, browserEntry:true, managementEnabled:false, passed:true});
    }
    fs.writeFileSync(path.join(output, process.argv[3] ? 'checks-focused.json' : 'checks.json'), JSON.stringify(results, null, 2));
    console.log(JSON.stringify({ cases: results.length, passed: true }));
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });

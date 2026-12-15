const assert = require('node:assert/strict');
const path = require('node:path');
const {openBallCourse} = require('./ui_test_runtime.cjs');

// Synthetic video elements keep the real click, ticket, cleanup and error
// paths. Only the decoder and playback clock are replaced in this fixture.
function installVideoClock() {
  const clock = window.__courseClock = {players:[], calls:[], blockNext:false};
  const create = document.createElement;
  document.createElement = function (name, ...args) {
    const node = create.call(this, name, ...args);
    if (name !== 'video') return node;
    let loaded = false, paused = true;
    Object.defineProperties(node, {
      src: {value:'', writable:true},
      duration: {value:40, writable:true},
      currentTime: {value:0, writable:true},
      readyState: {get:() => loaded ? 4 : 0},
      paused: {get:() => paused},
      ended: {get:() => node.currentTime >= node.duration},
      requestVideoFrameCallback: {value:undefined},
    });
    clock.players.push(node);
    node.play = async () => {
      clock.calls.push({src:node.src, at:node.currentTime});
      if (clock.blockNext) {
        clock.blockNext = false;
        throw new DOMException('Gesture required', 'NotAllowedError');
      }
      if (!loaded) {
        loaded = true;
        if (node.src.includes('polka.mp4')) node.duration = 20;
        node.dispatchEvent(new Event('loadedmetadata'));
      }
      paused = false;
      node.dispatchEvent(new Event('play'));
      node.dispatchEvent(new Event('playing'));
    };
    node.pause = () => { paused = true; node.dispatchEvent(new Event('pause')); };
    return node;
  };
}

async function checkCatalog(page, count) {
  const root = page.locator('#view .ball-course[data-course-screen="catalog"]');
  await root.getByRole('heading', {name:'Танцы к балу', exact:true}).waitFor();
  const rows = root.locator('[data-course-action="dance"]');
  assert.equal(await rows.count(), count);
  assert.deepEqual(await root.locator('[data-course-action]').evaluateAll(nodes =>
    [...new Set(nodes.map(node => node.dataset.courseAction))]), ['dance']);
  assert.equal(await root.locator('video,audio,[role="progressbar"],.dance-actions,.dance-saved').count(), 0);
  assert.doesNotMatch(await root.innerText(), /Тренировка|В паре|Начать|Продолжить|Пройдено|Хочу повторить/);
  assert(await rows.first().evaluate(row => {
    const rect = row.getBoundingClientRect();
    const dock = document.getElementById('tabs').getBoundingClientRect();
    const bottom = dock.width > dock.height ? dock.top : innerHeight;
    return rect.top >= 0 && rect.bottom <= bottom + 1 && rect.height >= 44;
  }), 'The first full dance is reachable without scrolling');
}

async function checkFullDances({page, width, output}) {
  const root = page.locator('#view .ball-course');
  const row = id => root.locator('[data-course-action="dance"][data-value="' + id + '"]');
  const back = root.getByRole('button',{name:'Все танцы',exact:true});
  const player = root.locator('.course-stage video');
  const press = width <= 390 ? 'tap' : 'click';
  const calls = () => page.evaluate(() => window.__courseClock.calls);
  const shot = async name => {
    await page.evaluate(() => document.fonts.ready.then(() => true));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), name);
    await page.screenshot({path:path.join(output, name + '-' + width + '.png')});
  };
  async function start(id, asset) {
    const before = (await calls()).length;
    await row(id)[press]();
    await page.waitForFunction(() => {
      const current = document.querySelector('.ball-course[data-course-screen="dance"] .course-stage video');
      return current && !current.paused;
    });
    const attempts = (await calls()).slice(before);
    assert.equal(attempts.length, 1, 'One gesture starts only the selected dance');
    assert.equal(new URL(attempts[0].src,page.url()).pathname, '/api/ball/course/media/' + asset);
    assert.equal(attempts[0].at, 0);
    if (width === 390) assert.match(attempts[0].src, /\?ticket=synthetic$/);
    assert(await player.evaluate(node => node.currentTime === 0 && node.controls && node.playsInline &&
      !node.muted && !node.loop && node.isConnected));
    assert.equal(await root.locator('video').count(), 1);
  }
  async function leave(id) {
    await back[press]();
    await row(id).waitFor();
    assert(await row(id).evaluate(node => document.activeElement === node), 'Return focus to the selected dance');
    assert(await page.evaluate(() => window.__courseClock.players.every(node => node.paused && !node.isConnected)),
      'A closed dance must release the player and stop the music');
  }

  assert.equal((await calls()).length, 0, 'Catalog must not begin playback');
  const font = await page.evaluate(() => document.documentElement.style.fontSize);
  if (width === 320) await page.evaluate(() => {document.documentElement.style.fontSize = '125%';});
  await checkCatalog(page, 5);
  await shot('dance-list');
  assert(await row('demo').locator('small').evaluate(node => {
    const text = document.createRange();
    text.selectNodeContents(node);
    return node.textContent.includes('0:40') && text.getClientRects().length === 1;
  }), 'Duration fits a single line');
  if (width === 320) await page.evaluate(size => {document.documentElement.style.fontSize = size;},font);

  await start('demo', 'synthetic.mp4');
  await player.evaluate(node => {
    node.currentTime = node.duration;
    node.pause();
    node.dispatchEvent(new Event('ended'));
  });
  assert(await player.evaluate(node => node.paused && node.ended));
  assert.equal((await calls()).length, 1, 'No automatic advance or replay');
  await leave('demo');
  await start('polka', 'polka.mp4');
  await player.evaluate(node => {node.currentTime = 12; node.dispatchEvent(new Event('timeupdate'));});
  await leave('polka');
  await start('polka', 'polka.mp4');

  const beat = root.locator('.practice-beat');
  const startBeat = beat.locator('[data-beat-toggle]');
  assert.equal(await beat.locator('.beat-dots i.on').count(),0);
  await beat.locator('select').selectOption('4');
  await beat.getByRole('slider').press('ArrowRight');
  assert.equal(await beat.getByRole('slider').inputValue(), '91');
  await startBeat.click();
  await beat.locator('.beat-dots i.on').waitFor();
  assert.equal(await beat.locator('.beat-dots i').count(),4);
  assert(await player.evaluate(node => node.paused));
  await shot('metronome');
  await leave('polka');
  await start('polka', 'polka.mp4');
  assert.equal(await beat.getByRole('slider').inputValue(),'91');
  assert.equal(await beat.locator('select').inputValue(),'4');
  assert.equal(await startBeat.getAttribute('aria-pressed'),'false');
  await leave('polka');

  await row('partial')[press]();
  await root.getByText('Запись недоступна', {exact:false}).first().waitFor();
  assert.equal(await root.locator('video').count(), 0, 'Do not substitute a chapter for the full recording');
  await root.getByRole('button', {name:/Отдельный фрагмент/}).waitFor();
  await leave('partial');
  if (width <= 390) {
    await page.evaluate(() => {window.__courseClock.blockNext = true;});
    await row('demo')[press]();
    await root.locator('.course-media-status').filter({hasText:'▶'}).waitFor();
    assert(await player.evaluate(node => node.controls && node.paused));
    await player.evaluate(node => node.play());
    assert(await player.evaluate(node => !node.paused));
    const retry = root.locator('.course-stage [data-play]').first();
    const grant = '**/api/ball/course/playback/synthetic.mp4';
    const unavailable = route => route.fulfill({status:503, json:{detail:'Учебный обрыв связи'}});
    await page.route(grant, unavailable);
    try {
      await player.evaluate(node => node.dispatchEvent(new Event('error')));
      await retry.waitFor();
      assert(await retry.isEnabled());
      assert.match(await root.locator('.course-media-status').first().innerText(),/недоступна/);
    } finally {await page.unroute(grant, unavailable);}
    await retry[press]();
    await page.waitForFunction(() => document.querySelector('.course-stage video')?.paused === false);
    await leave('demo');

    const size = page.viewportSize();
    await page.setViewportSize({width,height:420});
    await row('final').evaluate(node => node.scrollIntoView({block:'center',behavior:'instant'}));
    const position = await page.evaluate(() => window.scrollY);
    assert(position > 0, 'The fixture should exercise a scrolled dance list');
    await start('final','final.mp4');
    await leave('final');
    assert(Math.abs(await page.evaluate(() => window.scrollY) - position) < 2, 'Restore catalog scroll');
    await page.setViewportSize(size);
  }
  await shot('return');
}

async function checkFragmentReturn(page) {
  const root = page.locator('#view .ball-course');
  const action = name => root.locator('[data-course-action="' + name + '"]');
  const heading = title => root.getByRole('heading', {name:title,exact:true}).waitFor();
  await action('previous').click();
  await heading('Поворот в паре');
  assert.equal(await root.locator('video').count(),0);
  await action('back').click();
  await heading('Учебный танец');
  assert.equal(await root.locator('video').count(),0, 'Returning from a chapter must not start a full dance');
  await action('back').click();
  await heading('Танцы к балу');
  await page.locator('#tabs [data-tab="home"]').click();
  await openBallCourse(page);
  await heading('Танцы к балу');
  const sections = page.locator('.academy-sections [data-academy-section]');
  assert(await sections.evaluateAll(nodes => nodes.length >= 3 && nodes.every(n => {
    const r = n.getBoundingClientRect(), icon = n.querySelector('svg')?.getBoundingClientRect();
    return n.title && n.title === n.getAttribute('aria-label') && !n.innerText.trim() &&
      icon?.width >= 20 && r.height >= 44 && r.width >= 44 &&
      Math.abs(r.x + r.width / 2 - icon.x - icon.width / 2) < 1.5;
  })), 'Each Academy tab needs only a centered icon and an accessible name');
}

module.exports = {installVideoClock, checkCatalog, checkFullDances, checkFragmentReturn};

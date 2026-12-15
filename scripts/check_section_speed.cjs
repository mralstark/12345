// PRODUCT_MICRO_CHECK=1 PRODUCT_MICRO_MODE=section-speed node scripts/check_product_ui.cjs
// Synthetic Telegram page. Keep network latency separate from the slide and
// require a usable control populated by the destination's actual data.
const assert = require('node:assert/strict');

const actions = {
  messenger: '.chat-row[data-room="17"]',
  tasks: 'button[data-task]',
  myEvents: '[data-my-event="7"]',
  character: 'button[data-academy-book="1"]',
  home: 'button[data-photo="101:0"]',
};
const delay = 400;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function stats(rows) {
  const good = rows.filter(row => !row.error);
  const summary = {samples:rows.length, errors:rows.length - good.length};
  for (const key of ['feedback', 'action', 'motion', 'layer']) {
    const ms = good.map(row => row[key]).filter(Number.isFinite).sort((a,b) => a-b);
    if (!ms.length) continue;
    const mid = Math.floor(ms.length/2);
    const median = ms.length % 2 ? ms[mid] : (ms[mid-1] + ms[mid])/2;
    summary[key] = {median:+median.toFixed(1), p95:ms[Math.ceil(ms.length*.95)-1]};
    const target = {feedback:100, motion:350}[key];
    if (target) summary[key].aboveTarget = ms.filter(value => value > target).length;
  }
  return summary;
}

async function switchTo(page, id) {
  await page.evaluate(({id, selector}) => {
    window.fixtureSection = new Promise(resolve => {
      const view = document.querySelector('#view');
      const button = document.querySelector('#tabs [data-tab="'+id+'"]');
      const result = {id, from:view.dataset.screen};
      // Time only the outgoing layer, from its layout read to insertion into
      // the body. Probe the real nodes without an extra measurement or clone.
      const rect = view.getBoundingClientRect, append = document.body.appendChild;
      const timer = setTimeout(() => finish('timeout'), 7000);
      let frameId, start;
      let layerStart;
      view.getBoundingClientRect = function() {
        layerStart = performance.now();
        return rect.call(this);
      };
      document.body.appendChild = function(node) {
        const value = append.call(this, node);
        if (layerStart !== undefined && node.classList?.contains('page-ghost')) {
          result.layer = +(performance.now() - layerStart).toFixed(1);
        }
        return value;
      };
      function finish(error) {
        clearTimeout(timer);
        cancelAnimationFrame(frameId);
        delete view.getBoundingClientRect;
        delete document.body.appendChild;
        document.removeEventListener('cabinet:section-settled', settled);
        if (error) result.error = error;
        resolve(result);
      }
      const elapsed = () => +(performance.now() - start).toFixed(1);
      function settled() {
        if (view.dataset.screen === id) result.motion ??= elapsed();
      }
      document.addEventListener('cabinet:section-settled', settled);
      function frame() {
        if (elapsed() > 6000) return finish('timeout');
        if (document.querySelector('#tabs [aria-current="page"]')?.dataset.tab === id) {
          result.feedback ??= elapsed();
        }
        if (view.dataset.screen === id) {
          if (view.querySelector('#retrySection,#retryModule,#academyRetry,[role="alert"]')) return finish('unavailable');
          const control = view.querySelector(selector);
          if (control && result.action === undefined && !control.matches(':disabled') &&
              !control.closest('[hidden],[inert],[aria-disabled="true"],[aria-busy="true"],[data-skeleton]')) {
            const box = control.getBoundingClientRect();
            const hit = document.elementFromPoint(box.x + box.width/2, box.y + box.height/2);
            if (box.width && box.height && control.contains(hit)) result.action = elapsed();
          }
        }
        if ([result.feedback,result.motion,result.action].every(Number.isFinite)) return finish();
        frameId = requestAnimationFrame(frame);
      }
      if (!button || button.disabled || result.from === id) return finish('invalid departure');
      button.addEventListener('pointerdown', event => {
        if (!event.isTrusted || event.pointerType !== 'touch') return finish('expected a touch');
        start = event.timeStamp;
        frameId = requestAnimationFrame(frame);
      }, {once:true, capture:true});
    });
  }, {id, selector:actions[id]});
  await page.locator('#tabs [data-tab="'+id+'"]').tap({timeout:5000});
  return page.evaluate(() => window.fixtureSection);
}

module.exports = async function checkSectionSpeed({page, settleMotion}) {
  const samples = [], lists = [], expanded = [];
  let slow = false, denyBooks = false, books = 0;
  const paths = new Set(['/api/tasks','/api/events/mine','/api/news','/api/messenger/conversations','/api/academy/books']);
  const origin = new URL(page.url()).origin;
  await page.route(origin+'/api/**', async route => {
    const url = new URL(route.request().url());
    if (slow && paths.has(url.pathname)) await sleep(delay);
    switch (url.pathname) {
      case '/api/messenger/summary':
        return route.fulfill({json:{items:[],unread:0}});
      case '/api/messenger/conversations':
        return route.fulfill({json:{items:url.searchParams.has('archived') ? [] : [{
          id:17, kind:'group', title:'Учебный чат', state:'active', can_write:true,
          unread:0, latest_seq:0, read_cursor:0, delivered_cursor:0,
        }]}});
      case '/api/events/mine':
        return route.fulfill({json:{items:[{id:7, title:'Встреча читателей', date:'2034-01-11',
          status:'planned', status_label:'Запланировано', going:null, tasks:[]}], seen_cursor:7}});
      case '/api/academy/books':
        if (denyBooks) return route.fulfill({status:403,json:{detail:'Материал недоступен'}});
        if (books) return route.fulfill({json:{items:Array.from({length:books}, (_,i) =>
          ({id:i+1, title:'Книга для проверки прокрутки '+(i+1), size_bytes:1258291}))}});
    }
    return route.fallback();
  });
  const sessions = Number(process.env.SECTION_SESSIONS || 5);
  assert(Number.isInteger(sessions) && sessions >= 1 && sessions <= 20);
  for (let session = 0; session < sessions; session++) {
    if (session) {
      await page.reload({waitUntil:'domcontentloaded'});
      await page.locator('#feedRecent').waitFor();
      await page.waitForFunction(() => !document.querySelector('#intro:not(.intro--hidden)'));
    }
    await settleMotion();
    for (const visit of ['first', 'repeat', 'repeat', 'repeat', 'delayed']) {
      slow = visit === 'delayed';
      for (const id of Object.keys(actions)) {
        const sample = await switchTo(page, id);
        samples.push({session, visit, ...sample});
        if (sample.error) console.error('Section failed', sample);
        await settleMotion();
      }
      slow = false;
    }
  }

  // A denied catalogue must never satisfy the same condition as a loaded book.
  denyBooks = true;
  const denied = await switchTo(page, 'character');
  assert.equal(denied.error, 'unavailable');
  assert.equal(denied.action, undefined);
  denyBooks = false;
  await settleMotion();
  assert.equal((await switchTo(page, 'home')).error, undefined);
  await settleMotion();

  for (const size of [20,200,1000]) {
    books = size;
    for (let i=0; i<sessions; i++) {
      const enter = await switchTo(page, 'character');
      assert.equal(enter.error, undefined);
      await settleMotion();
      const mounted = await page.locator('#view [data-academy-book]').count();
      assert.equal(mounted, Math.min(20, size));
      const leave = await switchTo(page, 'home');
      assert(Number.isFinite(leave.layer), 'Outgoing layer was not measured');
      lists.push({size, mounted, enter, leave});
      await settleMotion();
    }
  }
  // Also exercise a reader who has revealed every row. Do not equate
  // the response size with the number of mounted controls.
  for (const size of [20,200,1000]) {
    books = size;
    for (let i=0; i<sessions; i++) {
      assert.equal((await switchTo(page, 'character')).error, undefined);
      await settleMotion();
      const mounted = await page.evaluate(size => {
        const more = document.querySelector('#academyMore');
        for (let i=20; i<size; i+=20) more.click();
        return document.querySelectorAll('#view [data-academy-book]').length;
      }, size);
      assert.equal(mounted,size);
      await settleMotion();
      const leave = await switchTo(page, 'home');
      assert(Number.isFinite(leave.layer) && !leave.error);
      expanded.push({size,leave});
      await settleMotion();
    }
  }

  assert.equal((await switchTo(page, 'character')).error, undefined);
  await settleMotion();
  const search = page.locator('#academySearch');
  await search.fill('КНИГА для проверки ПРОКРУТКИ 1000');
  await page.locator('#view [data-academy-book="1000"]').waitFor({timeout:3000});
  assert.equal(await page.locator('#view [data-academy-book]').count(),1);
  await search.fill('нет совпадений');
  await page.locator('#academyResetSearch').tap();
  await page.evaluate(() => window.scrollTo(0,document.documentElement.scrollHeight));
  await page.locator('#view [data-academy-book="40"]').waitFor({timeout:3000});
  await page.locator('#view [data-academy-book="30"]').evaluate(el => el.scrollIntoView({block:'center',behavior:'instant'}));
  await settleMotion();
  const position = await page.evaluate(() => window.scrollY);
  assert(position > 0);
  assert.equal((await switchTo(page, 'home')).error, undefined);
  await settleMotion();
  slow = true;
  await page.locator('#tabs [data-tab="character"]').tap();
  await page.locator('#view [data-academy-book="30"]').waitFor({timeout:3000});
  await settleMotion();
  const restored = await page.evaluate(() => window.scrollY);
  assert(Math.abs(restored-position) <= 1, 'Return to the same material after a delayed response: '+position+' → '+restored);

  const metrics = {};
  for (const id of Object.keys(actions)) {
    const rows = samples.filter(row => row.id === id);
    metrics[id] = Object.fromEntries(['first','repeat','delayed'].map(visit =>
      [visit, stats(rows.filter(row => row.visit === visit))]));
  }
  const listMetrics = [20,200,1000].map(size => {
    const matching = lists.filter(row => row.size === size);
    return {size, enter:stats(matching.map(row => row.enter)), leave:stats(matching.map(row => row.leave)),
      fullyShown:stats(expanded.filter(row => row.size === size).map(row => row.leave))};
  });
  console.log('Section timing (ms)',JSON.stringify(metrics));
  console.log('Lists (ms)',JSON.stringify(listMetrics));
  assert(samples.every(row => !row.error) && lists.every(row => !row.leave.error));
  assert(samples.filter(row => row.visit === 'delayed').every(row => row.action >= delay),
    'No delayed response may be counted as ready while only the shell is visible');
  return {mode:'section-speed', delay, metrics, samples, listMetrics, lists, expanded, denied, position, restored};
};

// Invoke with python -m scripts.qa_messenger_history. All user data is synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {performance} = require('node:perf_hooks');
const {launchBrowser} = require('./ui_test_runtime.cjs');

async function main() {
  const [out, port, id, count, needle, needlePosition] = process.argv.slice(2);
  assert.match(port, /^\d{1,5}$/);
  assert.match(id, /^\d+$/);
  const origin = 'http://127.0.0.1:' + port;
  const endpoint = '/api/messenger/conversations/' + id + '/messages';
  const report = {
    revision: execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(),
    workingTreeModified: Boolean(execFileSync('git', ['status', '--porcelain'], {encoding: 'utf8'}).trim()),
    platform: process.platform, fixtureMessages: Number(count), needlePosition: Number(needlePosition),
    viewport: {width: 390, height: 844}, samples: [], timings: {}, pageRequests: [], errors: []
  };
  const browser = await launchBrowser('chromium');
  let page;
  try {
    report.browser = browser.version();
    const context = await browser.newContext({viewport: report.viewport, reducedMotion: 'reduce', locale: 'ru-RU'});
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort('blockedbyclient'));
    page = await context.newPage();
    report.historyResponses = [];
    report.deliveries = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/messenger/conversations/' + id + '/delivered')
        report.deliveries.push(request.postDataJSON().cursor);
    });
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.pathname === endpoint) report.historyResponses.push({query:url.search, status:response.status()});
    });
    page.setDefaultTimeout(20000);
    page.on('pageerror', error => report.errors.push(error.message));
    const cdp = await context.newCDPSession(page);
    const room = page.locator('.chat-room');
    const textFor = seq => seq === Number(needlePosition) ? needle : 'Запись учебной переписки № ' + seq;
    const history = (query) => page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === endpoint && (query ? url.searchParams.has(query) : !['before','around','after'].some(k=>url.searchParams.has(k)));
    });
    async function visiblePage(action, query) {
      const started = performance.now();
      const [response] = await Promise.all([history(query), action()]);
      assert.equal(response.status(), 200);
      const data = await response.json();
      const rows = data.items;
      assert(rows.length > 0 && rows.length <= 40, 'bounded server page');
      assert.deepEqual(rows.map(m=>m.seq), Array.from({length:rows.length}, (_,i)=>rows[0].seq+i));
      await room.getByText(textFor(rows[0].seq), {exact:true}).waitFor({state:'attached'});
      await room.getByText(textFor(rows.at(-1).seq), {exact:true}).waitFor({state:'attached'});
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      report.pageRequests.push({direction:query || 'latest', first:rows[0].seq, last:rows.at(-1).seq, rows:rows.length});
      return {duration:Math.round(performance.now()-started),rows};
    }
    async function sample(label) {
      // GC keeps sampling points comparable. These are renderer JS heap figures, not process RSS.
      await cdp.send('HeapProfiler.collectGarbage');
      const heap = await cdp.send('Runtime.getHeapUsage');
      const geometry = await room.evaluate(root => ({
        rows: root.querySelectorAll('.chat-lines > li[data-id]').length,
        transcriptNodes: root.querySelector('.chat-transcript').getElementsByTagName('*').length,
        documentNodes: document.getElementsByTagName('*').length,
      }));
      assert(geometry.rows > 0 && geometry.rows <= 90, 'resident DOM message bound');
      const result = {label, ...geometry, usedJsHeapBytes:Math.round(heap.usedSize), totalJsHeapBytes:Math.round(heap.totalSize)};
      report.samples.push(result);
      return result;
    }
    await page.goto(origin);
    await page.locator('[data-tab=messenger]').click();
    const first = await visiblePage(()=>page.locator('.chat-row[data-room="'+id+'"]').click(), 'start_unread');
    assert.equal(first.rows[0].seq, 1);
    await room.locator('.chat-unread').waitFor();
    assert(await room.locator('.chat-lines > li[data-id]').first().evaluate(node => {
      const row = node.getBoundingClientRect();
      const view = node.closest('.chat-transcript').getBoundingClientRect();
      return row.top >= view.top && row.bottom <= view.bottom;
    }));
    report.timings.openFirstUnreadMs = first.duration;
    const latest = await visiblePage(()=>room.getByRole('button',{name:'К новым сообщениям',exact:true}).click(),null);
    assert.equal(latest.rows.at(-1).seq, Number(count));
    const position = await (await context.request.get(origin + '/api/messenger/conversations/' + id)).json();
    assert(position.read_cursor < first.rows.at(-1).seq, 'Jumping must leave unseen messages unread');
    assert(report.deliveries.includes(first.rows.at(-1).seq), 'The first continuous page was delivered');
    report.timings.openLatestMs = latest.duration;
    await sample('latest');
    const earlier = room.getByRole('button',{name:'Раньше',exact:true});
    const later = room.getByRole('button',{name:'Позже',exact:true});
    let oldest = latest.rows[0].seq, warm;
    for(let i=1;i<=12;i++) {
      const batch = await visiblePage(()=>earlier.click(),'before');
      assert.equal(batch.rows.at(-1).seq, oldest-1);
      oldest = batch.rows[0].seq;
      const snapshot = await sample('earlier-'+i);
      if(i===3) warm = snapshot;
      if(i===12) {
        report.afterWarmupHeapGrowthBytes = snapshot.usedJsHeapBytes - warm.usedJsHeapBytes;
        assert(report.afterWarmupHeapGrowthBytes < 12*1024*1024, 'heap growth after repeated bounded pages');
      }
    }
    // A real update arriving while the reader is paging must keep that whole
    // slice (and its scroll position) available.
    const retained = room.locator('.chat-lines > li[data-id]');
    const beforeUpdate = await retained.evaluateAll(nodes => nodes.map(n=>n.dataset.id));
    const readingRow = retained.nth(Math.floor(beforeUpdate.length / 2));
    const readingOffset = (row) => row.getBoundingClientRect().top -
      row.closest('.chat-transcript').getBoundingClientRect().top;
    await readingRow.evaluate(row => row.scrollIntoView({block:'center', behavior:'instant'}));
    const beforeOffset = await readingRow.evaluate(readingOffset);
    // Measure the old message nodes only. The new nodes are used for restoration.
    await retained.evaluateAll(nodes => {
      window.anchorProbes = 0;
      for (const row of nodes) {
        const measure = row.getBoundingClientRect.bind(row);
        row.getBoundingClientRect = () => { window.anchorProbes++; return measure(); };
      }
    });
    const firstItem = retained.first();
    const reaction = await context.request.put(origin + endpoint + '/' + beforeUpdate[0] +
      '/reactions/' + encodeURIComponent('🔥'), {headers: {Origin: origin}});
    assert.equal(reaction.status(),200);
    await firstItem.getByRole('button',{name:/🔥/}).waitFor({state:'attached'});
    assert.deepEqual(await retained.evaluateAll(nodes=>nodes.map(n=>n.dataset.id)), beforeUpdate,
      'realtime reaction discarded part of the retained history');
    report.anchorProbes = await page.evaluate(() => window.anchorProbes);
    assert(report.anchorProbes <= Math.ceil(Math.log2(beforeUpdate.length + 1)), 'scroll anchor scan exceeded the binary search bound');
    report.anchorShiftPx = Math.abs(await readingRow.evaluate(readingOffset) - beforeOffset);
    assert(report.anchorShiftPx <= 2, 'a reaction above the viewport moved the current reading position');
    await room.getByRole('button',{name:'Действия с чатом'}).click();
    await page.getByRole('dialog').getByRole('button',{name:'Поиск в чате',exact:true}).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('searchbox').fill(needle);
    const searchStart = performance.now();
    await dialog.getByRole('button',{name:'Найти',exact:true}).click();
    const match = dialog.locator('.chat-option').filter({hasText:needle});
    await match.waitFor();
    assert.equal(await match.count(),1);
    report.timings.searchToResultMs = Math.round(performance.now()-searchStart);
    const target = await visiblePage(()=>match.click(),'around');
    assert(target.rows.some(m=>m.seq===Number(needlePosition) && m.text===needle));
    await room.locator('.chat-anchor').getByText(needle, {exact:true}).waitFor();
    assert(await room.locator('.chat-anchor').evaluate(node=>{
      const target = node.getBoundingClientRect(), viewport = node.closest('.chat-transcript').getBoundingClientRect();
      return target.bottom > viewport.top && target.top < viewport.bottom;
    }), 'matched message is actually in view');
    report.timings.openResultMs = target.duration;
    await page.screenshot({path:path.join(out,'archived-result.png')});
    const startPrev = await visiblePage(()=>earlier.click(),'before');
    assert.equal(startPrev.rows.at(-1).seq,target.rows[0].seq-1);
    const startNext = await visiblePage(()=>later.click(),'after');
    assert.equal(startNext.rows[0].seq,target.rows.at(-1).seq+1);
    await sample('after-archived-result');
    const end = await visiblePage(()=>room.getByRole('button',{name:'К новым сообщениям',exact:true}).click(),null);
    assert.equal(end.rows.at(-1).seq,Number(count));
    await later.waitFor({state:'hidden'});
    await sample('returned-to-latest');
    assert(report.deliveries.every(cursor => cursor <= first.rows.at(-1).seq),
      'A jump or a distant search hit acknowledged the gap in delivery');
    assert.deepEqual(report.errors,[]);
    report.status='passed';
  } catch(error) {
    report.status='failed';
    report.error=error.message;
    if (page) report.visibleHistory = await page.locator('.chat-lines .chat-body').allTextContents();
    throw error;
  } finally {
    await browser.close();
    await fs.writeFile(path.join(out,'result.json'), JSON.stringify(report,null,2)+'\n');
  }
  console.log('History audit passed:', report.fixtureMessages, 'messages,', report.pageRequests.length, 'bounded pages.');
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});

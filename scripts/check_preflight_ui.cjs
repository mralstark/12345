/* Embedded in check_product_ui. All routes, participants and launch data are synthetic. */
const assert = require('node:assert/strict');

module.exports = async function check({page, context, settleMotion, goTab, origin}) {
  page.setDefaultTimeout(7500);
  const event = {id:25, date:'2099-12-01', time:'19:00', status:'planned', going:null,
    title:'Учебный вечер', location:'Аудитория', organizer_name:'Учебное отделение'};
  let reads = 0, writes = 0;
  const signals = [];
  page.on('request', request => {
    const signal = request.headers()['x-cabinet-signal'];
    if (signal) signals.push([request.method(), signal]);
  });
  await page.route('**/api/events/mine?*', route => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get('scope') === 'upcoming' && ++reads === 1) return route.abort('internetdisconnected');
    const id = query.get('event_id');
    return route.fulfill({json:{items:id && Number(id) !== event.id ? [] : [event], time_zone:'Europe/Moscow'}});
  });
  await page.route('**/api/events/25/rsvp', route => {
    writes++;
    assert.equal(route.request().method(),'PUT');
    event.going = route.request().postDataJSON().going;
    return route.abort('connectionreset'); // response lost *after* the save
  });
  const calls = () => page.evaluate(() => window.feedbackCalls);
  const close = async () => {
    await page.locator('#modalCloseX').click();
    await page.locator('#modal').waitFor({state:'detached'});
  };
  const checkDock = async () => {
    const buttons = page.locator('#tabs button.tab:visible');
    assert.equal(await buttons.count(),5);
    assert(await buttons.evaluateAll(items => items.every(item => {
      const icon = item.querySelector('.tab__icon')?.getBoundingClientRect();
      const r = item.getBoundingClientRect();
      return item.title && item.getAttribute('aria-label')?.startsWith(item.title) &&
        !item.querySelector('.tab__caption') && icon?.width >= 20 && r.width >= 44 && r.height >= 44 &&
        Math.abs(icon.x + icon.width / 2 - r.x - r.width / 2) < 1.5 &&
        Math.abs(icon.y + icon.height / 2 - r.y - r.height / 2) < 1.5;
    })), 'Each section needs a centered icon, accessible name and tooltip');
  };
  await checkDock();
  await page.setViewportSize({width:320,height:680});
  await page.evaluate(() => {document.documentElement.style.fontSize = '125%'; window.dispatchEvent(new Event('resize'));});
  await settleMotion();
  await checkDock();
  assert(await page.locator('#tabs [data-tab="tasks"]').isVisible());
  assert(await page.locator('#tabs [data-tab="myEvents"]').isVisible());
  await page.evaluate(() => {document.documentElement.style.fontSize = '';});
  await page.setViewportSize({width:390,height:940});
  await settleMotion();
  await context.setOffline(true);
  await page.locator('.connection-status').waitFor();
  await goTab('myEvents');
  await page.locator('#retrySection[data-network-retry]').waitFor();
  await context.setOffline(false);
  await page.locator('[data-my-event="25"]').waitFor();
  await settleMotion();
  assert.equal(reads, 2);
  assert((await calls()).includes('selection'));
  assert(signals.some(([method,signal]) => method === 'GET' && /^[1-9]\d*00\/ok$/.test(signal)));
  const row = page.locator('[data-my-event="25"]');
  if (context.browser().browserType().name() === 'chromium') {
    const cdp = await context.newCDPSession(page);
    const box = await row.boundingBox();
    await cdp.send('Input.dispatchTouchEvent', {
      type:'touchStart', touchPoints:[{x:box.x + box.width/2,y:box.y + box.height/2}],
    });
    try { await page.locator('.card-action-list').waitFor(); }
    finally { await cdp.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]}); }
    await cdp.detach();
    assert((await calls()).includes('light'));
  } else await row.press('Shift+F10');
  await page.getByRole('button',{name:'Показать в календаре'}).click();
  await page.waitForFunction(() => document.activeElement?.dataset.calDay === '2099-12-01');
  await goTab('tasks');
  const task = page.locator('#view [data-task]').first();
  await task.waitFor();
  await task.press('Shift+F10');
  await page.locator('.card-action-list').waitFor();
  await page.getByRole('button',{name:'Открыть',exact:true}).click();
  await page.locator('[data-task-card-status]').waitFor();
  await close();
  await page.goto(new URL('/?event=25', origin).href);
  await page.locator('#rsvpYes').waitFor();
  assert.equal(await page.locator('#modalTitle').innerText(),event.title);
  assert.equal(new URL(page.url()).searchParams.has('event'),false);
  assert.equal(writes,0);
  await checkDock();
  await page.locator('#rsvpYes').tap();
  await page.waitForFunction(() => window.feedbackCalls.includes('success'));
  assert.equal(event.going,true);
  await close();
  await goTab('profile');
  await page.locator('[data-display-setting="tactile"]').tap();
  const before = await calls();
  assert.equal(await page.locator('[data-display-setting="labels"]').count(),0);
  await checkDock();
  await page.locator('[data-display-setting="simple"]').tap();
  await goTab('home');
  await page.locator('#feedRecent').waitFor();
  assert.deepEqual(await calls(),before);
  const phrase = 'выпускники';
  const searches = [];
  await page.route('**/api/news/search?*', route => {
    const params = new URL(route.request().url()).searchParams;
    searches.push([params.get('query'),params.get('kind')]);
    const item = {id:105, content_kind:'post', text:'Текст\n'.repeat(8) + phrase + ' ' + 'строка '.repeat(60),
      byline:'Тест', created_at:'2026-11-28T10:00:00Z', search_excerpt:'Выпускники <тест>', photos:[], reactions:[]};
    return route.fulfill({json:{items:params.get('kind') === 'articles' ? [] : [item], has_more:false}});
  });
  await page.locator('[data-feed-filter="articles"]').click();
  await page.getByRole('button',{name:'Поиск по статьям'}).click();
  await page.locator('#feedQuery').fill(phrase);
  await page.getByRole('button',{name:'Искать во всех'}).click();
  await page.locator('#feedArchive .post__search-excerpt mark').waitFor();
  assert.equal(await page.locator('#feedArchive .post__search-excerpt').innerText(),'Выпускники <тест>');
  assert.deepEqual(searches.slice(-2),[[phrase,'articles'],[phrase,'all']]);
  assert.equal(await page.locator('#feedQuery').inputValue(), phrase);
  await page.goto(new URL('/?event=26',origin).href);
  await page.locator('[data-my-event="25"]').waitFor();
  await settleMotion();
  assert.equal(await page.locator('#modal').count(),0);
  await checkDock();
  await page.setViewportSize({width:1366,height:768});
  await settleMotion();
  await checkDock();
  assert(await page.evaluate(() => document.documentElement.classList.contains('lightweight-glass')));
  assert.equal(writes,1);
  // A failed ES module can remain rejected until navigation to a fresh document.
  await goTab('profile');
  await page.route('**/features/shop.js', route => route.fulfill({status:429,body:''}));
  await page.locator('[data-section-go="shop"]').click();
  await page.locator('#retryModule').waitFor();
  await page.unroute('**/features/shop.js');
  await Promise.all([page.waitForEvent('domcontentloaded'),page.locator('#retryModule').click()]);
  await page.locator('#feedRecent').waitFor();
  await goTab('profile');
  await page.locator('[data-section-go="shop"]').click();
  await page.locator('.shop-header').waitFor();
  assert.equal(writes,1);
  return {mode:'preflight',reads,writes,manualOnlyRsvp:true,selection:true,confirmedHaptic:true,
    recoversRead:true,keyboardActions:true,preferencesPersist:true,searchScope:true,moduleRetry:true};
};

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
    if (++reads === 1) return route.abort('internetdisconnected');
    return route.fulfill({json:{items:[event], time_zone:'Europe/Moscow'}});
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
  assert.equal(await page.locator('#tabs .tab__caption:visible').count(), 5);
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
  assert.equal(await page.locator('#tabs .tab__caption:visible').count(),0);
  await page.locator('#rsvpYes').tap();
  await page.waitForFunction(() => window.feedbackCalls.includes('success'));
  assert.equal(event.going,true);
  await close();
  await goTab('profile');
  await page.locator('[data-display-setting="tactile"]').tap();
  const before = await calls();
  await page.locator('[data-display-setting="labels"]').tap();
  await page.locator('[data-display-setting="simple"]').tap();
  await goTab('home');
  await page.locator('#feedRecent').waitFor();
  assert.deepEqual(await calls(),before);
  await page.goto(new URL('/?event=26',origin).href);
  await page.locator('[data-my-event="25"]').waitFor();
  await settleMotion();
  assert.equal(await page.locator('#modal').count(),0);
  assert.equal(await page.locator('#tabs .tab__caption:visible').count(),5);
  assert(await page.evaluate(() => document.documentElement.classList.contains('lightweight-glass')));
  assert.equal(writes,1);
  return {mode:'preflight',reads,writes,manualOnlyRsvp:true,selection:true,confirmedHaptic:true,
    recoversRead:true,keyboardActions:true,preferencesPersist:true};
};

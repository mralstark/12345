// Real chat and task screens on a synthetic, network-isolated origin.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {launchBrowser, openAccountAction, openSection, openWorkChooser} = require('./ui_test_runtime.cjs');

const root = path.resolve(__dirname, '../webapp');
const origin = 'http://127.0.0.1:8363';
const regions = [{id:1, name:'Учебный регион'}];

async function check(browser, role, start, box, expected, width, denied = false) {
  const context = await browser.newContext({viewport:{width,height:844},reducedMotion:'reduce'});
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const errors = [], boxes = [];
  page.on('pageerror', e => errors.push(e.message));
  const item = {id:34, title:'Подготовить программу', text:'Учебная задача',
    kind:'task', status:'new', effective_status:'new', status_label:'Новая', is_unread:false,
    from_name:'Автор', to_name:'Исполнитель', from_user_id:box === 'outbox' ? 1 : 2,
    to_user_id:box === 'inbox' ? 1 : 2};
  const room = {id:17, kind:'task', title:item.title, task:item, context_id:item.id,
    state:'active', can_write:true, unread:0, latest_seq:0, read_cursor:0, delivered_cursor:0};
  const former = role === 'participant';
  const own = role === 'coordinator';
  let lookups = 0;
  await context.route('**/*', route => {
    const url = new URL(route.request().url()), key = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (key.startsWith('/api/')) {
      let json = {};
      if (key === '/api/auth/options') json = {vk:false};
      else if (key === '/api/auth/browser/status') json = {authenticated:true};
      else if (key === '/api/me') json = {id:1,role,roles:[role],full_name:'Тестовый пользователь',
        regions:former ? [] : regions, editable_region_ids:[], counters:{}, is_supervisor:own,
        has_personal_cabinet:true, personal_status:'member', messenger_enabled:true};
      else if (key === '/api/news') json = {items:[],can_post:false,reaction_set:[]};
      else if (key === '/api/dashboard') json = {members:{total:0,by_status:[]},finance:{balance:0},
        birthdays:[],upcoming_events:[],counters:{}};
      else if (key === '/api/analytics/regions') json = {items:[],totals:{},period_label:'Декабрь'};
      else if (key === '/api/messenger/summary') json = {items:[],unread:0};
      else if (key === '/api/messenger/conversations') json = {items:url.searchParams.has('archived') ? [] : [room]};
      else if (key === '/api/tasks/entry/34') {
        lookups++;
        if (denied) return route.fulfill({status:404,json:{detail:'Задача недоступна'}});
        json = {item,box};
      } else if (key === '/api/tasks') {
        const personal = url.searchParams.get('personal') === 'true';
        boxes.push([url.searchParams.get('box'),url.searchParams.get('cabinet'),personal]);
        json = {items:[],has_inbox:personal,can_assign:!personal};
      }
      return route.fulfill({json});
    }
    const file = path.resolve(root, key === '/' ? 'index.html' : key.replace(/^\/static\//,''));
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return route.fulfill({status:404});
    return route.fulfill({path:file});
  });
  try {
    await page.goto(origin+'/?web=1');
    await page.locator('.feed-empty').waitFor();
    if (start !== 'personal') {
      await openAccountAction(page, 'management');
      await page.locator('#tabWork').waitFor();
      if (own && start === 'region') {
        await openWorkChooser(page);
        await page.locator('#modal [data-cabinet="region:1"]').click();
      }
    }
    await page.locator('body[data-cabinet-mode="'+start+'"]').waitFor();
    await openSection(page,'messenger');
    await page.locator('.chat-row[data-room="17"]').click();
    await page.getByRole('button',{name:'К задаче',exact:true}).click();
    const dialog = page.getByRole('dialog',{name:item.title,exact:true});
    if (denied) {
      await page.getByText('Задача недоступна',{exact:true}).first().waitFor();
      assert.equal(await dialog.count(),0);
      assert.deepEqual(boxes,[]);
    } else {
      await dialog.waitFor();
      const personal = expected === 'personal';
      assert.deepEqual(boxes,[[personal ? 'inbox' : 'outbox', personal ? null : 'management',personal]]);
      assert.equal(await dialog.locator('[data-status="review"]').count(),Number(box === 'inbox'));
      assert.equal(await dialog.locator('[data-status="delete"]').count(),Number(box === 'outbox'));
      await page.locator('#modalCloseX').click();
      assert.equal(await page.locator('#taskList [data-task="34"]').count(),former ? 0 : 1);
    }
    assert.equal(await page.locator('body').getAttribute('data-cabinet-mode'),expected);
    assert.equal(lookups,1);
    assert.deepEqual(errors,[]);
    console.log('PASS',role,start,box,expected,width,denied ? 'denied':'allowed');
  } finally { await context.close(); }
}

(async()=>{
  const browser = await launchBrowser(process.env.PRODUCT_BROWSER);
  try {
    await check(browser,'leader','region','inbox','personal',390);
    await check(browser,'leader','personal','outbox','region',390);
    await check(browser,'coordinator','region','outbox','own',1280);
    await check(browser,'coordinator','own','inbox','personal',1280);
    await check(browser,'participant','personal','outbox','personal',390);
    await check(browser,'leader','region','inbox','region',390,true);
  } finally { await browser.close(); }
})().catch(error=>{console.error(error.stack); process.exitCode=1;});

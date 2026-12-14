/* Run via python -m scripts.qa_cabinet_roles; the fixture provides short-lived synthetic cookies. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {performance} = require('node:perf_hooks');
const {launchBrowser, findAxe, openAccountAction, openSection, openBallCourse} = require('./ui_test_runtime.cjs');
const output = process.argv[2];
const origin = process.env.CABINET_QA_ORIGIN;
if (new URL(origin).hostname !== '127.0.0.1') throw Error('This runner requires a loopback test API');

async function ready(page) {
  await page.waitForFunction(()=>{ const view=document.querySelector('#view');
    return view && view.children.length>0 && view.getAttribute('aria-busy')!=='true' && !view.querySelector('.section-refresh,.section-skeleton,.loader'); });
}

async function checkSections(page, management) {
  await page.locator('#tabMore').click();
  const sheet = page.getByRole('dialog', {name:'Разделы', exact:true});
  await sheet.waitFor();
  assert.equal(await sheet.locator('[data-account-action="ball"]').count(),0);
  assert.equal(await sheet.getByText('Подготовка к балу',{exact:true}).count(),0);
  if (management) {
    const buttons = sheet.locator('button:not(#modalCloseX):visible');
    assert.deepEqual(await buttons.evaluateAll(nodes => nodes.map(n => n.dataset.accountAction)),
      ['personal','management','profile']);
    assert.deepEqual(await buttons.locator('.more-list__label').allTextContents(),
      ['Личный кабинет','Кабинет управления','Профиль']);
    assert.equal(await sheet.locator('input').count(),0);
  } else {
    assert.equal(await sheet.locator('[data-account-action="management"]').count(),0);
  }
  return sheet;
}

async function start(browser, account, width, scale=1) {
  const context = await browser.newContext({viewport:{width,height:844}, hasTouch:width<600,
    reducedMotion:'reduce', locale:'ru-RU', deviceScaleFactor:1});
  await context.addCookies([{name:account.name,value:account.value,url:origin,httpOnly:true,sameSite:'Strict'}]);
  await context.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort('blockedbyclient'));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const cdp=browser.browserType().name()==='chromium' ? await context.newCDPSession(page) : null;
  if(cdp) await cdp.send('Performance.enable');
  const started = performance.now();
  const [identity] = await Promise.all([page.waitForResponse(r=>r.url()===origin+'/api/me'),page.goto(origin)]);
  const me = await identity.json();
  assert.equal(me.id, account.id); assert.equal(me.role, account.role);
  await page.locator('#tabs .tab--active').waitFor();
  await ready(page);
  const firstMs = Math.round(performance.now()-started);
  const metrics=cdp ? (await cdp.send('Performance.getMetrics')).metrics : [];
  const jsMs=cdp ? Math.round((metrics.find(m=>m.name==='ScriptDuration')?.value || 0)*1000) : null;
  if (scale!==1) await page.evaluate(f=>{document.documentElement.style.fontSize=f+'%';},scale*100);
  await page.evaluate(()=>document.fonts.ready);
  return {context,page,errors,firstMs,jsMs,ball:me.ball,status:me.personal_status};
}

async function checkBallAccess(page, role, access, picture) {
  assert.equal(access?.can_view_course, true, role + ' has course access');
  assert.equal(access.invited, role === 'participant', 'Only one fixture received an event invitation');
  const [response] = await Promise.all([
    page.waitForResponse(item => item.url() === origin + '/api/ball/course'),
    openBallCourse(page),
  ]);
  assert.equal(response.status(), 200, role + ' can open the course');
  const tab = page.locator('[data-academy-section="ball"]');
  await page.locator('.ball-course [data-course-action="dance"]').first().waitFor();
  assert.equal(await tab.getAttribute('aria-pressed'),'true');
  assert.equal(await page.locator('[data-academy-section="preparation"], #prepContent').count(),0);
  if (!access.can_manage) assert.equal(await page.locator('[data-section-go="ballManage"]').count(),0);
  await picture(page, role + '-ball');
  return {invited:access.invited, canManage:access.can_manage, course:true};
}

async function checkProfileControls(page, picture) {
  const edit = page.locator('#pEdit');
  await edit.click();
  const visibility = page.locator('#pShowPhone');
  const original = await visibility.inputValue();
  await page.locator('#pWorkplace').focus();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForFunction(() => {
    const buttons = ['pCancel','pSave'].map(id => document.getElementById(id).getBoundingClientRect());
    const title = document.querySelector('.profile-edit-tools h1').getBoundingClientRect();
    return buttons.every(r => r.width >= 44 && r.height >= 44 && r.top >= 0 && r.bottom <= innerHeight)
      && Math.abs(title.left + title.width/2 - innerWidth/2) < 2;
  });
  await page.locator('#pCancel').focus();
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => {
    const save = document.querySelector('#pSave');
    const r = save.getBoundingClientRect();
    return document.activeElement === save && r.top >= 0 &&
      r.bottom <= document.querySelector('#tabs').getBoundingClientRect().top &&
      document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.closest('button') === save;
  });
  await picture(page, 'profile-save-focus');
  for (const value of [original === 'private' ? 'shared' : 'private', original]) {
    await visibility.selectOption(value);
    const saved = page.waitForResponse(r => r.url() === origin + '/api/profile/me' && r.request().method() === 'PATCH');
    await page.locator('#pSave').click();
    const response = await saved;
    assert.equal(response.status(),200);
    const change = response.request().postDataJSON();
    assert.equal(change.show_phone, value === 'shared');
    assert(Object.hasOwn(change.expected, 'phone') && Object.hasOwn(change.expected, 'show_phone'));
    await edit.click();
    assert.equal(await visibility.inputValue(), value);
  }
  await page.locator('#pCancel').click();
  await page.locator('[data-section-go="shop"]').click();
  await page.locator('#view[data-screen="shop"] .ozon-grid').waitFor();
  const shopReads = () => performance.getEntriesByType('resource').filter(
    entry => new URL(entry.name).pathname === '/api/shop').length;
  const reads = await page.evaluate(shopReads);
  const previews = page.locator('#view .ozon-grid img[src$="-catalog-v1.webp"]');
  await previews.first().waitFor();
  assert.equal(await previews.count(), 3);
  await previews.evaluateAll(images => Promise.all(images.map(image => image.decode())));
  await page.locator('[data-shop-filter="physical"]').click();
  await page.locator('[data-token-photos]').first().waitFor();
  assert.equal(await page.evaluate(shopReads), reads, 'Filtering an open catalogue reuses its existing result');
  const cover = page.locator('[data-token-photos]').first();
  if (await cover.isVisible()) {
    await cover.click();
    await page.locator('.viewer').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.viewer').waitFor({state:'detached'});
  }
  const rubles = page.locator('#view [data-shop-tab="rubles"]');
  await rubles.focus();
  await page.keyboard.press('Enter');
  const product = page.locator('button[data-merch]').first();
  await product.waitFor();
  assert(await rubles.evaluate(button => button === document.activeElement));
  await product.focus();
  await page.keyboard.press('Enter');
  await page.locator('#merchOpen').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#merchOpen').waitFor({state:'detached'});
  assert(await product.evaluate(button => button === document.activeElement));
  return {saveAboveDock:true, privacyRoundTrip:true, shop:true, productKeyboard:true};
}

async function checkReminders(page, picture) {
  const endpoint = origin + '/api/me/notifications';
  const open = page.locator('#profileReminders');
  const dialog = page.getByRole('dialog', {name:'Напоминания в Telegram'});
    const event = dialog.getByRole('switch', {name:'Напомнить о встрече'});
  const tasks = dialog.getByRole('switch', {name:'Сроки и просрочки задач'});
  const request = method => page.waitForResponse(item =>
    item.url() === endpoint && item.request().method() === method);
  const load = async () => {
    const [response] = await Promise.all([request('GET'), open.click()]);
    assert.equal(response.status(), 200);
    await event.waitFor();
    assert.equal(await dialog.getByRole('switch').count(), 2);
    assert.equal(await tasks.getAttribute('aria-checked'), 'true');
  };
  const close = async () => {
    await dialog.getByRole('button', {name:'Закрыть', exact:true}).click();
    await dialog.waitFor({state:'hidden'});
  };
  const toggle = async enabled => {
    const [response] = await Promise.all([request('PATCH'), event.click()]);
    assert.equal(response.status(), 200);
    assert.deepEqual(response.request().postDataJSON(), {category:'events', enabled});
    await dialog.locator('[data-reminder="events"][aria-checked="' + enabled + '"]').waitFor();
  };
  await load();
  assert.equal(await event.getAttribute('aria-checked'), 'true');
  // Repeat a prior choice quickly enough to catch stale mutation responses.
  await toggle(false);
  await toggle(true);
  await toggle(false);
  await close();
  await load();
  assert.equal(await event.getAttribute('aria-checked'), 'false');
  await picture(page, 'participant-reminders');
  await toggle(true);
  await close();
  return {persisted:true, independent:true, rapidToggle:true};
}

async function checkDocumentRetry(page) {
  const endpoint = origin + '/api/documents';
  const [listing] = await Promise.all([
    page.waitForResponse(item => item.url().startsWith(endpoint + '?') && item.request().method() === 'GET'),
    openSection(page, 'documents'),
  ]);
  await page.getByRole('button', {name:'Загрузить документ', exact:true}).click();
  const dialog = page.getByRole('dialog', {name:'Загрузка документа'});
  const title = 'Документ после обрыва связи';
  const payload = Buffer.from('Учебный документ для проверки повтора');
  await dialog.locator('#docTitle').fill(title);
  await dialog.locator('#docFile').setInputFiles({name:'retry.txt', mimeType:'text/plain', buffer:payload});

  const submit = dialog.getByRole('button', {name:'Загрузить', exact:true});
  const waitUpload = () => page.waitForResponse(item => item.url() === endpoint && item.request().method() === 'POST');
  const [failed] = await Promise.all([waitUpload(), submit.click()]);
  assert.equal(failed.status(), 503);
  await dialog.locator('.action-error').waitFor();
  const firstKey = failed.request().headers()['idempotency-key'];
  assert.ok(firstKey, 'The first local request carried its upload key');
  assert.equal(await dialog.locator('#docTitle').inputValue(), title);
  const persisted = await page.request.get(listing.url());
  assert.equal(persisted.status(), 200);
  const [first, ...duplicates] = (await persisted.json()).items.filter(item => item.title === title);
  assert.ok(first && !duplicates.length);
  const [response] = await Promise.all([waitUpload(), submit.click()]);
  assert.equal(response.status(), 200);
  assert.equal(response.request().headers()['idempotency-key'], firstKey);
  const document = await response.json();
  assert.equal(document.id, first.id);
  await dialog.waitFor({state:'hidden'});

  const displayed = page.locator('#documentRows').getByText(title, {exact:true});
  await displayed.waitFor();
  assert.equal(await displayed.count(), 1);
  const download = await page.request.get(new URL(document.download_url, origin).href);
  assert.equal(download.status(), 200);
  assert.deepEqual(await download.body(), payload);
  return {sameDocument:true, oneRow:true, downloadIntact:true};
}

async function checkGallery(page, picture) {
  await page.goto(origin + '/audit/components');
  const selectTheme = page.getByLabel('Тема', {exact:true});
  await selectTheme.selectOption('system');
  await page.emulateMedia({colorScheme:'light'});
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.emulateMedia({colorScheme:'dark'});
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  const listState = page.getByLabel('Состояние списка');
  const assigned = page.getByRole('button', {name:'Я поручил'});
  await assigned.click();
  assert.equal(await assigned.getAttribute('aria-pressed'), 'true');
  await page.getByRole('cell', {name:'Подготовить протокол'}).waitFor();
  await page.getByLabel('Только незавершённые').check();
  await page.getByText('Нет поручений с выбранными фильтрами.').waitFor();
  await page.getByLabel('Только незавершённые').uncheck();
  await listState.selectOption('error');
  await page.getByRole('button', {name:'Повторить загрузку'}).click();
  assert.equal(await page.locator('#task-list').getAttribute('aria-busy'), 'true');
  await page.getByRole('table', {name:'Поручения'}).waitFor();
  await page.getByRole('button', {name:'Мне', exact:true}).click();
  await page.getByLabel('Дата встречи').fill('2026-12-06');
  await page.getByText('6 декабря · Встреч нет', {exact:true}).waitFor();
  await page.getByRole('button', {name:'Вернуть на доработку'}).click();
  assert.equal(await page.getByRole('alert').innerText(), 'Укажите, что исполнителю нужно исправить.');
  const reason = page.getByLabel('Что исправить');
  assert.equal(await reason.getAttribute('aria-invalid'), 'true');
  assert.equal(await reason.evaluate(el => el === document.activeElement), true);
  await reason.fill('Добавьте дату встречи');
  await page.getByRole('button', {name:'Вернуть на доработку'}).click();
  await page.getByText('Учебная задача возвращена на доработку.').waitFor();

  const tab = name => page.getByRole('tab', {name});
  await tab('Работа').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await tab('Разговор').getAttribute('aria-selected'), 'true');
  const send = page.getByRole('button', {name:'Отправить', exact:true});
  assert.equal(await send.isDisabled(), true);
  const menu = page.getByText('Действия с разговором', {exact:true});
  await menu.click();
  await page.getByRole('button', {name:'Отметить прочитанным'}).click();
  await page.getByText('Разговор отмечен прочитанным.').waitFor();
  const attach = page.getByRole('button', {name:'Вложение', exact:true});
  await attach.click();
  await page.getByRole('dialog', {name:'Вложение'}).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#attachment:focus').waitFor();
  await attach.click();
  await page.getByLabel('Файл', {exact:true}).setInputFiles({name:'Программа.txt',mimeType:'text/plain',buffer:Buffer.from('Пример')});
  await page.getByRole('button', {name:'Прикрепить'}).click();
  await page.getByText('Прикреплено: Программа.txt').waitFor();
  await page.getByLabel('Текст сообщения').fill('Предлагаю обсудить программу.');
  await send.click();
  await page.getByRole('list', {name:'Сообщения'}).getByText(/Предлагаю обсудить программу.*Вложение: Программа.txt/s).waitFor();
  assert.equal(await send.isDisabled(), true);
  await page.getByLabel('Текст сообщения').fill('Черновик');
  await page.getByRole('button', {name:'Очистить черновик'}).click();
  assert.equal(await page.getByLabel('Текст сообщения').inputValue(), '');

  const auditUrl = origin + '/audit-fixtures/axe.js';
  await page.route(auditUrl, route => route.fulfill({path:findAxe(), contentType:'text/javascript'}), {times:1});
  await page.addScriptTag({url:auditUrl});
  const checks = [];
  for (const width of [320, 390, 1280]) {
    const theme = width === 390 ? 'dark' : 'light';
    await selectTheme.selectOption(theme);
    await page.setViewportSize({width,height:844});
    for (const [section, label] of [['work','Работа'], ['chat','Разговор']]) {
      await tab(label).click();
      await page.evaluate(() => window.scrollTo(0, 0));
      if (section === 'work') {
        const overflowingCells = await page.getByRole('table').locator('th:visible, td:visible')
          .evaluateAll(cells => cells.filter(cell => cell.scrollWidth > cell.clientWidth + 1).map(cell => cell.textContent));
        assert.deepEqual(overflowingCells, [], 'gallery table ' + width);
      }
      const violations = await page.evaluate(async () =>
        (await axe.run(document, {runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa']}}))
          .violations.map(v => ({id:v.id, nodes:v.nodes.map(n => n.target)})));
      assert.deepEqual(violations, [], 'gallery ' + section + ' ' + width);
      const name = section === 'work' ? 'components-' + theme + '-' + width : 'components-chat-' + theme + '-' + width;
      await picture(page,name,true);
      checks.push({width,theme,section,violations});
    }
  }
  return checks;
}

async function main() {
  const chunks=[];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const accounts=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const browser = await launchBrowser(process.env.PRODUCT_BROWSER || 'chromium');
  const results={revision:process.env.CABINET_QA_REVISION,browser:browser.version(),roles:[],samples:[]};
  async function picture(page,name,fullPage=false) {
    const overflow = await page.evaluate(()=>document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow<=1,name+' horizontal overflow '+overflow);
    await page.screenshot({path:path.join(output,name+'.png'),animations:'disabled',fullPage});
  }
  try {
    for(let i=0;i<3;i++) {
      const {context,page,firstMs,errors,jsMs}=await start(browser,accounts.participant,390);
      try {
        await page.getByRole('button',{name:'Поиск по всем публикациям'}).click();
        const from=performance.now();
        await page.getByRole('searchbox',{name:'Поиск по ленте'}).fill('секретаря');
        await page.locator('#feedArchive button').filter({hasText:'Как вести протокол встречи'}).first().waitFor();
        const searchMs=Math.round(performance.now()-from);
        const timing=await page.evaluate(()=>{const entries=performance.getEntriesByType('resource').filter(x=>new URL(x.name).pathname.endsWith('.js'));
          return {scriptRequests:entries.length,scriptTransferBytes:entries.reduce((a,x)=>a+x.transferSize,0)};});
        results.samples.push({firstMs,jsMs,searchMs,...timing}); assert.deepEqual(errors,[]);
      } finally {await context.close();}
    }
    if (!process.argv.includes('--measure-only')) {
      for(const [role,account] of Object.entries(accounts)) {
        const {context,page,errors,ball,status}=await start(browser,account,role==='superuser'?1280:role==='corporant'?320:390,role==='corporant'?1.25:1);
        try {
          await picture(page,role+'-entry');
          const management = ['leader','federal','coordinator','cell-leader','superuser'].includes(role);
          const personal = page.locator('body[data-cabinet-mode="personal"]');
          await personal.waitFor();
          assert.equal(status,role==='corporant'?'activist':role==='alumni'?'alumni':'member');
          if (role !== 'corporant') {
            assert.deepEqual(await page.locator('#tabs [data-tab]:visible').evaluateAll(nodes=>nodes.map(n=>n.dataset.tab)),
              ['home','messenger','tasks','myEvents','character']);
            assert.deepEqual(await page.locator('[data-work-queue]:visible').evaluateAll(nodes=>nodes.map(n=>n.dataset.workQueue)),
              ['tasks','myEvents']);
          } else {
            assert.equal(await page.locator('[data-work-queue="tasks"]').count(),0);
          }
          const personalMenu = await checkSections(page,management);
          await picture(page,role+'-contexts');
          await personalMenu.locator('#modalCloseX').click();
          await personalMenu.waitFor({state:'hidden'});
          if(role==='participant') {
            const resources = await page.evaluate(() => performance.getEntriesByType('resource').map(e => new URL(e.name).pathname));
            assert.equal(resources.filter(p => p === '/static/workspace.css').length,1);
            assert(!resources.some(p => /\/features\/(management|reports|regions|finance|cells)\.js$/.test(p)),
              'The personal feed must not require the management module graph');
            await openSection(page,'tasks');
            await page.getByText('Подготовить вопросы к встрече',{exact:true}).click();
            await page.getByRole('button',{name:'Взять в работу'}).waitFor();
            await picture(page,'participant-task');
            await page.getByRole('button',{name:'Закрыть',exact:true}).last().click();
            await openSection(page,'character');
            const book=page.getByRole('button',{name:/Как подготовиться к встрече.*Скачать PDF/});
            await book.waitFor();
            const file=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/downloads/prepare');
            await book.click();
            assert.equal((await file).status(),200);
            const signed=await page.getByRole('link',{name:'Скачать файл'}).getAttribute('href');
            const pdf=await context.request.get(signed);
            assert.equal(pdf.status(),200); assert.equal((await pdf.body()).subarray(0,5).toString(),'%PDF-');
            await page.getByRole('button',{name:'Вернуться',exact:true}).click();
            await openSection(page,'profile');
            await page.getByRole('button',{name:'Изменить профиль'}).waitFor();
            await picture(page,'participant-profile');
            results.reminders = await checkReminders(page, picture);
            results.profile = await checkProfileControls(page, picture);
          } else if (management) {
            const switched=performance.now();
            await openAccountAction(page,'management');
            const mode = ['leader','cell-leader'].includes(role) ? 'region' : 'own';
            await page.locator('body[data-cabinet-mode="' + mode + '"] #tabWork').waitFor();
            await ready(page);
            (results.switchMs ||= {})[role]=Math.round(performance.now()-switched);
            await picture(page,role+'-work');
            if (role === 'leader' && process.env.CABINET_QA_DOCUMENT_RETRY === '1') {
              results.documentRetry = await checkDocumentRetry(page);
            }
          }
          if (process.argv.includes('--ball')) {
            (results.ball ||= {})[role] = await checkBallAccess(page, role, ball, picture);
          }
          if (management) {
            const workMenu = await checkSections(page,true);
            await workMenu.locator('[data-account-action="profile"]').click();
            await personal.locator('#pEdit').waitFor();
            await picture(page,role+'-profile');
            await openAccountAction(page,'management');
            await page.locator('#tabWork').waitFor();
            await openAccountAction(page,'personal');
            await personal.locator('#view[data-screen="home"]').waitFor();
            assert.equal(await page.locator('#tabWork').count(),0);
          }
          if (role === 'corporant') results.gallery = await checkGallery(page, picture);
          assert.deepEqual(errors,[],role+' JS errors');
          results.roles.push({fixture:role,baseRole:account.role,passed:true});
        } finally {await context.close();}
      }
    }
    results.status='passed';
  }catch(e){results.status='failed';results.error=e.message;throw e;}
  finally {await browser.close();await fs.writeFile(path.join(output,'cabinet-results.json'),JSON.stringify(results,null,2));}
  console.log(results.status,results.roles.length,'roles',JSON.stringify(results.samples));
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});

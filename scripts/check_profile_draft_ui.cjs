/* Mobile profile editing through the real frontend with local, synthetic responses. */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchBrowser, openAccountAction } = require('./ui_test_runtime.cjs');

const root = path.resolve(__dirname, '../webapp');
const output = path.resolve(process.argv[2] || path.join(__dirname, '../test-artifacts/profile-draft'));
const origin = 'http://127.0.0.1:8364';
const draftFaculty = 'Факультет экспериментальной лингвистики и переводоведения';
const initialFaculty = 'Тестовый факультет';
const peerWorkplace = 'Новое место работы из другой вкладки';
const types = {'.html':'text/html; charset=utf-8','.js':'application/javascript','.css':'text/css','.woff2':'font/woff2','.webp':'image/webp','.png':'image/png'};
fs.mkdirSync(output, {recursive:true});

async function check(browser, host) {
  const context = await browser.newContext({viewport:{width:320,height:680}, isMobile:true, hasTouch:true, reducedMotion:'reduce'});
  const profile = {id:25,full_name:'Тестовая Александра', region_id:1, region_name:'Тестовое отделение', faculty:initialFaculty,
    telegram_username:'@example_test', university_id:10, university_name:'Тестовый университет', course:2, workplace:'Исходное место работы'};
  const me = {id:101, full_name:profile.full_name, role:'participant', roles:['participant'], role_label:'Участник',
    has_personal_cabinet:true, personal_status_label:'Академист', regions:[], counters:{}};
  const writes = [], errors = [], external = [], checks = [];
  let holdPatch = null;
  const record = (name, passed, observed) => checks.push({name, passed:Boolean(passed), observed});
  if (host === 'telegram') await context.addInitScript(() => {
    window.Telegram = {WebApp:{initData:'synthetic', ready(){}, expand(){}, onEvent(){}, isVersionAtLeast(){return true;},
      BackButton:{isVisible:false, show(){this.isVisible=true;}, hide(){this.isVisible=false;}, onClick(cb){this.press=cb;}}}};
  });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { external.push(url.origin); return route.abort(); }
    if (url.pathname === '/api/me') return route.fulfill({json:me});
    if (url.pathname === '/api/auth/browser/status') return route.fulfill({json:{authenticated:true}});
    if (url.pathname === '/api/profile/me') {
      if (route.request().method() === 'PATCH') {
        const change = route.request().postDataJSON(); writes.push(change);
        if (holdPatch && !await holdPatch) return route.abort('failed');
        const {expected,...updates} = change;
        if (expected && Object.entries(expected).some(([key,value]) => value !== (profile[key] ?? null) && updates[key] !== profile[key]))
          return route.fulfill({status:409,json:{detail:'Профиль уже изменился. Сверьте сохранённое значение со своим'}});
        Object.assign(profile,updates);
      }
      return route.fulfill({json:{...profile, education:[{label:'Факультет',value:profile.faculty}]}});
    }
    if (url.pathname === '/api/news') return route.fulfill({json:{items:[],can_post:false,reaction_set:[]}});
    if (url.pathname.startsWith('/api/')) return route.fulfill({json:{}});
    const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/static\//,'');
    const file = path.resolve(root,relative);
    if (!file.startsWith(root+path.sep) || !fs.existsSync(file)) return route.fulfill({status:404});
    return route.fulfill({contentType:types[path.extname(file)] || 'application/octet-stream',body:fs.readFileSync(file)});
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', e => errors.push(e.message));
  const edit = page.locator('#pEdit'), faculty = page.locator('#pFaculty'), save = page.locator('#pSave');
  const go = tab => tab === 'profile' ? openAccountAction(page, 'profile') : page.locator('#tabs [data-tab="' + tab + '"]').click();
  const shot = name => page.screenshot({path:path.join(output,host+'-'+name+'.png')});
  async function tap(control) {
    // Scroll as a touch user does before tapping, clear of the fixed bottom navigation.
    await control.evaluate(node => node.scrollIntoView({block:'center',behavior:'instant'}));
    await control.click();
  }
  try {
    await page.goto(origin);
    await go('profile');
    await edit.click();
    await page.addStyleTag({content:'.field input,.field select,.field label,.btn { font-size:20px !important; }'});
    await page.setViewportSize({width:320,height:380});
    await faculty.fill(draftFaculty);
    await faculty.scrollIntoViewIfNeeded();
    const layout = await faculty.boundingBox();
    record('Поле доступно при высоте 380 и крупном тексте', layout.x>=0 && layout.x+layout.width<=321 && layout.y>=0 && layout.y+layout.height<=381, layout);
    await shot('keyboard');
    if (host === 'telegram') await page.evaluate(() => window.Telegram.WebApp.BackButton.press());
    else await page.goBack();
    await edit.waitFor();
    await edit.click();
    const afterBack = await faculty.inputValue();
    record('Назад сохраняет введённый факультет', afterBack === draftFaculty, afterBack);
    await page.getByRole('button',{name:'Отмена',exact:true}).click();
    await page.locator('#modal,#pEdit').first().waitFor();
    const asked = await page.locator('#modal').isVisible();
    await shot('cancel');
    if (asked) {
      const keep = page.getByRole('button',{name:'Продолжить редактирование',exact:true});
      const layout = await keep.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return {size:getComputedStyle(node).fontSize, width:rect.width, left:rect.left, right:rect.right,
          scrollWidth:node.scrollWidth, clientWidth:node.clientWidth};
      });
      record('Подпись кнопки продолжения помещается при крупном тексте', layout.size==='20px' && layout.left>=0 && layout.right<=320 && layout.scrollWidth<=layout.clientWidth+1, layout);
      await keep.click();
    } else await edit.click();
    const afterCancel = await faculty.inputValue();
    record('Случайная отмена позволяет продолжить ввод', asked && afterCancel === draftFaculty, {asked,afterCancel});
    await faculty.fill(draftFaculty);
    let release;
    holdPatch = new Promise(resolve => { release = resolve; });
    const sending = page.waitForRequest(req => req.method()==='PATCH');
    await save.click(); await sending;
    await go('home'); await page.locator('.feed-empty').waitFor();
    const failed = page.waitForEvent('requestfailed',{predicate:req=>req.method()==='PATCH'});
    release(false); holdPatch = null; await failed;
    await page.evaluate(() => new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const unrelatedAlert = await page.locator('.toast,[role="alert"]').allTextContents();
    record('Поздняя ошибка профиля не появляется в ленте', unrelatedAlert.length===0, unrelatedAlert);
    await go('profile'); await faculty.waitFor();
    const returned = await faculty.inputValue(), failure = await page.locator('#view [role="alert"]').allTextContents();
    record('В форме после сбоя видны черновик и ошибка', returned===draftFaculty && failure.length>0, {returned,failure});
    await page.waitForFunction(() => {
      const alert = document.querySelector('.profile-form .action-error')?.getBoundingClientRect();
      const actions = document.querySelector('.profile-edit-tools')?.getBoundingClientRect();
      return alert && actions && alert.top >= 0 && alert.bottom <= actions.top && actions.bottom < innerHeight;
    });
    await save.evaluate(node => node.scrollIntoView({block:'center'})); await shot('retry');
    profile.workplace = peerWorkplace;
    await save.click(); await edit.waitFor();
    record('Повтор сохраняет факультет и стороннюю правку места работы',
      writes.length===2 && profile.faculty===draftFaculty && profile.workplace===peerWorkplace, {writes,faculty:profile.faculty,workplace:profile.workplace});
    await edit.click(); await faculty.fill('Временная правка');
    await page.locator('#pCancel').click(); await page.locator('#modal,#pEdit').first().waitFor();
    if (await page.locator('#confirmYes').isVisible()) await page.locator('#confirmYes').click();
    await edit.click();
    record('Подтверждённая отмена очищает черновик', (await faculty.inputValue())===draftFaculty && writes.length===2,
      await faculty.inputValue());
    await page.locator('#pCancel').click(); await edit.waitFor();
    record('Чистая форма закрывается сразу', !await page.locator('#modal').isVisible());
    await page.setViewportSize({width:320,height:680}); // Close the keyboard before continuing in two tabs.
    await edit.click();
    await faculty.fill('Мой вариант');
    const peer = await context.newPage();
    await peer.goto(origin);
    await openAccountAction(peer, 'profile');
    const peerEdit = peer.locator('#pEdit');
    await peerEdit.click();
    await peer.locator('#pFaculty').fill('Из второй вкладки');
    await peer.locator('#pSave').click();
    await peerEdit.waitFor();
    const conflict = page.waitForResponse(r=>r.request().method()==='PATCH' && r.status()===409);
    await save.click(); await conflict;
    const choices = page.locator('[data-profile-conflict="pFaculty"]');
    await choices.waitFor();
    await choices.scrollIntoViewIfNeeded();
    await shot('conflict');
    record('После 409 видны оба варианта, сервер сохранил правку второй вкладки',
      await faculty.inputValue()==='Мой вариант' && (await choices.textContent()).includes('Из второй вкладки') &&
        await save.isDisabled() && profile.faculty==='Из второй вкладки', {field:await faculty.inputValue(),server:profile.faculty});
    await page.reload(); await go('profile'); await tap(edit); await choices.waitFor();
    await tap(choices.getByRole('button',{name:'Оставить мой вариант'})); await tap(save); await edit.waitFor();
    record('Явный выбор сохранил мой вариант после перезагрузки', profile.faculty==='Мой вариант', writes.at(-1));
    await tap(edit); await faculty.fill('Ещё один черновик');
    await tap(peerEdit); await peer.locator('#pFaculty').fill('Окончательный вариант');
    await tap(peer.locator('#pSave')); await peerEdit.waitFor();
    await tap(save); await choices.waitFor();
    const writesBeforeChoice = writes.length;
    await tap(choices.getByRole('button',{name:'Взять сохранённое'})); await tap(save); await edit.waitFor();
    record('Можно принять сохранённое значение без новой записи', profile.faculty==='Окончательный вариант' && writesBeforeChoice===writes.length);
    await peer.close();
    record('Внешние запросы и ошибки JavaScript', !errors.length && !external.length, {errors,external});
  } catch (error) {
    record('Завершение маршрута', false, error.message);
    await shot('interrupted');
  } finally { await context.close(); }
  return {host,checks};
}

(async () => {
  const browser = await launchBrowser();
  try {
    const results=[];
    for (const host of ['browser','telegram']) results.push(await check(browser,host));
    fs.writeFileSync(path.join(output,'observations.json'),JSON.stringify(results,null,2));
    for (const item of results) for (const row of item.checks) console.log(item.host,row.passed ? 'PASS' : 'FAIL',row.name);
    assert(results.every(item=>item.checks.every(row=>row.passed)), 'Profile checks failed. See observations.json');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error.message);process.exitCode=1;});

/* Run via python -m scripts.qa_cabinet_roles; the fixture provides short-lived synthetic cookies. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {performance} = require('node:perf_hooks');
const {launchBrowser} = require('./ui_test_runtime.cjs');
const output = process.argv[2];
const origin = process.env.CABINET_QA_ORIGIN;
if (new URL(origin).hostname !== '127.0.0.1') throw Error('This runner requires a loopback test API');

async function ready(page) {
  await page.waitForFunction(()=>{ const view=document.querySelector('#view');
    return view && view.children.length>0 && view.getAttribute('aria-busy')!=='true' && !view.querySelector('.section-refresh,.section-skeleton,.loader'); });
}

async function destination(page, id, label) {
  const button = page.locator('#tabs button[data-tab="' + id + '"]');
  if (await button.isVisible()) return button.click();
  await page.locator('#tabMore').click();
  await page.getByRole('dialog').getByRole('button', {name:new RegExp(label)}).first().click();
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
  return {context,page,errors,firstMs,jsMs};
}

async function main() {
  const chunks=[];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const accounts=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const browser = await launchBrowser(process.env.PRODUCT_BROWSER || 'chromium');
  const results={revision:process.env.CABINET_QA_REVISION,browser:browser.version(),roles:[],samples:[]};
  async function picture(page,name) {
    const overflow = await page.evaluate(()=>document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow<=1,name+' horizontal overflow '+overflow);
    await page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'});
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
        const {context,page,errors}=await start(browser,account,role==='superuser'?1280:role==='corporant'?320:390,role==='corporant'?1.25:1);
        try {
          await picture(page,role+'-entry');
          if(role==='participant') {
            await destination(page,'tasks','Задачи');
            await page.getByText('Подготовить вопросы к встрече',{exact:true}).click();
            await page.getByRole('button',{name:'Взять в работу'}).waitFor();
            await picture(page,'participant-task');
            await page.getByRole('button',{name:'Закрыть',exact:true}).last().click();
            await destination(page,'character','Академия');
            await page.getByRole('button',{name:'Как подготовиться к встрече',exact:true}).waitFor();
            const file=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/downloads/prepare');
            await page.getByRole('button',{name:/Скачать PDF/}).click();
            assert.equal((await file).status(),200);
            const signed=await page.getByRole('link',{name:'Скачать файл'}).getAttribute('href');
            const pdf=await context.request.get(signed);
            assert.equal(pdf.status(),200); assert.equal((await pdf.body()).subarray(0,5).toString(),'%PDF-');
            await page.getByRole('button',{name:'Вернуться',exact:true}).click();
            await destination(page,'profile','Профиль');
            await page.getByRole('button',{name:'Изменить профиль'}).waitFor();
            await picture(page,'participant-profile');
          } else if(['leader','federal','coordinator','cell-leader','superuser'].includes(role)){
            await page.locator('#cabinetSwitch').click();
            const sheet=page.getByRole('dialog'); await sheet.waitFor();
            assert.ok(await sheet.locator('[data-cabinet]').count()>=2);
            await picture(page,role+'-contexts');
            const org=sheet.locator('[data-cabinet]').filter({hasText:/Москва|Управлен|ячейк/i}).first();
            const switched=performance.now();
            await org.click();
            await sheet.waitFor({state:'hidden'});
            await ready(page);
            (results.switchMs ||= {})[role]=Math.round(performance.now()-switched);
            await picture(page,role+'-work');
          }
          if(role==='corporant') {
            await page.goto(origin+'/audit/components');
            await page.locator('#theme').selectOption('light');
            await page.getByRole('button',{name:'Я поручил'}).click();
            assert.equal(await page.getByRole('button',{name:'Я поручил'}).getAttribute('aria-pressed'),'true');
            await page.getByRole('button',{name:'Вернуть на доработку'}).click();
            assert.equal(await page.locator('#reason').evaluate(el=>el.validity.valueMissing),true);
            await page.locator('#attachment').click();
            await page.getByRole('dialog').waitFor();
            await page.keyboard.press('Escape');
            assert.equal(await page.locator('#attachment').evaluate(el=>document.activeElement===el),true);
            await picture(page,'components-light-320');
          }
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

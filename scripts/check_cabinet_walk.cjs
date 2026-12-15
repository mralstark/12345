// Run via python -m scripts.qa_cabinet_roles --walk mobile|desktop.
// The temporary API and accounts must come from the isolated role fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {launchBrowser, openAccountAction, openSection, openWorkChooser} = require('./ui_test_runtime.cjs');
const [output, device] = process.argv.slice(2);
const origin = process.env.CABINET_QA_ORIGIN;
assert.equal(new URL(origin).hostname, '127.0.0.1');
assert(['mobile', 'desktop'].includes(device));
const mobile = device === 'mobile';
const press = mobile ? 'tap' : 'click';
const result = {revision:process.env.CABINET_QA_REVISION, device, sessions:[], failures:[]};
const save = () => fs.writeFile(path.join(output, 'walk.json'), JSON.stringify(result,null,2));

async function walk(browser, role, account) {
  const width = mobile ? (role === 'corporant' || role === 'cell-leader' ? 320 : 390) : 1366;
  const context = await browser.newContext({
    viewport:{width,height:mobile ? 844 : 860}, locale:'ru-RU', reducedMotion:'reduce',
    hasTouch:mobile, isMobile:mobile, colorScheme:'dark',
  });
  const session = {role,width,screens:[],errors:[]};
  result.sessions.push(session);
  const page = await context.newPage();
  page.setDefaultTimeout(10500);
  let current = 'entry';
  const visit = async (label, screen, photo=false) => {
    current=label;
    const view=page.locator('#view[data-screen="'+screen+'"]:not([aria-busy="true"])');
    await view.waitFor();
    await view.locator('.section-skeleton, .section-refresh, .loader, [aria-busy="true"]').first().waitFor({state:'hidden'});
    if (screen==='messenger') await view.locator('.chat-list').waitFor();
    if (screen==='character') await view.locator('#academyContent:not([aria-busy="true"])').waitFor();
    await page.evaluate(async () => {await document.fonts.ready; await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
    const measured = await page.evaluate(() => {
      const bad = [...document.querySelectorAll('#tabs button.tab')].some(b => {
        const r=b.getBoundingClientRect();
        return r.width && (r.left < -1 || r.right > innerWidth+1 || r.top < -1 || r.bottom > innerHeight+1);
      });
      const active = document.querySelectorAll('#tabs .tab--active');
      return {overflow:document.documentElement.scrollWidth-innerWidth,
        badDock:bad || active.length!==1 || active[0].getAttribute('aria-current')!=='page',
        failed:!!document.querySelector('#view #retrySection, #view #academyRetry, #view #ballModuleRetry')};
    });
    session.screens.push(label);
    if (photo || measured.overflow>1 || measured.badDock || measured.failed) {
      await page.screenshot({path:path.join(output,role+'-'+label+'.png'),animations:'disabled'});
    }
    if (measured.overflow>1 || measured.badDock || measured.failed) session.errors.push({label,...measured});
  };
  const sections = async (mode,work) => {
    const ids = await page.locator('#tabs [data-tab]').evaluateAll(nodes=>nodes.map(n=>n.dataset.tab));
    await page.locator(work?'#tabWork':'#tabMore')[press]();
    const sheet=page.locator('#modal');
    await sheet.waitFor();
    assert.equal(await sheet.locator('[data-account-action=ball]').count(),0);
    const extra=await sheet.locator('[data-more]:visible').evaluateAll(nodes=>nodes.map(n=>n.dataset.more));
    await sheet.locator('#modalCloseX')[press]();
    await sheet.waitFor({state:'hidden'});
    const destinations = [...new Set([...ids,...extra])];
    assert(destinations.includes('character'),mode+' missing Academy');
    for (const id of destinations) {
      current=mode+'-'+id;
      await openSection(page,id,press);
      await visit(current,id,['home','analytics','dashboard','members','myEvents'].includes(id));
      if (id==='character') {
        const academy=page.locator('#view .academy-sections');
        assert.equal(await academy.locator('[data-academy-section=preparation]').count(),0);
        for (const sub of ['vocabulary',...(process.argv.includes('--ball')?['ball']:[]),'library']) {
          current=mode+'-'+sub;
          const tab=academy.locator('[data-academy-section="'+sub+'"]');
          if (await tab.getAttribute('aria-pressed')!=='true') await tab[press]();
          await academy.locator('[data-academy-section="'+sub+'"][aria-pressed=true]').waitFor();
          if (sub==='ball') await page.locator('.ball-course [data-course-action=dance]').first().waitFor();
          await visit(current,'character',sub==='ball' && !work);
        }
      }
    }
  };
  try {
    await context.addCookies([{name:account.name,value:account.value,url:origin,httpOnly:true,sameSite:'Strict'}]);
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue():route.abort('blockedbyclient'));
    page.on('pageerror',e=>session.errors.push({label:current,error:e.name}));
    page.on('response',r=>{
      const u=new URL(r.url());
      if (u.origin===origin && u.pathname.startsWith('/api/') && r.status()>=400)
        session.errors.push({label:current,status:r.status(),endpoint:u.pathname.replace(/\d+/g,':id')});
    });
    const [identity]=await Promise.all([page.waitForResponse(r=>r.url()===origin+'/api/me'),page.goto(origin)]);
    const me=await identity.json();
    assert.equal(account.id,me.id);
    await page.locator('#feedRecent').waitFor();
    await sections('personal',false);
    await openAccountAction(page,'profile',press);
    await page.locator('#pEdit').waitFor();
    await visit('personal-profile','profile',true);
    await page.locator('[data-section-go="shop"]')[press]();
    await visit('personal-shop','shop');
    await page.locator('#tabMore')[press]();
    const menu=page.locator('#modal');
    await menu.waitFor();
    assert.equal(await menu.locator('[data-account-action=ball]').count(),0);
    await page.screenshot({path:path.join(output,role+'-sections.png'),animations:'disabled'});
    if (me.regions.length || me.is_supervisor) {
      assert.deepEqual(await menu.locator('.more-list__label').allTextContents(),['Личный кабинет','Кабинет управления','Профиль']);
      await menu.locator('[data-account-action=management]')[press]();
      await page.locator('#tabWork').waitFor();
      const mode=await page.locator('body').getAttribute('data-cabinet-mode');
      if (mode==='own') {
        await sections('own',true);
        for (let i=0;i<me.regions.length;i++) {
          current='region-'+i;
          await openWorkChooser(page,press);
          await page.locator('[data-cabinet="region:'+me.regions[i].id+'"]')[press]();
          await page.locator('body[data-cabinet-mode=region]').waitFor();
          await openWorkChooser(page,press);
          assert.equal(await menu.locator('[data-cabinet][aria-current=true]').getAttribute('data-cabinet'),
            'region:'+me.regions[i].id);
          await menu.locator('#modalCloseX')[press]();
          await menu.waitFor({state:'hidden'});
          await sections(current,true);
        }
      } else {
        assert.equal(mode,'region');
        await sections('region',true);
      }
      await openAccountAction(page,'personal',press);
      await visit('back-home','home');
      assert.equal(await page.locator('#tabWork').count(),0);
    } else assert.equal(await menu.locator('[data-account-action=management]').count(),0);
  } catch(e) {
    result.failures.push({role,label:current,error:e.message.slice(0,320)});
    await page.screenshot({path:path.join(output,role+'-failure.png')}).catch(()=>{});
  } finally {
    await context.close();
    console.log(device,role,session.screens.length,'screens',session.errors.length,'issues');
    await save();
  }
}

async function main(){
  const chunks=[];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const accounts=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const browser=await launchBrowser(process.env.PRODUCT_BROWSER);
  try {
    for(const [role,account] of Object.entries(accounts)) await walk(browser,role,account);
    result.passed=result.failures.length===0 && result.sessions.length===8 && result.sessions.every(s=>s.errors.length===0);
    await save();
    if(!result.passed) throw new Error('Review walk.json');
  } finally {await browser.close();}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});

// Uses the synthetic Telegram account and local routes from check_product_ui.
const assert = require('node:assert/strict');
const {installVideoClock} = require('./check_ball_training.cjs');

module.exports = async function checkNavigationGestures({page, context, settleMotion, goTab, observeSurfaceMotion, assertPageSlides, screenshotDir, academyReplies}) {
  const cdp = await context.newCDPSession(page);
  const checks = [];
  const touch = (type, point, timestamp) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints:point ? [point] : [], timestamp,
  });
  const idle = async selector => {
    await page.waitForFunction(s => !document.querySelector(s)?.getAnimations()
      .some(animation => animation.pending || animation.playState === 'running'), selector);
  };
  async function drag(handle, surface, dx, dy, end = 'touchEnd', expectMovement = true) {
    const box = await page.locator(handle).boundingBox();
    const x = Math.max(box.x + 14, 96), y = box.y + Math.min(box.height / 2, 18);
    await touch('touchStart', {x,y});
    try {
      for (const step of [.25, .6, 1]) await touch('touchMove', {x:x+step*dx, y:y+step*dy});
      const travelled = await page.locator(surface).evaluate(element => {
        const transform = getComputedStyle(element).transform;
        if (transform === 'none') return 0;
        const matrix = new DOMMatrixReadOnly(transform);
        return Math.hypot(matrix.m41, matrix.m42);
      });
      assert(expectMovement ? travelled > 10 : travelled === 0, handle + ' translation ' + travelled);
    } finally { await touch(end); }
  }
  const heading = '#view .screen-heading h1';
  async function swipe(dx, dy = 1, {commit, cancel = false, selector = heading, reduced = false,
      trace, edge, blocked = false, label = selector} = {}) {
    await settleMotion();
    const active = () => page.locator('#tabs .tab--active').getAttribute('data-tab');
    const from = await active();
    const handle = page.locator(selector).first();
    await handle.scrollIntoViewIfNeeded();
    const box = await handle.boundingBox();
    assert(box && box.width && box.height, selector);
    const x = Math.min(box.x + box.width - 4, dx < 0 ? 230 : 111), y = box.y + Math.min(box.height / 2, 80);
    const origin = await handle.evaluate((node,p) => node.contains(document.elementFromPoint(p.x,p.y)), {x,y});
    assert(origin, 'Gesture must begin on ' + selector + ' at ' + x + ',' + y);
    if (edge) {
      const tabs = await page.locator('#tabs button[data-tab]:visible:enabled').evaluateAll(nodes=>nodes.map(node=>node.dataset.tab));
      assert.equal(from, tabs.at(edge === 'first' ? 0 : -1));
      assert.equal(selector, heading);
    }
    const marker = page.locator('#tabs .tabs__marker');
    const before = await marker.boundingBox();
    // CDP timestamps, in seconds since the epoch, separate the velocity test
    // from the time that Playwright and the compositor need to exchange frames.
    const base = Date.now() - 600;
    const time = ms => trace ? (base + ms) / 1000 : undefined;
    await touch('touchStart', {x,y}, time(0));
    try {
      for (const [offset,ms] of trace || [.18, .5, 1].map(step=>[step*dx])) {
        await touch('touchMove',{x:x+offset,y:y+dy*offset/dx}, time(ms));
        if (Math.abs(dy) > Math.abs(dx)) await page.waitForTimeout(100);
      }
      if ((commit || trace) && !reduced) {
        const shifted = await page.locator('#view').evaluate(node => new DOMMatrixReadOnly(getComputedStyle(node).transform).m41);
        assert(Math.abs(shifted - dx) <= 2, 'The page follows the finger: '+JSON.stringify({shifted,from,commit,x,y,origin}));
        assert(((await marker.boundingBox()).x - before.x) * dx < 0, 'Lens previews the adjacent tab');
        if (from === 'tasks' && commit === 'myEvents') await page.screenshot({path:screenshotDir+'/swipe.png'});
      } else if (blocked || edge || reduced) {
        assert.equal(await page.locator('.tab-swipe-preview,[data-tab-swipe],[data-back-swipe]').count(),0, label);
      }
      assert.equal(await active(),from,'No selection before release');
    } finally { await touch(cancel ? 'touchCancel' : 'touchEnd', null, trace && time(trace.at(-1)[1]+10)); }
    if (commit) await page.locator('#view[data-screen="'+commit+'"]:not([aria-busy])').waitFor({timeout:5000});
    await settleMotion();
    const to = await active();
    assert.equal(to,commit || from, label + ': expected ' + (commit || from) + ', got ' + to);
    assert.equal(await page.locator('.tab-swipe-preview,[data-tab-swipe],[data-back-swipe],.page-ghost').count(),0);
    assert.equal(await page.locator('#tabs .tab--active').count(),1);
    assert.equal(await page.locator('#modal').count(),Number(selector === '.modal__header'));
    const selected = await page.locator('#tabs .tab--active').boundingBox();
    const lens = await marker.boundingBox();
    assert(Math.abs(lens.x + lens.width/2 - selected.x - selected.width/2) < 2 &&
      Math.abs(lens.y + lens.height/2 - selected.y - selected.height/2) < 2,'Lens ends on active item');
    checks.push({label,from,to,dx,dy,trace,cancel,reduced,lensAligned:true});
  }
  async function localDrag(selector, from, to, screen) {
    const handle = page.locator(selector);
    await handle.scrollIntoViewIfNeeded();
    const box = await handle.boundingBox();
    const point = ratio => ({x:box.x + box.width * ratio, y:box.y + box.height / 2});
    assert(await handle.evaluate((node,p)=>node.contains(document.elementFromPoint(p.x,p.y)),point(from)), selector);
    await touch('touchStart', point(from));
    try {
      for (const step of [.25,.6,1]) await touch('touchMove',point(from+(to-from)*step));
      assert.equal(await page.locator('.tab-swipe-preview,[data-tab-swipe],[data-back-swipe]').count(),0,selector);
    } finally { await touch('touchEnd'); }
    await settleMotion();
    assert.equal(await page.evaluate(()=>document.querySelector('#view')?.dataset.screen),screen,selector);
  }
  async function checkVideo() {
    // Use the real lesson and range control, with the same deterministic
    // decoder as the lesson tests. Check a seek, not just a stationary tab.
    await page.evaluate(installVideoClock);
    await page.route('**/api/ball/course', route=>route.fulfill({json:{
      dances:[{id:'demo', title:'Учебный танец', duration:40, video:'demo.mp4', questions:[],
        chapters:[{id:'turn',title:'Поворот',start:0,end:20}]}],
      progress:{revision:0,completed:[],practiced:[],review:[]},
    }}));
    await page.locator('[data-academy-section="ball"]').tap();
    await page.locator('[data-course-action="dance"]').tap();
    await page.locator('[data-course-action="chapter"]').tap();
    await page.locator('.course-media [data-play]').tap();
    const selector = '.course-playback input[type="range"]';
    await page.locator(selector+':enabled').waitFor();
    await settleMotion();
    const video = page.locator('.course-media video');
    await localDrag('.course-media video',.25,.78,'character');
    assert.equal(await video.evaluate(node=>node.currentTime),0);
    await localDrag(selector,.05,.8,'character');
    const seconds = await video.evaluate(node=>node.currentTime);
    assert(seconds>13 && seconds<19, 'Drag seeks within the original 20-second lesson: '+seconds);
    await page.locator('[data-practice="expand"]').tap();
    await page.locator('.practice-focus').waitFor();
    await localDrag(selector,.8,.2,'character');
    const expandedSeconds = await video.evaluate(node=>node.currentTime);
    assert(expandedSeconds>1 && expandedSeconds<7, 'Seek in the expanded player');
    await page.evaluate(()=>window.Telegram.WebApp.BackButton.callback());
    await page.locator('.practice-focus').waitFor({state:'detached'});
    assert(await video.evaluate(node=>node.controls && node.currentTime>1 && node.currentTime<7));
    return {seconds,expandedSeconds};
  }
  async function checkReply() {
    const actor = await page.evaluate(()=>fetch('/api/me').then(r=>r.json()));
    await page.route('**/api/me',route=>route.fulfill({json:{...actor,messenger_enabled:true}}));
    const room = {id:17,kind:'group',title:'Учебный чат',state:'active',can_write:true,unread:0,
      latest_seq:1,read_cursor:1,delivered_cursor:1};
    const message = {id:9,seq:1,author_id:2,author_name:'Учебный участник',version:1,
      text:'Подтвердите время встречи в субботу.',created_at:'2026-11-29T10:00:00Z'};
    await page.route('**/api/messenger/**',route=>{
      const {pathname,searchParams} = new URL(route.request().url());
      let items = [];
      if (pathname.endsWith('/conversations') && !searchParams.has('archived')) items = [room];
      if (pathname.endsWith('/messages')) items = [message];
      return route.fulfill({json:{items,cursor:1}});
    });
    await page.reload({waitUntil:'domcontentloaded'});
    await page.locator('#feedRecent').waitFor();
    await goTab('messenger');
    await page.locator('.chat-row').tap();
    await page.locator('.chat-message .chat-body').waitFor();
    await settleMotion();
    await localDrag('.chat-message .chat-body',.85,.2,'messenger');
    const quote = page.locator('.chat-compose-state .chat-reply-quote');
    await quote.waitFor({timeout:4000});
    assert.equal(await quote.textContent(),message.text);
    assert.equal(await page.locator('.chat-swipe-reply').count(),0);
  }
  try {
    await page.locator('[data-read-article="102"]').first().tap();
    await page.locator('.article-title').waitFor();
    await idle('.article-overlay');
    await drag('.article-title', '.article-overlay', 55, 2);
    await idle('.article-overlay');
    await drag('.article-title', '.article-overlay', 173, 3, 'touchCancel');
    await idle('.article-overlay');
    await drag('.article-title', '.article-overlay', 180, 5);
    await page.locator('.article-overlay').waitFor({state:'detached'});
    assert.equal(await page.evaluate(()=>innerWidth),390);
    await swipe(157, 1, {edge:'first',label:'first-edge'});
    await swipe(-65, 1, {trace:[[-20,120],[-45,275],[-65,405]],label:'slow'});
    await swipe(-65, 1, {trace:[[-20,20],[-45,44],[-65,65]],commit:'tasks',label:'fast'});
    await swipe(110, 1, {trace:[[50,50],[165,160],[110,212]],label:'reverse-right'});
    await swipe(65, 1, {trace:[[20,20],[45,44],[65,65]],commit:'home',label:'fast-return'});
    await swipe(-110, 1, {trace:[[-50,50],[-165,160],[-110,212]],label:'reverse'});
    await swipe(-32);
    await swipe(-142, 1, {cancel:true});
    await page.evaluate(() => scrollTo({top:0,behavior:'instant'}));
    await swipe(-21, -95, {selector:'#feedRecent .post__text',blocked:true,label:'scroll'});
    assert(await page.evaluate(()=>scrollY>0), 'Vertical touch scrolls the feed');
    await page.evaluate(() => scrollTo({top:0,behavior:'instant'}));
    await swipe(-147, 4, {commit:'tasks',trace:[[-52,60],[-150,172],[-147,181]],label:'release-jitter'});
    await swipe(-145, 2, {selector:'[data-task="1"]',commit:'myEvents'});
    await swipe(140, 3, {commit:'tasks'});
    await swipe(144, 1, {commit:'home'});
    await swipe(-118, 1, {trace:[[-40,47],[-170,150],[-61,220],[-118,281]],commit:'tasks',label:'resume'});
    await page.locator('[data-task="1"]').waitFor();
    await settleMotion();
    await page.locator('[data-task="1"]').tap();
    await page.locator('#modal').waitFor();
    assert(await page.locator('#modal').evaluate(node => Boolean(node.style.transformOrigin)), 'Use the tapped row as the sheet origin');
    await idle('#modal');
    await swipe(177, 1, {selector:'.modal__header',blocked:true,label:'modal'});
    await drag('.modal__header', '#modal', 2, 151, 'touchCancel');
    await idle('#modal');
    await drag('.modal__header', '#modal', 0, 144);
    await page.locator('#modal').waitFor({state:'detached'});
    await observeSurfaceMotion(page);
    await goTab('profile');
    await page.locator('#pEdit').waitFor();
    await settleMotion();
    await page.locator('#pEdit').tap();
    await page.locator('#pCancel').waitFor();
    await settleMotion();
    assert(await page.evaluate(() => window.Telegram.WebApp.BackButton.isVisible));
    await page.evaluate(() => window.Telegram.WebApp.BackButton.callback());
    await page.locator('#pEdit').waitFor();
    await settleMotion();
    await page.locator('[data-section-go="shop"]').tap();
    await page.locator('.shop-header').waitFor();
    await settleMotion();
    await drag('.shop-header h1', '#view', 180, 0);
    await page.locator('#pEdit').waitFor();
    await settleMotion();
    assert.equal(await page.locator('[data-back-swipe]').count(), 0);
    await goTab('home');
    await page.waitForFunction(() => document.querySelector('#view[data-page-transition]')?.getAnimations().some(a=>a.playState==='running'));
    await page.evaluate(() => {
      document.querySelector('#tabs [data-tab="tasks"]').click();
      document.querySelector('#tabs [data-tab="character"]').click();
    });
    await page.locator('#academySearch').waitFor();
    await settleMotion();
    assert.equal(await page.locator('#view').getAttribute('data-screen'), 'character');
    assert.equal(await page.locator('.page-ghost, .page-cover').count(), 0);
    await goTab('profile');
    await page.locator('#pEdit').waitFor();
    await settleMotion();
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.locator('[data-section-go="shop"]').tap();
    await page.locator('.shop-header').waitFor();
    await drag('.shop-header h1', '#view', 175, 0, 'touchEnd', false);
    await page.locator('#pEdit').waitFor();
    const slides = assertPageSlides(await page.evaluate(() => window.fixtureSurfaceMotions), [
      ['tasks','profile','right'], ['profile','profile','right'], ['profile','profile','left'],
      ['profile','shop','right'], ['shop','profile','left'],
      ['profile','home','left'], ['home','character','right'], ['character','profile','right'],
    ]);
    assert(slides[1].duration > slides[0].duration && slides[1].duration === slides[2].duration,
      'Preserve the longer detail timing on entry and Back');
    assert(Math.abs(slides[3].initialX + slides[4].initialX - 180) <= 2,
      'A completed swipe must continue from the finger position');
    await goTab('home');
    await page.locator('#feedRecent').waitFor();
    await swipe(-138, 1, {commit:'tasks', reduced:true});
    await goTab('character');
    await page.locator('#academySearch').waitFor();
    await page.emulateMedia({reducedMotion:'no-preference'});
    await swipe(-136, 0, {edge:'last',label:'last-edge'});
    await page.locator('#academySearch').fill('историю');
    await page.setViewportSize({width:390,height:540});
    assert(await page.locator('#academySearch').evaluate(node=>document.activeElement===node));
    await swipe(177, 1, {blocked:true,label:'keyboard'});
    assert.equal(await page.locator('#academySearch').inputValue(),'историю');
    await page.locator('#academySearch').blur();
    await page.setViewportSize({width:390,height:940});
    await swipe(136, 0, {selector:'.academy-sections',blocked:true,label:'segmented-control'});
    const video = await checkVideo();
    await page.locator('[data-academy-section="library"]').tap();
    await page.locator('#academySearch').waitFor();
    await goTab('tasks');
    await page.locator('#taskList').waitFor();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const book = '/api/academy/books';
    academyReplies.set(book,{gate});
    const lateResponse = page.waitForResponse(r => new URL(r.url()).pathname === book);
    try {
      const requested = page.waitForRequest(r => new URL(r.url()).pathname === book);
      await goTab('character');
      await requested;
      // The academy toolbar is usable while the book list is still in flight.
      await page.locator('#view[data-screen="character"] #academyContent[aria-busy=true]').waitFor({timeout:5000});
      await page.waitForTimeout(2000);
      await goTab('myEvents');
      await page.locator('#view[data-screen="myEvents"]:not([aria-busy])').waitFor({timeout:5000});
    } finally { academyReplies.delete(book); release(); }
    await lateResponse;
    await settleMotion();
    assert.equal(await page.locator('#view').getAttribute('data-screen'),'myEvents');
    await checkReply();
    return {mode:'navigation-gestures', tabs:true, article:true, sheet:true, shop:true,
      reducedMotion:true,video,replyBySwipe:true,checks};
  } finally { await cdp.detach(); }
};

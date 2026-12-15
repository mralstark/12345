// Uses the synthetic Telegram account and local routes from check_product_ui.
const assert = require('node:assert/strict');

module.exports = async function checkNavigationGestures({page, context, settleMotion, goTab, observeSurfaceMotion, assertPageSlides, screenshotDir, academyReplies}) {
  const cdp = await context.newCDPSession(page);
  const touch = (type, point) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints:point ? [point] : [],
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
  async function swipe(dx, dy = 1, {commit, cancel = false, selector = '#view .screen-heading h1', reduced = false} = {}) {
    await settleMotion();
    const active = () => page.locator('#tabs .tab--active').getAttribute('data-tab');
    const from = await active();
    const handle = page.locator(selector).first();
    await handle.scrollIntoViewIfNeeded();
    const box = await handle.boundingBox();
    assert(box && box.width && box.height, selector);
    const x = Math.min(box.x + box.width - 4, dx < 0 ? 230 : 111), y = box.y + Math.min(box.height / 2, 80);
    const origin = await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.className,{x,y});
    const marker = page.locator('#tabs .tabs__marker');
    const before = await marker.boundingBox();
    await touch('touchStart', {x,y});
    try {
      for (const step of [.18, .5, 1]) {
        await touch('touchMove',{x:x+step*dx,y:y+step*dy});
        if (Math.abs(dy) > Math.abs(dx)) await page.waitForTimeout(100);
      }
      if (commit && !reduced) {
        const shifted = await page.locator('#view').evaluate(node => new DOMMatrixReadOnly(getComputedStyle(node).transform).m41);
        assert(Math.abs(shifted - dx) <= 2, 'The page follows the finger: '+JSON.stringify({shifted,from,commit,x,y,origin}));
        assert(((await marker.boundingBox()).x - before.x) * dx < 0, 'Lens previews the adjacent tab');
        if (from === 'tasks' && commit === 'myEvents') await page.screenshot({path:screenshotDir+'/swipe.png'});
      }
      assert.equal(await active(),from,'No selection before release');
    } finally { await touch(cancel ? 'touchCancel' : 'touchEnd'); }
    if (commit) await page.locator('#view[data-screen="'+commit+'"]:not([aria-busy])').waitFor();
    await settleMotion();
    assert.equal(await active(),commit || from);
    assert.equal(await page.locator('.tab-swipe-preview,[data-tab-swipe],[data-back-swipe],.page-ghost').count(),0);
    assert.equal(await page.locator('#tabs .tab--active').count(),1);
    assert.equal(await page.locator('#modal').count(),0);
    const selected = await page.locator('#tabs .tab--active').boundingBox();
    const lens = await marker.boundingBox();
    assert(Math.abs(lens.x + lens.width/2 - selected.x - selected.width/2) < 2,'Lens ends on active item');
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
    await swipe(157); // No wrapping across the left edge.
    await swipe(-32);
    await swipe(-142, 1, {cancel:true});
    await swipe(-21, -48, {selector:'#feedRecent'}); // Vertical scrolling stays local.
    await page.evaluate(() => scrollTo({top:0,behavior:'instant'}));
    await swipe(-147, 4, {commit:'tasks'});
    await swipe(-145, 2, {selector:'[data-task="1"]',commit:'myEvents'});
    await swipe(140, 3, {commit:'tasks'});
    await swipe(144, 1, {commit:'home'});
    await swipe(-156, 1, {commit:'tasks'});
    await page.locator('[data-task="1"]').waitFor();
    await settleMotion();
    await page.locator('[data-task="1"]').tap();
    await page.locator('#modal').waitFor();
    assert(await page.locator('#modal').evaluate(node => Boolean(node.style.transformOrigin)), 'Use the tapped row as the sheet origin');
    await idle('#modal');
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
    await swipe(-136, 0, {selector:'.academy-sections'}); // No wrapping or gesture theft.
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
    return {mode:'navigation-gestures', tabs:true, article:true, sheet:true, shop:true, reducedMotion:true};
  } finally { await cdp.detach(); }
};

// Uses the synthetic Telegram account and local routes from check_product_ui.
const assert = require('node:assert/strict');

module.exports = async function checkNavigationGestures({page, context, settleMotion, goTab, observeSurfaceMotion, assertPageSlides}) {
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
    await goTab('tasks');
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
    return {mode:'navigation-gestures', article:true, sheet:true, shop:true, reducedMotion:true};
  } finally { await cdp.detach(); }
};

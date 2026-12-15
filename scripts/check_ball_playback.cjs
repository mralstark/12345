// Opt in via scripts.qa_cabinet_roles --playback --course-media <synthetic course>.
// This check requires a native decoder for the fixture's MP4 files. No fake clock.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {launchBrowser, openBallCourse} = require('./ui_test_runtime.cjs');
const output = process.argv[2];
const origin = process.env.CABINET_QA_ORIGIN;
assert.equal(new URL(origin).hostname, '127.0.0.1');

async function run(browser, account, result) {
  const context = await browser.newContext({
    viewport:{width:390,height:844}, hasTouch:true, isMobile:true,
    locale:'ru-RU', reducedMotion:'reduce', serviceWorkers:'block',
  });
  try {
    await context.addCookies([{name:account.name, value:account.value, url:origin, httpOnly:true, sameSite:'Strict'}]);
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort('blockedbyclient'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror', e => result.errors.push(e.name));
    const [identity] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/me'), page.goto(origin)
    ]);
    assert.equal((await identity.json()).id, account.id);
    await page.locator('#feedRecent').waitFor();
    let mediaRequests = 0;
    page.on('request', r => {if (r.resourceType() === 'media') mediaRequests++;});
    const [catalog] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/ball/course'), openBallCourse(page,'tap')
    ]);
    assert.equal(catalog.status(), 200);
    const entries = (await catalog.json()).dances.filter(item => item.video).slice(0,2);
    assert.equal(entries.length, 2, 'Supply two playable dances in the synthetic course');
    assert.notEqual(entries[0].id, entries[1].id);
    const rows = page.locator('.ball-course [data-course-action="dance"]');
    await rows.first().waitFor();
    await page.evaluate(() => {
      window.__ballStarts = [];
      document.addEventListener('play', event => {
        if (event.target.matches?.('.course-stage video')) window.__ballStarts.push(event.target.currentTime);
      }, true);
    });
    assert.equal(mediaRequests, 0, 'Catalog must not fetch video streams');
    for (const [index, item] of entries.entries()) {
      const row = rows.filter({has:page.getByText(item.title,{exact:true})});
      const player = page.locator('.ball-course .course-stage video');
      const started = Date.now();
      await row.tap();
      await page.waitForFunction(() => {
        const video = document.querySelector('.ball-course .course-stage video');
        return video && !video.error && !video.paused && video.readyState >= 2 &&
          video.videoWidth > 0 && video.currentTime > .05;
      });
      const decoded = await player.evaluate((node, asset) => ({
        assetMatches:new URL(node.currentSrc).pathname === '/api/ball/course/media/' + encodeURIComponent(asset),
        start:window.__ballStarts.at(-1), controls:node.controls,
        unmuted:!node.muted && node.volume > 0, width:node.videoWidth, height:node.videoHeight,
      }), item.video);
      assert(decoded.assetMatches && decoded.controls && decoded.unmuted && decoded.start < .5);
      const entry = {...decoded, readyMs:Date.now()-started};
      result.dances.push(entry);
      await page.screenshot({path:path.join(output,'full-dance-' + (index + 1) + '.png')});
      const retained = await player.elementHandle();
      if (index === 0) {
        await player.evaluate(video => {video.currentTime = Math.max(0,video.duration-.25);});
        await page.waitForFunction(() => document.querySelector('.course-stage video')?.ended);
        assert(await player.evaluate(node => node.paused));
        entry.ended = true;
      }
      await page.locator('.ball-course [data-course-back]').tap();
      await row.waitFor();
      entry.released = await retained.evaluate(node => node.paused && !node.isConnected);
      await retained.dispose();
      assert(entry.released, 'Back must silence and release the selected video');
      assert(await row.evaluate(node => node === document.activeElement));
      assert.equal(await page.evaluate(() => window.__ballStarts.length), index+1);
    }
    assert.deepEqual(result.errors, []);
    result.passed = true;
  } finally {await context.close();}
}

(async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const account = JSON.parse(Buffer.concat(chunks).toString('utf8')).participant;
  const browser = await launchBrowser(process.env.PRODUCT_BROWSER || 'chromium');
  const result = {revision:process.env.CABINET_QA_REVISION, browser:browser.version(), dances:[], errors:[], passed:false};
  try {await run(browser,account,result);}
  finally {
    await browser.close();
    await fs.writeFile(path.join(output,'playback.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result));
  }
})().catch(error => {console.error(error.message);process.exitCode=1;});

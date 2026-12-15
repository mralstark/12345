// Run via scripts.qa_cabinet_roles --playback with scripts.make_ball_playback_fixture.
// The browser decodes the MP4s and their soundtracks. The lease checks use wall time.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {launchBrowser, openBallCourse} = require('./ui_test_runtime.cjs');
const output = process.argv[2];
const origin = process.env.CABINET_QA_ORIGIN;
assert.equal(new URL(origin).hostname, '127.0.0.1');
const expected = [
  {id:'waltz', file:'waltz.mp4', color:'red', hz:440},
  {id:'polka', file:'polka.mp4', color:'blue', hz:880},
];

// Inspect the actual decoded signal. Flags such as muted=false cannot distinguish
// silence, the wrong file, and two different names for the same recording.
async function decodedTone(media) {
  const audio = new AudioContext();
  // Closing the audio graph mid-stream can freeze the native media clock.
  media.addEventListener('emptied', () => audio.close(), {once:true});
  await Promise.race([audio.resume(), new Promise(resolve => setTimeout(resolve, 3000))]);
  if (audio.state !== 'running') throw new Error('AudioContext did not start');
  const spectrum = audio.createAnalyser();
  spectrum.fftSize = 4096;
  spectrum.smoothingTimeConstant = 0;
  audio.createMediaElementSource(media).connect(spectrum).connect(audio.destination);
  const bins = new Float32Array(spectrum.frequencyBinCount);
  const timeout = performance.now() + 3000;
  do {
    await new Promise(resolve => setTimeout(resolve, 50));
    spectrum.getFloatFrequencyData(bins);
    const peak = Math.max(...bins);
    if (peak > -50) return Math.round(bins.indexOf(peak) * audio.sampleRate / spectrum.fftSize);
  } while (performance.now() < timeout);
  return 0;
}

function observePlayers() {
  const seen = new Set();
  const probe = window.playbackProbe = {starts:[], overlaps:0, blocked:0};
  document.addEventListener('play', event => {
    const node = event.target;
    if (!node.matches?.('.course-stage video, .course-stage audio')) return;
    seen.add(node);
    if (node.matches('video')) probe.starts.push(node.currentTime);
  }, true);
  // Evaluate after the application's play handler has paused the previous track.
  document.addEventListener('playing', () => {
    if ([...seen].filter(n => !n.paused && !n.muted && n.volume).length > 1) probe.overlaps++;
  }, true);
}

function setHidden(hidden) {
  for (const [name,value] of [['hidden',hidden],['visibilityState',hidden ? 'hidden' : 'visible']]) {
    if (hidden) Object.defineProperty(document,name,{value,configurable:true});
    else delete document[name];
  }
  document.dispatchEvent(new Event('visibilitychange'));
}

async function run(browser, account, result, ticketMode) {
  const context = await browser.newContext({
    viewport:{width:390,height:844}, hasTouch:true, isMobile:true,
    locale:'ru-RU', reducedMotion:'reduce', serviceWorkers:'block',
    // Select the Apple ticket path in the same decoder. This is not a device test.
    ...(ticketMode && {userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'}),
  });
  try {
    await context.addCookies([{name:account.name, value:account.value, url:origin, httpOnly:true, sameSite:'Strict'}]);
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort('blockedbyclient'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror', e => result.errors.push(e.name));
    await page.addInitScript(observePlayers);
    const [identity] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/me'), page.goto(origin)
    ]);
    assert.equal((await identity.json()).id, account.id);
    await page.locator('#feedRecent').waitFor();
    let mediaRequests = 0, grants = 0;
    const grantURL = origin + '/api/ball/course/playback/' + expected[0].file;
    page.on('request', r => {
      if (r.resourceType() === 'media') mediaRequests++;
      if (r.url() === grantURL) grants++;
    });
    const [catalog, warm] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/ball/course'),
      ticketMode && page.waitForResponse(grantURL), openBallCourse(page,'tap')
    ]);
    assert.equal(catalog.status(), 200);
    const entries = (await catalog.json()).dances.slice(0,2);
    assert.deepEqual(entries.map(row => [row.id,row.video]), expected.map(row => [row.id,row.file]),
      'Generate two distinct recordings with scripts.make_ball_playback_fixture');
    const root = page.locator('#view .ball-course');
    const row = i => root.locator('[data-course-action="dance"][data-value="' + expected[i].id + '"]');
    const player = root.locator('.course-stage video');
    const stage = root.locator('.course-stage [data-audio="false"]');
    await row(0).waitFor();
    assert.equal(mediaRequests, 0, 'Catalog must not fetch video streams');

    async function verify(index, scenario, started) {
      const item = expected[index];
      await page.waitForFunction(() => {
        const video = document.querySelector('.ball-course .course-stage video');
        return video && !video.error && !video.paused && video.readyState >= 2 &&
          video.videoWidth > 0 && video.currentTime > .05;
      });
      const readyMs = Date.now() - started;
      const decoded = await player.evaluate((node, asset) => {
        const url = new URL(node.currentSrc);
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        ctx.drawImage(node,0,0);
        const [r,g,b] = ctx.getImageData(20,20,1,1).data;
        return {
          assetMatches:url.pathname === '/api/ball/course/media/' + asset,
          ticket:url.searchParams.has('ticket'), controls:node.controls && node.playsInline,
          start:window.playbackProbe.starts.at(-1), unmuted:!node.muted && node.volume > 0,
          color:r > 180 && b < 60 && g < 60 ? 'red' : b > 180 && r < 60 && g < 60 ? 'blue' : 'other',
        };
      }, item.file);
      assert(decoded.assetMatches && decoded.controls && decoded.unmuted && decoded.start < .5);
      assert.equal(decoded.ticket, ticketMode);
      assert.equal(decoded.color, item.color, 'The decoded frame belongs to the selected dance');
      const entry = {scenario, id:item.id, ...decoded, readyMs};
      result.dances.push(entry);
      return entry;
    }
    async function open(index, scenario) {
      const started = Date.now();
      await row(index).tap();
      return verify(index, scenario, started);
    }
    async function leave(index, entry, waitGrant = false) {
      const retained = await player.elementHandle();
      const [next] = await Promise.all([
        waitGrant && page.waitForResponse(grantURL), root.locator('[data-course-back]').tap(),
      ]);
      await row(index).waitFor();
      entry.released = await retained.evaluate(node => node.paused && !node.isConnected && !node.hasAttribute('src'));
      await retained.dispose();
      assert(entry.released, 'Back must silence and release the selected video');
      assert(await row(index).evaluate(node => node === document.activeElement));
      if (next) {
        assert.equal(next.status(), 200);
        return (await next.json()).expires_in;
      }
    }
    if (!ticketMode) {
      for (const [index, item] of expected.entries()) {
        const entry = await open(index, 'direct');
        await page.screenshot({path:path.join(output,'full-dance-' + (index + 1) + '.png')});
        if (index === 0) {
          const music = root.locator('.course-stage audio');
          await root.locator('[data-audio="true"] [data-play]').tap();
          await page.waitForFunction(() => document.querySelector('.course-stage audio')?.currentTime > .05);
          assert(await player.evaluate(n => n.paused), 'Starting music must stop the video');
          entry.musicHz = await music.evaluate(decodedTone);
          assert(Math.abs(entry.musicHz - 660) < 20, 'The separate music track has its own sound');
          await player.evaluate(n => n.play());
          assert(await music.evaluate(n => n.paused), 'Resuming the video must stop the music');
        }
        entry.hz = await player.evaluate(decodedTone);
        assert(Math.abs(entry.hz - item.hz) < 20, 'Wrong or missing dance soundtrack');
        if (index === 0) {
          await player.evaluate(n => { n.currentTime = n.duration - .25; });
          await page.waitForFunction(() => document.querySelector('.course-stage video')?.ended);
          entry.ended = await player.evaluate(n => n.paused && n.ended);
          assert(entry.ended, 'No automatic advance or loop');
        }
        await leave(index, entry);
      }
    } else {
      assert.equal(warm.status(), 200);
      const ttl = (await warm.json()).expires_in;
      assert.equal(ttl, 135, 'Keep the actual playback lifetime in this check');
      result.leaseSeconds = ttl;
      const initial = await open(0, 'ticket');
      assert.equal(grants, 1, 'Use the grant prepared by the catalog');
      await page.evaluate(setHidden, true);
      assert(await player.evaluate(n => n.paused), 'No background playback while the app is hidden');
      const [recheck] = await Promise.all([
        page.waitForResponse(origin + '/api/ball/course'), page.evaluate(setHidden, false)
      ]);
      assert.equal(recheck.status(), 200);
      assert(await player.evaluate(n => n.paused), 'Do not resume without an explicit action');
      await player.evaluate(n => n.play());
      await leave(0,initial);
      result.visibilityPause = true;

      // Block the first attempt only. The second tap has to drive the real decoder.
      await page.evaluate(() => {
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function() {
          HTMLMediaElement.prototype.play = play;
          window.playbackProbe.blocked++;
          return Promise.reject(new DOMException('Gesture required', 'NotAllowedError'));
        };
      });
      await row(0).tap();
      const manual = stage.locator('.course-media-status').getByRole('button',{name:'Смотреть танец целиком'});
      await manual.waitFor();
      assert(await player.evaluate(n => n.paused));
      const size = await manual.boundingBox();
      assert(size.width >= 44 && size.height >= 44);
      assert(Math.abs(size.x + size.width / 2 - page.viewportSize().width / 2) <= 2);
      assert.match(await manual.innerText(), /▶/);
      await page.screenshot({path:path.join(output,'needs-tap.png')});
      const tapped = Date.now();
      await manual.tap();
      const manualEntry = await verify(0, 'manual', tapped);
      await manual.waitFor({state:'hidden'});
      assert.equal(await page.evaluate(() => window.playbackProbe.blocked), 1);
      await leave(0,manualEntry);

      // Drop the selected stream, not the application shell or the course grant.
      const blockedStream = '**/api/ball/course/media/waltz.mp4*';
      const offline = route => route.abort('internetdisconnected');
      await page.route(blockedStream, offline);
      const retry = stage.locator('[data-play]');
      try {
        await row(0).tap();
        await stage.locator('.course-media-status').filter({hasText:'недоступна'}).waitFor();
        assert(await retry.isEnabled());
        assert.equal(await player.count(), 0, 'A broken stream must be released');
        await page.screenshot({path:path.join(output,'offline.png')});
      } finally {await page.unroute(blockedStream,offline);}
      const recoveredAt = Date.now();
      await retry.tap();
      const recovered = await verify(0,'offline-retry',recoveredAt);
      assert.equal(await leave(0,recovered,true), ttl);

      // Wait in the catalog with a real grant. Do not fast-forward the server,
      // substitute time in the page, or predownload video to keep it alive.
      for (const [scenario, seconds, extra] of [['after-minute',61,0],['expired',ttl + 2,1]]) {
        const before = {grants, mediaRequests, time:Date.now()};
        await delay(seconds * 1000);
        const idleMs = Date.now() - before.time;
        assert.equal(mediaRequests, before.mediaRequests, 'No streams while browsing the catalog');
        const entry = await open(0, scenario);
        entry.idleMs = idleMs;
        entry.extraGrants = grants - before.grants;
        assert.equal(entry.extraGrants, extra, 'Renew only when the old grant is too close to expiry');
        await leave(0,entry,extra === 0);
      }
    }
    const probe = await page.evaluate(() => window.playbackProbe);
    assert.equal(probe.overlaps,0,'Concurrent playback detected');
    assert.deepEqual(result.errors, []);
    result.probes.push({ticketMode, ...probe});
  } finally {await context.close();}
}

(async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const account = JSON.parse(Buffer.concat(chunks).toString('utf8')).participant;
  const browser = await launchBrowser(process.env.PRODUCT_BROWSER || 'chromium');
  const result = {revision:process.env.CABINET_QA_REVISION, browser:browser.version(), dances:[], probes:[], errors:[], passed:false};
  try {
    await run(browser,account,result,false);
    await run(browser,account,result,true);
    result.passed = true;
  } finally {
    await browser.close();
    await fs.writeFile(path.join(output,'playback.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result));
  }
})().catch(error => {console.error(error.message);process.exitCode=1;});

// Run with PRODUCT_MICRO_CHECK=1 and PRODUCT_MICRO_MODE=section-speed.
// Synthetic Telegram page only. Measure from click dispatch through the last
// frame of the incoming slide, independently of the trailing lens animation.
const assert = require('node:assert/strict');

module.exports = async function checkSectionSpeed({page, settleMotion}) {
  await settleMotion();
  const samples = [];
  for (let run = 0; run < 20; run++) {
    for (const tab of ['tasks','myEvents','character','home']) {
      const row = await page.evaluate(id => new Promise((resolve, reject) => {
        const view = document.querySelector('#view');
        const button = document.querySelector('#tabs [data-tab="'+id+'"]');
        const start = performance.now();
        const sample = {id};
        button.click();
        function frame() {
          const ms = Math.round(performance.now()-start);
          if (ms > 4500) return reject(new Error('Unfinished navigation to '+id));
          if (button.matches('.tab--active')) sample.feedback ??= ms;
          if (view.dataset.screen === id && !view.inert && !view.hasAttribute('aria-busy')) {
            sample.content ??= ms;
            if (!view.hasAttribute('data-page-transition')) {
              sample.page = ms;
              return resolve(sample);
            }
          }
          requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      }), tab);
      assert.notEqual(row.feedback, undefined);
      samples.push(row);
      await settleMotion();
    }
  }
  const metrics = {};
  for (const name of ['feedback','content','page']) {
    const values = samples.map(s => s[name]).sort((a,b) => a-b);
    metrics[name] = {median:values[39],p95:values[75]};
  }
  console.log('Section timing (ms)',JSON.stringify(metrics));
  return {mode:'section-speed',metrics,samples};
};

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bundledNode = path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node');
const paths = [__dirname, bundledNode];
const playwright = require(process.env.CABINET_PLAYWRIGHT_PATH || require.resolve('playwright', { paths }));

function launchBrowser(engine = 'chromium', extraArgs = []) {
  if (engine === 'webkit') return playwright.webkit.launch({ headless: true });
  if (engine !== 'chromium') throw new Error('Unsupported browser: ' + engine);
  const channel = process.env.PLAYWRIGHT_CHROMIUM_CHANNEL ||
    (process.platform === 'win32' && !fs.existsSync(playwright.chromium.executablePath()) ? 'msedge' : undefined);
  return playwright.chromium.launch({ headless: true, channel, args: ['--disable-gpu', '--renderer-process-limit=1', ...extraArgs] });
}

function findAxe() {
  try { return require.resolve('axe-core/axe.min.js', { paths }); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return path.join(os.homedir(), '.codex', 'skills', 'frontend-studio', 'assets', 'axe.min.js');
  }
}

async function openAccountAction(page, action, interaction = 'click') {
  await page.locator('#tabMore')[interaction]();
  const sections = page.getByRole('dialog', { name: 'Разделы', exact: true });
  await sections.locator('[data-account-action="' + action + '"]')[interaction]();
}

module.exports = { launchBrowser, findAxe, openAccountAction };

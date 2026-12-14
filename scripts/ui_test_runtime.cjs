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

async function openSection(page, id, interaction = 'click') {
  if (id === 'profile') return openAccountAction(page, 'profile', interaction);
  await page.locator('#tabs .tab--active').waitFor();
  const direct = page.locator('#tabs [data-tab="' + id + '"]');
  if (await direct.isVisible()) return direct[interaction]();
  const work = page.locator('#tabWork');
  const menu = await work.isVisible() ? work : page.locator('#tabMore');
  await menu[interaction]();
  await page.locator('#modal [data-more="' + id + '"]')[interaction]();
}

async function openWorkChooser(page, interaction = 'click') {
  await page.locator('#tabWork')[interaction]();
  await page.locator('#modal [data-account-action="switch"]')[interaction]();
  await page.locator('#modal [data-cabinet]').first().waitFor();
}

async function openBallCourse(page, interaction = 'click') {
  await openSection(page, 'character', interaction);
  const tab = page.locator('#view [data-academy-section="ball"]');
  await tab.waitFor();
  if (await tab.getAttribute('aria-pressed') !== 'true') await tab[interaction]();
  await page.locator('#view .ball-course').waitFor();
}

module.exports = { launchBrowser, findAxe, openAccountAction, openSection, openWorkChooser, openBallCourse };

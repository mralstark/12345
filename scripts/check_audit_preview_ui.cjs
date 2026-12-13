// Сначала запустите в другом терминале: python scripts/audit_preview.py
// Интерфейс сам регистрирует просмотр публикаций. Сценарий выполняет поиск и открывает экраны.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const viewport = { width: 390, height: 844 };
const articleTitle = 'Как вести протокол встречи';
const query = 'секретаря';

function articleResult(page) {
  return page.locator('#feedArchive').getByRole('button', { name: /Как вести протокол встречи.*Читать статью/ });
}

async function openCabinet(page, name) {
  const { openAccountAction } = require('./ui_test_runtime.cjs');
  await openAccountAction(page, 'switch');
  await page.getByRole('dialog').getByRole('button', { name }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
}

const scenarios = [
  {
    role: 'participant',
    screen: 'Поиск по ленте → ' + articleTitle,
    async open(page) {
      await page.getByRole('button', { name: 'Поиск по всем публикациям' }).click();
      await page.getByRole('searchbox', { name: 'Поиск по ленте' }).fill(query);
      await articleResult(page).click();
      await page.getByRole('heading', { name: articleTitle, exact: true }).waitFor();
      await page.getByText('В начале встречи выберите секретаря и запишите повестку.', { exact: true }).waitFor();
    },
    async afterScreenshot(page) {
      await page.locator('.article-topbar').getByRole('button', { name: 'К результатам', exact: true }).click();
      await page.getByRole('heading', { name: articleTitle, exact: true }).waitFor({ state: 'hidden' });
      await articleResult(page).waitFor();
      assert.equal(await page.getByRole('searchbox', { name: 'Поиск по ленте' }).inputValue(), query);
    },
  },
  {
    role: 'leader',
    screen: 'Москва → Состав',
    async open(page) {
      await openCabinet(page, /^Москва(?:\s|$)/);
      await page.getByText('Состав по статусам', { exact: true }).waitFor();
      await page.getByRole('navigation', { name: 'Разделы кабинета' })
        .getByRole('button', { name: /^Состав(?:\s|$)/ }).click();
      await page.getByRole('searchbox', { name: 'Поиск по ФИО' }).waitFor();
      await page.getByText('Анна Тестова', { exact: true }).waitFor();
    },
  },
  {
    role: 'superuser',
    screen: 'Кабинет управления → Аналитика',
    async open(page) {
      await openCabinet(page, /^Кабинет управления(?:\s|$)/);
      await page.getByRole('region', { name: /Сравнение регионов/ })
        .getByRole('button', { name: 'Москва', exact: true }).waitFor();
      const tab = page.getByRole('button', { name: 'Аналитика', exact: true });
      assert.equal(await tab.getAttribute('aria-current'), 'page');
    },
    async afterScreenshot(page) {
      await page.setViewportSize({ width: 320, height: 720 });
      await page.evaluate(() => { document.documentElement.style.fontSize = '125%'; });
      assert.equal(await page.getByText('Как считаются новые участники', { exact: true }).count(), 0);
      const comparison = page.getByRole('region', {name:/Сравнение регионов/});
      assert(await comparison.evaluate(node => node.scrollWidth <= node.clientWidth + 1),
        'На телефоне для сравнения регионов не нужна горизонтальная прокрутка');
      const visibleMetrics = () => comparison.locator('tbody tr').first()
        .locator('td:visible .comparison-label:visible').allTextContents();
      const common = ['Состав сейчас', 'Новых за период', 'Доходы', 'Расходы'];
      const totals = ['Баланс за всё время', 'Мероприятия'];
      assert.deepEqual(await visibleMetrics(), [...common, 'Итог месяца', ...totals]);
      const previous = page.getByRole('button', { name: 'Предыдущий период', exact: true });
      const next = page.getByRole('button', { name: 'Следующий период', exact: true });
      const period = page.locator('#anPeriodLabel');
      const initialPeriod = (await period.textContent()).trim();
      for (const arrow of [previous, next]) {
        assert.equal((await arrow.textContent()).trim(), '');
        const bounds = await arrow.boundingBox();
        assert(bounds && bounds.width >= 44 && bounds.height >= 44 && bounds.x >= 0 && bounds.x + bounds.width <= 320);
      }
      const checkPeriod = async (control, offset) => {
        const request = page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === '/api/analytics/regions' && url.searchParams.get('offset') === String(offset) && response.ok();
        });
        await control.focus();
        await page.keyboard.press('Enter');
        const expected = (await (await request).json()).period_label;
        await page.waitForFunction(label => document.querySelector('#anPeriodLabel')?.textContent === label, expected);
        assert(await control.evaluate(button => button === document.activeElement));
        return expected;
      };
      assert.notEqual(await checkPeriod(previous, -1), initialPeriod);
      assert.equal(await checkPeriod(next, 0), initialPeriod);
      await page.getByRole('button', {name:'Всё время', exact:true}).click();
      await page.locator('#view [data-an-kind="all"][aria-pressed="true"]').waitFor();
      assert.deepEqual(await visibleMetrics(), [...common, ...totals]);
      assert(await comparison.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    },
  },
];

async function checkRole(browser, scenario, origin, output) {
  const context = await browser.newContext({
    viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
    reducedMotion: 'reduce', locale: 'ru-RU', serviceWorkers: 'block',
  });
  try {
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort('blockedbyclient'));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const [identity] = await Promise.all([
      page.waitForResponse(response => response.url() === origin + '/api/me'),
      page.goto(origin, { waitUntil: 'domcontentloaded' }),
    ]);
    assert.equal(identity.status(), 200, 'Вход в учебный кабинет');
    assert.equal((await identity.json()).role, scenario.role, 'Проверьте порядок ролей на портах стенда');
    await scenario.open(page);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const screenshot = scenario.role + '.png';
    await page.screenshot({ path: path.join(output, screenshot), animations: 'disabled' });
    if (scenario.afterScreenshot) await scenario.afterScreenshot(page);
    assert.deepEqual(errors, [], 'Ошибки JavaScript в кабинете');
    return { role: scenario.role, screen: scenario.screen, origin, screenshot };
  } finally {
    await context.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const usage = 'node scripts/check_audit_preview_ui.cjs [каталог-результатов] [первый-порт]';
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage + '\nПо умолчанию: test-artifacts/audit-preview/<время запуска>, порт 8761.');
    return;
  }
  const firstPort = Number(args[1] || 8761);
  if (args.length > 2 || !Number.isInteger(firstPort) || firstPort < 1 || firstPort > 65533) {
    throw new Error(usage + '\nПервый порт должен быть от 1 до 65533.');
  }
  const started = new Date().toISOString();
  const output = path.resolve(args[0] || path.join(__dirname, '..', 'test-artifacts', 'audit-preview', started.replace(/:/g, '-')));
  const result = { started, viewport, checks: [] };
  await fs.mkdir(output, { recursive: true });
  let browser;
  try {
    const { launchBrowser } = require('./ui_test_runtime.cjs');
    browser = await launchBrowser();
    for (const [index, scenario] of scenarios.entries()) {
      const origin = 'http://127.0.0.1:' + (firstPort + index);
      console.log(scenario.role + ' — ' + scenario.screen + ' (' + origin + ')');
      result.checks.push(await checkRole(browser, scenario, origin, output));
    }
    result.status = 'passed';
  } catch (error) {
    result.status = 'failed';
    result.error = error.message;
    throw error;
  } finally {
    if (browser) await browser.close();
    const report = path.join(output, 'result.json');
    await fs.writeFile(report, JSON.stringify(result, null, 2) + '\n');
    console.log(result.status + ' — ' + report);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

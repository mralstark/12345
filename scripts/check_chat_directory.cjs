// Run from check_messenger_ui with the archived synthetic task on loopback.
const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = async function checkChatDirectory({page, taskRoomId, title, out}) {
  assert.equal(new URL(page.url()).hostname, '127.0.0.1');
  const list = page.locator('.chat-list');
  const field = list.getByRole('searchbox', {name:'Фильтр по названию чата'});
  const row = list.locator('.chat-row[data-room="' + taskRoomId + '"]');
  const dialog = page.getByRole('dialog');
  const size = page.viewportSize();
  await page.setViewportSize({width:320, height:680});
  await list.getByRole('heading', {name:'Архив',exact:true}).waitFor();
  for (const name of ['Входящие', 'Архив']) {
    const tab = list.getByRole('button', {name:new RegExp('^' + name + '(?:\\. Непрочитанных \\d+\\+?)?$')});
    assert.equal(await tab.getAttribute('title'),name);
    const badge = tab.locator('.chat-badge');
    if (await badge.isVisible()) assert((await tab.getAttribute('aria-label')).includes(await badge.innerText()));
    assert(await tab.evaluate(node => {
      const box = node.getBoundingClientRect(), icon = node.querySelector('svg').getBoundingClientRect();
      return box.height >= 44 && icon.width >= 20 && !node.textContent.includes(node.title) &&
        Math.abs(box.left + box.width/2 - icon.left - icon.width/2) < 1 &&
        Math.abs(box.top + box.height/2 - icon.top - icon.height/2) < 1;
    }), name + ' should have a centered icon');
  }
  await list.getByRole('button', {name:'Фильтр чатов', exact:true}).click();
  await dialog.locator('[data-chat-filter="tasks"]').waitFor();
  await page.screenshot({path:path.join(out,'chat-filters-320.png')});
  await dialog.locator('[data-chat-filter="tasks"]').click();
  await row.waitFor();
  const reset = list.getByRole('button', {name:'Сбросить фильтр «Задачи»', exact:true});
  await reset.waitFor();
  assert.equal(await field.inputValue(), title);
  const words = title.split(/\s+/).reverse();
  await field.fill(words.join(' '));
  await row.waitFor();
  await field.press('ArrowDown');
  assert(await row.evaluate(node => node === document.activeElement));
  await page.screenshot({path:path.join(out,'chat-task-filter-320.png')});
  assert(await list.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  assert.equal(await row.locator('strong').getAttribute('title'),title);
  assert.equal(await list.getByRole('button', {name:'Искать в сообщениях'}).isVisible(), true);
  await row.press('Escape');
  assert.equal(await field.inputValue(), '');
  assert(await field.evaluate(node => node === document.activeElement));
  assert(await reset.isVisible());
  await field.fill(words.join(' '));
  await field.press('ArrowDown');
  await row.press('Shift+F10');
  await dialog.getByRole('button', {name:'Вернуть во входящие'}).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await row.click({button:'right'});
  await dialog.getByRole('button', {name:'Поиск в чате', exact:true}).waitFor();
  await page.screenshot({path:path.join(out,'chat-actions-320.png')});
  const endpoint = '/api/messenger/conversations/' + taskRoomId + '/preferences';
  async function change(button, updates) {
    const [response] = await Promise.all([
      page.waitForResponse(item => new URL(item.url()).pathname === endpoint &&
        item.request().method() === 'PATCH'), button.click()
    ]);
    assert(response.ok());
    assert.deepEqual(response.request().postDataJSON(), updates);
  }
  const undo = list.getByRole('button', {name:'Отменить', exact:true});
  await change(dialog.getByRole('button', {name:'Закрепить чат',exact:true}), {pinned:true});
  await change(undo, {pinned:false});
  await undo.waitFor({state:'hidden'});
  await row.click({button:'right'});
  await change(dialog.getByRole('button', {name:'Вернуть во входящие'}), {archived:false});
  await row.waitFor({state:'detached'});
  await change(undo, {archived:true});
  await row.waitFor();
  await row.click({button:'right'});
  await dialog.getByRole('button', {name:'Поиск в чате',exact:true}).click();
  const phrase = dialog.getByRole('searchbox');
  assert(await dialog.locator('.chat-query-line').evaluate(line => {
    const center = selector => {
      const rect = line.querySelector(selector).getBoundingClientRect();
      return rect.top + rect.height / 2;
    };
    return Math.abs(center('input') - center('button')) <= 1;
  }), 'Align the query and submit control');
  await phrase.fill('круглый стол');
  await dialog.getByRole('button', {name:'Найти',exact:true}).click();
  const result = dialog.locator('.chat-search-results .chat-option').filter({hasText:'В программу включить круглый стол?'});
  await result.waitFor();
  assert(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await page.screenshot({path:path.join(out,'chat-find-320.png')});
  await phrase.fill('новая фраза');
  assert.equal(await result.count(), 0, 'Previous results were cleared on input');
  await dialog.getByRole('button', {name:'Закрыть',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  assert.equal(await field.inputValue(), words.join(' '));
  assert(await reset.isVisible());
  await page.setViewportSize({width:1280, height:840});
  await page.screenshot({path:path.join(out,'chat-task-filter-desktop.png')});
  assert(await list.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await list.getByRole('button', {name:'Очистить поиск чатов'}).click();
  assert.equal(await field.inputValue(), '');
  await reset.click();
  await reset.waitFor({state:'hidden'});
  await field.fill(title);
  await row.waitFor();
  assert.equal(await page.locator('.chat-room').count(), 0);
  await page.setViewportSize(size);
};

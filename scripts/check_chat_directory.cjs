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
  await list.getByRole('button', {name:'Очистить поиск чатов'}).click();
  assert.equal(await field.inputValue(), '');
  await reset.click();
  await reset.waitFor({state:'hidden'});
  await field.fill(title);
  await row.waitFor();
  assert.equal(await page.locator('.chat-room').count(), 0);
  await page.setViewportSize(size);
};

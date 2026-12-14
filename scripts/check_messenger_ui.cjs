// Run against scripts/audit_preview.py --role participant leader (only synthetic localhost accounts).
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {launchBrowser, findAxe, openAccountAction} = require('./ui_test_runtime.cjs');

async function main() {
  const firstPort = Number(process.argv[3] || 8761);
  if (!Number.isInteger(firstPort) || firstPort < 1 || firstPort > 65534)
    throw new Error('Invalid loopback test ports');
  const out = path.resolve(process.argv[2] || 'test-artifacts/messenger-ui');
  await fs.mkdir(out, {recursive: true});
  const stamp = String(Date.now()).slice(-6),
    checks = [],
    warnings = [],
    timings = {};
  const result = {
    revision: execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(),
    workingTreeModified: Boolean(execFileSync('git', ['status', '--porcelain'], {encoding: 'utf8'}).trim()),
    startedAt: new Date().toISOString(),
    environment: process.platform,
    checks,
    warnings,
    timings
  };
  const browser = await launchBrowser('chromium', ['--use-fake-device-for-media-stream']);
  result.browser = browser.version();
  async function check(name, run) {
    await run();
    checks.push(name);
    console.log('PASS ' + name);
  }
  async function runRole(port, role) {
    const origin = 'http://127.0.0.1:' + port,
      ctx = await browser.newContext({
        viewport: {width: 390, height: 844},
        deviceScaleFactor: 1,
        locale: 'ru-RU',
        reducedMotion: 'reduce'
      });
    await ctx.route(url => url.origin !== origin && url.protocol !== 'blob:', route => route.abort('blockedbyclient'));
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    // The local preview enforces the same rolling read limit as a live cabinet.
    // Leave room for the rapid full-page reloads in the identity-switch test.
    const reads = [];
    page.on('request', request => {
      if (request.method() === 'GET' && request.url().startsWith(origin + '/api/')) reads.push(Date.now());
    });
    page.on('pageerror', (err) => warnings.push(role + ': ' + err.message));
    const me = await (await ctx.request.get(origin + '/api/me')).json();
    const release = (await (await ctx.request.get(origin + '/webapp-version')).json()).version;
    if (result.release) assert.equal(release, result.release);
    else result.release = release;
    assert.equal(me.role, role);
    assert.equal(me.messenger_enabled, true);
    const start = performance.now();
    await page.goto(origin);
    await page.locator('[data-tab=messenger]').click();
    await page.getByRole('heading', {name: 'Чаты', exact: true}).waitFor();
    timings[role + '_first_open_ms'] = Math.round(performance.now() - start);
    return {ctx, page, origin, me, reads, room: page.locator('.chat-room')};
  }
  try {
    const p = await runRole(firstPort, 'participant'),
      l = await runRole(firstPort + 1, 'leader');
    let cid, taskRoomId;
    await check('M01 · Личный чат и принятие запроса', async () => {
      await p.page.getByRole('button', {name: 'Новый чат', exact: true}).click();
      const chooser = p.page.getByRole('dialog');
      await chooser.getByRole('searchbox').fill(l.me.full_name);
      await chooser.getByRole('button', {name: l.me.full_name, exact: true}).click();
      await p.room.getByRole('heading', {name: l.me.full_name, exact: true}).waitFor();
      const rooms = async (r) =>
        (await (await r.ctx.request.get(r.origin + '/api/messenger/conversations')).json()).items;
      cid = (await rooms(p)).find((r) => r.kind === 'direct' && r.peer_id === l.me.id).id;
      await l.page.locator('.chat-row[data-room="' + cid + '"]').click();
      const peer = (await rooms(l)).find((r) => r.id === cid);
      if (peer.state === 'pending')
        await l.room.getByRole('button', {name: 'Принять приглашение', exact: true}).click();
      await p.room.getByRole('textbox', {name: 'Текст сообщения'}).waitFor();
      await l.room.getByRole('textbox', {name: 'Текст сообщения'}).waitFor();
    });
    const sample = 'Протокол встречи ' + stamp;
    async function send(user, value) {
      await user.room.getByRole('textbox', {name: 'Текст сообщения'}).fill(value);
      await user.room.getByRole('button', {name: 'Отправить сообщение', exact: true}).click();
    }
    await check('M05/M08 · Два браузерных сеанса и получение сообщения', async () => {
      async function markPaint(user, selector) {
        await user.page.evaluate(({selector, sample}) => {
          window.renderStamp = null;
          const observer = new MutationObserver(() => {
            if ([...document.querySelectorAll(selector)].some((node) => node.textContent === sample)) {
              window.renderStamp = performance.timeOrigin + performance.now();
              observer.disconnect();
            }
          });
          observer.observe(document.querySelector('.chat-room'), {childList:true, subtree:true});
        }, {selector, sample});
      }
      await p.room.getByRole('textbox', {name: 'Текст сообщения'}).fill(sample);
      await markPaint(p, '.chat-pending .chat-body');
      await markPaint(l, '.chat-lines .chat-body');
      timings.visibility = await Promise.all([p, l].map((r) => r.page.evaluate(() => document.visibilityState)));
      assert.deepEqual(timings.visibility, ['visible', 'visible']);
      await p.room.locator('.chat-send').evaluate(n => n.addEventListener('click', () => {
        window.clickStamp = performance.timeOrigin + performance.now();
      }, {capture:true, once:true}));
      const ack = p.page.waitForResponse(r => r.url().endsWith('/' + cid + '/messages') && r.request().method() === 'POST');
      await p.room.locator('.chat-send').click();
      const response = await ack;
      assert(response.ok());
      await response.finished();
      const net = response.request().timing();
      await l.page.waitForFunction(() => Number.isFinite(window.renderStamp));
      const click = await p.page.evaluate(() => window.clickStamp);
      timings.local_echo_ms = Math.round((await p.page.evaluate(() => window.renderStamp)) - click);
      timings.ack_ms = Math.round(net.startTime + net.responseEnd - click);
      timings.second_client_ms = Math.round((await l.page.evaluate(() => window.renderStamp)) - click);
      assert(timings.local_echo_ms >= 0 && timings.local_echo_ms <= 250);
      assert(timings.ack_ms >= 0 && timings.second_client_ms >= 0);
    });
    // A reply can repeat the entire original in its quote.
    const findItem = (user, value) => user.room.locator('li[data-id]').filter({
      has: user.page.locator('.chat-body').and(user.page.getByText(value, {exact:true}))
    });
    const msgMenu = async (user, value) => {
      await findItem(user, value).getByRole('button', {name: 'Действия с сообщением'}).click();
      return user.page.getByRole('dialog');
    };
    async function expectDraftProtected() {
      const actions = await msgMenu(p, sample);
      await actions.getByRole('button', {name:'Редактировать', exact:true}).click();
      await actions.getByText('Сначала отправьте или очистите черновик.', {exact:true}).waitFor();
      await actions.getByRole('button', {name:'Закрыть', exact:true}).click();
    }
    await check('M07 · Контекстное меню, ответ с клавиатуры, жест и реакция', async () => {
      await findItem(l, sample).locator('.chat-body').click({button:'right'});
      const ops = l.page.getByRole('dialog');
      await ops.getByRole('heading', {name: p.me.full_name, exact:true}).waitFor();
      assert.equal(await ops.locator('.chat-message-excerpt').textContent(), sample);
      await ops.getByRole('button', {name: 'Ответить', exact: true}).click();
      const input = l.room.getByRole('textbox', {name:'Текст сообщения'});
      const reply = 'Принято ' + stamp;
      await input.fill(reply);
      await input.press('End');
      await input.press('Shift+Enter');
      assert.equal(await input.inputValue(), reply + '\n');
      await l.page.keyboard.insertText('Включу в повестку');
      await input.press('Enter');
      const receivedReply = findItem(p, reply + ' Включу в повестку');
      await receivedReply.waitFor();
      assert.equal(await receivedReply.locator('.chat-body').textContent(), reply + '\nВключу в повестку');
      assert.equal(await receivedReply.locator('.chat-quote .chat-reply-name').textContent(), p.me.full_name);
      assert.equal(await receivedReply.locator('.chat-quote .chat-reply-quote').textContent(), sample);
      const composing = p.room.getByRole('textbox', {name:'Текст сообщения'});
      const draftText = 'Уточню время встречи';
      await composing.fill(draftText);
      await receivedReply.locator('.chat-quote').click();
      const backToReply = p.room.getByRole('button', {name:'К ответу', exact:true});
      await backToReply.waitFor();
      await p.page.screenshot({path:path.join(out,'chat-quote-return.png')});
      await backToReply.click();
      await backToReply.waitFor({state:'hidden'});
      assert.equal(await composing.inputValue(), draftText, 'A round trip to a quote must preserve the draft');
      await composing.clear();
      const doubleTap = element => {
        const pointer = {bubbles:true, pointerType:'touch', isPrimary:true, clientX:90, clientY:160};
        for (const pointerId of [72,73]) {
          for (const type of ['pointerdown','pointerup'])
            element.dispatchEvent(new PointerEvent(type, {...pointer,pointerId}));
        }
      };
      await receivedReply.locator('.chat-quote').evaluate(doubleTap);
      assert.equal(await receivedReply.locator('.chat-reaction').count(), 0, 'Quoted text is an independent action');
      await receivedReply.locator('.chat-body').evaluate(doubleTap);
      const heart = receivedReply.getByRole('button', {name:'❤️ 1',exact:true});
      await heart.waitFor();
      assert.equal(await heart.getAttribute('aria-pressed'), 'true');
      await p.page.screenshot({path:path.join(out,'chat-quick-heart.png')});
      const mobile = p.page.viewportSize();
      await p.page.setViewportSize({width:1280, height:840});
      await receivedReply.locator('.chat-body').hover();
      const quick = receivedReply.locator('.chat-quick');
      await quick.waitFor();
      assert.equal(await quick.locator('.chat-heart').getAttribute('aria-pressed'),'true');
      await p.page.screenshot({path:path.join(out,'chat-desktop-actions.png')});
      await quick.getByRole('button',{name:'Ответить на сообщение',exact:true}).click();
      const state = p.room.locator('.chat-compose-state');
      assert.equal(await state.locator('.chat-reply-name').textContent(), l.me.full_name);
      await state.getByRole('button',{name:'Отменить',exact:true}).click();
      await p.page.setViewportSize(mobile);
      await heart.click();
      await heart.waitFor({state:'detached'});
      await receivedReply.locator('.chat-body').evaluate(body => {
        const pointer = {bubbles:true, pointerType:'touch', isPrimary:true, pointerId:41, clientY:100};
        const fire = (type, clientX) => body.dispatchEvent(new PointerEvent(type, {...pointer, clientX}));
        fire('pointerdown', 165);
        fire('pointermove', 85);
        fire('pointerup', 85);
      });
      const replying = p.room.locator('.chat-compose-state');
      await replying.getByText('Ответ на сообщение', {exact:true}).waitFor();
      assert.equal(await replying.locator('.chat-reply-name').textContent(), l.me.full_name);
      assert.equal(await replying.locator('.chat-reply-quote').textContent(), reply + '\nВключу в повестку');
      await expectDraftProtected();
      assert.equal(await replying.locator('.chat-reply-name').textContent(), l.me.full_name);
      await p.page.setViewportSize({width:320,height:350});
      const multiline = 'Программа\nНачало встречи\nВопросы\nОбсуждение\nИтоги';
      await composing.fill(multiline);
      await composing.evaluate(node => node.setSelectionRange(6,6));
      await p.page.screenshot({path:path.join(out,'chat-reply-keyboard-320.png')});
      assert(await composing.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return rect.bottom <= innerHeight && rect.top >= 0 && node.scrollHeight > node.clientHeight;
      }), 'A long draft must scroll inside the composer above the keyboard');
      await replying.locator('.chat-compose-quote').click();
      await backToReply.click();
      assert.equal(await composing.inputValue(),multiline);
      assert(await composing.evaluate(node => document.activeElement === node && node.selectionStart === 6));
      await composing.clear();
      await p.page.setViewportSize(mobile);
      await replying.getByRole('button', {name:'Отменить', exact:true}).click();
      await replying.locator('.chat-reply-quote').waitFor({state:'detached'});
      const actions = await msgMenu(p, sample);
      await actions.getByRole('button', {name: '👍', exact: true}).click();
      // The recipient may see the update before the sender finishes syncing.
      // Finish both sides before the next scenario interrupts the sender's network.
      await actions.waitFor({state: 'hidden'});
      await findItem(p, sample).getByRole('button', {name: '👍 1', exact: true}).waitFor();
      await l.room.getByRole('button', {name: '👍 1', exact: true}).waitFor();
    });
    await check('M03/M09 · Потерянный ACK и перезагрузка', async () => {
      const value = 'Доставка после перерыва ' + stamp;
      const base = '/api/messenger/conversations/' + cid + '/';
      const delivery = url => url.origin === p.origin &&
        (url.pathname === base + 'messages' || url.pathname === base + 'events' || url.pathname.startsWith(base + 'receipts/'));
      let committed = false;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      // Only the sender loses the response and incoming updates. The recipient and database stay online.
      const interrupt = async route => {
        if (route.request().method() === 'POST') {
          await gate;
          committed = (await route.fetch()).ok();
        }
        await route.abort('failed');
      };
      await p.page.route(delivery, interrupt);
      const next = 'Отдельный черновик ' + stamp;
      const input = p.room.getByRole('textbox', {name:'Текст сообщения'});
      try {
        await send(p, value);
        await p.room.locator('.chat-pending').getByText('Отправляем…', {exact:true}).waitFor();
        assert.equal(await input.inputValue(), '');
        await input.fill(next);
        await p.page.waitForTimeout(5000);
        assert.equal(await p.room.getByText('Отправляем…', {exact:true}).count(), 1);
        assert.equal(await p.room.getByText('Проверить и повторить').count(), 0);
        await p.page.screenshot({path: path.join(out, 'next-draft-while-sending.png')});
        release();
        await p.room.getByText('В очереди · отправка не подтверждена', {exact: true}).waitFor();
        assert(committed, 'Сервер должен сохранить сообщение до потери ответа');
      } finally {
        release();
        await p.page.unroute(delivery, interrupt);
      }
      await p.page.goto(p.origin + '/?conversation=' + cid);
      await findItem(p, value).waitFor();
      await p.room
        .getByText('В очереди · отправка не подтверждена', {exact: true})
        .waitFor({state: 'hidden'});
      const data = await (
        await p.ctx.request.get(p.origin + '/api/messenger/conversations/' + cid + '/messages')
      ).json();
      assert.equal(data.items.filter((m) => m.text === value).length, 1);
      assert.equal(await input.inputValue(), next);
      await input.clear();
    });
    await check('M12 · Документ и чтение адресатом', async () => {
      const name = 'Учебный протокол ' + stamp + '.txt';
      await p.room.getByRole('button', {name:'Добавить к сообщению', exact:true}).click();
      const fileChooser = p.page.waitForEvent('filechooser');
      await p.page.getByRole('dialog').getByRole('button', {name:'Прикрепить файл', exact:true}).click();
      let releaseUpload, continued;
      const hold = new Promise(resolve => { releaseUpload = resolve; });
      const upload = url => url.pathname === '/api/messenger/conversations/' + cid + '/attachments';
      const delay = route => {
        continued = hold.then(() => route.continue());
        return continued;
      };
      await p.page.route(upload, delay);
      try {
        const started = p.page.waitForRequest(request => upload(new URL(request.url())) && request.method()==='POST');
        await (await fileChooser).setFiles({name, mimeType:'text/plain', buffer:Buffer.from('Учебный текст\n','utf8')});
        await started;
        await p.room.getByRole('button', {name:'Отменить загрузку', exact:true}).waitFor();
        assert(continued, 'The fixture must hold the pending upload');
        await expectDraftProtected();
      } finally {
        releaseUpload();
        await continued;
        await p.page.unroute(upload, delay);
      }
      await p.room.getByRole('button', {name, exact:true}).click();
      await p.page.getByRole('dialog').getByRole('link', {name:'Сохранить файл'}).waitFor();
      await p.page.getByRole('dialog').getByRole('button', {name:'Закрыть', exact:true}).click();
      await p.room.getByRole('button', {name: 'Убрать файл ' + name, exact:true}).click();
      await p.room.getByRole('button', {name: 'Вернуть ' + name, exact:true}).click();
      await p.room.getByRole('button', {name, exact:true}).waitFor();
      await p.room.getByRole('button', {name: 'Отправить сообщение', exact: true}).click();
      await l.room.locator('.chat-file').filter({hasText: name}).click();
      await l.page.getByRole('dialog').getByRole('link', {name: 'Сохранить файл'}).waitFor();
      await l.page.getByRole('dialog').getByRole('button', {name: 'Закрыть', exact: true}).click();
    });
    await check('M12 · Отказ микрофона, отмена, запись и прослушивание', async () => {
      const startVoice = async () => {
        await p.room.getByRole('button', {name: 'Голосовое сообщение', exact: true}).click();
        await p.page.getByRole('dialog').getByRole('button', {name: 'Начать запись', exact: true}).click();
      };
      await p.ctx.grantPermissions([], {origin: p.origin});
      await startVoice();
      await p.room.getByText(/Нет доступа к микрофону/).waitFor();
      await p.ctx.grantPermissions(['microphone'], {origin: p.origin});
      await p.page.goto(p.origin + '/?conversation=' + cid);
      result.microphone = await p.page.evaluate(async () => ({
        secure: isSecureContext,
        permission: (await navigator.permissions.query({name:'microphone'})).state,
        inputs: (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput').length,
        formats: ['audio/webm;codecs=opus','audio/ogg;codecs=opus','audio/mp4'].filter(t => MediaRecorder.isTypeSupported(t)),
        serverFormats: (await (await fetch('/api/messenger/capabilities')).json()).voice_formats
      }));
      await startVoice();
      await p.room.getByText('Идёт запись', {exact: true}).waitFor({timeout:5000}).catch(async () => {
        throw new Error('Микрофон со включённым доступом: ' + JSON.stringify(result.microphone) +
          ' · ' + (await p.room.locator('.chat-composer [role=status]').allTextContents()).join(' '));
      });
      await p.room.getByRole('button', {name: 'Отменить запись', exact: true}).click();
      await p.room.getByText('Запись отменена.', {exact: true}).waitFor();
      await startVoice();
      await p.room.getByText('Идёт запись', {exact:true}).waitFor();
      await p.page.waitForTimeout(1100);
      await p.page.evaluate(() => {
        Object.defineProperty(document, 'hidden', {configurable:true, value:true});
        try {
          document.dispatchEvent(new Event('visibilitychange'));
        } finally {
          delete document.hidden;
        }
      });
      await p.room.getByText(/Запись остановлена при сворачивании\. Прослушайте/).waitFor();
      await p.room.locator('.chat-compose-state audio').waitFor();
      await p.room.getByRole('button', {name:'Отменить загрузку', exact:true}).click();
      await startVoice();
      await p.room.getByText('Идёт запись', {exact: true}).waitFor();
      await p.page.waitForTimeout(1100); // capture a non-empty known-length microphone sample
      await p.room.getByRole('button', {name: 'Завершить запись', exact: true}).click();
      await p.room.getByRole('button', {name: 'Прикрепить запись', exact: true}).click();
      await p.room.locator('.chat-tags button').filter({hasText: 'Голосовое сообщение'}).waitFor();
      const receive = l.page.waitForResponse(
        (r) => r.url().includes('/messages') && r.request().method() === 'GET' && r.status() === 200
      );
      await p.room.getByRole('button', {name: 'Отправить сообщение', exact: true}).click();
      await receive;
      const data = await (
        await p.ctx.request.get(p.origin + '/api/messenger/conversations/' + cid + '/messages')
      ).json();
      const voiced = data.items.filter((m) => m.attachments.some((f) => f.kind === 'voice')).at(-1);
      assert(voiced);
      await l.room.locator('[data-id="' + voiced.id + '"] .chat-file').click();
      const audio = l.page.getByRole('dialog').locator('audio');
      await audio.waitFor();
      await audio.evaluate((n) => n.play());
      await l.page.waitForFunction(() => document.querySelector('.chat-dialog audio')?.currentTime > 0);
      await l.page.screenshot({path: path.join(out, 'voice-playback.png')});
      await l.page.getByRole('dialog').getByRole('button', {name: 'Закрыть', exact: true}).click();
      await p.page.evaluate(() => Object.defineProperty(window, 'MediaRecorder', {configurable:true, value:undefined}));
      const draftInput = p.room.getByRole('textbox', {name:'Текст сообщения'});
      const draftCaption = 'Черновик аудиосообщения';
      await draftInput.fill(draftCaption);
      await p.room.getByRole('button', {name:'Добавить к сообщению',exact:true}).click();
      await p.page.getByRole('dialog').getByRole('button', {name:'Голосовое сообщение',exact:true}).click();
      const fallback = p.page.getByRole('dialog');
      await fallback.getByText('В этом браузере можно отправить готовую аудиозапись.').waitFor();
      await fallback.getByRole('button', {name:'Выбрать аудиофайл'}).waitFor();
      await fallback.getByRole('button', {name:'Закрыть',exact:true}).click();
      assert.equal(await draftInput.inputValue(), draftCaption);
      await draftInput.clear();
    });
    await check('M06/M11 · Поиск, переход, правка и удаление', async () => {
      const {max_text: limit} = await (await p.ctx.request.get(p.origin + '/api/messenger/capabilities')).json();
      const input = p.room.getByRole('textbox', {name: 'Текст сообщения'});
      const sendButton = p.room.getByRole('button', {name: 'Отправить сообщение', exact: true});
      const boundary = '📝'.repeat(limit);
      await input.fill(boundary);
      assert.equal(await input.inputValue(), boundary);
      assert(await sendButton.isEnabled());
      await input.fill(boundary + 'Я');
      assert(await sendButton.isDisabled());
      assert.equal(await input.getAttribute('aria-invalid'), 'true');
      await p.room.getByText('Сократите текст. Максимальное число символов — ' + limit + '.').waitFor();
      const variants = ['Straße ЁлКа[.+]<em>', 'STRASSE ёЛкА[.+]<em>'];
      const markedMessage = 'Начало ' + '📝 '.repeat(150) + variants.join(' и ') +
        ' подробности'.repeat(30) + (' ' + variants[0]).repeat(200) + ' · ' + stamp;
      await send(p, markedMessage);
      await findItem(l, markedMessage).waitFor();
      await findItem(p, markedMessage).waitFor();
      // Exercise the idle, fully delivered transcript. Do not race a send or
      // the composer shrinking after acknowledgement.
      await p.page.waitForFunction(() => {
        const box = document.querySelector('.chat-room textarea');
        return box && !box.value && !box.readOnly && !box.disabled;
      });
      const transcript = p.room.locator('.chat-transcript');
      await transcript.evaluate(node => new Promise(resolve => requestAnimationFrame(() => {
        node.scrollTop = 0;
        requestAnimationFrame(() => resolve());
      })));
      const jump = p.room.locator('.chat-new');
      await jump.click();
      await jump.waitFor({state:'hidden'});
      assert(await transcript.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop <= 2),
        'The sender can return to the bottom of a long, already-read chat');
      await p.room.getByRole('button', {name: 'Действия с чатом'}).click();
      await p.page.getByRole('dialog').getByRole('button', {name: 'Убрать из моего списка'}).click();
      await p.page.getByRole('dialog').getByRole('button', {name: 'Убрать', exact: true}).click();
      await p.page.locator('.chat-room').waitFor({state: 'hidden'});
      const filter = p.page.getByRole('searchbox', {name:'Фильтр по названию чата'});
      const phrase = 'strasse ёлка[.+]<em>';
      await filter.fill(phrase);
      await p.page.getByRole('button', {name: 'Искать в сообщениях', exact: true}).click();
      const query = p.page.getByRole('dialog');
      await query.locator('button.chat-option').filter({hasText: variants[1]}).waitFor();
      assert.equal(await query.getByRole('searchbox').inputValue(), phrase);
      await query.getByRole('button', {name:'Закрыть', exact:true}).click();
      assert.equal(await filter.inputValue(), phrase);
      await filter.clear();
      await p.page.getByRole('button', {name: 'Поиск по сообщениям', exact: true}).click();
      await query.getByText('Фильтры', {exact: true}).click();
      await query.getByLabel('Автор', {exact: true}).selectOption(String(p.me.id));
      await query.getByRole('searchbox').fill('strasse ёлка[.+]<em>');
      await query.getByRole('button', {name: 'Найти', exact: true}).click();
      const result = query.locator('button.chat-option').filter({hasText: variants[1]});
      await result.waitFor();
      const excerpt = await result.locator('span').textContent();
      assert(excerpt.startsWith('…') && excerpt.endsWith('…') && Array.from(excerpt).length <= 282);
      assert.equal(await result.getAttribute('aria-label'), p.me.full_name + ' · ' + excerpt);
      assert.deepEqual(await result.locator('mark').allTextContents(), variants);
      assert.equal(await result.locator('em').count(), 0);
      const currentRoom = p.page.waitForResponse(r =>
        new URL(r.url()).pathname === '/api/messenger/conversations/' + cid && r.request().method() === 'GET'
      );
      await result.click();
      assert.equal((await currentRoom).status(), 200);
      const markedBody = p.room.locator('.chat-anchor .chat-body');
      await markedBody.waitFor();
      assert.equal(await markedBody.textContent(), markedMessage);
      const selectedMatches = await markedBody.locator('mark').allTextContents();
      assert.deepEqual(selectedMatches.slice(0, 2), variants);
      assert.equal(selectedMatches.length, 64);
      assert.equal(await markedBody.locator('em').count(), 0);
      assert.equal(await l.room.locator('mark').count(), 0);
      const matches = p.room.getByRole('group',{name:'Совпадения в сообщении'});
      const next = matches.getByRole('button',{name:'Следующее совпадение'});
      await matches.getByText('1 из 64').waitFor();
      await next.click();
      assert.equal(await markedBody.locator('mark[aria-current]').textContent(),variants[1]);
      await next.press('Shift+F3');
      await matches.getByText('1 из 64').waitFor();
      await matches.getByRole('button',{name:'Предыдущее совпадение'}).click();
      await matches.getByText('64 из 64').waitFor();
      assert(await markedBody.locator('mark[aria-current]').evaluate(node => {
        const rect = node.getBoundingClientRect(), box = node.closest('.chat-transcript').getBoundingClientRect();
        return rect.top >= box.top && rect.top < box.bottom;
      }));
      await p.page.setViewportSize({width:320,height:680});
      await next.click();
      await matches.getByText('1 из 64').waitFor();
      await p.page.screenshot({path:path.join(out,'chat-matches-320.png')});
      await matches.getByRole('button',{name:'Убрать подсветку'}).click();
      assert.equal(await p.room.locator('mark').count(),0);
      await p.room.getByRole('button',{name:'Искать в этом чате'}).click();
      await query.getByRole('searchbox').waitFor();
      await query.getByRole('button',{name:'Закрыть',exact:true}).click();
      await p.page.setViewportSize({width:390,height:844});
      const composer = p.room.getByRole('textbox', {name: 'Текст сообщения'});
      const date = await findItem(p, sample).locator('time').evaluate(node => {
        const value = new Date(node.dateTime);
        return [value.getFullYear(), String(value.getMonth() + 1).padStart(2, '0'),
          String(value.getDate()).padStart(2, '0')].join('-');
      });
      await composer.fill('Черновик перед переходом к дате');
      await composer.press('Control+f');
      await query.getByText('Перейти к дате', {exact: true}).click();
      const selectedDay = query.getByLabel('День переписки');
      await selectedDay.fill('2000-01-01');
      await query.getByRole('button', {name: 'Открыть начало дня'}).click();
      await query.getByText('За этот день сообщений нет.', {exact: true}).waitFor();
      await selectedDay.fill(date);
      // The search hit is still highlighted while the date jump resolves.
      // Wait for this day's anchor before touching the replacement composer.
      const [day] = await Promise.all([
        p.page.waitForResponse(r => new URL(r.url()).pathname === '/api/messenger/conversations/' + cid + '/day'),
        query.getByRole('button', {name: 'Открыть начало дня'}).click(),
      ]);
      assert.equal(day.status(), 200);
      const {message_id: dayStart} = await day.json();
      assert(Number.isSafeInteger(dayStart) && dayStart > 0);
      await query.waitFor({state: 'hidden'});
      await p.room.locator('.chat-anchor[data-id="' + dayStart + '"]').waitFor();
      assert.equal(await composer.inputValue(), 'Черновик перед переходом к дате');
      await composer.fill('');
      let ops = await msgMenu(p, sample);
      await ops.getByRole('button', {name: 'Редактировать', exact: true}).click();
      await ops.waitFor({state: 'hidden'});
      const saveEdit = p.room.getByRole('button', {name:'Сохранить изменения', exact:true});
      await saveEdit.waitFor();
      assert.equal(await composer.inputValue(), sample);
      const changed = sample + ' · исправлено';
      await composer.fill(changed);
      const another = findItem(p, markedMessage);
      await another.locator('.chat-body').click({button:'right'});
      await query.getByRole('button', {name:'Ответить', exact:true}).click();
      const message = 'Сначала сохраните или отмените правку.';
      await query.getByText(message, {exact:true}).waitFor().catch(async error => {
        const state = {dialog:await query.isVisible(), editing:await saveEdit.isVisible(),
          draftPreserved:await composer.inputValue() === changed,
          warning:await query.locator('[data-status]').allTextContents()};
        throw new Error(error.message + ' ' + JSON.stringify(state));
      });
      await query.getByRole('button', {name:'Закрыть', exact:true}).click();
      await another.locator('.chat-body').evaluate(body => {
        const pointer = {bubbles:true, pointerType:'touch', isPrimary:true, pointerId:41, clientY:100};
        for (const [type, clientX] of [['pointerdown',165],['pointermove',85],['pointerup',85]])
          body.dispatchEvent(new PointerEvent(type, {...pointer, clientX}));
      });
      assert.equal(await composer.inputValue(), changed);
      await saveEdit.click();
      await findItem(l, changed).waitFor();
      const changedId = await findItem(l, changed).getAttribute('data-id');
      ops = await msgMenu(p, changed);
      await ops.getByRole('button', {name: 'Удалить для всех', exact: true}).click();
      await p.page.getByRole('dialog').getByRole('button', {name: 'Удалить для всех', exact: true}).click();
      await l.room
        .locator('[data-id="' + changedId + '"]')
        .getByText('Сообщение удалено', {exact: true})
        .waitFor();
      assert.equal(await l.room.getByText(changed, {exact: true}).count(), 0);
    });
    async function toRoom(who, id, step = 'открытие разговора') {
      await who.page.goto(who.origin + '/?conversation=' + id);
      try {
        await who.room.locator('h2').waitFor();
      } catch (error) {
        const status = await who.page.locator('.chat-list [data-status]').allTextContents();
        throw new Error(step + ': ' + (status.join(' ') || error.message));
      }
    }
    async function returnToChatList(who) {
      await who.room.getByRole('button', {name:'К списку чатов', exact:true}).click();
      await who.page.locator('#tabs').waitFor();
    }
    await check('Изменение звука не отменяет отключение предпросмотра на другом устройстве', async () => {
      const url = p.origin + '/api/messenger/conversations/' + cid + '/preferences';
      assert((await p.ctx.request.patch(url, {data:{notification_preview:true, sound:false}})).ok());
      await toRoom(p, cid);
      await p.room.getByRole('button', {name:'Действия с чатом'}).click();
      const dialog = p.page.getByRole('dialog');
      await dialog.getByRole('button', {name:'Уведомления', exact:true}).click();
      assert(await dialog.getByLabel('Текст в уведомлениях Telegram и кабинета').isChecked());
      assert((await p.ctx.request.patch(url, {data:{notification_preview:false}})).ok());
      await dialog.getByLabel('Звук', {exact:true}).check();
      const saved = p.page.waitForResponse(r => r.url() === url && r.request().method() === 'PATCH');
      await dialog.getByRole('button', {name:'Сохранить', exact:true}).click();
      const response = await saved;
      assert.deepEqual(response.request().postDataJSON(), {sound:true});
      assert.equal((await response.json()).notification_preview, false);
      await dialog.waitFor({state:'hidden'});
    });
    await check('B06 · Поручение, обсуждение, возврат с причиной и приёмка', async () => {
      await returnToChatList(l);
      await openAccountAction(l.page, 'switch');
      await l.page
        .getByRole('dialog')
        .getByRole('button', {name: /^Москва(?:\s|$)/})
        .click();
      await l.page.locator('[data-tab=tasks]').click();
      await l.page.locator('#addTask').click();
      const dialog = l.page.getByRole('dialog'),
        title = 'Подготовить программу встречи № ' + stamp;
      if (await dialog.locator('#tAssignee').isEnabled()) {
        await dialog.locator('#tAssignee').click();
        await dialog.locator('[data-recipient="' + p.me.id + '"]').click();
      }
      await dialog.locator('#tTitle').fill(title);
      await dialog.locator('#tText').fill('Согласовать темы и время начала.');
      await dialog.locator('#tDeadlineCalendar').fill('2027-01-15');
      const created = l.page.waitForResponse(
        (r) => new URL(r.url()).pathname === '/api/tasks' && r.request().method() === 'POST'
      );
      await dialog.locator('#tSave').click();
      const resp = await created;
      assert.equal(resp.ok(), true);
      const saved = await resp.json();
      const taskId = saved.id || saved.item?.id;
      assert(Number.isInteger(taskId), 'Create task returns a numeric identifier');
      await returnToChatList(p);
      await p.page.locator('[data-tab=tasks]').click();
      await p.page.locator('#taskList').getByText(title, {exact: true}).click();
      await p.page.getByRole('dialog').getByRole('button', {name: 'Обсудить задачу', exact: true}).click();
      await p.room.getByRole('heading', {name: title, exact: true}).waitFor();
      const rooms = (await (await p.ctx.request.get(p.origin + '/api/messenger/conversations')).json()).items;
      taskRoomId = rooms.find((r) => r.kind === 'task' && r.context_id === taskId).id;
      await send(p, 'В программу включить круглый стол?');
      async function card(who) {
        await who.page.goto(who.origin + '/?task=' + taskId);
        try {
          await who.page.getByRole('dialog').getByRole('heading', {name: title, exact: true}).waitFor();
        } catch (error) {
          const visible = await who.page.locator('#view h1, #view h2, [role=alert], .release-notice').allTextContents();
          throw new Error('Переход к задаче из кабинета ' + who.me.role + ': ' + visible.join(' · '), {cause:error});
        }
        return who.page.getByRole('dialog');
      }
      const d = await card(l);
      await d.getByRole('button', {name: 'Обсудить задачу', exact: true}).click();
      await findItem(l, 'В программу включить круглый стол?').waitFor();
      await send(l, 'Да, оставим на него полчаса.');
      await findItem(p, 'Да, оставим на него полчаса.').waitFor();
      assert(await p.room.getByRole('button', {name: 'К задаче', exact: true}).isVisible());
      await p.room.getByRole('button', {name: 'Назад к задаче', exact: true}).click();
      await p.page.getByRole('dialog').getByRole('button', {name:'Сдать задачу', exact:true}).click();
      await p.page
        .getByRole('dialog')
        .getByRole('button', {name: 'Отправить на проверку', exact: true})
        .click();
      await p.page.getByRole('dialog').getByText('Задача отправлена на проверку',{exact:true}).waitFor();
      await p.page.locator('#modalCloseX').click();
      await p.page.getByRole('dialog').waitFor({state: 'hidden'});
      // Re-enter through the manager's summary, just as a reviewer would.
      // The untouched fixture task is still active, but was never submitted.
      await l.page.goto(l.origin);
      await openAccountAction(l.page, 'switch');
      await l.page.getByRole('dialog').getByRole('button', {name: /^Москва(?:\s|$)/}).click();
      const newReviews = l.page.locator('[data-work-queue="tasks"]');
      await newReviews.waitFor();
      assert.equal((await newReviews.locator('strong').innerText()).trim(), '1');
      await l.page.screenshot({path: path.join(out, 'leader-work-queue.png')});
      await newReviews.click();
      const reviewList = l.page.locator('#taskList');
      await reviewList.getByText(title, {exact: true}).waitFor();
      assert.equal(await reviewList.locator('[data-task]').count(), 1);
      assert.equal(await reviewList.getByText('Подготовить вопросы к встрече', {exact: true}).count(), 0);
      await l.page.screenshot({path: path.join(out, 'leader-submissions.png')});
      await reviewList.getByText(title, {exact: true}).click();
      const review = l.page.getByRole('dialog');
      await review.getByRole('button', {name: 'Вернуть в работу', exact: true}).click();
      const reason = 'Добавьте время начала круглого стола.';
      await review.locator('#taskReturnNote').fill(reason);
      await review.locator('[data-status=in_progress]').click();
      await review.waitFor({state: 'hidden'});
      const corrected = await card(p);
      await corrected.getByText(reason, {exact: true}).waitFor();
      await p.page.screenshot({path: path.join(out, 'task-return-reason.png')});
      await corrected.getByRole('button', {name: 'Сдать задачу', exact: true}).click();
      await corrected.getByRole('button', {name: 'Отправить на проверку', exact: true}).click();
      await corrected.getByText('Задача отправлена на проверку',{exact:true}).waitFor();
      await corrected.locator('#modalCloseX').click();
      await corrected.waitFor({state: 'hidden'});
      const accept = await card(l);
      await accept.getByRole('button', {name: 'Одобрить выполнение', exact: true}).click();
      await accept.waitFor({state: 'hidden'});
      const final = await (await p.ctx.request.get(p.origin + '/api/tasks/entry/' + taskId)).json();
      assert.equal(final.item.status, 'done');
    });
    await check('M02/M14 · Группа, отказ, согласие и исключение', async () => {
      const groupName = 'Рабочая группа ' + stamp;
      const ltab = l.page.locator('[data-tab=messenger]');
      await ltab.click();
      await l.page.getByRole('button', {name: 'Новый чат', exact: true}).click();
      const d = l.page.getByRole('dialog');
      await d.getByLabel('Вид разговора').selectOption('group');
      await d.getByLabel('Название группы').fill(groupName);
      await d.getByRole('searchbox').fill(p.me.full_name);
      await d.getByRole('button', {name: p.me.full_name, exact: true}).click();
      await d.getByRole('button', {name: 'Создать группу', exact: true}).click();
      await l.room.getByRole('heading', {name: groupName, exact: true}).waitFor();
      const choices = (await (await l.ctx.request.get(l.origin + '/api/messenger/conversations')).json())
          .items,
        group = choices.find((r) => r.title === groupName);
      await toRoom(p, group.id);
      await p.room.getByRole('button', {name: 'Отклонить', exact: true}).click();
      await p.room.waitFor({state: 'hidden'});
      async function memberSheet() {
        await l.room.getByRole('button', {name: 'Действия с чатом'}).click();
        await l.page.getByRole('dialog').getByRole('button', {name: 'Участники', exact: true}).click();
        return l.page.getByRole('dialog');
      }
      const invite = await memberSheet();
      await invite.getByRole('button', {name: 'Пригласить участника', exact: true}).click();
      await l.page.getByRole('dialog').getByRole('button', {name: p.me.full_name, exact: true}).click();
      await toRoom(p, group.id);
      await p.room.getByRole('button', {name: 'Принять приглашение', exact: true}).click();
      await send(p, 'Участие подтверждаю.');
      const roster = await memberSheet();
      await roster
        .locator('.chat-member')
        .filter({hasText: p.me.full_name})
        .getByRole('button', {name: 'Исключить', exact: true})
        .click();
      await l.page.getByRole('dialog').getByRole('button', {name: 'Исключить', exact: true}).click();
      await p.room.waitFor({state: 'hidden', timeout: 22000});
      assert.equal(await p.page.getByText('Участие подтверждаю.', {exact: true}).count(), 0);
      assert.equal(await p.page.locator('.chat-row[data-room="' + group.id + '"]').count(), 0);
    });
    await check('Фильтр по названию предлагает открыть соседний список чатов', async () => {
      await p.page.goto('about:blank');
      const directory = p.origin + '/api/messenger/conversations';
      const preferences = directory + '/' + taskRoomId + '/preferences';
      const archived = await p.ctx.request.patch(preferences, {data:{archived:true}});
      assert(archived.ok());
      const {title} = await archived.json();
      assert(title);
      await p.page.goto(p.origin);
      const loaded = p.page.waitForResponse(response => response.url() === directory + '?archived=true' && response.ok());
      await p.page.locator('[data-tab=messenger]').click();
      await loaded;
      const query = p.page.getByRole('searchbox', {name:'Фильтр по названию чата'});
      await query.fill(title);
      await p.page.getByRole('button',{name:'Показать в архиве',exact:true}).click();
      const row = p.page.locator('.chat-row[data-room="' + taskRoomId + '"]');
      await row.waitFor();
      assert.equal(await query.inputValue(), title);
      const archive = p.page.getByRole('button', {name:/^Архив(?:\. Непрочитанных \d+\+?)?$/});
      const inbox = p.page.getByRole('button', {name:/^Входящие(?:\. Непрочитанных \d+\+?)?$/});
      assert.equal(await archive.getAttribute('aria-pressed'), 'true');
      // Sample both endpoints in the click task, independent of the test machine's frame rate.
      function entrySide(button, selector) {
        return button.evaluate((control, target) => {
          control.click();
          const pane = document.querySelector(target);
          const motion = pane.getAnimations().find(a => a.effect.getKeyframes().some(k => k.transform));
          if (!motion) return 0;
          motion.currentTime = 0;
          const start = pane.getBoundingClientRect().left;
          motion.finish();
          return Math.sign(start - pane.getBoundingClientRect().left);
        }, selector);
      }
      assert.equal(await entrySide(inbox, '.chat-rows'), 0, 'reduced motion');
      await p.page.emulateMedia({reducedMotion:'no-preference'});
      assert.equal(await entrySide(archive, '.chat-rows'), 1);
      assert.equal(await entrySide(archive, '.chat-rows'), 0, 'already selected');
      assert.equal(await entrySide(inbox, '.chat-rows'), -1);
      assert.equal(await entrySide(archive, '.chat-rows'), 1);
      assert.equal(await entrySide(row, '.chat-details'), 1);
      const back = p.room.getByRole('button', {name:'К списку чатов', exact:true});
      assert.equal(await entrySide(back, '.chat-list'), -1);
      assert.equal(await p.room.count(), 0);
      assert.equal(await query.inputValue(), title);
      assert.equal(await row.evaluate(node => node === document.activeElement), true);
      await p.page.emulateMedia({reducedMotion:'reduce'});
      await require('./check_chat_directory.cjs')({page:p.page, taskRoomId, title, out});
      await query.fill('несуществующее слово ' + stamp);
      await p.page.getByText('Совпадений по названию нет',{exact:true}).waitFor();
      assert((await p.ctx.request.patch(preferences, {data:{archived:false}})).ok());
    });
    await check('M09/M10 · Офлайн-черновик, перезагрузка, смена учебной личности', async () => {
      // A newer message can bring a hidden DM back to the inbox. Hide its current sequence.
      await p.page.goto('about:blank');
      // Wait off-screen so no background polling consumes the next window.
      const recentRead = p.reads.at(-100);
      const waitMs = recentRead ? recentRead + 60_000 - Date.now() : 0;
      if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
      const directory = p.origin + '/api/messenger/conversations';
      const hidden = await p.ctx.request.patch(directory + '/' + cid + '/preferences', {data: {hidden: true}});
      assert(hidden.ok(), 'Скрытие разговора, HTTP ' + hidden.status());
      const target = await hidden.json();
      assert.equal(target.id, cid);
      assert.equal(target.peer_id, l.me.id);
      for (const suffix of ['', '?archived=true']) {
        const list = await p.ctx.request.get(directory + suffix);
        assert(list.ok(), 'Список разговоров, HTTP ' + list.status());
        assert(!(await list.json()).items.some(item => item.id === cid), 'Скрытый разговор остался в списке');
      }
      const isRoomUrl = url => url.origin === p.origin && url.pathname === '/api/messenger/conversations/' + cid;
      const statuses = [];
      const record = response => {
        if (response.request().method() === 'GET' && isRoomUrl(new URL(response.url()))) statuses.push(response.status());
      };
      p.page.on('response', record);
      try {
        await p.page.route(isRoomUrl, route => route.fulfill({status: 503, json: {detail: 'Временный перерыв связи'}}), {times: 1});
        await p.page.goto(p.origin + '/?conversation=' + cid);
        await p.room.getByRole('heading', {name: target.title, exact: true}).waitFor({timeout: 22000});
        assert.deepEqual(statuses.slice(0, 2), [503, 200], 'Открытие скрытого чата должно пережить первый отказ');
      } finally {
        p.page.off('response', record);
      }
      const compose = p.room.getByRole('textbox', {name: 'Текст сообщения'});
      await p.ctx.setOffline(true);
      const secret = 'Черновик участника ' + stamp;
      await compose.fill(secret);
      await p.ctx.setOffline(false);
      await toRoom(p, cid, 'Перезагрузка с черновиком');
      assert.equal(await compose.inputValue(), secret);
      const pattern = p.origin + '/api/**';
      // Simulate changing the browser session on this origin. Both API servers are real,
      // share the demo DB, and authenticate distinct synthetic identities on loopback.
      await p.page.route(pattern, async (route) => {
        try {
          const source = new URL(route.request().url()),
            response = await route.fetch({url: l.origin + source.pathname + source.search});
          await route.fulfill({response});
        } catch (e) {
          // Navigating away cancels the previous document's outstanding long poll.
          if (!/already handled|has been closed|was disposed|aborted|cancelled/i.test(e.message)) throw e;
        }
      });
      await toRoom(p, cid, 'Вход другого владельца');
      assert.equal(await compose.inputValue(), '');
      assert.equal(
        await p.page.evaluate(
          (s) => sessionStorage.getItem('academist.messages.v1')?.includes(s) || false,
          secret
        ),
        false
      );
      await p.page.goto('about:blank');
      await p.page.unrouteAll({behavior: 'wait'});
      await toRoom(p, cid, 'Возвращение прежнего владельца');
      assert.equal(await compose.inputValue(), '');
    });
    await check('M10/M16 · Приватное уведомление очищается при отказе доступа и выходе', async () => {
      const base = '/api/messenger/conversations/' + cid;
      const prefs = await p.ctx.request.patch(p.origin + base + '/preferences', {
        data: {notify_mode: 'all', preview: true, sound: false}
      });
      assert(prefs.ok(), 'Настройки уведомлений, HTTP ' + prefs.status());
      const wake = () => p.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      async function pulse() {
        // A response already in flight can refer to the state before the test
        // message was sent. Wait for the new request triggered by this wake.
        const [request] = await Promise.all([
          p.page.waitForRequest(r => new URL(r.url()).pathname === '/api/messenger/summary'),
          wake(),
        ]);
        const reply = await request.response();
        assert(reply, 'Запрос сводки после возврата в кабинет прерван');
        return reply;
      }
      async function notify(suffix) {
        await p.page.bringToFront();
        await p.page.goto(p.origin);
        await p.page.locator('[data-tab=tasks]').click();
        await p.page.locator('#taskList').waitFor();
        const firstSummary = await pulse();
        assert.equal(firstSummary.status(), 200, 'Сводка при открытии кабинета ' + suffix);
        const claimPath = p.origin + '/api/messenger/notifications/claim';
        let refusedClaim;
        if (suffix === 'B') {
          // A scheduled pulse may claim the new message before the explicit
          // wake below. Subscribe before sending to avoid missing that 503.
          const intercepted = Promise.withResolvers();
          refusedClaim = intercepted.promise;
          await p.page.route(claimPath, async route => {
            await route.fulfill({
              status: 503, contentType: 'application/json', body: JSON.stringify({detail: 'Повторите запрос'})
            });
            intercepted.resolve();
          }, {times: 1});
        }
        const fake = 'Пункт учебной повестки ' + stamp + ' ' + suffix;
        const response = await l.ctx.request.post(l.origin + base + '/messages', {
          data: {text: fake, client_message_id: 'test-inapp-' + stamp + '-' + suffix}
        });
        assert(response.ok());
        if (refusedClaim) {
          const summary = await pulse();
          assert.equal(summary.status(),200,'Сводка после тестовой отправки');
          const item = (await summary.json()).items.find(i=>i.id===cid);
          const timer = AbortSignal.timeout(6000);
          await Promise.race([refusedClaim, new Promise(resolve=>timer.addEventListener('abort',resolve,{once:true}))]);
          if (timer.aborted) {
            const state = await p.page.evaluate(()=>({focus:document.hasFocus(), visible:document.visibilityState,
              tab:document.querySelector('#view')?.dataset.screen}));
            throw new Error('Нет запроса уведомлений после сообщения ' + suffix + ' ' +
              JSON.stringify({state,pending:item?.pending_inapp,unread:item?.notify_unread}));
          }
        }
        const snapshot = await (await pulse()).json();
        const toast = p.page.locator('[data-messenger-private-toast]').filter({hasText:fake});
        await toast.waitFor({timeout:4000}).catch(async () => {
          const seen = snapshot.items?.find(i=>i.id===cid);
          const state = await p.page.evaluate(()=>({focus:document.hasFocus(), visible:document.visibilityState,
            active:document.querySelector('[data-tab][aria-current=page]')?.dataset.tab}));
          throw new Error('Всплывающее уведомление ' + suffix + ' не появилось ' +
            JSON.stringify({state, notify:seen?.notify_seq, unread:seen?.notify_unread, preview:seen?.preview===fake}));
        });
        assert.equal(await toast.textContent(), fake);
        return toast;
      }
      const refused = await notify('A');
      await p.page.route(
        p.origin + '/api/messenger/summary',
        (r) =>
          r.fulfill({
            status: 403,
            contentType: 'application/json',
            body: JSON.stringify({detail: 'Учебный сеанс закрыт'})
          }),
        {times: 1}
      );
      assert.equal((await pulse()).status(), 403);
      await refused.waitFor({state: 'detached', timeout: 850});
      const ended = await notify('B');
      const logout = p.page.waitForResponse((r) => new URL(r.url()).pathname === '/api/auth/browser/logout');
      await openAccountAction(p.page, 'logout');
      assert((await logout).ok());
      await ended.waitFor({state: 'detached', timeout: 1000});
    });
    await toRoom(p, taskRoomId);
    const auditScript = p.origin + '/audit-fixtures/axe.js';
    await p.page.route(
      auditScript,
      (route) => route.fulfill({path: findAxe(), contentType: 'text/javascript'}),
      {times: 1}
    );
    await p.page.addScriptTag({url: auditScript});
    for (const width of [320, 390, 1280, 900]) {
      await p.page.setViewportSize({width, height: 844});
      await p.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const input = p.room.getByRole('textbox', {name:'Текст сообщения'});
      await input.clear();
      const microphone = p.room.getByRole('button', {name:'Голосовое сообщение',exact:true});
      await microphone.waitFor();
      const mic = await microphone.boundingBox();
      assert(mic && mic.width >= 44 && mic.height >= 44);
      await input.fill('Проверка');
      const geometry = await p.page.evaluate(() => {
        const bounds = (selector) => {
          const r = document.querySelector(selector).getBoundingClientRect();
          return {top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height};
        };
        const visible = (selector) => {
          const n = document.querySelector(selector),
            r = n.getBoundingClientRect(),
            x = r.left + r.width / 2,
            y = r.top + r.height / 2;
          return (
            x >= 0 &&
            x < innerWidth &&
            y >= 0 &&
            y < innerHeight &&
            n.contains(document.elementFromPoint(x, y))
          );
        };
        return {
          room: bounds('.chat-room'),
          header: bounds('.chat-room-header'),
          transcript: bounds('.chat-transcript'),
          list: bounds('.chat-rows'),
          composer: bounds('.chat-composer'),
          sendButton: bounds('.chat-send'),
          send: visible('.chat-send'),
          input: visible('.chat-compose-line textarea')
        };
      });
      (result.geometry ??= {})[width] = geometry;
      assert(geometry.input && geometry.send, 'composer controls reachable ' + width);
      const send = geometry.sendButton;
      assert(Math.abs(send.left - mic.x) <= 1 && send.right - send.left >= 44 && send.height >= 44);
      assert(
        geometry.transcript.height >= 240 && geometry.composer.bottom <= 844 && geometry.header.top >= 0,
        'visible conversation height ' + width + ': ' + JSON.stringify(geometry)
      );
      if (width >= 850) assert(geometry.list.height >= 200, 'desktop list height');
      await p.page.screenshot({path: path.join(out, 'conversation-' + width + '.png')});
      await input.fill('Первая строка\nВторая строка\nТретья строка');
      assert(await input.evaluate(field => {
        const line = field.closest('.chat-compose-line');
        const text = field.getBoundingClientRect();
        return ['.chat-attach', '.chat-send'].every(selector => {
          const action = line.querySelector(selector).getBoundingClientRect();
          return action.height >= 44 && text.height > action.height && Math.abs(text.bottom - action.bottom) <= 1;
        });
      }), 'Composer controls must stay beside the last input line at ' + width);
      await input.clear();
      assert.equal(
        await p.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        'overflow ' + width
      );
      const violations = await p.page.evaluate(async () => {
        const {violations} = await axe.run('#messengerApp', {
          runOnly: {type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']}
        });
        return violations.map((v) => ({id: v.id, impact: v.impact, nodes: v.nodes.map((n) => n.target)}));
      });
      (result.axeByWidth ??= {})[width] = violations;
      assert.deepEqual(violations, [], 'Messenger accessibility violations ' + width);
    }
    assert.deepEqual(warnings, []);
    result.status = 'passed';
  } catch (e) {
    result.status = 'failed';
    result.error = e.message;
    throw e;
  } finally {
    await browser.close();
    await fs.writeFile(path.join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});

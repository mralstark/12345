/* Mounted conversation. API results are scoped to one room and one account. */
(() => {
  'use strict';
  const dateFmt = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short', year: 'numeric'});
  const timeFmt = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit'});
  const states = {
    new: 'Новая',
    in_progress: 'В работе',
    review: 'На проверке',
    done: 'Принята',
    cancelled: 'Снята'
  };
  const delivery = {sent: 'Отправлено', delivered: 'Доставлено', read: 'Прочитано'};
  const cap = 90;
  const groupingWindow = 5 * 60 * 1000;
  function stamp(value) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  function fileKind(file) {
    if (file.type.startsWith('audio/')) return 'voice';
    return file.type.startsWith('image/') ? 'image' : 'file';
  }
  function stableId() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('');
  }
  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      throw new Error('Браузер запретил копирование. Разрешите доступ к буферу обмена.');
    }
  }
  function mount(ctx) {
    const {el, initials, button, field, input, select, status, root} = ctx;
    const life = new AbortController(),
      signal = life.signal;
    let room = ctx.room;
    const base = '/conversations/' + room.id,
      media = window.CabinetMessengerMedia.create(ctx, room.id, signal);
    const pointerKeyboard = window.matchMedia('(hover: hover) and (pointer: fine)');
    const nativeComposerSizing = CSS.supports('field-sizing', 'content');
    let draft = ctx.drafts.get(room.id),
      alive = true,
      loadingToken = 0,
      manualLoads = 0,
      syncBusy = false,
      ackBusy = false,
      sendBusy = false;
    let messages = [],
      older = null,
      later = null,
      cursor = room.cursor || 0,
      read = room.read_cursor || 0,
      received = 0;
    let listAt = 0,
      historyMode = false,
      freshCount = 0,
      anchorId = null;
    let initialized = false,
      readyToWrite = false,
      recording = false,
      recordPending = false,
      uploading = false,
      uploadAbort,
      rawFile = null;
    let voiceURL = null,
      selectedKind = null,
      historyKey = '',
      deferSync = false,
      capInfo = {};
    const valid = () => alive && !signal.aborted && ctx.valid();
    const req = (path, options = {}) => ctx.api(base + path, {signal, ...options});
    const notices = status(),
      head = el('header', 'chat-room-header'),
      wrap = el('div', 'chat-room');
    const stream = el('div', 'chat-transcript'),
      lines = el('ol', 'chat-lines'),
      olderBtn = button('Раньше', () => pageHistory('before'), {className: 'chat-page'}),
      laterBtn = button('Позже', () => pageHistory('after'), {className: 'chat-page'});
    const newer = button('К новым сообщениям', () => latest(), {className: 'chat-new', icon: 'down'});
    const composer = el('form', 'chat-composer'),
      invitation = el('div', 'chat-invitation'),
      contextBar = el('div', 'chat-context');
    const attachments = el('div', 'chat-tags'),
      composeState = el('div', 'chat-compose-state'),
      replyQuote = el('small', 'chat-reply-quote'),
      note = status(),
      confirmation = status(),
      lengthNotice = el('p', 'chat-status'),
      text = el('textarea');
    const send = el('button', 'chat-send');
    let headingText,
      subtitle,
      headingAvatar,
      presenceAt = 0,
      typingAt = 0;
    stream.tabIndex = 0;
    stream.setAttribute('role', 'region');
    stream.setAttribute('aria-label', 'История разговора');
    lines.setAttribute('aria-live', 'off');
    const pendingLine = el('div', 'chat-message chat-message--own chat-pending');
    pendingLine.hidden = true;
    stream.append(olderBtn, lines, laterBtn, pendingLine);
    olderBtn.hidden = laterBtn.hidden = true;
    newer.hidden = true;
    text.rows = 1;
    text.placeholder = 'Сообщение';
    text.setAttribute('aria-label', 'Текст сообщения');
    lengthNotice.id = 'chat-text-limit';
    lengthNotice.hidden = true;
    lengthNotice.setAttribute('role', 'status');
    text.setAttribute('aria-describedby', lengthNotice.id);
    text.value = draft.text || '';
    confirmation.classList.add('sr-only');
    composer.setAttribute('aria-label', 'Новое сообщение');
    send.type = 'submit';
    send.hidden = true;
    send.title = 'Отправить сообщение';
    send.setAttribute('aria-label', 'Отправить сообщение');
    send.append(ctx.icon('send'));
    const attach = button('Добавить к сообщению', openAttachments, {className: 'chat-attach', icon: 'file', iconOnly: true});
    const mic = button('Голосовое сообщение', voiceMenu, {className: 'chat-mic', icon: 'mic', iconOnly: true});
    attach.setAttribute('aria-haspopup', 'dialog');
    mic.setAttribute('aria-haspopup', 'dialog');
    const filePicker = input('file'),
      voicePicker = input('file');
    filePicker.hidden = voicePicker.hidden = true;
    filePicker.accept = window.CabinetMessengerMedia.fileTypes;
    voicePicker.accept = window.CabinetMessengerMedia.audioTypes;
    for (const picker of [filePicker, voicePicker])
      picker.onchange = () => {
        const file = picker.files[0];
        picker.value = '';
        if (!file) return;
        rememberFile(file, picker === voicePicker ? 'voice' : fileKind(file));
        void upload();
      };
    const composeLine = el('div', 'chat-compose-line');
    const action = el('div', 'chat-compose-action');
    action.append(mic, send);
    composeLine.append(attach, text, action);
    composer.append(composeState, attachments, filePicker, voicePicker, composeLine, lengthNotice, note, confirmation);
    root.replaceChildren(wrap);
    wrap.append(head, contextBar, notices, stream, newer, invitation, composer);
    function save() {
      if (valid()) ctx.drafts.set(room.id, draft);
    }
    function rememberFile(file, kind) {
      rawFile = file;
      selectedKind = kind;
      ctx.drafts.select(room.id, file, kind);
      if (file) draft.selection = {name: file.name, kind};
      else delete draft.selection;
      save();
    }
    function disconnect(message) {
      if (valid()) ctx.revoked(message);
    }
    function failure(e, target = notices) {
      if (!valid()) return;
      if ([401, 403, 404].includes(e.status)) {
        disconnect(e.message);
        return;
      }
      target.textContent = e.message || 'Нет ответа. Повторите ещё раз.';
    }
    function roomTitle() {
      if (!headingText) {
        const label = el('div', 'chat-room-name');
        const identity = el('div', 'chat-room-identity');
        headingAvatar = el('span', 'chat-avatar');
        headingAvatar.classList.add('chat-avatar--' + room.id % 4);
        headingAvatar.setAttribute('aria-hidden', 'true');
        headingText = el('h2');
        headingText.tabIndex = -1;
        subtitle = el('small');
        label.append(headingText, subtitle);
        identity.append(headingAvatar, label);
        head.append(
          button(ctx.backLabel, ctx.back, {icon: 'back', iconOnly: true}),
          identity,
          button('Действия с чатом', roomMenu, {icon: 'more', iconOnly: true})
        );
      }
      headingText.textContent = room.title || ctx.kinds[room.kind] || 'Разговор';
      headingText.title = headingText.textContent;
      headingAvatar.textContent = initials(headingText.textContent);
      subtitle.textContent = ctx.kinds[room.kind] || 'Разговор';
      subtitle.classList.remove('chat-presence');
      contextBar.replaceChildren();
      contextBar.hidden = true;
      if (room.kind === 'task' && room.task) {
        const t = room.task,
          due = t.deadline ? stamp(t.deadline) : null;
        const caption = [
          states[t.status] || t.status,
          t.assignee_name,
          due ? 'до ' + dateFmt.format(due) : ''
        ]
          .filter(Boolean)
          .join(' · ');
        contextBar.hidden = false;
        contextBar.append(
          el('span', '', caption),
          button('К задаче', () => ctx.task(t.id), {className: 'chat-link'})
        );
      } else if (room.kind === 'announcements' && room.context_id) {
        contextBar.hidden = false;
        contextBar.append(
          button('Открыть публикацию', () => ctx.openPost(room.context_id), {className: 'chat-link'})
        );
      }
    }
    function setConsent() {
      const previous = readyToWrite;
      readyToWrite = Boolean(room.can_write);
      composer.hidden = !readyToWrite || room.kind === 'announcements';
      invitation.replaceChildren();
      invitation.hidden = true;
      if (room.state === 'pending') {
        invitation.hidden = false;
        invitation.append(el('p', '', 'Вас пригласили в этот чат.'));
        invitation.append(
          button(
            'Принять приглашение',
            async () => {
              await req('/accept', {method: 'POST'});
              await ctx.refreshList();
              await load();
            },
            {className: 'chat-primary'}
          ),
          button('Отклонить', async () => {
            await req('/decline', {method: 'POST'});
            disconnect('Приглашение отклонено.');
            await ctx.refreshList();
          })
        );
      } else if (room.awaiting_acceptance) {
        invitation.hidden = false;
        invitation.append(el('p', '', 'Запрос отправлен. Переписка откроется после принятия.'));
      } else if (room.kind === 'announcements') {
        invitation.hidden = false;
        if (readyToWrite)
          invitation.append(
            button(
              'Опубликовать ссылку на объявление',
              async () => {
                if (!draft.pending)
                  draft.pending = {client_message_id: stableId(), text: '', linked_news_id: room.context_id};
                save();
                await transmit(true);
                if (valid() && !draft.pending) notices.textContent = 'Объявление опубликовано.';
              },
              {className: 'chat-primary'}
            )
          );
        else invitation.append(el('p', '', 'Сообщения публикует автор объявления.'));
      } else if (!readyToWrite) {
        invitation.hidden = false;
        invitation.append(el('p', '', 'Чат открыт для чтения.'));
      }
      if (previous && !readyToWrite) {
        media.cancelRecording();
        uploadAbort?.abort();
        rawFile = null;
        draft = {text: '', mentions: [], files: []};
        ctx.drafts.remove(room.id);
        text.value = '';
      }
      paintComposer();
    }
    function nearBottom() {
      return stream.scrollHeight - stream.scrollTop - stream.clientHeight < 45;
    }
    function visibleAnchor() {
      const top = stream.getBoundingClientRect().top;
      return [...lines.children].find((n) => n.getBoundingClientRect().bottom >= top + 10);
    }
    function restoreAnchor(id, offset) {
      const n = lines.querySelector('[data-id="' + Number(id) + '"]');
      if (n) stream.scrollTop += n.getBoundingClientRect().top - stream.getBoundingClientRect().top - offset;
    }
    async function acknowledge() {
      if (
        !valid() ||
        ackBusy ||
        !initialized ||
        document.hidden ||
        !messages.length ||
        room.state === 'pending' ||
        room.awaiting_acceptance
      )
        return;
      ackBusy = true;
      try {
        const last = messages.at(-1).seq;
        if (last > received) {
          await req('/delivered', {method: 'POST', body: {cursor: last}});
          if (valid()) received = last;
        }
        if (
          !valid() ||
          document.hidden ||
          document.body.classList.contains('has-modal') ||
          historyMode ||
          !nearBottom() ||
          stream.clientHeight <= 0
        )
          return;
        const elem = lines.lastElementChild,
          rect = elem?.getBoundingClientRect(),
          box = stream.getBoundingClientRect();
        if (
          !rect ||
          rect.bottom > box.bottom + 2 ||
          rect.bottom <= box.top ||
          !stream.getClientRects().length
        )
          return;
        if (last > read) {
          await req('/read', {method: 'POST', body: {cursor: last}});
          if (valid()) read = last;
        }
      } catch (e) {
        if ([401, 403, 404].includes(e.status)) failure(e);
      } finally {
        ackBusy = false;
      }
    }
    stream.onscroll = () => {
      if (nearBottom() && !historyMode) void acknowledge();
    };
    function historySignature(rows) {
      // Reactions, delivery and quoted text can change independently of the original message version.
      return JSON.stringify(rows);
    }
    function renderLines({stick = false, focusId = null} = {}) {
      if (!valid()) return;
      if (draft.reply) updateReplyQuote();
      if (draft.pending && messages.some((m) =>
        m.author_id === ctx.actor && m.client_message_id === draft.pending.client_message_id)) {
        pendingLine.hidden = true;
        pendingLine.replaceChildren();
      }
      const sig = historySignature(messages);
      const first = visibleAnchor(),
        old = first?.dataset.id,
        offset = first ? first.getBoundingClientRect().top - stream.getBoundingClientRect().top : 0;
      const focused = document.activeElement?.closest('[data-id]')?.dataset.id;
      olderBtn.hidden = !older;
      laterBtn.hidden = !later;
      if (sig !== historyKey) {
        historyKey = sig;
        lines.replaceChildren();
        let day = '';
        let previous = null;
        for (const m of messages) {
          const item = el('li', 'chat-message' + (m.author_id === ctx.actor ? ' chat-message--own' : ''));
          item.dataset.id = m.id;
          const when = stamp(m.created_at),
            tag = when ? dateFmt.format(when) : '';
          const grouped = tag && tag === day && previous?.when &&
            !m.deleted && !previous.message.deleted && m.author_id === previous.message.author_id &&
            when - previous.when <= groupingWindow;
          if (tag && tag !== day) {
            item.append(el('div', 'chat-day', tag));
            day = tag;
          }
          const bubble = el('article', 'chat-bubble');
          item.append(bubble);
          if (grouped) {
            item.classList.add('chat-message--continued');
            previous.item.classList.add('chat-message--continuing');
          }
          if (m.author_id !== ctx.actor && room.kind !== 'direct' && !grouped)
            bubble.append(el('strong', 'chat-author', m.author_name || 'Участник'));
          if (m.reply && !m.deleted)
            bubble.append(
              button(
                m.reply.deleted ? 'Ответ на удалённое сообщение' : 'Ответ: ' + (m.reply.text || 'Вложение'),
                () => load(m.reply.id),
                {className: 'chat-quote'}
              )
            );
          if (m.deleted) bubble.append(el('em', 'chat-muted', 'Сообщение удалено'));
          else {
            if (m.pinned) bubble.append(el('small', 'chat-muted', 'Закреплено'));
            if (m.text) {
              const body = el('p', 'chat-body');
              const hit = ctx.searchHit;
              const ranges = hit?.id === m.id && hit.version === m.version ? hit.ranges : null;
              body.append(ctx.markedText(m.text, ranges));
              bubble.append(body);
            }
            for (const f of m.attachments || [])
              bubble.append(
                button(
                  (f.kind === 'voice' ? 'Голосовое сообщение' : f.filename) +
                    ' · ' +
                    window.CabinetMessengerMedia.size(f.size_bytes),
                  () => showFile(f),
                  {className: 'chat-file', icon: f.kind === 'voice' ? 'mic' : 'file'}
                )
              );
            if (m.linked_news_id)
              bubble.append(
                button('Открыть публикацию', () => ctx.openPost(m.linked_news_id), {className: 'chat-link'})
              );
            if (m.mention_ids?.includes(ctx.actor))
              bubble.append(el('small', 'chat-mention', 'Упомянули вас'));
          }
          const footer = el('div', 'chat-message-meta'),
            time = el('time', '', when ? timeFmt.format(when) : '');
          if (when) time.dateTime = when.toISOString();
          footer.append(time);
          if (m.edited_at && !m.deleted) footer.append(el('span', '', 'Изменено'));
          else if (bubble.lastElementChild?.classList.contains('chat-body')) bubble.classList.add('chat-bubble--text');
          if (m.author_id === ctx.actor && !m.deleted) {
            const state = delivery[m.delivery] ? m.delivery : 'sent';
            const label = delivery[state];
            const receipt = el('span', 'chat-receipt chat-receipt--' + state);
            receipt.title = label;
            receipt.append(ctx.icon(state === 'sent' ? 'check' : 'checks'), el('span', 'sr-only', label));
            footer.append(receipt);
          }
          if (!m.deleted) {
            const actions = button('Действия с сообщением', () => messageMenu(m), {
              className: 'chat-msg-actions',
              icon: 'more',
              iconOnly: true
            });
            actions.setAttribute('aria-haspopup', 'dialog');
            footer.append(actions);
          }
          bubble.append(footer);
          if (!m.deleted && m.reactions?.length) {
            const reacts = el('div', 'chat-reactions');
            for (const r of m.reactions) {
              const act = button(r.emoji + ' ' + r.count, () => reaction(m, r.emoji, !r.mine), {
                className: 'chat-reaction'
              });
              act.setAttribute('aria-pressed', String(r.mine));
              act.disabled = !room.can_write;
              reacts.append(act);
            }
            bubble.append(reacts);
          }
          lines.append(item);
          previous = {message: m, item, when};
        }
        if (!messages.length && room.state === 'active' && !room.awaiting_acceptance)
          lines.append(el('li', 'chat-centered', 'Сообщений пока нет'));
        if (focused)
          lines
            .querySelector('[data-id="' + Number(focused) + '"] .chat-msg-actions')
            ?.focus({preventScroll: true});
      }
      if (focusId) {
        const target = lines.querySelector('[data-id="' + Number(focusId) + '"]');
        if (target) {
          const match = target.querySelector('.chat-match') || target;
          stream.scrollTop += match.getBoundingClientRect().top - stream.getBoundingClientRect().top - 32;
          target.classList.add('chat-anchor');
        }
      } else if (stick) stream.scrollTop = stream.scrollHeight;
      else if (old) restoreAnchor(old, offset);
      newer.hidden = !historyMode && !freshCount;
      newer.lastChild.textContent = freshCount ? 'Новые сообщения · ' + freshCount : 'К новым сообщениям';
      void acknowledge();
    }
    async function load(around = null, quiet = false) {
      if (!valid() || room.state === 'pending' || room.awaiting_acceptance) return;
      const version = quiet ? loadingToken : ++loadingToken,
        stick = !historyMode && nearBottom();
      if (!quiet) manualLoads++;
      if (!quiet) notices.textContent = 'Загружаем переписку…';
      try {
        const data = await req('/messages?limit=40' + (around ? '&around=' + Number(around) : ''));
        if (!valid() || version !== loadingToken) return;
        messages = data.items || [];
        older = data.next_before;
        const last = messages.at(-1)?.seq;
        later = around && last && last < room.latest_seq ? last : null;
        historyMode = Boolean(around);
        anchorId = around;
        initialized = true;
        if (!quiet || notices.textContent === 'Загружаем переписку…') notices.textContent = '';
        if (!historyMode) freshCount = 0;
        renderLines({stick: !around && (stick || !quiet), focusId: quiet ? null : around});
      } catch (e) {
        if (quiet) throw e;
        if (valid() && version === loadingToken) failure(e);
      } finally {
        if (!quiet) manualLoads--;
      }
    }
    async function pageHistory(direction) {
      const backwards = direction === 'before';
      const boundary = backwards ? older : later;
      if (!boundary) return;
      const token = ++loadingToken;
      manualLoads++;
      try {
        const data = await req('/messages?limit=40&' + direction + '=' + Number(boundary));
        if (!valid() || token !== loadingToken) return;
        const ordered = backwards ? [...data.items, ...messages] : [...messages, ...data.items];
        const combined = [...new Map(ordered.map(m => [m.id, m])).values()];
        const clipped = combined.length > cap;
        messages = backwards ? combined.slice(0, cap) : combined.slice(-cap);
        if (backwards) {
          older = data.next_before;
          if (clipped) later = messages.at(-1).seq;
        } else {
          later = data.next_after;
          if (clipped) older = messages[0].seq;
        }
        historyMode = backwards || Boolean(later);
        anchorId = visibleAnchor()?.dataset.id;
        const focusedButton = document.activeElement;
        renderLines();
        if ((focusedButton === olderBtn || focusedButton === laterBtn) && focusedButton.hidden) {
          stream.focus({preventScroll: true});
        }
      } catch (error) {
        if (valid() && token === loadingToken) failure(error);
      } finally {
        manualLoads--;
      }
    }
    async function latest() {
      historyMode = false;
      await load();
    }
    async function repeatVisible() {
      if (!messages.length || (!historyMode && nearBottom())) {
        await load(messages.length ? null : anchorId, true);
        return;
      }
      // Refresh exactly the retained slice. Re-centering around the top visible
      // row on each receipt discarded pages the reader had just requested.
      const token = loadingToken;
      const data = await req('/messages?limit=' + messages.length + '&after=' + (messages[0].seq - 1));
      if (!valid() || token !== loadingToken || manualLoads) return;
      messages = data.items;
      older = data.next_before;
      later = data.next_after;
      historyMode = historyMode || Boolean(later);
      renderLines();
    }
    async function sync() {
      if (!valid() || syncBusy || document.hidden || room.state === 'pending' || room.awaiting_acceptance)
        return;
      syncBusy = true;
      try {
        if (Date.now() - presenceAt > 14000 && room.can_write) {
          presenceAt = Date.now();
          await req('/presence', {method: 'POST', body: {typing: false}});
        }
        const members = await req('/presence');
        if (!valid()) return;
        const present = members.items || [];
        const online = room.kind === 'direct' ? 'В сети' : 'В сети · ' + present.length;
        subtitle.classList.toggle('chat-presence', present.length > 0);
        subtitle.textContent = present.some((member) => member.typing)
          ? 'Печатает…'
          : present.length
            ? online
            : ctx.kinds[room.kind] || 'Разговор';
        const wait = present.length ? 2 : 6;
        const events = await req('/events?after=' + Number(cursor) + '&wait=' + wait);
        if (!valid()) return;
        const haveChanges = events.reset || events.events?.length;
        if (haveChanges || deferSync) {
          if (manualLoads) return true;
          const foregroundToken = loadingToken;
          const atEnd = nearBottom() && !historyMode;
          if (events.reset) {
            messages = [];
            if (draft.reply) updateReplyQuote();
            historyKey = '';
            lines.replaceChildren();
            if (!document.hidden) notices.textContent = 'Обновляем историю…';
          }
          const additions = (events.events || []).filter(
            (e) => e.kind === 'message' || e.kind === 'message.created'
          ).length;
          await repeatVisible();
          if (!valid() || foregroundToken !== loadingToken) return true;
          if (!atEnd && additions) {
            freshCount += additions;
            renderLines();
          }
          deferSync = false;
          notices.textContent = '';
        }
        cursor = Math.max(cursor, Number(events.cursor) || 0);
        if (valid()) await acknowledge();
        return true;
      } catch (e) {
        if (valid()) failure(e);
      } finally {
        syncBusy = false;
      }
    }
    async function mutate(path, method, body) {
      const data = await req(path, {method, body});
      if (valid()) {
        deferSync = true;
        await sync();
      }
      return data;
    }
    function reaction(m, emoji, enabled) {
      return mutate(
        '/messages/' + m.id + '/reactions/' + encodeURIComponent(emoji),
        enabled ? 'PUT' : 'DELETE'
      );
    }
    function dialog(title, build) {
      ctx.sheet(title, (body, msg, scope) => {
        if (valid()) return build(body, msg, scope);
      });
    }
    function confirm(title, description, label, run) {
      dialog(title, (body, msg) => {
        body.append(
          el('p', '', description),
          button(
            label,
            async () => {
              await run();
              if (valid()) ctx.closeModal(true);
            },
            {className: 'chat-danger'}
          )
        );
      });
    }
    async function showFile(f) {
      dialog(f.kind === 'voice' ? 'Голосовое сообщение' : f.filename, async (body, msg, scope) => {
        msg.textContent = 'Открываем файл…';
        const url = await media.get(f);
        if (!valid() || scope.aborted) {
          media.release(url);
          return;
        }
        scope.addEventListener('abort', () => media.release(url), {once: true});
        msg.textContent = '';
        if (f.kind === 'image') {
          const img = el('img', 'chat-image');
          img.alt = f.filename;
          img.src = url;
          body.append(img);
        } else if (f.kind === 'voice') {
          const audio = el('audio');
          audio.controls = true;
          audio.preload = 'metadata';
          audio.src = url;
          body.append(audio);
        }
        const link = el('a', 'chat-button', 'Сохранить файл');
        link.href = url;
        link.download = f.filename;
        body.append(link);
      });
    }
    function canReply(m) {
      return valid() && !m.deleted && room.can_write && room.kind !== 'announcements';
    }
    function replyTo(m) {
      if (!canReply(m)) return;
      if (draft.pending) throw new Error('Сначала подтвердите предыдущую отправку.');
      draft.reply = m.id;
      draft.edit = null;
      save();
      paintComposer();
      text.focus({preventScroll: true});
    }
    function targetedMessage(event) {
      if (event.target.closest('button, a, input, textarea, audio, video')) return null;
      const item = event.target.closest('.chat-bubble')?.closest('li[data-id]');
      const message = item && messages.find(m => m.id === Number(item.dataset.id));
      return message && lines.contains(item) ? {item, message} : null;
    }
    let replySwipe = null, holdTimer;
    function resetReplySwipe() {
      clearTimeout(holdTimer);
      replySwipe?.item.style.removeProperty('--chat-reply-offset');
      replySwipe = null;
    }
    function currentMessageRow(id) {
      // Delivery updates can replace the original bubble during a touch.
      return lines.querySelector('li[data-id="' + Number(id) + '"]');
    }
    function openBubbleMenu(id, touch) {
      if (!valid() || document.hidden || document.body.classList.contains('has-modal')) return;
      const actions = currentMessageRow(id)?.querySelector('.chat-msg-actions');
      if (!actions) return;
      actions.focus({preventScroll: true});
      actions.click();
      if (!touch) return;
      // The WebView may deliver the release click to an action underneath the
      // finger in the newly opened sheet. A fresh press always starts normally.
      const release = event => {
        if (event.type === 'click') {
          if (!event.isTrusted || !event.detail) return;
          if (event.pointerId === touch.id ||
              (Math.abs(event.clientX - touch.x) < 12 && Math.abs(event.clientY - touch.y) < 12)) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        }
        document.removeEventListener('click', release, true);
        document.removeEventListener('pointerdown', release, true);
      };
      document.addEventListener('click', release, {capture:true, signal});
      document.addEventListener('pointerdown', release, {capture:true, signal});
    }
    lines.addEventListener('contextmenu', event => {
      const target = targetedMessage(event);
      if (!target || target.message.deleted || document.getSelection()?.toString()) return;
      event.preventDefault();
      const touch = replySwipe;
      resetReplySwipe();
      openBubbleMenu(target.message.id, touch);
    }, {signal});
    lines.addEventListener('keydown', event => {
      if (!event.target.matches('.chat-msg-actions')) return;
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
      event.preventDefault();
      event.target.click();
    }, {signal});
    lines.addEventListener('pointerdown', event => {
      resetReplySwipe();
      if (event.pointerType !== 'touch' || !event.isPrimary) return;
      const target = targetedMessage(event);
      if (!target || target.message.deleted) return;
      replySwipe = {...target, id: event.pointerId, x: event.clientX, y: event.clientY};
      if (event.isTrusted) lines.setPointerCapture(event.pointerId);
      holdTimer = setTimeout(() => {
        const touch = replySwipe;
        resetReplySwipe();
        if (!document.getSelection()?.toString()) openBubbleMenu(target.message.id, touch);
      }, 480);
    }, {signal});
    lines.addEventListener('pointermove', event => {
      if (replySwipe?.id !== event.pointerId) return;
      const left = replySwipe.x - event.clientX;
      const vertical = Math.abs(replySwipe.y - event.clientY);
      if (Math.abs(left) > 8 || vertical > 8) clearTimeout(holdTimer);
      if (vertical > 15 && vertical > left) resetReplySwipe();
      else if (left > 12 && !draft.pending && canReply(replySwipe.message)) {
        replySwipe.item.style.setProperty('--chat-reply-offset', -Math.min(left * .65, 50) + 'px');
      } else replySwipe.item.style.removeProperty('--chat-reply-offset');
    }, {signal, passive: true});
    lines.addEventListener('pointerup', event => {
      if (replySwipe?.id !== event.pointerId) return;
      const {x, y, message} = replySwipe;
      resetReplySwipe();
      if (draft.pending || x - event.clientX < 60 || Math.abs(y - event.clientY) > 30) return;
      const current = messages.find(candidate => candidate.id === message.id);
      if (current && currentMessageRow(current.id)) replyTo(current);
    }, {signal});
    lines.addEventListener('pointercancel', resetReplySwipe, {signal});
    lines.addEventListener('lostpointercapture', event => {
      if (event.target === lines && replySwipe?.id === event.pointerId) resetReplySwipe();
    }, {signal});
    function messageMenu(m) {
      dialog('Сообщение', (body, msg) => {
        const tools = el('div', 'chat-options chat-message-options');
        body.append(tools);
        const add = (name, icon, action) => tools.append(button(name, action, {
          className: icon === 'trash' ? 'chat-option chat-danger' : 'chat-option', icon
        }));
        if (room.can_write && room.kind !== 'announcements') {
          add('Ответить', 'reply', () => {
            if (draft.pending) throw new Error('Сначала подтвердите предыдущую отправку.');
            ctx.closeModal(true);
            replyTo(m);
          });
          const emojis = el('div', 'chat-reactions');
          for (const emoji of ['👍', '❤️', '👏', '🎉', '👀', '✅'])
            emojis.append(
              button(
                emoji,
                async () => {
                  await reaction(m, emoji, !m.reactions?.find((r) => r.emoji === emoji)?.mine);
                  if (valid()) ctx.closeModal(true);
                },
                {className: 'chat-reaction'}
              )
            );
          tools.prepend(emojis);
        }
        if (m.text)
          add('Копировать текст', 'copy', async () => {
            await copy(m.text);
            ctx.closeModal(true);
            ctx.toast('Текст скопирован');
          });
        add('Скопировать ссылку', 'link', async () => {
          const url = new URL('/', location.origin);
          url.searchParams.set('conversation', room.id);
          url.searchParams.set('message', m.id);
          await copy(url.href);
          ctx.closeModal(true);
          ctx.toast('Ссылка скопирована');
        });
        if (room.can_pin || room.can_manage || (room.kind === 'direct' && room.can_write))
          add(m.pinned ? 'Открепить' : 'Закрепить', 'pin', async () => {
            await mutate('/messages/' + m.id + '/pin', m.pinned ? 'DELETE' : 'PUT');
            if (valid()) ctx.closeModal(true);
          });
        const age = Date.now() - (stamp(m.created_at)?.getTime() || 0);
        if (m.author_id === ctx.actor && room.can_write && age < 24 * 3600000) {
          if (room.kind !== 'announcements')
            add('Редактировать', 'compose', () => {
              if (draft.pending || draft.text || draft.files?.length)
                throw new Error('Сначала отправьте или очистите черновик.');
              ctx.closeModal(true);
              draft.edit = {id: m.id, version: m.version};
              draft.text = m.text;
              draft.reply = null;
              text.value = m.text;
              save();
              paintComposer();
              text.focus();
            });
          add('Удалить для всех', 'trash', () =>
            confirm(
              'Удалить сообщение?',
              'В истории останется отметка об удалении.',
              'Удалить для всех',
              () => mutate('/messages/' + m.id, 'DELETE', {version: m.version})
            )
          );
        }
        if (m.author_id !== ctx.actor)
          add('Пожаловаться', 'flag', () =>
            dialog('Жалоба на сообщение', (box) => {
              const reason = el('textarea');
              reason.rows = 3;
              reason.maxLength = 1000;
              box.append(
                field('Причина жалобы', reason),
                button(
                  'Передать на рассмотрение',
                  async () => {
                    if (!reason.value.trim()) throw new Error('Укажите причину.');
                    await req('/messages/' + m.id + '/report', {
                      method: 'POST',
                      body: {reason: reason.value.trim()}
                    });
                    if (valid()) {
                      ctx.closeModal(true);
                      ctx.toast('Жалоба передана');
                    }
                  },
                  {className: 'chat-primary'}
                )
              );
            })
          );
      });
    }
    async function pref(changes) {
      const updated = await req('/preferences', {method: 'PATCH', body: changes});
      if (!valid()) return;
      if (updated?.id) room = updated;
      await ctx.refreshList();
    }
    function members() {
      dialog('Участники чата', async (body, msg, scope) => {
        const members = await req('/members', {signal: scope});
        if (scope.aborted || !valid()) return;
        for (const person of members.items || []) {
          const row = el('div', 'chat-member');
          row.append(
            el('strong', '', person.name),
            el(
              'small',
              '',
              person.state === 'pending'
                ? 'Приглашение отправлено'
                : {owner: 'Владелец', admin: 'Администратор', member: 'Участник'}[person.role] || ''
            )
          );
          if (room.can_manage && person.id !== ctx.actor && person.role !== 'owner') {
            if (room.role === 'owner')
              row.append(
                button(
                  person.role === 'admin' ? 'Снять полномочия' : 'Назначить администратором',
                  async () => {
                    await req('/members/' + person.id + '/admin', {
                      method: person.role === 'admin' ? 'DELETE' : 'PUT'
                    });
                    if (valid()) membersDialog();
                  },
                  {className: 'chat-link'}
                )
              );
            row.append(
              button(
                'Исключить',
                () =>
                  confirm('Исключить участника?', person.name + ' потеряет доступ к чату.', 'Исключить', () =>
                    req('/members/' + person.id, {method: 'DELETE'})
                  ),
                {className: 'chat-link'}
              )
            );
          }
          body.append(row);
        }
        if (room.can_manage)
          body.append(
            button('Пригласить участника', () =>
              choosePerson('Пригласить в группу', async (person) => {
                await req('/members', {method: 'POST', body: {user_id: person.id}});
                if (valid()) {
                  ctx.closeModal(true);
                  ctx.toast('Приглашение отправлено');
                }
              })
            )
          );
      });
    }
    const membersDialog = members;
    function choosePerson(title, act, mention = false) {
      dialog(title, async (body, msg, scope) => {
        const q = input('search', 'Имя или фамилия'),
          choices = el('div', 'chat-options');
        body.append(field('Найти участника', q), choices);
        let n = 0,
          timer;
        async function run() {
          const token = ++n;
          try {
            const data = await (mention
              ? req('/members', {signal: scope})
              : ctx.api('/contacts?q=' + encodeURIComponent(q.value.trim()), {signal: scope}));
            if (scope.aborted || !valid() || token !== n) return;
            choices.replaceChildren();
            msg.textContent = '';
            for (const p of data.items || [])
              if (
                p.id !== ctx.actor &&
                (!mention ||
                  (p.state === 'active' &&
                    p.name.toLocaleLowerCase('ru').includes(q.value.toLocaleLowerCase('ru'))))
              )
                choices.append(button(p.name, () => act(p), {className: 'chat-option'}));
            if (!choices.childElementCount) msg.textContent = 'Участники не найдены.';
          } catch (e) {
            if (!scope.aborted && token === n) msg.textContent = e.message;
          }
        }
        q.oninput = () => {
          ++n;
          clearTimeout(timer);
          timer = setTimeout(run, 180);
        };
        scope.addEventListener('abort', () => clearTimeout(timer), {once: true});
        await run();
      });
    }
    function notifications() {
      dialog('Уведомления', (body) => {
        const mode = select(
          [
            ['all', 'Все сообщения'],
            ['mentions', 'Только упоминания'],
            ['off', 'Выключены']
          ],
          room.notify_mode
        );
        const sound = input('checkbox'),
          preview = input('checkbox'),
          hours = [
            ['', 'Без ограничения'],
            ...Array.from({length: 24}, (_, n) => [String(n), String(n).padStart(2, '0') + ':00'])
          ];
        sound.checked = Boolean(room.sound);
        preview.checked = Boolean(room.preview);
        const start = select(hours, room.quiet_from),
          end = select(hours, room.quiet_to);
        body.append(
          field('Когда уведомлять', mode),
          field('Звук', sound),
          field(
            'Показывать фрагмент сообщения в списке чатов и уведомлениях, в том числе в Telegram',
            preview
          ),
          field('Тихий период с (UTC)', start),
          field('До (UTC)', end),
          button(
            'Сохранить',
            async () => {
              if ((start.value === '') !== (end.value === ''))
                throw new Error('Укажите обе границы тихого периода.');
              await pref({
                notify_mode: mode.value,
                sound: sound.checked,
                preview: preview.checked,
                quiet_from: start.value === '' ? null : Number(start.value),
                quiet_to: end.value === '' ? null : Number(end.value)
              });
              if (valid()) {
                ctx.closeModal(true);
                ctx.toast('Настройки сохранены');
              }
            },
            {className: 'chat-primary'}
          )
        );
      });
    }
    function roomMenu() {
      dialog(room.title || 'Разговор', (body) => {
        const box = el('div', 'chat-options');
        body.append(box);
        const add = (name, action) => box.append(button(name, action, {className: 'chat-option'}));
        if (room.state === 'active' && !room.awaiting_acceptance) {
          add('Поиск в чате', () => ctx.search(room.id));
          add('Участники', members);
          add('Уведомления', notifications);
          add(room.pinned ? 'Открепить чат' : 'Закрепить чат', async () => {
            await pref({pinned: !room.pinned});
            if (valid()) ctx.closeModal(true);
          });
          add(room.archived ? 'Вернуть во входящие' : 'В архив', async () => {
            await pref({archived: !room.archived});
            if (valid()) {
              ctx.closeModal(true);
              ctx.back();
            }
          });
          add('Убрать из моего списка', () =>
            confirm(
              'Убрать чат из списка?',
              'Он появится снова со следующим сообщением. История сохранится.',
              'Убрать',
              async () => {
                await req('/preferences', {method: 'PATCH', body: {hidden: true}});
                if (valid()) {
                  ctx.closeModal(true);
                  ctx.back();
                  await ctx.refreshList();
                }
              }
            )
          );
        }
        if (room.can_manage)
          add('Настройки группы', () =>
            dialog('Настройки группы', (node) => {
              const t = input('text');
              t.value = room.title;
              t.maxLength = 120;
              const history = input('checkbox');
              history.checked = Boolean(room.share_history);
              node.append(
                field('Название', t),
                field('Открывать новым участникам раннюю историю', history),
                button(
                  'Сохранить',
                  async () => {
                    if (!t.value.trim()) throw new Error('Введите название.');
                    await pref({title: t.value.trim(), share_history: history.checked});
                    if (valid()) ctx.closeModal(true);
                  },
                  {className: 'chat-primary'}
                )
              );
            })
          );
        if (room.kind === 'direct' && room.peer_id)
          add('Заблокировать собеседника', () =>
            confirm(
              'Заблокировать собеседника?',
              'Чат закроется для обоих участников.',
              'Заблокировать',
              async () => {
                await ctx.api('/blocks/' + room.peer_id, {method: 'PUT'});
                disconnect('Собеседник заблокирован.');
                await ctx.refreshList();
              }
            )
          );
        if (room.kind === 'group' && room.role !== 'owner')
          add('Выйти из группы', () =>
            confirm(
              'Выйти из группы?',
              'Для возвращения понадобится новое приглашение.',
              'Выйти',
              async () => {
                await req('/leave', {method: 'POST'});
                disconnect('Вы вышли из группы.');
                await ctx.refreshList();
              }
            )
          );
      });
    }
    function openAttachments() {
      dialog('Добавить к сообщению', (body) => {
        body.append(
          button('Прикрепить файл', () => {
            ctx.closeModal(true);
            filePicker.click();
          }, {icon: 'file'}),
          button('Упомянуть участника', () =>
            choosePerson(
              'Упомянуть участника',
              (p) => {
                if (!(draft.mentions || []).some((v) => v.id === p.id))
                  draft.mentions = [...(draft.mentions || []), {id: p.id, name: p.name}];
                save();
                paintComposer();
                ctx.closeModal(true);
                text.focus();
              },
              true
            )
          ),
          button('Прикрепить аудиофайл', () => {
            ctx.closeModal(true);
            voicePicker.click();
          })
        );
        if (mic.hidden) body.append(button('Голосовое сообщение', voiceMenu, {icon: 'mic'}));
      });
    }
    function voiceMenu() {
      dialog('Голосовое сообщение', (body) => {
        if (navigator.mediaDevices?.getUserMedia && window.MediaRecorder && isSecureContext)
          body.append(
            button(
              'Начать запись',
              async () => {
                ctx.closeModal(true);
                recordPending = true;
                paintComposer();
                note.textContent = 'Ожидаем разрешения на микрофон…';
                try {
                  const started = await media.record(
                    capInfo.voice_seconds || 300,
                    capInfo.voice_formats || ['audio/wav'],
                    (file) => {
                      if (!valid()) return;
                      recording = false;
                      rememberFile(file, 'voice');
                      voiceURL = media.objectURL(file);
                      note.textContent = 'Запись готова к прослушиванию.';
                      paintComposer();
                    },
                    (msg) => {
                      recording = false;
                      note.textContent = msg;
                      paintComposer();
                    }
                  );
                  if (valid() && started) {
                    recording = true;
                    note.textContent = 'Идёт запись';
                  }
                } catch (e) {
                  if (valid()) note.textContent = e.message;
                } finally {
                  recordPending = false;
                  if (valid()) paintComposer();
                }
              },
              {className: 'chat-primary', icon: 'mic'}
            )
          );
        else body.append(el('p', '', 'В этом браузере можно отправить готовую аудиозапись.'));
        body.append(
          button('Выбрать аудиофайл', () => {
            ctx.closeModal(true);
            voicePicker.click();
          })
        );
      });
    }
    function discardRaw() {
      uploadAbort?.abort();
      rememberFile(null, null);
      if (voiceURL) media.release(voiceURL);
      voiceURL = null;
      paintComposer();
    }
    async function upload() {
      if (!rawFile || uploading || !valid()) return;
      const file = rawFile,
        kind = selectedKind || fileKind(file);
      if ((draft.files || []).length >= (capInfo.max_attachments || 5)) {
        note.textContent = 'Достигнут лимит файлов в одном сообщении.';
        return;
      }
      const limit =
        kind === 'voice' ? capInfo.voice_bytes || 10 * 1024 * 1024 : capInfo.file_bytes || 20 * 1024 * 1024;
      if (file.size > limit) {
        note.textContent = 'Файл больше ' + window.CabinetMessengerMedia.size(limit) + '. Выберите другой.';
        discardRaw();
        return;
      }
      uploadAbort = new AbortController();
      uploading = true;
      paintComposer();
      try {
        const f = await media.upload(
          file,
          kind,
          (n) => {
            if (valid()) note.textContent = 'Загрузка ' + n + ' %';
          },
          uploadAbort.signal
        );
        if (!valid()) return;
        draft.files = [...(draft.files || []), f];
        save();
        discardRaw();
        note.textContent = 'Файл прикреплён.';
      } catch (e) {
        if (valid()) note.textContent = e.message;
      } finally {
        uploading = false;
        if (valid()) paintComposer();
      }
    }
    function updateReplyQuote() {
      // Only show content from the room's current, authorized history slice.
      const source = messages.find(message => message.id === draft.reply);
      const quote = source && !source.deleted ? source.text || 'Вложение' : '';
      replyQuote.textContent = Array.from(quote).slice(0, 100).join('');
      replyQuote.hidden = !quote;
    }
    function paintComposer() {
      composeState.replaceChildren();
      attachments.replaceChildren();
      const locked = Boolean(draft.pending) || sendBusy;
      const local = draft.pending;
      const showPending = Boolean(local && !messages.some((m) =>
        m.author_id === ctx.actor && m.client_message_id === local.client_message_id));
      const newlyPending = showPending && pendingLine.hidden;
      const follow = newlyPending && !historyMode && nearBottom();
      pendingLine.hidden = !showPending;
      pendingLine.replaceChildren();
      if (showPending) {
        const bubble = el('article', 'chat-bubble');
        bubble.append(el('p', 'chat-body', local.text || draft.files?.[0]?.filename || 'Вложение'));
        bubble.append(el('small', 'chat-muted', sendBusy ? 'Отправляем…' : 'Ожидает подтверждения'));
        pendingLine.append(bubble);
        if (follow) stream.scrollTop = stream.scrollHeight;
      }
      text.readOnly = locked;
      if (!nativeComposerSizing) {
        text.style.height = 'auto';
        const border = text.offsetHeight - text.clientHeight;
        text.style.height = text.scrollHeight + border + 'px';
      }
      const value = text.value.trim();
      // HTML maxlength counts UTF-16 units. The API counts Unicode code points.
      const limit = capInfo.max_text;
      const tooLong = value.length > limit && Array.from(value).length > limit;
      const lengthError = tooLong ? 'Сократите текст. Максимальное число символов — ' + limit + '.' : '';
      text.setCustomValidity(lengthError);
      if (tooLong) text.setAttribute('aria-invalid', 'true');
      else text.removeAttribute('aria-invalid');
      lengthNotice.hidden = !tooLong;
      if (lengthNotice.textContent !== lengthError) lengthNotice.textContent = lengthError;
      const hasContent = Boolean(value || draft.files?.length);
      send.hidden = !(hasContent || draft.edit || draft.pending);
      mic.hidden = !send.hidden;
      send.disabled =
        tooLong ||
        locked ||
        !readyToWrite ||
        uploading ||
        recording ||
        recordPending ||
        Boolean(draft.selection) ||
        !hasContent;
      attach.disabled = mic.disabled =
        locked || !readyToWrite || recording || recordPending || uploading || Boolean(rawFile) || Boolean(draft.edit);
      if (draft.pending) {
        composeState.append(
          el('span', '', sendBusy ? 'Отправляем…' : 'В очереди · отправка не подтверждена'),
          button('Проверить и повторить', retry, {className: 'chat-link'})
        );
      } else if (draft.edit || draft.reply) {
        const context = el('div', 'chat-compose-context');
        context.append(el('span', '', draft.edit ? 'Редактирование' : 'Ответ на сообщение'));
        if (draft.reply) {
          updateReplyQuote();
          context.append(replyQuote);
        }
        composeState.append(
          ctx.icon(draft.edit ? 'compose' : 'reply'),
          context,
          button(
            'Отменить',
            () => {
              if (draft.edit) {
                draft.text = '';
                text.value = '';
              }
              draft.edit = null;
              draft.reply = null;
              save();
              paintComposer();
              text.focus({preventScroll: true});
            },
            {className: 'chat-link', icon: 'close', iconOnly: true}
          )
        );
      }
      for (const p of draft.mentions || []) {
        const tag = button(
          '@' + p.name + ' ×',
          () => {
            draft.mentions = draft.mentions.filter((v) => v.id !== p.id);
            save();
            paintComposer();
          },
          {className: 'chat-chip'}
        );
        tag.disabled = locked;
        attachments.append(tag);
      }
      for (const f of draft.files || []) {
        const tag = button(
          f.filename + ' ×',
          async () => {
            await req('/attachments/' + f.id, {method: 'DELETE'});
            if (valid()) {
              draft.files = draft.files.filter((v) => v.id !== f.id);
              save();
              paintComposer();
            }
          },
          {className: 'chat-chip'}
        );
        tag.disabled = locked;
        attachments.append(tag);
      }
      if (recording || recordPending) {
        if (recording) composeState.append(button('Завершить запись', () => media.stop()));
        composeState.append(
          button('Отменить запись', () => {
            media.cancelRecording();
            recording = false;
            recordPending = false;
            note.textContent = 'Запись отменена.';
            paintComposer();
          })
        );
      }
      if (rawFile) {
        if (voiceURL) {
          const audio = el('audio');
          audio.controls = true;
          audio.src = voiceURL;
          composeState.append(audio);
        }
        if (!uploading)
          composeState.append(button(voiceURL ? 'Прикрепить запись' : 'Повторить загрузку', upload));
        composeState.append(button('Отменить загрузку', discardRaw));
      } else if (draft.selection) {
        composeState.append(
          el('span', '', 'Выберите файл ещё раз: ' + draft.selection.name),
          button('Выбрать файл', () => {
            (draft.selection.kind === 'voice' ? voicePicker : filePicker).click();
          }),
          button('Убрать файл', discardRaw)
        );
      }
    }
    text.oninput = () => {
      if (draft.pending) return;
      draft.text = text.value;
      save();
      paintComposer();
      if (room.can_write && !document.hidden && Date.now() - typingAt > 2800) {
        typingAt = Date.now();
        presenceAt = typingAt;
        void req('/presence', {method: 'POST', body: {typing: Boolean(text.value.trim())}}).catch(() => {});
      }
    };
    text.onkeydown = (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.isComposing || e.keyCode === 229) return;
      if (!(pointerKeyboard.matches || e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      if (!send.hidden && !send.disabled) composer.requestSubmit(send);
    };
    async function confirmed(p, result) {
      if (!valid() || p.client_message_id !== draft.pending?.client_message_id) return;
      ctx.drafts.remove(room.id);
      draft = {text: '', mentions: [], files: []};
      text.value = '';
      note.textContent = result?.deleted ? 'Сообщение было отправлено и затем удалено.' : '';
      confirmation.textContent = result?.deleted ? '' : 'Отправлено.';
      await latest();
      deferSync = true;
    }
    async function transmit(recheck) {
      if (sendBusy || !draft.pending || !valid()) return;
      const p = draft.pending;
      sendBusy = true;
      confirmation.textContent = '';
      paintComposer();
      try {
        if (navigator.onLine === false) {
          note.textContent = 'Нет сети. После подключения проверьте отправку.';
          return;
        }
        if (recheck) {
          try {
            const receipt = await req('/receipts/' + encodeURIComponent(p.client_message_id));
            await confirmed(p, receipt);
            return;
          } catch (e) {
            if (e.status !== 404) throw e;
          }
        }
        const saved = await req('/messages', {
          method: 'POST',
          body: p,
          headers: {'Idempotency-Key': p.client_message_id}
        });
        await confirmed(p, saved);
      } catch (e) {
        if (!valid()) return;
        if ([401, 403, 404].includes(e.status)) {
          disconnect('Доступ закрыт. Отправка остановлена.');
          return;
        }
        if ([400, 409, 410, 413, 415, 422].includes(e.status)) {
          draft.pending = null;
          save();
        }
        (room.kind === 'announcements' ? notices : note).textContent =
          e.message || 'Отправка не подтверждена. Проверьте результат.';
      } finally {
        sendBusy = false;
        if (valid()) paintComposer();
      }
    }
    function retry() {
      return transmit(true);
    }
    composer.onsubmit = async (e) => {
      e.preventDefault();
      if (!room.can_write || !text.validity.valid || sendBusy || uploading || draft.pending || draft.selection) return;
      const value = text.value.trim();
      if (!value && !(draft.files || []).length) return;
      if (document.activeElement === send) text.focus({preventScroll: true});
      if (draft.edit) {
        sendBusy = true;
        paintComposer();
        try {
          await mutate('/messages/' + draft.edit.id, 'PATCH', {text: value, version: draft.edit.version});
          if (valid()) {
            ctx.drafts.remove(room.id);
            draft = {text: '', mentions: [], files: []};
            text.value = '';
            note.textContent = 'Изменения сохранены.';
          }
        } catch (err) {
          if (valid()) note.textContent = err.message;
        } finally {
          sendBusy = false;
          if (valid()) paintComposer();
        }
        return;
      }
      draft.pending = {
        client_message_id: stableId(),
        text: value,
        attachment_ids: (draft.files || []).map((f) => f.id),
        mention_ids: (draft.mentions || []).map((p) => p.id),
        reply_to_id: draft.reply || null
      };
      save();
      await transmit(false);
    };
    window.addEventListener(
      'online',
      () => {
        if (valid() && draft.pending && !document.hidden) void retry();
      },
      {signal}
    );
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden && (recording || recordPending)) {
          media.cancelRecording();
          recording = false;
          recordPending = false;
          note.textContent = 'Запись отменена при сворачивании.';
          paintComposer();
        }
      },
      {signal}
    );
    return {
      async start(around) {
        const selected = ctx.drafts.file(room.id);
        if (selected) {
          rawFile = selected.file;
          selectedKind = selected.kind;
          if (selectedKind === 'voice') voiceURL = media.objectURL(rawFile);
        }
        roomTitle();
        setConsent();
        headingText.focus({preventScroll: true});
        try {
          capInfo = await ctx.api('/capabilities', {signal});
        } catch (e) {
          if (!valid()) return;
          failure(e);
        }
        await load(around);
        if (!valid()) return;
        if (draft.pending && room.can_write) await retry();
      },
      sync,
      listDue() {
        const due = Date.now() - listAt > 6000;
        if (due) listAt = Date.now();
        return due;
      },
      update(next) {
        const wasPending = room.state === 'pending' || room.awaiting_acceptance;
        const headChange =
          room.title !== next.title || JSON.stringify(room.task) !== JSON.stringify(next.task);
        const consentChanged =
          room.can_write !== next.can_write ||
          room.state !== next.state ||
          room.awaiting_acceptance !== next.awaiting_acceptance;
        room = next;
        if (headChange) roomTitle();
        if (consentChanged) setConsent();
        if (wasPending && !next.awaiting_acceptance && next.state === 'active') void load();
      },
      dispose({preserveView = false} = {}) {
        alive = false;
        resetReplySwipe();
        life.abort();
        uploadAbort?.abort();
        rawFile = null;
        messages = [];
        if (!preserveView) root.replaceChildren();
      }
    };
  }
  window.CabinetMessengerRoom = mount;
})();

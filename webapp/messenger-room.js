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
  const groupDelivery = {
    sent: 'Отправлено',
    delivered: 'Доставлено хотя бы одному участнику',
    read: 'Прочитал хотя бы один участник'
  };
  function excerpt(message) {
    if (!message || message.deleted) return 'Сообщение недоступно';
    const file = message.attachment || message.attachments?.[0];
    if (message.text) return message.text;
    if (file?.kind === 'voice') return 'Голосовое сообщение';
    if (file?.kind === 'image') return 'Изображение';
    if (file?.mime_type === 'application/pdf') return 'Документ PDF';
    if (file?.mime_type === 'text/plain') return 'Текстовый файл';
    return message.linked_news_id ? 'Публикация' : 'Вложение';
  }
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
      visibleThrough = read,
      unreadStart = null,
      reading = false,
      readTimer,
      received = Math.max(read, room.delivered_cursor || 0),
      loadedThrough = received;
    let listAt = 0,
      historyMode = false,
      freshCount = 0,
      anchorId = null;
    let initialized = false,
      readyToWrite = false,
      recording = false,
      recordPending = false,
      recordingInterrupted = false,
      menuMessage = null,
      uploading = false,
      uploadAbort,
      rawFile = null;
    let voiceURL = null,
      selectedKind = null,
      historyKey = '',
      deferSync = false,
      capInfo = {};
    const recentlyRemoved = new Map();
    const valid = () => alive && !signal.aborted && ctx.valid();
    const req = (path, options = {}) => ctx.api(base + path, {signal, ...options});
    const notices = status(),
      head = el('header', 'chat-room-header'),
      wrap = el('div', 'chat-room');
    const stream = el('div', 'chat-transcript'),
      lines = el('ol', 'chat-lines'),
      olderBtn = button('Раньше', () => pageHistory('before'), {className: 'chat-page'}),
      laterBtn = button('Позже', () => pageHistory('after'), {className: 'chat-page'});
    const jumpTools = el('div', 'chat-jumps');
    const newer = button('К новым сообщениям', jumpToLatest, {className: 'chat-new', icon: 'down', iconOnly: true});
    const jumpCount = el('span', 'chat-jump-count');
    jumpCount.hidden = true;
    jumpCount.setAttribute('aria-hidden', 'true');
    newer.append(jumpCount);
    // Keep only identifiers and geometry, never messages from a discarded page.
    const quoteTrail = [];
    const toReply = button('К ответу', returnToReply, {className:'chat-quote-return', icon:'reply', iconOnly:true});
    toReply.hidden = true;
    jumpTools.append(toReply, newer);
    const composer = el('form', 'chat-composer'),
      invitation = el('div', 'chat-invitation'),
      contextBar = el('div', 'chat-context');
    const attachments = el('div', 'chat-tags'),
      composeState = el('div', 'chat-compose-state'),
      replyQuote = el('small', 'chat-reply-quote'),
      replyName = el('strong', 'chat-reply-name'),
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
    text.value = (draft.pending ? draft.nextText : draft.text) || '';
    confirmation.classList.add('sr-only');
    composer.setAttribute('aria-label', 'Новое сообщение');
    send.type = 'submit';
    send.hidden = true;
    const attach = button('Добавить к сообщению', openAttachments, {className: 'chat-attach', icon: 'file', iconOnly: true});
    const mic = button('Голосовое сообщение', voiceMenu, {className: 'chat-mic', icon: 'mic', iconOnly: true});
    const findInChat = button('Искать в этом чате', () => ctx.search(room.id),
      {className:'chat-button chat-find-in-room', icon:'search', iconOnly:true});
    findInChat.setAttribute('aria-haspopup', 'dialog');
    let searchHit = ctx.searchHit, matchIndex = 0;
    const matchesBar = el('div', 'chat-matches');
    matchesBar.hidden = true;
    matchesBar.setAttribute('role','group');
    matchesBar.setAttribute('aria-label','Совпадения в сообщении');
    const matchNumber = el('span', 'chat-match-number');
    matchNumber.setAttribute('role','status');
    matchesBar.append(
      el('span','chat-match-label','В сообщении'),
      matchNumber,
      button('Предыдущее совпадение', () => moveMatch(-1), {icon:'down', iconOnly:true}),
      button('Следующее совпадение', () => moveMatch(1), {icon:'down', iconOnly:true}),
      button('Убрать подсветку', clearMatches, {icon:'close', iconOnly:true})
    );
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
    wrap.append(head, contextBar, notices, matchesBar, stream, jumpTools, invitation, composer);
    wrap.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.isComposing || event.altKey || !valid() ||
          document.body.classList.contains('has-modal')) return;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.code === 'KeyF' && !findInChat.hidden) {
        event.preventDefault();
        findInChat.click();
      } else if (event.key === 'F3' && !matchesBar.hidden) {
        event.preventDefault();
        moveMatch(event.shiftKey ? -1 : 1);
      }
    }, {signal});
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
          findInChat,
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
        const caption = el('span', '', [states[t.status] || t.status, t.assignee_name].filter(Boolean).join(' · '));
        if (due) {
          const deadline = el('time', '', 'до ' + dateFmt.format(due));
          deadline.dateTime = due.toISOString();
          caption.append(' · ', deadline);
        }
        contextBar.hidden = false;
        contextBar.append(
          caption,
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
      findInChat.hidden = room.state !== 'active' || Boolean(room.awaiting_acceptance);
      wrap.classList.toggle('chat-room--writable', readyToWrite && room.kind !== 'announcements');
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
    // Keep the last line visible when the keyboard opens or the composer grows.
    // Do not move somebody reading an older message or a search result.
    if (typeof ResizeObserver === 'function') {
      let previousHeight = 0;
      const resize = new ResizeObserver(() => {
        const height = stream.clientHeight;
        if (valid() && initialized && !historyMode && !freshCount && height && height < previousHeight &&
            Math.abs(stream.scrollHeight - stream.scrollTop - previousHeight) <= 2) {
          stream.scrollTop = stream.scrollHeight;
        }
        previousHeight = height;
      });
      resize.observe(stream);
      signal.addEventListener('abort', () => resize.disconnect(), {once: true});
    }
    function visibleAnchor() {
      const rows = lines.children;
      if (!rows.length) return null;
      const top = stream.getBoundingClientRect().top;
      // Rows are in normal flow. Find the first one crossing the same 10px
      // threshold without measuring every older row or copying the list.
      let lo = 0, hi = rows.length, offset;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const rect = rows[mid].getBoundingClientRect();
        if (rect.bottom < top + 10) lo = mid + 1;
        else {
          hi = mid;
          offset = rect.top - top;
        }
      }
      return lo < rows.length ? {id: rows[lo].dataset.id, offset} : null;
    }
    function restoreAnchor(id, offset) {
      const n = lines.querySelector('[data-id="' + Number(id) + '"]');
      if (n) stream.scrollTop += n.getBoundingClientRect().top - stream.getBoundingClientRect().top - offset;
    }
    function observeVisible() {
      // A fully seen page or a non-adjacent window cannot advance the cursor.
      if (!messages.length || messages.at(-1).seq <= visibleThrough || messages[0].seq > visibleThrough + 1) return;
      if (!valid() || !initialized || !reading || document.hidden ||
          document.body.classList.contains('has-modal') || stream.clientHeight <= 0 ||
          !stream.getClientRects().length) return;
      const box = stream.getBoundingClientRect();
      // A search result or a jump to the end must not mark a skipped range as seen.
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (m.seq <= visibleThrough) continue;
        if (m.seq !== visibleThrough + 1) break;
        if (!m.deleted && m.author_id !== ctx.actor) {
          const rect = lines.children[i]?.getBoundingClientRect();
          if (!rect || rect.bottom > box.bottom + 2 || rect.bottom <= box.top) break;
        }
        visibleThrough = m.seq;
      }
    }
    async function acknowledge() {
      if (
        !valid() ||
        !initialized ||
        document.hidden ||
        !messages.length ||
        room.state === 'pending' ||
        room.awaiting_acceptance
      )
        return;
      // Remember adjacent pages even while the previous acknowledgement is
      // in flight. A distant search window cannot fill a gap in delivery.
      loadedThrough = Math.max(loadedThrough, received, read, visibleThrough);
      for (const m of messages) {
        if (m.seq <= loadedThrough) continue;
        if (m.seq !== loadedThrough + 1) break;
        loadedThrough = m.seq;
      }
      if (ackBusy) return;
      ackBusy = true;
      try {
        const last = loadedThrough;
        if (last > received) {
          const result = await req('/delivered', {method: 'POST', body: {cursor: last}});
          if (valid()) received = Math.max(received, result.delivered_cursor ?? last);
        }
        if (!valid() || document.hidden || !reading || document.body.classList.contains('has-modal')) return;
        observeVisible();
        if (visibleThrough > read) {
          const through = visibleThrough;
          const result = await req('/read', {method: 'POST', body: {cursor: through}});
          if (valid()) {
            read = Math.max(read, result.read_cursor ?? through);
            received = Math.max(received, read, result.delivered_cursor || 0);
          }
        }
      } catch (e) {
        if ([401, 403, 404].includes(e.status)) failure(e);
      } finally {
        ackBusy = false;
      }
    }
    stream.onscroll = () => {
      observeVisible();
      if (!historyMode && !freshCount) {
        const hide = nearBottom();
        if (newer.hidden !== hide) newer.hidden = hide;
      }
      clearTimeout(readTimer);
      readTimer = setTimeout(acknowledge, 180);
    };
    function historySignature(rows) {
      // Reactions, delivery and quoted text can change independently of the original message version.
      return JSON.stringify(rows);
    }
    function receiptLabel(message) {
      const labels = room.kind === 'direct' ? delivery : groupDelivery;
      return labels[message.delivery] || labels.sent;
    }
    function renderLines({stick = false, focusId = null, rememberAnchor = false} = {}) {
      if (!valid()) return;
      if (menuMessage && !messages.some(m =>
        m.id === menuMessage.id && !m.deleted && m.version === menuMessage.version))
        ctx.closeModal(true);
      if (draft.reply) updateReplyQuote();
      const acknowledged = draft.pending && messages.find((m) =>
        m.author_id === ctx.actor && m.client_message_id === draft.pending.client_message_id);
      if (acknowledged) {
        finishPending(acknowledged);
        paintComposer();
      }
      const sig = unreadStart + ':' + historySignature(messages);
      const changed = sig !== historyKey;
      const movesRows = changed || olderBtn.hidden !== !older || laterBtn.hidden !== !later;
      const anchor = !focusId && !stick && (movesRows || rememberAnchor) ? visibleAnchor() : null;
      if (rememberAnchor) anchorId = anchor?.id;
      olderBtn.hidden = !older;
      laterBtn.hidden = !later;
      if (changed) {
        const focused = document.activeElement?.closest('[data-id]')?.dataset.id;
        historyKey = sig;
        // The shared toolbar must not retain an off-screen message subtree.
        quick.remove();
        lines.replaceChildren();
        let day = '';
        const now = new Date();
        const today = dateFmt.format(now);
        const yesterday = dateFmt.format(now.setDate(now.getDate() - 1));
        let previous = null;
        for (const m of messages) {
          const item = el('li', 'chat-message' + (m.author_id === ctx.actor ? ' chat-message--own' : ''));
          item.dataset.id = m.id;
          const when = stamp(m.created_at),
            tag = when ? dateFmt.format(when) : '';
          const grouped = tag && tag === day && previous?.when && m.seq !== unreadStart &&
            !m.deleted && !previous.message.deleted && m.author_id === previous.message.author_id &&
            when - previous.when <= groupingWindow;
          if (tag && tag !== day) {
          const date = el('div', 'chat-day', tag === today ? 'Сегодня' : tag === yesterday ? 'Вчера' : tag);
            date.title = tag;
            item.append(date);
            day = tag;
          }
          if (m.seq === unreadStart)
            item.append(el('div', 'chat-unread', 'Новые сообщения'));
          const bubble = el('article', 'chat-bubble');
          item.append(bubble);
          if (grouped) {
            item.classList.add('chat-message--continued');
            previous.item.classList.add('chat-message--continuing');
          }
          if (m.author_id !== ctx.actor && room.kind !== 'direct' && !grouped)
            bubble.append(el('strong', 'chat-author', m.author_name || 'Участник'));
          if (m.reply && !m.deleted) {
            if (m.reply.deleted) {
              bubble.append(el('small', 'chat-muted', 'Ответ на удалённое сообщение'));
            } else {
              const quote = button('', () => followQuote(m.id, m.reply.id), {className: 'chat-quote'});
              quote.title = 'Перейти к сообщению';
              quote.append(
                el('strong', 'chat-reply-name', m.reply.author_name || 'Участник'),
                el('span', 'chat-reply-quote', excerpt(m.reply))
              );
              bubble.append(quote);
            }
          }
          if (m.deleted) bubble.append(el('em', 'chat-muted', 'Сообщение удалено'));
          else {
            if (m.pinned) bubble.append(el('small', 'chat-muted', 'Закреплено'));
            if (m.text) {
              const body = el('p', 'chat-body');
              const hit = searchHit;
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
          // Give long paragraphs the full bubble width instead of reserving
          // the timestamp and delivery column beside every line.
          if (m.text?.length > 180 && bubble.classList.contains('chat-bubble--text'))
            bubble.classList.add('chat-bubble--extended');
          if (m.author_id === ctx.actor && !m.deleted) {
            const state = delivery[m.delivery] ? m.delivery : 'sent';
            const label = receiptLabel(m);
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
              act.disabled = !room.can_write || room.kind === 'announcements';
              reacts.append(act);
            }
            bubble.append(reacts);
          }
          lines.append(item);
          previous = {message: m, item, when};
        }
        if (searchHit) updateMatches();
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
          const match = target.querySelector('.chat-match[aria-current]') || target.querySelector('.chat-match') || target;
          stream.scrollTop += match.getBoundingClientRect().top - stream.getBoundingClientRect().top - 32;
          target.classList.add('chat-anchor');
        }
      } else if (stick) stream.scrollTop = stream.scrollHeight;
      else if (anchor?.id) restoreAnchor(anchor.id, anchor.offset);
      newer.hidden = !historyMode && !freshCount && nearBottom();
      newer.title = freshCount ? 'Новые сообщения · ' + freshCount : 'К новым сообщениям';
      newer.setAttribute('aria-label', newer.title);
      jumpCount.hidden = !freshCount;
      jumpCount.textContent = freshCount > 99 ? '99+' : String(freshCount);
      void acknowledge();
    }
    // Only navigate the ranges already highlighted by the server, never
    // count other messages or load another page as the user presses F3.
    function updateMatches(step = 0) {
      const marks = lines.querySelectorAll('.chat-match');
      matchesBar.hidden = marks.length < 2;
      if (matchesBar.hidden) return;
      matchIndex = (matchIndex + step + marks.length) % marks.length;
      lines.querySelector('.chat-match[aria-current]')?.removeAttribute('aria-current');
      const selected = marks[matchIndex];
      selected.setAttribute('aria-current','true');
      const count = (matchIndex + 1) + ' из ' + marks.length;
      if (matchNumber.textContent !== count) matchNumber.textContent = count;
      return selected;
    }
    function moveMatch(step) {
      const selected = updateMatches(step);
      if (!selected) return;
      const area = stream.getBoundingClientRect();
      stream.scrollTop += selected.getBoundingClientRect().top - area.top - area.height * .35;
    }
    function clearMatches() {
      if (!searchHit) return;
      const anchor = visibleAnchor();
      const item = currentMessageRow(searchHit.id);
      searchHit = null;
      const restoreFocus = matchesBar.contains(document.activeElement);
      matchesBar.hidden = true;
      item?.classList.remove('chat-anchor');
      item?.querySelectorAll('.chat-match').forEach(mark => mark.replaceWith(mark.textContent));
      if (anchor?.id) restoreAnchor(anchor.id, anchor.offset);
      if (restoreFocus) stream.focus({preventScroll:true});
    }
    async function load(around = null, quiet = false) {
      if (!valid() || room.state === 'pending' || room.awaiting_acceptance) return;
      const version = quiet ? loadingToken : ++loadingToken,
        stick = !historyMode && nearBottom();
      if (!quiet) manualLoads++;
      if (!quiet) notices.textContent = 'Загружаем переписку…';
      try {
        const resume = !initialized && !around;
        const position = around ? '&around=' + Number(around) : resume ? '&start_unread=true' : '';
        const data = await req('/messages?limit=40' + position);
        if (!valid() || version !== loadingToken) return;
        messages = data.items || [];
        older = data.next_before;
        const last = messages.at(-1)?.seq;
        later = data.next_after || (around && last && last < room.latest_seq ? last : null);
        historyMode = Boolean(around || later);
        reading = !around;
        if (resume) {
          read = Math.max(read, data.read_cursor || 0);
          const firstIncoming = messages.find(m =>
            m.seq > read && !m.deleted && m.author_id !== ctx.actor);
          unreadStart = data.first_unread || firstIncoming?.seq || null;
          // A response from a previous server version carries no first-unread marker.
          // Never advance across a gap on that evidence alone.
          visibleThrough = Math.max(read, data.first_unread ? data.first_unread - 1 :
            data.first_unread === null && !firstIncoming ? last || 0 : 0);
        }
        anchorId = around;
        initialized = true;
        if (!quiet || notices.textContent === 'Загружаем переписку…') notices.textContent = '';
        if (!historyMode) freshCount = 0;
        const firstNew = resume && unreadStart && messages.find(m => m.seq === unreadStart);
        renderLines({
          // A reader may have scrolled up while the background request was in flight.
          stick: !around && (!quiet || (stick && nearBottom())),
          focusId: firstNew?.id || (quiet ? null : around)
        });
        return true;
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
        const focusedButton = document.activeElement;
        renderLines({rememberAnchor: true});
        if ((focusedButton === olderBtn || focusedButton === laterBtn) && focusedButton.hidden) {
          stream.focus({preventScroll: true});
        }
      } catch (error) {
        if (valid() && token === loadingToken) failure(error);
      } finally {
        manualLoads--;
      }
    }
    let highlightTimer;
    function locateMessage(id, offset) {
      const item = currentMessageRow(id);
      if (!item) return false;
      const top = stream.getBoundingClientRect().top;
      stream.scrollTop += item.getBoundingClientRect().top - top - offset;
      lines.querySelector('.chat-referenced')?.classList.remove('chat-referenced');
      item.classList.add('chat-referenced');
      clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => item.classList.remove('chat-referenced'), 1350);
      return true;
    }
    // The draft preview only links to a visible, authorized history slice.
    // Returning restores the scroll position and the caret, not just focus.
    function followDraft() {
      if (!draft.reply || !valid() || manualLoads || !currentMessageRow(draft.reply)) return;
      const anchor = visibleAnchor();
      if (!anchor?.id || !locateMessage(draft.reply, 32)) return;
      if (quoteTrail.at(-1)?.draft !== draft.reply) {
        quoteTrail.push({...anchor, draft:draft.reply, caret:[text.selectionStart, text.selectionEnd]});
        if (quoteTrail.length > 12) quoteTrail.shift();
      }
      toReply.hidden = false;
      if (!nearBottom()) newer.hidden = false;
      toReply.focus({preventScroll:true});
    }
    async function followQuote(from, target) {
      const origin = currentMessageRow(from);
      if (!valid() || !origin || manualLoads) return;
      const offset = origin.getBoundingClientRect().top - stream.getBoundingClientRect().top;
      const local = Boolean(currentMessageRow(target));
      if (!local && !(await load(target))) return;
      if (!valid() || !locateMessage(target, 32)) return;
      quoteTrail.push({id:from, offset});
      if (quoteTrail.length > 12) quoteTrail.shift();
      toReply.hidden = false;
      if (!local || !nearBottom()) newer.hidden = false;
      if (document.activeElement === document.body || document.activeElement?.closest('.chat-quote')) {
        toReply.focus({preventScroll:true});
      }
    }
    async function returnToReply() {
      const origin = quoteTrail.at(-1);
      if (!valid() || !origin || manualLoads) return;
      if (!currentMessageRow(origin.id) && !(await load(origin.id))) return;
      if (!valid() || quoteTrail.at(-1) !== origin) return;
      quoteTrail.pop();
      toReply.hidden = !quoteTrail.length;
      if (origin.draft) {
        restoreAnchor(origin.id, origin.offset);
        lines.querySelector('.chat-referenced')?.classList.remove('chat-referenced');
        if (draft.reply === origin.draft && !composer.hidden) {
          text.focus({preventScroll:true});
          if (origin.caret) text.setSelectionRange(...origin.caret);
        } else stream.focus({preventScroll:true});
        return;
      }
      if (!locateMessage(origin.id, origin.offset)) return;
      const quote = currentMessageRow(origin.id).querySelector('.chat-quote');
      (quote || stream).focus({preventScroll:true});
    }
    function jumpToLatest() {
      clearMatches();
      quoteTrail.length = 0;
      toReply.hidden = true;
      // Scrolling up within the current page needs no request or history reset.
      if (!historyMode && !freshCount && !later) {
        stream.scrollTop = stream.scrollHeight;
        if (document.activeElement === newer) stream.focus({preventScroll: true});
        return;
      }
      return latest();
    }
    async function latest() {
      clearMatches();
      quoteTrail.length = 0;
      toReply.hidden = true;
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
    const reacting = new Set();
    async function reaction(m, emoji, enabled) {
      if (!valid() || m.deleted || !room.can_write || room.kind === 'announcements') return;
      const key = m.id + ':' + emoji;
      if (reacting.has(key)) return;
      reacting.add(key);
      try {
        const updated = await req('/messages/' + m.id + '/reactions/' + encodeURIComponent(emoji),
          {method:enabled ? 'PUT' : 'DELETE'});
        if (!valid()) return;
        // Paint the committed reaction without waiting for the next long poll.
        // A later edit, deletion or a different page takes precedence.
        deferSync = true;
        const index = messages.findIndex(item => item.id === m.id);
        if (index >= 0 && !messages[index].deleted && updated.id === m.id &&
            updated.conversation_id === room.id && updated.version > messages[index].version) {
          messages[index] = updated;
          renderLines({stick: !historyMode && nearBottom()});
        }
        return true;
      } finally {
        reacting.delete(key);
      }
    }
    async function quickHeart(id) {
      const message = messages.find(row => row.id === id);
      if (!message || !valid() || !room.can_write || room.kind === 'announcements') return;
      const enable = !message.reactions?.some(r => r.mine && r.emoji === '❤️');
      try {
        if (!(await reaction(message, '❤️', enable)) || !enable || !valid()) return;
        const bubble = currentMessageRow(id)?.querySelector('.chat-bubble');
        if (!bubble || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const pulse = el('span', 'chat-heart-pulse', '❤️');
        pulse.setAttribute('aria-hidden', 'true');
        bubble.append(pulse);
        pulse.addEventListener('animationend', () => pulse.remove(), {once:true});
      } catch (error) {
        if (valid()) ctx.toast(error.message || 'Не удалось поставить реакцию');
      }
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
      return valid() && !draft.edit && !m.deleted && room.can_write && room.kind !== 'announcements';
    }
    function replyTo(m) {
      if (!canReply(m)) return;
      if (draft.pending) throw new Error('Сначала подтвердите предыдущую отправку.');
      draft.reply = m.id;
      save();
      paintComposer();
      text.focus({preventScroll: true});
    }
    function targetedMessage(event) {
      if (event.target.closest('button, a, input, textarea, img, audio, video, [contenteditable], [role="button"]')) return null;
      const item = event.target.closest('.chat-bubble')?.closest('li[data-id]');
      const message = item && messages.find(m => m.id === Number(item.dataset.id));
      return message && lines.contains(item) ? {item, message} : null;
    }
    // Reuse a single pair of desktop actions instead of mounting two buttons
    // and a vector icon on every row in the history window.
    const quick = el('div', 'chat-quick');
    const quickMessage = () => messages.find(m => m.id === Number(quick.closest('li[data-id]')?.dataset.id));
    const quickReply = button('Ответить на сообщение', () => {
      const m = quickMessage();
      if (m && canReply(m)) replyTo(m);
    }, {className:'chat-button', icon:'reply', iconOnly:true});
    const heart = button('Сердце', () => quickHeart(quickMessage()?.id), {className:'chat-button chat-heart', iconOnly:true});
    heart.append(el('span', '', '♡'));
    quick.append(quickReply, heart);
    function showQuick(event) {
      if (!valid() || !pointerKeyboard.matches || !room.can_write || room.kind === 'announcements' ||
          document.getSelection()?.toString() || quick.contains(event.target)) return;
      const target = targetedMessage(event);
      if (!target || target.message.deleted) return;
      const bubble = target.item.querySelector('.chat-bubble');
      if (quick.parentNode !== bubble) bubble.append(quick);
      quickReply.disabled = !canReply(target.message) || Boolean(draft.pending);
      const reacted = target.message.reactions?.some(r => r.mine && r.emoji === '❤️');
      heart.setAttribute('aria-pressed', String(Boolean(reacted)));
      heart.firstChild.textContent = reacted ? '♥' : '♡';
    }
    lines.addEventListener('pointerover', showQuick, {signal});
    const swipeIndicator = el('span', 'chat-swipe-reply');
    swipeIndicator.setAttribute('aria-hidden', 'true');
    swipeIndicator.append(ctx.icon('reply'));
    let replySwipe = null, holdTimer, lastTap = null;
    function resetReplySwipe() {
      clearTimeout(holdTimer);
      swipeIndicator.remove();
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
      if (event.pointerType !== 'touch' || !event.isPrimary || document.getSelection()?.toString()) {
        lastTap = null;
        return;
      }
      const target = targetedMessage(event);
      if (!target || target.message.deleted) { lastTap = null; return; }
      replySwipe = {...target, id: event.pointerId, x: event.clientX, y: event.clientY, start:event.timeStamp};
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
      if (Math.abs(left) > 8 || vertical > 8) {
        clearTimeout(holdTimer);
        replySwipe.moved = true;
        lastTap = null;
      }
      if (vertical > 15 && vertical > left) resetReplySwipe();
      else if (left > 12 && !draft.pending && canReply(replySwipe.message)) {
        if (swipeIndicator.parentNode !== replySwipe.item) replySwipe.item.append(swipeIndicator);
        swipeIndicator.classList.toggle('chat-swipe-reply--ready', left >= 60 && vertical <= 30);
        replySwipe.item.style.setProperty('--chat-reply-offset', -Math.min(left * .65, 50) + 'px');
      } else {
        swipeIndicator.remove();
        replySwipe.item.style.removeProperty('--chat-reply-offset');
      }
    }, {signal, passive: true});
    lines.addEventListener('pointerup', event => {
      if (replySwipe?.id !== event.pointerId) return;
      const {x, y, message, start, moved} = replySwipe;
      resetReplySwipe();
      if (document.getSelection()?.toString() || document.hidden || !valid()) return;
      const current = messages.find(candidate => candidate.id === message.id);
      if (!current || current.deleted || !currentMessageRow(current.id)) return;
      if (!moved && event.timeStamp - start <= 260 && Math.hypot(event.clientX - x, event.clientY - y) < 9) {
        const second = lastTap?.messageId === current.id && event.timeStamp - lastTap.time < 320 &&
          Math.hypot(x - lastTap.x, y - lastTap.y) < 24;
        lastTap = second ? null : {messageId:current.id, x, y, time:event.timeStamp};
        if (second) void quickHeart(current.id);
        return;
      }
      lastTap = null;
      if (draft.pending || x - event.clientX < 60 || Math.abs(y - event.clientY) > 30) return;
      replyTo(current);
    }, {signal});
    lines.addEventListener('pointercancel', () => {
      lastTap = null;
      resetReplySwipe();
    }, {signal});
    lines.addEventListener('lostpointercapture', event => {
      if (event.target === lines && replySwipe?.id === event.pointerId) resetReplySwipe();
    }, {signal});
    function messageMenu(m) {
      dialog(m.author_name || 'Участник', (body, msg, scope) => {
        menuMessage = m;
        scope.addEventListener('abort', () => { menuMessage = null; }, {once: true});
        body.append(el('div', 'chat-message-excerpt', excerpt(m)));
        if (m.author_id === ctx.actor && !m.deleted)
          body.append(el('small', 'chat-muted', receiptLabel(m)));
        const tools = el('div', 'chat-options chat-message-options');
        body.append(tools);
        const add = (name, icon, action) => tools.append(button(name, action, {
          className: icon === 'trash' ? 'chat-option chat-danger' : 'chat-option', icon
        }));
        if (room.can_write && room.kind !== 'announcements') {
          add('Ответить', 'reply', () => {
            if (draft.edit) throw new Error('Сначала сохраните или отмените правку.');
            if (draft.pending) throw new Error('Сначала подтвердите предыдущую отправку.');
            ctx.closeModal(true);
            replyTo(m);
          });
          const emojis = el('div', 'chat-reactions');
          emojis.setAttribute('role', 'group');
          emojis.setAttribute('aria-label', 'Реакции');
          for (const emoji of ['👍', '❤️', '🔥', '👏', '🎉', '👀', '✅', '😂', '🙏', '👎']) {
            const mine = Boolean(m.reactions?.some(r => r.emoji === emoji && r.mine));
            const choice = button(emoji, async () => {
              await reaction(m, emoji, !mine);
              if (valid() && !scope.aborted) ctx.closeModal(true);
            }, {className: 'chat-reaction'});
            choice.setAttribute('aria-pressed', String(mine));
            emojis.append(choice);
          }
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
              if (sendBusy || draft.pending || draft.edit || draft.text || draft.nextText ||
                  draft.reply || draft.mentions?.length || draft.files?.length || draft.selection ||
                  rawFile || uploading || recording || recordPending)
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
          listPreview = input('checkbox'),
          notificationPreview = input('checkbox'),
          hours = [
            ['', 'Без ограничения'],
            ...Array.from({length: 24}, (_, n) => [String(n), String(n).padStart(2, '0') + ':00'])
          ];
        sound.checked = Boolean(room.sound);
        listPreview.checked = Boolean(room.list_preview ?? room.preview);
        notificationPreview.checked = Boolean(room.notification_preview ?? room.preview);
        const start = select(hours, room.quiet_from),
          end = select(hours, room.quiet_to);
        const values = () => ({
          notify_mode: mode.value,
          sound: sound.checked,
          list_preview: listPreview.checked,
          notification_preview: notificationPreview.checked,
          quiet_from: start.value === '' ? null : Number(start.value),
          quiet_to: end.value === '' ? null : Number(end.value)
        });
        const initial = values();
        body.append(
          field('Когда уведомлять', mode),
          field('Звук', sound),
          field('Текст в списке чатов', listPreview),
          field('Текст в уведомлениях Telegram и кабинета', notificationPreview),
          field('Тихий период с (UTC)', start),
          field('До (UTC)', end),
          button(
            'Сохранить',
            async () => {
              if ((start.value === '') !== (end.value === ''))
                throw new Error('Укажите обе границы тихого периода.');
              // Preserve independent changes made on another device while this sheet was open.
              const changes = Object.entries(values()).filter(([key, value]) => value !== initial[key]);
              if (!changes.length) {
                ctx.closeModal(true);
                return;
              }
              await pref(Object.fromEntries(changes));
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
        if (navigator.mediaDevices?.getUserMedia && window.MediaRecorder && isSecureContext) {
          body.append(el('p', 'chat-muted',
            'При сворачивании запись остановится. На некоторых устройствах фрагмент может не сохраниться.'));
          body.append(
            button(
              'Начать запись',
              async () => {
                ctx.closeModal(true);
                recordingInterrupted = false;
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
                      note.textContent = recordingInterrupted
                        ? 'Запись остановлена при сворачивании. Прослушайте фрагмент перед отправкой.'
                        : 'Запись готова к прослушиванию.';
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
        } else body.append(el('p', '', 'В этом браузере можно отправить готовую аудиозапись.'));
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
      const preview = composeState.querySelector('.chat-compose-quote');
      if (preview) preview.disabled = !source || source.deleted;
      replyName.textContent = source && !source.deleted ? source.author_name || 'Участник' : '';
      replyQuote.textContent = Array.from(excerpt(source)).slice(0, 100).join('');
    }
    function removeFile(f) {
      const index = draft.files.indexOf(f);
      if (index < 0 || draft.pending || sendBusy) return;
      draft.files = draft.files.filter(item => item.id !== f.id);
      const timer = setTimeout(async () => {
        recentlyRemoved.delete(f.id);
        if (!valid()) return;
        paintComposer();
        try {
          await req('/attachments/' + f.id, {method: 'DELETE'});
        } catch (error) {
          if (valid() && error.status !== 404)
            note.textContent = 'Файл убран из сообщения. Временная копия будет удалена автоматически.';
        }
      }, 6000);
      recentlyRemoved.set(f.id, {f, index, timer});
      note.textContent = '';
      save();
      paintComposer();
    }
    function undoRemoval({f, index, timer}) {
      if (draft.pending || sendBusy || !recentlyRemoved.has(f.id)) return;
      if (draft.files.length >= (capInfo.max_attachments || 5)) {
        note.textContent = 'Достигнут лимит файлов в одном сообщении.';
        return;
      }
      clearTimeout(timer);
      recentlyRemoved.delete(f.id);
      draft.files.splice(index, 0, f);
      save();
      paintComposer();
    }
    function paintComposer() {
      // Discard the return point when the draft reply is changed or cancelled.
      for (let i = quoteTrail.length - 1; i >= 0; i--) {
        if (quoteTrail[i].draft && (draft.pending || quoteTrail[i].draft !== draft.reply)) quoteTrail.splice(i, 1);
      }
      toReply.hidden = !quoteTrail.length;
      composeState.replaceChildren();
      attachments.replaceChildren();
      const locked = Boolean(draft.pending) || sendBusy;
      composer.setAttribute('aria-label', draft.edit ? 'Редактирование сообщения' : 'Новое сообщение');
      const actionLabel = draft.edit ? 'Сохранить изменения' : 'Отправить сообщение';
      if (send.title !== actionLabel) {
        send.title = actionLabel;
        send.setAttribute('aria-label', actionLabel);
        send.classList.toggle('chat-save', Boolean(draft.edit));
        send.replaceChildren(ctx.icon(draft.edit ? 'check' : 'send'));
      }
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
        if (sendBusy) bubble.append(el('small', 'chat-muted', 'Отправляем…'));
        pendingLine.append(bubble);
        if (follow) stream.scrollTop = stream.scrollHeight;
      }
      updateInput(locked);
      paintContext(locked);
    }
    function updateInput(locked) {
      text.readOnly = sendBusy && Boolean(draft.edit);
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
    }
    function paintContext(locked) {
      if (draft.pending && !sendBusy) {
        composeState.append(
          el('span', '', 'В очереди · отправка не подтверждена'),
          button('Проверить и повторить', retry, {className: 'chat-link'})
        );
      } else if (!draft.pending && (draft.edit || draft.reply)) {
        const context = draft.reply
          ? button('', followDraft, {className:'chat-compose-context chat-compose-quote'})
          : el('div', 'chat-compose-context');
        if (draft.edit) context.append(el('span', '', 'Редактирование'));
        if (draft.reply) {
          context.title = 'Перейти к сообщению';
          context.append(el('span', 'sr-only', 'Ответ на сообщение'), replyName, replyQuote);
        }
        composeState.append(
          ctx.icon(draft.edit ? 'compose' : 'reply'),
          context,
          button(
            draft.edit ? 'Отмена' : 'Отменить',
            () => {
              if (sendBusy) return;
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
            {className: 'chat-link', icon: draft.edit ? null : 'close', iconOnly: !draft.edit}
          )
        );
        if (draft.reply) updateReplyQuote();
        composeState.lastElementChild.disabled = sendBusy;
      }
      if (!locked && draft.nextText) {
        composeState.append(button('Скопировать следующий черновик', async () => {
          await copy(draft.nextText);
          ctx.toast('Следующий черновик скопирован');
        }, {className: 'chat-link'}));
      }
      for (const p of draft.pending ? [] : draft.mentions || []) {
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
      for (const f of draft.pending ? [] : draft.files || []) {
        const tag = el('div', 'chat-file-tag');
        const open = button(f.filename, () => showFile(f), {className: 'chat-chip'});
        const remove = button('Убрать файл ' + f.filename, () => removeFile(f),
          {className: 'chat-chip', icon: 'close', iconOnly: true});
        open.disabled = remove.disabled = locked;
        tag.append(open, remove);
        attachments.append(tag);
      }
      if (!locked && !draft.edit) for (const entry of recentlyRemoved.values()) {
        attachments.append(button('Вернуть ' + entry.f.filename, () => undoRemoval(entry),
          {className: 'chat-link'}));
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
      for (const point of quoteTrail) if (point.draft) point.caret = null;
      if (draft.pending) draft.nextText = text.value;
      else draft.text = text.value;
      save();
      // Typing a caption must not replace the active recorder, voice player,
      // queued message or reply preview on each key stroke.
      updateInput(Boolean(draft.pending) || sendBusy);
      if (room.can_write && !document.hidden && Date.now() - typingAt > 2800) {
        typingAt = Date.now();
        presenceAt = typingAt;
        void req('/presence', {method: 'POST', body: {typing: Boolean(text.value.trim())}}).catch(() => {});
      }
    };
    text.onkeydown = (e) => {
      if (e.key === 'Escape' && draft.reply && !draft.pending && !draft.edit && !sendBusy && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        draft.reply = null;
        save();
        paintComposer();
        return;
      }
      if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.isComposing || e.keyCode === 229) return;
      if (!(pointerKeyboard.matches || e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      if (!send.hidden && !send.disabled) composer.requestSubmit(send);
    };
    function finishPending(result) {
      // The immutable send payload and the next typed message have separate lifetimes.
      draft = {text: draft.nextText || '', mentions: [], files: []};
      if (draft.text) save();
      else ctx.drafts.remove(room.id);
      text.value = draft.text;
      note.textContent = result?.deleted ? 'Сообщение было отправлено и затем удалено.' : '';
      confirmation.textContent = result?.deleted ? '' : 'Отправлено.';
    }
    async function confirmed(p, result) {
      if (!valid() || p.client_message_id !== draft.pending?.client_message_id) return;
      finishPending(result);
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
        if (p.client_message_id !== draft.pending?.client_message_id) return;
        if ([400, 409, 410, 413, 415, 422].includes(e.status)) {
          draft.pending = null;
          text.value = draft.text;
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
      text.value = draft.nextText || '';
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
        if (document.hidden && recording) {
          recordingInterrupted = true;
          media.stop();
          note.textContent = 'Запись остановлена при сворачивании. Готовим фрагмент…';
        } else if (document.hidden && recordPending) {
          media.cancelRecording();
          recordPending = false;
          note.textContent = 'Кабинет свёрнут до начала записи. Микрофон отключён.';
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
        read = Math.max(read, next.read_cursor || 0);
        received = Math.max(received, read, next.delivered_cursor || 0);
        visibleThrough = Math.max(visibleThrough, read);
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
        clearTimeout(highlightTimer);
        clearTimeout(readTimer);
        for (const entry of recentlyRemoved.values()) clearTimeout(entry.timer);
        recentlyRemoved.clear();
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

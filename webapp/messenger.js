/* Conversation directory, short-lived per-account drafts and accessible dialogs. */
(() => {
  'use strict';
  const kinds = {
    direct: 'Личный чат',
    group: 'Группа',
    region: 'Регион',
    cell: 'Вузовская ячейка',
    task: 'Задача',
    announcements: 'Объявления'
  };
  const icons = {
    compose: 'M13 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-7 M12 14l-3 1 1-3 9-9 2 2z',
    search: 'M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
    back: 'M15 5l-7 7 7 7',
    more: 'M5 12h.1 M12 12h.1 M19 12h.1',
    pin: 'm14 3 7 7-3 1-4 4-1 5-9-9 5-1 4-4z M8.5 15.5 3 21',
    reply: 'M9 5 3 11l6 6v-4h3q6 0 9 6c0-7-3-10-9-10H9z',
    copy: 'M9 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM4 16V5a2 2 0 0 1 2-2h9',
    link: 'M9 15l6-6M7 11l-2 2a4.25 4.25 0 0 0 6 6l2-2M11 7l2-2a4.25 4.25 0 0 1 6 6l-2 2',
    trash: 'M4 6h16M9 6V3h6v3m-9 0 1 15h10l1-15m-8 4v7m4-7v7',
    flag: 'M5 21V4c6-4 8 4 14 0v10c-6 4-8-4-14 0',
    send: 'M20.2 3.2a.95.95 0 0 1 1.15 1.18l-4.1 15.03a1 1 0 0 1-1.6.46l-4.1-3.78-3.06 2.45a.7.7 0 0 1-1.14-.57l.14-4.47-4.67-1.9a.9.9 0 0 1 .04-1.68L20.2 3.2Zm-3.19 4.3-7.49 5.03 1.98.81 5.51-5.84Z',
    check: 'm5 12 4 4L19 6',
    checks: 'm3 12 4 4L17 6m-5 9 2 2L22 9',
    file: 'm20 11-8.5 8.5a5.3 5.3 0 0 1-7.5-7.5l9-9a3.6 3.6 0 0 1 5 5l-9 9a1.8 1.8 0 0 1-2.5-2.5L15 6',
    mic: 'M9 10V6a3 3 0 0 1 6 0v4a3 3 0 0 1-6 0 M5 10a7 7 0 0 0 14 0 M12 17v4 M9 21h6',
    close: 'M6 6l12 12 M18 6L6 18',
    down: 'M5 9l7 7 7-7',
    chat: 'M4 5h16v12H9l-5 4V5z',
    settings: 'M4 7h7m4 0h5 M4 17h3m4 0h9 M11 4v6 M7 14v6',
    filter: 'M3 5h18M6 12h12m-9 7h6',
    archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
    inbox: 'M3 11 6 4h12l3 7v8H3ZM3 12h5l2 3h4l2-3h5',
    unread: 'M18 10v7H9l-5 4V5h9 M22 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    tasks: 'M9 5h6v3H9zM8 6H5v15h14V6h-3M9 14l2 2 4-5',
    muted: 'M5 5l14 14M6 10l-2 7h12M9 5a6 6 0 0 1 9 5l1 3M10 20q2 2 4 0',
    people:
      'M5 20v-2a5 5 0 0 1 10 0v2 M10 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M17 5a4 4 0 0 1 0 7m1 2a5 5 0 0 1 3 5'
  };
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function initials(name) {
    return name.trim().split(/\s+/).slice(0, 2).map(part => Array.from(part)[0] || '').join('').toLocaleUpperCase('ru');
  }
  const inboxTime = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit'});
  const inboxDate = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'short'});
  function markedText(text, ranges, excerpt = false) {
    if (!excerpt && !ranges?.length) return text;
    // The search API returns Unicode character positions, including for emoji.
    const characters = Array.from(text);
    const first = ranges?.[0]?.[0] || 0;
    const start = excerpt ? Math.max(0, Math.min(first - 48, characters.length - 280)) : 0;
    const end = excerpt ? Math.min(characters.length, start + 280) : characters.length;
    const result = document.createDocumentFragment();
    if (start) result.append('…');
    let offset = start;
    for (const [left, right] of ranges || []) {
      if (left >= end) break;
      if (left > offset) result.append(characters.slice(offset, left).join(''));
      offset = Math.min(right, end);
      result.append(el('mark', 'chat-match', characters.slice(left, offset).join('')));
    }
    if (offset < end) result.append(characters.slice(offset, end).join(''));
    if (end < characters.length) result.append('…');
    return result;
  }
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', icons[name]);
    if (name === 'more') path.setAttribute('stroke-width', '3.2');
    svg.append(path);
    return svg;
  }
  function button(label, fn, options = {}) {
    const node = el('button', options.className || 'chat-button');
    node.type = 'button';
    if (options.icon) node.append(icon(options.icon));
    if (options.iconOnly) {
      node.title = label;
      node.setAttribute('aria-label', label);
    } else node.append(document.createTextNode(label));
    node.onclick = async () => {
      if (node.getAttribute('aria-busy') === 'true' || node.disabled) return;
      node.setAttribute('aria-busy', 'true');
      try {
        await fn(node);
      } catch (error) {
        if (error.name !== 'AbortError' && node.isConnected) {
          const target = node.closest('.chat-dialog, .chat-room, .chat-list')?.querySelector('[data-status]');
          if (target) {
            target.textContent = error.message || 'Не удалось выполнить действие. Повторите ещё раз.';
            target.hidden = false;
          }
        }
      } finally {
        node.removeAttribute('aria-busy');
      }
    };
    return node;
  }
  let fieldSerial = 0;
  function field(label, control) {
    const wrap = el('label', 'chat-field');
    const caption = el('span', '', label);
    caption.id = 'chat-field-label-' + (++fieldSerial);
    control.setAttribute('aria-labelledby', caption.id);
    wrap.append(caption, control);
    return wrap;
  }
  function input(type, placeholder) {
    const i = el('input');
    i.type = type;
    if (placeholder) i.placeholder = placeholder;
    return i;
  }
  function select(options, value) {
    const control = el('select');
    for (const [val, name] of options) {
      const item = el('option', '', name);
      item.value = val;
      control.append(item);
    }
    if (value !== undefined && value !== null) control.value = String(value);
    return control;
  }
  function status() {
    const n = el('p', 'chat-status');
    n.dataset.status = '';
    n.setAttribute('role', 'status');
    return n;
  }
  const viewKit = {el, initials, markedText, button, field, input, select, status, icon, kinds};
  const volatileDrafts = new Map();
  // File objects are never written to browser storage. A same-document back/forward
  // keeps the selection; reloading lets the author choose the file again.
  const selections = new Map();
  const ttl = 12 * 60 * 60 * 1000;
  function drafts(ctx) {
    const owner = ctx.actor;
    const selectionKey = (id) => owner + ':' + id;
    for (const [key, item] of selections) if (item.at < Date.now() - ttl) selections.delete(key);
    function read() {
      let data = volatileDrafts.get(owner);
      if (!data) {
        try {
          data = JSON.parse(sessionStorage.getItem(ctx.key));
        } catch (_) {}
      }
      if (!data || data.owner !== owner || !data.rooms) data = {owner, rooms: {}};
      Object.keys(data.rooms).forEach((id) => {
        if (data.rooms[id].at < Date.now() - ttl) delete data.rooms[id];
      });
      return data;
    }
    function persist(data) {
      if (!ctx.current()) return;
      volatileDrafts.set(owner, data);
      try {
        if (Object.keys(data.rooms).length) sessionStorage.setItem(ctx.key, JSON.stringify(data));
        else sessionStorage.removeItem(ctx.key);
      } catch (_) {
        /* Within this document the draft still survives navigation. */
      }
    }
    const initial = read();
    persist(initial);
    return {
      get(id) {
        return read().rooms[id] || {text: '', mentions: [], files: []};
      },
      set(id, draft) {
        const data = read();
        data.rooms[id] = {...draft, at: Date.now()};
        persist(data);
      },
      remove(id) {
        const data = read();
        delete data.rooms[id];
        selections.delete(selectionKey(id));
        persist(data);
      },
      file(id) {
        return selections.get(selectionKey(id));
      },
      select(id, file, kind) {
        if (file) selections.set(selectionKey(id), {file, kind, at: Date.now()});
        else selections.delete(selectionKey(id));
      },
      ids() {
        const ids = new Set(Object.keys(read().rooms).map(Number));
        const prefix = owner + ':';
        for (const key of selections.keys()) {
          if (key.startsWith(prefix)) ids.add(Number(key.slice(prefix.length)));
        }
        return ids;
      },
      indicators() {
        const labels = new Map();
        for (const [id, draft] of Object.entries(read().rooms)) {
          if (draft.pending) labels.set(Number(id), 'В очереди');
          else if (draft.text?.trim() || draft.nextText?.trim() || draft.selection ||
              draft.files?.length || draft.mentions?.length || draft.edit || draft.reply)
            labels.set(Number(id), 'Черновик');
        }
        return labels;
      },
      reconcile(ids) {
        const data = read();
        this.ids().forEach((id) => {
          if (!ids.has(id)) {
            delete data.rooms[id];
            selections.delete(selectionKey(id));
          }
        });
        persist(data);
      }
    };
  }
  function mount(root, ctx) {
    const life = new AbortController(),
      signal = life.signal,
      draftStore = drafts(ctx);
    let active = null,
      room = null,
      generation = 0,
      releaseBack = null,
      timer = null,
      dialog = null;
    let listItems = [],
      archive = false,
      folder = 'all',
      fingerprint = '',
      pull = 0,
      retryCount = 0,
      initialLink = ctx.link,
      roomReturn = null,
      searchRooms = null,
      listScroll = 0;
    const narrow = window.matchMedia('(max-width: 849px)');
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    root.className = 'chat-workspace';
    const list = el('section', 'chat-list');
    list.setAttribute('aria-label', 'Разговоры');
    const listHead = el('header', 'chat-heading'),
      title = el('h1', '', 'Чаты'),
      tools = el('div', 'chat-tools');
    title.tabIndex = -1;
    const actions = button('Новый чат', newChat, {icon: 'compose', iconOnly: true});
    tools.append(
      actions,
      button('Настройки чатов', directorySettings, {icon: 'settings', iconOnly: true})
    );
    listHead.append(title, tools);
    const filter = input('search', 'Поиск чатов');
    filter.enterKeyHint = 'search';
    filter.setAttribute('aria-label', 'Фильтр по названию чата');
    const searchBar = el('div', 'chat-directory-bar'),
      searchField = el('div', 'chat-directory-search'),
      filterButton = button('Фильтр чатов', chooseFolder, {className:'chat-button chat-filter-button', icon:'filter', iconOnly:true}),
      clearQuery = button('Очистить поиск чатов', () => {
        filter.value = '';
        filter.focus();
        paintList();
      }, {className:'chat-button chat-clear-query', icon:'close', iconOnly:true});
    filterButton.setAttribute('aria-haspopup', 'dialog');
    filterButton.hidden = clearQuery.hidden = true;
    const searchMessages = () => search(null, filter.value.trim());
    searchField.append(
      button('Поиск по сообщениям', searchMessages, {icon: 'search', iconOnly: true}),
      filter, clearQuery
    );
    searchBar.append(searchField, filterButton);
    filter.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Enter' && filter.value.trim()) {
        event.preventDefault();
        searchMessages();
      } else if (event.key === 'Escape' && (filter.value || folder !== 'all')) {
        event.preventDefault();
        event.stopPropagation();
        if (filter.value) clearQuery.click();
        else resetFolder();
      } else if (event.key === 'ArrowDown' && rows.querySelector('.chat-row')) {
        event.preventDefault();
        rows.querySelector('.chat-row').focus();
      }
    });
    const resetFilter = button('', resetFolder, {className:'chat-link chat-filter-reset'});
    resetFilter.hidden = true;
    const inMessages = button('В сообщениях', searchMessages, {className: 'chat-link chat-message-search', icon:'search'});
    inMessages.setAttribute('aria-label','Искать в сообщениях');
    inMessages.hidden = true;
    const group = el('div', 'chat-switch');
    group.dataset.glassSegments = 'chat-list';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Список разговоров');
    const currentBtn = button('Входящие', () => chooseArchive(false), {icon:'inbox', iconOnly:true}),
      archivedBtn = button('Архив', () => chooseArchive(true), {icon:'archive', iconOnly:true});
    for (const tab of [currentBtn, archivedBtn]) {
      const badge = el('span','chat-badge');
      badge.setAttribute('aria-hidden','true');
      badge.hidden = true;
      tab.append(badge);
    }
    group.append(currentBtn, archivedBtn);
    const listStatus = status(),
      rows = el('div', 'chat-rows'),
      details = el('section', 'chat-details');
    details.setAttribute('aria-label', 'Разговор');
    const selection = el('div', 'chat-selection'),
      undoBar = el('div', 'chat-undo');
    selection.hidden = undoBar.hidden = true;
    selection.append(resetFilter, inMessages);
    list.append(listHead, searchBar, group, selection, listStatus, rows, undoBar);
    root.append(list, details);
    function valid() {
      return !signal.aborted && root.isConnected && ctx.current();
    }
    function emptyDetail() {
      details.replaceChildren(el('p', 'chat-centered', 'Выберите разговор'));
    }
    emptyDetail();
    function sheet(title, build) {
      const local = new AbortController();
      ctx.modal(title, '<div class="chat-dialog"></div>', (node) => {
        const content = node.querySelector('.chat-dialog'),
          msg = status();
        content.append(msg);
        dialog = content;
        Promise.resolve()
          .then(() => build(content, msg, local.signal))
          .catch((err) => {
            if (!local.signal.aborted) msg.textContent = err.message;
          });
        ctx.onModalClose(() => {
          local.abort();
          if (dialog === content) dialog = null;
        });
      });
    }
    function api(path, options = {}) {
      return ctx.api(path, {signal, ...options});
    }
    // Move only the incoming, live pane. A permission change can clear it immediately.
    let slide = null;
    function stopSlide() {
      slide?.cancel();
      slide = null;
    }
    function slideIn(pane, from) {
      stopSlide();
      if (reducedMotion.matches || document.hidden || !pane.animate || root.closest('[data-page-transition]')) return;
      const style = getComputedStyle(document.documentElement);
      const duration = parseFloat(style.getPropertyValue(pane === rows ? '--motion-control' : '--motion-dismiss'));
      if (!duration) return;
      slide = pane.animate([
        {transform: from === 'right' ? 'translate3d(100%,0,0)' : 'translate3d(-100%,0,0)'},
        {transform: 'translate3d(0,0,0)'}
      ], {duration, easing: style.getPropertyValue('--section-ease').trim() || 'ease-out'});
    }
    reducedMotion.addEventListener('change', stopSlide, {signal});
    signal.addEventListener('abort', stopSlide, {once: true});
    function chooseArchive(next) {
      if (!valid() || next === archive) return;
      archive = next;
      title.textContent = archive ? 'Архив' : 'Чаты';
      paintList();
      rows.scrollTop = 0;
      slideIn(rows, archive ? 'right' : 'left');
    }
    const roomName = entry => entry.title || kinds[entry.kind] || 'Разговор';
    const normalizeRoomSearch = value => value.trim().toLocaleLowerCase('ru').replace(/ё/g, 'е');
    const folders = [
      ['all', 'Все чаты', 'chat', () => true],
      ['unread', 'Непрочитанные', 'unread', entry => entry.unread > 0],
      ['direct', 'Личные', 'chat', entry => entry.kind === 'direct'],
      ['groups', 'Группы', 'people', entry => ['group','cell','region'].includes(entry.kind)],
      ['tasks', 'Задачи', 'tasks', entry => entry.kind === 'task'],
      ['announcements', 'Объявления', 'pin', entry => entry.kind === 'announcements'],
      ['drafts', 'Черновики', 'compose', (entry, indicators) => entry.can_write && indicators.has(entry.id)],
    ];
    function setFolder(key) {
      folder = key;
      paintList();
      rows.scrollTop = 0;
      (filterButton.hidden ? filter : filterButton).focus({preventScroll:true});
    }
    function resetFolder() { setFolder('all'); }
    function chooseFolder() {
      sheet('Фильтр чатов', container => {
        const indicators = draftStore.indicators();
        const source = listItems.filter(entry => Boolean(entry.archived) === archive);
        for (const [key,label,glyph,accept] of folders) {
          const count = source.filter(entry => accept(entry, indicators)).length;
          if (!count && !['all','unread',folder].includes(key)) continue;
          const choice = button('', () => {
            ctx.closeModal(true);
            setFolder(key);
          }, {className:'chat-option chat-folder-choice',icon:glyph});
          choice.dataset.chatFilter = key;
          choice.setAttribute('aria-pressed', String(folder === key));
          choice.append(el('span','',label), el('small','',count));
          if (folder === key) choice.append(icon('check'));
          container.append(choice);
        }
      });
    }
    function paintList() {
      if (!valid()) return;
      currentBtn.setAttribute('aria-pressed', String(!archive));
      archivedBtn.setAttribute('aria-pressed', String(archive));
      // Both totals refer to the full folders, independent of the current search.
      for (const tab of [currentBtn, archivedBtn]) {
        const total = listItems.reduce((sum, item) => Boolean(item.archived) === (tab === archivedBtn)
          ? sum + Number(item.unread || 0) : sum, 0);
        const badge = tab.querySelector('.chat-badge');
        badge.hidden = !total;
        badge.textContent = total > 99 ? '99+' : total ? String(total) : '';
        tab.setAttribute('aria-label', tab.title + (total ? '. Непрочитанных ' + badge.textContent : ''));
        if (total > 99) tab.setAttribute('aria-description','Всего непрочитанных ' + total);
        else tab.removeAttribute('aria-description');
      }
      const indicators = draftStore.indicators();
      const [,label,,accept] = folders.find(([key]) => key === folder);
      const q = normalizeRoomSearch(filter.value),
        focused = rows.contains(document.activeElement) && document.activeElement?.dataset.room;
      inMessages.hidden = !q;
      clearQuery.hidden = !filter.value;
      filterButton.hidden = !listItems.length && folder === 'all';
      resetFilter.hidden = folder === 'all';
      selection.hidden = inMessages.hidden && resetFilter.hidden;
      if (!resetFilter.hidden) {
        resetFilter.setAttribute('aria-label', 'Сбросить фильтр «' + label + '»');
        resetFilter.replaceChildren(el('span','',label), icon('close'));
      }
      const terms = q.split(/\s+/).filter(Boolean);
      const matchesName = entry => {
        if (!accept(entry, indicators)) return false;
        if (!terms.length) return true;
        const name = normalizeRoomSearch(roomName(entry));
        return terms.every(word => name.includes(word));
      };
      const matches = listItems.filter(
        (r) => Boolean(r.archived) === archive && matchesName(r)
      );
      matches.sort((a, b) => Number(b.pinned) - Number(a.pinned));
      rows.replaceChildren();
      if (!matches.length) {
        if (q || folder !== 'all') {
          const otherArchive = !archive;
          const otherMatches = listItems.some(r => Boolean(r.archived) === otherArchive && matchesName(r));
          const location = otherArchive ? 'в архиве' : 'во входящих';
          const empty = q ? 'Совпадений по названию нет' : folder === 'unread' ? 'Всё прочитано' : 'Нет чатов по фильтру';
          rows.append(el('p', 'chat-empty', otherMatches ? 'Есть совпадения ' + location : empty));
          if (otherMatches) rows.append(button('Показать ' + location, () => {
            chooseArchive(otherArchive);
            (otherArchive ? archivedBtn : currentBtn).focus({preventScroll:true});
          }));
        } else {
          rows.append(el('p', 'chat-empty', archive ? 'В архиве пока пусто' : 'Переписок пока нет'));
          if (!archive) rows.append(button('Начать разговор', newChat, {icon: 'compose'}));
        }
      }
      const today = new Date().toDateString();
      for (const r of matches) {
        const row = button('', () => {
          if (row.isConnected && !dialog?.isConnected) return openRoom(r);
        }, {className: 'chat-row'});
        row.dataset.room = r.id;
        row.setAttribute('aria-current', String(r.id === room?.id));
        if (r.state === 'active' && !r.awaiting_acceptance) {
          row.setAttribute('aria-keyshortcuts', 'Shift+F10');
          row.setAttribute('aria-description', 'Действия с чатом доступны при удержании или через контекстное меню.');
        }
        const name = roomName(r),
          caption = el('span', 'chat-row-body');
        const avatar = el('span', 'chat-avatar', initials(name));
        if (r.kind === 'task') avatar.replaceChildren(icon('tasks'));
        avatar.setAttribute('aria-hidden', 'true');
        avatar.classList.add('chat-avatar--' + r.id % 4);
        const subtitle = el('small');
        if (r.state === 'pending') subtitle.textContent = 'Приглашение';
        else if (r.awaiting_acceptance) subtitle.textContent = 'Ожидает принятия';
        else if (r.can_write && r.id !== room?.id && indicators.has(r.id)) {
          subtitle.classList.add('chat-draft');
          subtitle.textContent = indicators.get(r.id);
        } else {
          subtitle.textContent = ((r.list_preview ?? r.preview) && r.last_preview) || kinds[r.kind];
        }
        const heading = el('strong', '', name);
        // A task already has an icon. Use the spare line for its distinguishing
        // words instead of repeating “Задача” in every row of the directory.
        if (r.kind === 'task' && subtitle.textContent === kinds.task) {
          heading.classList.add('chat-task-title');
          subtitle.classList.add('sr-only');
        }
        if (r.notify_mode === 'off') {
          heading.prepend(icon('muted'));
          heading.append(el('span','sr-only',' Уведомления отключены'));
        }
        heading.title = name;
        caption.append(heading, subtitle);
        row.append(avatar, caption);
        const meta = el('span', 'chat-row-side');
        const when = r.last_activity_at && new Date(r.last_activity_at);
        if (when && Number.isFinite(when.getTime())) {
          const format = when.toDateString() === today ? inboxTime : inboxDate;
          const t = el('time', 'chat-row-time', format.format(when));
          t.dateTime = when.toISOString();
          meta.append(t);
        }
        if (r.unread) {
          const n = el('span', 'chat-badge', r.unread > 99 ? '99+' : r.unread);
          n.setAttribute('aria-label', 'Непрочитанных ' + r.unread);
          meta.append(n);
        }
        if (r.pinned) {
          if (!r.unread) meta.append(icon('pin'));
          meta.append(el('span', 'sr-only', 'Закреплён'));
        }
        if (meta.childElementCount) row.append(meta);
        rows.append(row);
      }
      if (focused) (rows.querySelector('[data-room="' + Number(focused) + '"]') || title).focus({preventScroll: true});
    }
    filter.oninput = () => { paintList(); rows.scrollTop = 0; };
    let menuRoom = null, undoTimer, undo, hold;
    function clearUndo() {
      clearTimeout(undoTimer);
      undo = null;
      undoBar.hidden = true;
      undoBar.replaceChildren();
    }
    // Apply just the changed preference. Other devices may have changed the
    // remaining notification and privacy settings while this menu was open.
    async function changeSetting(id, field, value, scope) {
      const current = listItems.find(entry => entry.id === id);
      if (!current || Boolean(current[field]) === value) {
        if (scope) ctx.closeModal(true);
        clearUndo();
        return;
      }
      const updated = await api('/conversations/' + id + '/preferences', {
        method:'PATCH', body:{[field]:value}, signal:scope || signal
      });
      if (!valid() || scope?.aborted || !listItems.some(entry => entry.id === id)) return;
      if (scope) ctx.closeModal(true);
      clearUndo();
      // Ignore directory reads begun before the write was acknowledged.
      pull++;
      listItems = listItems.map(entry => entry.id === id ? updated : entry);
      fingerprint = '';
      if (room?.id === id && active) {
        room = updated;
        active.update(updated);
      }
      paintList();
      ctx.unread(listItems.reduce((sum, entry) => sum + (entry.archived ? 0 : Number(entry.unread || 0)), 0));
      if (!room || list.contains(document.activeElement) || document.activeElement === document.body) {
        const target = rows.querySelector('[data-room="' + id + '"]');
        (target || (archive ? archivedBtn : currentBtn)).focus({preventScroll:true});
      }
      if (!scope) return;
      undo = {id, field, value};
      const label = field === 'pinned' ? (value ? 'Чат закреплён' : 'Чат откреплён') :
        (value ? 'Чат в архиве' : 'Чат во входящих');
      const message = el('span', '', label);
      message.setAttribute('role','status');
      undoBar.hidden = false;
      undoBar.append(message, button('Отменить', () => changeSetting(id,field,!value), {className:'chat-link'}));
      undoTimer = setTimeout(() => {
        if (!undoBar.contains(document.activeElement)) clearUndo();
      }, 6500);
    }
    function showRoomActions(row) {
      if (!valid() || !row?.isConnected || dialog?.isConnected ||
          document.hidden || document.body.classList.contains('has-modal')) return;
      const entry = listItems.find(item => item.id === Number(row.dataset.room));
      if (!entry || entry.state !== 'active' || entry.awaiting_acceptance) return;
      row.focus({preventScroll:true});
      sheet(roomName(entry), (body, msg, scope) => {
        menuRoom = entry.id;
        scope.addEventListener('abort', () => { menuRoom = null; }, {once:true});
        const toggle = (field, label, glyph) => button(label, async () => {
          for (const action of body.querySelectorAll('button')) action.disabled = true;
          try { await changeSetting(entry.id, field, !entry[field], scope); }
          finally {
            if (!scope.aborted) for (const action of body.querySelectorAll('button')) action.disabled = false;
          }
        }, {className:'chat-option chat-shortcut',icon:glyph});
        body.append(
          toggle('pinned', entry.pinned ? 'Открепить чат' : 'Закрепить чат', 'pin'),
          toggle('archived', entry.archived ? 'Вернуть во входящие' : 'В архив', 'archive'),
          button('Поиск в чате', () => search(entry.id), {className:'chat-option chat-shortcut',icon:'search'})
        );
      });
    }
    function clearHold() {
      if (!hold) return;
      clearTimeout(hold.timer);
      hold = null;
    }
    function showHeldMenu(row) {
      if (!hold) return;
      clearHold();
      if (!row.isConnected || document.hidden) return;
      // Some WebViews retarget the trailing click onto the newly opened
      // sheet. Only a separate press may change an archive/pin setting.
      const release = event => {
        if (event.type === 'click') {
          if (!event.isTrusted || !event.detail) return;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        document.removeEventListener('click', release, true);
        document.removeEventListener('pointerdown', release, true);
      };
      document.addEventListener('click', release, {capture:true, signal});
      document.addEventListener('pointerdown', release, {capture:true, signal});
      showRoomActions(row);
    }
    rows.addEventListener('pointerdown', event => {
      clearHold();
      const row = event.target.closest('.chat-row[aria-keyshortcuts]');
      if (!row || event.pointerType !== 'touch' || !event.isPrimary) return;
      hold = {x:event.clientX, y:event.clientY, timer:setTimeout(() => showHeldMenu(row), 490)};
    });
    rows.addEventListener('pointermove', event => {
      if (hold && Math.hypot(event.clientX-hold.x,event.clientY-hold.y) > 10) clearHold();
    }, {passive:true});
    for (const name of ['pointerup','pointercancel','scroll']) rows.addEventListener(name, clearHold, {passive:true});
    rows.addEventListener('contextmenu', event => {
      const row = event.target.closest('.chat-row[aria-keyshortcuts]');
      if (!row) return;
      event.preventDefault();
      if (hold) showHeldMenu(row);
      else showRoomActions(row);
    });
    rows.addEventListener('keydown', event => {
      const row = event.target.closest('.chat-row');
      if (!row) return;
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        showRoomActions(row);
      } else if (event.key === 'Escape' && (filter.value || folder !== 'all')) {
        event.preventDefault();
        event.stopPropagation();
        if (filter.value) clearQuery.click();
        else resetFolder();
      } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        (event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling || filter)?.focus();
      }
    });
    signal.addEventListener('abort', () => { clearHold(); clearUndo(); }, {once:true});
    function clearRoom(purge = false) {
      stopSlide();
      const hadRoom = room !== null;
      initialLink = null;
      generation++;
      if (purge && room) {
        // Discard any directory response started before access was revoked.
        pull++;
        draftStore.remove(room.id);
        // The last directory poll can still contain the revoked conversation's preview.
        listItems = listItems.filter(item => item.id !== room.id);
        fingerprint = '';
      }
      active?.dispose();
      active = null;
      room = null;
      releaseBack?.();
      releaseBack = null;
      root.classList.remove('chat-open');
      emptyDetail();
      paintList();
      roomReturn = null;
      if (hadRoom) {
        layout();
        if (narrow.matches) rows.scrollTop = listScroll;
      }
    }
    function back() {
      const old = room?.id,
        callback = roomReturn;
      clearRoom();
      if (callback) {
        callback().catch((e) => {
          if (valid() && !room) {
            listStatus.textContent = e.message;
            title.focus({preventScroll:true});
          }
        });
        return;
      }
      const target = rows.querySelector('[data-room="' + Number(old) + '"]') || title;
      target.focus({preventScroll:true});
      if (narrow.matches) slideIn(list, 'left');
    }
    function revoked(text) {
      if (!valid()) return;
      const focused = document.activeElement;
      const restoreFocus = details.contains(focused) || dialog?.closest('.modal')?.contains(focused);
      if (dialog?.isConnected) ctx.closeModal(true);
      clearRoom(true);
      listStatus.textContent = text || 'Доступ к разговору закрыт.';
      if (restoreFocus) title.focus({preventScroll:true});
    }
    async function refreshList() {
      const id = ++pull;
      const [inbox, archived] = await Promise.all([
        api('/conversations'),
        api('/conversations?archived=true')
      ]);
      if (!valid() || id !== pull) return;
      const items = [...(inbox.items || []), ...(archived.items || [])],
        mark = JSON.stringify(items);
      const readable = new Set(items.filter(r => r.state === 'active' && !r.awaiting_acceptance).map(r => r.id));
      const openId = room?.id;
      let updated = openId && items.find(r => r.id === openId);
      // A person may open a hidden conversation from a search result or an old bookmark.
      if (openId && !updated) {
        try {
          updated = await api('/conversations/' + openId);
          if (updated.state === 'active' && !updated.awaiting_acceptance) readable.add(openId);
        } catch (e) {
          if (e.status !== 404 && e.status !== 403) throw e;
        }
      }
      const localIds = new Set([...draftStore.ids(), ...(searchRooms || [])]);
      const unlisted = [...localIds].filter(cid => cid !== openId && !readable.has(cid));
      for (let i = 0; i < unlisted.length; i += 50) {
        const grants = await api('/conversations/check-access', {
          method: 'POST', body: {ids: unlisted.slice(i, i + 50)}
        });
        for (const cid of grants.ids) readable.add(cid);
      }
      if (!valid() || id !== pull || openId !== room?.id) return;
      if (menuRoom && !readable.has(menuRoom)) ctx.closeModal(true);
      if (undo && !items.some(entry => entry.id === undo.id && readable.has(undo.id) &&
          Boolean(entry[undo.field]) === undo.value)) clearUndo();
      if (searchRooms && [...searchRooms].some(cid => localIds.has(cid) && !readable.has(cid))) {
        ctx.closeModal(true);
        listStatus.textContent = 'Доступ к результату поиска изменился.';
      }
      listItems = items;
      draftStore.reconcile(readable);
      if (room && !updated) revoked();
      else if (updated && active) {
        room = updated;
        active.update(updated);
      }
      if (mark !== fingerprint) {
        fingerprint = mark;
        paintList();
      }
      ctx.unread((inbox.items || []).reduce((sum, r) => sum + Number(r.unread || 0), 0));
    }
    async function openRoom(target, around, returnAction, searchHit) {
      if (!valid()) return;
      clearUndo();
      const fromList = !room && !returnAction && narrow.matches;
      if (!room) listScroll = rows.scrollTop;
      clearRoom();
      room = target;
      roomReturn = returnAction;
      root.classList.add('chat-open');
      paintList();
      if (narrow.matches) window.scrollTo({top:0, behavior:'instant'});
      layout();
      releaseBack = ctx.pushBackLayer(back);
      const current = ++generation;
      active = window.CabinetMessengerRoom({
        ...ctx,
        ...viewKit,
        sheet,
        api,
        drafts: draftStore,
        room,
        searchHit,
        root: details,
        back,
        backLabel: returnAction ? 'Назад к задаче' : 'К списку чатов',
        search,
        valid: () => valid() && current === generation,
        refreshList,
        revoked
      });
      if (fromList) slideIn(details, 'right');
      await active.start(around);
    }
    async function resolveLink(link, searchHit) {
      const before = generation;
      let target;
      if (link.kind) target = await api('/conversations', {method: 'POST', body: link});
      else target = listItems.find((r) => r.id === link.id) || (await api('/conversations/' + link.id));
      if (!valid()) return;
      if (link.kind) await refreshList();
      if (!valid() || generation !== before) return;
      const returnAction = link.kind === 'task'
        ? () => ctx.task(link.context_id)
        : target.id === room?.id ? roomReturn : null;
      await openRoom(target, link.message_id, returnAction, searchHit);
    }
    async function createRoom(body) {
      const next = await api('/conversations', {method: 'POST', body});
      if (!valid() || !dialog) return;
      ctx.closeModal(true);
      await refreshList();
      await openRoom(next);
    }
    function newChat() {
      sheet('Новый чат', async (container, msg, scope) => {
        const allowed = [
          ['direct', 'Личный чат'],
          ['code', 'По коду приглашения'],
          ['group', 'Группа']
        ];
        const contexts = (await api('/contexts', {signal: scope})).items || [];
        if (scope.aborted || !valid()) return;
        if (contexts.some((c) => c.kind === 'region')) allowed.push(['region', 'Чат региона']);
        if (contexts.some((c) => c.kind === 'cell')) allowed.push(['cell', 'Чат вузовской ячейки']);
        const kind = select(allowed),
          panel = el('div', 'chat-form');
        container.append(field('Вид разговора', kind), panel);
        let queryVersion = 0,
          debounce;
        scope.addEventListener('abort', () => clearTimeout(debounce), {once: true});
        function rebuild() {
          clearTimeout(debounce);
          ++queryVersion;
          panel.replaceChildren();
          msg.textContent = '';
          if (kind.value === 'code') {
            const code = input('text');
            code.autocomplete = 'off';
            code.maxLength = 160;
            panel.append(
              field('Код от собеседника', code),
              button(
                'Запросить переписку',
                () => {
                  if (!code.value.trim()) throw new Error('Вставьте код приглашения.');
                  return createRoom({kind: 'direct', invite_code: code.value.trim()});
                },
                {className: 'chat-primary'}
              )
            );
            return;
          }
          if (!['direct', 'group'].includes(kind.value)) {
            const choices = contexts.filter((c) => c.kind === kind.value).map((c) => [c.id, c.title]);
            const context = select(choices);
            panel.append(
              field('Область', context),
              button('Открыть разговор', () =>
                createRoom({kind: kind.value, context_id: Number(context.value)})
              )
            );
            return;
          }
          const title = input('text');
          title.maxLength = 120;
          const people = el('div', 'chat-options'),
            q = input('search', 'Имя или фамилия'),
            selected = new Map();
          const selections = el('div', 'chat-tags');
          const isGroup = kind.value === 'group';
          if (isGroup) panel.append(field('Название группы', title));
          panel.append(field('Участники', q), selections, people);
          function choices() {
            selections.replaceChildren();
            for (const [id, name] of selected)
              selections.append(
                button(
                  name + ' ×',
                  () => {
                    selected.delete(id);
                    choices();
                    load();
                  },
                  {className: 'chat-chip'}
                )
              );
          }
          async function load() {
            const token = ++queryVersion;
            msg.textContent = 'Ищем участников…';
            try {
              const data = await api('/contacts?q=' + encodeURIComponent(q.value.trim()), {signal: scope});
              if (!valid() || scope.aborted || token !== queryVersion) return;
              msg.textContent = '';
              people.replaceChildren();
              for (const person of data.items || [])
                if (person.id !== ctx.actor && !selected.has(person.id)) {
                  people.append(
                    button(
                      person.name,
                      () =>
                        isGroup
                          ? (selected.set(person.id, person.name), choices(), load())
                          : createRoom({kind: 'direct', user_id: person.id}),
                      {className: 'chat-option'}
                    )
                  );
                }
              if (!people.childElementCount) people.append(el('p', 'chat-empty', 'Участники не найдены'));
            } catch (e) {
              if (!scope.aborted && token === queryVersion) msg.textContent = e.message;
            }
          }
          q.oninput = () => {
            ++queryVersion;
            clearTimeout(debounce);
            debounce = setTimeout(load, 220);
          };
          if (isGroup)
            panel.append(
              button(
                'Создать группу',
                () => {
                  if (!title.value.trim()) {
                    title.focus();
                    throw new Error('Введите название группы.');
                  }
                  return createRoom({
                    kind: 'group',
                    title: title.value.trim(),
                    member_ids: [...selected.keys()]
                  });
                },
                {className: 'chat-primary'}
              )
            );
          void load();
        }
        kind.onchange = rebuild;
        rebuild();
      });
    }
    function directorySettings() {
      sheet('Настройки чатов', async (container, msg, scope) => {
        const conf = await api('/contact-settings', {signal: scope});
        if (scope.aborted) return;
        const allow = input('checkbox');
        allow.checked = Boolean(conf.allow_requests);
        container.append(field('Принимать запросы на переписку', allow));
        allow.onchange = async () => {
          const value = allow.checked;
          allow.disabled = true;
          try {
            await api('/contact-settings', {method: 'PATCH', body: {allow_requests: value}, signal: scope});
            if (!scope.aborted) msg.textContent = 'Настройка сохранена.';
          } catch (e) {
            if (!scope.aborted) {
              allow.checked = !value;
              msg.textContent = e.message;
            }
          } finally {
            allow.disabled = false;
          }
        };
        container.append(
          button('Получить код для нового собеседника', async () => {
            const invitation = await api('/invite-code', {method: 'POST', signal: scope});
            if (scope.aborted) return;
            const code = input('text');
            code.value = invitation.code;
            code.readOnly = true;
            const existing = container.querySelector('[data-code]');
            existing?.remove();
            const block = el('div', 'chat-form');
            block.dataset.code = '';
            block.append(
              field('Одноразовый код на 24 часа', code),
              el(
                'p',
                'chat-muted',
                'Передайте код лично тому, от кого ждёте запрос. Подтверждение придёт сюда.'
              )
            );
            container.append(block);
            code.focus();
            code.select();
          })
        );
        container.append(
          button('Заблокированные собеседники', () =>
            sheet('Заблокированные', async (box, msg, scope) => {
              const result = await api('/blocks', {signal: scope});
              if (scope.aborted) return;
              if (!result.items?.length) msg.textContent = 'Вы никого не заблокировали.';
              for (const person of result.items || [])
                box.append(
                  button('Разблокировать · ' + person.name, async () => {
                    await api('/blocks/' + person.id, {method: 'DELETE'});
                    if (valid() && !scope.aborted) {
                      ctx.closeModal(true);
                      await refreshList();
                    }
                  })
                );
            })
          )
        );
        if (ctx.me.role === 'superuser' || ctx.me.roles?.includes('superuser'))
          container.append(
            button('Жалобы на сообщения', () =>
              sheet('Жалобы на сообщения', async (box, msg, scope) => {
                const result = await api('/reports', {signal: scope});
                if (scope.aborted) return;
                if (!result.items?.length) msg.textContent = 'Открытых жалоб нет.';
                for (const report of result.items || []) {
                  const item = el('article', 'chat-report');
                  item.append(
                    el('strong', '', 'Жалоба № ' + report.id),
                    el('p', '', report.reason),
                    el('blockquote', '', report.excerpt || 'Сообщение удалено'),
                    button('Закрыть жалобу', async () => {
                      await api('/reports/' + report.id + '/resolve', {method: 'POST'});
                      if (!scope.aborted) {
                        item.remove();
                        msg.textContent = 'Жалоба закрыта.';
                      }
                    })
                  );
                  box.append(item);
                }
              })
            )
          );
      });
    }
    function search(onlyRoom, initialQuery = '') {
      sheet(onlyRoom ? 'Поиск в чате' : 'Поиск по сообщениям', async (container, msg, scope) => {
        container.classList.add('chat-search-dialog');
        const shownRooms = new Set();
        searchRooms = shownRooms;
        scope.addEventListener('abort', () => {
          if (searchRooms === shownRooms) searchRooms = null;
        }, {once: true});
        const q = input('search', 'Слово или фраза'),
          form = el('form', 'chat-form'),
          extra = el('details'),
          summary = el('summary', '', 'Фильтры');
        const author = select([['', 'Все авторы']]),
          since = input('date'),
          until = input('date'),
          file = input('checkbox');
        extra.append(
          summary,
          field('Автор', author),
          field('С даты', since),
          field('По дату', until),
          field('С вложениями', file)
        );
        const submit = el('button', 'chat-primary chat-search-submit');
        submit.type = 'submit';
        submit.setAttribute('aria-label', 'Найти');
        submit.title = 'Найти';
        submit.append(icon('search'));
        const phrase = field('Текст сообщения', q);
        phrase.firstElementChild.classList.add('sr-only');
        q.enterKeyHint = 'search';
        const line = el('div', 'chat-query-line');
        line.append(phrase, submit);
        form.append(line, extra);
        const results = el('div', 'chat-options chat-search-results');
        container.append(form, results);
        if (onlyRoom) {
          const calendar = el('details');
          const day = input('date');
          day.required = true;
          calendar.append(el('summary', '', 'Перейти к дате'), field('День переписки', day));
          calendar.append(button('Открыть начало дня', async () => {
            if (!day.reportValidity()) return;
            const start = new Date(day.value + 'T00:00:00');
            const end = new Date(start);
            end.setDate(end.getDate() + 1);
            const params = new URLSearchParams({start: start.toISOString(), end: end.toISOString()});
            const data = await api('/conversations/' + onlyRoom + '/day?' + params, {signal: scope});
            if (scope.aborted || !valid()) return;
            if (!data.message_id) {
              msg.textContent = 'За этот день сообщений нет.';
              return;
            }
            ctx.closeModal(true);
            await resolveLink({id: onlyRoom, message_id: data.message_id});
          }));
          container.insertBefore(calendar, results);
          calendar.addEventListener('toggle', () => { if (calendar.open) extra.open = false; });
          extra.addEventListener('toggle', () => { if (extra.open) calendar.open = false; });
        }
        q.value = initialQuery;
        q.focus();
        let nextAuthor = 0;
        const moreAuthors = button('Ещё авторы', loadAuthors);
        moreAuthors.hidden = true;
        author.parentElement.after(moreAuthors);
        async function loadAuthors() {
          const params = new URLSearchParams({after: String(nextAuthor)});
          if (onlyRoom) params.set('conversation_id', onlyRoom);
          moreAuthors.disabled = true;
          try {
            const data = await api('/search/authors?' + params, {signal: scope});
            if (scope.aborted) return;
            for (const person of data.items) {
              const label = person.id === ctx.actor ? 'Я · ' + person.name : person.name;
              const option = el('option', '', label);
              option.value = person.id;
              author.append(option);
            }
            nextAuthor = data.next_after;
            moreAuthors.hidden = nextAuthor === null;
            moreAuthors.textContent = 'Ещё авторы';
          } catch (error) {
            if (scope.aborted) return;
            moreAuthors.hidden = false;
            moreAuthors.textContent = 'Повторить загрузку авторов';
            msg.textContent = error.message;
          } finally {
            moreAuthors.disabled = false;
          }
        }
        extra.addEventListener('toggle', () => {
          if (extra.open && nextAuthor === 0 && !moreAuthors.disabled) void loadAuthors();
        });
        let token = 0,
          cursor = null,
          lastQuery = '';
        // A slow response or the “more” cursor must not repopulate the
        // results of a query that the user has since changed or erased.
        form.addEventListener('input', () => {
          summary.toggleAttribute('data-active', Boolean(author.value || since.value || until.value || file.checked));
          token++;
          cursor = null;
          lastQuery = '';
          submit.disabled = false;
          msg.textContent = '';
          results.replaceChildren();
          shownRooms.clear();
        });
        async function run(more) {
          if (!q.value.trim() && !since.value && !until.value && !file.checked && !author.value) {
            msg.textContent = 'Введите текст или выберите фильтр.';
            return;
          }
          if (since.value && until.value && since.value > until.value) {
            msg.textContent = 'Проверьте диапазон дат.';
            return;
          }
          const current = ++token;
          const params = new URLSearchParams();
          const end = until.value ? new Date(until.value + 'T23:59:59.999') : null,
            start = since.value ? new Date(since.value + 'T00:00:00') : null;
          for (const [key, value] of Object.entries({
            q: q.value.trim(),
            from_date: start?.toISOString(),
            to_date: end?.toISOString(),
            author_id: author.value,
            conversation_id: onlyRoom,
            has_file: file.checked ? 'true' : ''
          }))
            if (value) params.set(key, value);
          const query = params.toString();
          if (more && query === lastQuery && cursor) params.set('before', cursor);
          else {
            cursor = null;
            results.replaceChildren();
            shownRooms.clear();
          }
          lastQuery = query;
          submit.disabled = true;
          msg.textContent = 'Ищем…';
          try {
            const data = await api('/search?' + params, {signal: scope});
            if (scope.aborted || current !== token) return;
            if (!more && data.items?.length) extra.open = false;
            results.querySelector('[data-next]')?.remove();
            msg.textContent = '';
            const names = new Map(listItems.map(item => [item.id, roomName(item)]));
            for (const m of data.items || []) {
              shownRooms.add(m.conversation_id);
              const author = m.author_name || 'Участник';
              const plainText = m.text || 'Вложение';
              const excerpt = el('span');
              excerpt.append(markedText(plainText, m.match_ranges, true));
              const entry = button(
                '',
                async () => {
                  ctx.closeModal(true);
                  await resolveLink({id: m.conversation_id, message_id: m.id}, {
                    id: m.id, version: m.version, ranges: m.match_ranges
                  });
                },
                {className: 'chat-option'}
              );
              entry.setAttribute('aria-label', author + ' · ' + excerpt.textContent);
              const from = onlyRoom ? '' : names.get(m.conversation_id);
              const stamp = m.created_at && new Date(m.created_at);
              const time = stamp && Number.isFinite(stamp.getTime()) ? inboxDate.format(stamp) + ' ' + inboxTime.format(stamp) : '';
              const source = [from && from !== author && from, time].filter(Boolean).join(' · ');
              entry.append(el('strong', '', author));
              if (source) {
                entry.setAttribute('aria-description', source);
                entry.append(el('small', 'chat-search-source', source));
              }
              entry.append(excerpt);
              results.append(entry);
            }
            cursor = data.next_before ?? data.next_cursor;
            if (cursor) {
              const moreBtn = button('Показать ещё', () => run(true));
              moreBtn.dataset.next = '';
              results.append(moreBtn);
            }
            if (!results.childElementCount) msg.textContent = 'Сообщения не найдены.';
            // Keep Escape and Tab inside the sheet after Enter or after the
            // focused submit button was disabled. The keyboard can retract.
            if (!more && (document.activeElement === q || document.activeElement === document.body)) {
              (results.firstElementChild || q).focus({preventScroll:true});
            }
          } catch (e) {
            if (!scope.aborted && current === token) msg.textContent = e.message;
          } finally {
            if (!scope.aborted && current === token) submit.disabled = false;
          }
        }
        form.onsubmit = (e) => {
          e.preventDefault();
          void run(false);
        };
        if (initialQuery) void run(false);
      });
    }
    async function tick() {
      clearTimeout(timer);
      if (!valid()) return;
      let completedPoll = false;
      if (!document.hidden && navigator.onLine !== false) {
        try {
          if (!active || active.listDue()) await refreshList();
          if (!valid()) return;
          if (initialLink) {
            const link = initialLink, before = generation;
            initialLink = null;
            try {
              await resolveLink(link);
              if (valid()) listStatus.textContent = '';
            } catch (e) {
              const temporary = !e.status || e.status === 408 || e.status === 429 || e.status >= 500;
              if (valid() && generation === before && temporary) initialLink = link;
              throw e;
            }
          }
          if (active) completedPoll = await active.sync();
          retryCount = 0;
        } catch (e) {
          if (!valid()) return;
          retryCount++;
          if ([401, 403].includes(e.status)) {
            revoked();
            clearUndo();
            listItems = [];
            fingerprint = '';
            draftStore.reconcile(new Set());
            paintList();
          }
          listStatus.textContent = e.message;
        }
      }
      if (valid()) {
        const delay = completedPoll ? 120 : active ? 850 : 4500;
        timer = setTimeout(tick, delay * Math.min(8, 2 ** retryCount) + Math.random() * 120);
      }
    }
    function wake() {
      if (!document.hidden && !signal.aborted) {
        clearTimeout(timer);
        timer = setTimeout(tick, 120);
      }
    }
    document.addEventListener('visibilitychange', wake, {signal});
    window.addEventListener('online', wake, {signal});
    const vv = window.visualViewport;
    function layout() {
      if (!valid()) return;
      const bounds = root.getBoundingClientRect(),
        dock = document.getElementById('tabs')?.getBoundingClientRect();
      const full = narrow.matches && room !== null;
      const viewport = full && vv && Math.abs(vv.scale - 1) >= .01 ? null : vv;
      const visibleTop = viewport?.offsetTop || 0,
        visibleBottom = visibleTop + (viewport?.height || innerHeight);
      // Desktop navigation sits beside the conversation. Only a dock crossing this
      // column can cover the composer at the bottom of the visible viewport.
      const across = dock && dock.width > 0 && dock.right > bounds.left + 8 && dock.left < bounds.right - 8;
      const end =
        across && dock.top > Math.max(bounds.top, visibleTop)
          ? Math.min(dock.top, visibleBottom)
          : visibleBottom;
      const height = Math.max(full ? 0 : 150, Math.floor(end - Math.max(bounds.top, visibleTop) - (full ? 0 : 10)));
      // iOS may shrink only visualViewport when opening the keyboard.
      list.classList.toggle('chat-list--short', narrow.matches && height < 360);
      root.style.setProperty('--chat-height', height + 'px');
    }
    vv?.addEventListener('resize', layout, {signal});
    vv?.addEventListener('scroll', layout, {signal});
    narrow.addEventListener('change', () => {
      if (!valid()) return;
      stopSlide();
      if (room) window.scrollTo({top: 0, behavior: 'instant'});
      layout();
    }, {signal});
    window.addEventListener('resize', layout, {signal});
    document.addEventListener('cabinet:section-settled', layout, {signal});
    layout();
    const observer = window.ResizeObserver ? new ResizeObserver(layout) : null;
    for (const n of [document.getElementById('tabs'), document.getElementById('impersonationBanner')])
      if (n) observer?.observe(n);
    void tick();
    return {
      dispose({preserveView = false} = {}) {
        const keepSnapshot = preserveView && root.closest('.page-ghost') !== null;
        clearTimeout(timer);
        observer?.disconnect();
        life.abort();
        active?.dispose({preserveView: keepSnapshot});
        releaseBack?.();
        if (dialog?.isConnected) ctx.closeModal(true);
        if (!keepSnapshot) {
          root.classList.remove('chat-open');
          root.style.removeProperty('--chat-height');
          root.replaceChildren();
        }
      }
    };
  }
  window.CabinetMessenger = {
    mount,
    clearMemory() {
      volatileDrafts.clear();
      selections.clear();
    }
  };
})();

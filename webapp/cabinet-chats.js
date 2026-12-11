window.CabinetChats = {
  mount(workspace, {api, esc, idempotencyKey, syncBack, icon}) {
    workspace.innerHTML =
      '<section class="chat-sidebar" aria-label="Список чатов">' +
        '<label class="sr-only" for="chatFilter">Поиск по чатам</label>' +
        '<div class="chat-search">' + icon('search') + '<input id="chatFilter" type="search" placeholder="Поиск по чатам" autocomplete="off"></div>' +
        '<div class="chat-list"><div class="loader">Открываем чаты…</div></div>' +
      '</section>' +
      '<section class="chat-thread" aria-label="Переписка">' +
        '<div class="chat-placeholder">Выберите чат</div>' +
        '<div class="chat-thread-content" hidden>' +
          '<header class="chat-thread-header">' +
            '<button type="button" class="btn-icon chat-back" data-chat-back aria-label="К списку чатов">' + icon('arrowLeft') + '</button>' +
            '<span class="chat-avatar" aria-hidden="true"></span>' +
            '<div><h2 class="chat-title" tabindex="-1"></h2><p class="chat-kind"></p></div>' +
          '</header>' +
          '<div class="chat-timeline" role="log" aria-label="Сообщения"></div>' +
          '<p class="chat-status" role="status" hidden></p>' +
          '<form class="chat-composer">' +
            '<textarea rows="1" maxlength="2000" aria-label="Сообщение" placeholder="Сообщение" enterkeyhint="send"></textarea>' +
            '<button type="submit" class="chat-send" aria-label="Отправить сообщение" disabled>' + icon('send') + '</button>' +
          '</form>' +
        '</div>' +
      '</section>';

    const list = workspace.querySelector('.chat-list');
    const filter = workspace.querySelector('#chatFilter');
    const content = workspace.querySelector('.chat-thread-content');
    const placeholder = workspace.querySelector('.chat-placeholder');
    const back = workspace.querySelector('[data-chat-back]');
    const title = workspace.querySelector('.chat-title');
    const kind = workspace.querySelector('.chat-kind');
    const avatar = content.querySelector('.chat-avatar');
    const timeline = workspace.querySelector('.chat-timeline');
    const status = workspace.querySelector('.chat-status');
    const form = workspace.querySelector('form');
    const input = form.querySelector('textarea');
    const submit = form.querySelector('button');
    const narrow = matchMedia('(max-width: 760px)');
    const dock = document.getElementById('tabs');
    const events = new AbortController();
    const {signal} = events;
    const requests = new Map(), messages = new Map(), drafts = new Map();
    const retries = new Map(), failures = new Map();
    const clock = new Intl.DateTimeFormat('ru', {hour:'2-digit', minute:'2-digit'});
    let threads = [];
    let selected = null;
    let listScroll = 0;
    let historyRequest;

    function sizeWorkspace() {
      const viewport = window.visualViewport;
      const bottom = viewport ? viewport.offsetTop + viewport.height : innerHeight;
      const dockTop = dock.getClientRects().length ? dock.getBoundingClientRect().top : bottom;
      const top = workspace.getBoundingClientRect().top + scrollY;
      workspace.style.setProperty('--chat-height', Math.max(220, Math.min(bottom, dockTop) - top - 12) + 'px');
    }

    const initials = name => name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join('').toLocaleUpperCase('ru');
    const time = message => message.sent_at ? clock.format(new Date(message.sent_at)) : message.time;
    const threadPath = id => '/chats/' + encodeURIComponent(id);
    const rows = () => [...list.querySelectorAll('[data-chat-id]')];
    const rowFor = id => rows().find(button => button.dataset.chatId === id);

    function renderList(restoreFocus = true) {
      const focused = list.contains(document.activeElement) && document.activeElement.dataset.chatId;
      const query = filter.value.trim().toLocaleLowerCase('ru');
      const visible = threads.filter(thread =>
        (thread.title + ' ' + thread.last.text).toLocaleLowerCase('ru').includes(query)
      );
      list.innerHTML = visible.map(thread =>
        '<button class="chat-row" type="button" data-chat-id="' + esc(thread.id) + '"' +
          (thread === selected ? ' aria-current="true"' : '') + '>' +
          '<span class="chat-avatar" data-color="' + esc(thread.color) + '" aria-hidden="true">' + esc(initials(thread.title)) + '</span>' +
          '<span class="chat-row-details"><strong>' + esc(thread.title) + '</strong>' +
            '<span class="chat-row-message">' + (thread.last.own ? 'Вы · ' : '') + esc(thread.last.text) + '</span></span>' +
          '<span class="chat-row-meta"><span>' + esc(time(thread.last)) + '</span>' +
            (thread.unread ? '<span class="chat-unread" aria-label="Непрочитанные сообщения"></span>' : '') + '</span>' +
        '</button>'
      ).join('') || '<p class="chat-list-empty">' + (query ? 'Ничего не найдено' : 'Пока нет чатов') + '</p>';
      if (restoreFocus && focused) (rowFor(focused) || filter).focus({preventScroll:true});
    }

    function messageHtml(message, animate = false) {
      return '<div class="chat-message' + (message.own ? ' chat-message--own' : '') + (animate ? ' chat-message--new' : '') + '">' +
        (message.author ? '<strong class="chat-author">' + esc(message.author) + '</strong>' : '') +
        '<p>' + esc(message.text) + '</p><time>' + esc(time(message)) + '</time></div>';
    }

    function scrollToLatest() {
      requestAnimationFrame(() => { if (!signal.aborted) timeline.scrollTop = timeline.scrollHeight; });
    }

    function updateComposer() {
      const ready = selected && messages.has(selected.id);
      submit.disabled = !ready || requests.has(selected.id) || !input.value.trim();
      input.disabled = !ready;
      const error = selected ? failures.get(selected.id) : '';
      status.textContent = error || '';
      status.hidden = !error;
    }

    async function openThread(thread, fromClick = false) {
      if (selected === thread && messages.has(thread.id)) return;
      if (!selected) listScroll = list.scrollTop;
      if (historyRequest) historyRequest.abort();
      selected = thread;
      workspace.classList.add('chat-workspace--open');
      placeholder.hidden = true;
      content.hidden = false;
      title.textContent = thread.title;
      kind.textContent = thread.kind;
      avatar.dataset.color = thread.color;
      avatar.textContent = initials(thread.title);
      input.value = drafts.get(thread.id) || '';
      updateComposer();
      renderList(false);
      if (narrow.matches) window.scrollTo(0, 0);
      syncBack();
      if (fromClick) title.focus({preventScroll:true});

      if (messages.has(thread.id)) {
        timeline.innerHTML = messages.get(thread.id).map(message => messageHtml(message)).join('');
        scrollToLatest();
        return;
      }

      timeline.innerHTML = '<div class="loader">Загружаем сообщения…</div>';
      const request = new AbortController();
      historyRequest = request;
      try {
        const history = await api(threadPath(thread.id) + '/messages', {signal:request.signal});
        if (signal.aborted || request.signal.aborted || selected !== thread) return;
        messages.set(thread.id, history);
        timeline.innerHTML = history.map(message => messageHtml(message)).join('') ||
          '<p class="chat-list-empty">Сообщений пока нет</p>';
        updateComposer();
        scrollToLatest();
        if (thread.unread) {
          api(threadPath(thread.id) + '/read', {method:'POST'}).then(() => {
            if (signal.aborted) return;
            thread.unread = false;
            renderList();
          }).catch(() => {});
        }
      } catch {
        if (signal.aborted || request.signal.aborted || selected !== thread) return;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn btn--ghost chat-retry';
        retry.textContent = 'Повторить загрузку сообщений';
        retry.onclick = () => openThread(thread, true);
        timeline.replaceChildren(retry);
      } finally {
        if (historyRequest === request) historyRequest = undefined;
      }
    }

    function showList() {
      const previous = selected;
      selected = null;
      if (historyRequest) historyRequest.abort();
      workspace.classList.remove('chat-workspace--open');
      content.hidden = true;
      placeholder.hidden = false;
      renderList(false);
      sizeWorkspace();
      list.scrollTop = listScroll;
      syncBack();
      (rowFor(previous?.id) || filter).focus({preventScroll:true});
    }

    async function send(event) {
      event.preventDefault();
      if (!selected || submit.disabled) return;
      const thread = selected;
      const raw = input.value;
      const text = raw.trim();
      const previous = retries.get(thread.id);
      const key = previous?.text === text ? previous.key : idempotencyKey();
      retries.set(thread.id, {text, key});
      requests.set(thread.id, key);
      failures.delete(thread.id);
      updateComposer();
      try {
        const message = await api(threadPath(thread.id) + '/messages', {
          method:'POST', headers:{'Idempotency-Key':key}, body:{text}
        });
        if (signal.aborted) return;
        messages.get(thread.id).push(message);
        thread.last = message;
        threads = [thread, ...threads.filter(item => item !== thread)];
        retries.delete(thread.id);
        if (drafts.get(thread.id) === raw) drafts.delete(thread.id);
        if (selected === thread) {
          input.value = drafts.get(thread.id) || '';
          timeline.querySelector('.chat-list-empty')?.remove();
          timeline.insertAdjacentHTML('beforeend', messageHtml(message, true));
          scrollToLatest();
        }
        renderList();
      } catch {
        if (!signal.aborted) failures.set(thread.id, 'Сообщение не отправилось. Попробуйте ещё раз.');
      } finally {
        requests.delete(thread.id);
        if (!signal.aborted) updateComposer();
      }
    }

    async function loadThreads() {
      try {
        threads = await api('/chats', {signal});
        if (signal.aborted) return;
        renderList();
        if (!narrow.matches && threads.length) openThread(threads[0]);
      } catch {
        if (signal.aborted) return;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn btn--ghost chat-retry';
        retry.textContent = 'Повторить загрузку чатов';
        retry.onclick = loadThreads;
        list.replaceChildren(retry);
      }
    }

    filter.addEventListener('input', () => renderList(), {signal});
    list.addEventListener('click', event => {
      const button = event.target.closest('[data-chat-id]');
      const thread = button && threads.find(item => item.id === button.dataset.chatId);
      if (thread) openThread(thread, true);
    }, {signal});
    back.addEventListener('click', showList, {signal});
    workspace.addEventListener('keydown', event => {
      if (!event.defaultPrevented && event.key === 'Escape' && !event.isComposing && selected && narrow.matches) {
        event.preventDefault();
        showList();
      }
    }, {signal});
    input.addEventListener('input', () => {
      if (selected) drafts.set(selected.id, input.value);
      updateComposer();
    }, {signal});
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !matchMedia('(pointer:coarse)').matches) {
        event.preventDefault();
        if (!submit.disabled) form.requestSubmit();
      }
    }, {signal});
    form.addEventListener('submit', send, {signal});
    narrow.addEventListener?.('change', syncBack, {signal});
    window.addEventListener('resize', sizeWorkspace, {signal});
    window.visualViewport?.addEventListener('resize', sizeWorkspace, {signal});
    const layoutObserver = window.ResizeObserver && new ResizeObserver(sizeWorkspace);
    layoutObserver?.observe(dock);
    layoutObserver?.observe(document.querySelector('.topbar'));
    sizeWorkspace();
    loadThreads();
    return () => {
      events.abort();
      historyRequest?.abort();
      layoutObserver?.disconnect();
    };
  }
};

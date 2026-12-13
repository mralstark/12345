import { bindCardActions, copyCardLink } from '../ui/card-actions.js';
import { feedback as tactileFeedback } from '../platform/experience.js';
import {
  enterMessenger, messengerOwner, refreshMe, renderTabs, state, tabIcon,
  view
} from "../app.js";
import {
  api,
  idempotencyKey
} from "../core/http.js";
import {
  applyDateMask, bindSearchClear, compactAction, dateNum, dateRu, esc, fail, fieldError, ruDateToIso, syncDateInputs,
  toast
} from "../ui/format.js";
import {
  STALE_RENDER, on, requestNavigation, screenScopeKey, setView, startRender,
  viewGen
} from "../core/navigation.js";
import {
  closeModal, confirmAction, isCurrentDialog, isUiCheckpointCurrent, modal, onModalClose,
  pendingUiCheckpoint, protectDraft,
  submitOnce
} from "../ui/dialogs.js";

const TASK_SEARCH_PAGE_BATCH = 3;
const TASK_SEARCH_DELAY = 250;

function tasksScope() {
  return state.cabinetMode === 'personal' ? 'personal=true' : 'cabinet=management';
}

async function refreshTaskQueue(queue, mailbox, gen) {
  // Keep only identifiers across renders. Ownership and current status are read from the API.
  const rows = new Map();
  for (let offset = 0; offset < queue.ids.length; offset += 100) {
    const ids = new URLSearchParams();
    for (const id of queue.ids.slice(offset, offset + 100)) ids.append('ids', id);
    const page = await api('/tasks/queue-page?' + mailbox + '&' + ids);
    if (gen !== viewGen) throw STALE_RENDER;
    for (const row of page.items) rows.set(String(row.id), row);
  }
  return {items: queue.ids.map(id => rows.get(id)).filter(Boolean), next_page: queue.nextPage};
}

async function renderTasks(gen) {
  const personal = state.cabinetMode === 'personal';
  const context = [state.me.id, state.cabinetMode, state.cabinetMode === 'region' ? state.regionId : 'all'].join(':');
  const ordinary = state.tasksViews[context] || (state.tasksViews[context] = {
    box: personal || !state.me.has_personal_cabinet ? 'inbox' : 'outbox', status: 'active', query: '',
  });
  if (state.taskQueue && (state.taskQueue.scope !== screenScopeKey() ||
      state.taskQueue.impersonatedBy !== state.me.impersonated_by || state.pendingTaskLink || state.tasksRequestedBox)) {
    state.taskQueue = null;
  }
  const queue = state.taskQueue;
  const preferences = queue || ordinary;
  // Restore a box only when entering another account/cabinet/region. A local
  // rerender must retain the user's choice and taskForm's explicit outbox.
  if (state.tasksContext !== context) {
    state.tasksContext = context;
    state.tasksBox = preferences.box;
  }
  if (state.tasksRequestedBox) {
    state.tasksBox = state.tasksRequestedBox;
    state.tasksRequestedBox = null;
  }
  if (personal) state.tasksBox = 'inbox';
  let box = queue ? queue.box : state.tasksBox;
  const scope = tasksScope();
  const mailbox = 'box=' + box + '&' + scope;
  const ordered = !queue && box === 'inbox' && preferences.order === 'deadline';
  const arrivalFilter = queue ? '&arrivals_only=true' : ordered ? '&order=deadline' : '';
  let data = queue && queue.ids !== null ? await refreshTaskQueue(queue, mailbox, gen)
    : await api('/tasks?' + mailbox + arrivalFilter);
  if (gen !== viewGen) throw STALE_RENDER;
  if (!queue && !personal && !data.has_inbox && box === 'inbox') {
    state.tasksBox = box = 'outbox';
    data = await api('/tasks?box=outbox&' + tasksScope());
    if (gen !== viewGen) throw STALE_RENDER;
  }
  preferences.box = box;
  function rememberQueuePage() {
    if (!queue) return;
    queue.ids = data.items.map(item => String(item.id));
    queue.nextPage = data.next_page;
  }
  rememberQueuePage();
  const linkedRecord = state.pendingTaskLink;
  if (linkedRecord && linkedRecord.box === box && !linkedRecord.displayOnly &&
      !data.items.some(task => String(task.id) === String(linkedRecord.item.id))) data.items.unshift(linkedRecord.item);
  const isActive = task => task.status !== 'done' && task.status !== 'cancelled';
  const activeCount = data.items.filter(isActive).length;
  const normalize = value => value.toLocaleLowerCase('ru').replace(/ё/g,'е');
  const searchTerm = () => normalize(preferences.query.trim());
  let browseCount = data.items.length;
  const browsePageSize = Math.max(200, browseCount);
  // Keep the index local to this mounted inbox. No task text or results
  // survive a change of account, section, queue or sort order.
  const rowsById = new Map(data.items.map(task => [String(task.id), task]));
  const textIndex = new WeakMap();
  let matches;
  function matchingTasks() {
    const query = searchTerm();
    const limit = query ? data.items.length : browseCount;
    if (matches?.query === query && matches.limit === limit) return matches;
    const words = query.split(/\s+/).filter(Boolean);
    const all = [], active = [];
    for (let i = 0; i < limit; i++) {
      const task = data.items[i];
      if (words.length) {
        if (!textIndex.has(task)) {
          textIndex.set(task, normalize([task.title, task.text, task.from_name, task.to_name,
            task.review_note, taskStatusLabel(task), task.deadline && dateNum(task.deadline)].filter(Boolean).join(' ')));
        }
        const content = textIndex.get(task);
        if (!words.every(word => content.includes(word))) continue;
      }
      all.push(task);
      if (isActive(task)) active.push(task);
    }
    matches = {query, limit, all, active};
    return matches;
  }
  function shownItems() {
    const result = matchingTasks();
    return preferences.status === 'all' ? result.all : result.active;
  }
  async function acknowledgeList(items = data.items, older = data.older_arrivals || []) {
    if (state.me.impersonated_by) return;
    const unseen = items.filter(task => task.is_new_arrival)
      .map(task => ({id:String(task.id), submitted_at:task.submitted_at || null})).concat(older);
    if (!unseen.length) return;
    try {
      for (let index = 0; index < unseen.length; index += 400) {
        if (gen !== viewGen) return;
        await api('/tasks/visit', {method:'POST', body:{box, items:unseen.slice(index, index + 400)}});
      }
      if (gen === viewGen) await refreshMe();
    } catch (error) {
      if (gen === viewGen) fail(error);
    }
  }

  const restoreBoxFocus = view().contains(document.activeElement) && document.activeElement.hasAttribute('data-box');
  const restoreOrderFocus = document.activeElement?.id === 'taskDueOrder';
  setView('<div class="tasks-layout">' +
    (queue ? '' :
    '<div class="tasks-toolbar">' +
    (data.can_assign && data.has_inbox ? '<div class="chips tasks-boxes" data-glass-segments="task-box" role="group" aria-label="Ящик задач">' +
      '<button class="chip' + (box === 'inbox' ? ' chip--active' : '') + '" data-box="inbox" aria-pressed="' + (box === 'inbox') + '">Мне</button>' +
      '<button class="chip' + (box === 'outbox' ? ' chip--active' : '') + '" data-box="outbox" aria-pressed="' + (box === 'outbox') + '">Я поручил</button></div>' :
      (!personal && box === 'outbox' ? '<span class="tasks-context">Поручения</span>' : '')) +
    (data.can_assign ? '<button type="button" class="btn tasks-create" id="addTask" aria-label="Поставить задачу">' + tabIcon('plus') + '<span>Создать</span></button>' : '') + '</div>') +
    '<div class="field tasks-search">' + tabIcon('search') + '<label class="sr-only" for="taskSearch">Поиск задач</label><input id="taskSearch" type="search" maxlength="128" placeholder="Поиск задач" value="' + esc(preferences.query) + '" autocomplete="off"></div>' +
    '<div class="task-filter-bar"><div class="chips tasks-filters" data-glass-segments="task-status" role="group" aria-label="Статус задач">' +
    (queue ? '<button class="chip chip--active" type="button" aria-pressed="true" data-task-filter="new">' +
      (box === 'inbox' ? 'Новые' : 'На проверку') + '</button>' : '') +
    '<button class="chip' + (!queue && preferences.status === 'active' ? ' chip--active' : '') + '" data-task-filter="active" aria-pressed="' + (!queue && preferences.status === 'active') + '">Активные <span class="tasks-segment-count">' + (queue ? '' : activeCount) + '</span></button>' +
    '<button class="chip' + (!queue && preferences.status === 'all' ? ' chip--active' : '') + '" data-task-filter="all" aria-pressed="' + (!queue && preferences.status === 'all') + '">Все <span class="tasks-segment-count">' + (queue ? '' : data.items.length) + '</span></button></div>' +
    (!queue && box === 'inbox' ? '<button type="button" class="btn btn--ghost btn--small" id="taskDueOrder" aria-pressed="' +
      ordered + '" aria-label="По сроку" title="По сроку">' + tabIcon('myEvents') + '<span>По сроку</span>' +
      (ordered ? tabIcon('check') : '') + '</button>' : '') + '</div>' +
    '<p class="task-search-feedback sr-only" id="taskSearchFeedback" role="status"></p>' +
    '<div class="card card--rows task-list" id="taskList" aria-label="Список задач"></div>' +
    '<button type="button" id="taskOlder" class="btn btn--ghost btn--block" hidden>Показать ещё</button></div>', gen);
  const list = document.getElementById('taskList');
  const search = document.getElementById('taskSearch');
  const syncSearchClear = bindSearchClear(search, tabIcon('close'));
  const feedback = document.getElementById('taskSearchFeedback');
  const olderButton = document.getElementById('taskOlder');
  let pageRequest = null;
  let pageRevision = 0;
  let pageState = 'idle';
  let searchTimer;
  let renderedItems = [];
  let emptyMarkup;
  const isCurrent = revision => gen === viewGen && revision === pageRevision;

  function loadNextPage() {
    if (!pageRequest && data.next_page) {
      pageRequest = api('/tasks?box=' + box + '&' + scope + arrivalFilter + '&' + new URLSearchParams(data.next_page))
        .then(page => {
          if (gen !== viewGen) throw STALE_RENDER;
          for (const task of page.items) {
            const id = String(task.id);
            if (rowsById.has(id)) continue;
            rowsById.set(id, task);
            data.items.push(task);
          }
          data.next_page = page.next_page;
          if (queue) rememberQueuePage();
          if (queue || ordered) acknowledgeList(page.items, []);
          if (pageState !== 'loading') paintList();
        }).finally(() => { pageRequest = null; });
    }
    return pageRequest;
  }

  async function loadOlder(revision) {
    if (!isCurrent(revision)) return;
    pageState = 'loading';
    paintList();
    try {
      if (searchTerm()) {
        const found = shownItems().length;
        for (let page = 0; page < TASK_SEARCH_PAGE_BATCH && data.next_page; page++) {
          await loadNextPage();
          if (!isCurrent(revision)) return;
          if (shownItems().length > found) break;
        }
      } else {
        if (browseCount >= data.items.length) await loadNextPage();
        if (!isCurrent(revision)) return;
        browseCount = Math.min(data.items.length, browseCount + browsePageSize);
      }
      pageState = 'idle';
    } catch {
      if (!isCurrent(revision)) return;
      pageState = 'error';
    }
    paintList();
  }

  function refreshSearch() {
    clearTimeout(searchTimer);
    const revision = ++pageRevision;
    pageState = 'idle';
    if (!queue && searchTerm() && data.next_page && !shownItems().length) {
      pageState = 'loading';
      searchTimer = setTimeout(() => loadOlder(revision), TASK_SEARCH_DELAY);
    }
    paintList();
  }

  olderButton.onclick = async () => {
    if (pageState === 'loading') return;
    const hadFocus = document.activeElement === olderButton;
    const revision = ++pageRevision;
    await loadOlder(revision);
    if (hadFocus && isCurrent(revision) && document.activeElement === document.body) {
      (olderButton.hidden ? list.querySelector('[data-task]') || search : olderButton).focus({preventScroll:true});
    }
  };

  function paintList() {
    if (gen !== viewGen) return;
    const {query, all, active} = matchingTasks();
    const items = preferences.status === 'all' ? all : active;
    const more = Boolean(data.next_page) || (!query && browseCount < data.items.length);
    const loading = pageState === 'loading';
    const failed = pageState === 'error';
    olderButton.hidden = !more || loading;
    olderButton.textContent = failed ? (query ? 'Повторить поиск' : 'Повторить загрузку') : query ? 'Искать дальше' : 'Показать ещё';
    feedback.classList.toggle('sr-only', !query && !loading && !failed);
    const searchSummary = !query ? '' : (more ? 'Найдено пока ' : 'Найдено ') + items.length +
      (more ? ' · Поиск не завершён' : '');
    const feedbackText = loading ? (query ? 'Ищем в предыдущих задачах…' : 'Загружаем задачи…') :
      failed ? 'Не удалось загрузить предыдущие задачи.' : searchSummary;
    if (feedback.textContent !== feedbackText) feedback.textContent = feedbackText;
    const counts = view().querySelectorAll('.tasks-segment-count');
    if (!queue) {
      counts[0].textContent = query ? active.length + (more ? '+' : '') : more ? '' : active.length;
      counts[1].textContent = all.length + (more ? '+' : '');
    }
    list.hidden = !items.length && (loading || failed);
    // Keep an open task's original row mounted when more matches arrive.
    const append = renderedItems.length > 0 && renderedItems.every((item, index) => items[index] === item);
    const rows = items.slice(append ? renderedItems.length : 0).map(task => {
      const person = task.kind === 'event' ? task.from_name || 'Мероприятие' :
        box === 'inbox' ? task.from_name && 'От кого · ' + task.from_name : task.to_name && 'Кому · ' + task.to_name;
      return '<button type="button" class="row row--clickable task-item" data-task="' + esc(task.id) + '">' +
        '<span class="row__main">' +
        '<span class="row__title">' + (task.is_unread ? '<span class="task-unread" role="img" aria-label="Новая задача"></span>' : '') + esc(task.title) + '</span>' +
        (person ? '<span class="row__sub">' + esc(person) + '</span>' : '') +
        taskSummary(task) + '</span>' + tabIcon('chevron') + '</button>';
    }).join('');
    if (items.length) {
      if (append) {
        if (rows) list.insertAdjacentHTML('beforeend', rows);
      } else list.innerHTML = rows;
      emptyMarkup = undefined;
    } else {
      let markup = '';
      if (!list.hidden) {
        const otherStatusHasMatches = query && preferences.status === 'active' && all.length > 0;
        const emptyTitle = query ? (more ? 'В просмотренных задачах совпадений нет' :
          otherStatusHasMatches ? 'Среди активных задач совпадений нет' : 'Ничего не найдено') :
          more ? 'На этой странице нет активных задач' : queue ? (box === 'inbox' ? 'Новых задач нет' : 'Новых сдач на проверку нет') :
          all.length && preferences.status === 'active' ? 'Нет активных задач' : 'Задач пока нет';
        const emptyAction = otherStatusHasMatches ? '<button class="btn btn--ghost btn--small" id="taskShowAll" title="Искать во всех задачах">' +
          compactAction('Искать во всех задачах', tabIcon('search'), 'Во всех задачах') + '</button>' :
          query && !more ? '<button class="btn btn--ghost btn--small" id="taskResetSearch">Сбросить поиск</button>' :
          !query && all.length && preferences.status === 'active' ? '<button class="btn btn--ghost btn--small" id="taskShowAll">Показать все</button>' : '';
        markup = '<div class="empty task-empty"><h2>' + emptyTitle + '</h2>' + emptyAction + '</div>';
      }
      if (emptyMarkup !== markup) {
        list.innerHTML = markup;
        emptyMarkup = markup;
      }
    }
    renderedItems = items;
  }
  list.onclick = async (event) => {
    const row = event.target.closest('[data-task]');
    if (row) {
      const task = rowsById.get(row.dataset.task);
      if (!task) return;
      row.focus({preventScroll:true});
      taskCard(task, closeModal, updateListedTask);
      if (!task.is_unread || state.me.impersonated_by) return;
      try {
        await api('/tasks/seen', {method:'POST', body:{box, items:[{id:String(task.id), submitted_at:task.submitted_at || null}]}});
        task.is_unread = false;
        row.querySelector('.task-unread')?.remove();
      } catch (error) { if (gen === viewGen) fail(error); }
    } else if (event.target.closest('#taskResetSearch')) {
      preferences.query = search.value = '';
      syncSearchClear();
      refreshSearch();
      search.focus();
    } else if (event.target.closest('#taskShowAll')) {
      selectStatus('all');
      (list.querySelector('[data-task]') || search).focus({preventScroll:true});
    }
  };
  bindCardActions(list, '[data-task]', row => {
    const task = rowsById.get(row.dataset.task);
    if (!task) return;
    const actions = [];
    if (task.kind !== 'event' && messengerOwner && (task.to_user_id === state.me.id || task.from_user_id === state.me.id)) {
      actions.push(['Обсудить задачу', () => enterMessenger({kind:'task', context_id:Number(task.id)})]);
    }
    if (navigator.clipboard?.writeText) actions.push(['Скопировать ссылку', () => copyCardLink('task', task.id)]);
    return {title:task.title, actions};
  });

  function updateListedTask(updatedTask) {
    const listedTask = rowsById.get(String(updatedTask.id));
    if (!listedTask) return;
    Object.assign(listedTask, updatedTask);
    textIndex.delete(listedTask);
    matches = null;
    const badge = list.querySelector('[data-task="' + listedTask.id + '"] .badge');
    if (badge) updateTaskStatusBadge(badge, listedTask);
    if (searchTerm()) paintList();
  }
  function selectStatus(status) {
    preferences.status = status;
    document.querySelectorAll('[data-task-filter]').forEach(button => {
      const selected = button.dataset.taskFilter === status;
      button.classList.toggle('chip--active', selected); button.setAttribute('aria-pressed', String(selected));
    });
    refreshSearch();
  }
  view().querySelectorAll('[data-box]').forEach(button => {
    button.onclick = () => {
      state.tasksBox = button.dataset.box;
      preferences.box = state.tasksBox;
      startRender(renderTasks);
    };
  });
  if (restoreBoxFocus) view().querySelector('[data-box][aria-pressed="true"]')?.focus({preventScroll:true});
  const dueOrder = view().querySelector('#taskDueOrder');
  if (dueOrder) {
    dueOrder.onclick = () => {
      preferences.order = ordered ? 'recent' : 'deadline';
      startRender(renderTasks);
    };
    if (restoreOrderFocus) dueOrder.focus({preventScroll:true});
  }
  view().querySelectorAll('[data-task-filter]').forEach(button => {
    button.onclick = () => {
      if (!queue) return selectStatus(button.dataset.taskFilter);
      if (button.dataset.taskFilter === 'new') return;
      state.taskQueue = null;
      state.tasksRequestedBox = box;
      ordinary.status = button.dataset.taskFilter;
      ordinary.query = preferences.query;
      startRender(renderTasks);
    };
  });
  search.oninput = () => { preferences.query = search.value; refreshSearch(); };
  const add = document.getElementById('addTask');
  if (add) add.onclick = () => taskForm().catch(fail);
  const linked = state.pendingTaskLink;
  if (linked && linked.box === box) {
    state.pendingTaskLink = null;
    preferences.status = 'all'; preferences.query = '';
    document.getElementById('taskSearch').value = '';
    syncSearchClear();
    selectStatus('all');
    taskCard(linked.item, closeModal, updateListedTask);
    if (linked.item.is_unread && !state.me.impersonated_by) {
      try {
        await api('/tasks/seen', {method:'POST', body:{box:linked.originalBox || box, items:[{id:String(linked.item.id), submitted_at:linked.item.submitted_at || null}]}});
        linked.item.is_unread = false;
      } catch (error) { if (gen === viewGen) fail(error); }
    }
  }
  refreshSearch();
  await acknowledgeList();
}

const personalTaskStatusWrites = new Map();

export function taskStatusLabel(task) {
  return task.review_note && ['new','in_progress'].includes(task.status) ? 'На доработку' : task.status_label;
}

function taskSummary(task, detail = false) {
  const deadline = task.deadline && '<time datetime="' + esc(task.deadline) + '">' +
    tabIcon('myEvents') + 'До ' + (detail ? dateRu(task.deadline) : dateNum(task.deadline)) + '</time>';
  return '<span class="task-summary"><span class="sr-only">Статус </span>' +
    '<span class="badge badge--' + esc(task.effective_status) + '"' + (detail ? ' data-task-card-status' : '') + '>' +
    esc(taskStatusLabel(task)) + '</span>' + (deadline || '') + '</span>';
}

function updateTaskStatusBadge(badge, task) {
  badge.className = 'badge badge--' + task.effective_status;
  badge.textContent = taskStatusLabel(task);
}

function taskCard(task, back = closeModal, onStatusSaved) {
  const isEvent = task.kind === 'event';
  const isAssignee = isEvent || task.to_user_id === state.me.id;
  const isAuthor = !isEvent && task.from_user_id === state.me.id;
  const personal = !isEvent && isAssignee && state.cabinetMode === 'personal';
  const scope = screenScopeKey();
  const writeKey = [scope, state.me.impersonated_by, task.id].join(':');

  function statusActions() {
    const actions = [];
    if (isEvent) {
      // Исполнитель может сам исправить случайную отметку о выполнении.
      if (task.status === 'planned') actions.push(['in_progress', 'Взять в работу', 'btn']);
      if (task.status !== 'done') actions.push(['done', 'Выполнена', 'btn']);
      if (task.status === 'done') actions.push(['planned', 'Вернуть', 'btn btn--ghost']);
    } else {
      if (isAssignee && task.status === 'new') actions.push(['in_progress', 'Взять в работу', 'btn']);
      if (isAssignee && ['new', 'in_progress'].includes(task.status)) {
        actions.push(['review', 'Сдать задачу', personal && task.status === 'new' ? 'btn btn--ghost' : 'btn']);
      }
      if (isAuthor && task.status === 'review') {
        actions.push(['done', 'Одобрить выполнение', 'btn']);
        actions.push(['in_progress', 'Вернуть в работу', 'btn btn--ghost']);
      }
      if (isAuthor && task.status !== 'done') actions.push(['delete', 'Снять задачу', 'btn btn--danger']);
    }
    return actions.map(([action, label, cls]) => {
      const content = action === 'review' ? tabIcon('check') + '<span>' + esc(label) + '</span>' :
        action === 'done' && !isEvent ? compactAction(label, tabIcon('tasks'), 'Одобрить') : esc(label);
      return '<button type="button" class="' + cls + '" data-status="' + action + '" title="' + esc(label) + '">' +
        content + '</button>';
    }).join('');
  }

  modal(task.title,
    taskSummary(task, true) +
    (personal || task.review_note ? '<div class="card" data-task-review-note' + (task.review_note ? '' : ' hidden') +
      '><h3 class="card__title">Что исправить</h3><p>' + esc(task.review_note || '') + '</p></div>' : '') +
    (task.text ? '<p class="agenda-description">' + esc(task.text) + '</p>' : '') +
    '<dl class="task-people">' +
    '<div><dt>' + (isEvent ? 'Мероприятие' : 'От кого') + '</dt><dd>' + esc(task.from_name || '—') + '</dd></div>' +
    (isEvent ? '' : '<div><dt>Кому</dt><dd>' + esc(task.to_name || '—') + '</dd></div>') +
    '</dl>' +
    (isAuthor && task.status === 'review' && !isEvent ? '<div class="field" id="returnReason" hidden><label for="taskReturnNote">Что нужно исправить?</label>' +
      '<textarea id="taskReturnNote" maxlength="1000" rows="3" placeholder="Например, приложите итоговый список"></textarea></div>' : '') +
    (personal ? '<div class="row__sub" data-task-status-feedback role="status" tabindex="-1"></div>' : '') +
    (!isEvent && isAssignee && ['new','in_progress'].includes(task.status)
      ? '<p id="taskReviewHint" class="row__sub"' + (messengerOwner ? '' : ' hidden') + '>' +
        (messengerOwner ? 'Файлы можно отправить в обсуждении.' : '') + '</p>' : '') +
    '<div class="btn-row" data-task-status-actions>' + statusActions() +
    (!isEvent && messengerOwner && (isAssignee || isAuthor) ? '<button type="button" class="btn btn--ghost" id="taskDiscuss">' +
      tabIcon('messenger') + '<span>Обсудить задачу</span></button>' : '') + '</div>',
    () => {
      const dialog = document.getElementById('modal');
      const openedGeneration = viewGen;
      const close = dialog.querySelector('#modalCloseX');
      if (back !== closeModal) {
        close.classList.add('agenda-back');
        close.innerHTML = tabIcon('arrowLeft');
        close.setAttribute('aria-label', 'К событиям дня');
      }
      const discuss = dialog.querySelector('#taskDiscuss');
      if (discuss) discuss.onclick = () => { closeModal(true); enterMessenger({kind:'task', context_id:Number(task.id)}); };
      const actions = dialog.querySelector('[data-task-status-actions]');
      const reviewHint = dialog.querySelector('#taskReviewHint');
      const originalHint = reviewHint?.textContent;
      function resetActions() {
        actions.querySelectorAll('[data-status], #taskReviewCancel').forEach(button => button.remove());
        actions.insertAdjacentHTML('afterbegin', statusActions());
        on('[data-status]', 'click', changeTaskStatus, dialog);
        if (reviewHint) {
          reviewHint.textContent = originalHint;
          reviewHint.hidden = !originalHint || !actions.querySelector('[data-status="review"]');
        }
      }

      function confirmReview(button) {
        actions.querySelectorAll('[data-status]').forEach(other => { other.hidden = other !== button; });
        reviewHint.textContent = 'Вернуть задачу в работу сможет только автор.';
        reviewHint.hidden = false;
        button.textContent = button.title = 'Отправить на проверку';
        button.dataset.confirmed = 'true';
        button.classList.remove('btn--ghost');
        button.setAttribute('aria-describedby', 'taskReviewHint');
        button.insertAdjacentHTML('afterend', '<button type="button" class="btn btn--ghost" id="taskReviewCancel" aria-describedby="taskReviewHint">Отмена</button>');
        const cancel = actions.querySelector('#taskReviewCancel');
        cancel.onclick = () => {
          dialog.querySelector('.action-error')?.remove();
          resetActions();
          actions.querySelector('[data-status="review"]').focus();
        };
        cancel.focus();
      }

      async function observePersonalStatus(write, moveFocus = false) {
        const status = dialog.querySelector('[data-task-status-feedback]');
        const controls = [...dialog.querySelectorAll('[data-status], #taskReviewCancel')];
        const control = controls.find(button => button.dataset.status === write.action);
        const ownsDialog = () => openedGeneration === viewGen && isCurrentDialog(dialog);
        dialog.querySelector('.action-error')?.remove();
        for (const button of controls) button.disabled = true;
        status.textContent = 'Сохраняем статус…';
        try {
          const updated = await write.request;
          if (openedGeneration !== viewGen) return;
          Object.assign(task, updated);
          onStatusSaved?.(updated);
          if (!ownsDialog()) return;
          if (moveFocus) tactileFeedback('success');
          updateTaskStatusBadge(dialog.querySelector('[data-task-card-status]'), task);
          const note = dialog.querySelector('[data-task-review-note]');
          note.hidden = !task.review_note;
          note.querySelector('p').textContent = task.review_note || '';
          status.textContent = write.action === 'review' ? 'Задача отправлена на проверку' : 'Задача в работе';
          resetActions();
          if (moveFocus && (document.activeElement === document.body || document.activeElement === dialog)) {
            (dialog.querySelector('[data-status="review"]') || status).focus({preventScroll:true});
          }
        } catch (error) {
          if (!ownsDialog()) return;
          status.textContent = '';
          fail(error, control || close);
          if (control) {
            const label = write.action === 'review' ? 'Повторить отправку' : 'Повторить';
            control.textContent = label;
            control.title = label;
          }
        } finally {
          for (const button of controls) button.disabled = false;
          if (ownsDialog() && moveFocus && control?.isConnected && document.activeElement === document.body) {
            control.focus({preventScroll:true});
          }
        }
      }

      async function changeTaskStatus(event) {
        const action = event.currentTarget.dataset.status;
        const originDialog = dialog;
        const actionGeneration = viewGen;
        if (action === 'review' && !event.currentTarget.dataset.confirmed) {
          confirmReview(event.currentTarget);
          return;
        }
        if (personal && (action === 'review' || (task.status === 'new' && action === 'in_progress'))) {
          if (personalTaskStatusWrites.has(writeKey)) return;
          const request = api('/tasks/' + task.id + '/status', {method:'POST', body:{status:action}})
            .finally(() => personalTaskStatusWrites.delete(writeKey));
          const write = {action, request};
          personalTaskStatusWrites.set(writeKey, write);
          await observePersonalStatus(write, true);
          return;
        }
        const returning = !isEvent && isAuthor && task.status === 'review' && action === 'in_progress';
        const note = returning ? originDialog.querySelector('#taskReturnNote') : null;
        if (note && !note.value.trim()) {
          originDialog.querySelector('#returnReason').hidden = false;
          note.required = true;
          note.focus();
          if (note.dataset.prompted) note.reportValidity();
          else protectDraft(originDialog, close, () => Boolean(note.value.trim()), 'Закрыть без отправки причины?');
          note.dataset.prompted = '1';
          event.currentTarget.textContent = 'Отправить на доработку';
          return;
        }
        // Снятие — не статус, а удаление: спрашиваем, потому что вернуть
        // задачу будет нечем, её больше нет.
        if (action === 'delete') {
          confirmAction({
            title: 'Снять задачу?',
            body: 'Задача «' + task.title + '» исчезнет и у исполнителя тоже.',
            note: 'Вернуть её будет нельзя — поставьте заново.',
            confirmLabel: 'Снять',
          }, async () => {
            try {
              await api('/tasks/' + task.id, { method: 'DELETE' });
              if (actionGeneration === viewGen && back !== closeModal)
                onStatusSaved?.({...task, status:'cancelled', effective_status:'cancelled'});
              toast('Задача снята');
              await refreshMe();
              if (actionGeneration === viewGen && state.tab === 'tasks') startRender(renderTasks);
            } catch (error) { fail(error); }
          });
          return;
        }
        const confirming = action === 'review' ? [...actions.querySelectorAll('[data-status], #taskReviewCancel')] : [];
        confirming.forEach(button => { button.disabled = true; });
        try {
          const path = isEvent
            ? '/tasks/event/' + String(task.id).replace('event-', '') + '/status'
            : '/tasks/' + task.id + '/status';
          const saved = await api(path, { method: 'POST', body: note ? { status: action, review_note: note.value.trim() } : { status: action } });
          if (actionGeneration !== viewGen) return;
          if (back !== closeModal) onStatusSaved?.({...task, ...saved,
            effective_status:isEvent ? saved.status : saved.effective_status});
          if (isCurrentDialog(originDialog)) { tactileFeedback('success'); closeModal(); }
          await refreshMe();
          const refreshList = () => {
            if (actionGeneration === viewGen && state.tab === 'tasks') startRender(renderTasks);
          };
          const currentDialog = document.getElementById('modal');
          if (isCurrentDialog(currentDialog)) onModalClose(refreshList);
          else refreshList();
        } catch (error) { if (isCurrentDialog(originDialog)) fail(error); }
        finally { confirming.forEach(button => { button.disabled = false; }); }
      }
      on('[data-status]', 'click', changeTaskStatus, dialog);
      if (personal && personalTaskStatusWrites.has(writeKey)) observePersonalStatus(personalTaskStatusWrites.get(writeKey));
    }, back);
}

// Keep an unconfirmed submission in this cabinet until the server confirms
// it or its author discards it. Closing the sheet doesn't cancel a request.
const taskSubmissions = new Map();
async function taskForm(assigneeId, signal) {
  const checkpoint = pendingUiCheckpoint();
  const scope = screenScopeKey(), draftKey = [scope, assigneeId || 'new'].join(':');
  const people = await api('/tasks/assignees?' + tasksScope(), {signal});
  if (signal?.aborted || !isUiCheckpointCurrent(checkpoint)) return;
  const previous = taskSubmissions.get(draftKey);
  if (previous?.sending) { toast('Задача ещё отправляется'); return; }
  if (!people.items.length) { toast('Нет доступных исполнителей'); return; }
  if (assigneeId && !people.items.some((p) => p.id === assigneeId)) {
    toast('Этому участнику сейчас нельзя назначить задачу'); return;
  }

  const initialRecipient = previous
    ? people.items.find(person => person.id === previous.payload.to_user_id)
    : people.items.find(person => person.id === assigneeId) || (people.items.length === 1 ? people.items[0] : null);
  const chooseRecipient = people.items.length > 1 || !initialRecipient;
  const recipientLabel = person => [person.full_name, person.role_label].filter(Boolean).join(' · ');
  const recipientValue = person => person ? esc(recipientLabel(person)) : 'Выберите исполнителя';
  modal('Новая задача',
    '<div id="taskRecovery"' + (previous ? '' : ' hidden') + '><p class="row__sub" role="status">Отправка не подтверждена. Проверьте, появилась ли задача.</p>' +
    '<button class="btn btn--ghost" type="button" id="taskCheckOutbox">Проверить поставленные</button></div>' +
    '<div class="field"><label id="tAssigneeLabel" for="tAssignee">Исполнитель</label>' +
    '<button type="button" class="recipient-choice" id="tAssignee" aria-labelledby="tAssigneeLabel recipientValue" value="' + (initialRecipient?.id || '') + '"' +
    (chooseRecipient ? ' aria-controls="recipientPicker" aria-expanded="false"' : ' disabled') + '>' +
    '<span id="recipientValue">' + recipientValue(initialRecipient) + '</span>' + (chooseRecipient ? tabIcon('chevron') : '') + '</button>' +
    '<div id="recipientPicker" hidden>' + (people.items.length > 8
      ? '<input type="search" id="tAssigneeSearch" aria-label="Поиск по имени или роли" placeholder="Поиск по имени или роли" autocomplete="off">' : '') +
    '<div id="recipientList" class="recipient-list"></div></div></div>' +
    '<div class="field"><label>Название</label><input id="tTitle" maxlength="255" /></div>' +
    '<div class="field"><label>Описание</label><textarea id="tText" maxlength="3000"></textarea></div>' +
    '<div class="field"><label for="tDeadline">Срок (необязательно)</label><div class="date-choice">' +
    '<input id="tDeadline" placeholder="ДД.ММ.ГГГГ" inputmode="numeric" />' +
    '<input id="tDeadlineCalendar" type="date" aria-label="Выбрать дату в календаре" /></div>' +
    '</div>' +
    '<div class="btn-row"><button class="btn" id="tSave">Поставить</button>' +
    '<button class="btn btn--ghost" id="tCancel">Отмена</button></div>',
    () => {
      const formDialog = document.getElementById('modal'), formGeneration = viewGen;
      const titleInput = formDialog.querySelector('#tTitle'), textInput = formDialog.querySelector('#tText');
      const dueInput = formDialog.querySelector('#tDeadline'), cancel = formDialog.querySelector('#tCancel');
      const recovery = formDialog.querySelector('#taskRecovery'), checkOutbox = recovery.querySelector('button');
      checkOutbox.onclick = async () => {
        const attempt = taskSubmissions.get(draftKey);
        if (!attempt || attempt.sending || checkOutbox.disabled) return;
        checkOutbox.disabled = true;
        try {
          const list = await api('/tasks?box=outbox&' + tasksScope());
          if (!isCurrentDialog(formDialog) || attempt !== taskSubmissions.get(draftKey)) return;
          const match = list.items.find(item => item.kind !== 'event' && item.to_user_id === attempt.payload.to_user_id &&
            item.title === attempt.payload.title && (item.text || '') === (attempt.payload.text || '') &&
            (item.deadline || '') === (attempt.payload.deadline || ''));
          recovery.querySelector('[role="status"]').textContent = match
            ? 'Такая задача уже есть среди поставленных. Проверьте её перед повторной отправкой.'
            : 'Среди последних поставленных задач совпадений не найдено.';
        } catch (error) { if (isCurrentDialog(formDialog)) fail(error, checkOutbox); }
        finally { checkOutbox.disabled = false; }
      };
      applyDateMask(document.getElementById('tDeadline'));
      syncDateInputs('tDeadline', 'tDeadlineCalendar');
      if (previous) {
        titleInput.value = previous.title;
        textInput.value = previous.text;
        dueInput.value = previous.due;
        formDialog.querySelector('#tDeadlineCalendar').value = previous.payload.deadline || '';
      }
      const assignee = formDialog.querySelector('#tAssignee'), initialAssignee = assignee.value;
      protectDraft(formDialog, cancel, () => !taskSubmissions.get(draftKey)?.sending &&
        (taskSubmissions.has(draftKey) || assignee.value !== initialAssignee || [titleInput,textInput,dueInput].some(input => input.value)),
        'Закрыть черновик задачи?', () => taskSubmissions.delete(draftKey));
      if (chooseRecipient) {
        const picker = formDialog.querySelector('#recipientPicker'), list = formDialog.querySelector('#recipientList');
        const search = picker.querySelector('input'), backdrop = formDialog.closest('.modal-backdrop');
        const dismissForm = backdrop.requestDismiss;
        const normalize = value => value.toLocaleLowerCase('ru').replace(/ё/g, 'е');
        const names = people.items.map(person => normalize(recipientLabel(person)));
        function showMatches() {
          const words = normalize(search?.value || '').trim().split(/\s+/).filter(Boolean);
          const matches = people.items.filter((person, index) => words.every(word => names[index].includes(word)));
          list.innerHTML = matches.map(person => '<button type="button" class="recipient-option" data-recipient="' + person.id +
            '" aria-pressed="' + (String(person.id) === assignee.value) + '"><span>' + esc(person.full_name) + '</span>' +
            (person.role_label ? '<small>' + esc(person.role_label) + '</small>' : '') + '</button>').join('') ||
            '<p class="row__sub" role="status">Никого не найдено. Попробуйте другую часть имени.</p>';
          list.scrollTop = 0;
        }
        function togglePicker(open) {
          picker.hidden = !open;
          assignee.setAttribute('aria-expanded', String(open));
          if (!open) { assignee.focus({preventScroll:true}); return; }
          if (search) search.value = '';
          showMatches();
          (search || list.querySelector('[aria-pressed="true"]') || list.firstElementChild).focus();
        }
        assignee.onclick = () => togglePicker(picker.hidden);
        if (search) search.oninput = showMatches;
        list.onclick = event => {
          const option = event.target.closest('[data-recipient]');
          if (!option) return;
          const person = people.items.find(item => String(item.id) === option.dataset.recipient);
          assignee.value = String(person.id);
          formDialog.querySelector('#recipientValue').textContent = recipientLabel(person);
          assignee.dispatchEvent(new Event('change'));
          togglePicker(false);
        };
        backdrop.requestDismiss = () => picker.hidden ? dismissForm() : togglePicker(false);
        formDialog.querySelector('#tCancel').onclick = backdrop.requestDismiss;
      }
      submitOnce(document.getElementById('tSave'), 'Сохраняю…', async () => {
        if (!formDialog.querySelector('#recipientPicker').hidden) {
          fieldError('tAssignee', 'Завершите выбор исполнителя'); return;
        }
        if (!assignee.value) { fieldError('tAssignee','Выберите, кому поставить задачу'); return; }
        const title = titleInput.value.trim();
        if (title.length < 2) { fieldError('tTitle','Введите название задачи'); return; }
        // Срок необязателен, но если написан — то по-человечески.
        const deadlineRaw = dueInput.value.trim();
        const deadline = deadlineRaw ? ruDateToIso(deadlineRaw) : null;
        if (deadlineRaw && !deadline) { fieldError('tDeadline', /^\d{2}\.\d{2}\.\d{4}$/.test(deadlineRaw) ? 'Такой даты нет в календаре' : 'Введите дату полностью — ДД.ММ.ГГГГ'); return; }
        const payload = {to_user_id:Number(assignee.value), title, text:textInput.value.trim() || null, deadline};
        const fingerprint = JSON.stringify(payload), last = taskSubmissions.get(draftKey);
        const submission = {
          payload, fingerprint, key:last?.fingerprint === fingerprint ? last.key : idempotencyKey(),
          title:titleInput.value, text:textInput.value, due:dueInput.value, sending:true,
        };
        taskSubmissions.set(draftKey, submission);
        const locked = formDialog.querySelectorAll('.field :is(button,input,textarea):enabled');
        locked.forEach(input => { input.disabled = true; });
        cancel.textContent = 'Закрыть';
        try {
          await api('/tasks?' + tasksScope(), {
            method: 'POST', headers: {'Idempotency-Key':submission.key}, body: payload,
          });
          taskSubmissions.delete(draftKey);
          if (!isCurrentDialog(formDialog) || formGeneration !== viewGen) {
            if (scope === screenScopeKey() && state.tab === 'tasks' && !document.getElementById('modal')) startRender(renderTasks);
            return;
          }
          closeModal();
          toast('Задача поставлена');
          tactileFeedback('success');
          requestNavigation(() => {
            state.tab = 'tasks'; state.tasksBox = 'outbox'; state.tasksRequestedBox = 'outbox'; renderTabs();
            startRender(renderTasks, true);
          });
        } catch (error) {
          if (isCurrentDialog(formDialog)) {
            recovery.hidden = false;
            fail(error, formDialog.querySelector('#tSave'));
          }
        } finally {
          submission.sending = false;
          locked.forEach(input => { input.disabled = false; });
          cancel.textContent = 'Отмена';
        }
      });
    });
}

export {
  renderTasks, taskCard,
  taskForm
};

import {
  enterMessenger, messengerOwner, refreshMe, renderTabs, state, tabIcon,
  view
} from "../app.js";
import {
  api,
  idempotencyKey
} from "../core/http.js";
import {
  applyDateMask, dateNum, dateRu, esc, fail, fieldError, ruDateToIso,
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
import {
  syncDateInputs
} from "./cells.js";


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
  const arrivalFilter = queue ? '&arrivals_only=true' : '';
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
  const shownItems = (status = preferences.status) => {
    const query = preferences.query.trim().toLocaleLowerCase('ru').replace(/ё/g,'е');
    return data.items.filter(task => (status === 'all' || isActive(task)) &&
      (!query || [task.title, task.text, task.from_name, task.to_name].filter(Boolean).join(' ').toLocaleLowerCase('ru').replace(/ё/g,'е').includes(query)));
  };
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

  setView('<div class="tasks-layout">' +
    (queue ? '<div class="tasks-toolbar"><h2>' + (box === 'inbox' ? 'Новые задачи' : 'Новые сдачи на проверку') +
      '</h2><button class="btn btn--ghost" id="taskExitQueue" type="button">Ко всем задачам</button></div>' :
    '<div class="tasks-toolbar">' +
    (data.can_assign && data.has_inbox ? '<div class="chips tasks-boxes" aria-label="Ящик задач">' +
      '<button class="chip' + (box === 'inbox' ? ' chip--active' : '') + '" data-box="inbox" aria-pressed="' + (box === 'inbox') + '">Мне</button>' +
      '<button class="chip' + (box === 'outbox' ? ' chip--active' : '') + '" data-box="outbox" aria-pressed="' + (box === 'outbox') + '">Я поручил</button></div>' :
      (!personal && box === 'outbox' ? '<span class="tasks-context">Поручения</span>' : '')) +
    (data.can_assign ? '<button type="button" class="btn tasks-create" id="addTask" aria-label="Поставить задачу">' + tabIcon('plus') + '<span>Создать</span></button>' : '') + '</div>') +
    '<div class="field tasks-search"><label class="sr-only" for="taskSearch">Поиск задач</label><input id="taskSearch" type="search" maxlength="128" placeholder="Поиск задач" value="' + esc(preferences.query) + '" autocomplete="off"></div>' +
    (queue ? '' : '<div class="chips tasks-filters" aria-label="Статус задач"><button class="chip' + (preferences.status === 'active' ? ' chip--active' : '') + '" data-task-filter="active" aria-pressed="' + (preferences.status === 'active') + '">Активные <span class="tasks-segment-count">' + activeCount + '</span></button>' +
    '<button class="chip' + (preferences.status === 'all' ? ' chip--active' : '') + '" data-task-filter="all" aria-pressed="' + (preferences.status === 'all') + '">Все <span class="tasks-segment-count">' + data.items.length + '</span></button></div>') +
    '<div class="card card--rows task-list" id="taskList" aria-label="Список задач"></div>' +
    '<button type="button" id="taskOlder" class="btn btn--ghost btn--block" hidden>Показать ещё</button></div>', gen);
  const olderButton = document.getElementById('taskOlder');
  olderButton.onclick = async () => {
    olderButton.disabled = true;
    const query = preferences.query;
    const newQueueRows = [];
    try {
      do {
        const page = await api('/tasks?box=' + box + '&' + scope + arrivalFilter + '&' + new URLSearchParams(data.next_page));
        if (gen !== viewGen) return;
        data.items.push(...page.items);
        data.next_page = page.next_page;
        if (queue) {
          newQueueRows.push(...page.items);
          rememberQueuePage();
        }
      } while (data.next_page && query.trim() && preferences.query === query && !shownItems('all').length);
      if (query.trim() && preferences.query === query && !shownItems().length && shownItems('all').length) selectStatus('all');
      else paintList();
      if (queue) await acknowledgeList(newQueueRows, []);
    } catch (error) { if (gen === viewGen) fail(error); }
    finally { olderButton.disabled = false; }
  };

  function paintList() {
    if (gen !== viewGen) return;
    const items = shownItems();
    olderButton.hidden = !data.next_page;
    olderButton.textContent = preferences.query.trim() ? 'Искать в предыдущих задачах' : 'Показать ещё';
    const counts = view().querySelectorAll('.tasks-segment-count');
    if (!queue) {
      counts[0].textContent = data.next_page ? '' : data.items.filter(isActive).length;
      counts[1].textContent = data.items.length + (data.next_page ? '+' : '');
    }
    const list = document.getElementById('taskList');
    const rows = items.map(task => '<button type="button" class="row row--clickable" data-task="' + esc(String(task.id)) + '">' +
      '<div class="row__main"><div class="row__title">' + (task.is_unread ? '<span class="task-unread" role="img" aria-label="Новая задача"></span>' : '') + esc(task.title) + '</div>' +
      '<div class="row__sub">' + esc(task.kind === 'event' ? task.from_name || 'Мероприятие' :
        (box === 'inbox' ? 'от ' + (task.from_name || '') : 'кому: ' + (task.to_name || ''))) +
      (task.deadline ? ' · <span class="nowrap">до ' + dateNum(task.deadline) + '</span>' : '') + '</div></div>' +
      '<div class="row__side row__side--tight"><span class="badge badge--' + esc(task.effective_status) + '">' + esc(task.status_label) + '</span></div></button>').join('');
    list.innerHTML = rows || '<div class="empty task-empty"><h2>' +
      (preferences.query.trim() ? 'Ничего не найдено' : queue ? (box === 'inbox' ? 'Новых задач нет' : 'Новых сдач на проверку нет') :
        data.items.length && preferences.status === 'active' ? 'Нет активных задач' : 'Задач пока нет') + '</h2>' +
      (preferences.query.trim() && preferences.status === 'active' && shownItems('all').length
        ? '<button class="btn btn--ghost btn--small" id="taskShowAll">Искать во всех задачах</button>'
        : preferences.query.trim() ? '<button class="btn btn--ghost btn--small" id="taskResetSearch">Сбросить поиск</button>' :
        data.items.length && preferences.status === 'active' ? '<button class="btn btn--ghost btn--small" id="taskShowAll">Показать все</button>' : '') + '</div>';
    on('[data-task]', 'click', async event => {
      const task = data.items.find(item => String(item.id) === event.currentTarget.dataset.task);
      if (!task) return;
      taskCard(task);
      if (!task.is_unread || state.me.impersonated_by) return;
      try {
        await api('/tasks/seen', {method:'POST', body:{box, items:[{id:String(task.id), submitted_at:task.submitted_at || null}]}});
        task.is_unread = false;
        if (gen === viewGen) paintList();
      } catch (error) { if (gen === viewGen) fail(error); }
    }, list);
    const reset = document.getElementById('taskResetSearch');
    if (reset) reset.onclick = () => { preferences.query = ''; document.getElementById('taskSearch').value = ''; paintList(); document.getElementById('taskSearch').focus(); };
    const all = document.getElementById('taskShowAll');
    if (all) all.onclick = () => selectStatus('all');
    return items;
  }
  function selectStatus(status) {
    preferences.status = status;
    document.querySelectorAll('[data-task-filter]').forEach(button => {
      const selected = button.dataset.taskFilter === status;
      button.classList.toggle('chip--active', selected); button.setAttribute('aria-pressed', String(selected));
    });
    paintList();
  }
  on('[data-box]', 'click', event => { state.tasksBox = event.currentTarget.dataset.box; preferences.box = state.tasksBox; startRender(renderTasks); });
  on('[data-task-filter]', 'click', event => selectStatus(event.currentTarget.dataset.taskFilter));
  if (queue) document.getElementById('taskExitQueue').onclick = () => {
    state.taskQueue = null;
    state.tasksRequestedBox = box;
    ordinary.status = 'all';
    ordinary.query = '';
    startRender(renderTasks);
  };
  // Filtering a loaded list never issues a request or replaces the input.
  document.getElementById('taskSearch').oninput = event => { preferences.query = event.target.value; paintList(); };
  const add = document.getElementById('addTask');
  if (add) add.onclick = () => taskForm().catch(fail);
  const linked = state.pendingTaskLink;
  if (linked && linked.box === box) {
    state.pendingTaskLink = null;
    preferences.status = 'all'; preferences.query = '';
    document.getElementById('taskSearch').value = '';
    selectStatus('all');
    taskCard(linked.item);
    if (linked.item.is_unread && !state.me.impersonated_by) {
      try {
        await api('/tasks/seen', {method:'POST', body:{box:linked.originalBox || box, items:[{id:String(linked.item.id), submitted_at:linked.item.submitted_at || null}]}});
        linked.item.is_unread = false;
      } catch (error) { if (gen === viewGen) fail(error); }
    }
  }
  paintList();
  await acknowledgeList();
}

function taskCard(task, back = closeModal) {
  const isEvent = task.kind === 'event';
  const isAssignee = isEvent || task.to_user_id === state.me.id;
  const isAuthor = !isEvent && task.from_user_id === state.me.id;
  const open = task.status === 'new' || task.status === 'in_progress';

  const actions = [];
  if (isEvent) {
    // Те же три состояния, что и у обычной задачи: человек берётся, потом
    // отчитывается. Ошибочное нажатие исправляет он же — иначе снова
    // оказывался бы ни при чём.
    if (task.status === 'planned') actions.push(['in_progress', 'Взять в работу', 'btn']);
    if (task.status !== 'done') actions.push(['done', 'Выполнена', 'btn']);
    if (task.status === 'done') actions.push(['planned', 'Вернуть', 'btn btn--ghost']);
  } else {
    if (isAssignee && task.status === 'new') actions.push(['in_progress', 'Взять в работу', 'btn']);
    if (isAssignee && open) actions.push(['review', 'Отправить на проверку', 'btn']);
    if (isAuthor && task.status === 'review') {
      actions.push(['done', 'Одобрить выполнение', 'btn']);
      actions.push(['in_progress', 'Вернуть в работу', 'btn btn--ghost']);
    }
    // Снятая задача исчезает, а не оседает строкой «Отменена» в чужом ящике.
    if (isAuthor && task.status !== 'done') actions.push(['delete', 'Снять задачу', 'btn btn--danger']);
  }

  modal(task.title,
    '<div class="card">' +
    '<div class="row"><div class="row__main">Статус</div><div class="row__side row__side--tight"><span class="badge badge--' +
    task.effective_status + '">' + esc(task.status_label) + '</span></div></div>' +
    '<div class="row"><div class="row__main">' + (isEvent ? 'Мероприятие' : 'Постановщик') + '</div>' +
    '<div class="row__side">' + esc(task.from_name || '—') + '</div></div>' +
    (isEvent ? '' :
      '<div class="row"><div class="row__main">Исполнитель</div><div class="row__side">' + esc(task.to_name || '—') + '</div></div>') +
    (task.deadline ? '<div class="row"><div class="row__main">Срок</div><div class="row__side">' + dateRu(task.deadline) + '</div></div>' : '') +
    '</div>' +
    (task.text ? '<div class="card">' + esc(task.text) + '</div>' : '') +
    (task.review_note ? '<div class="card"><h3 class="card__title">Что исправить</h3><p>' + esc(task.review_note) + '</p></div>' : '') +
    (isAuthor && task.status === 'review' && !isEvent ? '<div class="field" id="returnReason" hidden><label for="taskReturnNote">Что нужно исправить?</label>' +
      '<textarea id="taskReturnNote" maxlength="1000" rows="3" placeholder="Например, приложите итоговый список"></textarea></div>' : '') +
    '<div class="btn-row">' +
    actions.map((a) => '<button class="' + a[2] + '" data-status="' + a[0] + '">' + a[1] + '</button>').join('') +
    (!isEvent && messengerOwner && (isAssignee || isAuthor) ? '<button type="button" class="btn btn--ghost" id="taskDiscuss">Обсудить задачу</button>' : '') +
    '<button class="btn btn--ghost" id="taskClose">Закрыть</button></div>',
    () => {
      document.getElementById('taskClose').onclick = back;
      const discuss = document.getElementById('taskDiscuss');
      if (discuss) discuss.onclick = () => { closeModal(true); enterMessenger({kind:'task', context_id:Number(task.id)}); };
      on('[data-status]', 'click', async (event) => {
        const action = event.currentTarget.dataset.status;
        const originDialog = event.currentTarget.closest('.modal');
        const actionGeneration = viewGen;
        const returning = !isEvent && isAuthor && task.status === 'review' && action === 'in_progress';
        const note = returning ? originDialog.querySelector('#taskReturnNote') : null;
        if (note && !note.value.trim()) {
          originDialog.querySelector('#returnReason').hidden = false;
          note.required = true;
          note.focus();
          if (note.dataset.prompted) note.reportValidity();
          else protectDraft(originDialog, originDialog.querySelector('#taskClose'), () => Boolean(note.value.trim()), 'Закрыть без отправки причины?');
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
              toast('Задача снята');
              await refreshMe();
              if (actionGeneration === viewGen && state.tab === 'tasks') startRender(renderTasks);
            } catch (error) { fail(error); }
          });
          return;
        }
        try {
          const path = isEvent
            ? '/tasks/event/' + String(task.id).replace('event-', '') + '/status'
            : '/tasks/' + task.id + '/status';
          await api(path, { method: 'POST', body: note ? { status: action, review_note: note.value.trim() } : { status: action } });
          if (actionGeneration !== viewGen) return;
          if (isCurrentDialog(originDialog)) closeModal();
          await refreshMe();
          const refreshList = () => {
            if (actionGeneration === viewGen && state.tab === 'tasks') startRender(renderTasks);
          };
          const currentDialog = document.getElementById('modal');
          if (isCurrentDialog(currentDialog)) onModalClose(refreshList);
          else refreshList();
        } catch (error) { if (isCurrentDialog(originDialog)) fail(error); }
      });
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

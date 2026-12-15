import { bindCardActions, copyCardLink } from '../ui/card-actions.js';
import { memberOptions } from '../core/member-options.js';
import { feedback as tactileFeedback } from '../platform/experience.js';
import {
  enterMessenger, messengerOwner, needRegion, renderTab, state, tabIcon,
  view
} from "../app.js";
import {
  api,
  idempotencyKey
} from "../core/http.js";
import {
  applyDateMask, bindSearchClear, canEdit, compactAction, dateRu, esc, fail, fieldError, isoToRuDate, money, parseRubles,
  ruDateToIso, syncDateInputs,
  toast
} from "../ui/format.js";
import {
  on, screenScopeKey, setView, slideContent,
  viewGen
} from "../core/navigation.js";
import {
  closeModal, confirmAction, isCurrentDialog, isUiCheckpointCurrent, modal, modalCleanups,
  onModalClose, pendingUiCheckpoint,
  submitOnce
} from "../ui/dialogs.js";
import {
  taskCard, taskStatusLabel
} from "./tasks.js";
import {
  acknowledgeSection
} from "./feed.js";


// --- Календарь (переиспользуется «Мероприятиями» организатора и личным
// календарём участника) ------------------------------------------------

// Не toISOString().slice(0,10) — тот сначала переводит в UTC и в регионах
// восточнее Гринвича (вся Россия) может откатить дату на день назад в
// первые часы суток по местному времени. Собираем строку из локальных
// year/month/day напрямую.
function isoFromYMD(year, monthIndex, day) {
  const d = new Date(year, monthIndex, day); // сам нормализует переполнение (напр. day=0 → конец предыдущего месяца)
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function todayIsoLocal() {
  const now = new Date();
  return isoFromYMD(now.getFullYear(), now.getMonth(), now.getDate());
}

function calendarGridHtml(events, monthDate, sources) {
  const year = monthDate.getFullYear();
  const month = monthDate.getMonth();
  const startOffset = (new Date(year, month, 1).getDay() + 6) % 7; // понедельник = 0
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const prevMonthDays = new Date(year, month, 0).getDate();

  // Круги обозначают встречи, квадраты — сроки задач. Если записей много,
  // оставляем по крайней мере одну метку каждого представленного типа.
  const eventsByDate = {};
  events.forEach((e) => { (eventsByDate[e.date] = eventsByDate[e.date] || []).push(e); });

  const cells = [];
  for (let i = startOffset - 1; i >= 0; i--) cells.push({ day: prevMonthDays - i, m: month - 1, outside: true });
  for (let d = 1; d <= daysInMonth; d++) cells.push({ day: d, m: month, outside: false });
  let nextDay = 1;
  while (cells.length % 7 !== 0) cells.push({ day: nextDay++, m: month + 1, outside: true });

  const todayIso = sources.today;
  const initialDay = cells.some(cell => !cell.outside && isoFromYMD(year, cell.m, cell.day) === todayIso)
    ? todayIso : isoFromYMD(year, month, 1);
  const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  const monthLabel = monthDate.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });

  const dayCells = cells.map((cell) => {
    const iso = isoFromYMD(year, cell.m, cell.day);
    const dayEvents = eventsByDate[iso] || [];
    const classes = ['calendar__day'];
    if (cell.outside) classes.push('calendar__day--outside');
    if (iso === todayIso) classes.push('calendar__day--today');
    const markers = dayEvents.slice(0, 4);
    if (dayEvents.length > 4 && markers.every(item => item.kind === markers[0].kind)) {
      const other = dayEvents.find(item => item.kind !== markers[0].kind);
      if (other) markers[3] = other;
    }
    const dots = dayEvents.length
      ? '<span class="calendar__day-dots" aria-hidden="true">' + markers.map((item) =>
          '<span class="calendar__dot' + (item.kind === 'task' ? ' calendar__dot--task' : '') + '"></span>').join('') +
        '</span>'
      : '';
    const fullDate = new Date(year, cell.m, cell.day).toLocaleDateString('ru-RU', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    });
    const taskCount = dayEvents.filter(item => item.kind === 'task').length;
    const label = fullDate.replace(/\.$/, '') + (iso === todayIso ? ', сегодня' : '') +
      '. ' + (sources.events.complete ? 'Мероприятий: ' + (dayEvents.length - taskCount) : 'Встречи загружены не полностью') +
      '. ' + (sources.tasks.complete ? 'Сроков задач: ' + taskCount : 'Сроки задач загружены не полностью') + '.';
    return '<button type="button" class="' + classes.join(' ') + '" data-cal-day="' + iso + '"' +
      ' aria-label="' + esc(label) + '" tabindex="' + (iso === initialDay ? '0' : '-1') + '"' +
      (iso === todayIso ? ' aria-current="date"' : '') + '>' +
      '<span class="calendar__day-num" aria-hidden="true">' + cell.day + '</span>' + dots + '</button>';
  }).join('');

  return '<div class="calendar__nav"><button type="button" data-cal-nav="-1" aria-label="Предыдущий месяц">' + tabIcon('chevron') + '</button>' +
    '<div class="calendar__nav-title">' + esc(monthLabel.charAt(0).toUpperCase() + monthLabel.slice(1)) + '</div>' +
    '<button type="button" data-cal-nav="1" aria-label="Следующий месяц">' + tabIcon('chevron') + '</button></div>' +
    '<div class="calendar__grid" role="group" aria-label="' + esc(monthLabel) + '. Выбор даты стрелками, Home и End.">' +
    weekdays.map((w) => '<div class="calendar__weekday" aria-hidden="true">' + w + '</div>').join('') + dayCells + '</div>' +
    '<div class="agenda-legend"><span aria-hidden="true"><i class="calendar__dot"></i>Встречи</span>' +
    '<span aria-hidden="true"><i class="calendar__dot calendar__dot--task"></i>Сроки задач</span>' +
    (initialDay === todayIso ? '' : '<button type="button" class="btn btn--ghost btn--small" data-cal-today>Сегодня</button>') + '</div>';
}

function bindCalendarKeyboard(container) {
  const dates = Array.from(container.querySelectorAll('button[data-cal-day]'));
  const select = button => dates.forEach(item => { item.tabIndex = item === button ? 0 : -1; });
  dates.forEach((button, index) => {
    button.addEventListener('focus', () => select(button));
    button.addEventListener('click', () => select(button));
    button.addEventListener('keydown', event => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const next = {
        ArrowLeft: index - 1, ArrowRight: index + 1,
        ArrowUp: index - 7, ArrowDown: index + 7,
        Home: index - index % 7, End: index - index % 7 + 6,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      const target = dates[Math.max(0, Math.min(dates.length - 1, next))];
      select(target);
      target.focus({preventScroll:true});
    });
  });
}

function calendarDates(month) {
  const year = month.getFullYear(), index = month.getMonth();
  const first = 1 - (new Date(year, index, 1).getDay() + 6) % 7;
  const last = new Date(year, index + 1, 0);
  return new URLSearchParams({
    start_date: isoFromYMD(year, index, first),
    end_date: isoFromYMD(year, index, last.getDate() + (7 - last.getDay()) % 7),
  });
}

function calendarDeadline(task, manager) {
  const owner = manager && task.to_name ? task.to_name + ' · ' : '';
  return {id:task.id, kind:'task', task, date:task.deadline, title:task.title,
    status_label:owner + taskStatusLabel(task)};
}

// Fetch the two sources independently. A failed page keeps its own cursor so a
// retry can complete the open day without losing the other source or the list.
function mountCalendar(container, gen, {manager = false, today, onOpen, onCreate}) {
  const scope = screenScopeKey();
  const monthKey = manager ? 'calendarMonth' : 'myEventsCalendarMonth';
  const eventPath = manager ? '/events?region_id=' + state.regionId + '&scope=all' : '/events/mine?scope=all';
  const taskPath = manager ? '/tasks?box=outbox&cabinet=management&region_id=' + state.regionId :
    '/tasks?box=inbox&personal=true';
  let sources;
  const current = source => source === sources && gen === viewGen && screenScopeKey() === scope && container.isConnected;
  const allItems = () => [...sources.events.rows.values(), ...sources.tasks.rows.values()];
  const rowsOn = date => allItems().filter(item => item.date === date);

  async function load(source, target, tasks) {
    if (target.complete) return;
    target.failed = false;
    try {
      // Cap automatic requests even for a very dense month.
      for (let page = 0; page < 3 && current(source); page++) {
        const path = (tasks ? taskPath : eventPath) + '&' + source.dates +
          (target.next ? '&' + new URLSearchParams(target.next) : '');
        const result = await api(path);
        if (!current(source)) return;
        for (const item of result.items) {
          if (!tasks && source.updated.has(item.id)) continue;
          if (tasks && (!item.deadline || ['done','cancelled'].includes(item.effective_status))) continue;
          target.rows.set(item.id, tasks ? calendarDeadline(item, manager) : item);
        }
        target.next = result.next_page;
        if (!target.next) { target.complete = true; break; }
      }
    } catch { target.failed = true; }
  }

  function warning() {
    const {events, tasks} = sources;
    if (events.complete && tasks.complete) return '';
    const error = events.failed || tasks.failed;
    const message = [
      events.complete ? '' : events.failed ? 'Встречи не загрузились' : 'Встречи загружены не полностью',
      tasks.complete ? '' : tasks.failed ? 'Сроки задач не загрузились' : 'Сроки задач загружены не полностью',
    ].filter(Boolean).join('. ');
    return '<div class="agenda-warning"><span role="status">' + message + '</span>' +
      '<button class="btn btn--ghost btn--small" type="button" data-calendar-retry' +
      (sources.loading ? ' disabled>Загружаем…' : '>' + (error ? 'Повторить' : 'Загрузить ещё')) + '</button></div>';
  }

  function render() {
    const month = sources.month;
    const focus = focusedControlSelector(container, ['data-cal-day','data-cal-nav','data-calendar-retry']);
    container.innerHTML = calendarGridHtml(allItems(), month, sources) + warning();
    bindCalendarKeyboard(container);
    on('[data-cal-nav]', 'click', event => {
      const direction = Number(event.currentTarget.dataset.calNav);
      showMonth(new Date(month.getFullYear(), month.getMonth() + direction, 1), direction);
    }, container);
    on('[data-cal-today]', 'click', () => {
      const currentMonth = new Date(today.slice(0,7) + '-01T00:00:00');
      showMonth(currentMonth, currentMonth < month ? -1 : 1, today);
    }, container);
    on('[data-calendar-retry]', 'click', retry, container);
    on('[data-cal-day]', 'click', event => {
      const iso = event.currentTarget.dataset.calDay;
      const source = sources;
      dayAgendaModal(iso, rowsOn(iso), {
        canCreate: manager && canEdit(), showRsvp: !manager, onCreate,
        warning, retry, readDayEvents: () => rowsOn(iso),
        onTaskSaved: task => {
          if (!current(source)) return;
          if (['done','cancelled'].includes(task.status)) source.tasks.rows.delete(task.id);
          else source.tasks.rows.set(task.id, calendarDeadline(task, manager));
          render();
        },
        restoreDayFocus: () => {
          const active = document.activeElement;
          if (!current(sources) || (active !== document.body && !active?.closest('.modal-backdrop--closing'))) return;
          (container.querySelector('[data-cal-day="' + iso + '"]') || container.querySelector('[tabindex="0"]'))?.focus({preventScroll:true});
        },
        onOpen: (id, back) => {
          const item = sources.events.rows.get(id);
          if (item) onOpen(item, back);
        },
      });
    }, container);
    if (focus) (container.querySelector(focus) || container.querySelector('[tabindex="0"]'))?.focus({preventScroll:true});
    const agenda = document.querySelector('#modal [data-agenda-date]');
    if (agenda && isCurrentDialog(agenda.closest('.modal'))) agenda.refreshDay?.();
  }

  async function retry() {
    const source = sources;
    if (!current(source) || source.loading) return;
    source.loading = true;
    container.setAttribute('aria-busy', 'true');
    for (const button of document.querySelectorAll('#modal [data-calendar-retry], #' + container.id + ' [data-calendar-retry]')) {
      button.disabled = true; button.textContent = 'Загружаем…';
    }
    await Promise.all([load(source, source.events, false), load(source, source.tasks, true)]);
    if (!current(source)) return;
    source.loading = false;
    render();
    container.removeAttribute('aria-busy');
  }

  async function showMonth(month, direction, focusDay) {
    state[monthKey] = month;
    const source = sources = {month, today, dates:calendarDates(month), updated:new Set(),
      events:{rows:new Map()}, tasks:{rows:new Map()}};
    // Keep the month controls in place while the new dates are loading.
    if (direction) container.style.minHeight = container.offsetHeight + 'px';
    container.innerHTML = '<div class="screen-loading" role="status">Загружаем календарь…</div>';
    await retry();
    if (!current(source)) return;
    container.style.removeProperty('min-height');
    if (!direction) return;
    slideContent(container.querySelector('.calendar__grid'), direction < 0 ? 'left' : 'right');
    if (document.activeElement === document.body) {
      const target = focusDay ? '[data-cal-day="' + focusDay + '"]' : '[data-cal-nav="' + direction + '"]';
      container.querySelector(target)?.focus({preventScroll:true});
    }
  }

  return {
    showMonth,
    update(event, removed = false) {
      if (!current(sources)) return;
      // A late month response must not overwrite a newer RSVP or resurrect a removed event.
      sources.updated.add(event.id);
      if (removed) sources.events.rows.delete(event.id);
      else sources.events.rows.set(event.id, event);
      if (!sources.loading) render();
    },
  };
}

function agendaTaskRow(item) {
  return '<button type="button" class="row row--clickable" data-agenda-task="' + esc(item.id) + '"><span class="row__main">' +
    '<div class="row__title">' + esc(item.title) + '</div>' +
    '<span class="row__sub" data-agenda-task-status>Срок задачи · ' + esc(item.status_label) + '</span></span></button>';
}

function participantDayRows(dayEvents) {
  if (!dayEvents.length) return '<div class="empty">Ничего не назначено</div>';
  const events = dayEvents.filter(item => item.kind !== 'task').sort(compareParticipantSchedule);
  const knownTimes = events.filter(item => item.time);
  const unknownTimes = events.filter(item => !item.time);
  const tasks = dayEvents.filter(item => item.kind === 'task');
  const eventRow = item => participantEventRow(item, true);
  return knownTimes.map(eventRow).join('') +
    participantEventGroup('Время не указано', 'time-unknown', unknownTimes.map(eventRow).join(''), 'h3') +
    participantEventGroup('Сроки задач', 'tasks', tasks.map(agendaTaskRow).join(''), 'h3');
}

function focusedControlSelector(container, attributes) {
  const active = document.activeElement;
  if (!container.contains(active)) return null;
  const attribute = attributes.find(name => active.hasAttribute(name));
  return attribute ? '[' + attribute + '="' + CSS.escape(active.getAttribute(attribute)) + '"]' : null;
}

// options: { canCreate, showRsvp, onOpen(eventId), onCreate(iso) }
function dayAgendaModal(iso, dayEvents, options) {
  const currentDayEvents = () => options.readDayEvents ? options.readDayEvents() : dayEvents;
  const returnToDay = () => dayAgendaModal(iso, currentDayEvents(), options);
  const returnToRow = selector => {
    const scrollTop = document.getElementById('modal').scrollTop;
    return () => {
      returnToDay();
      const agenda = document.getElementById('modal');
      agenda.scrollTop = scrollTop;
      const returnControl = agenda.querySelector(selector) || (options.showRsvp ? agenda.querySelector('#modalCloseX') : null);
      returnControl?.focus({preventScroll:true});
    };
  };
  function openTask(button) {
    const item = currentDayEvents().find(e => e.kind === 'task' && String(e.id) === button.dataset.agendaTask);
    if (!item) return;
    const selector = '[data-agenda-task="' + CSS.escape(String(item.id)) + '"]';
    taskCard(item.task, returnToRow(selector), options.onTaskSaved);
  }
  function openEvent(button) {
    const id = Number(button.dataset.agendaEvent);
    const back = returnToRow('[data-agenda-event="' + id + '"]');
    closeModal();
    options.onOpen(id, back);
  }
  const managerRows = items => items.length ? items.slice().sort((a,b) => {
    if (a.kind === 'task' || b.kind === 'task') return Number(a.kind === 'task') - Number(b.kind === 'task');
    return compareParticipantSchedule(a,b);
  }).map(item => item.kind === 'task' ? agendaTaskRow(item) :
    '<button type="button" class="row row--clickable agenda-event" data-agenda-event="' + item.id + '">' +
    '<span class="row__main">' + eventRowTitle(item) +
    '<span class="row__sub">' + esc([item.time, item.location, item.status_label].filter(Boolean).join(' · ')) +
    '</span></span>' + tabIcon('chevron') + '</button>').join('') :
    '<div class="empty">Ничего не назначено</div>';
  const rows = () => {
    const items = currentDayEvents(), warning = options.warning();
    return (items.length || !warning ? (options.showRsvp ? participantDayRows(items) : managerRows(items)) : '') + warning;
  };
  const dismiss = options.restoreDayFocus ? () => {
    closeModal();
    options.restoreDayFocus();
  } : undefined;

  modal(dateRu(iso),
    '<div class="card card--rows" id="' + (options.showRsvp ? 'participantAgenda' : 'managerAgenda') +
    '" data-agenda-date="' + esc(iso) + '">' + rows() + '</div>' +
    (options.canCreate ? '<button class="btn btn--block" id="agendaAdd" title="Создать на этот день">' +
      compactAction('Создать на этот день', tabIcon('plus'), 'Создать событие') + '</button>' : ''),
    () => {
      const dialog = document.getElementById('modal');
      const agenda = dialog.querySelector('[data-agenda-date]');
      agenda.refreshDay = () => {
        const focus = focusedControlSelector(agenda, ['data-agenda-event','data-agenda-task','data-calendar-retry']);
        const top = dialog.scrollTop;
        agenda.innerHTML = rows();
        dialog.scrollTop = top;
        if (focus) (agenda.querySelector(focus) || agenda.querySelector('button') || dialog.querySelector('#modalCloseX'))?.focus({preventScroll:true});
      };
      agenda.onclick = async event => {
        const button = event.target.closest('button');
        if (!button || !agenda.contains(button)) return;
        if (button.hasAttribute('data-calendar-retry')) {
          const focused = document.activeElement === button;
          await options.retry();
          if (focused && isCurrentDialog(dialog) && document.activeElement === document.body) {
            (agenda.querySelector('[data-calendar-retry], [data-agenda-task]') ||
              agenda.querySelector('button') || dialog.querySelector('#modalCloseX'))?.focus({preventScroll:true});
          }
        } else if (button.hasAttribute('data-agenda-task')) openTask(button);
        else if (button.hasAttribute('data-agenda-event')) openEvent(button);
      };
      if (options.canCreate) {
        document.getElementById('agendaAdd').onclick = () => options.onCreate(iso, returnToDay);
      }
    }, dismiss);
}

// --- Мероприятия ----------------------------------------------------------

const eventListMonth = new Intl.DateTimeFormat('ru-RU', {month:'short'});
const eventListWeekday = new Intl.DateTimeFormat('ru-RU', {weekday:'long'});
const eventPeriods = [['upcoming', 'Будущие'], ['past', 'Прошлые'], ['all', 'Все']];

function eventWeekday(iso) {
  const day = eventListWeekday.format(new Date(iso + 'T00:00:00'));
  return day[0].toUpperCase() + day.slice(1);
}

function eventDateTile(iso) {
  const date = new Date(iso + 'T00:00:00');
  const year = date.getFullYear() === new Date().getFullYear() ? '' : '<small>' + date.getFullYear() + '</small>';
  return '<time class="agenda-date" datetime="' + esc(iso) + '" aria-label="' + esc(dateRu(iso)) + '">' +
    '<span>' + date.getDate() + '</span>' +
    '<span>' + eventListMonth.format(date).replace(/\.$/, '') + '</span>' + year + '</time>';
}

function eventRowTitle(event) {
  return '<span class="row__title">' + esc(event.title) + (event.is_recurring
    ? ' ' + tabIcon('repeat') + '<span class="sr-only"> Повторяющееся мероприятие</span>' : '') + '</span>';
}

function eventBackButton(button, label) {
  button.classList.add('agenda-back');
  button.innerHTML = tabIcon('arrowLeft');
  button.setAttribute('aria-label', label);
}

function renderEventRows(items) {
  return items.length ? items.map((event) => {
    const details = [eventWeekday(event.date), event.time, event.location, event.status_label].filter(Boolean).join(' · ');
    return '<button type="button" class="row row--clickable management-event-row" data-event="' + event.id + '">' +
      eventDateTile(event.date) + '<span class="row__main">' + eventRowTitle(event) +
      '<span class="row__sub">' + esc(details) + '</span></span>' + tabIcon('chevron') + '</button>';
  }).join('') : '<div class="empty">Мероприятий нет</div>';
}

// Changing a list filter must not replace the independently loaded month.
// The filter and pagination share a revision so an old page cannot append
// rows to a different period or switch focus after the user has left.
function bindEventPeriod(gen, list, more, read, apply) {
  const scope = screenScopeKey();
  const panel = list.parentElement;
  const buttons = panel.querySelectorAll('.agenda-period > button');
  const feedback = panel.querySelector(':scope > [role="status"]');
  let revision = 0;
  const live = seq => seq === revision && gen === viewGen && scope === screenScopeKey() && list.isConnected;
  const begin = () => {
    feedback.textContent = '';
    feedback.classList.add('sr-only');
    panel.querySelector(':scope > .action-error')?.remove();
    return ++revision;
  };
  buttons.forEach(button => {
    button.onclick = async () => {
      const seq = begin();
      const section = button.dataset.myScope || button.dataset.scope;
      buttons.forEach(option => option.removeAttribute('aria-busy'));
      if (button.getAttribute('aria-pressed') === 'true') {
        list.removeAttribute('aria-busy');
        more.disabled = false;
        return;
      }
      button.setAttribute('aria-busy', 'true');
      list.setAttribute('aria-busy', 'true');
      more.disabled = true;
      feedback.textContent = 'Загружаем события…';
      try {
        const page = await read(section);
        if (!live(seq)) return;
        apply(section, page);
        buttons.forEach(option => {
          const selected = option === button;
          option.classList.toggle('chip--active', selected);
          option.setAttribute('aria-pressed', String(selected));
        });
        feedback.textContent = '';
      } catch {
        if (!live(seq)) return;
        feedback.textContent = 'Не удалось загрузить события. Выберите период ещё раз.';
        feedback.classList.remove('sr-only');
      } finally {
        if (live(seq)) {
          button.removeAttribute('aria-busy');
          list.removeAttribute('aria-busy');
          more.disabled = false;
        }
      }
    };
  });
  return {begin, live, feedback};
}

async function renderEvents(gen) {
  if (needRegion(gen)) return;
  if (!state.eventsScope) state.eventsScope = 'upcoming';

  // Календарь и список показываем вместе, а не по переключателю: в клетке
  // видна только точка, а дату, время и статус — перенесено, отменено —
  // показывает список. Прежний переключатель «Календарь / Список» стал не
  // нужен, его место заняли рамки списка.
  const eventsPath = '/events?region_id=' + state.regionId + '&scope=';
  const pageFor = (period, cursor) => api(eventsPath + period + (cursor ? '&' + new URLSearchParams(cursor) : ''));
  const listData = await pageFor(state.eventsScope);

  setView(
    (canEdit() ? '<div class="btn-row management-actions"><button type="button" class="btn" id="addEvent" title="Создать мероприятие">' +
      compactAction('Создать мероприятие', tabIcon('plus'), 'Создать') + '</button></div>' : '') +
    '<div class="agenda-layout agenda-layout--manager"><div class="card" id="calRoot"></div>' +
    '<div class="agenda-list"><div class="chips management-status-filters agenda-period" data-glass-segments="event-period" role="group" aria-label="Период мероприятий">' +
    eventPeriods.map((s2) =>
      '<button class="chip' + (state.eventsScope === s2[0] ? ' chip--active' : '') +
      '" aria-pressed="' + (state.eventsScope === s2[0]) + '" data-scope="' + s2[0] + '">' + s2[1] + '</button>').join('') +
    '</div><p class="sr-only" role="status"></p>' +
    '<div class="card card--rows" id="managedEventList">' + renderEventRows(listData.items) + '</div>' +
    '<button class="btn btn--ghost" id="managedEventsMore" aria-controls="managedEventList"' + (listData.next_page ? '' : ' hidden') + '>Ещё события</button></div></div>'
  , gen);

  if (canEdit()) document.getElementById('addEvent').onclick = () => eventForm(null).catch(fail);
  const today = scheduleDay(listData.time_zone);
  const calendar = mountCalendar(document.getElementById('calRoot'), gen, {
    manager:true, today,
    onOpen: (item, back) => eventCard(item.id, back).catch(fail),
    onCreate: (day, back) => eventForm(null, day, back).catch(fail),
  });
  calendar.showMonth(state.calendarMonth || new Date(today.slice(0,7) + '-01T00:00:00'));
  if (!listData.next_page) acknowledgeSection('events', listData.seen_cursor, state.regionId);
  const list = document.getElementById('managedEventList');
  list.onclick = event => {
    const row = event.target.closest('[data-event]');
    if (row) eventCard(Number(row.dataset.event)).catch(fail);
  };
  const more = document.getElementById('managedEventsMore');
  let nextPage = listData.next_page;
  const {begin, live} = bindEventPeriod(gen, list, more, pageFor, (section, page) => {
    state.eventsScope = section;
    nextPage = page.next_page;
    list.innerHTML = renderEventRows(page.items);
    more.hidden = !nextPage;
    if (!nextPage) acknowledgeSection('events', page.seen_cursor, state.regionId);
  });
  more.onclick = async () => {
    if (!nextPage || more.disabled) return;
    const seq = begin();
    more.disabled = true;
    try {
      const page = await pageFor(state.eventsScope, nextPage);
      if (!live(seq)) return;
      const first = list.childElementCount;
      if (page.items.length) list.insertAdjacentHTML('beforeend', renderEventRows(page.items));
      nextPage = page.next_page;
      more.hidden = !nextPage;
      if (!nextPage) acknowledgeSection('events', page.seen_cursor, state.regionId);
      list.children[first]?.focus();
    } catch (error) { if (live(seq)) fail(error, more); }
    finally { if (live(seq)) more.disabled = false; }
  };
}

// --- Мероприятия (личный кабинет участника) --------------------------------
// Только просмотр региона + своя отметка «иду/не иду» — никакого
// редактирования (см. api/routers/events.py::list_my_events, set_rsvp).

const pendingRsvps = new Map();
const participantEventLimits = new Map();
const PARTICIPANT_EVENT_FIRST_PAGE = 5;
const PARTICIPANT_EVENT_PAGE_SIZE = 20;
const eventCount = new Intl.PluralRules('ru-RU');

function participantAnswer(going, eventStatus) {
  const answer = going === true ? 'иду' : going === false ? 'не иду' : 'нет отметки';
  return eventStatus === 'cancelled' && going != null ? 'Ответ до отмены: «' + answer + '»' : answer;
}

function compareParticipantSchedule(left, right) {
  return left.date.localeCompare(right.date) || (left.time || '24:00').localeCompare(right.time || '24:00') || left.id - right.id;
}

function scheduleDay(timeZone) {
  if (!timeZone) return todayIsoLocal();
  try {
    const clock = new Intl.DateTimeFormat('en-GB', {timeZone, year:'numeric', month:'2-digit', day:'2-digit'});
    const parts = Object.fromEntries(clock.formatToParts(new Date()).map(({type, value}) => [type, value]));
    return parts.year + '-' + parts.month + '-' + parts.day;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return todayIsoLocal();
  }
}

function participantEventScopes(items, timeZone) {
  const today = scheduleDay(timeZone);
  const upcoming = [], past = [], changes = [];
  for (const event of items) {
    if (event.date < today) past.push(event);
    else if (event.status === 'planned') upcoming.push(event);
    else changes.push(event);
  }
  const newestFirst = (left, right) => compareParticipantSchedule(right, left);
  return {today, upcoming:upcoming.sort(compareParticipantSchedule), changes:changes.sort(compareParticipantSchedule),
    past:past.sort(newestFirst), all:items.slice().sort(newestFirst)};
}

function participantEventRow(event, agenda = false) {
  const details = [agenda ? '' : eventWeekday(event.date), event.time,
    event.location, event.status === 'planned' ? '' : event.status_label].filter(Boolean).join(' · ');
  const dataAttribute = agenda ? 'data-agenda-event' : 'data-my-event';
  return '<button type="button" class="row row--clickable participant-event' + (agenda ? ' agenda-event' : '') +
    '" ' + dataAttribute + '="' + esc(event.id) + '">' +
    (agenda ? '' : eventDateTile(event.date)) + '<span class="row__main">' + eventRowTitle(event) +
    (details ? '<span class="row__sub participant-event__meta">' + esc(details) + '</span>' : '') +
    '<span class="participant-event__answer" data-going="' + (event.status === 'planned' && event.going === true) + '"' + (event.going == null ? ' hidden' : '') + '>' +
    '<span data-event-answer>' + esc(participantAnswer(event.going, event.status)) + '</span></span></span>' +
    tabIcon('chevron') + '</button>';
}

function participantEventGroup(title, kind, rows, heading = 'h2') {
  return rows ? '<section class="participant-event-group participant-event-group--' + kind + '"><' + heading +
    ' class="participant-event-group__title">' + title + '</' + heading + '>' + rows + '</section>' : '';
}

function participantEventRows(items, section, changes, today) {
  if (!items.length && !changes.length) return '<div class="empty" role="status">' + ({
    upcoming:'Пока нет предстоящих мероприятий', past:'Прошедших мероприятий пока нет', all:'Мероприятий пока нет',
  })[section] + '</div>';
  const rows = entries => entries.map(item => participantEventRow(item)).join('');
  if (section !== 'upcoming') return rows(items);
  const now = items.filter(item => item.date === today);
  const later = items.slice(now.length);
  return participantEventGroup('Сегодня', 'today', rows(now)) +
    (now.length ? participantEventGroup('Позже', 'later', rows(later)) : rows(later)) +
    participantEventGroup('Изменения', 'changes', rows(changes));
}

async function renderParticipantEvents(gen) {
  if (state.me?.has_personal_cabinet === false) {
    setView('<div class="card empty">Для записи на события нужна карточка участника.</div>', gen);
    return;
  }
  if (!state.myEventsScope) state.myEventsScope = 'upcoming';
  const scope = screenScopeKey();
  const pendingAtLoad = new Map(pendingRsvps);
  const link = state.pendingEventLink?.scope === scope ? state.pendingEventLink : null;
  const pageFor = (period, cursor) => api('/events/mine?scope=' + period + (cursor ? '&' + new URLSearchParams(cursor) : ''));
  const [data, detail] = await Promise.all([
    pageFor(state.myEventsScope),
    link ? api('/events/mine?scope=all&event_id=' + link.id) : null,
  ]);
  if (gen !== viewGen || screenScopeKey() !== scope) return;
  let items = data.items;
  let nextPage = data.next_page;
  let byScope = participantEventScopes(items, data.time_zone);
  if (!state.myEventsCalendarMonth) state.myEventsCalendarMonth = new Date(byScope.today.slice(0,7) + '-01T00:00:00');
  const limits = participantEventLimits.get(scope) || {};
  participantEventLimits.set(scope, limits);
  const visibleCount = () => limits[state.myEventsScope] ?? PARTICIPANT_EVENT_FIRST_PAGE;

  setView(
    '<div class="agenda-layout"><div class="agenda-list">' +
    '<div class="chips agenda-period" data-glass-segments="event-period" role="group" aria-label="Период мероприятий">' +
    eventPeriods.map((v) =>
      '<button class="chip' + (state.myEventsScope === v[0] ? ' chip--active' : '') +
      '" aria-pressed="' + (state.myEventsScope === v[0]) + '" data-my-scope="' + v[0] + '">' + v[1] + '</button>').join('') +
    '</div><p class="sr-only" id="myEventsListFeedback" role="status"></p>' +
    '<div class="card card--rows" id="myEventList"></div>' +
    '<button class="btn btn--ghost" id="myEventsMore" aria-controls="myEventList" hidden></button></div>' +
    '<div class="card" id="calRootMine" aria-busy="true">' +
    '<div class="screen-loading" role="status">Загружаем календарь…</div></div></div>'
  , gen);

  const calendar = document.getElementById('calRootMine');
  const list = document.getElementById('myEventList');
  const more = document.getElementById('myEventsMore');
  const monthView = mountCalendar(calendar, gen, {
    today:byScope.today, onOpen: (item, back) => participantEventCard(item, updateAnswer, back),
  });
  function showEvents() {
    const section = state.myEventsScope;
    const sectionItems = byScope[section];
    list.innerHTML = participantEventRows(sectionItems.slice(0,visibleCount()), section,
      section === 'upcoming' ? byScope.changes : [], byScope.today);
    const remaining = sectionItems.length - visibleCount();
    more.hidden = remaining <= 0 && !nextPage;
    if (remaining > 0) {
      const next = Math.min(remaining, PARTICIPANT_EVENT_PAGE_SIZE);
      const noun = {one:'событие', few:'события'}[eventCount.select(next)] || 'событий';
      more.textContent = 'Ещё ' + next + ' ' + noun;
    } else if (nextPage) more.textContent = 'Ещё события';
  }
  const updateAnswer = (event, going, refreshed) => {
    const current = items.find(item => item.id === event.id) || event;

    const removed = refreshed === null;
    const scheduleChanged = removed || (refreshed &&
      ['title','date','time','location','status','status_label','is_recurring'].some(key => current[key] !== refreshed[key]));
    if (removed) items = items.filter(item => item.id !== event.id);
    else {
      if (refreshed) Object.assign(current, refreshed);
      current.going = going;
      event.going = going;
    }
    if (gen !== viewGen || screenScopeKey() !== scope || !list.isConnected) return;
    monthView.update(current, removed);
    if (scheduleChanged) {
      const scrollTop = window.scrollY;
      const focusedRow = focusedControlSelector(list, ['data-my-event']);
      const moreHadFocus = document.activeElement === more;
      byScope = participantEventScopes(items, data.time_zone);
      showEvents();
      if (focusedRow || (moreHadFocus && more.hidden)) {
        const target = (focusedRow && list.querySelector(focusedRow)) || view().querySelector('[data-my-scope][aria-pressed="true"]');
        target?.focus({preventScroll:true});
      }
      if (window.scrollY !== scrollTop) window.scrollTo({top:scrollTop, behavior:'instant'});
      return;
    }
    const listAnswer = list.querySelector('[data-my-event="' + event.id + '"] [data-event-answer]');
    const dayAnswer = document.querySelector('#participantAgenda [data-agenda-event="' + event.id + '"] [data-event-answer]');
    for (const answer of [listAnswer, dayAnswer]) {
      if (!answer) continue;
      answer.textContent = participantAnswer(going, current.status);
      answer.parentElement.dataset.going = String(current.status === 'planned' && going === true);
      answer.parentElement.hidden = going == null;
    }
  };
  for (const event of items) {
    const key = scope + ':' + event.id;
    const pending = pendingRsvps.get(key) || pendingAtLoad.get(key);
    if (pending) pending.then(
      ({going, refreshed}) => updateAnswer(event, going, refreshed),
      error => { if (error === unavailableRsvp) updateAnswer(event, event.going, null); },
    );
  }
  if (!nextPage) acknowledgeSection('events', data.seen_cursor);
  showEvents();
  monthView.showMonth(state.myEventsCalendarMonth);
  const {begin, live, feedback} = bindEventPeriod(gen, list, more, pageFor, (section, page) => {
    items = page.items;
    nextPage = page.next_page;
    byScope = participantEventScopes(items, data.time_zone);
    state.myEventsScope = section;
    showEvents();
    if (!nextPage) acknowledgeSection('events', page.seen_cursor);
  });
  more.onclick = async () => {
    if (more.disabled) return;
    const seq = begin();
    const section = state.myEventsScope;
    const before = Math.min(visibleCount(), byScope[section].length);
    if (before === byScope[section].length && nextPage) {
      more.disabled = true;
      try {
        const page = await pageFor(section, nextPage);
        if (!live(seq)) return;
        const known = new Set(items.map(item => item.id));
        items.push(...page.items.filter(item => !known.has(item.id)));
        nextPage = page.next_page;
        byScope = participantEventScopes(items, data.time_zone);
        if (!nextPage) acknowledgeSection('events', page.seen_cursor);
      } catch (error) { if (live(seq)) fail(error, more); return; }
      finally { if (live(seq)) more.disabled = false; }
    }
    const addition = byScope[section].slice(before, before + PARTICIPANT_EVENT_PAGE_SIZE);
    limits[section] = before + PARTICIPANT_EVENT_PAGE_SIZE;
    showEvents();
    feedback.textContent = 'Показано ещё событий: ' + addition.length + '.';
    if (addition.length) list.querySelector('[data-my-event="' + addition[0].id + '"]')?.focus();
  };
  list.onclick = event => {
    const target = event.target.closest('[data-my-event]');
    if (!target) return;
    const found = items.find((e) => e.id === Number(target.dataset.myEvent));
    if (found) participantEventCard(found, updateAnswer);
  };

  bindCardActions(list, '[data-my-event]', row => {
    const event = items.find(item => item.id === Number(row.dataset.myEvent));
    if (!event) return;
    const actions = [];
    actions.push(['Показать в календаре', async () => {
      const month = new Date(event.date + 'T00:00:00');
      month.setDate(1);
      await monthView.showMonth(month);
      if (gen !== viewGen || screenScopeKey() !== scope) return;
      const day = calendar.querySelector('[data-cal-day="' + CSS.escape(event.date) + '"]');
      day?.focus({preventScroll:true});
      day?.scrollIntoView({block:'center', behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
    }]);
    if (navigator.clipboard?.writeText) actions.push(['Скопировать ссылку', () => copyCardLink('event', event.id)]);
    return {title:event.title, actions};
  });
  if (link && state.pendingEventLink === link && gen === viewGen) {
    const linked = detail.items.find(event => event.id === link.id);
    state.pendingEventLink = null;
    if (linked) participantEventCard(linked, updateAnswer);
    else toast('Событие недоступно');
  }
}

// Организатор — вузовская ячейка, если мероприятие её, иначе региональное
// отделение целиком (event.cell_id / event.region_name, см. api/routers/
// events.py::get_event и list_my_events).
function eventOrganizerLabel(event) {
  return event.cell_name || event.region_name || '—';
}

function eventContactRow(event) {
  const phone = String(event.responsible_phone || '').trim();
  const number = phone.replace(/[\s()-]/g, '');
  const telegram = String(event.responsible_telegram || '').trim();
  const handle = telegram.replace(/^@/, '');
  const contacts = [];
  if (phone) contacts.push(/^\+?\d{7,15}$/.test(number)
    ? '<a href="tel:' + number + '">' + esc(phone) + '</a>' : '<span>' + esc(phone) + '</span>');
  if (telegram) contacts.push(/^[a-zA-Z0-9_]{1,32}$/.test(handle)
    ? '<a href="https://t.me/' + handle + '" target="_blank" rel="noopener noreferrer">@' + esc(handle) + '</a>'
    : '<span>' + esc(telegram) + '</span>');
  return contacts.length ? '<div class="row"><div class="row__main">Контакты</div><div class="row__side event-contacts">' + contacts.join('') + '</div></div>' : '';
}

function participantEventCard(event, updateAnswer, back = closeModal) {
  const scope = screenScopeKey();
  const key = scope + ':' + event.id;
  const fromList = back === closeModal;
  const backLabel = fromList ? 'К списку событий' : 'К событиям дня';
  const dismiss = fromList ? () => {
    closeModal();
    if (screenScopeKey() !== scope || document.activeElement !== document.body) return;
    const target = document.querySelector('#myEventList [data-my-event="' + event.id + '"]') ||
      document.querySelector('#view [data-my-scope][aria-pressed="true"]');
    target?.focus({preventScroll:true});
  } : back;
  const detailsHtml = () => '<div class="card event-details">' +
    '<div class="row"><div class="row__main">Организатор</div><div class="row__side">' + esc(eventOrganizerLabel(event)) + '</div></div>' +
    (event.responsible_name ? '<div class="row"><div class="row__main">Ответственный</div><div class="row__side">' + esc(event.responsible_name) + '</div></div>' : '') +
    eventContactRow(event) + '</div>' +
    (event.description ? '<p class="agenda-description">' + esc(event.description) + '</p>' : '');

  modal(event.title,
    '<div id="participantEventTime">' + eventWhenWhere(event) + '</div>' +
    '<section class="event-rsvp event-rsvp--participant" aria-label="Участие в событии">' +
    '<p id="rsvpStatus" class="event-rsvp__status" role="status" tabindex="-1"></p>' +
    '<p id="rsvpPrevious" class="event-rsvp__note" hidden></p>' +
    '<div id="rsvpActions" class="event-rsvp__actions">' +
      '<button type="button" class="btn" id="rsvpYes">Записаться</button>' +
      '<button type="button" class="btn btn--ghost btn--small" id="rsvpOptions" aria-controls="rsvpOtherChoices" aria-expanded="false" hidden>Изменить ответ</button>' +
      '<div id="rsvpOtherChoices" class="btn-row event-rsvp__choices" role="group" aria-label="Другие ответы" hidden>' +
        '<button type="button" class="btn btn--ghost" id="rsvpNo">Не приду</button>' +
        '<button type="button" class="btn btn--ghost" id="rsvpCancel">Удалить ответ</button>' +
      '</div>' +
      '<button type="button" class="btn" id="rsvpVerify" hidden>Проверить ответ</button>' +
      '<button type="button" class="btn" id="rsvpRetry" hidden>Повторить отправку</button>' +
      '<button type="button" class="btn btn--ghost btn--small" id="rsvpKeep" hidden>Оставить как есть</button>' +
    '</div></section><div id="participantEventDetails">' + detailsHtml() + '</div>',
    () => {
      const dialog = document.getElementById('modal');
      const panel = dialog.querySelector('.event-rsvp');
      const status = panel.querySelector('#rsvpStatus');
      const previous = panel.querySelector('#rsvpPrevious');
      const actions = panel.querySelector('#rsvpActions');
      const controls = Object.fromEntries([...actions.querySelectorAll('button')].map(button => [button.id, button]));
      const {rsvpYes: yes, rsvpNo: no, rsvpCancel: cancel, rsvpOptions: options, rsvpVerify: verify,
        rsvpRetry: retry, rsvpKeep: keep} = controls;
      const other = panel.querySelector('#rsvpOtherChoices');
      const title = dialog.querySelector('#modalTitle');
      const whenWhere = dialog.querySelector('#participantEventTime');
      const details = dialog.querySelector('#participantEventDetails');
      const close = dialog.querySelector('#modalCloseX');
      close.setAttribute('aria-label', backLabel);
      close.title = backLabel;
      if (!fromList) eventBackButton(close, backLabel);
      const current = () => screenScopeKey() === scope && isCurrentDialog(dialog);
      let expanded = false;
      let cleared = false;

      function renderAnswer() {
        const recovery = rsvpRecoveries.get(key);
        const unavailable = unavailableEventSnapshots.has(event);
        const closed = event.status !== 'planned';
        const normal = !closed && !recovery && !unavailable;
        const unanswered = event.going == null;
        const answer = event.going === true ? 'Вы записаны' : event.going === false ? 'Вы не идёте' :
          cleared ? 'Отметка снята' : '';
        panel.dataset.eventStatus = unavailable ? 'unavailable' : event.status;
        panel.dataset.going = unavailable || closed ? 'null' : String(event.going);
        actions.hidden = unavailable || closed;
        if (unavailable) status.textContent = 'Мероприятие недоступно';
        else if (closed) status.textContent = event.status === 'cancelled' ? 'Мероприятие отменено' : (event.status_label || 'Мероприятие завершено');
        else if (recovery?.state === 'verify') status.textContent = 'Не удалось проверить ответ';
        else status.textContent = answer;
        previous.hidden = unavailable || !(closed || recovery?.state === 'retry');
        previous.textContent = closed ? (event.status === 'cancelled' ? 'Ваш ответ до отмены — ' : 'Последняя отметка — ') +
          (event.going === true ? 'иду' : event.going === false ? 'не иду' : 'без ответа') :
          recovery?.going === true ? 'Запись пока не подтверждена.' : recovery?.going === false ?
            'Отказ пока не подтверждён.' : 'Снятие отметки пока не подтверждено.';
        const yesGroup = event.going === false ? other : actions;
        if (yes.parentElement !== yesGroup) yesGroup.prepend(yes);
        yes.hidden = !normal || event.going === true || event.going === false && !expanded;
        if (unanswered && no.parentElement !== actions) actions.insertBefore(no, options);
        if (!unanswered && no.parentElement !== other) other.insertBefore(no, cancel);
        options.hidden = !normal || unanswered;
        options.setAttribute('aria-expanded', String(normal && expanded));
        other.hidden = !normal || !expanded;
        no.hidden = !normal || event.going === false;
        cancel.hidden = unanswered;
        verify.hidden = unavailable || closed || recovery?.state !== 'verify';
        retry.hidden = unavailable || closed || recovery?.state !== 'retry';
        keep.hidden = retry.hidden;
        whenWhere.hidden = unavailable;
        details.hidden = unavailable;
        if (unavailable) title.textContent = 'Событие недоступно';
      }

      async function observe(request, control, activity = 'Сохраняем ответ…') {
        const shouldFocus = document.activeElement === control;
        status.textContent = activity;
        if (shouldFocus) status.focus({preventScroll:true});
        actions.setAttribute('aria-busy', 'true');
        Object.values(controls).forEach(button => { button.disabled = true; });
        try {
          const result = await request;
          if (screenScopeKey() !== scope) return;
          updateAnswer(event, result.going, result.refreshed);
          if (result.refreshed) Object.assign(event, result.refreshed);
          if (result.refreshed && current()) {
            title.textContent = event.title;
            whenWhere.innerHTML = eventWhenWhere(event);
            details.innerHTML = detailsHtml();
          }
          cleared = result.cleared;
          if (current() && event.status === 'planned' && !rsvpRecoveries.has(key)) tactileFeedback('success');
        } catch (error) {
          if (current()) tactileFeedback('error');
          if (screenScopeKey() === scope && error === unavailableRsvp) {
            unavailableEventSnapshots.add(event);
            updateAnswer(event, event.going, null);
          }
        } finally {
          if (current()) {
            expanded = false;
            actions.removeAttribute('aria-busy');
            Object.values(controls).forEach(button => { button.disabled = false; });
            renderAnswer();
            if (shouldFocus && document.activeElement === status) {
              const next = [verify, retry].find(button => !button.hidden);
              next?.focus({preventScroll:true});
            }
          }
        }
      }

      async function reconcile(going) {
        let fresh;
        try {
          const result = await api('/events/mine?scope=all&event_id=' + event.id);
          fresh = result.items.find(item => item.id === event.id);
        } catch (error) {
          if ([401, 403, 404].includes(error.status)) {
            rsvpRecoveries.delete(key);
            throw unavailableRsvp;
          }
          rsvpRecoveries.set(key, {state:'verify', going});
          throw error;
        }
        if (!fresh) {
          rsvpRecoveries.delete(key);
          throw unavailableRsvp;
        }
        if (fresh.status === 'planned' && fresh.going !== going) {
          rsvpRecoveries.set(key, {state:'retry', going});
        } else {
          rsvpRecoveries.delete(key);
        }
        return {going:fresh.going, refreshed:fresh, cleared:going === null && fresh.going === null};
      }

      function submit(going, control, verifyOnly = false) {
        if (pendingRsvps.has(key)) return;
        const operation = verifyOnly ? reconcile(going) : api('/events/' + event.id + '/rsvp', {method:'PUT', body:{going}})
          .then(result => {
            rsvpRecoveries.delete(key);
            return {going:result.going, cleared:result.going === null};
          }, error => {
            if (screenScopeKey() !== scope) throw error;
            if (current()) status.textContent = 'Проверяем ответ…';
            return reconcile(going);
          });
        const request = operation.finally(() => pendingRsvps.delete(key));
        pendingRsvps.set(key, request);
        observe(request, control, verifyOnly ? 'Проверяем ответ…' : undefined);
      }

      options.onclick = () => {
        expanded = !expanded;
        renderAnswer();
      };
      yes.onclick = () => submit(true, yes);
      no.onclick = () => submit(false, no);
      cancel.onclick = () => submit(null, cancel);
      verify.onclick = () => {
        const recovery = rsvpRecoveries.get(key);
        if (recovery?.state === 'verify') submit(recovery.going, verify, true);
      };
      retry.onclick = () => {
        const recovery = rsvpRecoveries.get(key);
        if (recovery?.state === 'retry') submit(recovery.going, retry);
      };
      keep.onclick = () => {
        rsvpRecoveries.delete(key);
        renderAnswer();
        (yes.hidden ? options : yes).focus({preventScroll:true});
      };
      const pending = pendingRsvps.get(key);
      const recovery = rsvpRecoveries.get(key);
      if (!pending && recovery && (event.status !== 'planned' || event.going === recovery.going)) rsvpRecoveries.delete(key);
      renderAnswer();
      if (pending) observe(pending);
    }, dismiss);
}

const rsvpRecoveries = new Map();
const unavailableRsvp = Symbol('unavailable RSVP');
const unavailableEventSnapshots = new WeakSet();

function eventWhenWhere(event) {
  return '<div class="event-when-where"><div>' + tabIcon('myEvents') + '<span>' + dateRu(event.date) +
    (event.time ? ' · ' + esc(event.time) : ' · Время не указано') + '</span></div>' +
    (event.location ? '<div>' + tabIcon('pin') + '<span>' + esc(event.location) + '</span></div>' : '') + '</div>';
}

async function eventCard(eventId, onBack = closeModal) {
  const checkpoint = pendingUiCheckpoint();
  let event;
  try { event = await api('/events/' + eventId); }
  catch (error) { if (isUiCheckpointCurrent(checkpoint)) fail(error); return; }
  if (!isUiCheckpointCurrent(checkpoint)) return;
  showEventCard(event,onBack);
}
function showEventCard(event, onBack, attendanceMessage = '') {
  const editable = canEdit();
  const returnToEvent = () => showEventCard(event,onBack);

  const budgetBlock = event.planned_budget
    ? '<div class="row"><div class="row__main">План / факт</div><div class="row__side">' +
      money(event.planned_budget) + ' / ' + money(event.fact_expense || 0) +
      '<div class="row__sub">' + (event.budget_diff >= 0 ? 'остаток ' : 'перерасход ') + money(Math.abs(event.budget_diff)) + '</div>' +
      '</div></div>'
    : '';
  const tasksDone = event.tasks.filter(t => t.status === 'done' || t.status === 'cancelled').length;

  modal(event.title,
    eventWhenWhere(event) +
    (attendanceMessage ? '<p class="attendance-result" role="status">' + esc(attendanceMessage) + '</p>' : '') +
    '<div class="event-card-actions">' +
    (editable ? '<button class="btn btn--block" id="evAttendance">Отметить посещение</button>' : '') +
    (messengerOwner && event.region_id ? '<button type="button" class="btn btn--ghost" id="evRegionChat">' + tabIcon('messenger') + 'Чат региона</button>' : '') +
    '<button class="btn btn--ghost" id="evTasks">' + tabIcon('tasks') + '<span>Задачи' + (event.tasks.length ? ' (' + tasksDone + '/' + event.tasks.length + ')' : '') + '</span></button></div>' +
    '<div class="card event-details">' +
    '<div class="row"><div class="row__main">Статус</div><div class="row__side">' + esc(event.status_label) + '</div></div>' +
    '<div class="row"><div class="row__main">Организатор</div><div class="row__side">' + esc(eventOrganizerLabel(event)) + '</div></div>' +
    (event.responsible_name ? '<div class="row"><div class="row__main">Ответственный</div><div class="row__side">' + esc(event.responsible_name) + '</div></div>' : '') +
    eventContactRow(event) +
    (event.is_recurring ? '<div class="row"><div class="row__main">Повтор</div><div class="row__side">' + esc(event.recurrence_rule) + '</div></div>' : '') +
    budgetBlock +
    '<div class="row"><div class="row__main">Всего посетителей</div><div class="row__side">' + (event.total_attendees == null ? 'Не указано' : event.total_attendees) + '</div></div>' +
    '<div class="row"><div class="row__main">Отмечено членов отделения</div><div class="row__side">' + event.attended_member_ids.length + ' из ' + event.members.length + '</div></div>' +
    '</div>' +
    (event.description ? '<p class="agenda-description">' + esc(event.description) + '</p>' : '') +
    (editable ? '<div class="btn-row">' +
      '<button class="btn btn--ghost" id="evEdit">' + tabIcon('edit') + '<span>Изменить</span></button>' +
      '<button class="btn btn--danger" id="evDelete">' + tabIcon('trash') + 'Удалить</button></div>' : ''),
    () => {
      if (onBack !== closeModal) eventBackButton(document.getElementById('modalCloseX'), 'К событиям дня');
      const eventChat=document.getElementById('evRegionChat');
      if(eventChat)eventChat.onclick=()=>{closeModal(true);enterMessenger({kind:'region',context_id:Number(event.region_id)});};
      document.getElementById('evTasks').onclick = () => eventTasksModal(event, editable,returnToEvent).catch(fail);
      if (!editable) return;
      document.getElementById('evEdit').onclick = () => eventForm(event, null, returnToEvent).catch(fail);
      document.getElementById('evAttendance').onclick = () =>
        attendanceModal(event, returnToEvent, message => showEventCard(event, onBack, message));
      document.getElementById('evDelete').onclick = () => confirmAction({
        title: event.is_recurring ? 'Удалить серию событий?' : 'Удалить событие?',
        body: event.title, confirmLabel: event.is_recurring ? 'Удалить серию' : 'Удалить событие',
      }, async () => {
        const checkpoint = pendingUiCheckpoint();
        try {
          await api('/events/' + event.id + (event.is_recurring ? '?with_series=true' : ''), { method: 'DELETE' });
          if (isUiCheckpointCurrent(checkpoint)) renderTab();
        } catch (error) { fail(error); }
      });
    }, onBack);
  // If Back was pressed during a save, refresh only this still-open card.
  const pending = eventWrites.get(eventWriteKey(event));
  if (pending) {
    const dialog = document.getElementById('modal');
    const checkpoint = pendingUiCheckpoint();
    pending.then(() => {
      if (isCurrentDialog(dialog) && isUiCheckpointCurrent(checkpoint)) eventCard(event.id, onBack).catch(fail);
    }, () => {});
  }
}

// Подзадачи цели-мероприятия — своя дата и статус, несколько исполнителей
// на каждую. Мероприятие само закрывается, когда закрыта последняя
// подзадача (services/сервер — см. api/routers/event_tasks.py); руками
// закрыть мероприятие с открытыми подзадачами нельзя (api/routers/events.py).
async function eventTasksModal(event, editable, back) {
  const checkpoint = pendingUiCheckpoint();
  const data = await api('/events/' + event.id + '/tasks');
  if (!isUiCheckpointCurrent(checkpoint)) return;
  event.tasks = data.items;
  const reopen = () => eventTasksModal(event,editable,back).catch(fail);
  const statuses = [['planned', 'Новая'], ['in_progress', 'В работе'], ['done', 'Выполнена'], ['cancelled', 'Отменена']];

  // Выполненные и отменённые — в конец списка, чтобы наверху всегда было
  // видно, что ещё в работе (порядок внутри каждой группы не трогаем).
  const closed = t => t.status === 'done' || t.status === 'cancelled';
  const sorted = [...data.items].sort((a, b) => Number(closed(a)) - Number(closed(b)));

  const rows = sorted.length ? sorted.map(t =>
    '<div class="task-row"><div class="row">' +
    '<div class="row__main">' +
    '<div class="row__title">' + esc(t.title) + '</div>' +
    '<div class="row__sub">' + dateRu(t.due_date) +
    ' · ' + esc(t.assignee_name || 'без исполнителя') + '</div>' +
    '</div>' +
    (editable
      ? '<div class="row__side"><button class="btn-icon" data-task-edit="' + t.id + '" aria-label="Изменить">' + tabIcon('edit') + '</button>' +
        '<button type="button" class="btn-icon btn-icon--danger" data-task-delete="' + t.id + '" aria-label="Удалить">' +
        tabIcon('trash') + '</button></div>'
      : '<span class="badge">' + esc(t.status_label) + '</span>') +
    '</div>' +
    (editable
      ? '<select class="task-row__status" aria-label="Статус задачи «' + esc(t.title) + '»" data-task-status="' + t.id + '">' +
        statuses.map((s) => '<option value="' + s[0] + '"' + (t.status === s[0] ? ' selected' : '') + '>' + s[1] + '</option>').join('') +
        '</select>'
      : '') +
    '</div>'
  ).join('') : '<div class="empty">Задач пока нет</div>';

  modal('Задачи — ' + event.title,
    '<div class="card">' + rows + '</div>' +
    (editable ? '<button class="btn btn--block" id="etAdd">' + tabIcon('plus') + 'Добавить задачу</button>' : ''),
    () => {
      const originDialog = document.getElementById('modal');
      eventBackButton(originDialog.querySelector('#modalCloseX'), 'К событию');
      if (!editable) return;
      document.getElementById('etAdd').onclick = () => eventTaskForm(event, null, reopen);
      on('[data-task-status]', 'change', async (ev) => {
        const actionCheckpoint = pendingUiCheckpoint();
        const control = ev.currentTarget, taskId = Number(control.dataset.taskStatus);
        const previous = data.items.find(t => t.id === taskId).status;
        control.disabled = true;
        try {
          await api('/events/' + event.id + '/tasks/' + taskId, { method: 'PATCH', body: { status: control.value } });
          data.items.find(task => task.id === taskId).status = control.value;
          toast('Сохранено');
          if (!isCurrentDialog(originDialog) || !isUiCheckpointCurrent(actionCheckpoint)) return;
          await reopen();
        } catch (error) {
          if (isCurrentDialog(originDialog)) { control.value = previous; fail(error); }
        } finally { control.disabled = false; }
      });
      on('[data-task-edit]', 'click', (ev) => {
        const taskId = Number(ev.currentTarget.dataset.taskEdit);
        const task = data.items.find((t) => t.id === taskId);
        eventTaskForm(event, task, reopen);
      });
      on('[data-task-delete]', 'click', (ev) => {
        const taskId = Number(ev.currentTarget.dataset.taskDelete);
        confirmAction({title:'Удалить задачу?', body:'Задача будет удалена из события.', confirmLabel:'Удалить задачу'}, async () => {
          const actionCheckpoint = pendingUiCheckpoint();
          try {
            await api('/events/' + event.id + '/tasks/' + taskId, { method: 'DELETE' });
            if (!isUiCheckpointCurrent(actionCheckpoint)) return;
            await reopen();
          } catch (error) { fail(error); }
        });
      });
    }, back);
}

function eventTaskForm(event, task, back) {
  // Один исполнитель, он же ответственный: список с галочками заменён на
  // выбор одного человека — спрашивать иначе не с кого.
  const current = task ? task.assignee_member_id : null;
  modal(task ? 'Изменить задачу' : 'Новая задача',
    '<div class="field"><label>Название</label><input id="etTitle" value="' + esc(task ? task.title : '') + '" /></div>' +
    // Дату набирают руками, как везде в кабинете: календарь на телефоне
    // рисуется системным шрифтом и вылезал за край (см. applyDateMask).
    '<div class="field"><label>Срок</label><input id="etDate" placeholder="20.02.2026" inputmode="numeric" value="' +
    esc(isoToRuDate(task ? task.due_date : todayIsoLocal())) + '" /><input id="etDateCalendar" type="date" aria-label="Выбрать срок в календаре" value="' + esc(task ? task.due_date : todayIsoLocal()) + '" /></div>' +
    '<div class="field"><label>Исполнитель</label><select id="etAssignee">' +
    '<option value="">— не назначен</option>' +
    event.members.map((m) =>
      '<option value="' + m.id + '"' + (current === m.id ? ' selected' : '') + '>' +
      esc(m.full_name) + '</option>').join('') +
    '</select></div>' +
    '<div class="btn-row"><button class="btn" id="etSave">Сохранить</button>' +
    '<button class="btn btn--ghost" id="etCancel">Отмена</button></div>',
    () => {
      const originDialog = document.getElementById('modal');
      applyDateMask(document.getElementById('etDate'));
      syncDateInputs('etDate', 'etDateCalendar');
      document.getElementById('etCancel').onclick = back;
      submitOnce(document.getElementById('etSave'), 'Сохраняю…', async () => {
        const actionCheckpoint = pendingUiCheckpoint();
        const title = document.getElementById('etTitle').value.trim();
        if (title.length < 2) { toast('Введите название'); return; }
        const dueRaw = document.getElementById('etDate').value.trim();
        const dueDate = ruDateToIso(dueRaw);
        if (!dueDate) { toast('Укажите срок задачи — формат ДД.ММ.ГГГГ'); return; }
        const chosen = document.getElementById('etAssignee').value;
        const payload = {
          title: title,
          due_date: dueDate,
          assignee_member_id: chosen ? Number(chosen) : null,
        };
        try {
          if (task) await api('/events/' + event.id + '/tasks/' + task.id, { method: 'PATCH', body: payload });
          else await api('/events/' + event.id + '/tasks', { method: 'POST', body: payload });
          toast('Сохранено');
          if (!isCurrentDialog(originDialog) || !isUiCheckpointCurrent(actionCheckpoint)) return;
          await back();
        } catch (error) { fail(error); }
      });
    }, back);
}

function parseHeadcount(input) {
  const raw = input.value.trim();
  if (!raw) return null;
  if (!/^\d{1,7}$/.test(raw) || Number(raw) > 1000000) {
    const options = input.closest('details');
    if (options) options.open = true;
    fieldError(input.id, 'Введите целое число от 0 до 1 000 000');
    return undefined;
  }
  return Number(raw);
}

const eventWrites = new Map();
function eventWriteKey(event, day) {
  return [screenScopeKey(), event ? event.id : 'new-' + (day || '')].join(':');
}
function eventWritePending(key) {
  if (!eventWrites.has(key)) return false;
  toast('Сохранение ещё идёт. Дождитесь ответа.');
  return true;
}
async function saveEventChange(key, path, options, fields) {
  const request = api(path, options);
  eventWrites.set(key, request);
  fields.forEach(field => { field.disabled = true; });
  try { return await request; }
  finally {
    fields.forEach(field => { field.disabled = false; });
    eventWrites.delete(key);
  }
}

const attendanceDrafts = new Map();
function attendanceModal(event, back, saved, notice = '') {
  const key = eventWriteKey(event);
  if (eventWritePending(key)) return;
  const draft = attendanceDrafts.get(key);
  const confirmed = new Set(event.attended_member_ids);
  const declined = new Set(event.declined_member_ids);
  const previous = id => confirmed.has(id) ? true : declined.has(id) ? false : null;
  const checked = new Set(confirmed);
  const initialTotal = event.total_attendees ?? null;
  const conflicts = new Set();
  // Restore only edits. A draft can outlive both a roster change and a new RSVP.
  for (const change of draft?.changes || []) {
    const id = change.member_id;
    if (previous(id) !== change.previous && previous(id) !== change.attended) conflicts.add(id);
    else if (change.attended) checked.add(id);
    else checked.delete(id);
  }
  const totalConflict = draft?.total != null && draft.previousTotal !== initialTotal;
  const totalValue = !totalConflict && draft?.total != null ? draft.total : initialTotal;
  if (!notice && (conflicts.size || totalConflict)) notice = 'Данные изменились. Проверьте обновлённые поля.';
  modal('Участники · ' + event.title,
    (notice ? '<p class="row__sub" role="alert">' + esc(notice) + '</p>' :
      draft ? '<p class="row__sub" role="status">Черновик восстановлен</p>' : '') +
    '<div class="field"><label for="attTotal">Всего посетителей, включая гостей</label>' +
    '<input id="attTotal" type="text" inputmode="numeric" maxlength="7" placeholder="Например, 60" value="' +
    esc(totalValue ?? '') + '" /></div>' +
    (event.members.length ? '<div class="field tasks-search attendance-search">' + tabIcon('search') +
      '<input id="attSearch" type="search" aria-label="Поиск по ФИО" placeholder="Поиск по ФИО" aria-controls="attList"></div>' : '') +
    '<p id="attCount" class="row__sub" role="status"></p>' +
    '<div class="checklist" id="attList">' +
    event.members.map((member) =>
      '<label data-name="' + esc(member.full_name.toLocaleLowerCase('ru').replace(/ё/g,'е')) + '">' +
      '<input type="checkbox" value="' + member.id + '"' + (checked.has(member.id) ? ' checked' : '') + ' />' +
      '<span>' + esc(member.full_name) + ' <span class="badge">' + esc(member.status_label) + '</span>' +
      (conflicts.has(member.id) ? '<span class="row__sub"> · ' +
        (declined.has(member.id) ? 'Не идёт' : 'Ответ снят') + '</span>' : '') + '</span></label>').join('') +
    '</div>' +
    '<div class="btn-row"><button class="btn" id="attSave">Сохранить</button>' +
    '<button class="btn btn--ghost" id="attClose">К событию</button></div>',
    () => {
      const originDialog = document.getElementById('modal');
      const search = originDialog.querySelector('#attSearch');
      const roster = originDialog.querySelector('#attList');
      const labels = [...roster.querySelectorAll('label')];
      const summary = originDialog.querySelector('#attCount');
      const inputs = [...roster.querySelectorAll('input')];
      const count = originDialog.querySelector('#attTotal');
      const remember = () => {
        const changes = [];
        for (const field of inputs) {
          const id = Number(field.value);
          if (field.checked !== confirmed.has(id)) {
            changes.push({member_id:id, previous:previous(id), attended:field.checked});
          }
        }
        const total = count.value === String(initialTotal ?? '') ? undefined : count.value;
        if (changes.length || total != null) attendanceDrafts.set(key, {changes, total, previousTotal:initialTotal});
        else attendanceDrafts.delete(key);
      };
      if (draft) remember();
      const updateCount = () => {
        const selected = 'Отмечено ' + inputs.filter(field => field.checked).length + ' из ' + labels.length;
        summary.textContent = !labels.length ? 'В отделении пока нет участников' :
          roster.hidden ? 'Никого не нашли. ' + selected : selected;
      };
      if (search) {
        bindSearchClear(search, tabIcon('close'));
        search.oninput = () => {
          const words = search.value.toLocaleLowerCase('ru').replace(/ё/g,'е').split(/\s+/).filter(Boolean);
          for (const label of labels) label.hidden = !words.every(word => label.dataset.name.includes(word));
          roster.hidden = labels.every(label => label.hidden);
          roster.scrollTop = 0;
          updateCount();
        };
      }
      updateCount();
      count.oninput = remember;
      roster.onchange = () => { remember(); updateCount(); };
      document.getElementById('attClose').onclick = back;
      submitOnce(document.getElementById('attSave'), 'Сохраняю…', async () => {
        const actionCheckpoint = pendingUiCheckpoint();
        const total = parseHeadcount(count);
        if (total === undefined) return;
        remember();
        const submittedDraft = attendanceDrafts.get(key);
        const changes = submittedDraft?.changes || [];
        const body = changes.length ? {changes} : {};
        if (total !== initialTotal) {
          body.previous_total_attendees = initialTotal;
          body.total_attendees = total;
        }
        if (!Object.keys(body).length) {
          attendanceDrafts.delete(key);
          back();
          return;
        }
        const current = () => isCurrentDialog(originDialog) && isUiCheckpointCurrent(actionCheckpoint);
        try {
          const result = await saveEventChange(key, '/events/' + event.id + '/attendance',
            {method:'PUT', body}, [count, ...inputs]);
          if (attendanceDrafts.get(key) === submittedDraft) attendanceDrafts.delete(key);
          event.attended_member_ids = result.attended;
          event.declined_member_ids = result.declined_member_ids;
          event.total_attendees = result.total_attendees;
          if (!current()) return;
          const accepted = new Set(result.attended);
          const applied = changes.filter(item => accepted.has(item.member_id) === item.attended).length;
          tactileFeedback('success');
          saved(applied < changes.length
            ? 'Сохранено отметок — ' + applied + ' из ' + changes.length
            : 'Посещаемость сохранена');
        } catch (error) {
          if (!current()) return;
          if (error.status !== 409) return fail(error, originDialog.querySelector('#attSave'));
          try {
            const fresh = await saveEventChange(key, '/events/' + event.id, {cache:'no-store'}, [count, ...inputs]);
            if (!current()) return;
            Object.assign(event, fresh);
            attendanceModal(event, back, saved, 'Данные изменились. Проверьте отметки и число посетителей.');
          } catch (refreshError) {
            if (current()) fail(refreshError, originDialog.querySelector('#attSave'));
          }
        }
      });
    }, back);
}

// Keep interrupted forms within this session and their original authority scope.
const eventDrafts = new Map();
function refreshEventListAfterClose(generation) {
  if (generation !== viewGen || !['events','dashboard'].includes(state.tab)) return;
  if (document.querySelector('.modal-backdrop:not(.modal-backdrop--closing)')) {
    onModalClose(() => queueMicrotask(() => refreshEventListAfterClose(generation)));
  } else renderTab();
}

async function eventForm(event, prefillDate, back = closeModal) {
  const draftKey = eventWriteKey(event, prefillDate);
  if (eventWritePending(draftKey)) return;
  const checkpoint = pendingUiCheckpoint();
  let members, cellsData;
  try {
    [members,cellsData] = await Promise.all([memberOptions(state.regionId, () => isUiCheckpointCurrent(checkpoint)),
      state.me.role !== 'cell_leader' ? api('/cells?region_id=' + state.regionId) : {items:[]}]);
  } catch (error) { if (isUiCheckpointCurrent(checkpoint)) fail(error); return; }
  if (!isUiCheckpointCurrent(checkpoint)) return;
  const statuses = [['planned', 'Запланировано'], ['done', 'Проведено'], ['cancelled', 'Отменено']];
  const rules = [['', 'Без повтора'], ['weekly', 'Еженедельно'], ['biweekly', 'Раз в две недели'], ['monthly', 'Ежемесячно']];
  const restored = eventDrafts.get(draftKey);
  const region = state.me.regions?.find(item => item.id === state.regionId);
  const regionLabel = [region?.name, state.me.cell?.name].filter(Boolean).join(' · ');

  modal(event ? 'Изменить мероприятие' : 'Новое мероприятие',
    (regionLabel ? '<p class="row__sub event-form-region">' + esc(regionLabel) + '</p>' : '') +
    (restored ? '<div class="event-draft" role="status">Черновик восстановлен <button type="button" class="btn btn--ghost btn--small" id="evDiscardDraft">Удалить черновик</button></div>' : '') +
    '<div class="field"><label>Название</label><input id="evTitle" maxlength="128" value="' + esc(event ? event.title : '') + '" /></div>' +
    '<div class="field"><label>Дата</label><input id="evDate" type="date" value="' + esc(event ? event.date : (prefillDate || todayIsoLocal())) + '" /></div>' +
    '<div class="field"><label>Время</label><input id="evTime" type="time" value="' + esc(event && event.time ? event.time : '') + '" /></div>' +
    '<div class="field"><label for="evLocation">Место</label><input id="evLocation" maxlength="256" value="' + esc(event && event.location || '') + '" /></div>' +
    '<div class="field"><label for="evDescription">Описание</label><textarea id="evDescription" maxlength="4000">' + esc(event ? event.description || '' : '') + '</textarea></div>' +
    '<details class="event-options"><summary>Дополнительные параметры</summary>' +
    '<div class="field"' + (event ? '' : ' hidden') + '><label for="evTotal">Всего посетителей, включая гостей</label>' +
    '<input id="evTotal" inputmode="numeric" maxlength="7" placeholder="Заполните после мероприятия" value="' +
    esc(event && event.total_attendees != null ? event.total_attendees : '') + '" /></div>' +
    (cellsData.items.length ? '<div class="field"><label>Вузовская ячейка</label><select id="evCell"><option value="">— Регионально-городское —</option>' +
      cellsData.items.map((c) => '<option value="' + c.id + '"' + (event && event.cell_id === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>').join('') +
      '</select></div>' : '') +
    '<div class="field"' + (event ? '' : ' hidden') + '><label>Статус</label><select id="evStatus">' +
    statuses.map((s) => '<option value="' + s[0] + '"' + (event && event.status === s[0] ? ' selected' : '') + '>' + s[1] + '</option>').join('') + '</select></div>' +
    '<div class="field"><label>Ответственный</label><select id="evResponsible"><option value="">—</option>' +
    members.items.map((m) => '<option value="' + m.id + '"' + (event && event.responsible_member_id === m.id ? ' selected' : '') + '>' + esc(m.full_name) + '</option>').join('') +
    '</select></div>' +
    '<div class="field"><label>Планируемый бюджет, ₽</label><input id="evBudget" inputmode="decimal" value="' +
    (event && event.planned_budget != null ? (event.planned_budget / 100) : '') + '" /></div>' +
    '<div class="field"><label>Повтор</label><select id="evRule">' +
    rules.map((r) => '<option value="' + r[0] + '"' + (event && event.recurrence_rule === r[0] ? ' selected' : '') + '>' + r[1] + '</option>').join('') + '</select></div>' +
    '<div class="field" id="evUntilField"><label>Повторять до</label><input id="evUntil" type="date" value="' + esc(event ? event.recurrence_until || '' : '') + '" /></div>' +
    '</details>' +
    '<div class="btn-row"><button class="btn" id="evSave">Сохранить</button>' +
    '<button class="btn btn--ghost" id="evCancel">Отмена</button></div>',
    () => {
      const ruleSelect = document.getElementById('evRule');
      const formDialog = document.getElementById('modal'), formGeneration = viewGen;
      const fields = Array.from(formDialog.querySelectorAll('input,select,textarea'));
      const initial = Object.fromEntries(fields.map(field => [field.id,field.value]));
      const draft = restored || {values:initial, fingerprint:'', submissionKey:null};
      const controls = formDialog.querySelector('.event-options');
      let saved = false;
      fields.forEach(field => {
        if (Object.prototype.hasOwnProperty.call(draft.values,field.id)) field.value = draft.values[field.id];
      });
      controls.open = Boolean(draft.expanded);
      const preserveDraft = () => {
        if (saved) return;
        draft.values = Object.fromEntries(fields.map(field => [field.id,field.value]));
        draft.expanded = controls.open;
        if (JSON.stringify(draft.values) === JSON.stringify(initial)) {
          if (eventDrafts.get(draftKey) === draft) eventDrafts.delete(draftKey);
        } else {
          eventDrafts.set(draftKey,draft);
        }
      };
      fields.forEach(field => { field.addEventListener('input',preserveDraft); field.addEventListener('change',preserveDraft); });
      controls.addEventListener('toggle',preserveDraft);
      modalCleanups.push(preserveDraft);
      const discardDraft = document.getElementById('evDiscardDraft');
      if (discardDraft) discardDraft.onclick = () => {
        saved = true;
        eventDrafts.delete(draftKey);
        closeModal(true);
        eventForm(event,prefillDate,back).catch(fail);
      };
      const untilField = document.getElementById('evUntilField');
      const syncUntilVisibility = () => { untilField.style.display = ruleSelect.value ? '' : 'none'; };
      syncUntilVisibility();
      ruleSelect.addEventListener('change', syncUntilVisibility);
      document.getElementById('evCancel').onclick = back;
      submitOnce(document.getElementById('evSave'), 'Сохраняю…', async () => {
        const title = document.getElementById('evTitle').value.trim();
        if (title.length < 2) { fieldError('evTitle','Введите название'); return; }
        const description = document.getElementById('evDescription').value.trim();
        if (!description) { fieldError('evDescription','Введите описание'); return; }
        const budgetField = document.getElementById('evBudget');
        const budgetRaw = budgetField.value.trim();
        let plannedBudget = null;
        try { if (budgetRaw) plannedBudget = parseRubles(budgetRaw, true); }
        catch (error) { controls.open = true; fieldError('evBudget',error.message); return; }
        budgetField.removeAttribute('aria-invalid');
        const total = parseHeadcount(document.getElementById('evTotal'));
        if (total === undefined) return;
        const rule = document.getElementById('evRule').value;
        const responsible = document.getElementById('evResponsible').value;
        const evCellEl = document.getElementById('evCell');
        const payload = {
          title: title,
          date: document.getElementById('evDate').value,
          time: document.getElementById('evTime').value || null,
          location: document.getElementById('evLocation').value.trim() || null,
          description: description,
          responsible_member_id: responsible ? Number(responsible) : null,
          cell_id: evCellEl ? (evCellEl.value ? Number(evCellEl.value) : null) : undefined,
          status: document.getElementById('evStatus').value,
          planned_budget: plannedBudget,
          total_attendees: event && total === (event.total_attendees ?? null) ? undefined : total,
          is_recurring: Boolean(rule),
          recurrence_rule: rule || null,
          recurrence_until: rule ? document.getElementById('evUntil').value || null : null,
        };
        try {
          const body = event ? payload : Object.assign({region_id:state.regionId},payload);
          const fingerprint = JSON.stringify(body);
          if (fingerprint !== draft.fingerprint) { draft.fingerprint = fingerprint; draft.submissionKey = idempotencyKey(); }
          const headers = {'Idempotency-Key':draft.submissionKey};
          preserveDraft();
          await saveEventChange(draftKey, event ? '/events/' + event.id : '/events',
            {method:event ? 'PATCH' : 'POST', headers, body}, discardDraft ? [...fields,discardDraft] : fields);
          saved = true;
          if (eventDrafts.get(draftKey) === draft) eventDrafts.delete(draftKey);
          if (!isCurrentDialog(formDialog) || formGeneration !== viewGen) {
            refreshEventListAfterClose(formGeneration);
            return;
          }
          closeModal();
          toast('Сохранено');
          if (['events','dashboard'].includes(state.tab)) renderTab();
        } catch (error) {
          if (isCurrentDialog(formDialog) && formGeneration === viewGen) fail(error, formDialog.querySelector('#evSave'));
        }
      });
    }, back);
}

export {
  eventCard, eventForm, renderEvents, renderParticipantEvents,
  todayIsoLocal
};

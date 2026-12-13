import { bindCardActions, copyCardLink } from '../ui/card-actions.js';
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
  applyDateMask, canEdit, compactAction, dateRu, esc, fail, fieldError, isoToRuDate, money, parseRubles,
  ruDateToIso,
  toast
} from "../ui/format.js";
import {
  on, screenScopeKey, setView, startRender,
  viewGen
} from "../core/navigation.js";
import {
  closeModal, confirmAction, isCurrentDialog, isUiCheckpointCurrent, modal, modalCleanups,
  onModalClose, pendingUiCheckpoint,
  submitOnce
} from "../ui/dialogs.js";
import {
  syncDateInputs
} from "./cells.js";
import {
  taskCard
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

function calendarGridHtml(events, monthDate) {
  const year = monthDate.getFullYear();
  const month = monthDate.getMonth();
  const startOffset = (new Date(year, month, 1).getDay() + 6) % 7; // понедельник = 0
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const prevMonthDays = new Date(year, month, 0).getDate();

  // В клетке видны и мероприятия, и сроки задач: человек смотрит в календарь,
  // чтобы понять, что его ждёт, а срок задачи ждёт его не меньше встречи.
  // Различаются цветом точки, разбираются по строкам в окне дня.
  const eventsByDate = {};
  events.forEach((e) => { (eventsByDate[e.date] = eventsByDate[e.date] || []).push(e); });

  const cells = [];
  for (let i = startOffset - 1; i >= 0; i--) cells.push({ day: prevMonthDays - i, m: month - 1, outside: true });
  for (let d = 1; d <= daysInMonth; d++) cells.push({ day: d, m: month, outside: false });
  let nextDay = 1;
  while (cells.length % 7 !== 0) cells.push({ day: nextDay++, m: month + 1, outside: true });

  const todayIso = todayIsoLocal();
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
    const dots = dayEvents.length
      ? '<span class="calendar__day-dots" aria-hidden="true">' + dayEvents.slice(0, 4).map((item) =>
          '<span class="calendar__dot' + (item.kind === 'task' ? ' calendar__dot--task' : '') + '"></span>').join('') +
        '</span>'
      : '';
    const fullDate = new Date(year, cell.m, cell.day).toLocaleDateString('ru-RU', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    });
    const taskCount = dayEvents.filter(item => item.kind === 'task').length;
    const label = fullDate.replace(/\.$/, '') + (iso === todayIso ? ', сегодня' : '') +
      '. Мероприятий: ' + (dayEvents.length - taskCount) + '. Сроков задач: ' + taskCount + '.';
    return '<button type="button" class="' + classes.join(' ') + '" data-cal-day="' + iso + '"' +
      ' aria-label="' + esc(label) + '" tabindex="' + (iso === initialDay ? '0' : '-1') + '"' +
      (iso === todayIso ? ' aria-current="date"' : '') + '>' +
      '<span class="calendar__day-num" aria-hidden="true">' + cell.day + '</span>' + dots + '</button>';
  }).join('');

  return '<div class="calendar__nav"><button type="button" data-cal-nav="-1" aria-label="Предыдущий месяц">' + tabIcon('chevron') + '</button>' +
    '<div class="calendar__nav-title">' + esc(monthLabel.charAt(0).toUpperCase() + monthLabel.slice(1)) + '</div>' +
    '<button type="button" data-cal-nav="1" aria-label="Следующий месяц">' + tabIcon('chevron') + '</button></div>' +
    '<div class="calendar__grid" role="group" aria-label="' + esc(monthLabel) + '. Выбор даты стрелками, Home и End.">' +
    weekdays.map((w) => '<div class="calendar__weekday" aria-hidden="true">' + w + '</div>').join('') + dayCells + '</div>';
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

// Сроки задач для календаря. Выполненные и отменённые не показываем —
// календарь про то, что впереди, а не про то, что уже позади.
//
// Ящиков два, и берём мы их по-разному. В личном кабинете — только
// входящие: там человек получает работу, и «поставленные мной» оттуда
// убраны. В кабинете управления — ещё и поставленные им самим: руководитель
// смотрит в календарь именно затем, чтобы увидеть, что и когда должны сдать
// его люди. Раньше календарь везде показывал одни входящие, и у того, кто
// задачи только раздаёт, он был пуст — сроков нет, хотя задачи есть.
async function taskDeadlines(withOutbox) {
  const boxes = withOutbox ? ['outbox'] : ['inbox'];
  try {
    const results = await Promise.all(boxes.map((box) => api('/tasks?box=' + box + (withOutbox ? '&cabinet=management&region_id=' + state.regionId : '&personal=true'))));
    const seen = new Set();
    const items = [];
    results.forEach((data, i) => {
      const mine = boxes[i] === 'outbox';
      data.items.forEach((t) => {
        if (!t.deadline) return;
        if (t.effective_status === 'done' || t.effective_status === 'cancelled') return;
        if (seen.has(t.id)) return; // задачу самому себе иначе покажем дважды
        seen.add(t.id);
        items.push({
          id: t.id,
          kind: 'task',
          task: t,
          date: t.deadline,
          title: t.title,
          // У поставленной задачи важно, с кого спрос, — иначе в списке дня
          // висит название без адресата.
          status_label: (mine && t.to_name ? t.to_name + ' · ' : '') + t.status_label,
        });
      });
    });
    return items;
  } catch (error) {
    return []; // календарь без сроков лучше, чем календарь без календаря
  }
}

// handlers: { onDayClick(iso, dayEvents), onMonthChange(monthDate) }
function renderCalendarGrid(container, events, monthDate, handlers) {
  container.innerHTML = calendarGridHtml(events, monthDate);
  bindCalendarKeyboard(container);
  on('[data-cal-nav]', 'click', (event) => {
    const next = new Date(monthDate.getFullYear(), monthDate.getMonth() + Number(event.currentTarget.dataset.calNav), 1);
    if (handlers.onMonthChange) handlers.onMonthChange(next);
    renderCalendarGrid(container, events, next, handlers);
    // The month redraw replaces the pressed button; preserve keyboard focus.
    container.querySelector('[data-cal-nav="' + event.currentTarget.dataset.calNav + '"]').focus({preventScroll:true});
  }, container);
  on('[data-cal-day]', 'click', (event) => {
    const iso = event.currentTarget.dataset.calDay;
    const dayEvents = events.filter((e) => e.date === iso);
    handlers.onDayClick(iso, dayEvents);
  }, container);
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
    taskCard(item.task, returnToRow(selector), updated => {
      item.status_label = updated.status_label;
      const label = document.querySelector('#participantAgenda ' + selector + ' [data-agenda-task-status]');
      if (label) label.textContent = 'Срок задачи · ' + item.status_label;
    });
  }
  function openEvent(button) {
    const id = Number(button.dataset.agendaEvent);
    const back = returnToRow('[data-agenda-event="' + id + '"]');
    closeModal();
    options.onOpen(id, back);
  }
  const managerRows = () => dayEvents.length ? dayEvents.map(item => item.kind === 'task' ? agendaTaskRow(item) :
    '<button type="button" class="row row--clickable agenda-event" data-agenda-event="' + item.id + '">' +
    '<span class="row__main">' + eventRowTitle(item) +
    '<span class="row__sub">' + esc([item.time, item.location, item.status_label].filter(Boolean).join(' · ')) +
    '</span></span>' + tabIcon('chevron') + '</button>').join('') :
    '<div class="empty">Ничего не назначено</div>';
  const dismiss = options.restoreDayFocus ? () => {
    closeModal();
    options.restoreDayFocus();
  } : undefined;

  modal(dateRu(iso),
    '<div class="card card--rows"' + (options.showRsvp ? ' id="participantAgenda" data-agenda-date="' + esc(iso) + '"' : '') + '>' +
    (options.showRsvp ? participantDayRows(dayEvents) : managerRows()) + '</div>' +
    (options.canCreate ? '<button class="btn btn--block" id="agendaAdd" title="Создать на этот день">' +
      compactAction('Создать на этот день', tabIcon('plus'), 'Создать событие') + '</button>' : ''),
    () => {
      if (options.showRsvp) {
        const agenda = document.getElementById('participantAgenda');
        agenda.onclick = event => {
          const button = event.target.closest('button[data-agenda-task],button[data-agenda-event]');
          if (!button || !agenda.contains(button)) return;
          if (button.hasAttribute('data-agenda-task')) openTask(button);
          else openEvent(button);
        };
      } else {
        const dialog = document.getElementById('modal');
        on('[data-agenda-task]', 'click', event => openTask(event.currentTarget), dialog);
        on('[data-agenda-event]', 'click', event => openEvent(event.currentTarget), dialog);
      }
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

async function renderEvents(gen) {
  if (needRegion(gen)) return;
  if (!state.calendarMonth) state.calendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  if (!state.eventsScope) state.eventsScope = 'upcoming';

  // Календарь и список показываем вместе, а не по переключателю: в клетке
  // видна только точка, а дату, время и статус — перенесено, отменено —
  // показывает список. Прежний переключатель «Календарь / Список» стал не
  // нужен, его место заняли рамки списка.
  const eventsPath = '/events?region_id=' + state.regionId + '&scope=';
  const calendarRequest = api(eventsPath + 'all');
  const listRequest = state.eventsScope === 'all' ? calendarRequest : api(eventsPath + state.eventsScope);
  const [calendarData, listData, deadlines] = await Promise.all([calendarRequest, listRequest, taskDeadlines(true)]);
  const calendarItems = calendarData.items.concat(deadlines);
  const focusedScope = focusedControlSelector(view(), ['data-scope']);

  setView(
    (canEdit() ? '<div class="btn-row management-actions"><button type="button" class="btn" id="addEvent" title="Создать мероприятие">' +
      compactAction('Создать мероприятие', tabIcon('plus'), 'Создать') + '</button></div>' : '') +
    '<div class="agenda-layout agenda-layout--manager"><div class="card" id="calRoot"></div>' +
    '<div class="agenda-list"><div class="chips management-status-filters agenda-period" data-glass-segments="event-period" role="group" aria-label="Период мероприятий">' +
    eventPeriods.map((s2) =>
      '<button class="chip' + (state.eventsScope === s2[0] ? ' chip--active' : '') +
      '" aria-pressed="' + (state.eventsScope === s2[0]) + '" data-scope="' + s2[0] + '">' + s2[1] + '</button>').join('') +
    '</div>' +
    '<div class="card card--rows">' + renderEventRows(listData.items) + '</div></div></div>'
  , gen);

  if (canEdit()) document.getElementById('addEvent').onclick = () => eventForm(null).catch(fail);
  renderCalendarGrid(document.getElementById('calRoot'), calendarItems, state.calendarMonth, {
    onMonthChange: (next) => { state.calendarMonth = next; },
    onDayClick: (iso, dayEvents) => dayAgendaModal(iso, dayEvents, {
      canCreate: canEdit(),
      onOpen: (id, returnToDay) => eventCard(id, returnToDay).catch(fail),
      onCreate: (day, back) => eventForm(null, day, back).catch(fail),
    }),
  });
  acknowledgeSection('events', calendarData.seen_cursor, state.regionId);
  if (focusedScope) view().querySelector(focusedScope)?.focus({preventScroll:true});
  view().querySelectorAll('[data-scope]').forEach(button => {
    button.onclick = () => {
      state.eventsScope = button.dataset.scope;
      startRender(renderEvents);
    };
  });
  on('[data-event]', 'click', (event) => eventCard(Number(event.currentTarget.dataset.event)).catch(fail), view());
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

function participantEventScopes(items, timeZone) {
  const now = new Date();
  let today = isoFromYMD(now.getFullYear(), now.getMonth(), now.getDate());
  let time = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  if (timeZone) {
    try {
      const clock = new Intl.DateTimeFormat('en-GB', {
        timeZone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
      });
      const parts = Object.fromEntries(clock.formatToParts(now).map(({type, value}) => [type, value]));
      today = parts.year + '-' + parts.month + '-' + parts.day;
      time = parts.hour + ':' + parts.minute;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  const upcoming = [], past = [], changes = [];
  for (const event of items) {
    if (event.date < today ||
        (event.date === today && event.status === 'planned' && event.time && event.time < time)) {
      past.push(event);
    } else if (event.status === 'planned') upcoming.push(event);
    else changes.push(event);
  }
  const newestFirst = (left, right) => compareParticipantSchedule(right, left);
  return {upcoming:upcoming.sort(compareParticipantSchedule), changes:changes.sort(compareParticipantSchedule),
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

function participantEventRows(items, section, changes) {
  if (!items.length && !changes.length) return '<div class="empty" role="status">' + ({
    upcoming:'Пока нет предстоящих мероприятий', past:'Прошедших мероприятий пока нет', all:'Мероприятий пока нет',
  })[section] + '</div>';
  return items.map(item => participantEventRow(item)).join('') +
    participantEventGroup('Изменения', 'changes', changes.map(item => participantEventRow(item)).join(''));
}

async function renderParticipantEvents(gen) {
  if (!state.myEventsCalendarMonth) {
    state.myEventsCalendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  }
  if (!state.myEventsScope) state.myEventsScope = 'upcoming';
  const scope = screenScopeKey();
  const pendingAtLoad = new Map(pendingRsvps);
  const eventsRequest = api('/events/mine?scope=all');
  const deadlinesRequest = taskDeadlines();
  const data = await eventsRequest;
  let items = data.items;
  let byScope = participantEventScopes(items, data.time_zone);
  const limits = participantEventLimits.get(scope) || {};
  participantEventLimits.set(scope, limits);
  const visibleCount = () => limits[state.myEventsScope] ?? PARTICIPANT_EVENT_FIRST_PAGE;

  setView(
    '<div class="agenda-layout"><div class="agenda-list">' +
    '<div class="chips agenda-period" data-glass-segments="event-period" role="group" aria-label="Период мероприятий">' +
    eventPeriods.map((v) =>
      '<button class="chip' + (state.myEventsScope === v[0] ? ' chip--active' : '') +
      '" aria-pressed="' + (state.myEventsScope === v[0]) + '" data-my-scope="' + v[0] + '">' + v[1] + '</button>').join('') +
    '</div>' +
    '<div class="card card--rows" id="myEventList"></div>' +
    '<button class="btn btn--ghost" id="myEventsMore" aria-controls="myEventList" hidden></button>' +
    '<p class="sr-only" id="myEventsListFeedback" role="status"></p></div>' +
    '<div class="card" id="calRootMine" aria-busy="true">' +
    '<div class="screen-loading" role="status">Загружаем календарь…</div></div></div>'
  , gen);

  const calendar = document.getElementById('calRootMine');
  const list = document.getElementById('myEventList');
  const more = document.getElementById('myEventsMore');
  const feedback = document.getElementById('myEventsListFeedback');
  let deadlines = [];
  const entriesForDay = iso => items.concat(deadlines).filter(item => item.date === iso);
  let drawCalendar;
  function showEvents() {
    const section = state.myEventsScope;
    const sectionItems = byScope[section];
    list.innerHTML = participantEventRows(sectionItems.slice(0,visibleCount()), section, section === 'upcoming' ? byScope.changes : []);
    const remaining = sectionItems.length - visibleCount();
    more.hidden = remaining <= 0;
    if (remaining > 0) {
      const next = Math.min(remaining, PARTICIPANT_EVENT_PAGE_SIZE);
      const noun = {one:'событие', few:'события'}[eventCount.select(next)] || 'событий';
      more.textContent = 'Ещё ' + next + ' ' + noun;
    }
  }
  const updateAnswer = (event, going, refreshed) => {
    const current = items.find(item => item.id === event.id);
    if (!current) return;
    const previousDate = current.date;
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
    if (scheduleChanged) {
      const scrollTop = window.scrollY;
      const focusedRow = focusedControlSelector(list, ['data-my-event']);
      const moreHadFocus = document.activeElement === more;
      const redrawCalendar = removed || current.date !== previousDate;
      const focusedDay = redrawCalendar ? focusedControlSelector(calendar, ['data-cal-day','data-cal-nav']) : null;
      byScope = participantEventScopes(items, data.time_zone);
      showEvents();
      if (redrawCalendar) drawCalendar?.();
      if (focusedRow || (moreHadFocus && more.hidden)) {
        const target = (focusedRow && list.querySelector(focusedRow)) || view().querySelector('[data-my-scope][aria-pressed="true"]');
        target?.focus({preventScroll:true});
      }
      if (focusedDay) (calendar.querySelector(focusedDay) || calendar.querySelector('[data-cal-day][tabindex="0"]'))?.focus({preventScroll:true});
      if (window.scrollY !== scrollTop) window.scrollTo({top:scrollTop, behavior:'instant'});
      const agenda = document.getElementById('participantAgenda');
      const dialog = agenda?.closest('.modal');
      const agendaDate = agenda?.dataset.agendaDate;
      if ((agendaDate === previousDate || agendaDate === current.date) && isCurrentDialog(dialog)) {
        const focused = focusedControlSelector(agenda, ['data-agenda-event','data-agenda-task']);
        const agendaScroll = dialog.scrollTop;
        agenda.innerHTML = participantDayRows(entriesForDay(agendaDate));
        dialog.scrollTop = agendaScroll;
        if (focused) (agenda.querySelector(focused) || dialog.querySelector('#modalCloseX'))?.focus({preventScroll:true});
      }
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
  acknowledgeSection('events', data.seen_cursor);
  showEvents();
  more.onclick = () => {
    const section = state.myEventsScope;
    const before = visibleCount();
    const sectionItems = byScope[section];
    const addition = sectionItems.slice(before, before + PARTICIPANT_EVENT_PAGE_SIZE);
    if (!addition.length) return;
    limits[section] = before + PARTICIPANT_EVENT_PAGE_SIZE;
    showEvents();
    feedback.textContent = 'Показано ещё событий: ' + addition.length + '.';
    list.querySelector('[data-my-event="' + addition[0].id + '"]')?.focus();
  };
  const scopeButtons = view().querySelectorAll('[data-my-scope]');
  scopeButtons.forEach(button => {
    button.onclick = () => {
      const section = button.dataset.myScope;
      if (state.myEventsScope === section) return;
      state.myEventsScope = section;
      scopeButtons.forEach(option => {
        const selected = option === button;
        option.classList.toggle('chip--active', selected);
        option.setAttribute('aria-pressed', String(selected));
      });
      feedback.textContent = '';
      showEvents();
    };
  });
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
    if (drawCalendar) actions.push(['Показать в календаре', () => {
      const month = new Date(event.date + 'T00:00:00');
      month.setDate(1);
      state.myEventsCalendarMonth = month;
      drawCalendar();
      const day = calendar.querySelector('[data-cal-day="' + CSS.escape(event.date) + '"]');
      day?.focus({preventScroll:true});
      day?.scrollIntoView({block:'center', behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
    }]);
    if (navigator.clipboard?.writeText) actions.push(['Скопировать ссылку', () => copyCardLink('event', event.id)]);
    return {title:event.title, actions};
  });
  if (state.pendingEventLink?.scope === scope && gen === viewGen) {
    const linked = items.find(event => event.id === state.pendingEventLink.id);
    state.pendingEventLink = null;
    if (linked) participantEventCard(linked, updateAnswer);
    else toast('Событие недоступно');
  }

  // Встречи доступны, пока календарь ждёт дополнительные сроки задач.
  deadlines = await deadlinesRequest;
  if (gen !== viewGen || screenScopeKey() !== scope || !calendar.isConnected) return;
  drawCalendar = () => renderCalendarGrid(calendar, items.concat(deadlines), state.myEventsCalendarMonth, {
    onMonthChange: (next) => { state.myEventsCalendarMonth = next; },
    onDayClick: (iso, dayEvents) => dayAgendaModal(iso, dayEvents, {
      canCreate: false,
      showRsvp: true,
      readDayEvents: () => entriesForDay(iso),
      restoreDayFocus: () => {
        const active = document.activeElement;
        if (screenScopeKey() !== scope || !calendar.isConnected ||
            (active !== document.body && !active?.closest('.modal-backdrop--closing'))) return;
        const fallback = calendar.querySelector('[data-cal-day][tabindex="0"]');
        (calendar.querySelector('[data-cal-day="' + CSS.escape(iso) + '"]') || fallback)?.focus({preventScroll:true});
      },
      onOpen: (id, returnToDay) => {
        const event = items.find(item => item.date === iso && item.id === id);
        if (event) participantEventCard(event, updateAnswer, returnToDay);
      },
    }),
  });
  drawCalendar();
  calendar.removeAttribute('aria-busy');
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
      '<button type="button" class="btn btn--ghost btn--small" id="rsvpOptions" aria-label="Другой ответ" title="Другой ответ" aria-controls="rsvpOtherChoices" aria-expanded="false">' +
        tabIcon('more') + '<span hidden>Изменить ответ</span></button>' +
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
      const optionsIcon = options.querySelector('svg');
      const optionsText = options.querySelector('span');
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
        options.hidden = !normal;
        const optionsLabel = unanswered ? 'Другой ответ' : 'Изменить ответ';
        options.classList.toggle('event-rsvp__options--icon', unanswered);
        options.setAttribute('aria-label', optionsLabel);
        options.title = optionsLabel;
        optionsIcon.toggleAttribute('hidden', !unanswered);
        optionsText.hidden = unanswered;
        options.setAttribute('aria-expanded', String(normal && expanded));
        other.hidden = !normal || !expanded;
        no.hidden = event.going === false;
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
function showEventCard(event, onBack) {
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
      document.getElementById('evAttendance').onclick = () => attendanceModal(event,returnToEvent);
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

function parseHeadcount(value) {
  const raw = value.trim();
  if (!raw) return null;
  if (!/^\d{1,7}$/.test(raw) || Number(raw) > 1000000) {
    toast('Введите целое число посетителей от 0 до 1 000 000');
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
function attendanceModal(event,back) {
  const key = eventWriteKey(event);
  if (eventWritePending(key)) return;
  const draft = attendanceDrafts.get(key);
  const checked = new Set(draft?.ids || event.attended_member_ids);
  modal('Участники · ' + event.title,
    (draft ? '<p class="row__sub" role="status">Черновик восстановлен</p>' : '') +
    '<div class="field"><label for="attTotal">Всего посетителей, включая гостей</label>' +
    '<input id="attTotal" type="text" inputmode="numeric" maxlength="7" placeholder="Например, 60" value="' +
    esc(draft?.total ?? event.total_attendees ?? '') + '" />' +
    '<p class="row__sub">Общее число людей на мероприятии. Членов отделения отметьте отдельно ниже.</p></div>' +
    '<div class="field"><input id="attSearch" aria-label="Поиск по ФИО" placeholder="Поиск по ФИО" /></div>' +
    '<div class="checklist" id="attList">' +
    event.members.map((member) =>
      '<label data-name="' + esc(member.full_name.toLocaleLowerCase('ru').replace(/ё/g,'е')) + '">' +
      '<input type="checkbox" value="' + member.id + '"' + (checked.has(member.id) ? ' checked' : '') + ' />' +
      '<span>' + esc(member.full_name) + ' <span class="badge">' + esc(member.status_label) + '</span></span></label>').join('') +
    '</div>' +
    '<div class="btn-row"><button class="btn" id="attSave">Сохранить</button>' +
    '<button class="btn btn--ghost" id="attClose">К событию</button></div>',
    () => {
      const originDialog = document.getElementById('modal');
      const search = document.getElementById('attSearch');
      search.addEventListener('input', () => {
        const needle = search.value.trim().toLocaleLowerCase('ru').replace(/ё/g,'е');
        document.querySelectorAll('#attList label').forEach((label) => {
          label.style.display = !needle || label.dataset.name.indexOf(needle) !== -1 ? 'flex' : 'none';
        });
      });
      const idsNow = () => Array.from(originDialog.querySelectorAll('#attList input:checked'), el => Number(el.value));
      const count = originDialog.querySelector('#attTotal');
      const remember = () => attendanceDrafts.set(key, {ids:idsNow(),total:count.value});
      count.oninput = remember;
      originDialog.querySelector('#attList').onchange = remember;
      document.getElementById('attClose').onclick = back;
      submitOnce(document.getElementById('attSave'), 'Сохраняю…', async () => {
        const actionCheckpoint = pendingUiCheckpoint();
        const ids = idsNow();
        const submittedDraft = attendanceDrafts.get(key);
        const total = parseHeadcount(document.getElementById('attTotal').value);
        if (total === undefined) return;
        try {
          const result = await saveEventChange(key, '/events/' + event.id + '/attendance',
            {method:'PUT', body:{member_ids:ids, total_attendees:total}}, [count, ...originDialog.querySelectorAll('#attList input')]);
          if (attendanceDrafts.get(key) === submittedDraft) attendanceDrafts.delete(key);
          event.attended_member_ids = result.attended;
          event.total_attendees = total;
          if (!isCurrentDialog(originDialog) || !isUiCheckpointCurrent(actionCheckpoint)) return;
          toast('Отмечено: ' + result.attended.length);
          await back();
        } catch (error) {
          if (isCurrentDialog(originDialog) && isUiCheckpointCurrent(actionCheckpoint)) fail(error, originDialog.querySelector('#attSave'));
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
    [members,cellsData] = await Promise.all([api('/members?region_id=' + state.regionId),
      state.me.role !== 'cell_leader' ? api('/cells?region_id=' + state.regionId) : {items:[]}]);
  } catch (error) { if (isUiCheckpointCurrent(checkpoint)) fail(error); return; }
  if (!isUiCheckpointCurrent(checkpoint)) return;
  const statuses = [['planned', 'Запланировано'], ['done', 'Проведено'], ['cancelled', 'Отменено']];
  const rules = [['', 'Без повтора'], ['weekly', 'Еженедельно'], ['biweekly', 'Раз в две недели'], ['monthly', 'Ежемесячно']];
  const restored = eventDrafts.get(draftKey);

  modal(event ? 'Изменить мероприятие' : 'Новое мероприятие',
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
        const total = parseHeadcount(document.getElementById('evTotal').value);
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
          total_attendees: total,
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

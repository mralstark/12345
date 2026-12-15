/* Application entry. Feature modules share the authenticated cabinet and its navigation lifecycle. */
import './platform/connection.js';
import {
  tg,
  vkMini
} from "./platform/host.js";
import {
  finishStartup,
  showIntroGreeting
} from "./platform/bridge.js";
import {
  api
} from "./core/http.js";
import {
  bindSearchClear, canEdit, compactAction, esc, fail, meHasRole,
  toast
} from "./ui/format.js";
import { createGlassSlider, moveGlassSlider } from "./ui/glass-slider.js";
import { checkGlassPress } from "./ui/glass-press.js";
import { sampleTransition } from "./platform/experience.js";
import "./ui/glass-optics.js";
import {
  cabinetSections, displayedScreenKey, finishPageTransition,
  loadScreenModule, motionPreference, on, pageTransition, pendingSectionAction, rememberSectionAction,
  requestNavigation, screenKey, screenScopeKey, setView, showPageLoading, startRender,
  viewGen
} from "./core/navigation.js";
import {
  closeModal, confirmAction, modal, onModalClose, pushBackLayer,
  submitOnce
} from "./ui/dialogs.js";
import { rememberReportOrigin } from "./core/report-navigation.js";
import {
  profileDraftKey, rememberProfileDraft,
  renderProfile
} from "./features/profile.js";
import {
  articleUI, openLinkedPost, refreshMedia, rememberNewsPhotoSize, renderHome, renderNews,
  renewVisibleMedia
} from "./features/feed.js";


// Load infrequent screens only on entry; a slow import cannot reopen a screen the user left.
function deferredScreen(load, name) {
  return async (generation, ...args) => {
    const feature = await loadScreenModule(load);
    if (generation === viewGen) return feature[name](generation, ...args);
  };
}
const management = () => import('./features/management.js');
const academy = () => import('./features/academy.js');
const finance = () => import('./features/finance.js');
const events = () => import('./features/events.js');
const reports = () => import('./features/reports.js');
const regions = () => import('./features/regions.js');
const people = () => import('./features/people.js');
const renderFinance = deferredScreen(finance, 'renderFinance');
const renderFunding = deferredScreen(finance, 'renderFunding');
const renderEvents = deferredScreen(events, 'renderEvents');
const renderParticipantEvents = deferredScreen(events, 'renderParticipantEvents');
const renderCells = deferredScreen(() => import('./features/cells.js'), 'renderCells');
const renderTasks = deferredScreen(() => import('./features/tasks.js'), 'renderTasks');
const renderAnalytics = deferredScreen(reports, 'renderAnalytics');
const renderReports = deferredScreen(reports, 'renderReports');
const renderApplicationsTab = deferredScreen(regions, 'renderApplicationsTab');
const renderRegionsTab = deferredScreen(regions, 'renderRegionsTab');
const renderBureau = deferredScreen(people, 'renderBureau');
const renderPersonPage = deferredScreen(people, 'renderPersonPage');
const renderAcademy = deferredScreen(academy, 'renderAcademy');
const renderBallManagement = deferredScreen(academy, 'renderBallManagement');
const renderDashboard = deferredScreen(management, 'renderDashboard');
const renderMembers = deferredScreen(management, 'renderMembers');
const renderUniversities = deferredScreen(management, 'renderUniversities');
const renderAcademyManage = deferredScreen(management, 'renderAcademyManage');
const renderDocuments = deferredScreen(() => import('./features/documents.js'), 'renderDocuments');
const renderShop = deferredScreen(() => import('./features/shop.js'), 'renderShop');
const renderRegisterView = deferredScreen(() => import('./features/registration.js'), 'renderRegisterView');

let messengerScreen = null, messengerLink = null, messengerOwner = null, messengerUnread = 0;
const messengerDraftKey = 'academist.messages.v1';
let summaryTimer=null, summaryWake=null, summaryController=null;
const state = {
  me: null,
  regionId: null,
  tab: 'dashboard',
  financePeriod: { kind: 'month', offset: 0 },
  analyticsPeriod: { kind: 'month', offset: 0 },
  eventsScope: 'upcoming',
  calendarMonth: null,
  myEventsCalendarMonth: null,
  profileEdit: false,
  personId: null,
  personBackTab: null,
  membersFilters: Object.create(null),
  tasksBox: 'inbox',
  tasksContext: null,
  tasksViews: {},
  lobbyBranch: null,
  shopTab: null,
  shopFilter: null,
};

function view() { return document.getElementById('view'); }

// --- Навигация ------------------------------------------------------------

// Federal/coordinator/superuser видят организацию не через одну общую
// «управленческую» вкладку, а через три раздельных кабинета (иначе
// организационные инструменты — аналитика, новости, регионы — мешаются
// с данными одного конкретного региона в одном и том же списке вкладок):
//   personal — «Личная информация»/«Новости», как и у всех;
//   own      — их собственный кабинет: аналитика по всем регионам,
//              новости, управление регионами, свои задачи —
//              ничего из этого не привязано к одному региону;
//   region   — конкретный регион (выбранный в селекторе) в режиме
//              просмотра: сводка/состав/финансы/... того региона.
// У руководителя региона и руководителя ячейки такого разделения нет —
// у них всего один регион и он же их единственный кабинет, поведение не
// меняется (просто государство `region` для них — единственное).
function hasOwnCabinet() {
  return Boolean(state.me) && (meHasRole('federal') || meHasRole('coordinator') || meHasRole('superuser'));
}

function hasManagement() {
  return hasOwnCabinet() || Boolean(state.me?.regions?.length);
}

function isCorporant() {
  return state.me?.personal_status === 'activist';
}

function tabsConfig() {
  const sections = availableCabinetSections();
  // Keep the Academy reachable when new cabinet layouts are added.
  if (state.me?.ball?.can_view_course && !sections.some(item => item.id === 'character')) {
    sections.push({id:'character', label:'Академия'});
  }
  if (state.me?.messenger_enabled) {
    sections.splice(1, 0, { id:'messenger', label:'Чаты', badge: state.me.impersonated_by ? 0 : messengerUnread });
  }
  return sections;
}

function availableCabinetSections() {
  if (state.cabinetMode === 'personal') {
    // The profile is a personal route and an account action in Sections.
    return [
      { id: 'home', label: 'Новости', badge: (state.me.counters || {}).news },
      { id: 'tasks', label: 'Задачи', badge: (state.me && state.me.counters || {}).new_tasks },
      { id: 'myEvents', label: 'События', badge: (state.me.counters || {}).personal_events },
      { id: 'character', label: 'Академия' },
      { id: 'profile', label: 'Профиль' },
    ];
  }

  const counters = (state.me && state.me.counters) || {};

  if (state.cabinetMode === 'own') {
    const items = [
      { id: 'analytics', label: 'Аналитика' },
      { id: 'tasks', label: 'Задачи', badge: counters.management_tasks },
      { id: 'news', label: 'Новости', badge: counters.news },
      { id: 'regions', label: 'Регионы' },
    ];
    // Подтверждение анкет в Mini App — пока только у superuser, обкатываем
    // интерфейс перед тем, как отдавать его federal (см.
    // api/routers/applications.py); в боте подтверждение по-прежнему
    // доступно federal через кнопку «📝 Подтверждения».
    if (state.me && state.me.is_supervisor) {
      items.push({ id: 'applications', label: 'Заявки', badge: counters.pending_applications });
    }
    if (state.me.funding_enabled) items.push({ id: 'funding', label: 'Финансирование' });
    items.push({ id: 'reports', label: 'Отчёты' });
    items.push({ id: 'bureau', label: 'Состав бюро' });
    items.push({ id: 'character', label: 'Академия' });
    if (state.me.ball && state.me.ball.can_manage) items.push({ id: 'ballManage', label: 'Участники бала' });
    return items;
  }

  // cabinetMode === 'region' — конкретный регион: свой (у leader/cell_leader)
  // или просматриваемый (у federal/coordinator/superuser).
  // Порядок здесь — это и порядок в нижней панели: первые четыре занимают
  // её места, остальные уходят в «Ещё» (см. renderTabs). Поэтому впереди
  // стоит ежедневная работа и то, у чего есть счётчик непрочитанного, а
  // финансы, ячейки, документы и отчёты — то, что открывают периодически.
  const items = [
    { id: 'dashboard', label: 'Сводка' },
    { id: 'members', label: 'Состав', badge: ((counters.regions || {})[state.regionId] || {}).new_purchases },
    { id: 'events', label: 'События', badge: ((counters.regions || {})[state.regionId] || {}).events },
  ];
  // У federal/coordinator/superuser задачи — в их собственном кабинете
  // (cabinetMode 'own'), не здесь, где они бы мешались с данными
  // просматриваемого региона. У leader/cell_leader отдельного «своего»
  // кабинета нет — задачи остаются прямо тут же, как и раньше.
  if (!hasOwnCabinet()) {
    items.splice(1, 0, { id: 'tasks', label: 'Задачи', badge: counters.management_tasks });
    if (state.me && state.me.role === 'leader') {
      items.push({ id: 'applications', label: 'Заявки', badge: counters.pending_applications });
    }
  }
  items.push({ id: 'character', label: 'Академия' });
  items.push({ id: 'finance', label: 'Финансы' });
  // Руководитель ячейки работает через эти же вкладки — сервер сам сужает
  // их до его ячейки (см. utils/access.actor_cell). Отдельная вкладка нужна
  // только тем, кто ячейками управляет: руководителю региона и выше.
  if (state.me && state.me.role !== 'cell_leader') {
    items.push({ id: 'cells', label: 'Вузовские ячейки' });
  }
  // University catalogue remains available to registration and profile APIs.
  // Its standalone management tab is hidden by product decision.
  if (state.me && !state.me.cell) items.push({ id: 'documents', label: 'Документы' });
  // Отчёты — по региону/ячейке в целом, руководителю ячейки не нужны
  // (у него нет полномочий за пределами своей ячейки).
  if (state.me && state.me.role !== 'cell_leader') {
    items.push({ id: 'reports', label: 'Отчёты' });
  }
  // «Новости»: руководителю региона и ячейки публиковать больше негде,
  // а у federal/coordinator для этого есть свой кабинет.
  if (!hasOwnCabinet()) {
    items.push({ id: 'news', label: 'Новости', badge: counters.news });
  }
  if (state.me.ball && state.me.ball.can_manage) items.push({ id: 'ballManage', label: 'Участники бала' });
  return items;
}

// Иконки нижней панели. Рисуем контуром (stroke), одним стилем и на сетке
// 24×24 — так они одинаково читаются и перекрашиваются вместе с текстом
// через currentColor, в отличие от эмодзи.
const TAB_ICON_PATHS = {
  personal: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z"/>',
  work: '<rect x="2.5" y="7" width="19" height="14" rx="3"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12c5 2 13 2 18 0M12 12v3"/>',
  bell: '<path d="M5 10a7 7 0 0 1 14 0c0 3 1 5 2 6.5H3C4 15 5 13 5 10ZM9.5 20a3 3 0 0 0 5 0"/>',
  chat: '<path d="M20 11.5a8.6 8.6 0 0 1-9 8.2 11 11 0 0 1-3.8-.7l-4.1 1.1 1.2-3.7A7.8 7.8 0 0 1 3 12c0-4.6 3.8-8.3 8.5-8.3s8.5 3.3 8.5 7.8Z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  upload: '<path d="M12 16V3m-5 5 5-5 5 5M4 15v6h16v-6"/>',
  edit: '<path d="m16 3 5 5M4 20l4-1L20 7a2.1 2.1 0 0 0-3-3L5 16z"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  arrowLeft: '<path d="m10 5-7 7 7 7M3 12h18"/>',
  arrowRight: '<path d="m14 5 7 7-7 7M3 12h18"/>',
  logout: '<path d="M11 4H5v16h6m4-12 4 4-4 4m-6-4h10"/>',
  pin: '<path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
  key: '<circle cx="7.5" cy="7.5" r="4.5"/><path d="m10.7 10.7 9 9m-5.5-5.5 2-2m.7 4.7 2-2"/>',
  link: '<path d="M10 13a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.5 1.5M14 11a4 4 0 0 0-5.7 0l-3 3a4 4 0 1 0 5.7 5.7l1.5-1.5"/>',
  repeat: '<path d="M20 6v5h-5m5 0a8 8 0 1 0-2 7"/>',
  switchCabinet: '<path d="M3 7h17m-4-4 4 4-4 4M21 17H4m4-4-4 4 4 4"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  book: '<path d="M3 4c4-1 6 0 9 2 3-2 5-3 9-2v15c-4-1-6 0-9 2-3-2-5-3-9-2zM12 6v15"/>',
  filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  trash: '<path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/>',
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V20h13V9.5"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  shield: '<path d="M12 3l7 3v6c0 4.4-3 7.8-7 9-4-1.2-7-4.6-7-9V6z"/>',
  bag: '<path d="M5 8h14l-1 12H6z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
  person: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.6 3.1-6.5 7-6.5s7 2.9 7 6.5"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  dashboard: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  academy: '<path d="m2 9 10-5 10 5-10 5-10-5Zm4 2v5c3.4 3 8.6 3 12 0v-5m4-2v6"/>',
  university: '<path d="m3 8 9-5 9 5H3zm2 2v7m5-7v7m4-7v7m5-7v7M3 20h18"/>',
  people: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M16 5.5a3 3 0 0 1 0 5.8"/><path d="M17.5 14.2c2 .8 3.5 2.7 3.5 5.3"/>',
  wallet: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/><circle cx="17" cy="14.5" r="1"/>',
  transfer: '<path d="M3 8h16m-4-4 4 4-4 4M21 16H5m4-4-4 4 4 4"/>',
  checks: '<path d="M9 5h9M9 12h9M9 19h9"/><path d="M4 5.5l1.2 1.2L7.5 4"/><path d="M4 12.5l1.2 1.2L7.5 11"/><path d="M4 19.5l1.2 1.2L7.5 18"/>',
  building: '<path d="M4 20V9l8-5 8 5v11"/><path d="M9 20v-6h6v6"/>',
  doc: '<path d="M6 3h7l5 5v13H6z"/><path d="M13 3v5h5"/>',
  download: '<path d="M12 3v12"/><path d="M8 11l4 4 4-4"/><path d="M4 20h16"/>',
  news: '<path d="M4 5h13v14H4z"/><path d="M17 9h3v8a2 2 0 0 1-3 1.7"/><path d="M7 9h7M7 13h7M7 16h4"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.5 3.8 5.6 3.8 9S14.5 18.5 12 21c-2.5-2.5-3.8-5.6-3.8-9S9.5 5.5 12 3z"/>',
  inbox: '<path d="M4 13h4l1.5 3h5L16 13h4"/><path d="M4 13 6.5 5h11L20 13v6H4z"/>',
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  star: '<path d="M12 3l2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6L7.1 18.2l.9-5.5-4-3.9L9.6 8z"/>',
  ball: '<path d="M9 17V6l11-2v11M9 10l11-2"/><ellipse cx="6" cy="17.5" rx="3" ry="2.5"/><ellipse cx="17" cy="15.5" rx="3" ry="2.5"/>',
  vocabulary: '<path d="M3 19 9 5l6 14M5 14h8M17 7h4m-4 5h4m-3 5h3"/>',
};

const TAB_ICONS = {
  personal: 'personal', work: 'work',
  messenger: 'chat', bell: 'bell',
  ballManage: 'people',
  home: 'news',
  dashboard: 'dashboard',
  members: 'people',
  events: 'calendar',
  myEvents: 'calendar',
  finance: 'wallet',
  cells: 'building',
  universities: 'university',
  documents: 'doc',
  vocabulary: 'vocabulary',
  tasks: 'checks',
  reports: 'download',
  funding: 'transfer',
  people: 'people',
  analytics: 'chart',
  regions: 'globe',
  applications: 'inbox',
  bureau: 'star',
  star: 'star',
  ball: 'ball',
  practice: 'checks',
  news: 'news',
  character: 'book',
  academyManage: 'shield',
  shop: 'bag',
  profile: 'person',
  plus: 'plus', upload: 'upload', edit: 'edit', search: 'search', arrowLeft: 'arrowLeft', chevron: 'chevron',
  book: 'book', download: 'download', filter: 'filter', close: 'close', trash: 'trash', more: 'more',
  arrowRight: 'arrowRight', key: 'key', link: 'link', academy: 'academy',
  repeat: 'repeat', switchCabinet: 'switchCabinet', check: 'check', logout: 'logout', pin: 'pin',
};

function tabIcon(id) {
  const paths = TAB_ICON_PATHS[TAB_ICONS[id] || 'more'] || TAB_ICON_PATHS.more;
  return '<svg class="tab__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
}

// В личном кабинете оставляем место для Академии, в рабочем — для портфеля.
function navigationCapacity() {
  if (state.cabinetMode === 'personal' && (!isCorporant() || hasManagement())) {
    return state.me?.messenger_enabled ? 6 : 5;
  }
  if (state.cabinetMode !== 'personal' && hasManagement()) return 6;
  return innerWidth < 320 ? 3 : 5;
}

const dock = document.getElementById('tabs');
const notificationCount = new Intl.PluralRules('ru');
const dockMarker = createGlassSlider('tabs__marker');
dock.appendChild(dockMarker);

function syncDockLayout() {
  const capacity = navigationCapacity();
  document.documentElement.classList.toggle('large-navigation', capacity === 3);
  if (dock.dataset.capacity && Number(dock.dataset.capacity) !== capacity && state.me) {
    renderTabs();
    return;
  }
  document.documentElement.style.setProperty('--dock-height', dock.getBoundingClientRect().height + 'px');
  const active = dock.querySelector('.tab--active');
  if (checkGlassPress(dockMarker)) return;
  moveGlassSlider(dockMarker, active, active?.dataset.tab || active?.id, active?.querySelector('.tab__icon'));
}

if (window.ResizeObserver) new ResizeObserver(syncDockLayout).observe(dock, {box:'border-box'});
document.fonts?.ready.then(syncDockLayout);
window.addEventListener('resize', syncDockLayout, {passive:true});

function updateDockButton(button, next) {
  for (const name of ['class','aria-label','title','aria-current','aria-describedby']) {
    const value = next.getAttribute(name);
    if (value === null) button.removeAttribute(name);
    else if (button.getAttribute(name) !== value) button.setAttribute(name, value);
  }
  for (const selector of ['.tab__badge','.tab__dot','.sr-only']) {
    const current = button.querySelector(selector);
    const replacement = next.querySelector(selector);
    if (!replacement) current?.remove();
    else if (!current) button.append(replacement);
    else if (current.textContent !== replacement.textContent) {
      current.textContent = replacement.textContent;
      if (selector === '.tab__badge' && !motionPreference.matches && !document.hidden) {
        current.animate?.([{scale:'.86',opacity:.68},{scale:'1',opacity:1}], {duration:320,easing:'ease-out'});
      }
    }
  }
}

function currentDockSection() {
  // В личном кабинете лента новостей — не отдельный пункт панели, а экран,
  // куда уходят с «Главной». Подсвечиваем её, чтобы панель не выглядела
  // так, будто человек нигде.
  let activeId = state.cabinetMode === 'personal' && state.tab === 'news' ? 'home' : state.tab;
  if (state.tab === 'funding' && state.cabinetMode === 'region') activeId = 'finance';
  if (state.tab === 'shop' && state.cabinetMode === 'personal') activeId = 'profile';
  // Страница человека — не вкладка: подсвечиваем ту, с которой на неё ушли.
  if (state.tab === 'person') activeId = state.personBackTab || 'home';
  return activeId;
}

function renderTabs() {
  syncMessengerIdentity();
  const sections = tabsConfig();
  const items = sections.filter(({id}) => id !== 'profile');
  const activeId = currentDockSection();
  const capacity = navigationCapacity();
  const managed = hasManagement();
  const work = managed && state.cabinetMode !== 'personal';
  const slots = capacity - (work ? 2 : 1);
  const visible = items.slice(0, slots);
  const hidden = items.slice(slots);

  let html = visible.map((item) => {
    const label = esc(item.label);
    const active = activeId === item.id;
    const badgeId = 'tab-badge-' + item.id;
    const count = esc(String(item.badge));
    const capped = Number(item.badge) > 99;
    const badgeText = capped ? '99+' : count;
    const form = notificationCount.select(Number(item.badge));
    const alerts = {one:'новое уведомление', few:'новых уведомления'}[form] || 'новых уведомлений';
    const accessibleName = item.badge ? label + ' ' + badgeText + (capped ? '' : ' ' + alerts) : label;
    return '<button type="button" class="tab' + (active ? ' tab--active' : '') + '" data-tab="' + item.id + '"' +
      ' aria-label="' + accessibleName + '" title="' + label + '"' + (active ? ' aria-current="page"' : '') +
      (capped ? ' aria-describedby="' + badgeId + '"' : '') + '>' + tabIcon(item.id) +
      (item.badge ? ' <span class="tab__badge" aria-hidden="true">' + badgeText + '</span>' : '') +
      (capped ? '<span class="sr-only" id="' + badgeId + '">Всего новых: ' + count + '</span>' : '') + '</button>';
  }).join('');

  const activeInside = !visible.some(item => item.id === activeId) && sections.find(item => item.id === activeId);
  const hiddenAlerts = hidden.some(item => item.badge);
  function menuButton(id, title, icon, active, alerts) {
    const name = active ? title + '. Открыт раздел «' + esc(active.label) + '»' : title;
    return '<button type="button" class="tab' + (active ? ' tab--active' : '') + '" id="' + id + '" aria-haspopup="dialog"' +
      ' aria-label="' + name + '" title="' + title + '"' + (active ? ' aria-current="page"' : '') +
      (alerts ? ' aria-describedby="' + id + '-badge"' : '') + '>' + tabIcon(icon) +
      (alerts ? '<span class="tab__dot" aria-hidden="true"></span>' +
        '<span class="sr-only" id="' + id + '-badge">Есть новые уведомления</span>' : '') + '</button>';
  }
  if (work) html += menuButton('tabWork', 'Управление', 'work', activeInside, hiddenAlerts);
  html += menuButton('tabMore', 'Разделы', 'more', !work && activeInside,
    (!work && hiddenAlerts) || otherCabinetAlerts(cabinetItems()) > 0);

  const tabs = document.getElementById('tabs');
  const focusedControl = tabs.contains(document.activeElement) ? document.activeElement : null;
  const focusedTab = focusedControl && focusedControl.dataset.tab;
  const focusedMenu = focusedControl && focusedControl.id;
  const incoming = document.createElement('template');
  incoming.innerHTML = html;
  const mounted = [...tabs.querySelectorAll('button.tab')];
  const desired = [...incoming.content.children];
  const sameLayout = mounted.length === desired.length && mounted.every((button, index) =>
    button.dataset.tab === desired[index].dataset.tab && button.id === desired[index].id);
  // A counter refresh can arrive during a touch. Keep its target and icon
  // mounted unless the actual list of destinations changes.
  if (sameLayout) {
    mounted.forEach((button, index) => updateDockButton(button, desired[index]));
  } else {
    mounted.forEach(button => button.remove());
    tabs.prepend(incoming.content);
    on('[data-tab]', 'click', (event) => {
      goSection(event.currentTarget.dataset.tab, true);
    }, tabs);
  }
  tabs.dataset.capacity = capacity;
  syncDockLayout();
  const more = tabs.querySelector('#tabMore');
  more.onclick = () => managed ? accountSheet() : moreSheet(items, hidden);
  const tools = tabs.querySelector('#tabWork');
  if (tools) tools.onclick = () => moreSheet(items, hidden);
  // Overflow changes with text size. Keep focus in the dock when a button moves to «Разделы».
  if (!sameLayout && (focusedMenu || focusedTab)) {
    const sameTab = focusedTab && tabs.querySelector('[data-tab="' + focusedTab + '"]');
    const replacement = sameTab || (focusedMenu === 'tabWork' && tools) || more;
    replacement?.focus({preventScroll:true});
  }
}

const sectionHelp = {
  messenger: 'Переписка, личные сообщения, группы и обсуждения задач',
  dashboard: 'Состав, деньги и ближайшие события региона', analytics: 'Сравнить показатели доступных регионов',
  members: 'Найти участника, изменить сведения и статус', events: 'Создать мероприятие и отметить участников',
  finance: 'Деньги, доходы и расходы региона', funding: 'Деньги, планы по месяцам, выдачи и остаток финансирования',
  reports: 'Скачать отчёт по региону, ячейкам или финансированию', cells: 'Руководители, состав и статус вузовских ячеек',
  applications: 'Заявка, одобрить вступление', tasks: 'Задача, поручить, выполнить, проверить результат',
  bureau: 'назначить должность должности закрепить регион', regions: 'Открыть отделение и управлять назначениями',
  ballManage: 'Пригласить на бал, отозвать приглашение, участники',
  character: 'Библиотека, словарь и вокабуляр', documents: 'Загрузить и скачать документы региона',
  news: 'Лента, публикации и черновики', profile: 'Личные сведения и настройки', home: 'Новости и события',
  myEvents: 'Мероприятия, в которых можно участвовать', shop: 'Товары и заказы'
};
function goSection(id, scrollOnReselect = false) {
  requestNavigation(() => {
    // The permanent Tasks destination exits the one-off arrivals queue.
    // Links from the home shortcut, messenger and reports retain their intent.
    if (scrollOnReselect && id === 'tasks' && state.taskQueue) {
      state.taskQueue = null;
      state.tasksRequestedBox = null;
      if (state.tab === id) { renderTab(); return; }
    }
    if (state.tab === id) {
      if (scrollOnReselect && displayedScreenKey === screenKey() && window.scrollY > 0) {
        window.scrollTo({top:0, behavior:motionPreference.matches ? 'instant' : 'smooth'});
      }
      return;
    }
    if (id === 'reports') rememberReportOrigin(state.tab);
    sampleTransition();
    state.tab = id; renderTabs(); renderTab();
  }, scrollOnReselect);
}
function menuTail(badge) {
  return '<span class="more-list__tail">' +
    (badge ? '<span class="more-list__badge" aria-hidden="true">' + (Number(badge) > 99 ? '99+' : esc(badge)) + '</span>' +
      '<span class="sr-only">Новых: ' + esc(badge) + '</span>' : tabIcon('chevron')) + '</span>';
}
function accountRow(action, label, icon, suffix = menuTail(), attrs = '') {
  return '<button type="button" class="more-list__item" data-account-action="' + action + '" ' + attrs + '>' +
    icon + '<span class="more-list__label" title="' + esc(label) + '">' + esc(label) + '</span>' + suffix + '</button>';
}

function accountSheet() {
  const cabinets = cabinetItems();
  const personal = cabinets.find(c => c.kind === 'personal');
  const management = cabinets.filter(c => c.kind !== 'personal');
  const inWork = state.cabinetMode !== 'personal';
  const inProfile = !inWork && ['profile','shop'].includes(state.tab);
  const current = active => active ? 'aria-current="page"' : '';
  modal('Разделы', '<div class="more-list more-list--sections section-account account-destinations">' +
    accountRow('personal','Личный кабинет',tabIcon('personal'),menuTail(inWork && personal?.badge),current(!inWork && !inProfile)) +
    accountRow('management','Кабинет управления',tabIcon('work'),menuTail(otherCabinetAlerts(management)),current(inWork)) +
    accountRow('profile','Профиль',tabIcon('profile'),menuTail(),current(inProfile)) +
    '</div>', root => {
      on('[data-account-action="personal"]', 'click', () => {
        closeModal(true);
        switchCabinet('personal', 'home', true);
      }, root);
      on('[data-account-action="management"]', 'click', () => {
        closeModal(true);
        switchCabinet('management');
      }, root);
      on('[data-account-action="profile"]', 'click', () => {
        closeModal(true);
        if (inWork) switchCabinet('personal', 'profile', true);
        else goSection('profile', true);
      }, root);
    });
}

function moreSheet(items, extraItems) {
  const additional = new Set(extraItems.map(item => item.id));
  const activeId = currentDockSection();
  const inWork = state.cabinetMode !== 'personal';
  const cabinets = cabinetItems().filter(c => !inWork || c.kind !== 'personal');
  const current = cabinets.find(item => item.active);
  const canOpenProfile = state.cabinetMode === 'personal' && state.me?.has_personal_cabinet;
  const canManageLogin = state.authOptions?.vk || state.authOptions?.vk_mini;
  const actions = [];
  const has = id => !state.me.impersonated_by && items.some(item => item.id === id);
  if (has('finance') && canEdit()) actions.push(
    {id:'expense', label:'Записать расход', section:'finance', kind:'expense', control:'addTx', terms:'добавить внести оплатить расход расходы'},
    {id:'income', label:'Записать доход', section:'finance', kind:'income', control:'addTx', terms:'добавить внести поступление деньги доходы'});
  if (has('tasks') && state.cabinetMode !== 'personal') actions.push({id:'task', label:'Поставить задачу', section:'tasks', control:'addTask', terms:'назначить создать добавить поручение задачу'});
  if (has('events') && canEdit()) actions.push({id:'event', label:'Создать мероприятие', section:'events', control:'addEvent', terms:'добавить запланировать встречу событие мероприятие'});
  const tail = menuTail;
  const cabinetAction = current && cabinets.length > 1
    ? accountRow('switch', current.short, tabIcon('switchCabinet'), tail(otherCabinetAlerts(cabinets)),
      'aria-haspopup="dialog" aria-description="Сменить кабинет" title="' + esc(current.label + '. Сменить кабинет') + '"')
    : '';
  const cabinetContext = current && !cabinetAction && state.cabinetMode !== 'personal'
    ? '<p class="section-account__context">' + cabinetIcon(current.kind) + '<span>' + esc(current.label) + '</span></p>'
    : '';
  const profileAction = canOpenProfile
    ? accountRow('profile', 'Профиль', tabIcon('profile'), tail(), activeId === 'profile' ? 'aria-current="page"' : '')
    : '';
  const sessionActions = inWork ? '' : (canManageLogin ? accountRow('login', 'Способы входа', tabIcon('key')) : '') +
    (usesBrowserSession() ? accountRow('logout', 'Выйти', tabIcon('logout'), '<span class="more-list__tail"></span>') : '');
  const group = (rows) => rows ? '<div class="more-list more-list--sections section-account">' + rows + '</div>' : '';
  const search = actions.length || extraItems.length > 2
    ? '<div class="more-search">' + tabIcon('search') +
      '<input id="sectionSearch" type="search" aria-label="Найти раздел или действие" placeholder="Поиск по разделам" autocomplete="off"></div>'
    : '';
  modal(inWork ? 'Управление' : 'Разделы', search + cabinetContext + group(cabinetAction + profileAction) +
    '<div class="more-list more-list--sections" role="group" aria-label="Разделы и действия">' + actions.map(action =>
      '<button type="button" class="more-list__item" hidden data-action="' + action.id + '" title="' + esc(action.label) +
      '" data-search="' + esc(action.label + ' ' + action.terms) + '">' + tabIcon('plus') +
      '<span class="more-list__label">' + esc(action.label) + '</span>' + tail() + '</button>').join('') + items.map(item =>
      '<button type="button" class="more-list__item' + (item.id === activeId ? ' more-list__item--active' : '') + '"' +
      (item.id === activeId ? ' aria-current="page"' : '') + (additional.has(item.id) ? '' : ' hidden') +
      ' data-more="' + item.id + '" title="' + esc(item.label) + '">' + tabIcon(item.id) +
      '<span class="more-list__label" data-search="' + esc(item.label + ' ' + (sectionHelp[item.id] || '')) + '">' +
      esc(item.label) + '</span>' + tail(item.badge) + '</button>').join('') +
    '</div><p id="sectionSearchEmpty" role="status" hidden>Ничего не найдено</p>' + group(sessionActions), (root) => {
      const field = root.querySelector('#sectionSearch');
      if (field) {
        bindSearchClear(field, tabIcon('close'));
        const normalize = value => value.toLocaleLowerCase('ru').replace(/ё/g, 'е');
        const choices = [...root.querySelectorAll('.more-list__item')].map(button => {
          const label = button.querySelector('.more-list__label');
          const text = button.dataset.search || label.dataset.search || [label.textContent, button.title].join(' ');
          return {button, text:normalize(text), initial:button.hidden};
        });
        field.oninput = () => {
          const words = normalize(field.value).match(/[а-яa-z0-9]+/g) || [];
          for (const {button, text, initial} of choices) {
            button.hidden = words.length ? !words.every(word =>
              text.includes(word) || word.length > 4 && text.includes(word.slice(0, -2))) : initial;
          }
          root.querySelector('#sectionSearchEmpty').hidden = !words.length || choices.some(({button}) => !button.hidden);
        };
      }
      on('[data-account-action="switch"]', 'click', cabinetSheet, root);
      on('[data-account-action="login"]', 'click', loginSettings, root);
      on('[data-account-action="logout"]', 'click', logoutBrowser, root);
      on('[data-account-action="profile"]', 'click', () => { closeModal(true); goSection('profile', true); }, root);
      on('[data-more]', 'click', event => { const id = event.currentTarget.dataset.more; closeModal(true); goSection(id, id === 'tasks'); }, root);
      on('[data-action]', 'click', event => {
        const action = actions.find(item => item.id === event.currentTarget.dataset.action);
        if (!action) return;
        closeModal(true);
        rememberSectionAction({...action, scope:screenScopeKey()});
        requestNavigation(() => { state.tab = action.section; renderTabs(); renderTab(); });
      }, root);
    });
}
function managementGuide() {
  if (!state.me || state.cabinetMode === 'personal') return '';
  const own = state.cabinetMode === 'own';
  const home = own ? 'analytics' : 'dashboard';
  const isHome = state.tab === home;
  if (state.tab === 'reports') return '';
  const shortcuts = isHome ? tabsConfig().filter(t => t.id === 'reports' || t.id === 'funding' || (t.id === 'applications' && t.badge > 0)) : [];
  const back = !own && state.tab === 'funding'
    ? '<button class="btn btn--small btn--ghost guide-back" data-section-go="finance">' + tabIcon('arrowLeft') + 'К операциям</button>'
    : '';
  const regions = !own && hasOwnCabinet() ? '<button class="btn btn--small btn--ghost" id="backToManagement">' + tabIcon('arrowLeft') +
    (regionOrigin?.user === state.me.id && regionOrigin.tab === 'analytics' ? 'К аналитике' : 'Все регионы') + '</button>' : '';
  if (!back && !regions && !shortcuts.length) return '';
  return '<nav class="management-guide" aria-label="Быстрые действия">' +
    (back || regions ? '<div class="management-guide__context">' + back + regions + '</div>' : '') +
    (shortcuts.length ? '<div class="management-shortcuts">' + shortcuts.map(t => '<button class="management-shortcut" data-section-go="' + t.id + '">' + tabIcon(t.id) + '<span>' + esc(t.label) + (t.badge ? ' · ' + t.badge : '') + '</span></button>').join('') + '</div>' : '') + '</nav>';
}

function ownCabinetLabel() {
  if (meHasRole('federal')) return 'Кабинет федерального координатора';
  if (meHasRole('coordinator')) return 'Кабинет координатора регионов';
  return 'Кабинет управления'; // superuser — переходный период, план §6
}

// Разделы объединяют рабочие кабинеты под одной кнопкой. Список регионов
// открывается отдельно из панели управления.

function cabinetItems() {
  const me = state.me || {};
  const counters = me.counters || {};
  const items = [];

  if (me.has_personal_cabinet || hasManagement()) {
    items.push({
      value: 'personal',
      kind: 'personal',
      label: 'Личный кабинет',
      // На кнопке в шапке — коротко: рядом с именем человека места мало, а
      // какого рода кабинет, уже сказал значок.
      short: 'Личный кабинет',
      badge: (counters.new_tasks || 0) + (counters.personal_academy || 0) + (counters.personal_events || 0) + (counters.news || 0),
      sharedNews: counters.news || 0,
      active: state.cabinetMode === 'personal',
    });
  }

  if (hasOwnCabinet()) {
    items.push({
      value: 'own',
      kind: 'own',
      label: ownCabinetLabel(),
      short: 'Выбрать регион',
      // У federal/coordinator/superuser «Задачи» живут именно здесь.
      badge: (counters.management_tasks || 0) + (counters.pending_applications || 0) + (counters.news || 0),
      sharedNews: counters.news || 0,
      active: state.cabinetMode === 'own',
    });
  }

  (me.regions || []).forEach((region) => {
    // Руководителю ячейки кабинет подписываем вузом, а не регионом. Регион
    // ему доступен только как рамка вокруг его ячейки: людей всего города
    // он там не увидит, а надпись «Санкт-Петербург» обещала именно их.
    // Регион остаётся в развёрнутом списке — чтобы было видно, где ячейка.
    const cell = me.cell && me.cell.region_id === region.id ? me.cell : null;
    items.push({
      value: 'region:' + region.id,
      kind: 'region',
      label: cell ? cell.name + ' · ' + region.name : region.name,
      short: cell ? cell.name : region.name,
      // У руководителя отделения своего «верхнего» кабинета нет, и задачи
      // лежат прямо здесь — значит и считать их надо здесь.
      badge: (((counters.regions || {})[region.id] || {}).new_purchases || 0) + (((counters.regions || {})[region.id] || {}).academy || 0) + (((counters.regions || {})[region.id] || {}).events || 0) + (hasOwnCabinet() ? 0 : counters.management_tasks || 0),
      active: state.cabinetMode === 'region' && region.id === state.regionId,
    });
  });

  return items;
}

function cabinetIcon(kind) {
  const paths = {
    personal: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM5 20c1.2-3.2 4-5 7-5s5.8 1.8 7 5',
    own: 'M12 3l2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6L7.1 18.2l.9-5.5-4-3.9L9.6 8z',
    region: 'M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11zM12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  };
  return '<svg class="cabinet__icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="' +
    (paths[kind] || paths.region) + '"></path></svg>';
}

function usesBrowserSession() { return !vkMini && !tg?.initData; }

async function logoutBrowser() {
  try { await api('/auth/browser/logout', {method:'POST'}); rememberProfileDraft(null); location.reload(); }
  catch (error) { fail(error); }
}

function otherCabinetAlerts(items) {
  const others = items.filter(item => !item.active);
  return others.reduce((sum, item) => sum + item.badge - (item.sharedNews || 0), 0) +
    Math.max(0, ...others.map(item => item.sharedNews || 0));
}

function cabinetSheet() {
  const items = cabinetItems().filter(c => c.kind !== 'personal');
  modal('Кабинеты управления',
    '<div class="more-list more-list--sections more-list--cabinets">' + items.map((item) =>
      '<button type="button" class="more-list__item cabinet-row' +
      (item.active ? ' more-list__item--active' : '') +
      '" data-cabinet="' + esc(item.value) + '" title="' + esc(item.label) + '"' +
      (item.active ? ' aria-current="true"' : '') + '>' +
      cabinetIcon(item.kind) +
      '<span class="more-list__label">' + esc(item.label) + '</span>' +
      '<span class="more-list__tail">' +
      (item.badge ? '<span class="more-list__badge" aria-hidden="true">' +
        (item.badge > 99 ? '99+' : item.badge) + '</span><span class="sr-only">Новых: ' + item.badge + '</span>' : '') +
      (item.active
        ? '<svg class="cabinet-row__check" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
          'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg>'
        : '') +
      '</span></button>').join('') + '</div>',
    () => {
      on('[data-cabinet]', 'click', (event) => {
        closeModal(true);
        switchCabinet(event.currentTarget.dataset.cabinet);
      });
    });
}

async function beginVkLogin(link) {
  const article = Number(new URLSearchParams(location.search).get('article'));
  const result = await api(link ? '/auth/vk/link' : '/auth/vk/start', {method:'POST', body:{article_id:Number.isSafeInteger(article) && article > 0 ? article : null}});
  const url = new URL(result.url);
  if (url.origin !== 'https://id.vk.ru') throw new Error('Не удалось открыть VK ID. Повторите попытку.');
  location.assign(url.href);
}

async function loginSettings() {
  if (vkMini || state.authOptions && state.authOptions.vk_mini && !state.authOptions.vk) return miniLoginSettings();
  if (state.authOptions && state.authOptions.vk_mini && state.authOptions.vk) {
    modal('Способы входа', '<p>Подключите нужный способ входа к своему кабинету.</p><div class="btn-row"><button type="button" class="btn btn--vk" id="chooseMiniLogin">Приложение ВКонтакте</button><button type="button" class="btn btn--ghost" id="chooseVkIdLogin">VK ID в браузере</button></div>', () => {
      document.getElementById('chooseMiniLogin').onclick = () => miniLoginSettings().catch(fail);
      document.getElementById('chooseVkIdLogin').onclick = () => vkIdLoginSettings().catch(fail);
    });
    return;
  }
  return vkIdLoginSettings();
}

async function vkIdLoginSettings() {
  const account = await api('/auth/vk/account');
  modal('Способы входа', '<p>' + (account.connected ? 'VK ID подключён. Вы можете входить в этот же кабинет из браузера.' : 'Подключите VK ID к этому кабинету, чтобы входить в браузере. Ваши роли, задания и история сохранятся.') + '</p>' +
    (account.connected ? '<div class="notice">VK ID подключён</div>' : '<button type="button" class="btn btn--vk" id="connectVk">Подключить VK ID</button>') +
    (account.can_unlink ? '<button type="button" class="btn btn--ghost" id="disconnectVk">Отключить VK ID</button>' : '') +
    '<p class="row__sub">' + (account.can_link ? 'Подключение и отключение доступны после повторного открытия кабинета в Telegram.' : 'VK ID — ваш способ входа в кабинет.') + '</p>', () => {
      const connect = document.getElementById('connectVk');
      if (connect) connect.onclick = async () => { connect.disabled = true; try { await beginVkLogin(true); } catch(e) { toast(e.message); connect.disabled = false; } };
      const disconnect = document.getElementById('disconnectVk');
      if (disconnect) disconnect.onclick = () => modal('Отключить VK ID?', '<p>Вход через Telegram сохранится. VK больше не будет открывать этот кабинет.</p><div class="btn-row"><button type="button" class="btn" id="confirmVkDisconnect">Отключить</button><button type="button" class="btn btn--ghost" id="cancelVkDisconnect">Отмена</button></div>', () => {
        document.getElementById('cancelVkDisconnect').onclick = closeModal;
        document.getElementById('confirmVkDisconnect').onclick = async (event) => {
          event.currentTarget.disabled = true;
          try { await api('/auth/vk/link', {method:'DELETE'}); closeModal(); toast('VK ID отключён'); }
          catch(e) { toast(e.message); event.currentTarget.disabled = false; }
        };
      });
    });
}

async function miniLoginSettings() {
  const account = await api('/auth/vk-mini/account');
  modal('Способы входа', '<p>' + (account.connected
    ? 'ВКонтакте подключён к этому кабинету. Роли, задания и история общие с Telegram.'
    : 'Подключите приложение ВКонтакте к своему кабинету. Роли, задания и история сохранятся.') + '</p>' +
    (account.connected ? '<div class="notice">ВКонтакте подключён</div>' : account.can_link ? '<button type="button" class="btn btn--vk" id="connectMini">Подключить ВКонтакте</button><div id="miniLinkResult"></div>' :
    '<p class="row__sub">Для подключения способа входа заново откройте кабинет в Telegram.</p>') +
    (account.can_link && !account.connected ? '<button type="button" class="btn btn--ghost btn--block" id="enterMiniPair">Ввести код из ВКонтакте</button>' : '') +
    (account.can_unlink ? '<button type="button" class="btn btn--ghost" id="disconnectMini">Отключить ВКонтакте</button>' : ''), () => {
    const enterPair = document.getElementById('enterMiniPair');
    if (enterPair) enterPair.onclick = miniPairConfirmation;
    submitOnce(document.getElementById('connectMini'), 'Готовлю ссылку…', async () => {
      try {
        const result = await api('/auth/vk-mini/link', {method:'POST'});
        const url = new URL(result.url);
        if (url.origin !== 'https://vk.ru' || !/^\/app[0-9]+$/.test(url.pathname)) throw new Error('Не удалось подготовить ссылку VK');
        document.getElementById('miniLinkResult').innerHTML = '<p>Ссылка действует 10 минут. Откройте её под своим VK-аккаунтом и подтвердите подключение.</p><a class="btn" id="miniOpenLink" target="_blank" rel="noopener noreferrer" href="' + esc(url.href) + '">Открыть приложение VK</a>';
        document.getElementById('miniOpenLink').onclick = (event) => {
          if (tg && typeof tg.openLink === 'function') { event.preventDefault(); tg.openLink(url.href); }
        };
      } catch (error) { fail(error); }
    });
    const disconnect = document.getElementById('disconnectMini');
    if (disconnect) disconnect.onclick = () => confirmAction('Отключить ВКонтакте? Вход через Telegram сохранится.', async () => {
      await api('/auth/vk-mini/link', {method:'DELETE'}); closeModal(); toast('ВКонтакте отключён');
    });
  });
}

function miniPairConfirmation() {
  modal('Подключить свой VK-аккаунт', '<p>В приложении VK нажмите «У меня уже есть кабинет», получите код и введите его здесь.</p>' +
    '<div class="field"><label for="miniPairCode">Код из ВКонтакте</label><input id="miniPairCode" class="account-pair-code" placeholder="XXXX-XXXX-XXXX" maxlength="16" autocomplete="off" autocapitalize="characters" spellcheck="false" /></div>' +
    '<p class="row__sub">Подключайте только свой аккаунт. Не вводите код, присланный другим человеком.</p><button type="button" class="btn btn--block" id="miniPairPreview">Проверить код</button>', () => {
    const input = document.getElementById('miniPairCode');
    input.focus();
    submitOnce(document.getElementById('miniPairPreview'), 'Проверяю…', async () => {
      const code = input.value.replace(/[ -]/g, '').toUpperCase();
      if (!/^[A-HJ-NP-Z2-9]{12}$/.test(code)) { toast('Введите 12 символов кода из VK'); return; }
      try {
        const target = await api('/auth/vk-mini/pair-preview', {method:'POST', body:{code}});
        modal('Подтвердить подключение', '<p>К вашему кабинету будет подключён аккаунт <strong>VK ID ' + esc(target.vk_user_id) + '</strong>.</p>' +
          '<p><a href="https://vk.ru/id' + esc(target.vk_user_id) + '" target="_blank" rel="noopener noreferrer">Проверить страницу ВКонтакте</a></p>' +
          '<p>Проверьте, что это ваш аккаунт и код получили вы сами. Роли, задания и история останутся в этом кабинете.</p>' +
          '<p class="row__sub">Если из VK уже отправлена повторная анкета, она будет закрыта после подключения.</p>' +
          '<div class="btn-row"><button type="button" class="btn compact-action" id="miniPairConfirm" title="Это мой аккаунт, подключить">' +
          compactAction('Это мой аккаунт, подключить', tabIcon('link'), 'Подключить') + '</button>' +
          '<button type="button" class="btn btn--ghost" id="miniPairCancel">Отмена</button></div>', () => {
          document.getElementById('miniPairCancel').onclick = closeModal;
          submitOnce(document.getElementById('miniPairConfirm'), 'Подключаю…', async () => {
            try {
              await api('/auth/vk-mini/pair-confirm', {method:'POST', body:{code}});
              closeModal(); toast('ВКонтакте подключён. Вернитесь в VK и откройте кабинет.');
            } catch (error) { fail(error); }
          });
        });
      } catch (error) { fail(error); }
    });
  });
}

async function renderMiniPair(gen) {
  setView('<div class="card register-card account-pair"><div class="card__title">Войти в свой кабинет</div>' +
    '<p>Однократно подключите свой VK-аккаунт к кабинету Telegram. После этого он будет открываться здесь с вашими ролями, заданиями и прогрессом.</p>' +
    '<button type="button" class="btn btn--block compact-action" id="miniCreatePair" title="Получить код подключения">' +
    compactAction('Получить код подключения', tabIcon('key'), 'Получить код') + '</button>' +
    '<div id="miniPairResult" class="account-pair__result" aria-live="polite"></div><button type="button" class="btn btn--ghost btn--block" id="miniPairBack">Назад</button></div>', gen);
  document.getElementById('miniPairBack').onclick = () => startRender((next) => renderRegisterView(next, null));
  submitOnce(document.getElementById('miniCreatePair'), 'Готовлю код…', async () => {
    try {
      const result = await api('/auth/vk-mini/pair', {method:'POST'});
      if (gen !== viewGen) return;
      const formatted = result.code.match(/.{1,4}/g).join('-');
      document.getElementById('miniPairResult').innerHTML = '<div class="field"><label for="miniPairValue">Код действует 10 минут</label><input id="miniPairValue" class="account-pair-code" readonly value="' + esc(formatted) + '" /></div>' +
        '<button type="button" class="btn btn--ghost btn--block" id="miniPairCopy">Скопировать код</button>' +
        '<ol class="account-pair-steps"><li>Откройте свой кабинет в Telegram.</li><li>В «Профиле» нажмите «Способы входа» → «Ввести код из ВКонтакте».</li><li>Введите код и подтвердите свой VK-аккаунт.</li><li>Вернитесь сюда и нажмите «Открыть мой кабинет».</li></ol>' +
        '<p class="row__sub">Не отправляйте код другим людям. Подключение подтверждается только в вашем Telegram-кабинете.</p>' +
        '<button type="button" class="btn btn--block" id="miniPairCheck">Открыть мой кабинет</button>';
      const codeInput = document.getElementById('miniPairValue');
      codeInput.onclick = () => codeInput.select();
      document.getElementById('miniPairCopy').onclick = async () => {
        try { await navigator.clipboard.writeText(formatted); toast('Код скопирован'); }
        catch (error) { codeInput.focus(); codeInput.select(); toast('Выделенный код можно скопировать вручную'); }
      };
      submitOnce(document.getElementById('miniPairCheck'), 'Проверяю…', async () => {
        try {
          const status = await api('/auth/vk-mini/start', {method:'POST', body:{}});
          if (gen !== viewGen) return;
          if (status.registered) await boot();
          else toast('Подтвердите подключение в своём Telegram-кабинете');
        } catch (error) { fail(error); }
      });
    } catch (error) { if (gen === viewGen) fail(error); }
  });
}

function wireMiniPairEntry() {
  const button = document.getElementById('miniExistingCabinet');
  if (button) button.onclick = () => startRender(renderMiniPair);
}

let regionOrigin = null;
let suspendedRegion = null;
const regionQueries = new Map();
function returnFromRegion() {
  const source = regionOrigin?.user === state.me.id ? regionOrigin.tab : 'regions';
  switchCabinet('own', source, true);
}
function switchCabinet(value, ownTab = 'analytics', explicitTab = false) {
  requestNavigation(() => {
  // Only the account menu resumes a region. Explicit region choices, task
  // links and ordinary Back navigation keep their own destinations.
  let resumed = null;
  if (value === 'management') {
    const available = cabinetItems().filter(c => c.kind !== 'personal');
    if (!available.length) return;
    if (state.cabinetMode === 'personal' && suspendedRegion?.user === state.me.id &&
        suspendedRegion.actor === state.me.impersonated_by &&
        available.some(c => c.value === suspendedRegion.value)) {
      resumed = suspendedRegion;
    }
    value = resumed?.value || available[0].value;
  }
  if (value === 'personal' && explicitTab && state.cabinetMode === 'region') {
    suspendedRegion = {user:state.me.id, actor:state.me.impersonated_by,
      value:'region:' + state.regionId, origin:regionOrigin};
  } else if (value !== 'personal') suspendedRegion = null;
  cabinetSections.set(screenScopeKey(), state.tab);
  const drilldown = explicitTab && value.startsWith('region:') && state.cabinetMode === 'own' && ['analytics','regions'].includes(state.tab);
  regionOrigin = drilldown ? {user:state.me.id,tab:state.tab} : resumed?.origin || null;
  if (value === 'personal') {
    state.cabinetMode = 'personal';
    state.tab = explicitTab && ownTab === 'profile' ? 'profile' : 'home';
  } else if (value === 'own') {
    state.cabinetMode = 'own';
    state.tab = ownTab;
  } else {
    state.cabinetMode = 'region';
    state.regionId = Number(value.split(':')[1]);
    state.tab = 'dashboard';
  }
  const remembered = cabinetSections.get(screenScopeKey());
  if (!drilldown && !explicitTab && remembered && tabsConfig().some(item => item.id === remembered) && !(value === 'own' && ownTab !== 'analytics')) state.tab = remembered;
  renderTabs();
  renderTab();
  });
}

function renderTab() {
  if (state.tab !== 'myEvents' || state.pendingEventLink?.scope !== screenScopeKey()) state.pendingEventLink = null;
  if (pageTransition) finishPageTransition();
  if (state.tab === 'academyManage') state.tab = 'character';
  if (pendingSectionAction && (pendingSectionAction.scope !== screenScopeKey() || pendingSectionAction.section !== state.tab)) {
    rememberSectionAction(null);
  }
  document.body.dataset.cabinetMode = state.cabinetMode || 'personal';
  document.body.dataset.screen = state.tab || 'home';
  const renderers = {
    messenger: renderMessenger,
    ballManage: renderBallManagement,
    dashboard: renderDashboard,
    members: renderMembers,
    finance: renderFinance,
    funding: renderFunding,
    events: renderEvents,
    documents: renderDocuments,
    cells: renderCells,
    universities: renderUniversities,
    tasks: renderTasks,
    analytics: renderAnalytics,
    reports: renderReports,
    profile: renderProfile,
    home: renderHome,
    person: renderPersonPage,
    bureau: renderBureau,
    news: renderNews,
    regions: renderRegionsTab,
    applications: renderApplicationsTab,
    academyManage: renderAcademy,
    character: renderAcademy,
    shop: renderShop,
    myEvents: renderParticipantEvents,
  };
  const renderer = renderers[state.tab] || renderDashboard;
  startRender((gen) => {
    showPageLoading();
    return renderer(gen);
  }, true);
}

function clearMessengerPreview() {
  document.querySelectorAll('[data-messenger-private-toast]').forEach(node=>node.remove());
}

function forgetMessengerAccount() {
  clearMessengerPreview();
  messengerScreen?.dispose(); messengerScreen = null;
  const open=document.getElementById('messengerApp');
  if(open){
    const hint=document.createElement('p');hint.className='chat-centered';hint.setAttribute('role','status');
    hint.textContent='Доступ к переписке изменился. Откройте свой кабинет заново.';open.replaceChildren(hint);
  }
  messengerLink = null; messengerUnread = 0; messengerOwner = null;
  window.CabinetMessenger?.clearMemory();
  clearTimeout(summaryTimer); summaryController?.abort(); summaryController=null;
  if (summaryWake) {
    document.removeEventListener('visibilitychange',summaryWake);
    window.removeEventListener('focus',summaryWake);
  }
  summaryWake=null;
  try { sessionStorage.removeItem(messengerDraftKey); } catch (_) {}
}

function disposeMessengerScreen(options) {
  messengerScreen?.dispose(options);
  messengerScreen = null;
}

function syncMessengerIdentity() {
  const owner = state.me?.messenger_enabled && !state.me.impersonated_by ? Number(state.me.id) : null;
  if (messengerOwner && messengerOwner !== owner) forgetMessengerAccount();
  try {
    const saved = sessionStorage.getItem(messengerDraftKey);
    if (saved && JSON.parse(saved).owner !== owner) sessionStorage.removeItem(messengerDraftKey);
  } catch (_) { try { sessionStorage.removeItem(messengerDraftKey); } catch (_) {} }
  messengerOwner = owner;
  if (owner && !summaryController) {
    summaryController=new AbortController();
    const ownerSignal=summaryController.signal;
    let busy=false, wakeRequested=false;
    const pulse=async()=>{
      clearTimeout(summaryTimer);
      if (ownerSignal.aborted || busy) return;
      if (document.hidden) return;
      busy=true;
      try {
        const result=await messengerRequest(owner,'/summary',{signal:ownerSignal});
        if (ownerSignal.aborted || owner!==messengerOwner || document.hidden) return;
        const incoming=(result.items||[]).some(item=>item.pending_inapp);
        if (incoming && state.tab!=='messenger' && document.hasFocus()) {
          const claimed=await messengerRequest(owner,'/notifications/claim',{method:'POST',signal:ownerSignal});
          if(ownerSignal.aborted || owner!==messengerOwner || document.hidden || !document.hasFocus() || state.tab==='messenger')return;
          const items=claimed.items||[];
          const signalItem=items[0];
          if(signalItem) {
            const text=items.length>1 ? 'Новые сообщения в нескольких чатах' : signalItem.preview || 'Новое сообщение в чатах';
            toast(text).dataset.messengerPrivateToast='';
          }
          if(signalItem?.sound && navigator.userActivation?.hasBeenActive && window.AudioContext) {
            try {
              const audio=new AudioContext(),tone=audio.createOscillator(),gain=audio.createGain();
              if(audio.state==='running') {
                tone.connect(gain);gain.connect(audio.destination);gain.gain.setValueAtTime(.035,audio.currentTime);
                tone.frequency.value=660;gain.gain.exponentialRampToValueAtTime(.001,audio.currentTime+.09);
                tone.onended=()=>{void audio.close();};tone.start();tone.stop(audio.currentTime+.1);
              } else void audio.close();
            } catch (_) { /* A WebView may require a new user gesture for audio. */ }
          }
        }
        if (messengerUnread!==result.unread) {messengerUnread=result.unread;renderTabs();}
      } catch(e) { if (!ownerSignal.aborted && [401,403].includes(e.status)) forgetMessengerAccount(); }
      finally {
        busy=false;
        if(!ownerSignal.aborted && !document.hidden)summaryTimer=setTimeout(pulse,wakeRequested ? 0 : 18000);
        wakeRequested=false;
      }
    };
    summaryWake=()=>{if(busy)wakeRequested=true;else void pulse();};
    document.addEventListener('visibilitychange',summaryWake);
    window.addEventListener('focus',summaryWake);
    summaryTimer=setTimeout(pulse,500);
  }
}

function messengerHeaders(actor) {
  const headers = {'X-Messenger-Actor':String(actor)};
  if (vkMini) headers.Authorization = 'vkma ' + vkMini.launchData;
  else if (tg?.initData) headers.Authorization = 'tma ' + tg.initData;
  return headers;
}

function messengerRequest(actor, path, options = {}) {
  if (!actor || actor !== messengerOwner || state.me?.impersonated_by) {
    const error = new Error('Войдите в свой кабинет, чтобы открыть чаты.'); error.status = 403; throw error;
  }
  return api('/messenger' + path, {...options, headers:{...options.headers, ...messengerHeaders(actor)}}).catch(error=>{
    if(actor===messengerOwner && [401,403,404].includes(error.status))clearMessengerPreview();
    throw error;
  });
}

function enterMessenger(link) {
  if (!messengerOwner) return;
  messengerLink = link;
  if (state.tab === 'messenger') renderTab(); else goSection('messenger');
}

// Notifications and chat links must land in the cabinet that owns the box.
// Linked managers have no inbox in management, and coordinators' outbox
// belongs to their own management cabinet even while inspecting a region.
function prepareTaskLink(record) {
  state.taskQueue = null;
  if (record.box === 'inbox' && state.me.has_personal_cabinet) {
    state.cabinetMode = 'personal';
  } else if (record.box === 'outbox') {
    if (hasOwnCabinet()) state.cabinetMode = 'own';
    else if (state.me.regions?.length) state.cabinetMode = 'region';
    else state.cabinetMode = 'personal';
  } else if (state.cabinetMode === 'region' && hasOwnCabinet()) {
    state.cabinetMode = 'own';
  }
  // A former manager can still read a task they authored. Do not mix it
  // into the personal inbox or present it as a new assignment.
  const displayOnly = state.cabinetMode === 'personal' && record.box === 'outbox';
  state.tasksRequestedBox = displayOnly ? 'inbox' : record.box;
  state.pendingTaskLink = displayOnly
    ? {...record, box:'inbox', originalBox:'outbox', displayOnly:true}
    : record;
}

async function renderMessenger(gen) {
  if (!messengerOwner || state.me?.impersonated_by) {
    setView('<section class="card"><h1>Чаты</h1><p>Переписку можно открыть только в собственном кабинете.</p></section>', gen);
    return;
  }
  const actor = messengerOwner;
  await Promise.all(['messenger','messengerRoom','messengerMedia'].map(name => window.CabinetModules.ensure(name)));
  if (gen !== viewGen || actor !== messengerOwner) return;
  setView('<div id="messengerApp"></div>', gen);
  const link = messengerLink; messengerLink = null;
  messengerScreen = window.CabinetMessenger.mount(document.getElementById('messengerApp'), {
    actor, me:state.me, region:state.regionId, link, key:messengerDraftKey,
    api:(path, options) => messengerRequest(actor, path, options), headers:() => messengerHeaders(actor),
    current:() => gen === viewGen && actor === messengerOwner && state.tab === 'messenger' && !state.me?.impersonated_by,
    modal, closeModal, onModalClose, pushBackLayer, toast, openPost:openLinkedPost,
    unread(count) { if (actor === messengerOwner && count !== messengerUnread) { messengerUnread = count; renderTabs(); } },
    async task(id) {
      const record = await api('/tasks/entry/' + id);
      if (actor !== messengerOwner || gen !== viewGen) return;
      prepareTaskLink(record);
      goSection('tasks');
    },
  });
}

function needRegion(gen) {
  if (state.regionId) return false;
  setView('<div class="empty">Регион не назначен. Обратитесь к координатору.</div>', gen);
  return true;
}

function workQueueHtml() {
  const counts = state.me.counters || {};
  const personal = state.cabinetMode === 'personal';
  const links = personal
    ? [['tasks', counts.new_tasks > 0 ? 'Новые задачи' : 'Задачи', counts.new_tasks], ['myEvents', 'События', counts.personal_events]]
    : state.cabinetMode === 'own'
      ? [['tasks', 'Новые сдачи на проверку', counts.unseen_reviews], ['applications', 'Заявки на рассмотрение', state.me.is_supervisor && counts.pending_applications]]
      : [['tasks', 'Новые сдачи на проверку', !hasOwnCabinet() && counts.unseen_reviews],
         ['members', 'Новые покупки', counts.regions?.[state.regionId]?.new_purchases]];
  const items = links.filter(([id, , count]) =>
    id === 'myEvents' || Number(count) > 0 || (personal && !isCorporant()));
  if (!items.length) return '';
  return '<nav class="work-queue" aria-label="' + (personal ? 'Быстрые действия' : 'Требуют внимания') + '">' +
    items.map(([id, label, count]) => {
      const number = Number(count);
      const description = personal && number > 0 ? ' aria-description="Новых: ' + number + '"' : '';
      const arrivals = id === 'tasks' && number > 0 ? ' data-arrivals-only' : '';
      return '<button type="button" class="work-queue__item" data-work-queue="' + id + '"' + arrivals + description + '>' +
        tabIcon(id) + '<span>' + label + '</span>' +
        (number > 0 ? '<strong>' + (personal && number > 99 ? '99+' : number) + '</strong>' : '') + tabIcon('chevron') + '</button>';
    }).join('') + '</nav>';
}

function wireWorkQueue() {
  on('[data-work-queue]', 'click', event => {
    const id = event.currentTarget.dataset.workQueue;
    if (id === 'members') {
      rememberSectionAction({section:id, control:'membersNewPurchases', scope:screenScopeKey()});
    }
    if (id === 'myEvents') state.myEventsScope = 'upcoming';
    if (id === 'tasks') {
      state.tasksRequestedBox = null;
      state.taskQueue = event.currentTarget.hasAttribute('data-arrivals-only') ? {
        scope: screenScopeKey(), impersonatedBy: state.me.impersonated_by,
        box: state.cabinetMode === 'personal' ? 'inbox' : 'outbox',
        status: 'all', query: '', ids: null, nextPage: null,
      } : null;
    }
    goSection(id);
  }, view());
}
document.addEventListener('load', event => {
  if (event.target && event.target.tagName === 'IMG') rememberNewsPhotoSize(event.target);
}, true);
document.addEventListener('error', (event) => {
  if (event.target && event.target.tagName === 'IMG') refreshMedia(event.target);
}, true);
let browserAccountProbe = null;
function recheckBrowserAccount() {
  if (document.hidden || vkMini || tg?.initData || !state.me?.id || browserAccountProbe) return;
  browserAccountProbe = api('/me').catch(() => {}).finally(() => { browserAccountProbe = null; });
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    recheckBrowserAccount();
    renewVisibleMedia();
  }
});
window.addEventListener('focus', recheckBrowserAccount);
window.addEventListener('online', renewVisibleMedia);
window.addEventListener('cabinet:restore', renewVisibleMedia);
if (tg && typeof tg.onEvent === 'function') tg.onEvent('activated', renewVisibleMedia);

// --- Запуск ---------------------------------------------------------------

function renderImpersonationBanner() {
  const banner = document.getElementById('impersonationBanner');
  const name = document.getElementById('impersonationName');
  if (state.me && state.me.impersonated_by) {
    banner.hidden = false;
    name.textContent = state.me.full_name;
    document.getElementById('impersonationExit').onclick = async () => {
      try {
        await api('/me/stop-impersonation', { method: 'POST' });
        toast('Вернулись в свой аккаунт');
        location.reload();
      } catch (error) { fail(error); }
    };
  } else {
    banner.hidden = true;
    name.textContent = '';
  }
}

let countersRefreshTimer = null;
function scheduleCountersRefresh() {
  clearTimeout(countersRefreshTimer);
  countersRefreshTimer = setTimeout(() => { refreshMe().then(() => { if (state.tab === 'academyManage') startRender(renderAcademyManage); }).catch(() => {}); }, 200);
}

async function refreshMe() {
  clearTimeout(countersRefreshTimer);
  state.me = await api('/me');
  renderImpersonationBanner();
  renderTabs();
  return state.me;
}

function renderBrowserLogin(session) {
  finishStartup();
  window.CabinetStartup.publicLogin(window.CabinetStartup.options || state.authOptions, () => location.reload(), session?.pending);
}

async function boot() {
  const introEl = document.getElementById('intro');
  const params = new URLSearchParams(location.search);
  const initialSession = window.CabinetStartup.initialSession;
  window.CabinetStartup.initialSession = null;
  const authOptionsRequest = window.CabinetStartup.options || api('/auth/options').catch(() => ({vk:false}));
  if (!vkMini && (tg?.initData || window.CabinetStartup.options)) {
    // Public login options are optional for an authenticated Telegram entry.
    // A stalled options request must not hold up the user's own account.
    state.authOptions = {vk:false};
    authOptionsRequest.then(options => { state.authOptions = options; });
  } else state.authOptions = await authOptionsRequest;
  if (vkMini) {
    document.getElementById('tabs').hidden = true;
    if (vkMini.linkToken) {
      let target;
      try { target = await api('/auth/vk-mini/link-preview', {method:'POST', body:{link_token:vkMini.linkToken}}); }
      catch (error) {
        setView('<div class="card register-card"><div class="card__title">Подключение недоступно</div><p>' + esc(error.message) + '</p>' +
          '<button type="button" class="btn compact-action" id="miniCancelLink" title="Продолжить без подключения">' +
          compactAction('Продолжить без подключения', tabIcon('arrowRight'), 'Продолжить') + '</button></div>');
        document.getElementById('miniCancelLink').onclick = () => { vkMini.clearLink(); boot().catch(fail); };
        return;
      }
      setView('<div class="card register-card"><div class="card__title">Подключить ВКонтакте</div><p>Кабинет в Telegram: <strong>' + esc(target.full_name) + '</strong>.</p>' +
        '<p>Все роли, задания и история сохранятся. Если из VK уже отправлена повторная анкета, она будет закрыта после подключения.</p>' +
        '<p class="row__sub">Подтверждайте, только если это ваш кабинет и ссылку создали вы сами.</p>' +
        '<div class="btn-row"><button type="button" class="btn compact-action" id="miniConfirmLink" title="Подключить мой VK-аккаунт">' +
        compactAction('Подключить мой VK-аккаунт', tabIcon('link'), 'Подключить') + '</button>' +
        '<button type="button" class="btn btn--ghost" id="miniCancelLink">Отмена</button></div></div>');
      submitOnce(document.getElementById('miniConfirmLink'), 'Подключаю…', async () => {
        try {
          await api('/auth/vk-mini/start', {method:'POST', body:{full_name:vkMini.fullName || '',link_token:vkMini.linkToken}});
          vkMini.clearLink(); await boot();
        } catch (error) { fail(error); }
      });
      document.getElementById('miniCancelLink').onclick = () => { vkMini.clearLink(); boot().catch(fail); };
      return;
    }
    try {
      const result = await api('/auth/vk-mini/start', {method:'POST', body:{full_name:vkMini.fullName || ''}});
      if (!result.registered) { startRender((gen) => renderRegisterView(gen, null)); return; }
    } catch (error) {
      const appId = state.authOptions && state.authOptions.vk_mini && String(state.authOptions.vk_mini.app_id);
      const reopen = error.status === 401 && /^[0-9]{1,20}$/.test(appId || '')
        ? '<a class="btn btn--ghost" target="_blank" rel="noopener noreferrer" href="https://vk.ru/app' + appId + '">Открыть заново в VK</a>' : '';
      setView('<div class="card register-card"><div class="card__title">Кабинет не открылся</div><p>' + esc(error.message) + '</p><div class="btn-row"><button class="btn" id="miniRetry">Попробовать снова</button>' + reopen + '</div></div>');
      document.getElementById('miniRetry').onclick = () => boot().catch(fail);
      return;
    }
  }
  if (params.get('login_error')) {
    const messages = {vk_unavailable:'VK ID временно недоступен. Повторите вход позже.',vk_conflict:'VK ID уже подключён к другому кабинету либо у кабинета уже есть другая привязка.',vk_access_closed:'Доступ к кабинету закрыт. Обратитесь к руководителю отделения.',vk_expired:'Ссылка входа устарела или уже использована. Начните вход заново.',vk_cancelled:'Вход через VK ID отменён.'};
    toast(messages[params.get('login_error')] || 'Не удалось подтвердить вход через VK ID. Начните вход заново.');
    const clean = new URL(location.href); clean.searchParams.delete('login_error'); history.replaceState(null,'',clean.pathname + clean.search);
  }
  if ((params.get('view') === 'register' || initialSession?.registration) && !vkMini) {
    // У регистрации отдельная форма без навигации кабинета. Имени тут
    // ещё нет, приветствовать некого — прячем заставку сразу.
    if (introEl) introEl.classList.add('intro--hidden');
    document.getElementById('tabs').hidden = true;
    const regionParam = params.get('region_id');
    startRender((gen) => renderRegisterView(gen, regionParam ? Number(regionParam) : null));
    return;
  }

  try {
    state.me = await api('/me');
  } catch (error) {
    if (!vkMini && (!tg || !tg.initData) && error.status === 401) {
      if (introEl) introEl.classList.add('intro--hidden');
      const loginStatus = initialSession || await api('/auth/browser/status').catch(() => ({}));
      if (loginStatus.registration) { startRender((gen) => renderRegisterView(gen, null)); return; }
      renderBrowserLogin(loginStatus);
      return;
    }
    // Кабинет иногда не открывается по кнопке — по разовому сбою сети или
    // проверки подписи. Раньше здесь оставалась одна строка текста, и
    // единственным выходом было закрыть окно и открыть заново. Теперь
    // попытку можно повторить, не выходя.
    if (introEl) introEl.classList.add('intro--hidden');
    const needsBot = !vkMini && error.status === 403 && error.message.includes('/start');
    setView(
      '<div class="notice notice--warn">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.01"></path></svg>' +
      '<div><div>' + esc(needsBot ? 'Откройте бота и нажмите «Начать». Он подскажет, как получить доступ.' : 'Кабинет не открылся. ' + error.message) + '</div>' +
      (needsBot ? '<a class="btn" id="openStartBot" href="https://t.me/academist_lk_bot?start=welcome" target="_blank" rel="noopener noreferrer">Открыть бота</a>' : '') +
      '<button class="btn btn--small' + (needsBot ? ' btn--ghost' : '') + '" id="bootRetry">' + (needsBot ? 'Проверить доступ' : 'Попробовать снова') + '</button></div></div>');
    const startBot = document.getElementById('openStartBot');
    if (startBot && typeof tg?.openTelegramLink === 'function') startBot.onclick = event => {
      event.preventDefault(); tg.openTelegramLink(startBot.href);
    };
    const retry = document.getElementById('bootRetry');
    if (retry && error.network) retry.dataset.networkRetry = '';
    if (retry) retry.onclick = () => { setView('<div class="loader">Загружаю…</div>'); boot().catch(fail); };
    return;
  }

  try {
    sessionStorage.removeItem('academist.registration.tab');
    const stored = JSON.parse(sessionStorage.getItem(profileDraftKey));
    if (stored && (stored.owner !== state.me.id || stored.until <= Date.now())) rememberProfileDraft(null);
  } catch (_) {}
  document.getElementById('tabs').hidden = false;
  const requestedArticle = Number(params.get('article'));
  const requestedPost = Number(params.get('post'));
  const taskReference = params.get('task') || '';
  const eventReference = params.get('event');
  let linkedTask = null, linkedTaskError = null;
  if (/^(?:event-)?[1-9][0-9]{0,15}$/.test(taskReference)) {
    try { linkedTask = await api('/tasks/entry/' + taskReference); }
    catch (error) { linkedTaskError = error; }
  }
  if (!requestedArticle && !requestedPost && !taskReference && !eventReference &&
      !params.get('conversation') && !state.me.impersonated_by) {
    showIntroGreeting(state.me.full_name);
  }

  state.regionId = state.me.regions.length ? state.me.regions[0].id : null;
  // Участнику без управленческих регионов переключаться не на что — сразу
  // в личный кабинет. У federal/coordinator/superuser — свой собственный
  // кабинет по умолчанию (аналитика по всем регионам и т.п.), а не первый
  // попавшийся регион. У leader/cell_leader — как и раньше, сразу в их
  // единственный регион.
  // Открывается всегда личный кабинет — у всех, независимо от должности.
  // Раньше руководителя встречала сводка его отделения, а федерального —
  // аналитика: приложение начиналось с работы, а не с человека. В кабинет
  // управления теперь заходят сами, переключателем в шапке.
  if (state.me.has_personal_cabinet) {
    state.cabinetMode = 'personal';
    state.tab = 'home';
  } else if (hasOwnCabinet()) {
    // Сюда попадает только первый superuser на пустой системе: он заводится
    // до того, как появилось хоть одно отделение (utils/users.py::
    // ensure_superuser), и карточки в составе у него ещё нет физически —
    // класть её некуда. Как только отделения появились, ему заводят карточку,
    // и он открывается личным кабинетом, как все. На боевой системе таких
    // сейчас ноль.
    state.cabinetMode = 'own';
    state.tab = 'analytics';
  } else {
    state.cabinetMode = 'region';
    state.tab = 'dashboard';
  }

  if ((requestedArticle > 0 && Number.isSafeInteger(requestedArticle)) || (requestedPost > 0 && Number.isSafeInteger(requestedPost))) state.tab = state.me.has_personal_cabinet ? 'home' : 'news';
  if (linkedTask) {
    prepareTaskLink(linkedTask);
    state.tab = 'tasks';
  }
  const roomId = Number(params.get('conversation')), messageId = Number(params.get('message'));
  if ((state.me?.messenger_enabled || state.me?.impersonated_by) && Number.isSafeInteger(roomId) && roomId > 0) {
    state.tab = 'messenger';
    messengerLink = {id:roomId, message_id:Number.isSafeInteger(messageId) && messageId > 0 ? messageId : null};
  }
  if (eventReference && !taskReference && !requestedArticle && !requestedPost && state.tab !== 'messenger') {
    if (state.me.has_personal_cabinet && /^[1-9]\d*$/.test(eventReference) && Number.isSafeInteger(Number(eventReference))) {
      state.tab = 'myEvents';
      state.pendingEventLink = {id:Number(eventReference), scope:screenScopeKey()};
    } else toast('Событие недоступно');
    const url = new URL(location.href);
    url.searchParams.delete('event');
    history.replaceState(history.state, '', url.href);
  }
  renderImpersonationBanner();
  renderTabs();
  renderTab();
  if (requestedArticle > 0 && Number.isSafeInteger(requestedArticle)) articleUI.open(requestedArticle).catch(fail);
  else if (requestedPost > 0 && Number.isSafeInteger(requestedPost)) openLinkedPost(requestedPost);
  if (linkedTaskError || (taskReference && !linkedTask)) {
    const unavailable = !linkedTaskError || [403,404].includes(linkedTaskError.status);
    modal(unavailable ? 'Задача недоступна' : 'Задача не загрузилась',
      '<p>' + (unavailable ? 'Задачу удалили или она больше не назначена вам.' : 'Проверьте соединение и попробуйте ещё раз.') + '</p><div class="btn-row">' +
      (unavailable ? '' : '<button type="button" class="btn" id="linkedTaskRetry">Повторить</button>') +
      '<button type="button" class="btn btn--ghost" id="linkedTaskClose">В кабинет</button></div>', root => {
        root.querySelector('#linkedTaskClose').onclick = closeModal;
        const retry = root.querySelector('#linkedTaskRetry');
        if (retry) retry.onclick = () => { closeModal(true); boot().catch(fail); };
      });
  }
}

if (!window.CabinetStartup?.cancelled) boot().catch(() => {
  const intro = document.getElementById('intro');
  if (intro) intro.classList.add('intro--hidden');
  setView('<div class="card browser-login"><h2>Не удалось открыть кабинет</h2><p>Повторите загрузку. Если ошибка сохраняется, сообщите руководителю.</p><button class="btn" id="startupRetry">Попробовать снова</button></div>');
  document.getElementById('startupRetry').onclick = () => location.reload();
});

export {
  beginVkLogin, boot, disposeMessengerScreen, enterMessenger, finishStartup,
  currentDockSection, forgetMessengerAccount, goSection, hasOwnCabinet, hasManagement, isCorporant,
  loginSettings, logoutBrowser, usesBrowserSession, managementGuide,
  messengerOwner, needRegion, refreshMe, regionQueries, renderBrowserLogin,
  renderTab, renderTabs, returnFromRegion, scheduleCountersRefresh, state,
  switchCabinet, tabIcon, tabsConfig, view, wireMiniPairEntry, wireWorkQueue,
  workQueueHtml
};

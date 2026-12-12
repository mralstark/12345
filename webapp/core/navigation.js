import {
  disposeMessengerScreen, finishStartup, goSection, managementGuide, renderTab,
  returnFromRegion, state, tabsConfig,
  view, wireWorkQueue, workQueueHtml
} from "../app.js";
import {
  esc, fail,
  toast
} from "../ui/format.js";
import {
  modalBackgroundState,
  syncTelegramBack
} from "../ui/dialogs.js";
import {
  transactionForm
} from "../features/finance.js";
import {
  eventForm
} from "../features/events.js";
import {
  taskForm
} from "../features/tasks.js";


// --- Номер рендера экрана -------------------------------------------------
// Любой рендер асинхронный: пока он ждёт данные с сервера, человек успевает
// нажать другую вкладку и запустить следующий. Ответ первого приходит, когда
// на экране уже другое, — и затирает его: внизу подсвечена одна вкладка, а
// показано содержимое другой. Номер отсекает такие ответы — писать в #view
// вправе только самый свежий рендер.

let viewGen = 0;
let sessionRenderingInvalidated = false;

// Метка, которой сворачивается устаревший рендер. Именно бросаем, а не
// молча пропускаем запись: иначе рендерер пошёл бы дальше и навесил свои
// обработчики на узлы чужого, уже показанного экрана.
const STALE_RENDER = { stale: true };

// A retired release can no longer serve a lazily imported screen.
async function loadScreenModule(load) {
  try { return await load(); }
  catch (error) {
    void window.CabinetStartup?.assetFailed?.();
    throw error;
  }
}

const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
const opaquePagePreference = window.matchMedia('(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)');
const motionStyles = getComputedStyle(document.documentElement);
const motionDuration = (name) => Number.parseFloat(motionStyles.getPropertyValue('--motion-' + name)) || 0;
const MOTION = Object.freeze({
  easing: motionStyles.getPropertyValue('--system-ease').trim() || 'ease-out',
  section: motionDuration('section'),
  page: motionDuration('page'),
  lens: motionDuration('lens'),
  sheet: motionDuration('sheet'),
  dimmer: motionDuration('fade'),
  settle: motionDuration('reveal'),
  dismiss: motionDuration('dismiss'),
});
const elementMotions = new WeakMap();
const liveMotions = new Set();
function stopMotion(node) {
  const animation = node && elementMotions.get(node);
  if (animation) animation.cancel();
}
function animateSurface(node, keyframes, options) {
  stopMotion(node);
  if (!node || motionPreference.matches || typeof node.animate !== 'function') return null;
  const animation = node.animate(keyframes, {easing:MOTION.easing, ...options});
  elementMotions.set(node, animation); liveMotions.add(animation);
  const release = () => { liveMotions.delete(animation); if (elementMotions.get(node) === animation) elementMotions.delete(node); };
  animation.finished.then(release, release);
  return animation;
}
const reduceMotion = () => {
  if (!motionPreference.matches) return;
  finishPageTransition();
  liveMotions.forEach(animation => animation.cancel());
};
if (motionPreference.addEventListener) motionPreference.addEventListener('change', reduceMotion);
else if (motionPreference.addListener) motionPreference.addListener(reduceMotion);

// Session-only positions contain no profile data and never leave memory.
const screenPositions = new Map();
const cabinetSections = new Map();
let displayedScreenKey = null;
let displayedScopeKey = null;
let scrollTrackingPaused = false;
let restoreFrame = 0;
let pendingScrollPosition = null;
let pageTransition = null;
let pageSuspended = false;
let queuedNavigation = null;
let queuedRender = null;
let navigationDepth = 0;
let pendingScreenKey = null;
let pageLoading = null;
let disconnectFeed = null;
function registerFeedCleanup(callback) { disconnectFeed = callback; }
let pendingViewInert = null;
let pendingSectionAction = null;
function rememberSectionAction(value) { pendingSectionAction = value; }
function screenScopeKey() {
  return [state.me && state.me.id || 'entry', state.cabinetMode || 'personal',
    state.cabinetMode === 'region' ? state.regionId || '' : ''].join(':');
}
function screenKey() {
  const tab = state.cabinetMode === 'personal' && state.tab === 'news' ? 'home' : state.tab;
  return [state.me && state.me.id || 'entry', state.cabinetMode || 'personal',
    state.cabinetMode === 'region' ? state.regionId || '' : '', tab || '', tab === 'person' ? state.personId || '' : ''].join(':');
}
function settleScreenPosition() {
  const pending = pendingScrollPosition;
  pendingScrollPosition = null;
  if (!pending || pending.key !== displayedScreenKey || pending.gen !== undefined && pending.gen !== viewGen) return;
  if (pending.top !== null) window.scrollTo({top:pending.top, left:0, behavior:'instant'});
}
function rememberScreenPosition() {
  if (!displayedScreenKey || scrollTrackingPaused || view().dataset.skeleton === 'true' ||
      document.body.classList.contains('has-modal')) return;
  screenPositions.delete(displayedScreenKey);
  screenPositions.set(displayedScreenKey, Math.max(0, window.scrollY));
  if (screenPositions.size > 40) screenPositions.delete(screenPositions.keys().next().value);
}
window.addEventListener('scroll', rememberScreenPosition, {passive:true});
function prepareScreenRender() {
  settleScreenPosition();
  rememberScreenPosition();
  cancelAnimationFrame(restoreFrame);
  // Keep the previous page alive (including scrolling) while its successor
  // waits for data. Only the actual DOM exchange pauses scroll bookkeeping.
  scrollTrackingPaused = false;
}
function restoreScreenPosition(key, gen, top, afterRestore) {
  pendingScrollPosition = {key, gen, top};
  restoreFrame = requestAnimationFrame(() => {
    if (key !== displayedScreenKey || gen !== undefined && gen !== viewGen) return;
    settleScreenPosition();
    // Layout and fonts settle before passive scroll events can update memory.
    restoreFrame = requestAnimationFrame(() => {
      if (key !== displayedScreenKey || gen !== undefined && gen !== viewGen) return;
      scrollTrackingPaused = false;
      if (afterRestore) afterRestore();
    });
  });
}

// The browser reload replaces this document after a change of account.
function invalidateSessionRendering() {
  sessionRenderingInvalidated = true;
  viewGen++;
  queuedNavigation = null;
  queuedRender = null;
  pendingScreenKey = null;
  pendingSectionAction = null;
}

// Queue intent before changing application state. A fast third tap replaces
// the second queued tap, while the page already moving completes normally.
function requestNavigation(action) {
  if (sessionRenderingInvalidated) return;
  if (pageSuspended || document.visibilityState === 'hidden') { queuedNavigation = action; queuedRender = null; return; }
  if (pageTransition) finishPageTransition();
  queuedNavigation = null; queuedRender = null;
  navigationDepth++;
  try { action(); } finally { navigationDepth--; }
}
function flushNavigation() {
  if (pageTransition || pageSuspended || document.visibilityState === 'hidden') return;
  const navigation = queuedNavigation;
  const renderer = navigation ? null : queuedRender;
  queuedNavigation = null; queuedRender = null;
  if (navigation) requestNavigation(navigation);
  else if (renderer) startRender(renderer);
}
function clearPageLoading() {
  if (pageLoading) pageLoading.remove();
  pageLoading = null;
  if (pendingViewInert) {
    for (const entry of modalBackgroundState) {
      if (entry[0] === pendingViewInert.node) entry[1] = pendingViewInert.original;
    }
    pendingViewInert.node.inert = pendingViewInert.original || document.body.classList.contains('has-modal');
    pendingViewInert = null;
  }
}
function showPageLoading() {
  clearPageLoading();
  const node = view();
  const destination = screenKey();
  if (displayedScreenKey !== destination) {
    // Only the fresh server response may fill a private screen.
    setView('<div class="section-refresh" role="status">Загружаем…</div>' +
      '<div class="section-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>',
    viewGen, {skeleton:true});
    return;
  }
  node.setAttribute('aria-busy', 'true');
  if (node.dataset.skeleton === 'true') return;
  if (!displayedScreenKey || !node.children.length) {
    node.innerHTML = '<div class="screen-loading" role="status"><span class="screen-loading__spinner" aria-hidden="true"></span><span>Загрузка…</span></div>';
    return;
  }
  // Do not let controls from another region submit using the new region ID.
  // Navigation and scrolling remain available; this lock ends before motion.
  if (displayedScopeKey !== screenScopeKey()) {
    const modalBaseline = modalBackgroundState.find(entry => entry[0] === node);
    pendingViewInert = {node, original:modalBaseline ? modalBaseline[1] : node.inert}; node.inert = true;
  }
  pageLoading = document.createElement('div');
  pageLoading.className = 'page-loading';
  pageLoading.setAttribute('role', 'status');
  pageLoading.setAttribute('aria-label', 'Загрузка раздела');
  pageLoading.innerHTML = '<span class="screen-loading__spinner" aria-hidden="true"></span>';
  pageLoading.style.cssText = 'position:fixed;right:18px;top:' + Math.max(12, (document.querySelector('.topbar')?.getBoundingClientRect().bottom || 0) + 8) + 'px;pointer-events:none;z-index:30';
  document.body.appendChild(pageLoading);
}
function makePageGhost(node) {
  const rect = node.getBoundingClientRect();
  const headerBottom = Math.max(0, document.querySelector('.topbar')?.getBoundingClientRect().bottom || 0);
  const tabs = document.getElementById('tabs');
  const dockTop = tabs && !tabs.hidden && getComputedStyle(tabs).getPropertyValue('--rail').trim() !== '1' ? tabs.getBoundingClientRect().top : window.innerHeight;
  const bottom = dockTop > headerBottom ? Math.min(window.innerHeight, dockTop) : window.innerHeight;
  const shell = document.createElement('div');
  shell.className = 'page-ghost'; shell.inert = true; shell.setAttribute('aria-hidden', 'true');
  shell.style.cssText = 'position:fixed;pointer-events:none;overflow:hidden;contain:layout paint;z-index:2;left:0;right:0;top:' + headerBottom + 'px;height:' + Math.max(0,bottom-headerBottom) + 'px';
  const page = document.createElement('div');
  page.className = node.className + ' page-ghost__page';
  page.dataset.screen = node.dataset.screen || '';
  // IDs are removed so immediate renderer bindings can only find new nodes.
  // Retain the geometry of the few controls whose layout used an ID selector.
  const geometryProperties = ['display','grid-template-columns','grid-template-rows','gap','flex-direction','flex-grow','flex-shrink','flex-basis','align-items','justify-content',
    'margin-top','margin-right','margin-bottom','margin-left','padding-top','padding-right','padding-bottom','padding-left'];
  const idGeometry = Array.from(node.querySelectorAll('[id]'), child => {
    const box = child.getBoundingClientRect();
    const style = getComputedStyle(child);
    return [child, box.width, box.height, geometryProperties.map(property => [property,style.getPropertyValue(property)])];
  });
  for (const [child,width,height,properties] of idGeometry) {
    properties.forEach(([property,value]) => child.style.setProperty(property,value));
    if (width && height) { child.style.width = width + 'px'; child.style.height = height + 'px'; child.style.boxSizing = 'border-box'; }
  }
  for (const child of node.querySelectorAll('*')) {
    for (const attr of Array.from(child.attributes)) {
      if (attr.name === 'id' || attr.name === 'name' || attr.name === 'for' || attr.name === 'autofocus' || attr.name.startsWith('data-') || attr.name.startsWith('on')) child.removeAttribute(attr.name);
    }
    if (child.matches('button,input,select,textarea,a,[tabindex]')) child.tabIndex = -1;
  }
  while (node.firstChild) page.appendChild(node.firstChild);
  // Moving real image nodes preserves decoded resources and never fetches a
  // second copy. The fixed clipped layer is outside the document flow.
  page.style.cssText = 'position:absolute;left:' + rect.left + 'px;top:' + (rect.top-headerBottom) + 'px;width:' + rect.width + 'px;max-width:none;margin:0;min-height:' + rect.height + 'px;box-sizing:border-box;animation:none';
  shell.appendChild(page); document.body.appendChild(shell);
  return {shell, page};
}
function finishPageTransition() {
  const transition = pageTransition;
  if (!transition) return;
  settleScreenPosition();
  pageTransition = null;
  clearTimeout(transition.timer);
  for (const animation of transition.animations) animation.cancel();
  transition.ghost.shell.remove();
  transition.node.style.transform = '';
  transition.node.style.willChange = '';
  transition.node.removeAttribute('data-page-transition');
  document.body.classList.remove('page-transition-active');
  scrollTrackingPaused = false;
  // A synchronous setView is followed by renderer event bindings. Give them
  // their turn before executing the next requested navigation.
  Promise.resolve().then(flushNavigation);
}
function beginPageTransition(node, ghost, direction) {
  const sign = direction === 'left' ? -1 : 1;
  const distance = Math.max(1, Math.min(node.getBoundingClientRect().width, window.innerWidth));
  const nested = Boolean(direction);
  const duration = nested ? MOTION.page : MOTION.section;
  const transition = {node,ghost,animations:[],timer:0};
  pageTransition = transition;
  node.dataset.pageTransition = 'incoming';
  document.body.classList.add('page-transition-active');
  if (nested) node.style.transform = 'translate3d(' + (sign*distance) + 'px,0,0)';
  node.style.willChange = nested ? 'transform' : 'opacity';
  // The document clips horizontal overflow. A clip-path here would create a
  // backdrop root and flatten glass panels until the transition ends.
  transition.timer = setTimeout(finishPageTransition, duration + 180);
  return () => {
    if (pageTransition !== transition) return;
    if (motionPreference.matches || pageSuspended || document.visibilityState === 'hidden') { finishPageTransition(); return; }
    const options = nested ? {duration} : {duration, easing:'linear'};
    // Keep headings from the two screens from showing through each other.
    const swap = .43;
    const outgoingFrames = nested
      ? [{transform:'translate3d(0,0,0)'}, {transform:'translate3d(' + (-sign*distance) + 'px,0,0)'}]
      : [{opacity:1, easing:'ease-in'}, {opacity:0, offset:swap}, {opacity:0}];
    const incomingFrames = nested
      ? [{transform:'translate3d(' + (sign*distance) + 'px,0,0)'}, {transform:'translate3d(0,0,0)'}]
      : [{opacity:0}, {opacity:0, offset:swap, easing:MOTION.easing}, {opacity:1}];
    const outgoing = animateSurface(ghost.page, outgoingFrames, options);
    const incoming = animateSurface(node, incomingFrames, options);
    transition.animations = [outgoing,incoming].filter(Boolean);
    if (!transition.animations.length) { finishPageTransition(); return; }
    Promise.all(transition.animations.map(animation => animation.finished.catch(() => {}))).then(() => { if (pageTransition === transition) finishPageTransition(); });
  };
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') finishPageTransition();
  else flushNavigation();
});
window.addEventListener('pagehide', () => {
  pageSuspended = true;
  finishPageTransition();
  if (pageLoading) pageLoading.remove();
  pageLoading = null;
  // The page can return from bfcache before its pending request resolves.
  // Keep old-region controls inert until their replacement (or error page).
});
window.addEventListener('pageshow', () => {
  pageSuspended = false;
  if (pendingScreenKey && view().getAttribute('aria-busy') === 'true') showPageLoading();
  flushNavigation();
});
let pageViewportWidth = window.innerWidth;
window.addEventListener('resize', () => {
  const width = window.innerWidth;
  if (Math.abs(width - pageViewportWidth) > 1) finishPageTransition();
  pageViewportWidth = width;
}, {passive:true});

// Единственная дверь к рендеру экрана: поднимает номер и отдаёт его
// рендереру, чтобы тот пометил им свою запись.
function startRender(renderer, navigation = false) {
  if (sessionRenderingInvalidated) return;
  if (pageTransition || pageSuspended || document.visibilityState === 'hidden') { if (!queuedNavigation) queuedRender = renderer; return; }
  // An old page remains visible while a destination fetches. Its local
  // refresh must not replace that destination with the old renderer.
  if (!navigation && !navigationDepth && pendingScreenKey && pendingScreenKey !== displayedScreenKey) return;
  prepareScreenRender();
  const gen = ++viewGen;
  pendingScreenKey = screenKey();
  Promise.resolve()
    .then(() => renderer(gen))
    .then(async () => {
      const action = pendingSectionAction;
      if (!action || gen !== viewGen || action.scope !== screenScopeKey() || action.section !== state.tab) return;
      pendingSectionAction = null;
      const control = document.getElementById(action.control);
      if (!control) { toast(action.section === 'members' ? 'Новых покупок больше нет.' : 'Это действие сейчас недоступно в выбранном кабинете.'); return; }
      if (action.section === 'finance') {
        await transactionForm(action.kind);
      } else if (action.section === 'tasks') await taskForm();
      else if (action.section === 'events') await eventForm(null);
      else if (action.section === 'members') control.click();
    })
    .catch((error) => {
      if (error === STALE_RENDER || gen !== viewGen) return;
      if (view().getAttribute('aria-busy') === 'true') {
        setView('<section class="card" role="alert"><h2 class="card__title">Не удалось загрузить раздел</h2>' +
          '<p class="row__sub">Проверьте соединение и повторите попытку. Можно также открыть другой раздел внизу.</p>' +
          '<button class="btn" id="retrySection">Попробовать снова</button></section>', gen);
        document.getElementById('retrySection').onclick = renderTab;
      } else { pendingScreenKey = null; clearPageLoading(); scrollTrackingPaused = false; fail(error); }
    });
}

// gen — номер рендера, от имени которого идёт запись. Без него (вызов не из
// рендерера — например, фатальная ошибка при запуске) пишем всегда.
// Only navigation moves pages. Local updates (like a task checkbox) stay in
// place; both pages share one timeline and one last-intent queue.
let lastRenderedTab = null;
let lastRenderedCabinet = null;
let fieldLabelSequence = 0;

function associateFieldLabels(root) {
  root.querySelectorAll('.field label').forEach((label) => {
    if (label.htmlFor || label.control) return;
    const field = label.closest('.field');
    const controls = field.querySelectorAll('input:not([type="hidden"]), select, textarea');
    if (controls.length !== 1) return;
    const control = controls[0];
    if (!control.id) control.id = 'cabinet-field-' + (++fieldLabelSequence);
    label.htmlFor = control.id;
  });
}

function setView(html, gen, {skeleton = false} = {}) {
  if (sessionRenderingInvalidated || (gen !== undefined && gen !== viewGen)) throw STALE_RENDER;
  if (disconnectFeed) { disconnectFeed(); disconnectFeed = null; }
  disposeMessengerScreen();
  finishStartup();
  const node = view();
  const cabinet = (state.cabinetMode || 'personal') + ':' + (state.regionId || '');
  const changed = lastRenderedTab !== state.tab || lastRenderedCabinet !== cabinet;
  const from = tabDirection(lastRenderedTab, state.tab);
  const nextScreenKey = screenKey();
  const nextScopeKey = screenScopeKey();
  if (!scrollTrackingPaused) rememberScreenPosition();
  const screenChanged = displayedScreenKey !== nextScreenKey;
  let restoreTop = null;
  if (skeleton) restoreTop = 0;
  else if (screenChanged || node.dataset.skeleton === 'true') restoreTop = screenPositions.get(nextScreenKey) || 0;
  const returnViewFocus = screenChanged && node.contains(document.activeElement);
  clearPageLoading();
  const canSlide = changed && displayedScreenKey && displayedScopeKey === nextScopeKey && node.children.length &&
    (from || !opaquePagePreference.matches) && !motionPreference.matches && !pageSuspended &&
    document.visibilityState !== 'hidden' && typeof node.animate === 'function';
  const ghost = canSlide && node.dataset.screen !== 'messenger' && !node.querySelector('.ball-course') ? makePageGhost(node) : null;
  scrollTrackingPaused = true;
  displayedScreenKey = nextScreenKey;
  displayedScopeKey = nextScopeKey;
  if (!skeleton) pendingScreenKey = null;
  lastRenderedTab = state.tab;
  lastRenderedCabinet = cabinet;
  if (skeleton) {
    node.dataset.skeleton = 'true';
    node.setAttribute('aria-busy', 'true');
  } else {
    delete node.dataset.skeleton;
    node.removeAttribute('aria-busy');
  }
  node.dataset.screen = state.tab || '';
  syncTelegramBack();
  const section = state.me && gen !== undefined && tabsConfig().find((item) => item.id === state.tab);
  const hasOwnHeading = ['profile', 'person', 'academyManage', 'reports', 'messenger'].includes(state.tab);
  const sectionTitle = section?.label || (state.tab === 'funding' ? 'Финансирование' : '');
  const homeActions = state.me && state.cabinetMode === 'personal' && state.tab === 'home' ? workQueueHtml() : '';
  const header = skeleton && !homeActions ? '' : (sectionTitle && !hasOwnHeading
    ? '<header class="screen-heading"><h1>' + esc(sectionTitle) + '</h1></header>' : '') + managementGuide();
  const currentHomeActions = homeActions && !screenChanged && node.querySelector(':scope > .work-queue');
  const template = currentHomeActions && document.createElement('template');
  if (template) template.innerHTML = homeActions;
  if (currentHomeActions && currentHomeActions.isEqualNode(template.content.firstElementChild)) {
    // Keep an already focused or pressed home button mounted while the
    // independent news response replaces the rest of the screen.
    for (const child of [...node.childNodes]) if (child !== currentHomeActions) child.remove();
    currentHomeActions.insertAdjacentHTML('beforebegin', header);
    currentHomeActions.insertAdjacentHTML('afterend', html);
  } else {
    node.innerHTML = header + homeActions + html;
    if (homeActions) wireWorkQueue();
  }
  associateFieldLabels(node);
  on('[data-section-go]', 'click', event => goSection(event.currentTarget.dataset.sectionGo), node);
  const managementBack = node.querySelector('#backToManagement');
  if (managementBack) managementBack.onclick = returnFromRegion;
  // WAAPI owns the surface transform, so CSS never runs a second animation.
  node.classList.remove('view--enter', 'view--from-right', 'view--from-left');
  node.style.animation = 'none';
  const startMotion = ghost ? beginPageTransition(node, ghost, from) : null;
  restoreScreenPosition(nextScreenKey, gen, restoreTop, () => {
    if (returnViewFocus && document.activeElement === document.body && !document.body.classList.contains('has-modal')) {
      if (!node.hasAttribute('tabindex')) node.tabIndex = -1;
      node.focus({preventScroll:true});
    }
    if (startMotion) startMotion();
  });
}

// Only a move into or out of a detail page has spatial direction.
function tabDirection(before, after) {
  if (!before || before === after) return '';
  const parents = {shop:'profile', funding:'finance', person:state.personBackTab || 'home'};
  if (parents[after] === before) return 'right';
  if (parents[before] === after) return 'left';
  return '';
}
function on(selector, event, handler, root) {
  (root || document).querySelectorAll(selector).forEach((node) => {
    if (node.closest('.page-ghost')) return;
    if (event !== 'click' || node.tagName !== 'BUTTON') {
      node.addEventListener(event, handler);
      if (event === 'click' && node.matches('.row--clickable, .row--tap')) {
        if (!node.hasAttribute('tabindex')) node.tabIndex = 0;
        if (node.tagName !== 'TR' && !node.hasAttribute('role')) node.setAttribute('role', 'button');
        node.addEventListener('keydown', (action) => {
          if (action.target === node && (action.key === 'Enter' || action.key === ' ')) {
            action.preventDefault(); node.click();
          }
        });
      }
      return;
    }
    let busy = false;
    node.addEventListener(event, async (action) => {
      if (busy) return;
      busy = true; const disabled = node.disabled; node.disabled = true;
      try { await handler(action); } catch (error) { if (error !== STALE_RENDER) fail(error); }
      finally { busy = false; if (node.isConnected) node.disabled = disabled; }
    });
  });
}

export {
  MOTION, STALE_RENDER, animateSurface, associateFieldLabels, cabinetSections,
  displayedScreenKey, finishPageTransition, invalidateSessionRendering, loadScreenModule, motionPreference, on, pageTransition,
  pendingSectionAction, pendingViewInert, registerFeedCleanup, rememberSectionAction,
  requestNavigation, screenKey, screenScopeKey, setView, showPageLoading,
  startRender, stopMotion,
  viewGen
};

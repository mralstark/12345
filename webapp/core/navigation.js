import {
  currentDockSection, disposeMessengerScreen, finishStartup, goSection, managementGuide, renderTab,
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
import { reportDestination } from "./report-navigation.js";
import "../ui/glass-segments.js";
import { takeBackOffset } from "../ui/gestures.js";
import { profileAvatar } from "../features/profile.js";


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

export function ensureWorkspace(name, ready) {
  if (ready()) return Promise.resolve();
  return window.CabinetModules ? window.CabinetModules.ensure(name) : Promise.reject(new Error('Workspace unavailable'));
}

async function loadScreenModule(load) {
  try { return await load(); }
  catch (error) {
    void window.CabinetStartup?.assetFailed?.();
    // Failed imports can remain rejected in this document's module map.
    // Distinguish that case from a failed API read or a failed write.
    throw Object.assign(new Error('Файлы раздела не загрузились.', {cause:error}), {moduleFailed:true});
  }
}

const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
const motionStyles = getComputedStyle(document.documentElement);
const motionDuration = (name) => Number.parseFloat(motionStyles.getPropertyValue('--motion-' + name)) || 0;
const MOTION = Object.freeze({
  easing: motionStyles.getPropertyValue('--system-ease').trim() || 'ease-out',
  control: motionDuration('control'),
  section: motionDuration('section'),
  page: motionDuration('page'),
  lens: motionDuration('lens'),
  sheet: motionDuration('sheet'),
  dimmer: motionDuration('fade'),
  settle: motionDuration('reveal'),
  dismiss: motionDuration('dismiss'),
});
const sectionEasing = motionStyles.getPropertyValue('--section-ease').trim() || MOTION.easing;

function getViewportTopInset() {
  return Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
}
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
// An inner page moves beneath its stationary controls. Filters only shift
// the results a short distance, so repeated switches keep their context.
function slideContent(node, direction, {detail = false} = {}) {
  if (!direction || !node?.isConnected || motionPreference.matches || pageTransition ||
      pageSuspended || document.visibilityState === 'hidden' || !node.offsetWidth) return;
  const distance = detail ? node.offsetWidth : Math.min(64, node.offsetWidth * .16);
  const start = direction === 'left' ? -distance : distance;
  return animateSurface(node, [
    {transform:'translate3d(' + start + 'px,0,0)', opacity:detail ? 1 : .5},
    {transform:'translate3d(0,0,0)', opacity:1},
  ], {duration:detail ? MOTION.page : MOTION.section, easing:sectionEasing});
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
let disconnectView = null;
function registerViewCleanup(callback) { disconnectView = callback; }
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
  finishPageTransition();
  clearPageLoading();
  viewGen++;
  queuedNavigation = null;
  queuedRender = null;
  pendingScreenKey = null;
  pendingSectionAction = null;
}

// Settle an interrupted cover before the next navigation changes state.
function requestNavigation(action, fromDock = false) {
  if (sessionRenderingInvalidated) return;
  if (pageSuspended || document.visibilityState === 'hidden') { queuedNavigation = action; queuedRender = null; return; }
  // Keep the outgoing cover and incoming page in sync on rapid tab taps.
  // Only finish the interrupted tail faster. A single tap keeps the full slide.
  if (fromDock && pageTransition && !motionPreference.matches) {
    queuedNavigation = action;
    queuedRender = null;
    hurryPageTransition(pageTransition);
    return;
  }
  if (pageTransition) finishPageTransition();
  queuedNavigation = null; queuedRender = null;
  navigationDepth++;
  try { action(); } finally { navigationDepth--; }
}
function hurryPageTransition(transition) {
  // The next tap can arrive during scroll restoration, before the first frame.
  if (transition.finishing || !transition.animations.length) return;
  if (transition.animations.some(a => typeof a.updatePlaybackRate !== 'function')) {
    finishPageTransition();
    return;
  }
  transition.finishing = true;
  const remaining = transition.duration - (transition.animations[0].currentTime || 0);
  for (const animation of transition.animations) animation.updatePlaybackRate(Math.max(1, remaining / 40));
  clearTimeout(transition.timer);
  transition.timer = setTimeout(() => {
    if (pageTransition === transition) finishPageTransition();
  }, 80);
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
  if (displayedScreenKey !== destination && displayedScopeKey !== screenScopeKey()) {
    // Only the fresh server response may fill a private screen.
    setView('<div class="section-refresh" role="status">Загружаем…</div>' +
      '<div class="section-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>',
    viewGen, {skeleton:true});
    return;
  }
  // Slide the destination shell immediately. Its data can arrive during the
  // slide, without blocking navigation or starting a second transition.
  const active = document.querySelector('#tabs .tab--active[data-tab]');
  if (displayedScreenKey !== destination && displayedPage && active?.dataset.tab === state.tab &&
      displayedPage.tab === displayedPage.section && !displayedPage.parent) {
    const label = active.title || active.getAttribute('aria-label');
    setView('<header class="screen-heading"><h1>' + esc(label) + '</h1></header>' +
      '<div class="section-skeleton" role="status" aria-label="Загрузка раздела"><span></span><span></span><span></span></div>',
      viewGen, {skeleton:true, enteringTab:true});
    return;
  }
  node.setAttribute('aria-busy', 'true');
  if (node.dataset.skeleton === 'true') return;
  if (!displayedScreenKey || !node.children.length) {
    node.innerHTML = '<div class="screen-loading" role="status"><span class="screen-loading__spinner" aria-hidden="true"></span><span>Загрузка…</span></div>';
    return;
  }
  // Keep the outgoing section visible while the target loads. Its controls
  // must not run after the selected section has changed.
  if (displayedScreenKey !== destination) {
    const modalBaseline = modalBackgroundState.find(entry => entry[0] === node);
    pendingViewInert = {node, original:modalBaseline ? modalBaseline[1] : node.inert,
      hadFocus:node.contains(document.activeElement)};
    node.inert = true;
  }
  pageLoading = document.createElement('div');
  pageLoading.className = 'page-loading';
  pageLoading.setAttribute('role', 'status');
  pageLoading.setAttribute('aria-label', 'Загрузка раздела');
  pageLoading.innerHTML = '<span class="screen-loading__spinner" aria-hidden="true"></span>';
  document.body.appendChild(pageLoading);
}
function makePageGhost(node, backOffset) {
  const rect = node.getBoundingClientRect();
  const viewport = window.visualViewport;
  const top = Math.max(getViewportTopInset(), viewport?.offsetTop || 0);
  const bottom = viewport ? Math.min(window.innerHeight, viewport.offsetTop + viewport.height) : window.innerHeight;
  const shell = document.createElement('div');
  shell.className = 'page-ghost'; shell.inert = true; shell.setAttribute('aria-hidden', 'true');
  shell.style.top = top + 'px';
  shell.style.height = Math.max(0, bottom - top) + 'px';
  shell.style.setProperty('--page-cover-top', top + 'px');
  shell.style.setProperty('--page-cover-scene-height', window.innerHeight + 'px');
  const page = document.createElement('div');
  page.className = node.className + ' page-ghost__page';
  page.dataset.screen = node.dataset.screen || '';
  // Offscreen batches cannot enter the vertically clipped outgoing page.
  // Leave their exact height in place before scrubbing controls and IDs.
  const blocks = Array.from(node.querySelectorAll('[data-transition-block]'), block =>
    [block, block.getBoundingClientRect()]);
  for (const [block, bounds] of blocks) {
    if (bounds.bottom >= top && bounds.top <= bottom) continue;
    block.style.height = bounds.height + 'px';
    block.replaceChildren();
  }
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
  for (const media of node.querySelectorAll('audio,video')) media.pause();
  for (const frame of node.querySelectorAll('iframe')) {
    const bounds = frame.getBoundingClientRect();
    const placeholder = document.createElement('div');
    placeholder.className = 'page-ghost__media';
    placeholder.style.width = bounds.width + 'px';
    placeholder.style.height = bounds.height + 'px';
    frame.replaceWith(placeholder);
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
  page.style.cssText = 'position:absolute;left:' + (rect.left + backOffset) + 'px;top:' + (rect.top - top) + 'px;width:' + rect.width + 'px;max-width:none;margin:0;min-height:' + rect.height + 'px;box-sizing:border-box;animation:none';
  const cover = document.createElement('div');
  cover.className = 'page-cover';
  cover.innerHTML = '<div class="page-cover__scene"></div>';
  shell.append(page, cover);
  document.body.appendChild(shell);
  return {shell, page, cover, backOffset};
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
  transition.node.removeAttribute('data-page-transition');
  scrollTrackingPaused = false;
  document.dispatchEvent(new Event('cabinet:section-settled'));
  // A synchronous setView is followed by renderer event bindings. Give them
  // their turn before executing the next requested navigation.
  Promise.resolve().then(flushNavigation);
}
function beginPageTransition(node, ghost, direction, detail, swipe = false) {
  const sign = direction === 'left' ? -1 : 1;
  const width = document.documentElement.clientWidth;
  const start = 'translate3d(' + (ghost.backOffset + sign * width) + 'px,0,0)';
  const duration = ghost.backOffset ? Math.max(100, (swipe ? MOTION.section : MOTION.dismiss) * (1 - Math.abs(ghost.backOffset) / width))
    : detail ? MOTION.page : MOTION.section;
  const transition = {node,ghost,animations:[],timer:0,duration};
  pageTransition = transition;
  node.dataset.pageTransition = 'incoming';
  node.style.transform = ghost.cover.style.transform = start;
  transition.timer = setTimeout(finishPageTransition, duration + 180);
  const frames = [{transform:start}, {transform:'translate3d(0,0,0)'}];
  transition.animations = [ghost.cover, node].map(surface => animateSurface(surface, frames,
    {duration, easing:sectionEasing, fill:'forwards'})).filter(Boolean);
  if (swipe) {
    const outgoing = animateSurface(ghost.page, [
      {transform:'translate3d(0,0,0)'}, {transform:'translate3d(' + (-sign * width - ghost.backOffset) + 'px,0,0)'}
    ], {duration, easing:sectionEasing, fill:'forwards'});
    if (outgoing) transition.animations.push(outgoing);
  }
  if (!transition.animations.length) { finishPageTransition(); return; }
  if (queuedNavigation) hurryPageTransition(transition);
  Promise.all(transition.animations.map(animation => animation.finished.catch(() => {}))).then(() => { if (pageTransition === transition) finishPageTransition(); });
}
window.addEventListener('resize', finishPageTransition, {passive:true});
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
      if (action.section === 'members') { control.click(); return; }
      const load = {
        finance: () => import('../features/finance.js'),
        tasks: () => import('../features/tasks.js'),
        events: () => import('../features/events.js'),
      }[action.section];
      if (!load) return;
      const module = await loadScreenModule(load);
      if (gen !== viewGen || action.scope !== screenScopeKey() || action.section !== state.tab) return;
      if (action.section === 'finance') await module.transactionForm(action.kind);
      else if (action.section === 'tasks') await module.taskForm();
      else await module.eventForm(null);
    })
    .catch((error) => {
      if (error === STALE_RENDER || gen !== viewGen) return;
      if (error?.moduleFailed && view().getAttribute('aria-busy') === 'true') {
        setView('<section class="card" role="alert"><h2 class="card__title">Раздел не загрузился</h2>' +
          '<p class="row__sub" id="assetRetryHint">Проверьте связь. Можно заново открыть кабинет или выбрать другой раздел.</p>' +
          '<button class="btn" type="button" id="retryModule">Открыть заново</button></section>', gen, {failed:true});
        const button = document.getElementById('retryModule');
        button.onclick = () => {
          if (gen !== viewGen) return;
          if (window.CabinetStartup?.unfinished?.()) {
            document.getElementById('assetRetryHint').textContent = 'Сначала завершите сохранение.';
            return;
          }
          const url = new URL(location.href);
          if (state.pendingEventLink?.scope === screenScopeKey()) url.searchParams.set('event', state.pendingEventLink.id);
          location.replace(url.href);
        };
      } else if (view().getAttribute('aria-busy') === 'true') {
        setView('<section class="card" role="alert"><h2 class="card__title">Не удалось загрузить раздел</h2>' +
          '<p class="row__sub">Проверьте соединение и повторите попытку. Можно также открыть другой раздел внизу.</p>' +
          '<button class="btn" id="retrySection"' + (error?.network === true ? ' data-network-retry' : '') +
          '>Попробовать снова</button></section>', gen, {failed:true});
        document.getElementById('retrySection').onclick = renderTab;
      } else { pendingScreenKey = null; clearPageLoading(); scrollTrackingPaused = false; fail(error); }
    });
}

// gen — номер рендера, от имени которого идёт запись. Без него (вызов не из
// рендерера — например, фатальная ошибка при запуске) пишем всегда.
// Only navigation moves pages. Local updates (like a task checkbox) stay in
// place; both pages share one timeline and one last-intent queue.
let displayedPage = null;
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

function setView(html, gen, {skeleton = false, enteringTab = false, failed = false, direction = '', detail = false} = {}) {
  if (sessionRenderingInvalidated || (gen !== undefined && gen !== viewGen)) throw STALE_RENDER;
  if (disconnectView) { disconnectView(); disconnectView = null; }
  finishStartup(failed);
  const node = view();
  const swipe = enteringTab && node.hasAttribute('data-tab-swipe');
  const backOffset = takeBackOffset(node);
  const sections = state.me && gen !== undefined ? tabsConfig() : [];
  const page = currentPage();
  // A local direction only applies within the same page. A late request or
  // skipped tap never becomes the starting point for the next slide.
  if (displayedPage && displayedPage.tab !== page.tab) {
    ({direction, detail} = pageMotion(displayedPage, page, sections));
  }
  const nextScreenKey = screenKey();
  const nextScopeKey = screenScopeKey();
  if (!scrollTrackingPaused) rememberScreenPosition();
  const screenChanged = displayedScreenKey !== nextScreenKey;
  let restoreTop = null;
  if (skeleton) restoreTop = 0;
  else if (screenChanged || node.dataset.skeleton === 'true') restoreTop = screenPositions.get(nextScreenKey) || 0;
  const returnViewFocus = screenChanged && (node.contains(document.activeElement) || pendingViewInert?.hadFocus);
  clearPageLoading();
  const canSlide = direction && (!skeleton || enteringTab) && displayedScreenKey && displayedScopeKey === nextScopeKey && node.children.length &&
    !node.dataset.skeleton && !motionPreference.matches && !pageSuspended &&
    document.visibilityState !== 'hidden' && typeof node.animate === 'function';
  const ghost = canSlide ? makePageGhost(node, swipe || direction === 'left' ? backOffset : 0) : null;
  disposeMessengerScreen({preserveView:Boolean(ghost)});
  scrollTrackingPaused = true;
  displayedScreenKey = nextScreenKey;
  displayedScopeKey = nextScopeKey;
  if (!skeleton) pendingScreenKey = null;
  displayedPage = page;
  if (skeleton) {
    node.dataset.skeleton = 'true';
    node.setAttribute('aria-busy', 'true');
  } else {
    delete node.dataset.skeleton;
    node.removeAttribute('aria-busy');
  }
  node.dataset.screen = state.tab || '';
  syncTelegramBack();
  const section = sections.find(item => item.id === state.tab);
  const hasOwnHeading = ['profile', 'person', 'academyManage', 'reports', 'messenger'].includes(state.tab);
  const sectionTitle = section?.label || (state.tab === 'funding' ? 'Финансирование' : '');
  const region = state.cabinetMode === 'region' && state.me?.regions?.find(r => r.id === state.regionId);
  const context = region && !skeleton
    ? '<span class="screen-region">' + esc([region.name, state.me.cell?.name].filter(Boolean).join(' · ')) + '</span>' : '';
  const homeActions = !skeleton && state.me && state.cabinetMode === 'personal' && state.tab === 'home' ? workQueueHtml() : '';
  const profileLink = homeActions
    ? '<button class="home-profile" type="button" title="Профиль" data-section-go="profile"><span class="sr-only">Открыть профиль </span>' +
      profileAvatar(null, state.me.full_name) + '</button>'
    : '';
  const header = skeleton && !homeActions ? '' : (sectionTitle && !hasOwnHeading
    ? '<header class="screen-heading"><h1>' + esc(sectionTitle) + '</h1>' + (profileLink || context) + '</header>' : '') + managementGuide();
  const currentHomeActions = homeActions && !screenChanged && node.querySelector(':scope > .work-queue');
  const template = currentHomeActions && document.createElement('template');
  if (template) template.innerHTML = header + homeActions;
  const keepHomeHeader = currentHomeActions && currentHomeActions.isEqualNode(template.content.lastElementChild) &&
    currentHomeActions.previousElementSibling?.isEqualNode(template.content.firstElementChild);
  if (keepHomeHeader) {
    // Neither the profile button nor the shortcuts should disappear under a
    // finger or lose keyboard focus when the independent feed request settles.
    while (currentHomeActions.nextSibling) currentHomeActions.nextSibling.remove();
    currentHomeActions.insertAdjacentHTML('afterend', html);
  } else {
    node.innerHTML = header + homeActions + html;
    if (homeActions) wireWorkQueue();
  }
  associateFieldLabels(node);
  on(keepHomeHeader ? '[data-section-go]:not(.home-profile)' : '[data-section-go]',
    'click', event => goSection(event.currentTarget.dataset.sectionGo), node);
  const managementBack = node.querySelector('#backToManagement');
  if (managementBack) managementBack.onclick = returnFromRegion;
  if (!skeleton && !failed && gen === viewGen && state.me) {
    // Let synchronous renderer bindings finish before reporting the visible view.
    queueMicrotask(() => {
      if (gen === viewGen && state.me && screenKey() === nextScreenKey && !sessionRenderingInvalidated) {
        window.dispatchEvent(new Event('cabinet:view-ready'));
      }
    });
  }
  if (ghost) beginPageTransition(node, ghost, direction, detail, swipe);
  restoreScreenPosition(nextScreenKey, gen, restoreTop, () => {
    if (returnViewFocus && document.activeElement === document.body && !document.body.classList.contains('has-modal')) {
      if (!node.hasAttribute('tabindex')) node.tabIndex = -1;
      node.focus({preventScroll:true});
    }
  });
  // A nested panel may finish loading after the first scroll restoration.
  return restoreTop;
}

function currentPage() {
  const tab = state.tab === 'profile' && state.profileEdit ? 'profileEdit' : state.tab;
  const section = currentDockSection();
  // The report's Back action consumes its origin before the return renders.
  const parent = tab === 'reports' && state.me ? reportDestination().tab : tab !== section ? section : null;
  return {tab, section, parent};
}

function pageMotion(before, after, sections) {
  if (after.parent === before.tab) return {direction:'right', detail:true};
  if (before.parent === after.tab) return {direction:'left', detail:true};
  // Compare the full cabinet order, including destinations behind «Разделы».
  // A detail page keeps the position of its highlighted dock section.
  const from = sections.findIndex(item => item.id === before.section);
  const to = sections.findIndex(item => item.id === after.section);
  return {direction:to >= 0 && to < from ? 'left' : 'right', detail:false};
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
  displayedScreenKey, finishPageTransition, getViewportTopInset, invalidateSessionRendering, loadScreenModule, motionPreference, on, pageTransition,
  pendingSectionAction, pendingViewInert, registerViewCleanup, rememberSectionAction,
  requestNavigation, screenKey, screenScopeKey, setView, showPageLoading,
  slideContent, startRender, stopMotion,
  viewGen
};

import {
  tg,
  vkMini
} from "../platform/host.js";
import {
  goSection, hasOwnCabinet, returnFromRegion, state, tabIcon,
  view
} from "../app.js";
import {
  compactAction, esc
} from "./format.js";
import {
  MOTION, animateSurface, associateFieldLabels, displayedScreenKey, finishPageTransition, motionPreference, pageTransition, pendingViewInert,
  screenKey, startRender, stopMotion,
  viewGen
} from "../core/navigation.js";
import { installNavigationSwipe } from "./gestures.js";
import {
  backFromReport
} from "../core/report-navigation.js";
import {
  renderProfile
} from "../features/profile.js";
import {
  backFromPerson
} from "../features/feed.js";


// --- Модальные окна -------------------------------------------------------

// Кнопка, которая срабатывает один раз за отправку. Без этого человек,
// не увидев отклика, жмёт снова — однажды так вышло двенадцать одинаковых
// постов за полминуты. Пока запрос идёт, кнопка выключена и говорит об этом.
function submitOnce(button, label, handler) {
  if (!button) return;
  let busy = false;
  button.onclick = async () => {
    if (busy) return;
    const caption = button.querySelector('.compact-action__label') || button;
    const original = caption.textContent;
    busy = true;
    button.disabled = true;
    if (caption !== button) button.setAttribute('aria-busy', 'true');
    caption.textContent = label;
    try {
      await handler();
    } finally {
      // Модалка могла уже закрыться — тогда возвращать нечего.
      if (button.isConnected) {
        busy = false;
        button.disabled = false;
        if (caption !== button) button.removeAttribute('aria-busy');
        caption.textContent = original;
      }
    }
  };
}

// Что нужно сделать при закрытии окна — каким бы способом его ни закрыли.
// Кнопке «Отмена» можно навесить обработчик, а крестику и щелчку по фону
// нельзя: их рисует само окно. Форма новости держит ссылки на выбранные
// фотографии, и отпускать их надо в любом случае.
let modalCleanups = [];
let modalReturnFocus = null;
let modalRevision = 0;
function pendingUiCheckpoint() { return {generation:viewGen, revision:modalRevision}; }
function isUiCheckpointCurrent(checkpoint) { return checkpoint.generation === viewGen && checkpoint.revision === modalRevision; }
let modalBackgroundState = [];
let pointerModalOpener = null;
let pointerModalOpenerAt = 0;
let pointerPoint = null;
// Safari does not focus buttons on pointer clicks. Remember the actual
// activating control so closing a dialog still returns keyboard focus.
document.addEventListener('pointerdown', (event) => {
  pointerModalOpener = event.target.closest('button, a[href], [role="button"]');
  pointerModalOpenerAt = performance.now();
  pointerPoint = pointerModalOpener?.matches('.row--clickable, .row--tap, .calendar__day, .work-queue__item, [data-member], [data-my-event], [data-event], [data-task]')
    ? {x:event.clientX, y:event.clientY} : null;
}, {capture: true, passive: true});
document.addEventListener('keydown', () => { pointerPoint = null; }, true);

function onModalClose(handler) {
  modalCleanups.push(handler);
}

// Only the frontmost layer owns Telegram Back. A photo can sit over a
// reader or a sheet; dismissing it must leave the underlying state intact.
const telegramBack = tg && tg.initData && (!tg.isVersionAtLeast || tg.isVersionAtLeast('6.1')) && tg.BackButton;
const backLayers = [];
// The host handles Back inside a Mini App. A regular tab gets a same-document
// entry while a detail or dialog is open, including a dialog above a detail.
const browserHistory = !tg?.initData && !vkMini;
const historyFlag = 'academistDetail';
const documentHistoryId = crypto.randomUUID?.() || String(Math.random());
function forgetOldEntry() {
  if (!history.state?.[historyFlag] || history.state[historyFlag] === documentHistoryId) return;
  const clean = {...history.state}; delete clean[historyFlag];
  try { history.replaceState(clean, ''); } catch (_) {}
}
if (browserHistory) forgetOldEntry();
let consumingEntry = false;
let syncQueued = false;
let historySuspended = false;
function suspendBrowserBack() { historySuspended = true; }

function syncBrowserHistory() {
  if (!browserHistory || historySuspended || syncQueued) return;
  syncQueued = true;
  queueMicrotask(() => {
    syncQueued = false;
    if (historySuspended || consumingEntry) return;
    const needsBack = Boolean(currentBackAction());
    const hasEntry = history.state?.[historyFlag] === documentHistoryId;
    try {
      if (needsBack && !hasEntry) history.pushState({...history.state, [historyFlag]:documentHistoryId}, '');
      else if (!needsBack && hasEntry) {
        consumingEntry = true;
        history.back();
      }
    } catch (_) { consumingEntry = false; }
  });
}
if (browserHistory) window.addEventListener('popstate', () => {
  if (historySuspended) return;
  if (consumingEntry) { consumingEntry = false; syncBrowserHistory(); return; }
  // A previous forward entry can outlive the detail that created it.
  if (history.state?.[historyFlag]) { forgetOldEntry(); syncBrowserHistory(); return; }
  const action = currentBackAction();
  if (action) action();
  syncBrowserHistory();
});

function currentBackAction() {
  if (backLayers.length) return backLayers[backLayers.length - 1].back;
  if (!state.me || displayedScreenKey !== screenKey()) return null;
  if (state.tab === 'character') {
    const courseBack = view().querySelector('.ball-course [data-course-back]');
    if (courseBack) return () => courseBack.click();
  }
  if (state.tab === 'home' || state.tab === 'news') {
    const search = view().querySelector('#feedSearchToggle[aria-expanded="true"]');
    if (search) return () => search.click();
  }
  if (state.tab === 'profile' && state.profileEdit) return () => {
    state.profileEdit = false;
    startRender(renderProfile);
  };
  if (state.tab === 'person') return backFromPerson;
  if (state.tab === 'shop' && state.cabinetMode === 'personal') return () => goSection('profile');
  if (state.tab === 'funding' && state.cabinetMode === 'region') return () => goSection('finance');
  if (state.tab === 'reports') return backFromReport;
  if (state.cabinetMode === 'region' && state.tab === 'dashboard' && hasOwnCabinet()) return returnFromRegion;
  return null;
}

function syncTelegramBack() {
  syncBrowserHistory();
  if (!telegramBack) return;
  const visible = Boolean(currentBackAction());
  if (visible !== telegramBack.isVisible) {
    if (visible) telegramBack.show(); else telegramBack.hide();
  }
}

function pushBackLayer(back) {
  const layer = {back};
  backLayers.push(layer);
  syncTelegramBack();
  return () => {
    const index = backLayers.indexOf(layer);
    if (index >= 0) backLayers.splice(index, 1);
    syncTelegramBack();
  };
}

if (telegramBack) telegramBack.onClick(() => {
  const action = currentBackAction();
  if (action) action();
});

installNavigationSwipe(source => {
  const layer = backLayers.at(-1);
  const article = source.closest('.article-overlay');
  const room = source.closest('.chat-open .chat-room');
  const surface = article || room || view();
  const action = currentBackAction();
  const background = source === document.body && !layer;
  if ((!background && !surface.contains(source)) || Boolean(layer) !== Boolean(article || room)) return;
  if (article && !article.querySelector('#articleBack')) return;
  // Detail views and open conversations own Back. Only a top-level screen
  // matching an actual dock destination can turn into an adjacent tab.
  const back = tg?.initData && (layer || ['shop','person','reports','funding','dashboard'].includes(state.tab))
    ? action : null;
  const active = !layer && (!action || state.tab === 'dashboard') &&
    document.querySelector('#tabs button.tab--active[data-tab]');
  const tab = active && active.dataset.tab === state.tab ? active : null;
  if (!back && !tab) return;
  const checkpoint = pendingUiCheckpoint();
  const current = () => isUiCheckpointCurrent(checkpoint) && backLayers.at(-1) === layer &&
    surface.isConnected && !surface.closest('[inert], [hidden], [aria-busy="true"]') &&
    !document.hidden && !pageTransition && !document.querySelector('.modal-backdrop, .viewer') &&
    state.me && displayedScreenKey === screenKey();
  return current() ? {surface, current, back, tab} : null;
});

function scaledDimmerColor(color, scale) {
  const rgb = color.match(/^rgba?\(([^)]+)\)$/);
  const channels = rgb && rgb[1].match(/[\d.]+/g);
  if (!channels || channels.length < 3) return color;
  const alpha = channels.length > 3 ? Number(channels[3]) : 1;
  return 'rgba(' + channels.slice(0,3).join(',') + ',' + Math.max(0,Math.min(1,alpha * scale)) + ')';
}

// Keep the original form mounted while confirming a dismissal. In
// particular, a selected File cannot be reconstructed from its filename.
function protectDraft(dialog, cancel, hasDraft, title, onDiscard) {
  const backdrop = dialog.closest('.modal-backdrop');
  const heading = dialog.querySelector('.modal__title');
  let resume = null;
  function dismiss(next) {
    if (backdrop.classList.contains('modal-backdrop--closing')) return;
    if (resume) { resume(); return; }
    if (!hasDraft()) { if (next) next(); else closeModal(); return; }
    const previousTitle = heading.textContent, scroll = dialog.scrollTop;
    const previousFocus = dialog.contains(document.activeElement) ? document.activeElement : dialog;
    const fields = Array.from(dialog.children).filter(node => !node.hidden && !node.matches('.modal__header,.modal__grabber'));
    fields.forEach(node => { node.hidden = true; });
    heading.textContent = title;
    const choices = document.createElement('div');
    choices.className = 'btn-row draft-confirm-actions';
    choices.innerHTML = '<button class="btn" type="button" data-draft-keep>Продолжить ввод</button>' +
      '<button class="btn btn--danger" type="button" data-draft-discard>Закрыть без сохранения</button>';
    dialog.appendChild(choices);
    const keep = choices.querySelector('[data-draft-keep]');
    resume = () => {
      choices.remove();
      fields.forEach(node => { node.hidden = false; });
      heading.textContent = previousTitle;
      resume = null;
      dialog.scrollTop = scroll;
      previousFocus.focus({preventScroll:true});
    };
    keep.onclick = resume;
    const discard = choices.querySelector('[data-draft-discard]');
    if (next) discard.textContent = 'Перейти без сохранения';
    discard.onclick = () => {
      if (onDiscard) onDiscard();
      if (next) { resume(); next(); } else closeModal();
    };
    dialog.scrollTop = 0;
    keep.focus({preventScroll:true});
  }
  backdrop.requestDismiss = () => dismiss();
  cancel.onclick = backdrop.requestDismiss;
  return dismiss;
}

function modal(title, bodyHtml, onMount, onDismiss) {
  finishPageTransition();
  modalRevision++;
  closeModal(true);
  modalReturnFocus = document.activeElement;
  const recentPress = pointerModalOpener?.isConnected && performance.now() - pointerModalOpenerAt < 1500;
  const origin = recentPress && pointerPoint;
  if ((!modalReturnFocus || modalReturnFocus === document.body) && recentPress) {
    modalReturnFocus = pointerModalOpener;
  }
  pointerModalOpener = null;
  pointerPoint = null;
  const root = document.getElementById('modalRoot');
  root.innerHTML =
    '<div class="modal-backdrop"><div class="modal" id="modal" role="dialog" aria-modal="true" aria-labelledby="modalTitle" tabindex="-1">' +
    '<div class="modal__grabber" aria-hidden="true"><span></span></div>' +
    '<div class="modal__header"><h2 class="modal__title" id="modalTitle">' + esc(title) + '</h2>' +
    '<button type="button" class="modal__close" id="modalCloseX" aria-label="Закрыть">' + tabIcon('close') + '</button></div>' +
    bodyHtml +
    '</div></div>';
  const backdrop = root.querySelector('.modal-backdrop');
  backdrop.requestDismiss = onDismiss || (() => closeModal());
  const dismiss = () => backdrop.requestDismiss();
  backdrop.releaseBack = pushBackLayer(dismiss);
  backdrop.addEventListener('click', (event) => { if (event.target === backdrop) dismiss(); });
  document.getElementById('modalCloseX').onclick = dismiss;
  if (onMount) onMount(root);
  associateFieldLabels(root);
  document.body.classList.add('has-modal');
  modalBackgroundState = Array.from(document.querySelectorAll('#impersonationBanner, #view, #tabs, .article-overlay'), node => [node, node.inert]);
  modalBackgroundState.forEach(([node]) => { node.inert = true; });
  const dialog = root.querySelector('.modal');
  backdrop.style.animation = 'none'; dialog.style.animation = 'none';
  const dimmerColor = window.getComputedStyle(backdrop).backgroundColor;
  const centered = window.matchMedia('(min-width: 768px)').matches;
  if (origin && !motionPreference.matches) {
    // Scale around the actual press. Do not copy the row, its media or its contents.
    const box = dialog.getBoundingClientRect();
    dialog.style.transformOrigin = (origin.x - box.left) + 'px ' + (origin.y - box.top) + 'px';
  }
  // Keep the parent opaque as a compositing layer: parent opacity would
  // prevent the sheet's glass from sampling the page behind it.
  animateSurface(backdrop, [{backgroundColor:scaledDimmerColor(dimmerColor,0)}, {backgroundColor:dimmerColor}], {duration:MOTION.dimmer});
  animateSurface(dialog, [
    {transform:(centered ? 'translate3d(0,0,0)' : 'translate3d(0,24px,0)') +
      ' scale(' + (origin ? .88 : centered ? .965 : .985) + ')', opacity:.68},
    {transform:centered ? 'translate3d(0,0,0) scale(1.006)' : 'translate3d(0,-1px,0) scale(1)', opacity:1, offset:.78},
    {transform:'translate3d(0,0,0) scale(1)', opacity:1},
  ], {duration:MOTION.sheet});
  dialog.focus({preventScroll: true});
  wireSheetDrag(backdrop, dialog, dimmerColor);
  backdrop.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); }
    if (event.key !== 'Tab') return;
    const controls = Array.from(dialog.querySelectorAll('button, a[href], input, select, textarea, [tabindex]'))
      .filter((node) => !node.disabled && node.tabIndex >= 0 && node.getClientRects().length);
    const first = controls[0], last = controls[controls.length - 1];
    if (!first) { event.preventDefault(); dialog.focus(); }
    else if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog)) { event.preventDefault(); first.focus(); }
  });
}

function wireSheetDrag(backdrop, dialog, dimmerColor) {
  let drag;
  const controller = new AbortController();
  const {signal} = controller;
  onModalClose(() => controller.abort());
  function dismissOrRestore(commit) {
    if (!drag) return;
    const {handle, id, moved, distance} = drag;
    drag = null;
    if (handle.hasPointerCapture?.(id)) handle.releasePointerCapture(id);
    if (!moved || !isCurrentDialog(dialog)) return;
    if (commit) {
      // The form's dismissal handler can keep the sheet open, for example
      // when a confirmation is needed or a write is still being processed.
      backdrop.dataset.dragDismiss = '';
      backdrop.requestDismiss();
      if (!isCurrentDialog(dialog)) return;
      delete backdrop.dataset.dragDismiss;
    }
    const draggedColor = getComputedStyle(backdrop).backgroundColor;
    backdrop.style.backgroundColor = '';
    dialog.style.transform = '';
    if (!distance || motionPreference.matches || document.hidden) return;
    animateSurface(backdrop, [{backgroundColor:draggedColor}, {backgroundColor:dimmerColor}], {duration:MOTION.settle});
    animateSurface(dialog, [
      {transform:'translate3d(0,' + distance + 'px,0)'},
      {transform:'translate3d(0,-1px,0)', offset:.8},
      {transform:'translate3d(0,0,0)'},
    ], {duration:MOTION.settle});
  }
  const cancel = () => dismissOrRestore(false);
  window.addEventListener('blur', cancel, {signal});
  window.addEventListener('resize', cancel, {signal});
  document.addEventListener('visibilitychange', cancel, {signal});
  dialog.addEventListener('pointerdown', event => {
    const handle = event.target.closest('.modal__grabber,.modal__header');
    if (!event.isPrimary) return cancel();
    if (innerWidth >= 768 || !handle || drag || event.button !== 0 ||
        event.target.closest('button,a,input,select,textarea,[contenteditable]') ||
        event.clientX < 24 || event.clientX > innerWidth - 24) return;
    drag = {handle, id:event.pointerId, x:event.clientX, y:event.clientY, distance:0,
      threshold:Math.max(80, Math.min(120, dialog.offsetHeight * .24))};
    if (event.isTrusted) handle.setPointerCapture?.(event.pointerId);
  }, {signal});
  dialog.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.moved) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 7) return;
      if (dy < Math.abs(dx)) return cancel();
      stopMotion(dialog);
      stopMotion(backdrop);
      drag.moved = true;
    }
    if (event.cancelable) event.preventDefault();
    drag.distance = Math.max(0, Math.min(innerHeight * .8, dy));
    if (motionPreference.matches) return;
    dialog.style.transform = 'translate3d(0,' + drag.distance + 'px,0)';
    backdrop.style.backgroundColor = scaledDimmerColor(dimmerColor, Math.max(.3, 1 - drag.distance / (drag.threshold * 2)));
  }, {signal});
  const release = event => {
    if (!drag || event.pointerId !== drag.id) return;
    dismissOrRestore(event.type === 'pointerup' && drag.distance >= drag.threshold);
  };
  dialog.addEventListener('pointerup', release, {signal});
  dialog.addEventListener('pointercancel', release, {signal});
  dialog.addEventListener('lostpointercapture', event => {
    if (event.target === drag?.handle) release(event);
  }, {signal});
}

// Cleanup is synchronous: pending requests and object URLs are released
// immediately. Only the existing visual shell remains during its exit.
function isCurrentDialog(dialog) {
  return Boolean(dialog && dialog.isConnected && document.getElementById('modal') === dialog &&
    !dialog.closest('.modal-backdrop').classList.contains('modal-backdrop--closing'));
}

function closeModal(immediate) {
  const root = document.getElementById('modalRoot');
  const backdrop = root.querySelector('.modal-backdrop');
  if (backdrop && backdrop.classList.contains('modal-backdrop--closing')) {
    if (immediate === true) backdrop.finishClose();
    return;
  }
  // Closing is also a new intent: late pagination or lookup responses must
  // not reopen a sheet the user has dismissed.
  if (backdrop) modalRevision++;
  const pending = modalCleanups;
  modalCleanups = [];
  for (const handler of pending) handler();
  const returnFocus = modalReturnFocus;
  const previousBackground = modalBackgroundState;
  modalReturnFocus = null;
  modalBackgroundState = [];
  let finished = false;
  let releaseTimer = 0;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(releaseTimer);
    if (backdrop) { backdrop.remove(); backdrop.releaseBack(); }
  };
  // Release interaction now; the closing shell is purely visual. Preserve
  // an article overlay's pre-existing inert state instead of unlocking it.
  const otherDialog = Array.from(root.querySelectorAll('.modal-backdrop')).some(node => node !== backdrop && !node.classList.contains('modal-backdrop--closing'));
  if (!otherDialog) {
    document.body.classList.remove('has-modal');
    previousBackground.forEach(([node, inert]) => {
      if (node.isConnected) node.inert = inert || Boolean(pendingViewInert && pendingViewInert.node === node);
    });
    if (returnFocus && returnFocus.isConnected) returnFocus.focus({preventScroll:true});
  }
  if (!backdrop || immediate === true || motionPreference.matches) {
    if (backdrop) { stopMotion(backdrop); stopMotion(backdrop.querySelector('.modal')); }
    finish(); return;
  }
  backdrop.finishClose = finish;
  backdrop.inert = true;
  backdrop.setAttribute('aria-hidden', 'true');
  backdrop.style.pointerEvents = 'none';
  backdrop.classList.add('modal-backdrop--closing');
  const dialog = backdrop.querySelector('.modal');
  const transform = window.getComputedStyle(dialog).transform;
  let position = 0;
  try { position = new DOMMatrixReadOnly(transform).m42; } catch (error) { /* Older WebViews. */ }
  const travel = backdrop.hasAttribute('data-drag-dismiss') ? Math.max(20, dialog.offsetHeight - position)
    : window.matchMedia('(min-width: 768px)').matches ? 0 : 20;
  const dimmerColor = window.getComputedStyle(backdrop).backgroundColor;
  animateSurface(backdrop, [{backgroundColor:dimmerColor}, {backgroundColor:scaledDimmerColor(dimmerColor,0)}], {duration:MOTION.dismiss});
  const animation = animateSurface(dialog, [
    {transform, opacity:window.getComputedStyle(dialog).opacity},
    {transform:'translate3d(0,' + (position + travel) + 'px,0) scale(.98)', opacity:0},
  ], {duration:MOTION.dismiss});
  if (!animation) { finish(); return; }
  // Backgrounded WebViews do not guarantee animation completion callbacks.
  releaseTimer = setTimeout(finish, MOTION.dismiss + 80);
  animation.finished.then(finish, finish);
}

// Строкой — как раньше, объектом — когда одной фразы мало: у снятия с
// должности последствия шире вопроса, и о них надо сказать до нажатия.
function confirmAction(ask, onYes) {
  const o = typeof ask === 'string' ? { body: ask } : ask;
  const cancel = o.cancelLabel || 'Отмена';
  const cancelContent = o.cancelIcon ? compactAction(cancel, o.cancelIcon, o.cancelShortLabel) : esc(cancel);
  modal(o.title || 'Подтверждение',
    '<p>' + esc(o.body) + '</p>' +
    (o.note ? '<div class="row__sub">' + esc(o.note) + '</div>' : '') +
    '<div class="btn-row' + (o.cancelLabel ? ' draft-confirm-actions' : '') + '">' +
    '<button class="btn btn--danger" id="confirmYes">' + esc(o.confirmLabel || 'Подтвердить') + '</button>' +
    '<button class="btn btn--ghost" id="confirmNo" title="' + esc(cancel) + '">' + cancelContent + '</button></div>',
    () => {
      document.getElementById('confirmYes').onclick = () => { closeModal(); onYes(); };
      document.getElementById('confirmNo').onclick = closeModal;
    });
}

export {
  closeModal, confirmAction, isCurrentDialog, isUiCheckpointCurrent, modal,
  modalBackgroundState, modalCleanups, onModalClose, pendingUiCheckpoint, protectDraft,
  pushBackLayer, submitOnce, suspendBrowserBack,
  syncTelegramBack
};

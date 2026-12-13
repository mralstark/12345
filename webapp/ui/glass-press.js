import { motionPreference, stopMotion } from '../core/navigation.js';
import { moveGlassSlider } from './glass-slider.js';
import { canVibrate, feedback } from '../platform/experience.js';

const control = '#tabs > button.tab, .glass-segments--ready > button[aria-pressed]';
const selected = '.tab--active, [aria-pressed="true"]';
const releases = new WeakMap();
let press;
let consumedPointer;

// A short tap should still have time to lift. A second press on the same
// slider reverses the release from its current size, without a second timer.
function lift(marker) {
  clearTimeout(releases.get(marker));
  marker.dataset.lift = 'held';
  const start = performance.now();
  return immediate => {
    const delay = immediate || motionPreference.matches ? 0 : 125 - (performance.now() - start);
    const settle = () => {
      delete marker.dataset.lift;
      releases.delete(marker);
    };
    if (delay > 0) releases.set(marker, setTimeout(settle, delay));
    else settle();
  };
}

function enabled(button) {
  return button && !button.disabled && !button.hidden && !button.matches('[aria-disabled="true"],[aria-busy="true"]');
}

export function checkGlassPress(marker) {
  if (press && !press.current()) press.cancel();
  return Boolean(press && press.marker === marker && press.previewing());
}

function begin(event, keyboard) {
  const button = event.target.closest?.(control);
  if (!enabled(button) || button.closest('[inert], .page-ghost')) return;
  const group = button.parentElement;
  const marker = group.querySelector(':scope > :is(.tabs__marker,.segment-selection)');
  const buttons = [...group.children].filter(child => child.matches('button'));
  const active = buttons.find(child => child.matches(selected));
  if (!active || !marker?.dataset.target) return;
  const controller = new AbortController();
  const options = {capture:true, signal:controller.signal};
  const release = lift(marker);
  const dock = group.id === 'tabs';
  let lastCrossed = active;
  const tactile = canVibrate();
  const current = () => group.isConnected && !group.closest('[inert], [hidden], .page-ghost') &&
    button.parentElement === group && active.parentElement === group && marker.parentElement === group &&
    active.matches(selected) && enabled(button);
  let dragging = false, drawFrame = 0;
  let previewTimer, preview = false;

  function land(target) {
    const key = dock ? target.dataset.tab || target.id : buttons.indexOf(target);
    moveGlassSlider(marker, target, key, target.querySelector('.academy-section-icon, .tab__icon'));
  }
  function finish(end) {
    if (controller.signal.aborted) return;
    if (end?.pointerId != null && end.pointerId !== event.pointerId) return;
    controller.abort();
    press = null;
    clearTimeout(previewTimer);
    cancelAnimationFrame(drawFrame);
    const valid = current();
    release(!end || !valid);
    if (keyboard) return;
    if (dragging || preview || !end || !valid) consumedPointer = event.pointerId;
    if (marker.parentElement !== group) return;
    if (!valid) {
      // The next render can reuse this marker for a replacement set of buttons.
      if (dragging || preview) {
        marker.dataset.target = '';
        if (group.isConnected && active.parentElement === group && active.matches(selected)) land(active);
      }
      return;
    }
    if (!dragging && !preview) return;
    const hit = end && document.elementFromPoint(end.clientX, end.clientY)?.closest('button');
    const target = buttons.includes(hit) && enabled(hit) ? hit : active;
    // Sample the position under the finger for the existing landing animation.
    if (dragging) marker.dataset.target = '';
    land(target.id === 'tabMore' ? active : target);
    if (target !== active) target.click();
  }
  const cancel = () => finish(null);
  press = {current, cancel, marker, previewing: () => dragging || preview};
  // Capturing blur here would cancel a mouse press when focus moves to the button.
  window.addEventListener('blur', cancel, {signal:controller.signal});
  window.addEventListener('resize', cancel, options);
  window.addEventListener('pagehide', cancel, options);
  document.addEventListener('visibilitychange', cancel, options);

  if (keyboard) {
    document.addEventListener('keyup', up => { if (up.key === event.key) finish(up); }, options);
    button.addEventListener('blur', cancel, options);
    return;
  }

  const bounds = group.getBoundingClientRect();
  const start = button.getBoundingClientRect();
  const vertical = dock && bounds.height > bounds.width;
  const rows = !vertical && bounds.height > start.height * 1.5;
  // Simple taps use the browser's native click. A sustained press previews
  // an inactive segment without changing the app's selection or firing a request.
  if (button !== active && button.id !== 'tabMore') {
    previewTimer = setTimeout(() => {
      if (!current()) return cancel();
      preview = true;
      land(button);
    }, 140);
  }
  // When the user catches a travelling lens, blend its remaining offset
  // away once. A stationary lens tracks the pointer without any lag.
  const settleMs = 140;
  let x, y, startX, startY, limitX, limitY, catchX, catchY, caughtAt;
  function draw() {
    const remaining = Math.max(0, 1 - (performance.now() - caughtAt) / settleMs) ** 2;
    marker.style.transform = `translate(${x + catchX * remaining}px,${y + catchY * remaining}px)`;
    drawFrame = remaining ? requestAnimationFrame(draw) : 0;
  }
  function move(change) {
    if (change.pointerId !== event.pointerId) return;
    if (!current() || (event.pointerType === 'mouse' && !(change.buttons & 1))) return cancel();
    const dx = change.clientX - event.clientX, dy = change.clientY - event.clientY;
    if (!dragging) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      if (vertical ? Math.abs(dx) >= Math.abs(dy) : Math.abs(dy) >= Math.abs(dx)) return cancel();
      clearTimeout(previewTimer);
      dragging = true;
      marker.dataset.lift = 'drag';
      if (change.isTrusted && event.pointerType !== 'touch') group.setPointerCapture?.(event.pointerId);
      startX = button.offsetLeft - marker.offsetLeft + (start.width - marker.offsetWidth) / 2;
      startY = button.offsetTop - marker.offsetTop + (start.height - marker.offsetHeight) / 2;
      limitX = bounds.width - marker.offsetWidth;
      limitY = bounds.height - marker.offsetHeight;
      const position = marker.getBoundingClientRect();
      catchX = position.left + position.width / 2 - (start.left + start.width / 2);
      catchY = position.top + position.height / 2 - (start.top + start.height / 2);
      caughtAt = !motionPreference.matches && Math.hypot(catchX, catchY) > 3 ? performance.now() : -settleMs;
      stopMotion(marker);
    }
    x = Math.max(0, Math.min(startX + (vertical ? 0 : dx), limitX));
    y = Math.max(0, Math.min(startY + (vertical || rows ? dy : 0), limitY));
    if (tactile) {
      const crossed = document.elementFromPoint(change.clientX,change.clientY)?.closest('button');
      if (crossed !== lastCrossed && buttons.includes(crossed) && enabled(crossed)) {
        lastCrossed = crossed;
        feedback();
      }
    }
    if (!drawFrame) draw();
  }
  document.addEventListener('pointermove', move, options);
  if (event.pointerType === 'touch') {
    // Prevent horizontal travel from entering the WebView's scroll gesture.
    // Vertical movement is left to the page, including its momentum.
    group.addEventListener('touchmove', touch => {
      if (dragging && touch.cancelable) touch.preventDefault();
    }, {passive:false, signal:controller.signal});
  }
  document.addEventListener('pointerup', finish, options);
  document.addEventListener('pointercancel', e => { if (e.pointerId === event.pointerId) cancel(); }, options);
  group.addEventListener('lostpointercapture', e => {
    if (e.target === group && e.pointerId === event.pointerId) cancel();
  }, options);
}

document.addEventListener('pointerdown', event => {
  press?.cancel();
  if (event.isPrimary) consumedPointer = null;
  if (event.isPrimary && event.button === 0) begin(event, false);
}, true);
document.addEventListener('keydown', event => {
  if (!event.repeat && (event.key === 'Enter' || event.key === ' ')) {
    press?.cancel();
    begin(event, true);
  }
}, true);
// Captured drags can still synthesize a click after pointerup in a WebView.
// Ignore only that trusted release, never keyboard activation or target.click().
document.addEventListener('click', event => {
  if (consumedPointer == null || !event.isTrusted || !event.detail) return;
  if (event.pointerId != null && event.pointerId !== consumedPointer) return;
  consumedPointer = null;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);

document.addEventListener('click', event => {
  const button = event.target.closest?.(control);
  if (event.isTrusted && enabled(button) && !button.matches(selected) && button.id !== 'tabMore') feedback();
}, true);

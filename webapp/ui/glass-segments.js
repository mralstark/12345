import { motionPreference, stopMotion } from '../core/navigation.js';
import { moveGlassSlider } from './glass-slider.js';

const selector = '[data-glass-segments]';
const view = document.getElementById('view');
const modalRoot = document.getElementById('modalRoot');
let panels = new Map();
let frame = 0;

function schedule() {
  if (!frame) frame = requestAnimationFrame(syncPanels);
}

const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;

function observeSize(panel, group, buttons) {
  const targets = new Set([group, ...buttons]);
  for (const old of panel.targets) if (!targets.has(old)) sizes?.unobserve(old);
  for (const target of targets) if (!panel.targets.has(target)) sizes?.observe(target, {box: 'border-box'});
  panel.targets = targets;
}

function newPanel() {
  const marker = document.createElement('span');
  marker.className = 'segment-selection';
  marker.setAttribute('aria-hidden', 'true');
  return {marker, group: null, pulse: null, targets: new Set()};
}

function releasePanel(panel) {
  for (const target of panel.targets) sizes?.unobserve(target);
  const outgoing = panel.group.closest('.page-ghost');
  for (const element of [panel.marker, panel.pulse]) {
    if (outgoing && element?.getAnimations?.().some(animation => animation.playState === 'running')) {
      const { transform, opacity } = getComputedStyle(element);
      element.style.transform = transform;
      element.style.opacity = opacity;
    }
    stopMotion(element);
  }
}

function syncPanels() {
  frame = 0;
  const current = new Map();
  const mounted = new Map([...panels.values()].map(panel => [panel.group, panel]));
  for (const root of [view, modalRoot.querySelector('#modal')]) {
    if (!root) continue;
    for (const group of root.querySelectorAll(selector)) {
      const key = [root.id, view.dataset.screen, group.dataset.glassSegments].join(':');
      const old = panels.get(key);
      // An outgoing page keeps its own marker while the incoming page covers it.
      const panel = mounted.get(group) || (old && !old.group.isConnected ? old : newPanel());
      panel.group = group;
      current.set(key, panel);
      group.classList.add('glass-segments');
      if (panel.marker.parentElement !== group) group.append(panel.marker);

      const buttons = [...group.children].filter(element => element.matches('button[aria-pressed]'));
      observeSize(panel, group, buttons);
      const active = buttons.find(button => button.getAttribute('aria-pressed') === 'true');
      const visible = Boolean(active?.offsetWidth && active.offsetHeight);
      group.classList.toggle('glass-segments--ready', visible);
      panel.pulse = active?.querySelector('.academy-section-icon, .tab__icon');
      moveGlassSlider(panel.marker, visible ? active : null, buttons.indexOf(active), panel.pulse);
    }
  }
  const retained = new Set(current.values());
  for (const panel of panels.values()) {
    if (!retained.has(panel)) releasePanel(panel);
  }
  panels = current;
}

function touchesPanel(record) {
  if (record.type === 'attributes') {
    if (record.attributeName === 'data-screen') return record.target === view;
    return record.target.matches(selector) || record.target.parentElement?.matches(selector);
  }
  return [...record.addedNodes, ...record.removedNodes].some(node =>
    node.nodeType === Node.ELEMENT_NODE && (node.matches(selector) || node.querySelector(selector) ||
      (record.target.matches?.(selector) && node.matches('button')))
  );
}

const changes = new MutationObserver(records => {
  if (records.some(touchesPanel)) schedule();
});
for (const root of [view, modalRoot]) {
  changes.observe(root, {subtree: true, childList: true, attributes: true,
    attributeFilter: ['aria-pressed', 'hidden', 'data-screen']});
}
window.addEventListener('resize', schedule, {passive: true});
schedule();

// Drag the selected pill to preview a destination. Only the release activates
// a button, so crossing intermediate tabs cannot load screens or change a filter.
document.addEventListener('touchstart', event => {
  const active = event.target.closest?.('#tabs > .tab--active, .glass-segments--ready > button[aria-pressed="true"]');
  if (!active || active.disabled || event.touches.length !== 1) return;
  const group = active.parentElement;
  const marker = group.querySelector(':scope > :is(.tabs__marker,.segment-selection)');
  if (!marker || !marker.dataset.target || marker.hasAttribute('data-traveling')) return;
  const origin = event.touches[0];
  const bounds = group.getBoundingClientRect();
  const buttons = [...group.querySelectorAll(':scope > button')];
  const vertical = group.id === 'tabs' && bounds.height > bounds.width;
  const start = active.getBoundingClientRect();
  const controller = new AbortController();
  const {signal} = controller;
  const initialTarget = marker.dataset.target;
  let dragging = false;
  const scale = motionPreference.matches ? 1 : 1.04;
  function finish(end) {
    controller.abort();
    if (!dragging) return;
    if (end.cancelable) end.preventDefault();
    if (marker.parentElement !== group || marker.dataset.target !== initialTarget) return;
    if (!active.isConnected || group.closest('[inert]')) return;
    const point = end.type === 'touchend' && end.changedTouches[0];
    const hit = point && document.elementFromPoint(point.clientX, point.clientY)?.closest('button');
    const target = hit && buttons.includes(hit) && !hit.disabled ? hit : active;
    const selected = target.id === 'tabMore' ? active : target;
    const key = group.id === 'tabs' ? selected.dataset.tab || selected.id : buttons.indexOf(selected);
    // Sample the dragged position for the landing instead of restarting at the old tab.
    marker.dataset.target = '';
    moveGlassSlider(marker, selected, key, selected.querySelector('.academy-section-icon, .tab__icon'));
    if (target !== active) target.click();
  }
  function move(change) {
    if (change.touches.length !== 1 || !active.isConnected || group.closest('[inert]') ||
        marker.parentElement !== group || marker.dataset.target !== initialTarget) return finish(change);
    const finger = change.touches[0];
    const dx = finger.clientX - origin.clientX, dy = finger.clientY - origin.clientY;
    if (!dragging) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      if (vertical ? Math.abs(dx) >= Math.abs(dy) : Math.abs(dy) >= Math.abs(dx)) return finish(change);
      dragging = true;
      stopMotion(marker);
    }
    if (change.cancelable) change.preventDefault();
    const across = Math.max(bounds.left - start.left, Math.min(dx, bounds.right - start.right));
    const down = Math.max(bounds.top - start.top, Math.min(dy, bounds.bottom - start.bottom));
    const x = active.offsetLeft - marker.offsetLeft + 2 + (vertical ? 0 : across);
    const y = active.offsetTop - marker.offsetTop + 2 + (bounds.height > start.height * 1.5 ? down : 0);
    marker.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
  }
  group.addEventListener('touchmove', move, {passive:false, signal});
  group.addEventListener('touchend', finish, {passive:false, signal});
  group.addEventListener('touchcancel', finish, {signal});
  window.addEventListener('resize', finish, {signal});
  window.addEventListener('blur', finish, {signal});
}, {passive:true});

import { stopMotion } from '../core/navigation.js';
import { createGlassSlider, moveGlassSlider } from './glass-slider.js';
import { checkGlassPress } from './glass-press.js';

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
  const marker = createGlassSlider('segment-selection');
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
  checkGlassPress();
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
      if (checkGlassPress(panel.marker)) continue;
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

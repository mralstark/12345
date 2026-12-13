import { screenScopeKey, slideContent, stopMotion } from '../core/navigation.js';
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

// Keep the panel, search field and focus fixed. The messenger owns its
// two-column transition; changing appearance never moves page content.
const resultAreas = {
  academy: '#academyContent',
  'task-box': '#taskList',
  'task-status': '#taskList',
  'event-period': '#myEventList, #managedEventList',
  'feed-kind': '#feedRecent:not([hidden]), #feedArchive:not([hidden]), #feedSearchEmpty:not([hidden])',
  'member-status': '.management-member-list',
  'an-period': '.management-metrics, .analytics-comparison',
  'fin-period': '#financeOverview, #financeOverview + section, #financeBreakdown',
  'ball-roster': '.ball-roster',
  'shop-currency': '.ozon-grid',
  'shop-token-filter': '.ozon-grid',
  'shop-ruble-filter': '.ozon-grid',
  cell: '.cell__tabs ~ *',
};

function syncResults(root, panel, index, moved) {
  const {glassSegments, periodOffset} = panel.group.dataset;
  const targets = resultAreas[glassSegments];
  if (!targets) return;
  // Compare committed selections, never the transient drag position.
  const offset = Number(periodOffset || 0);
  if (panel.index !== undefined && (panel.index !== index || panel.offset !== offset)) {
    const delta = index - panel.index || offset - panel.offset;
    panel.direction = index < 0 || panel.index < 0 ? '' : delta < 0 ? 'left' : 'right';
  }
  panel.index = index;
  panel.offset = offset;
  if (!panel.direction) return;
  const nodes = [...root.querySelectorAll(targets)];
  if (nodes.some(node => node.getAttribute('aria-busy') === 'true')) return;
  for (const node of nodes) {
    // Two filters can change together when the task inbox switches.
    if (!moved.has(node)) slideContent(node, panel.direction);
    moved.add(node);
  }
  panel.direction = '';
}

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
  const moved = new Set();
  const scope = screenScopeKey();
  const mounted = new Map([...panels.values()].map(panel => [panel.group, panel]));
  for (const root of [view, modalRoot.querySelector('#modal')]) {
    if (!root) continue;
    for (const group of root.querySelectorAll(selector)) {
      const key = [root.id, scope, view.dataset.screen, group.dataset.glassSegments].join(':');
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
      // Round a wrapped rail around a single row, not around the whole
      // grid, so its corners remain concentric with the outer buttons.
      const wrapped = visible && buttons.some(button => button.offsetHeight &&
        Math.abs(button.offsetTop - active.offsetTop) >= active.offsetHeight / 2);
      if (wrapped) {
        const radius = Math.round(active.offsetHeight / 2 + parseFloat(getComputedStyle(group).paddingTop)) + 'px';
        if (group.style.getPropertyValue('--row-radius') !== radius) group.style.setProperty('--row-radius', radius);
      } else group.style.removeProperty('--row-radius');
      // Leaving the temporary "new" queue removes the first button. Its
      // replacement still lies to the right in the original order.
      const position = active?.dataset.taskFilter
        ? ['new', 'active', 'all'].indexOf(active.dataset.taskFilter)
        : buttons.indexOf(active);
      syncResults(root, panel, visible ? position : -1, moved);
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
    if (record.attributeName === 'aria-busy') {
      return record.target.matches('#academyContent, #feedArchive, #financeOverview, #myEventList');
    }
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
    attributeFilter: ['aria-pressed', 'hidden', 'data-screen', 'aria-busy']});
}
window.addEventListener('resize', schedule, {passive: true});
schedule();

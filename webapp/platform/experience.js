import { tg } from './host.js';

// Device preferences contain no account, route, or form data.
const root = document.documentElement;
const key = 'academist.display.v1';
let saved;
try { saved = JSON.parse(localStorage.getItem(key)); } catch (_) {}
const firstVisit = !saved?.visited;
const prefs = {
  labels: saved?.labels === true,
  simple: saved?.simple === true,
  tactile: saved?.tactile !== false,
};
let captions = firstVisit || prefs.labels;
const lowPower = Boolean(navigator.deviceMemory && navigator.deviceMemory <= 2);
let autoSimple = lowPower;
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

function remember() {
  try { localStorage.setItem(key, JSON.stringify({...prefs, visited:true})); } catch (_) {}
}
function apply() {
  root.classList.toggle('lightweight-glass', autoSimple || prefs.simple);
  root.toggleAttribute('data-dock-captions', captions);
}
apply();

export function personalStart() {
  if (firstVisit) remember();
}

export function canVibrate() {
  return Boolean(tg?.initData && tg.HapticFeedback && (!tg.isVersionAtLeast || tg.isVersionAtLeast('6.1')));
}
let lastTick = -Infinity, lastResult = -Infinity;
export function feedback(kind = 'selection') {
  if (document.hidden || !prefs.tactile || !canVibrate()) return;
  const now = performance.now();
  try {
    if (kind === 'selection') {
      if (now - lastTick < 70) return;
      lastTick = now;
      tg.HapticFeedback.selectionChanged();
    } else if (now - lastResult >= 300) {
      lastResult = now;
      if (kind === 'hold') tg.HapticFeedback.impactOccurred('light');
      else tg.HapticFeedback.notificationOccurred(kind);
    }
  } catch (_) { /* Optional host feedback must never interrupt the action. */ }
}

export function preferenceRows() {
  function row(id, name, checked) {
    return '<button class="profile-setting" type="button" role="switch" aria-checked="' + checked +
      '" data-display-setting="' + id + '"><span>' + name + '</span><span class="display-toggle" aria-hidden="true"></span></button>';
  }
  return '<div class="card card--rows display-preferences">' +
    row('labels','Подписи вкладок',captions) +
    row('simple','Упростить эффекты',autoSimple || prefs.simple) +
    (canVibrate() ? row('tactile','Виброотклик',prefs.tactile) : '') + '</div>';
}

export function wirePreferences(body) {
  body.querySelectorAll('[data-display-setting]').forEach(button => {
    const name = button.dataset.displaySetting;
    button.onclick = () => {
      const value = button.getAttribute('aria-checked') !== 'true';
      if (name === 'labels') captions = value;
      if (name === 'simple') {
        autoSimple = false;
        slowSamples = 0;
      }
      prefs[name] = value;
      button.setAttribute('aria-checked', String(value));
      apply();
      remember();
      feedback();
    };
  });
}

// Sample only the first few visible transitions. Two sustained stalls are
// required before simplifying the material, never the navigation itself.
let slowSamples = 0, samples = 0, measuring = false;
export function sampleTransition() {
  if (measuring || samples >= 6 || reduced.matches || document.hidden || autoSimple || prefs.simple) return;
  measuring = true;
  let previous, elapsed = 0, slow = 0, frames = 0;
  function tick(now) {
    if (document.hidden || reduced.matches || prefs.simple || (previous && now - previous > 250)) {
      measuring = false;
      return;
    }
    if (previous) {
      const interval = now - previous;
      frames++;
      elapsed += interval;
      if (interval > 40) slow++;
    }
    previous = now;
    if (elapsed < 520) { requestAnimationFrame(tick); return; }
    measuring = false;
    samples++;
    slowSamples = slow > frames / 2 ? slowSamples + 1 : 0;
    if (slowSamples >= 2) {
      autoSimple = true;
      apply();
      document.querySelector('[data-display-setting="simple"]')?.setAttribute('aria-checked','true');
    }
  }
  requestAnimationFrame(tick);
}

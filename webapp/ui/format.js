import {
  state
} from "../app.js";
import {
  STALE_RENDER
} from "../core/navigation.js";
import { feedback } from '../platform/experience.js';


function esc(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Keep the description in the accessible name when the compact icon is shown.
function compactAction(label, icon, shortLabel = '') {
  return '<span class="compact-action__icon" aria-hidden="true">' + icon +
    '</span><span class="compact-action__label">' + esc(label) + '</span>' +
    (shortLabel ? '<span class="compact-action__short" aria-hidden="true">' + esc(shortLabel) + '</span>' : '');
}

function bindSearchClear(input, icon) {
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'btn-icon glass-search-clear';
  clear.setAttribute('aria-label', 'Очистить поиск');
  clear.title = 'Очистить поиск';
  clear.innerHTML = icon;
  const sync = () => { clear.hidden = input.value.length === 0; };
  input.addEventListener('input', sync);
  clear.onclick = () => {
    input.value = '';
    input.dispatchEvent(new Event('input', {bubbles:true}));
    input.focus({preventScroll:true});
  };
  input.after(clear);
  sync();
  return sync;
}

// Маска телефона: всегда +7, ровно 10 цифр после неё (11 всего, как в
// российском мобильном номере). "8" в начале молча меняем на "7" —
// так обычно вводят номер по привычке.
function applyPhoneMask(input) {
  if (!input) return;
  input.type = 'tel';
  input.placeholder = '+7 900 000-00-00';
  const format = () => {
    let digits = input.value.replace(/\D/g, '');
    if (digits[0] === '8') digits = '7' + digits.slice(1);
    if (digits && digits[0] !== '7') digits = '7' + digits;
    digits = digits.slice(0, 11);
    if (!digits) { input.value = ''; return; }
    let out = '+7';
    const rest = digits.slice(1);
    if (rest.length) out += ' ' + rest.slice(0, 3);
    if (rest.length > 3) out += ' ' + rest.slice(3, 6);
    if (rest.length > 6) out += '-' + rest.slice(6, 8);
    if (rest.length > 8) out += '-' + rest.slice(8, 10);
    input.value = out;
  };
  input.addEventListener('input', format);
  if (input.value) format();
}

// Дата текстом (ДД.ММ.ГГГГ) — не native date picker (см. план «Снизу
// вверх», §2, форма регистрации). Без маски человек мог вписать что угодно
// и сколько угодно цифр; маска сама расставляет точки по мере ввода и
// ограничивает длину, тот же приём, что и applyPhoneMask выше.
function applyDateMask(input) {
  if (!input) return;
  input.inputMode = 'numeric';
  // Своя подсказка важнее общей: «20.02.2000» уместно у даты рождения и
  // сбивает с толку у срока задачи.
  if (!input.placeholder) input.placeholder = '20.02.2000';
  const format = () => {
    const digits = input.value.replace(/\D/g, '').slice(0, 8);
    let out = digits.slice(0, 2);
    if (digits.length > 2) out += '.' + digits.slice(2, 4);
    if (digits.length > 4) out += '.' + digits.slice(4, 8);
    input.value = out;
  };
  input.addEventListener('input', format);
  if (input.value) format();
}

function birthDateProblem(raw, min, max) {
  if (!/^[0-9]{2}\.[0-9]{2}\.[0-9]{4}$/.test(raw)) return 'Введите дату рождения полностью — ДД.ММ.ГГГГ';
  const [day, month, year] = raw.split('.').map(Number);
  const value = new Date(Date.UTC(year, month - 1, day));
  if (value.getUTCFullYear() !== year || value.getUTCMonth() !== month - 1 || value.getUTCDate() !== day) return 'Такой даты нет в календаре';
  const iso = raw.slice(6) + '-' + raw.slice(3, 5) + '-' + raw.slice(0, 2);
  if (iso < min || iso > max) return 'Дата рождения должна быть от 01.01.1900 до сегодняшнего дня';
  return '';
}

function money(kopecks) {
  if (kopecks === null || kopecks === undefined) return '—';
  const sign = kopecks < 0 ? '−' : '';
  const abs = Math.abs(kopecks);
  const rubles = Math.floor(abs / 100);
  const cents = abs % 100;
  const formatted = rubles.toLocaleString('ru-RU');
  return sign + formatted + (cents ? ',' + String(cents).padStart(2, '0') : '') + '\u00a0₽';
}

function managementMetrics(items) {
  return '<dl class="card management-metrics">' + items.map(([label, value, tone]) =>
    '<div class="management-metrics__item"><dt class="stat__label">' + esc(label) +
    '</dt><dd class="stat__value' + (tone ? ' stat__value--' + esc(tone) : '') + '">' + esc(value) + '</dd></div>'
  ).join('') + '</dl>';
}

function parseRubles(value, allowZero) {
  const raw = String(value).trim().replace(/[ \u00a0\u202f]/g, '');
  const match = /^(0|[1-9]\d{0,7})(?:[,.](\d{1,2}))?$/.exec(raw);
  if (!match) throw new Error('Введите сумму в рублях, например 1000 или 1000,50');
  const amount = Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
  if (!Number.isSafeInteger(amount) || amount > 2147483647 || (!allowZero && amount <= 0)) {
    throw new Error('Сумма должна быть ' + (allowZero ? 'от 0' : 'больше 0') + ' до 21 474 836,47 ₽');
  }
  return amount;
}

function dateRu(iso) {
  if (!iso) return '—';
  const d = new Date(iso.length <= 10 ? iso + 'T00:00:00' : iso);
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
}

// Дата цифрами: «31.08.2026». В узкой строке «31 авг. 2026 г.» переносится
// так, что «г.» уезжает на следующую строку одно, — читается как обрывок.
function dateNum(iso) {
  if (!iso) return '';
  const d = new Date(iso.length <= 10 ? iso + 'T00:00:00' : iso);
  return String(d.getDate()).padStart(2, '0') + '.' +
    String(d.getMonth() + 1).padStart(2, '0') + '.' + d.getFullYear();
}

function dateShort(iso) {
  if (!iso) return '';
  const d = new Date(iso.length <= 10 ? iso + 'T00:00:00' : iso);
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

// ISO (как хранит и отдаёт API) <-> ДД.ММ.ГГГГ (как вводит человек, см.
// applyDateMask) — карточка в «Составе» использует тот же формат ручного
// ввода, что и форма регистрации, вместо календаря (узкое поле, без
// растягивания строки на мобильных).
function isoToRuDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return d + '.' + m + '.' + y;
}
function ruDateToIso(ru) {
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec((ru || '').trim());
  if (!match) return null;
  const day = Number(match[1]), month = Number(match[2]), year = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return match[3] + '-' + match[2] + '-' + match[1];
}

function toast(text) {
  document.querySelectorAll('.toast').forEach((item) => item.remove());
  const node = document.createElement('div');
  node.className = 'toast';
  node.setAttribute('role', 'status');
  node.textContent = text;
  document.body.appendChild(node);
  setTimeout(() => node.remove(), 2600);
  return node;
}

function fail(error, control) {
  // Устаревший рендер — не поломка, а смена экрана: молчим.
  if (error === STALE_RENDER) return;
  const message = error && error.message;
  const text = message && /[А-Яа-яЁё]/.test(message) && !/undefined|null|\.map\(|evaluating|TypeError|ReferenceError/i.test(message)
    ? message : 'Не удалось выполнить действие. Повторите попытку.';
  if (!control) { toast(text); return; }
  if (!control.isConnected) return;
  feedback('error');
  const dialog = control.closest('.modal');
  let status = dialog?.querySelector('.action-error');
  if (!status) {
    status = document.createElement('p');
    status.className = 'action-error field-error';
    status.setAttribute('role','alert');
    (control.closest('.btn-row') || control).before(status);
  }
  status.textContent = text;
}

function fieldError(id, message) {
  const input = document.getElementById(id);
  if (!input) { toast(message); return; }
  feedback('error');
  let error = document.getElementById(id + 'Error');
  if (!error) {
    error = document.createElement('p'); error.id = id + 'Error';
    error.className = 'field-error'; error.setAttribute('role','alert');
    (input.closest('.date-choice, .phone-verify') || input).insertAdjacentElement('afterend', error);
  }
  error.textContent = message; error.hidden = false;
  input.setAttribute('aria-invalid','true');
  const descriptions = new Set((input.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
  descriptions.add(error.id); input.setAttribute('aria-describedby',Array.from(descriptions).join(' '));
  if (!input.dataset.errorClearBound) {
    const clear = () => { input.removeAttribute('aria-invalid'); error.hidden = true; };
    input.addEventListener('input', clear); input.addEventListener('change', clear);
    input.dataset.errorClearBound = '1';
  }
  input.focus({preventScroll:true});
  (input.closest('.field') || input).scrollIntoView({block:'center'});
}

export function syncDateInputs(textId, calendarId) {
  const text = document.getElementById(textId), calendar = document.getElementById(calendarId);
  calendar.addEventListener('change', () => { text.value = isoToRuDate(calendar.value); });
  text.addEventListener('input', () => { calendar.value = ruDateToIso(text.value.trim()) || ''; });
}

function canEdit() {
  return state.me && state.me.editable_region_ids.indexOf(state.regionId) !== -1;
}

function meHasRole(role) {
  if (!state.me) return false;
  return (state.me.roles || [state.me.role]).indexOf(role) !== -1;
}

function canManageUniversities() {
  return Boolean(state.me) && (meHasRole('superuser') || meHasRole('federal') || state.me.role === 'leader');
}

export {
  applyDateMask, applyPhoneMask, bindSearchClear, birthDateProblem, canEdit, compactAction, dateNum, dateRu, dateShort, esc,
  fail, fieldError, isoToRuDate, managementMetrics, meHasRole, money, parseRubles, ruDateToIso,
  toast
};

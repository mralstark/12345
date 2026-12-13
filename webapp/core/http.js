import { takeSignal } from '../platform/diagnostics.js';
import {
  tg,
  vkMini
} from "../platform/host.js";
import {
  forgetMessengerAccount, scheduleCountersRefresh,
  state
} from "../app.js";
import {
  esc,
  toast
} from "../ui/format.js";
import {
  invalidateSessionRendering, viewGen
} from "./navigation.js";
import {
  closeModal,
  modal,
  suspendBrowserBack
} from "../ui/dialogs.js";


// --- Инфраструктура -------------------------------------------------------

// Ошибка проверки формата приходит от сервера не строкой, а списком
// служебных объектов — с английским текстом, путём до поля и внутренним
// кодом. Печатать это человеку нельзя: однажды так и вышло — в форме
// регистрации вместо подсказки вылез сырой JSON, и человек не
// зарегистрировался. Переводим известные случаи, остальное сводим к общей
// фразе, а подробность оставляем в консоли — она нужна только разработчику.
function validationMessage(detail) {
  const list = Array.isArray(detail) ? detail : [detail];
  const first = list[0] || {};
  const known = {
    missing: 'Заполнено не всё — проверьте поля формы',
    string_too_short: 'Слишком короткое значение',
    string_too_long: 'Слишком длинное значение',
    string_pattern_mismatch: 'Значение записано не в том формате',
    int_parsing: 'Здесь нужно целое число',
    float_parsing: 'Здесь нужно число',
    date_parsing: 'Дата записана не в том формате',
    greater_than_equal: 'Значение слишком мало',
    less_than_equal: 'Значение слишком велико',
  };
  // Validation payloads may contain phone numbers or one-time credentials.
  // Keep submitted values out of browser diagnostics.
  return known[first.type] || 'Проверьте, правильно ли заполнены поля';
}

// Название вуза короче двух букв сервер не примет. Проверяем здесь, чтобы
// человек увидел понятную подсказку, а не отказ по формату: именно так и
// вышло однажды — в поле написали «-», и вместо объяснения вылезла
// служебная ошибка.
const UNIVERSITY_MIN_LENGTH = 2;

function universityNameProblem(name) {
  if (name && name.length < UNIVERSITY_MIN_LENGTH) {
    // Не «нужно N символов»: счёт букв — это про то, как устроена проверка,
    // а человеку надо сказать, что от него требуется.
    return 'Напишите название вуза полностью';
  }
  return null;
}

const recentMutations = new Map();
const MUTATION_DEDUP_MS = 1500;
let browserAccountChanged = false;

function changedAccountError() {
  const error = new Error('Аккаунт изменился. Кабинет будет открыт заново');
  error.status = 409;
  return error;
}

function reopenBrowserCabinet() {
  if (browserAccountChanged) return;
  browserAccountChanged = true;
  invalidateSessionRendering();
  state.me = null;
  recentMutations.clear();
  suspendBrowserBack();
  forgetMessengerAccount();
  closeModal(true);
  document.getElementById('view')?.replaceChildren();
  document.getElementById('impersonationBanner')?.setAttribute('hidden', '');
  document.getElementById('impersonationName')?.replaceChildren();
  document.getElementById('tabs')?.setAttribute('hidden', '');
  location.reload();
}

function requestBodyFingerprint(body) {
  if (!body) return '';
  if (!(body instanceof FormData)) return JSON.stringify(body);
  const parts = [];
  body.forEach((value, key) => {
    if (value instanceof File) parts.push(key + '=file:' + value.name + ':' + value.size + ':' + value.lastModified);
    else parts.push(key + '=' + String(value));
  });
  return parts.join('&');
}

function idempotencyKey() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  return 'web-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-request';
}

async function api(path, options) {
  if (browserAccountChanged) throw changedAccountError();
  const opts = Object.assign({ headers: {} }, options || {});
  const blobResponse = opts.responseType === 'blob';
  delete opts.responseType;
  opts.headers = Object.assign({}, opts.headers);
  const method = String(opts.method || 'GET').toUpperCase();
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  const ledgerWrite = method === 'POST' && path === '/finance/transactions';
  // Two albums can have files with identical metadata. When the form provides
  // an intent key, separate distinct submissions even if the body looks alike.
  const messaging = path.startsWith('/messenger/');
  if (method === 'GET' && !blobResponse && state.me?.id && !state.me.impersonated_by) {
    const signal = takeSignal();
    if (signal) opts.headers['X-Cabinet-Signal'] = signal;
  }
  const browserAccount = !vkMini && !tg?.initData ? state.me?.id : null;
  const fingerprint = mutating && !ledgerWrite && !messaging
    ? JSON.stringify([method, path, browserAccount, opts.headers['Idempotency-Key'] || '', requestBodyFingerprint(opts.body)]) : null;
  const existing = fingerprint && recentMutations.get(fingerprint);
  if (existing && existing.expiresAt > Date.now()) return existing.promise;

  if (vkMini) opts.headers['Authorization'] = 'vkma ' + vkMini.launchData;
  else if (tg && tg.initData) opts.headers['Authorization'] = 'tma ' + tg.initData;
  else if (browserAccount) opts.headers['X-Cabinet-Actor'] = String(browserAccount);
  if (mutating && !opts.headers['Idempotency-Key']) opts.headers['Idempotency-Key'] = idempotencyKey();
  if (opts.body && !(opts.body instanceof FormData)) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const promise = (async () => {
    const controller = new AbortController();
    const callerSignal = opts.signal;
    const cancel = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) cancel();
      else callerSignal.addEventListener('abort', cancel, {once:true});
    }
    opts.signal = controller.signal;
    const timeout = setTimeout(() => controller.abort(), mutating || blobResponse ? 120000 : 30000);
    const startup = window.CabinetStartup;
    if (mutating && startup) startup.pendingWrites = (startup.pendingWrites || 0) + 1;
    try {
      const response = await fetch('/api' + path, opts);
      if (browserAccountChanged || (browserAccount && response.headers.get('X-Cabinet-Session-Changed') === '1')) {
        reopenBrowserCabinet();
        throw changedAccountError();
      }
      if (!response.ok) {
        let detail = response.status === 413 ? 'Файл или запрос слишком большой. Выберите файл меньшего размера.' :
          response.status === 429 ? 'Слишком много запросов. Подождите несколько секунд и повторите.' :
          'Ошибка ' + response.status;
        try {
          const data = await response.json();
          if (data && typeof data.detail === 'string') {
            detail = data.detail;
          } else if (data && data.detail) {
            detail = validationMessage(data.detail);
          }
        } catch (e) { /* тело не JSON — оставляем код ответа */ }
        const error = new Error(detail);
        error.status = response.status;
        throw error;
      }
      const data = response.status === 204 ? null : await (blobResponse ? response.blob() : response.json());
      if (browserAccountChanged) throw changedAccountError();
      if (mutating && state.me && !messaging && !['/me/seen', '/me/notifications', '/character/me/seen', '/ball/course/progress'].includes(path)) scheduleCountersRefresh();
      if (path === '/auth/browser/logout') forgetMessengerAccount();
      return data;
    } catch (error) {
      if (browserAccountChanged) throw changedAccountError();
      if (controller.signal.aborted) {
        const timeoutError = new Error(mutating
          ? 'Ответ не получен вовремя. Проверьте результат в разделе перед повторным действием.'
          : 'Сервер не ответил вовремя. Проверьте соединение и попробуйте снова.');
        timeoutError.network = !mutating && !callerSignal?.aborted;
        throw timeoutError;
      }
      if (error instanceof TypeError) {
        const interrupted = new Error('Соединение прервалось. Проверьте интернет и попробуйте снова.');
        interrupted.network = !mutating;
        throw interrupted;
      }
      throw error;
    } finally {
      if (mutating && startup) startup.pendingWrites--;
      clearTimeout(timeout);
      if (callerSignal) callerSignal.removeEventListener('abort', cancel);
    }
  })();
  if (fingerprint) {
    const entry = { promise: promise, expiresAt: Date.now() + MUTATION_DEDUP_MS };
    recentMutations.set(fingerprint, entry);
    // These controls can go A → B → A. Coalesce only concurrent requests,
    // since replaying a completed response would skip the last change.
    if (/^\/news\/\d+\/reactions$/.test(path) || (method === 'PUT' && /^\/events\/\d+\/(attendance|rsvp)$/.test(path)) ||
        (method === 'PATCH' && (path === '/profile/me' || path === '/me/notifications' || /^\/events\/\d+$/.test(path)))) {
      const release = () => { if (recentMutations.get(fingerprint) === entry) recentMutations.delete(fingerprint); };
      promise.then(release, release);
    } else promise.catch(() => { if (recentMutations.get(fingerprint) === entry) recentMutations.delete(fingerprint); });
    setTimeout(() => {
      if (recentMutations.get(fingerprint) === entry) recentMutations.delete(fingerprint);
    }, MUTATION_DEDUP_MS);
  }
  return promise;
}

function wireDownloadLink(link, file, expiresAt = Date.now() + (file.expires_in || 600) * 1000 - 5000) {
  let lastClick = 0;
  let dialogOpen = false;
  link.onclick = (event) => {
    if (Date.now() >= expiresAt) {
      event.preventDefault();
      toast('Ссылка устарела. Подготовьте файл заново.');
      return;
    }
    if (Date.now() - lastClick < 1000 || dialogOpen) { event.preventDefault(); return; }
    lastClick = Date.now();
    if (vkMini && vkMini.canDownload()) {
      event.preventDefault();
      dialogOpen = true;
      vkMini.download(file).catch(() => {
        link.onclick = null; link.target = '_blank'; link.rel = 'noopener';
        toast('VK не скачал файл. Нажмите «Скачать файл» ещё раз для открытия в браузере.');
      }).finally(() => { dialogOpen = false; });
      return;
    }
    if (!tg || !tg.initData) return;
    event.preventDefault();
    const href = new URL(file.url, location.origin).href;
    const fallback = () => {
      dialogOpen = false;
      if (typeof tg.openLink === 'function') tg.openLink(href);
      else window.open(href, '_blank', 'noopener');
    };
    try {
      if (typeof tg.downloadFile === 'function' && tg.isVersionAtLeast && tg.isVersionAtLeast('8.0')) {
        dialogOpen = true;
        tg.downloadFile({ url: href, file_name: file.filename }, () => { dialogOpen = false; });
      } else fallback();
    } catch (error) { fallback(); }
  };
}

const pendingDownloads = new Map();
function download(path, fallbackName, onDownloadRequested) {
  if (pendingDownloads.has(path)) return pendingDownloads.get(path);
  const generation = viewGen;
  const promise = (async () => {
    const source = new URL(path, location.origin);
    const documentMatch = source.pathname.match(/^\/documents\/(\d+)\/download$/);
    const bookMatch = source.pathname.match(/^\/academy\/books\/(\d+)\/download$/);
    let payload;
    if (bookMatch) payload = { kind: 'academy_book', book_id: Number(bookMatch[1]) };
    else if (documentMatch) payload = { kind: 'document', document_id: Number(documentMatch[1]) };
    else if (source.pathname === '/finance/export.csv') payload = {
      kind: 'finance', region_id: Number(source.searchParams.get('region_id')),
      period: source.searchParams.get('period') || 'year', offset: Number(source.searchParams.get('offset') || 0),
    };
    else throw new Error('Неизвестный тип файла');
    const preparing = toast('Подготавливаю файл…');
    const file = await api('/downloads/prepare', { method: 'POST', body: payload })
      .finally(() => preparing.remove());
    if (generation !== viewGen) return;
    const href = new URL(file.url, location.origin).href;
    modal('Файл готов', '<p>Ссылка действует 10 минут.</p>' +
      '<div class="btn-row"><a class="btn" id="fileDownload" download="' + esc(file.filename || fallbackName) +
      '" href="' + esc(href) + '">Скачать файл</a>' +
      '<button class="btn btn--ghost" id="fileClose">Вернуться</button></div>', () => {
        wireDownloadLink(document.getElementById('fileDownload'), file);
        if (onDownloadRequested) document.getElementById('fileDownload').addEventListener('click', onDownloadRequested, {once:true});
        document.getElementById('fileClose').onclick = closeModal;
      });
  })().finally(() => pendingDownloads.delete(path));
  pendingDownloads.set(path, promise);
  return promise;
}

export {
  api, download, idempotencyKey, universityNameProblem,
  wireDownloadLink
};

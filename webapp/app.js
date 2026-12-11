/* Кабинет Братства Академистов — Mini App.
   Ванильный JS без сборки: страница отдаётся тем же FastAPI, что и API,
   авторизация — заголовком Authorization: tma <initData> (см. api/auth.py). */

(function () {
  'use strict';
  if (window.CabinetStartup && window.CabinetStartup.cancelled) return;

  // Studio visual system: Forum + Roboto, matte obsidian / warm gold / optical glass.
  // Keep a JS revision so Telegram's existing version check refreshes old CSS too.

  // Самопроверка версии: у некоторых клиентов Telegram (замечено на
  // телефонах) WebView конкретного открытого чата с ботом не перезагружается
  // заново даже после закрытия/переоткрытия и очистки кэша Telegram в
  // настройках — версия в адресе app.js и no-store на index.html тут
  // бессильны, потому что сама эта HTML-страница тоже не перезапрашивается.
  // /webapp-version всегда идёт по сети напрямую (сам no-store) — если он
  // разошёлся с версией, которую браузер использовал при загрузке ЭТОГО
  // app.js (видна в его же src), значит перед нами точно устаревшая
  // закэшированная копия, и единственный выход — жёсткий переход на
  // заведомо новый адрес, чтобы WebView не смог отдать его из кэша.
  (function checkVersion() {
    const src = document.currentScript && document.currentScript.src;
    const match = src && src.match(/[?&]v=(\d+)/);
    if (!match) return; // открыли без ?v= (локальная отладка не через index()) — не проверяем
    const myVersion = match[1];
    try { if (sessionStorage.getItem('bratstvo_version_reloaded') === myVersion) return; }
    catch (error) { return; } // Storage can be disabled by the WebView privacy settings.

    fetch('/webapp-version', { cache: 'no-store' })
      .then((r) => r.json())
      .then((data) => {
        if (String(data.version) !== myVersion) {
          sessionStorage.setItem('bratstvo_version_reloaded', String(data.version));
          const updated = new URL(location.href);
          updated.searchParams.set('_r', Date.now());
          location.href = updated.href;
        }
      })
      .catch(() => { /* версия недоступна — работаем с тем, что загрузилось */ });
  })();

  // Широкую вёрстку (styles.css .layout-desktop) включаем по ширине окна, а
  // не по кнопке в боте: спрашивать человека, с чего он сидит, было незачем —
  // окно и так это говорит. ?layout=desktop оставлен ради старых ссылок,
  // которые уже разосланы.
  const DESKTOP_MIN_WIDTH = 700;
  const forceDesktopLayout = new URLSearchParams(location.search).get('layout') === 'desktop';

  function applyLayoutWidth() {
    // Разворот на весь экран сам меняет ширину окна, поэтому решаем не один
    // раз при загрузке, а каждый раз заново.
    document.documentElement.classList.toggle(
      'layout-desktop', forceDesktopLayout || window.innerWidth >= DESKTOP_MIN_WIDTH
    );
  }
  applyLayoutWidth();
  window.addEventListener('resize', applyLayoutWidth);

  const vkMini = window.CabinetVK || null;
  const tg = !vkMini && new URLSearchParams(location.search).get('web') !== '1' && window.Telegram && window.Telegram.WebApp;
  if (navigator.deviceMemory && navigator.deviceMemory <= 2) document.documentElement.classList.add('lightweight-glass');

  const THEME_KEY = 'bratstvo_theme';
  const systemLight = window.matchMedia('(prefers-color-scheme: light)');
  let themeChoice = 'dark';
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (['system','dark','light'].includes(saved)) themeChoice = saved;
  } catch (_) { /* Private WebViews can disable storage. */ }
  function applyTheme() {
    const system = tg && tg.initData && ['dark','light'].includes(tg.colorScheme) ? tg.colorScheme : (systemLight.matches ? 'light' : 'dark');
    const theme = themeChoice === 'system' ? system : themeChoice;
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === 'light' ? '#f5f3ee' : '#101012';
  }
  applyTheme();
  systemLight.addEventListener?.('change', applyTheme);
  tg?.onEvent?.('themeChanged', applyTheme);

  // Show the greeting only during a real wait for the first screen.
  // Fast launches should not even request a full-screen photograph.
  const INTRO_BACKGROUNDS = [
    { src: '/static/intro-bg-ball.jpg', quote: '«Кругом блеск, шум, говор, И прекрасные черты...»', author: 'Весенний Бал Академистов' },
    { src: '/static/intro-bg-hangout.jpg', quote: '«Дружба да братство дороже всякого богатства»', author: 'Имперские салоны' },
    { src: '/static/intro-bg-brat.jpg', quote: '«Единство духа в союзе мира»', author: 'Братский день' },
    { src: '/static/intro-bg-sjezd.jpg', quote: '«Сердце разумного ищет знания»', author: 'Съезд Академистов Сибири' },
  ];
  let greetingTimer = 0;

  function greetingWord() {
    const hour = new Date().getHours();
    if (hour < 6) return 'Доброй ночи';
    if (hour < 12) return 'Доброе утро';
    if (hour < 18) return 'Добрый день';
    return 'Добрый вечер';
  }

  function firstName(fullName) {
    // ФИО хранится «Фамилия Имя Отчество» — как и first_and_patronymic на
    // сервере (utils/parser.py), только тут берём одно имя, без отчества.
    const parts = (fullName || '').trim().split(/\s+/);
    return parts.length >= 2 ? parts[1] : (parts[0] || '');
  }

  function showIntroGreeting(fullName) {
    const intro = document.getElementById('intro');
    if (!intro || intro.classList.contains('intro--hidden') || motionPreference.matches) return;
    clearTimeout(greetingTimer);
    greetingTimer = setTimeout(() => {
      if (intro.classList.contains('intro--hidden')) return;
      paintIntroGreeting(fullName);
    }, 350);
  }

  function paintIntroGreeting(fullName) {
    const bg = document.getElementById('introBg');
    const greeting = document.getElementById('introGreetingWrap');
    const text = document.getElementById('introGreeting');
    const caption = document.getElementById('introCaptionWrap');
    const quote = document.getElementById('introQuote');
    const author = document.getElementById('introAuthor');
    if (!bg || !greeting || !text || !caption || !quote || !author) return;

    const pic = INTRO_BACKGROUNDS[Math.floor(Math.random() * INTRO_BACKGROUNDS.length)];
    bg.style.backgroundImage = "url('" + pic.src + "')";
    text.textContent = greetingWord() + ', ' + firstName(fullName);
    quote.textContent = pic.quote;
    // Подпись под цитатой не у всех кадров есть (см. INTRO_BACKGROUNDS) —
    // просто прячем строку, если для этого кадра её не задали.
    author.textContent = pic.author || '';
    author.style.display = pic.author ? '' : 'none';

    requestAnimationFrame(() => {
      bg.classList.add('intro__bg--visible');
      greeting.classList.add('intro__greeting--visible');
      caption.classList.add('intro__caption--visible');
    });
  }

  if (tg && tg.initData) {
    tg.ready();
    tg.expand();
    // expand() тянется только до высоты контента и на Telegram Desktop почти
    // не помогает — там Mini App может открыться совсем маленьким окном.
    // requestFullscreen() (Bot API 8.0+) разворачивает по-настоящему, и теперь
    // просим его везде. Раньше на телефоне его избегали: он уходит под
    // нативную шапку Telegram («Закрыть», часы, стрелка), и та перекрывала
    // нашу. Теперь шапка отступает на --top-inset (styles.css), где эта панель
    // как раз и учтена, — перекрывать нечему.
    try {
      if (
        typeof tg.requestFullscreen === 'function' &&
        (!tg.isVersionAtLeast || tg.isVersionAtLeast('8.0'))
      ) {
        tg.requestFullscreen();
      }
    } catch (error) { /* клиент не поддерживает — остаёмся в обычном режиме */ }
    // Разворот меняет ширину окна не мгновенно — пересчитываем вёрстку, когда
    // Telegram сообщит новый размер.
    if (typeof tg.onEvent === 'function') {
      tg.onEvent('viewportChanged', applyLayoutWidth);
      tg.onEvent('viewportChanged', () => revealFocusedField(false));
      tg.onEvent('fullscreenChanged', applyLayoutWidth);
    }
  }

  // Экранная клавиатура занимает нижнюю половину экрана, а «О себе» стоит в
  // конце длинной формы — набирать приходилось вслепую, не видя, что пишешь.
  // Подтягиваем поле дважды: сразу после фокуса (с задержкой на выезд
  // клавиатуры) и ещё раз, когда высота окна действительно убавилась. Один
  // источник ненадёжен: про изменение высоты разные клиенты сообщают
  // по-разному, а иногда не сообщают вовсе.
  let focusedField = null;
  let fieldRevealTimer = 0;
  const KEYBOARD_DELAY_MS = 320;

  function isTextField(node) {
    return !!node && (node.tagName === 'TEXTAREA'
      || (node.tagName === 'INPUT' && !['checkbox', 'radio', 'file', 'button'].includes(node.type)));
  }

  function revealFocusedField(animate = true) {
    if (!focusedField || !focusedField.isConnected || document.activeElement !== focusedField) return;
    const viewport = window.visualViewport;
    if (viewport && Math.abs(viewport.scale - 1) >= .01) return;
    const viewportTop = viewport ? viewport.offsetTop : 0;
    let top = viewportTop + 12;
    let bottom = viewportTop + (viewport ? viewport.height : window.innerHeight) - 12;
    const scroller = focusedField.closest('.modal, .article-scroll');
    if (scroller) {
      const bounds = scroller.getBoundingClientRect();
      top = Math.max(top, bounds.top + 12); bottom = Math.min(bottom, bounds.bottom - 12);
    }
    const header = scroller ? scroller.querySelector('.modal__header') : document.querySelector('.topbar');
    if (header && ['sticky','fixed'].includes(getComputedStyle(header).position)) top = Math.max(top, header.getBoundingClientRect().bottom + 12);
    const dock = !scroller && document.getElementById('tabs');
    if (dock && dock.getClientRects().length && getComputedStyle(dock).getPropertyValue('--rail').trim() !== '1') bottom = Math.min(bottom, dock.getBoundingClientRect().top - 12);
    const fieldBounds = focusedField.getBoundingClientRect();
    if (fieldBounds.top >= top && fieldBounds.bottom <= bottom) return;
    focusedField.scrollIntoView({ block: 'center', behavior: animate !== false && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' });
  }

  document.addEventListener('focusin', (event) => {
    focusedField = isTextField(event.target) ? event.target : null;
    // Клавиатура выезжает не мгновенно: подтянуть поле сразу — значит
    // подтянуть его туда, где через полсекунды будет клавиатура. Ждём.
    clearTimeout(fieldRevealTimer);
    if (focusedField) fieldRevealTimer = setTimeout(revealFocusedField, KEYBOARD_DELAY_MS);
  });
  document.addEventListener('focusout', () => { focusedField = null; clearTimeout(fieldRevealTimer); });

  // И ещё раз — когда место под полем действительно убавилось. Клиенты
  // сообщают об этом по-разному: visualViewport есть в браузере, а Telegram
  // шлёт свой viewportChanged (подписка ниже, где создаётся tg).
  if (window.visualViewport) {
    const syncVisibleViewport = () => {
      const viewport = window.visualViewport;
      // Pinch zoom must remain browser-controlled; never resize a dialog to a magnified viewport.
      const normalScale = Math.abs(viewport.scale - 1) < .01;
      document.documentElement.style.setProperty('--visible-height', normalScale ? viewport.height + 'px' : '100dvh');
      document.documentElement.style.setProperty('--visible-top', normalScale ? viewport.offsetTop + 'px' : '0px');
    };
    window.visualViewport.addEventListener('resize', () => { syncVisibleViewport(); revealFocusedField(false); });
    window.visualViewport.addEventListener('scroll', syncVisibleViewport);
    syncVisibleViewport();
  }
  window.addEventListener('resize', () => revealFocusedField(false));

  const state = {
    me: null,
    regionId: null,
    tab: 'dashboard',
    financePeriod: { kind: 'month', offset: 0 },
    analyticsPeriod: { kind: 'month', offset: 0 },
    eventsScope: 'upcoming',
    calendarMonth: null,
    myEventsCalendarMonth: null,
    profileEdit: false,
    personId: null,
    personBackTab: null,
    membersFilters: Object.create(null),
    tasksBox: 'inbox',
    tasksContext: null,
    tasksViews: {},
    lobbyBranch: null,
    shopTab: null,
    shopFilter: null,
  };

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
    const opts = Object.assign({ headers: {} }, options || {});
    opts.headers = Object.assign({}, opts.headers);
    const method = String(opts.method || 'GET').toUpperCase();
    const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    const ledgerWrite = method === 'POST' && path === '/finance/transactions';
    // Two albums can have files with identical metadata. When the form provides
    // an intent key, separate distinct submissions even if the body looks alike.
    const fingerprint = mutating && !ledgerWrite
      ? JSON.stringify([method, path, opts.headers['Idempotency-Key'] || '', requestBodyFingerprint(opts.body)]) : null;
    const existing = fingerprint && recentMutations.get(fingerprint);
    if (existing && existing.expiresAt > Date.now()) return existing.promise;

    if (vkMini) opts.headers['Authorization'] = 'vkma ' + vkMini.launchData;
    else if (tg && tg.initData) opts.headers['Authorization'] = 'tma ' + tg.initData;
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
      const timeout = setTimeout(() => controller.abort(), mutating ? 120000 : 30000);
      try {
        const response = await fetch('/api' + path, opts);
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
          if (response.status === 401 || response.status === 403) screenPreviews.clear();
          throw error;
        }
        if (mutating && state.me && !['/me/seen', '/character/me/seen'].includes(path)) scheduleCountersRefresh();
        if (response.status === 204) return null;
        return await response.json();
      } catch (error) {
        if (controller.signal.aborted) {
          throw new Error(mutating
            ? 'Ответ не получен вовремя. Проверьте результат в разделе перед повторным действием.'
            : 'Сервер не ответил вовремя. Проверьте соединение и попробуйте снова.');
        }
        if (error instanceof TypeError) throw new Error('Соединение прервалось. Проверьте интернет и попробуйте снова.');
        throw error;
      } finally {
        clearTimeout(timeout);
        if (callerSignal) callerSignal.removeEventListener('abort', cancel);
      }
    })();
    if (fingerprint) {
      const entry = { promise: promise, expiresAt: Date.now() + MUTATION_DEDUP_MS };
      recentMutations.set(fingerprint, entry);
      // These controls can go A → B → A. Coalesce only concurrent requests,
      // since replaying a completed response would skip the last change.
      if (/^\/news\/\d+\/reactions$/.test(path) || (method === 'PUT' && /^\/events\/\d+\/attendance$/.test(path)) ||
          (method === 'PATCH' && (path === '/profile/me' || /^\/events\/\d+$/.test(path)))) {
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
      toast('Подготавливаю файл…');
      const file = await api('/downloads/prepare', { method: 'POST', body: payload });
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

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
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
  }

  function fail(error, control) {
    // Устаревший рендер — не поломка, а смена экрана: молчим.
    if (error === STALE_RENDER) return;
    const message = error && error.message;
    const text = message && /[А-Яа-яЁё]/.test(message) && !/undefined|null|\.map\(|evaluating|TypeError|ReferenceError/i.test(message)
      ? message : 'Не удалось выполнить действие. Повторите попытку.';
    if (!control) { toast(text); return; }
    if (!control.isConnected) return;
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

  function view() { return document.getElementById('view'); }

  // --- Номер рендера экрана -------------------------------------------------
  // Любой рендер асинхронный: пока он ждёт данные с сервера, человек успевает
  // нажать другую вкладку и запустить следующий. Ответ первого приходит, когда
  // на экране уже другое, — и затирает его: внизу подсвечена одна вкладка, а
  // показано содержимое другой. Номер отсекает такие ответы — писать в #view
  // вправе только самый свежий рендер.

  let viewGen = 0;

  // Метка, которой сворачивается устаревший рендер. Именно бросаем, а не
  // молча пропускаем запись: иначе рендерер пошёл бы дальше и навесил свои
  // обработчики на узлы чужого, уже показанного экрана.
  const STALE_RENDER = { stale: true };

  const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
  const elementMotions = new WeakMap();
  const liveMotions = new Set();
  function stopMotion(node) {
    const animation = node && elementMotions.get(node);
    if (animation) animation.cancel();
  }
  function animateSurface(node, keyframes, options) {
    stopMotion(node);
    if (!node || motionPreference.matches || typeof node.animate !== 'function') return null;
    const animation = node.animate(keyframes, Object.assign({duration:280, easing:'cubic-bezier(.2,.85,.24,1)'}, options));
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
  const chatPreview = document.body.hasAttribute('data-chat-preview');
  const screenPreviews = new Map();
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
  let disconnectChats = null;
  let pendingViewInert = null;
  let pendingSectionAction = null;
  const PAGE_DURATION = 320;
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
    if (!displayedScreenKey || scrollTrackingPaused || document.body.classList.contains('has-modal')) return;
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
  function restoreScreenPosition(key, gen, changed, afterRestore) {
    const top = changed ? screenPositions.get(key) || 0 : null;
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

  // Queue intent before changing application state. A fast third tap replaces
  // the second queued tap, while the page already moving completes normally.
  function requestNavigation(action) {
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
    const fromAcademy = isAcademyToEvents();
    if (displayedScreenKey !== destination && !fromAcademy) {
      if (displayedScreenKey && node.dataset.preview !== 'true' && node.getAttribute('aria-busy') !== 'true') {
        const snapshot = node.cloneNode(true);
        snapshot.querySelectorAll(':scope > .screen-heading, :scope > .management-guide').forEach(item => item.remove());
        snapshot.querySelectorAll('[id]').forEach(item => item.removeAttribute('id'));
        screenPreviews.delete(displayedScreenKey);
        screenPreviews.set(displayedScreenKey, snapshot.innerHTML);
        if (screenPreviews.size > 12) screenPreviews.delete(screenPreviews.keys().next().value);
      }
      const cached = screenPreviews.get(destination);
      const placeholder = '<div class="section-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>';
      setView('<div class="section-refresh" role="status">' + (cached ? 'Обновляем…' : 'Загружаем…') + '</div>' +
        (cached ? '<div class="section-preview" inert aria-hidden="true">' + cached + '</div>' : placeholder), viewGen);
      node.dataset.preview = 'true';
    }
    node.setAttribute('aria-busy', 'true');
    if (node.dataset.preview === 'true') return;
    if (!displayedScreenKey || !node.children.length) {
      node.innerHTML = '<div class="screen-loading" role="status"><span class="screen-loading__spinner" aria-hidden="true"></span><span>Загрузка…</span></div>';
      return;
    }
    // Keep Academy visible while Events load so the real page can animate in.
    // Controls from the outgoing section or region stay inactive until the swap.
    if (fromAcademy || displayedScopeKey !== screenScopeKey()) {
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
    if (transition.eventsSlide) transition.node.style.opacity = '';
    transition.node.style.willChange = '';
    transition.node.removeAttribute('data-page-transition');
    document.body.classList.remove('page-transition-active');
    scrollTrackingPaused = false;
    // A synchronous setView is followed by renderer event bindings. Give them
    // their turn before executing the next requested navigation.
    Promise.resolve().then(flushNavigation);
  }
  function beginPageTransition(node, ghost, direction, eventsSlide) {
    const sign = direction === 'left' ? -1 : 1;
    const distance = Math.max(1, Math.min(node.getBoundingClientRect().width, window.innerWidth));
    const nested = Boolean(direction);
    const duration = eventsSlide ? 225 : nested ? PAGE_DURATION : 170;
    const transition = {node,ghost,eventsSlide,animations:[],timer:0};
    pageTransition = transition;
    node.dataset.pageTransition = 'incoming';
    document.body.classList.add('page-transition-active');
    if (nested) node.style.transform = 'translate3d(' + (sign*distance) + 'px,0,0)';
    if (eventsSlide) node.style.opacity = '0';
    node.style.willChange = eventsSlide ? 'opacity, transform' : nested ? 'transform' : 'opacity';
    // The document clips horizontal overflow. A clip-path here would create a
    // backdrop root and flatten glass panels until the transition ends.
    transition.timer = setTimeout(finishPageTransition, duration + 180);
    return () => {
      if (pageTransition !== transition) return;
      if (motionPreference.matches || pageSuspended || document.visibilityState === 'hidden') { finishPageTransition(); return; }
      const options = {duration,easing:'cubic-bezier(.32,.72,0,1)'};
      let outFrames = [{opacity:1}, {opacity:0}];
      let inFrames = [{opacity:0}, {opacity:1}];
      if (eventsSlide) {
        const switchAt = .36;
        const leaving = {transform:'translateX(-8px)',opacity:0};
        const entering = {transform:'translateX(14px)',opacity:0};
        outFrames = [
          {transform:'none',opacity:1,easing:'ease-in'}, {...leaving,offset:switchAt}, leaving
        ];
        inFrames = [
          entering, {...entering,offset:switchAt,easing:options.easing}, {transform:'none',opacity:1}
        ];
        options.easing = 'linear';
        options.fill = 'both';
      } else if (nested) {
        outFrames = [{transform:'translate3d(0,0,0)'}, {transform:'translate3d(' + (-sign*distance) + 'px,0,0)'}];
        inFrames = [{transform:'translate3d(' + (sign*distance) + 'px,0,0)'}, {transform:'translate3d(0,0,0)'}];
      }
      const outgoing = animateSurface(ghost.page, outFrames, options);
      const incoming = animateSurface(node, inFrames, options);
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
        if (!document.getElementById(action.control)) { toast('Это действие сейчас недоступно в выбранном кабинете.'); return; }
        if (action.section === 'finance') {
          await transactionForm(action.kind);
        } else if (action.section === 'tasks') await taskForm();
        else if (action.section === 'events') await eventForm(null);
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
  // place; both pages share one 320 ms timeline and one last-intent queue.
  let lastRenderedTab = null;
  let lastRenderedCabinet = null;
  let fieldLabelSequence = 0;

  function isAcademyToEvents() {
    return lastRenderedTab === 'character' && state.tab === 'myEvents';
  }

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

  function setView(html, gen) {
    if (gen !== undefined && gen !== viewGen) throw STALE_RENDER;
    if (disconnectFeed) { disconnectFeed(); disconnectFeed = null; }
    if (disconnectChats) { disconnectChats(); disconnectChats = null; }
    finishStartup();
    const node = view();
    const cabinet = (state.cabinetMode || 'personal') + ':' + (state.regionId || '');
    const changed = lastRenderedTab !== state.tab || lastRenderedCabinet !== cabinet;
    const eventsSlide = isAcademyToEvents();
    const from = tabDirection(lastRenderedTab, state.tab);
    const nextScreenKey = screenKey();
    if (!scrollTrackingPaused) rememberScreenPosition();
    const screenChanged = displayedScreenKey !== nextScreenKey;
    const returnViewFocus = screenChanged && node.contains(document.activeElement);
    clearPageLoading();
    const canSlide = changed && displayedScreenKey && node.children.length &&
      !motionPreference.matches && !pageSuspended && document.visibilityState !== 'hidden' && typeof node.animate === 'function';
    const ghost = canSlide ? makePageGhost(node) : null;
    scrollTrackingPaused = true;
    displayedScreenKey = nextScreenKey;
    displayedScopeKey = screenScopeKey();
    pendingScreenKey = null;
    lastRenderedTab = state.tab;
    lastRenderedCabinet = cabinet;
    node.removeAttribute('aria-busy');
    delete node.dataset.preview;
    node.dataset.screen = state.tab || '';
    syncTelegramBack();
    const section = state.me && gen !== undefined && tabsConfig().find((item) => item.id === state.tab);
    const hasOwnHeading = ['profile', 'person', 'academyManage', 'reports'].includes(state.tab);
    const sectionTitle = section?.label || (state.tab === 'funding' ? 'Финансирование' : '');
    node.innerHTML = (sectionTitle && !hasOwnHeading
      ? '<header class="screen-heading"><h1>' + esc(sectionTitle) + '</h1></header>' : '') + managementGuide() + html;
    associateFieldLabels(node);
    on('[data-section-go]', 'click', event => goSection(event.currentTarget.dataset.sectionGo), node);
    const managementBack = node.querySelector('#backToManagement');
    if (managementBack) managementBack.onclick = returnFromRegion;
    // WAAPI owns the surface transform, so CSS never runs a second animation.
    node.classList.remove('view--enter', 'view--from-right', 'view--from-left');
    node.style.animation = 'none';
    const startMotion = ghost ? beginPageTransition(node, ghost, from, eventsSlide) : null;
    restoreScreenPosition(nextScreenKey, gen, screenChanged, () => {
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

  // --- Модальные окна -------------------------------------------------------

  // Кнопка, которая срабатывает один раз за отправку. Без этого человек,
  // не увидев отклика, жмёт снова — однажды так вышло двенадцать одинаковых
  // постов за полминуты. Пока запрос идёт, кнопка выключена и говорит об этом.
  function submitOnce(button, label, handler) {
    if (!button) return;
    let busy = false;
    button.onclick = async () => {
      if (busy) return;
      const original = button.textContent;
      busy = true;
      button.disabled = true;
      button.textContent = label;
      try {
        await handler();
      } finally {
        // Модалка могла уже закрыться — тогда возвращать нечего.
        if (button.isConnected) {
          busy = false;
          button.disabled = false;
          button.textContent = original;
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
  // Safari does not focus buttons on pointer clicks. Remember the actual
  // activating control so closing a dialog still returns keyboard focus.
  document.addEventListener('pointerdown', (event) => {
    pointerModalOpener = event.target.closest('button, a[href], [role="button"]');
    pointerModalOpenerAt = performance.now();
  }, {capture: true, passive: true});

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
  function syncBrowserHistory() {
    if (!browserHistory || syncQueued) return;
    syncQueued = true;
    queueMicrotask(() => {
      syncQueued = false;
      if (consumingEntry) return;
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
    if (state.tab === 'home' || state.tab === 'news') {
      const search = view().querySelector('#feedSearchToggle[aria-expanded="true"]');
      if (search) return () => search.click();
    }
    if (state.tab === 'chats') {
      const back = view().querySelector('[data-chat-back]:not([hidden])');
      if (back && back.getClientRects().length) return () => back.click();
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

  function modal(title, bodyHtml, onMount, onDismiss, {directional = false} = {}) {
    modalRevision++;
    closeModal(true);
    modalReturnFocus = document.activeElement;
    if ((!modalReturnFocus || modalReturnFocus === document.body) && pointerModalOpener &&
        pointerModalOpener.isConnected && performance.now() - pointerModalOpenerAt < 1500) {
      modalReturnFocus = pointerModalOpener;
    }
    pointerModalOpener = null;
    const root = document.getElementById('modalRoot');
    root.innerHTML =
      '<div class="modal-backdrop"><div class="modal" id="modal" role="dialog" aria-modal="true" aria-labelledby="modalTitle" tabindex="-1">' +
      '<div class="modal__grabber" aria-hidden="true"><span></span></div>' +
      '<div class="modal__header"><h2 class="modal__title" id="modalTitle">' + esc(title) + '</h2>' +
      '<button type="button" class="modal__close" id="modalCloseX" aria-label="Закрыть">×</button></div>' +
      bodyHtml +
      '</div></div>';
    const backdrop = root.querySelector('.modal-backdrop');
    backdrop.classList.toggle('motion-task-modal', directional);
    backdrop.requestDismiss = onDismiss || (() => closeModal());
    const dismiss = () => backdrop.requestDismiss();
    backdrop.releaseBack = pushBackLayer(dismiss);
    backdrop.addEventListener('click', (event) => { if (event.target === backdrop) dismiss(); });
    document.getElementById('modalCloseX').onclick = dismiss;
    if (onMount) onMount(root);
    associateFieldLabels(root);
    document.body.classList.add('has-modal');
    modalBackgroundState = Array.from(document.querySelectorAll('.topbar, #view, #tabs, .article-overlay'), node => [node, node.inert]);
    modalBackgroundState.forEach(([node]) => { node.inert = true; });
    const dialog = root.querySelector('.modal');
    backdrop.style.animation = 'none'; dialog.style.animation = 'none';
    const dimmerColor = window.getComputedStyle(backdrop).backgroundColor;
    // Keep the parent opaque as a compositing layer: parent opacity would
    // prevent the sheet's glass from sampling the page behind it.
    animateSurface(backdrop, [{backgroundColor:scaledDimmerColor(dimmerColor,0)}, {backgroundColor:dimmerColor}], {duration:180});
    animateSurface(dialog, directional ? [
      {transform:'translateX(64px)', opacity:.6},
      {transform:'none', opacity:1},
    ] : [
      {transform:'translate3d(0,26px,0) scale(.985)', opacity:.78},
      {transform:'translate3d(0,-.5px,0) scale(1)', opacity:1, offset:.84},
      {transform:'translate3d(0,0,0) scale(1)', opacity:1},
    ], {duration:directional ? 270 : 340});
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
    if (window.innerWidth >= 768) return;
    const handles = dialog.querySelectorAll('.modal__grabber, .modal__header');
    let gestureRevision = 0;
    handles.forEach(handle => {
      handle.style.touchAction = 'pan-x';
      if (handle.classList.contains('modal__grabber')) handle.style.touchAction = 'none';
      let gesture = null;
      handle.addEventListener('pointerdown', event => {
        if (gesture || event.isPrimary === false || event.button !== 0 || event.target.closest('button, a, input, select, textarea') ||
            event.clientX < 20 || event.clientX > window.innerWidth - 20) return;
        gestureRevision++;
        stopMotion(dialog); stopMotion(backdrop);
        gesture = {id:event.pointerId, x:event.clientX, y:event.clientY, distance:0};
        handle.setPointerCapture(event.pointerId);
      });
      handle.addEventListener('pointermove', event => {
        if (!gesture || event.pointerId !== gesture.id) return;
        const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
        if (Math.abs(dx) > Math.max(12, Math.abs(dy))) {
          const id = gesture.id; gesture = null;
          if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
          dialog.style.transform = ''; backdrop.style.backgroundColor = ''; return;
        }
        gesture.distance = Math.min(window.innerHeight * .8, Math.max(0, dy));
        if (gesture.distance < 3) return;
        event.preventDefault();
        dialog.style.transform = 'translate3d(0,' + gesture.distance + 'px,0)';
        backdrop.style.backgroundColor = scaledDimmerColor(dimmerColor, Math.max(.5, 1 - gesture.distance / window.innerHeight));
      });
      const release = event => {
        if (!gesture || event.pointerId !== gesture.id) return;
        const distance = gesture.distance, id = gesture.id;
        gesture = null;
        if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
        if (event.type === 'pointerup' && distance >= 90) {
          backdrop.requestDismiss();
          if (!backdrop.inert) { dialog.style.transform = ''; backdrop.style.backgroundColor = ''; }
          return;
        }
        const revision = gestureRevision;
        const reset = () => {
          if (revision === gestureRevision && isCurrentDialog(dialog)) { dialog.style.transform = ''; backdrop.style.backgroundColor = ''; }
        };
        const draggedColor = window.getComputedStyle(backdrop).backgroundColor;
        backdrop.style.backgroundColor = '';
        animateSurface(backdrop, [{backgroundColor:draggedColor}, {backgroundColor:dimmerColor}], {duration:260});
        const animation = animateSurface(dialog, [
          {transform:'translate3d(0,' + distance + 'px,0)'},
          {transform:'translate3d(0,-1px,0)', offset:.8},
          {transform:'translate3d(0,0,0)'},
        ], {duration:260});
        if (animation) animation.finished.then(reset, reset); else reset();
      };
      handle.addEventListener('pointerup', release);
      handle.addEventListener('pointercancel', release);
      handle.addEventListener('lostpointercapture', release);
    });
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
    const finish = () => {
      if (finished) return;
      finished = true;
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
    const directional = backdrop.classList.contains('motion-task-modal');
    let y = 0;
    try { y = new DOMMatrixReadOnly(transform).m42; } catch (error) { /* Older WebViews. */ }
    const dimmerColor = window.getComputedStyle(backdrop).backgroundColor;
    animateSurface(backdrop, [{backgroundColor:dimmerColor}, {backgroundColor:scaledDimmerColor(dimmerColor,0)}], {duration:160});
    const animation = animateSurface(dialog, [
      {transform, opacity:window.getComputedStyle(dialog).opacity},
      {transform:directional ? 'translateX(64px)' : 'translate3d(0,' + (y + 24) + 'px,0) scale(.99)', opacity:0},
    ], {duration:160});
    if (animation) animation.finished.then(finish, finish); else finish();
    // Backgrounded WebViews do not guarantee animation completion callbacks.
    setTimeout(finish, 220);
  }

  // Строкой — как раньше, объектом — когда одной фразы мало: у снятия с
  // должности последствия шире вопроса, и о них надо сказать до нажатия.
  function confirmAction(ask, onYes) {
    const o = typeof ask === 'string' ? { body: ask } : ask;
    modal(o.title || 'Подтверждение',
      '<p>' + esc(o.body) + '</p>' +
      (o.note ? '<div class="row__sub">' + esc(o.note) + '</div>' : '') +
      '<div class="btn-row' + (o.cancelLabel ? ' draft-confirm-actions' : '') + '">' +
      '<button class="btn btn--danger" id="confirmYes">' + esc(o.confirmLabel || 'Подтвердить') + '</button>' +
      '<button class="btn btn--ghost" id="confirmNo">' + esc(o.cancelLabel || 'Отмена') + '</button></div>',
      () => {
        document.getElementById('confirmYes').onclick = () => { closeModal(); onYes(); };
        document.getElementById('confirmNo').onclick = closeModal;
      });
  }

  // --- Навигация ------------------------------------------------------------

  // Federal/coordinator/superuser видят организацию не через одну общую
  // «управленческую» вкладку, а через три раздельных кабинета (иначе
  // организационные инструменты — аналитика, новости, регионы — мешаются
  // с данными одного конкретного региона в одном и том же списке вкладок):
  //   personal — «Личная информация»/«Новости», как и у всех;
  //   own      — их собственный кабинет: аналитика по всем регионам,
  //              новости, управление регионами, свои задачи —
  //              ничего из этого не привязано к одному региону;
  //   region   — конкретный регион (выбранный в селекторе) в режиме
  //              просмотра: сводка/состав/финансы/... того региона.
  // У руководителя региона и руководителя ячейки такого разделения нет —
  // у них всего один регион и он же их единственный кабинет, поведение не
  // меняется (просто государство `region` для них — единственное).
  function hasOwnCabinet() {
    return Boolean(state.me) && (meHasRole('federal') || meHasRole('coordinator') || meHasRole('superuser'));
  }

  function tabsConfig() {
    if (state.cabinetMode === 'personal') {
      // Five daily destinations stay visible for every personal account.
      // Shopping and account settings are secondary actions in the profile.
      const personal = [
        { id: 'home', label: 'Новости', badge: (state.me.counters || {}).news },
        { id: 'tasks', label: 'Задачи', badge: (state.me && state.me.counters || {}).new_tasks },
        { id: 'character', label: 'Академия' },
        { id: 'myEvents', label: 'События', badge: (state.me.counters || {}).personal_events },
        { id: 'profile', label: 'Профиль' },
      ];
      if (chatPreview) return [
        personal[0], { id:'chats', label:'Чаты' }, personal[1], personal[3], personal[2]
      ];
      return personal;
    }

    const counters = (state.me && state.me.counters) || {};

    if (state.cabinetMode === 'own') {
      const items = [
        { id: 'analytics', label: 'Аналитика' },
        { id: 'tasks', label: 'Задачи', badge: counters.management_tasks },
        { id: 'news', label: 'Новости', badge: counters.news },
        { id: 'regions', label: 'Регионы' },
      ];
      // Подтверждение анкет в Mini App — пока только у superuser, обкатываем
      // интерфейс перед тем, как отдавать его federal (см.
      // api/routers/applications.py); в боте подтверждение по-прежнему
      // доступно federal через кнопку «📝 Подтверждения».
      if (state.me && state.me.is_supervisor) {
        items.push({ id: 'applications', label: 'Заявки', badge: counters.pending_applications });
      }
      if (state.me.funding_enabled) items.push({ id: 'funding', label: 'Финансирование' });
      items.push({ id: 'reports', label: 'Отчёты' });
      items.push({ id: 'bureau', label: 'Состав бюро' });
      items.push({ id: 'character', label: 'Академия' });
      if (state.me.ball && state.me.ball.can_manage) items.push({ id: 'ballManage', label: 'Участники бала' });
      return items;
    }

    // cabinetMode === 'region' — конкретный регион: свой (у leader/cell_leader)
    // или просматриваемый (у federal/coordinator/superuser).
    // Порядок здесь — это и порядок в нижней панели: первые четыре занимают
    // её места, остальные уходят в «Ещё» (см. renderTabs). Поэтому впереди
    // стоит ежедневная работа и то, у чего есть счётчик непрочитанного, а
    // финансы, ячейки, документы и отчёты — то, что открывают периодически.
    const items = [
      { id: 'dashboard', label: 'Сводка' },
      { id: 'members', label: 'Состав', badge: ((counters.regions || {})[state.regionId] || {}).new_purchases },
      { id: 'events', label: 'События', badge: ((counters.regions || {})[state.regionId] || {}).events },
    ];
    // У federal/coordinator/superuser задачи — в их собственном кабинете
    // (cabinetMode 'own'), не здесь, где они бы мешались с данными
    // просматриваемого региона. У leader/cell_leader отдельного «своего»
    // кабинета нет — задачи остаются прямо тут же, как и раньше.
    if (!hasOwnCabinet()) {
      items.splice(1, 0, { id: 'tasks', label: 'Задачи', badge: counters.management_tasks });
      if (state.me && state.me.role === 'leader') {
        items.push({ id: 'applications', label: 'Заявки', badge: counters.pending_applications });
      }
    }
    items.push({ id: 'character', label: 'Академия' });
    items.push({ id: 'finance', label: 'Финансы' });
    // Руководитель ячейки работает через эти же вкладки — сервер сам сужает
    // их до его ячейки (см. utils/access.actor_cell). Отдельная вкладка нужна
    // только тем, кто ячейками управляет: руководителю региона и выше.
    if (state.me && state.me.role !== 'cell_leader') {
      items.push({ id: 'cells', label: 'Вузовские ячейки' });
    }
    // University catalogue remains available to registration and profile APIs.
    // Its standalone management tab is hidden by product decision.
    if (state.me && !state.me.cell) items.push({ id: 'documents', label: 'Документы' });
    // Отчёты — по региону/ячейке в целом, руководителю ячейки не нужны
    // (у него нет полномочий за пределами своей ячейки).
    if (state.me && state.me.role !== 'cell_leader') {
      items.push({ id: 'reports', label: 'Отчёты' });
    }
    // «Новости»: руководителю региона и ячейки публиковать больше негде,
    // а у federal/coordinator для этого есть свой кабинет.
    if (!hasOwnCabinet()) {
      items.push({ id: 'news', label: 'Новости', badge: counters.news });
    }
    if (state.me.ball && state.me.ball.can_manage) items.push({ id: 'ballManage', label: 'Участники бала' });
    return items;
  }

  // Иконки нижней панели. Рисуем контуром (stroke), одним стилем и на сетке
  // 24×24 — так они одинаково читаются и перекрашиваются вместе с текстом
  // через currentColor, в отличие от эмодзи.
  const TAB_ICON_PATHS = {
    chat: '<path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l1.5-3.4A7.5 7.5 0 1 1 20 11.5Z"/><path d="M9 10.5h7m-7 3h4"/>',
    send: '<path d="m22 2-7 20-4-9-9-4 20-7ZM22 2 11 13"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    upload: '<path d="M12 16V3m-5 5 5-5 5 5M4 15v6h16v-6"/>',
    edit: '<path d="m16 3 5 5M4 20l4-1L20 7a2.1 2.1 0 0 0-3-3L5 16z"/>',
    search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
    arrowLeft: '<path d="m10 5-7 7 7 7M3 12h18"/>',
    chevron: '<path d="m9 5 7 7-7 7"/>',
    book: '<path d="M3 4c4-1 6 0 9 2 3-2 5-3 9-2v15c-4-1-6 0-9 2-3-2-5-3-9-2zM12 6v15"/>',
    filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
    close: '<path d="m6 6 12 12M6 18 18 6"/>',
    trash: '<path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/>',
    home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V20h13V9.5"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    shield: '<path d="M12 3l7 3v6c0 4.4-3 7.8-7 9-4-1.2-7-4.6-7-9V6z"/>',
    bag: '<path d="M5 8h14l-1 12H6z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
    person: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.6 3.1-6.5 7-6.5s7 2.9 7 6.5"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    people: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M16 5.5a3 3 0 0 1 0 5.8"/><path d="M17.5 14.2c2 .8 3.5 2.7 3.5 5.3"/>',
    wallet: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/><circle cx="17" cy="14.5" r="1"/>',
    transfer: '<path d="M3 8h16m-4-4 4 4-4 4M21 16H5m4-4-4 4 4 4"/>',
    checks: '<path d="M9 5h9M9 12h9M9 19h9"/><path d="M4 5.5l1.2 1.2L7.5 4"/><path d="M4 12.5l1.2 1.2L7.5 11"/><path d="M4 19.5l1.2 1.2L7.5 18"/>',
    building: '<path d="M4 20V9l8-5 8 5v11"/><path d="M9 20v-6h6v6"/>',
    doc: '<path d="M6 3h7l5 5v13H6z"/><path d="M13 3v5h5"/>',
    download: '<path d="M12 3v12"/><path d="M8 11l4 4 4-4"/><path d="M4 20h16"/>',
    news: '<path d="M4 5h13v14H4z"/><path d="M17 9h3v8a2 2 0 0 1-3 1.7"/><path d="M7 9h7M7 13h7M7 16h4"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.5 3.8 5.6 3.8 9S14.5 18.5 12 21c-2.5-2.5-3.8-5.6-3.8-9S9.5 5.5 12 3z"/>',
    inbox: '<path d="M4 13h4l1.5 3h5L16 13h4"/><path d="M4 13 6.5 5h11L20 13v6H4z"/>',
    more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
    star: '<path d="M12 3l2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6L7.1 18.2l.9-5.5-4-3.9L9.6 8z"/>',
  };

  const TAB_ICONS = {
    ballManage: 'people',
    home: 'news',
    dashboard: 'chart',
    members: 'people',
    events: 'calendar',
    myEvents: 'calendar',
    finance: 'wallet',
    cells: 'building',
    universities: 'building',
    documents: 'doc',
    tasks: 'checks',
    reports: 'download',
    funding: 'transfer',
    people: 'people',
    analytics: 'chart',
    regions: 'globe',
    applications: 'inbox',
    bureau: 'star',
    news: 'news',
    chats: 'chat',
    character: 'shield',
    academyManage: 'shield',
    shop: 'bag',
    profile: 'person',
    plus: 'plus', upload: 'upload', edit: 'edit', search: 'search', arrowLeft: 'arrowLeft', chevron: 'chevron', send: 'send',
    book: 'book', download: 'download', filter: 'filter', close: 'close', trash: 'trash',
  };

  function tabIcon(id) {
    const paths = TAB_ICON_PATHS[TAB_ICONS[id] || 'more'] || TAB_ICON_PATHS.more;
    return '<svg class="tab__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  }

  // В панель влезает пять пунктов. Если разделов больше, последнее место
  // занимает «Ещё» — остальные уходят в шторку. Счётчик скрытого раздела не
  // теряется: на «Ещё» загорается точка.
  const NAV_SLOTS = 5;
  function navigationCapacity() {
    if (chatPreview && state.cabinetMode === 'personal') return NAV_SLOTS;
    const rootFont = parseFloat(getComputedStyle(document.documentElement).fontSize);
    if (innerWidth < 430 && rootFont >= 20) return 3;
    return NAV_SLOTS;
  }

  // Подложка активной вкладки переезжает, а не перескакивает. Живёт
  // отдельным элементом поверх сетки кнопок: сама сетка перерисовывается
  // целиком при каждой смене раздела, и полоска внутри неё анимироваться бы
  // не смогла — новый элемент начинает сразу на месте.
  function moveTabMarker(tabs) {
    if (!tabs || !tabs.isConnected) return;
    const capacity = navigationCapacity();
    document.documentElement.classList.toggle('large-navigation', capacity === 3);
    if (tabs.dataset.capacity && Number(tabs.dataset.capacity) !== capacity && state.me) {
      renderTabs();
      return;
    }
    document.documentElement.style.setProperty('--dock-height', tabs.getBoundingClientRect().height + 'px');
    let marker = tabs.querySelector('.tabs__marker');
    if (!marker) {
      marker = document.createElement('span');
      marker.className = 'tabs__marker';
      tabs.appendChild(marker);
    }
    const active = tabs.querySelector('.tab--active');
    if (!active || !tabs.getClientRects().length) { stopMotion(marker); marker.style.opacity = '0'; marker.dataset.target = ''; return; }
    const width = Math.max(0, Math.round((active.getBoundingClientRect().width - 4) * 2) / 2);
    const x = Math.round((active.offsetLeft + 2) * 2) / 2;
    const y = Math.max(0, active.offsetTop - 5);
    marker.style.height = Math.max(44, active.getBoundingClientRect().height) + 'px';
    marker.style.bottom = 'auto';
    const target = x + ':' + y + ':' + width;
    if (marker.dataset.target === target && marker.style.opacity === '1') return;
    const visible = marker.style.opacity === '1';
    const previous = window.getComputedStyle(marker);
    const previousTransform = previous.transform;
    const previousWidth = previous.width;
    stopMotion(marker);
    marker.style.transition = 'none';
    marker.style.opacity = '1';
    marker.style.width = width + 'px';
    marker.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    marker.dataset.target = target;
    marker.setAttribute('aria-hidden', 'true');
    if (visible) animateSurface(marker, [
      {transform:previousTransform, width:previousWidth},
      {transform:marker.style.transform, width:width + 'px'},
    ], {duration:PAGE_DURATION, easing:'cubic-bezier(.32,.72,0,1)'});
  }

  // Resize and font loading can change Russian labels and the selected pill.
  if (window.ResizeObserver) {
    new ResizeObserver(() => moveTabMarker(document.getElementById('tabs')))
      .observe(document.getElementById('tabs'));
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => moveTabMarker(document.getElementById('tabs')));
  window.addEventListener('resize', () => moveTabMarker(document.getElementById('tabs')), {passive:true});

  function renderTabs() {
    const items = tabsConfig();
    const iconOnly = chatPreview && state.cabinetMode === 'personal';
    const profileButton = document.getElementById('previewProfile');
    if (iconOnly && ['profile', 'shop'].includes(state.tab)) profileButton.setAttribute('aria-current', 'page');
    else profileButton.removeAttribute('aria-current');
    // В личном кабинете лента новостей — не отдельный пункт панели, а экран,
    // куда уходят с «Главной». Подсвечиваем её, чтобы панель не выглядела
    // так, будто человек нигде.
    let activeId = state.cabinetMode === 'personal' && state.tab === 'news' ? 'home' : state.tab;
    if (state.tab === 'funding' && state.cabinetMode === 'region') activeId = 'finance';
    if (state.tab === 'shop' && state.cabinetMode === 'personal') activeId = 'profile';
    // Страница человека — не вкладка: подсвечиваем ту, с которой на неё ушли.
    if (state.tab === 'person') activeId = state.personBackTab || 'home';
    // Панель всегда из пяти кнопок: не помещается — последняя становится «Ещё».
    const capacity = navigationCapacity();
    const visible = items.length > capacity ? items.slice(0, capacity - 1) : items;
    const hidden = items.length > capacity ? items.slice(capacity - 1) : [];

    let html = visible.map((item) =>
      '<button type="button" class="tab' + (activeId === item.id ? ' tab--active' : '') + '" data-tab="' + item.id + '"' + (activeId === item.id ? ' aria-current="page"' : '') + '>' +
      tabIcon(iconOnly && item.id === 'character' ? 'book' : item.id) +
      '<span class="' + (iconOnly ? 'sr-only' : 'tab__label') + '">' + esc(item.label) + '</span>' +
      (item.badge ? '<span class="tab__badge" title="' + esc(String(item.badge)) + '">' + (Number(item.badge) > 99 ? '99+' : esc(String(item.badge))) + '</span>' : '') +
      '</button>').join('');

    if (hidden.length) {
      const activeInside = hidden.find((item) => item.id === activeId);
      const badgeInside = hidden.some((item) => item.badge);
      html += '<button type="button" class="tab' + (activeInside ? ' tab--active' : '') + '" id="tabMore" aria-haspopup="dialog"' +
        (activeInside ? ' aria-current="page" aria-label="Разделы. Открыт раздел «' + esc(activeInside.label) + '»"' : '') + '>' +
        tabIcon('more') + '<span class="tab__label">Разделы</span>' +
        (badgeInside ? '<span class="tab__dot"></span>' : '') + '</button>';
    }

    const tabs = document.getElementById('tabs');
    const focusedControl = tabs.contains(document.activeElement) ? document.activeElement : null;
    const focusedTab = focusedControl && focusedControl.dataset.tab;
    const focusedMore = focusedControl && focusedControl.id === 'tabMore';
    // Кнопки меняем, полоску оставляем: если пересоздать и её, она будет
    // каждый раз появляться на новом месте, а не переезжать туда.
    Array.from(tabs.children).forEach((node) => {
      if (!node.classList.contains('tabs__marker')) node.remove();
    });
    tabs.insertAdjacentHTML('afterbegin', html);
    tabs.dataset.capacity = capacity;
    moveTabMarker(tabs);
    on('[data-tab]', 'click', (event) => {
      goSection(event.currentTarget.dataset.tab, true);
    }, tabs);
    if (hidden.length) document.getElementById('tabMore').onclick = () => moreSheet(items, hidden);
    // Counter updates and navigation recreate buttons. Keep keyboard focus on
    // the same destination instead of dropping it back to the document body.
    const replacement = focusedMore ? document.getElementById('tabMore') :
      focusedTab ? tabs.querySelector('[data-tab="' + focusedTab + '"]') : null;
    if (replacement) replacement.focus({preventScroll:true});
  }

  const sectionHelp = {
    dashboard: 'Состав, деньги и ближайшие события региона', analytics: 'Сравнить показатели доступных регионов',
    members: 'Найти участника, изменить сведения и статус', events: 'Создать мероприятие и отметить участников',
    finance: 'Деньги, доходы и расходы региона', funding: 'Деньги, планы по месяцам, выдачи и остаток финансирования',
    reports: 'Скачать отчёт по региону, ячейкам или финансированию', cells: 'Руководители, состав и статус вузовских ячеек',
    applications: 'Заявка, одобрить вступление', tasks: 'Задача, поручить, выполнить, проверить результат',
    bureau: 'назначить должность должности закрепить регион', regions: 'Открыть отделение и управлять назначениями',
    ballManage: 'Пригласить на бал, отозвать приглашение, участники',
    character: 'Библиотека, вокабуляр и подготовка к менторству', documents: 'Загрузить и скачать документы региона',
    news: 'Лента, публикации и черновики', profile: 'Личные сведения и настройки', home: 'Новости и события',
    myEvents: 'Мероприятия, в которых можно участвовать', shop: 'Товары и заказы'
  };
  function goSection(id, scrollOnReselect = false) {
    requestNavigation(() => {
      if (state.tab === id) {
        if (scrollOnReselect && displayedScreenKey === screenKey() && window.scrollY > 0) {
          window.scrollTo({top:0, behavior:motionPreference.matches ? 'instant' : 'smooth'});
        }
        return;
      }
      if (id === 'reports') rememberReportOrigin(state.tab);
      state.tab = id; renderTabs(); renderTab();
    });
  }
  function moreSheet(items, extraItems) {
    const additional = new Set(extraItems.map(item => item.id));
    const actions = [];
    const has = id => items.some(item => item.id === id);
    if (has('finance') && canEdit()) actions.push(
      {id:'expense', label:'Записать расход', section:'finance', kind:'expense', control:'addTx', terms:'добавить внести оплатить расход расходы'},
      {id:'income', label:'Записать доход', section:'finance', kind:'income', control:'addTx', terms:'добавить внести поступление деньги доходы'});
    if (has('tasks') && state.cabinetMode !== 'personal') actions.push({id:'task', label:'Поставить задачу', section:'tasks', control:'addTask', terms:'назначить создать добавить поручение задачу'});
    if (has('events') && canEdit()) actions.push({id:'event', label:'Создать мероприятие', section:'events', control:'addEvent', terms:'добавить запланировать встречу событие мероприятие'});
    modal('Разделы', '<div class="field"><label for="sectionSearch">Найти раздел или действие</label>' +
      '<input id="sectionSearch" type="search" placeholder="Отчёт, состав, задачи…" /></div>' +
      '<div class="more-list">' + actions.map(action => '<button type="button" class="more-list__item" hidden data-action="' + action.id +
        '" data-search="' + esc(action.label + ' ' + action.terms) + '">' + tabIcon('plus') + '<span class="more-list__label">' + esc(action.label) + '</span>' + tabIcon('chevron') + '</button>').join('') + items.map(item =>
        '<button class="more-list__item' + (item.id === state.tab ? ' more-list__item--active' : '') + '"' + (item.id === state.tab ? ' aria-current="page"' : '') + (additional.has(item.id) ? '' : ' hidden') + ' data-more="' + item.id + '">' + tabIcon(item.id) +
        '<span class="more-list__label" data-search="' + esc(item.label + ' ' + (sectionHelp[item.id] || '')) + '">' + esc(item.label) + (item.id === 'finance' ? '<small class="section-description">Доходы и расходы</small>' : item.id === 'funding' ? '<small class="section-description">План и выдачи</small>' : '') + '</span>' + tabIcon('chevron') +
        (item.badge ? '<span class="more-list__badge">' + item.badge + '</span>' : '') + '</button>').join('') +
      '</div><p id="sectionSearchEmpty" hidden>Ничего не найдено. Попробуйте другое слово.</p>', (root) => {
        document.getElementById('sectionSearch').oninput = event => {
          const words = event.target.value.toLocaleLowerCase('ru').replace(/ё/g, 'е').match(/[а-яa-z0-9]+/g) || []; let found = 0;
          root.querySelectorAll('[data-more],[data-action]').forEach(button => {
            const source = button.matches('[data-action]') ? button : button.querySelector('[data-search]');
            const text = source.dataset.search.toLocaleLowerCase('ru').replace(/ё/g, 'е');
            const matches = words.every(word => text.includes(word) || word.length > 4 && text.includes(word.slice(0, -2)));
            button.hidden = words.length ? !matches : !additional.has(button.dataset.more);
            if (!button.hidden) found++;
          });
          document.getElementById('sectionSearchEmpty').hidden = Boolean(found);
        };
        on('[data-more]', 'click', event => { const id = event.currentTarget.dataset.more; closeModal(); goSection(id); }, root);
        on('[data-action]', 'click', event => {
          const action = actions.find(item => item.id === event.currentTarget.dataset.action);
          if (!action) return;
          closeModal(true);
          pendingSectionAction = {...action, scope:screenScopeKey()};
          requestNavigation(() => { state.tab = action.section; renderTabs(); renderTab(); });
        }, root);
      });
  }
  function managementGuide() {
    if (!state.me || state.cabinetMode === 'personal') return '';
    const own = state.cabinetMode === 'own';
    const home = own ? 'analytics' : 'dashboard';
    const isHome = state.tab === home;
    if (state.tab === 'reports') return '';
    const shortcuts = isHome ? tabsConfig().filter(t => t.id === 'reports' || t.id === 'funding' || (t.id === 'applications' && t.badge > 0)) : [];
    const parent = !own && state.tab === 'funding' ? 'finance' : home;
    const parentLabel = parent === 'finance' ? 'К операциям' : own ? 'К аналитике' : 'К сводке';
    const back = !isHome ? '<button class="btn btn--small btn--ghost guide-back" data-section-go="' + parent + '">' + tabIcon('arrowLeft') + parentLabel + '</button>' : '';
    const regions = !own && hasOwnCabinet() ? '<button class="btn btn--small btn--ghost" id="backToManagement">' + tabIcon('arrowLeft') +
      (regionOrigin?.user === state.me.id && regionOrigin.tab === 'analytics' ? 'К аналитике' : 'Все регионы') + '</button>' : '';
    if (!back && !regions && !shortcuts.length) return '';
    return '<nav class="management-guide" aria-label="Быстрые действия">' +
      (back || regions ? '<div class="management-guide__context">' + back + regions + '</div>' : '') +
      (shortcuts.length ? '<div class="management-shortcuts">' + shortcuts.map(t => '<button class="management-shortcut" data-section-go="' + t.id + '">' + tabIcon(t.id) + '<span>' + esc(t.label) + (t.badge ? ' · ' + t.badge : '') + '</span></button>').join('') + '</div>' : '') + '</nav>';
  }

  function ownCabinetLabel() {
    if (meHasRole('federal')) return 'Кабинет федерального координатора';
    if (meHasRole('coordinator')) return 'Кабинет координатора регионов';
    return 'Кабинет управления'; // superuser — переходный период, план §6
  }

  // Один список в углу — переключение между личным кабинетом, (у
  // federal/coordinator/superuser) их собственным кабинетом и каждым
  // отдельным регионом по одному — три раздельных пункта, не два, чтобы
  // организационные инструменты не путались с данными одного региона
  // (см. комментарий над tabsConfig).
  // --- Переключение кабинетов ------------------------------------------------
  // Раньше это был системный список <select>: на телефоне он открывает
  // окно операционной системы, выпадает из вида кабинета, и, главное, в него
  // нечего добавить — а добавить нужно. Руководитель отделения он же и
  // участник; сидя в личном кабинете, он не видел, что в управленческом его
  // ждёт задача (вкладки «Задачи» в личном нет вовсе, значок висел только на
  // ней самой). Теперь у каждого кабинета свой счётчик, а на самой кнопке —
  // сумма по остальным: из личного видно, что в другом месте что-то ждёт.

  function cabinetItems() {
    const me = state.me || {};
    const counters = me.counters || {};
    const items = [];

    if (me.has_personal_cabinet) {
      items.push({
        value: 'personal',
        kind: 'personal',
        label: 'Личный кабинет',
        // На кнопке в шапке — коротко: рядом с именем человека места мало, а
        // какого рода кабинет, уже сказал значок.
        short: 'Личный кабинет',
        badge: (counters.new_tasks || 0) + (counters.personal_academy || 0) + (counters.personal_events || 0) + (counters.news || 0),
        sharedNews: counters.news || 0,
        active: state.cabinetMode === 'personal',
      });
    }

    if (hasOwnCabinet()) {
      items.push({
        value: 'own',
        kind: 'own',
        label: ownCabinetLabel(),
        short: 'Управление',
        // У federal/coordinator/superuser «Задачи» живут именно здесь.
        badge: (counters.management_tasks || 0) + (counters.pending_applications || 0) + (counters.news || 0),
        sharedNews: counters.news || 0,
        active: state.cabinetMode === 'own',
      });
    }

    (me.regions || []).forEach((region) => {
      // Руководителю ячейки кабинет подписываем вузом, а не регионом. Регион
      // ему доступен только как рамка вокруг его ячейки: людей всего города
      // он там не увидит, а надпись «Санкт-Петербург» обещала именно их.
      // Регион остаётся в развёрнутом списке — чтобы было видно, где ячейка.
      const cell = me.cell && me.cell.region_id === region.id ? me.cell : null;
      items.push({
        value: 'region:' + region.id,
        kind: 'region',
        label: cell ? cell.name + ' · ' + region.name : region.name,
        short: cell ? cell.name : region.name,
        // У руководителя отделения своего «верхнего» кабинета нет, и задачи
        // лежат прямо здесь — значит и считать их надо здесь.
        badge: (((counters.regions || {})[region.id] || {}).new_purchases || 0) + (((counters.regions || {})[region.id] || {}).academy || 0) + (((counters.regions || {})[region.id] || {}).events || 0) + (hasOwnCabinet() ? 0 : counters.management_tasks || 0),
        active: state.cabinetMode === 'region' && region.id === state.regionId,
      });
    });

    return items;
  }

  function cabinetIcon(kind) {
    const paths = {
      personal: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM5 20c1.2-3.2 4-5 7-5s5.8 1.8 7 5',
      own: 'M12 3l2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6L7.1 18.2l.9-5.5-4-3.9L9.6 8z',
      region: 'M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11zM12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
    };
    return '<svg class="cabinet__icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="' +
      (paths[kind] || paths.region) + '"></path></svg>';
  }

  function renderCabinetSwitch() {
    const button = document.getElementById('cabinetSwitch');
    const items = cabinetItems();
    const current = items.find((item) => item.active) || items[0] || {kind:'personal',short:'Кабинет'};
    button.hidden = items.length <= 1;
    const context = document.getElementById('cabinetContext');
    context.hidden = !button.hidden || state.cabinetMode === 'personal';
    context.textContent = context.hidden ? '' : current.label;
    const row = button.closest('.topbar__row');
    const profileButton = document.getElementById('previewProfile');
    profileButton.hidden = !chatPreview || state.cabinetMode !== 'personal';
    const logout = document.getElementById('browserLogout');
    if (logout) logout.hidden = !profileButton.hidden;
    row.hidden = button.hidden && context.hidden && profileButton.hidden && !logout;
    row.closest('.topbar').classList.toggle('topbar--empty', row.hidden && !state.me.impersonated_by);
    if (button.hidden) return;
    // На кнопке — то, что ждёт в ДРУГИХ кабинетах: про текущий человек и так
    // всё видит по значкам на вкладках.
    const others = items.filter(item => !item.active);
    const elsewhere = others.reduce((sum, item) => sum + item.badge - (item.sharedNews || 0), 0) +
      Math.max(0, ...others.map(item => item.sharedNews || 0));
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-labelledby', elsewhere ? 'cabinetCurrentName cabinetAlertCount' : 'cabinetCurrentName');
    button.setAttribute('aria-describedby', 'cabinetSwitchHelp');

    button.innerHTML =
      cabinetIcon(current.kind) +
      '<span class="cabinet__label" id="cabinetCurrentName">' + esc(current.short || current.label) + '</span>' +
      (elsewhere ? ' <span class="cabinet__badge" id="cabinetAlertCount" title="' + esc(String(elsewhere)) + '">' + (elsewhere > 99 ? '99+' : esc(String(elsewhere))) + '</span>' : '') +
      '<span hidden id="cabinetSwitchHelp">Сменить кабинет. ' + esc(current.label || current.short) +
      (elsewhere ? '. Новых уведомлений в других кабинетах — ' + esc(String(elsewhere)) : '') + '</span>' +
      '<svg class="cabinet__chev" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10l5 5 5-5"></path></svg>';

    button.onclick = cabinetSheet;
  }

  function cabinetSheet() {
    const items = cabinetItems();
    modal('Кабинеты',
      '<div class="more-list">' + items.map((item) =>
        '<button type="button" class="more-list__item cabinet-row' +
        (item.active ? ' more-list__item--active' : '') +
        '" data-cabinet="' + esc(item.value) + '">' +
        cabinetIcon(item.kind) +
        '<span class="more-list__label">' + esc(item.label) + '</span>' +
        (item.badge ? '<span class="more-list__badge">' + item.badge + '</span>' : '') +
        (item.active
          ? '<svg class="cabinet-row__check" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
            'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg>'
          : '') +
        '</button>').join('') + '</div>' + (state.authOptions && (state.authOptions.vk || state.authOptions.vk_mini) ? '<button type="button" class="btn btn--ghost btn--block" id="accountLoginSettings">Способы входа</button>' : ''),
      () => {
        const settings = document.getElementById('accountLoginSettings');
        if (settings) settings.onclick = () => loginSettings().catch(fail);
        on('[data-cabinet]', 'click', (event) => {
          closeModal();
          switchCabinet(event.currentTarget.dataset.cabinet);
        });
      });
  }

  async function beginVkLogin(link) {
    const article = Number(new URLSearchParams(location.search).get('article'));
    const result = await api(link ? '/auth/vk/link' : '/auth/vk/start', {method:'POST', body:{article_id:Number.isSafeInteger(article) && article > 0 ? article : null}});
    const url = new URL(result.url);
    if (url.origin !== 'https://id.vk.ru') throw new Error('Не удалось открыть VK ID. Повторите попытку.');
    location.assign(url.href);
  }

  async function loginSettings() {
    if (vkMini || state.authOptions && state.authOptions.vk_mini && !state.authOptions.vk) return miniLoginSettings();
    if (state.authOptions && state.authOptions.vk_mini && state.authOptions.vk) {
      modal('Способы входа', '<p>Подключите нужный способ входа к своему кабинету.</p><div class="btn-row"><button type="button" class="btn btn--vk" id="chooseMiniLogin">Приложение ВКонтакте</button><button type="button" class="btn btn--ghost" id="chooseVkIdLogin">VK ID в браузере</button></div>', () => {
        document.getElementById('chooseMiniLogin').onclick = () => miniLoginSettings().catch(fail);
        document.getElementById('chooseVkIdLogin').onclick = () => vkIdLoginSettings().catch(fail);
      });
      return;
    }
    return vkIdLoginSettings();
  }

  async function vkIdLoginSettings() {
    const account = await api('/auth/vk/account');
    modal('Способы входа', '<p>' + (account.connected ? 'VK ID подключён. Вы можете входить в этот же кабинет из браузера.' : 'Подключите VK ID к этому кабинету, чтобы входить в браузере. Ваши роли, задания и история сохранятся.') + '</p>' +
      (account.connected ? '<div class="notice">VK ID подключён</div>' : '<button type="button" class="btn btn--vk" id="connectVk">Подключить VK ID</button>') +
      (account.can_unlink ? '<button type="button" class="btn btn--ghost" id="disconnectVk">Отключить VK ID</button>' : '') +
      '<p class="row__sub">' + (account.can_link ? 'Подключение и отключение доступны после повторного открытия кабинета в Telegram.' : 'VK ID — ваш способ входа в кабинет.') + '</p>', () => {
        const connect = document.getElementById('connectVk');
        if (connect) connect.onclick = async () => { connect.disabled = true; try { await beginVkLogin(true); } catch(e) { toast(e.message); connect.disabled = false; } };
        const disconnect = document.getElementById('disconnectVk');
        if (disconnect) disconnect.onclick = () => modal('Отключить VK ID?', '<p>Вход через Telegram сохранится. VK больше не будет открывать этот кабинет.</p><div class="btn-row"><button type="button" class="btn" id="confirmVkDisconnect">Отключить</button><button type="button" class="btn btn--ghost" id="cancelVkDisconnect">Отмена</button></div>', () => {
          document.getElementById('cancelVkDisconnect').onclick = closeModal;
          document.getElementById('confirmVkDisconnect').onclick = async (event) => {
            event.currentTarget.disabled = true;
            try { await api('/auth/vk/link', {method:'DELETE'}); closeModal(); toast('VK ID отключён'); }
            catch(e) { toast(e.message); event.currentTarget.disabled = false; }
          };
        });
      });
  }

  async function miniLoginSettings() {
    const account = await api('/auth/vk-mini/account');
    modal('Способы входа', '<p>' + (account.connected
      ? 'ВКонтакте подключён к этому кабинету. Роли, задания и история общие с Telegram.'
      : 'Подключите приложение ВКонтакте к своему кабинету. Роли, задания и история сохранятся.') + '</p>' +
      (account.connected ? '<div class="notice">ВКонтакте подключён</div>' : account.can_link ? '<button type="button" class="btn btn--vk" id="connectMini">Подключить ВКонтакте</button><div id="miniLinkResult"></div>' :
      '<p class="row__sub">Для подключения способа входа заново откройте кабинет в Telegram.</p>') +
      (account.can_link && !account.connected ? '<button type="button" class="btn btn--ghost btn--block" id="enterMiniPair">Ввести код из ВКонтакте</button>' : '') +
      (account.can_unlink ? '<button type="button" class="btn btn--ghost" id="disconnectMini">Отключить ВКонтакте</button>' : ''), () => {
      const enterPair = document.getElementById('enterMiniPair');
      if (enterPair) enterPair.onclick = miniPairConfirmation;
      submitOnce(document.getElementById('connectMini'), 'Готовлю ссылку…', async () => {
        try {
          const result = await api('/auth/vk-mini/link', {method:'POST'});
          const url = new URL(result.url);
          if (url.origin !== 'https://vk.ru' || !/^\/app[0-9]+$/.test(url.pathname)) throw new Error('Не удалось подготовить ссылку VK');
          document.getElementById('miniLinkResult').innerHTML = '<p>Ссылка действует 10 минут. Откройте её под своим VK-аккаунтом и подтвердите подключение.</p><a class="btn" id="miniOpenLink" target="_blank" rel="noopener noreferrer" href="' + esc(url.href) + '">Открыть приложение VK</a>';
          document.getElementById('miniOpenLink').onclick = (event) => {
            if (tg && typeof tg.openLink === 'function') { event.preventDefault(); tg.openLink(url.href); }
          };
        } catch (error) { fail(error); }
      });
      const disconnect = document.getElementById('disconnectMini');
      if (disconnect) disconnect.onclick = () => confirmAction('Отключить ВКонтакте? Вход через Telegram сохранится.', async () => {
        await api('/auth/vk-mini/link', {method:'DELETE'}); closeModal(); toast('ВКонтакте отключён');
      });
    });
  }

  function miniPairConfirmation() {
    modal('Подключить свой VK-аккаунт', '<p>В приложении VK нажмите «У меня уже есть кабинет», получите код и введите его здесь.</p>' +
      '<div class="field"><label for="miniPairCode">Код из ВКонтакте</label><input id="miniPairCode" class="account-pair-code" placeholder="XXXX-XXXX-XXXX" maxlength="16" autocomplete="off" autocapitalize="characters" spellcheck="false" /></div>' +
      '<p class="row__sub">Подключайте только свой аккаунт. Не вводите код, присланный другим человеком.</p><button type="button" class="btn btn--block" id="miniPairPreview">Проверить код</button>', () => {
      const input = document.getElementById('miniPairCode');
      input.focus();
      submitOnce(document.getElementById('miniPairPreview'), 'Проверяю…', async () => {
        const code = input.value.replace(/[ -]/g, '').toUpperCase();
        if (!/^[A-HJ-NP-Z2-9]{12}$/.test(code)) { toast('Введите 12 символов кода из VK'); return; }
        try {
          const target = await api('/auth/vk-mini/pair-preview', {method:'POST', body:{code}});
          modal('Подтвердить подключение', '<p>К вашему кабинету будет подключён аккаунт <strong>VK ID ' + esc(target.vk_user_id) + '</strong>.</p>' +
            '<p><a href="https://vk.ru/id' + esc(target.vk_user_id) + '" target="_blank" rel="noopener noreferrer">Проверить страницу ВКонтакте</a></p>' +
            '<p>Проверьте, что это ваш аккаунт и код получили вы сами. Роли, задания и история останутся в этом кабинете.</p>' +
            '<p class="row__sub">Если из VK уже отправлена повторная анкета, она будет закрыта после подключения.</p>' +
            '<div class="btn-row"><button type="button" class="btn" id="miniPairConfirm">Это мой аккаунт, подключить</button><button type="button" class="btn btn--ghost" id="miniPairCancel">Отмена</button></div>', () => {
            document.getElementById('miniPairCancel').onclick = closeModal;
            submitOnce(document.getElementById('miniPairConfirm'), 'Подключаю…', async () => {
              try {
                await api('/auth/vk-mini/pair-confirm', {method:'POST', body:{code}});
                closeModal(); toast('ВКонтакте подключён. Вернитесь в VK и откройте кабинет.');
              } catch (error) { fail(error); }
            });
          });
        } catch (error) { fail(error); }
      });
    });
  }

  async function renderMiniPair(gen) {
    setView('<div class="card register-card account-pair"><div class="card__title">Войти в свой кабинет</div>' +
      '<p>Однократно подключите свой VK-аккаунт к кабинету Telegram. После этого он будет открываться здесь с вашими ролями, заданиями и прогрессом.</p>' +
      '<button type="button" class="btn btn--block" id="miniCreatePair">Получить код подключения</button>' +
      '<div id="miniPairResult" class="account-pair__result" aria-live="polite"></div><button type="button" class="btn btn--ghost btn--block" id="miniPairBack">Назад</button></div>', gen);
    document.getElementById('miniPairBack').onclick = () => startRender((next) => renderRegisterView(next, null));
    submitOnce(document.getElementById('miniCreatePair'), 'Готовлю код…', async () => {
      try {
        const result = await api('/auth/vk-mini/pair', {method:'POST'});
        if (gen !== viewGen) return;
        const formatted = result.code.match(/.{1,4}/g).join('-');
        document.getElementById('miniPairResult').innerHTML = '<div class="field"><label for="miniPairValue">Код действует 10 минут</label><input id="miniPairValue" class="account-pair-code" readonly value="' + esc(formatted) + '" /></div>' +
          '<button type="button" class="btn btn--ghost btn--block" id="miniPairCopy">Скопировать код</button>' +
          '<ol class="account-pair-steps"><li>Откройте свой кабинет в Telegram.</li><li>В «Профиле» нажмите «Способы входа» → «Ввести код из ВКонтакте».</li><li>Введите код и подтвердите свой VK-аккаунт.</li><li>Вернитесь сюда и нажмите «Открыть мой кабинет».</li></ol>' +
          '<p class="row__sub">Не отправляйте код другим людям. Подключение подтверждается только в вашем Telegram-кабинете.</p>' +
          '<button type="button" class="btn btn--block" id="miniPairCheck">Открыть мой кабинет</button>';
        const codeInput = document.getElementById('miniPairValue');
        codeInput.onclick = () => codeInput.select();
        document.getElementById('miniPairCopy').onclick = async () => {
          try { await navigator.clipboard.writeText(formatted); toast('Код скопирован'); }
          catch (error) { codeInput.focus(); codeInput.select(); toast('Выделенный код можно скопировать вручную'); }
        };
        submitOnce(document.getElementById('miniPairCheck'), 'Проверяю…', async () => {
          try {
            const status = await api('/auth/vk-mini/start', {method:'POST', body:{}});
            if (gen !== viewGen) return;
            if (status.registered) await boot();
            else toast('Подтвердите подключение в своём Telegram-кабинете');
          } catch (error) { fail(error); }
        });
      } catch (error) { if (gen === viewGen) fail(error); }
    });
  }

  function wireMiniPairEntry() {
    const button = document.getElementById('miniExistingCabinet');
    if (button) button.onclick = () => startRender(renderMiniPair);
  }

  let regionOrigin = null;
  const regionQueries = new Map();
  function returnFromRegion() {
    const source = regionOrigin?.user === state.me.id ? regionOrigin.tab : 'regions';
    switchCabinet('own', source, true);
  }
  function switchCabinet(value, ownTab = 'analytics', explicitTab = false) {
    requestNavigation(() => {
    cabinetSections.set(screenScopeKey(), state.tab);
    const drilldown = explicitTab && value.startsWith('region:') && state.cabinetMode === 'own' && ['analytics','regions'].includes(state.tab);
    regionOrigin = drilldown ? {user:state.me.id,tab:state.tab} : null;
    if (value === 'personal') {
      state.cabinetMode = 'personal';
      state.tab = 'home';
    } else if (value === 'own') {
      state.cabinetMode = 'own';
      state.tab = ownTab;
    } else {
      state.cabinetMode = 'region';
      state.regionId = Number(value.split(':')[1]);
      state.tab = 'dashboard';
    }
    const remembered = cabinetSections.get(screenScopeKey());
    if (!drilldown && !explicitTab && remembered && tabsConfig().some(item => item.id === remembered) && !(value === 'own' && ownTab !== 'analytics')) state.tab = remembered;
    renderCabinetSwitch();
    renderTabs();
    renderTab();
    });
  }

  function renderTab() {
    if (pageTransition) finishPageTransition();
    if (state.tab === 'academyManage') state.tab = 'character';
    if (pendingSectionAction && (pendingSectionAction.scope !== screenScopeKey() || pendingSectionAction.section !== state.tab)) {
      pendingSectionAction = null;
    }
    document.body.dataset.cabinetMode = state.cabinetMode || 'personal';
    document.body.dataset.screen = state.tab || 'home';
    const renderers = {
      ballManage: renderBallManagement,
      dashboard: renderDashboard,
      members: renderMembers,
      finance: renderFinance,
      funding: renderFunding,
      events: renderEvents,
      documents: renderDocuments,
      cells: renderCells,
      universities: renderUniversities,
      tasks: renderTasks,
      analytics: renderAnalytics,
      reports: renderReports,
      profile: renderProfile,
      chats: renderChats,
      home: renderHome,
      person: renderPersonPage,
      bureau: renderBureau,
      news: renderNews,
      regions: renderRegionsTab,
      applications: renderApplicationsTab,
      academyManage: renderAcademy,
      character: renderAcademy,
      shop: renderShop,
      myEvents: renderParticipantEvents,
    };
    const renderer = renderers[state.tab] || renderDashboard;
    startRender((gen) => {
      showPageLoading();
      return renderer(gen);
    }, true);
  }

  function needRegion(gen) {
    if (state.regionId) return false;
    setView('<div class="empty">Регион не назначен. Обратитесь к координатору.</div>', gen);
    return true;
  }

  async function renderChats(gen) {
    await window.CabinetModules.ensure('chats');
    setView('<div class="chat-workspace"></div>', gen);
    disconnectChats = window.CabinetChats.mount(view().querySelector('.chat-workspace'), {
      api, esc, idempotencyKey, syncBack:syncTelegramBack, icon:tabIcon
    });
  }

  // --- Сводка ---------------------------------------------------------------

  async function renderDashboard(gen) {
    if (needRegion(gen)) return;
    const data = await api('/dashboard?region_id=' + state.regionId);

    const statuses = data.members.by_status.map((row) =>
      '<div class="row"><div class="row__main"><div class="row__title">' + esc(row.label) + '</div></div>' +
      '<div class="row__side">' + row.count + '</div></div>').join('');

    const events = data.upcoming_events.map(event =>
      '<button type="button" class="row dashboard-event" data-upcoming="' + event.id + '">' +
      '<span class="row__main"><span class="row__title">' + esc(event.title) + '</span>' +
      '<span class="row__sub">' + dateRu(event.date) + (event.time ? ', ' + esc(event.time) : '') +
      (event.location ? ' · ' + esc(event.location) : '') + '</span></span>' + tabIcon('chevron') + '</button>').join('');

    const birthdays = data.birthdays.length
      ? data.birthdays.map((person) =>
        '<div class="row"><div class="row__main"><div class="row__title">' + esc(person.full_name) + '</div>' +
        '<div class="row__sub">' + dateRu(person.date) + ' · ' + person.turns + ' лет</div></div></div>').join('')
      : '';

    setView(
      (events ? '<div class="card"><div class="card__title">Ближайшие события</div>' + events + '</div>' : '') +
      '<div class="grid">' +
      '<div class="stat"><div class="stat__label">' + (state.me.cell ? 'Баланс ячейки' : 'Баланс региона') + '</div>' +
      '<div class="stat__value">' + money(data.finance.balance) + '</div></div>' +
      '<div class="stat"><div class="stat__label">Состав</div>' +
      '<div class="stat__value">' + data.members.total + '</div></div>' +
      '<div class="stat"><div class="stat__label">Доходы' + (data.finance.period_label ? ' · ' + esc(data.finance.period_label) : '') + '</div>' +
      '<div class="stat__value' + (data.finance.period_income == null ? '' : ' stat__value--income') + '">' + money(data.finance.period_income) + '</div></div>' +
      '<div class="stat"><div class="stat__label">Расходы' + (data.finance.period_label ? ' · ' + esc(data.finance.period_label) : '') + '</div>' +
      '<div class="stat__value' + (data.finance.period_expense == null ? '' : ' stat__value--expense') + '">' + money(data.finance.period_expense) + '</div></div>' +
      '<div class="stat"><div class="stat__label">Новых в этом месяце</div>' +
      '<div class="stat__value stat__value--income">' + (data.members.new_this_month || 0) + '</div></div>' +
      '</div>' +

      '<div class="card"><div class="card__title">Состав по статусам</div>' + statuses + '</div>' +
      (birthdays ? '<div class="card"><div class="card__title">Дни рождения</div>' + birthdays + '</div>' : '')
    , gen);
    if (gen === viewGen) on('[data-upcoming]', 'click', e => eventCard(Number(e.currentTarget.dataset.upcoming)).catch(fail), view());
  }

  // --- Каталог вузов --------------------------------------------------------

  async function renderUniversities(gen) {
    if (needRegion(gen)) return;
    const data = await api('/universities/manage?region_id=' + state.regionId);
    const rows = data.items.length ? data.items.map((university) =>
      '<div class="row">' +
      '<div class="row__main"><div class="row__title">' + esc(university.name) + '</div>' +
      '<div class="row__sub">Участников: ' + university.members_total +
      (university.is_active ? '' : ' · в архиве') + '</div></div>' +
      '<div class="row__side"><button class="btn btn--ghost btn--small" data-uni-rename="' + university.id + '">Изменить</button> ' +
      '<button class="btn btn--ghost btn--small" data-uni-active="' + university.id + '">' +
      (university.is_active ? 'В архив' : 'Восстановить') + '</button></div></div>'
    ).join('') : '<div class="empty">В этом регионе пока нет вузов</div>';

    setView(
      '<div class="card"><div class="card__title">Каталог вузов</div><p>Вузы используются при регистрации и в карточках образования. Вузовская ячейка — отдельная группа участников: ею можно управлять в разделе «Вузовские ячейки».</p></div>' +
      '<button class="btn btn--block" id="addUniversity">Добавить ВУЗ</button>' +
      '<div class="card">' + rows + '</div>' +
      '<div class="card__note">Архивный ВУЗ остаётся в карточках участников, но больше не предлагается при регистрации и редактировании состава.</div>',
      gen
    );

    document.getElementById('addUniversity').onclick = () => universityNameModal(null);
    on('[data-uni-rename]', 'click', (event) => {
      const university = data.items.find((item) => item.id === Number(event.currentTarget.dataset.uniRename));
      if (university) universityNameModal(university);
    });
    on('[data-uni-active]', 'click', (event) => {
      const university = data.items.find((item) => item.id === Number(event.currentTarget.dataset.uniActive));
      if (!university) return;
      confirmAction({
        title: university.is_active ? 'Архивировать ВУЗ?' : 'Восстановить ВУЗ?',
        body: university.is_active
          ? university.name + ' исчезнет из выбора для новых и редактируемых участников.'
          : university.name + ' снова появится в списке вузов региона.',
        confirmLabel: university.is_active ? 'В архив' : 'Восстановить',
      }, async () => {
        try {
          await api('/universities/' + university.id, {
            method: 'PATCH', body: { is_active: !university.is_active },
          });
          startRender(renderUniversities);
        } catch (error) { fail(error); }
      });
    });
  }

  function universityNameModal(university) {
    modal(university ? 'Изменить ВУЗ' : 'Новый ВУЗ',
      '<div class="field"><label>Полное название</label><input id="universityName" value="' +
      esc(university ? university.name : '') + '" /></div>' +
      '<div class="btn-row"><button class="btn" id="universitySave">Сохранить</button>' +
      '<button class="btn btn--ghost" id="universityCancel">Отмена</button></div>',
      () => {
        document.getElementById('universityCancel').onclick = closeModal;
        document.getElementById('universitySave').onclick = async () => {
          const name = document.getElementById('universityName').value.trim();
          const problem = universityNameProblem(name);
          if (!name || problem) { toast(problem || 'Введите название ВУЗа'); return; }
          try {
            if (university) {
              await api('/universities/' + university.id, { method: 'PATCH', body: { name: name } });
            } else {
              await api('/universities', { method: 'POST', body: { name: name, region_id: state.regionId } });
            }
            closeModal();
            toast('Сохранено');
            startRender(renderUniversities);
          } catch (error) { fail(error); }
        };
      });
  }

  // --- Состав ---------------------------------------------------------------

  async function renderMembers(gen) {
    if (needRegion(gen)) return;
    const scope = [state.me.id, state.cabinetMode, state.regionId].join(':');
    const filter = state.membersFilters[scope] || (state.membersFilters[scope] = {q:'', status:''});
    const previousSearch = view().querySelector('#memberSearch[data-scope="' + scope + '"]');
    const requestedQuery = filter.q;
    const params = new URLSearchParams({ region_id: state.regionId });
    if (filter.q) params.set('q', filter.q);
    if (filter.status) params.set('status', filter.status);
    const data = await api('/members?' + params.toString());
    if (gen !== viewGen) throw STALE_RENDER;
    const searchValue = previousSearch && previousSearch.isConnected ? previousSearch.value : requestedQuery;
    const restoreSearchFocus = previousSearch && document.activeElement === previousSearch;
    const activeControl = previousSearch && view().contains(document.activeElement) ? document.activeElement : null;
    const focusedMember = activeControl?.dataset.member;
    const restoreAddFocus = activeControl?.id === 'addMember';
    const selection = restoreSearchFocus
      ? [previousSearch.selectionStart, previousSearch.selectionEnd, previousSearch.selectionDirection] : null;
    clearTimeout(state.membersSearchTimer);

    const chips = '<div class="chips">' +
      '<button class="chip' + (filter.status === '' ? ' chip--active' : '') + '" aria-pressed="' + !filter.status + '" data-status="">Все · ' + data.total + '</button>' +
      data.counts.map((row) =>
        '<button class="chip' + (filter.status === row.status ? ' chip--active' : '') +
        '" aria-pressed="' + (filter.status === row.status) + '" data-status="' + esc(row.status) + '">' + esc(row.label) + ' · ' + row.count + '</button>').join('') +
      '</div>';

    const rows = data.items.length ? data.items.map((member) =>
      '<div class="row row--clickable" data-member="' + member.id + '">' +
      '<div class="row__main"><div class="row__title">' + esc(member.full_name) +
      (member.has_unseen_purchases ? ' <span class="dot dot--alert"></span>' : '') + '</div>' +
      '<div class="row__sub">' + esc(member.status_label) +
      (member.phone ? ' · ' + esc(member.phone) : '') +
      (member.birth_date ? ' · ' + dateRu(member.birth_date) : '') + '</div>' +
      (memberEducationLine(member) ? '<div class="row__sub">' + memberEducationLine(member) + '</div>' : '') +
      '</div>' +
      '</div>').join('') : (requestedQuery || filter.status
        ? '<div class="empty" role="status">Никого не найдено</div><button type="button" class="btn btn--ghost btn--block" id="membersReset">Показать весь состав</button>'
        : '<div class="empty">В составе пока нет участников</div>');

    setView(
      '<div class="field"><input id="memberSearch" data-scope="' + esc(scope) + '" type="search" aria-label="Поиск по ФИО" placeholder="Поиск по ФИО" value="' + esc(searchValue) + '" /></div>' +
      (data.new_purchases ? '<button type="button" class="btn btn--ghost btn--block" id="membersNewPurchases">Новые покупки · ' + data.new_purchases + '</button>' : '') +
      (canEdit() ? '<button class="btn btn--block" id="addMember">Добавить участника</button>' : '') +
      chips +
      '<div class="card">' + rows + '</div>'
    , gen);

    if (canEdit()) document.getElementById('addMember').onclick = () => memberForm(null).catch(fail);
    const purchases = document.getElementById('membersNewPurchases');
    if (purchases) purchases.onclick = () => newMemberPurchases().catch(fail);

    const search = document.getElementById('memberSearch');
    const queueSearch = () => {
      clearTimeout(state.membersSearchTimer);
      state.membersSearchTimer = setTimeout(() => {
        if (!search.isConnected || gen !== viewGen || state.tab !== 'members' || search.closest('.page-ghost')) return;
        filter.q = search.value.trim();
        startRender(renderMembers);
      }, 350);
    };
    search.addEventListener('input', queueSearch);
    if (restoreSearchFocus) {
      search.focus({preventScroll:true});
      search.setSelectionRange(selection[0], selection[1], selection[2] || 'none');
    }
    // Characters typed while an earlier request was pending belong to the
    // current input, not to the older result. Search them without losing text.
    if (search.value.trim() !== requestedQuery) queueSearch();
    on('[data-status]', 'click', (event) => {
      clearTimeout(state.membersSearchTimer);
      filter.q = search.value.trim();
      filter.status = event.currentTarget.dataset.status;
      startRender(renderMembers);
    }, view());
    const reset = view().querySelector('#membersReset');
    if (reset) reset.onclick = () => {
      clearTimeout(state.membersSearchTimer);
      filter.q = search.value = '';
      filter.status = '';
      startRender(renderMembers);
    };
    on('[data-member]', 'click', (event) => {
      const member = data.items.find((m) => m.id === Number(event.currentTarget.dataset.member));
      if (member) memberForm(member).catch(fail);
    });
    if (focusedMember) {
      const target = view().querySelector('[data-member="' + focusedMember + '"]') ||
        view().querySelector('[data-member], #membersReset');
      target?.focus({preventScroll:true});
    } else if (restoreAddFocus) document.getElementById('addMember')?.focus({preventScroll:true});
  }

  function memberEducationLine(member) {
    if (member.university_name) {
      return esc([
        member.university_name,
        member.faculty,
        member.course ? member.course + ' курс' : null,
        member.education_level_label,
      ].filter(Boolean).join(', '));
    }
    if (member.workplace) return 'Место работы: ' + esc(member.workplace);
    return '';
  }

  async function memberForm(member) {
    const checkpoint = pendingUiCheckpoint();
    const statuses = state.me.dictionaries.member_statuses;
    const editable = canEdit();
    const cellData = await api('/register/cells?region_id=' + state.regionId);
    if (!isUiCheckpointCurrent(checkpoint)) return;
    modal(member ? member.full_name : 'Новый человек',
      '<div class="field"><label>ФИО</label><input id="mName" value="' + esc(member ? member.full_name : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
      '<div class="field"><label>Статус</label><select id="mStatus" ' + (editable ? '' : 'disabled') + '>' +
      statuses.map((s) => '<option value="' + s.value + '"' + (member && member.status === s.value ? ' selected' : '') + '>' + esc(s.label) + '</option>').join('') +
      '</select></div>' +
      '<div class="field"><label>Телефон</label><input id="mPhone" value="' + esc(member ? member.phone || '' : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
      '<div class="field"><label>Telegram</label><input id="mTelegram" placeholder="@qwerty" value="' + esc(member ? member.telegram_username || '' : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
      '<div class="field"><label>Дата рождения</label><input id="mBirth" placeholder="20.02.2000" inputmode="numeric" value="' + esc(member ? isoToRuDate(member.birth_date) : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
      '<div class="field" id="mActivistJoinedField"><label>Вступление в Академисты</label><input id="mActivistJoined" placeholder="20.02.2000" inputmode="numeric" value="' + esc(member ? isoToRuDate(member.activist_joined_at) : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
      '<div class="field" id="mMemberInductedField" hidden><label>Посвящение в Братство</label><input id="mMemberInducted" placeholder="20.02.2000" inputmode="numeric" value="' + esc(member ? isoToRuDate(member.member_inducted_at) : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
      '<div class="field" id="mAlumniGraduatedField" hidden><label>Выпуск из студенческого Братства</label><input id="mAlumniGraduated" placeholder="20.02.2000" inputmode="numeric" value="' + esc(member ? isoToRuDate(member.alumni_graduated_at) : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
      '<div class="field"><label>Ячейка Братства</label><select id="mCell" ' + (editable ? '' : 'disabled') + '>' +
      '<option value="">Региональное отделение</option>' +
      cellData.items.map((c) => '<option value="' + c.id + '"' + (member && member.cell_id === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>').join('') +
      '</select><div class="row__sub">Принадлежность к ячейке не зависит от места учёбы.</div></div>' +
      // ВУЗ — глобальный каталог: человек может учиться в другом городе.
      '<div class="field"><label>ВУЗ</label><input id="mUniversityInput" placeholder="Начните вводить название" autocomplete="off" value="' +
        esc(member && member.university_name ? member.university_name : '') + '" ' + (editable ? '' : 'disabled') + ' />' +
        '<div id="mUniversitySuggestions" class="chips" style="margin-top:var(--space-8)"></div>' +
        '</div>' +
      '<div class="field"><label>Факультет</label><input id="mFaculty" value="' + esc(member ? member.faculty || '' : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
      '<div class="field"><label>Курс</label><select id="mCourse" ' + (editable ? '' : 'disabled') + '>' +
      '<option value="">—</option>' +
      [1, 2, 3, 4, 5, 6].map((n) =>
        '<option value="' + n + '"' + (member && member.course === n ? ' selected' : '') + '>' + n + '</option>').join('') +
      '<option value="graduated"' + (member && member.graduated_university ? ' selected' : '') + '>Окончил</option>' +
      '</select></div>' +
      '<div class="field" id="mEducationLevelField"' + (member && member.graduated_university ? ' hidden' : '') + '><label>Уровень обучения</label><select id="mEducationLevel" ' + (editable ? '' : 'disabled') + '>' +
      '<option value="">—</option>' +
      ['bachelor:Бакалавриат', 'master:Магистратура', 'postgraduate:Аспирантура', 'residency:Ординатура'].map((pair) => {
        const [value, label] = pair.split(':');
        return '<option value="' + value + '"' + (member && member.education_level === value ? ' selected' : '') + '>' + label + '</option>';
      }).join('') +
      '</select></div>' +
      '<div class="field"><label>Место работы</label><input id="mWorkplace" value="' + esc(member ? member.workplace || '' : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
      '<div class="field"><label>Комментарий</label><input id="mComment" value="' + esc(member ? member.comment || '' : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
      '<div class="btn-row">' +
      (editable ? '<button class="btn" id="mSave">Сохранить</button>' : '') +
      (member ? '<button class="btn btn--ghost" id="mTask" hidden>Поставить задачу</button>' : '') +
      (member && member.status === 'activist' && state.me.can_manage_preparation ? '<button class="btn btn--ghost" id="mPreparation">Подготовка к менторству</button>' : '') +
      (member ? '<button class="btn btn--ghost" id="mPurchases">Покупки' +
        (member.has_unseen_purchases ? ' <span class="dot dot--alert"></span>' : '') + '</button>' : '') +
      (editable && member ? '<button class="btn btn--danger" id="mDelete">Исключить</button>' : '') +
      '<button class="btn btn--ghost" id="mClose">Закрыть</button></div>',
      () => {
        applyPhoneMask(document.getElementById('mPhone'));
        applyDateMask(document.getElementById('mBirth'));
        applyDateMask(document.getElementById('mActivistJoined'));
        applyDateMask(document.getElementById('mMemberInducted'));
        applyDateMask(document.getElementById('mAlumniGraduated'));

        // Поле следующей вехи появляется только после того, как руководитель
        // выставит соответствующий статус — до этого его не видно совсем,
        // не просто disabled (план, п.8).
        const STATUS_ORDER = ['activist', 'member', 'alumni'];
        const statusSelect = document.getElementById('mStatus');
        const memberInductedField = document.getElementById('mMemberInductedField');
        const alumniGraduatedField = document.getElementById('mAlumniGraduatedField');
        function updateMilestoneFields() {
          const index = STATUS_ORDER.indexOf(statusSelect.value);
          memberInductedField.hidden = index < 1;
          alumniGraduatedField.hidden = index < 2;
        }
        updateMilestoneFields();

        document.getElementById('mClose').onclick = closeModal;
        let leaveCard = action => Promise.resolve().then(() => action()).catch(fail);
        const prepButton = document.getElementById('mPreparation');
        if (prepButton) prepButton.onclick = () => leaveCard(() => prepInvite(member.id));
        if (member) {
          const taskButton = document.getElementById('mTask');
          api('/tasks/assignees?personal=false').then((people) => {
            const person = people.items.find((p) => p.member_id === member.id);
            if (person && taskButton && taskButton.isConnected && state.cabinetMode !== 'personal') {
              taskButton.hidden = false;
              taskButton.onclick = () => leaveCard(signal => taskForm(person.id, signal));
            }
          }).catch(() => {});
        }
        if (member) document.getElementById('mPurchases').onclick = () => leaveCard(signal => memberPurchasesModal(member, editable, signal));
        if (!editable) return;

        statusSelect.addEventListener('change', updateMilestoneFields);

        const initialUniversityId = member?.university_id ?? null;
        let selectedUniversityId = initialUniversityId;
        const uniInput = document.getElementById('mUniversityInput');
        const uniSuggestions = document.getElementById('mUniversitySuggestions');
        let uniTimer;
        uniInput.addEventListener('input', () => {
          selectedUniversityId = null; // руками правили — досоздастся/найдётся по имени при сохранении
          clearTimeout(uniTimer);
          const q = uniInput.value.trim();
          if (!q) { uniSuggestions.innerHTML = ''; return; }
          uniTimer = setTimeout(async () => {
            try {
              const data = await api('/universities?q=' + encodeURIComponent(q));
              uniSuggestions.innerHTML = data.items.map((u) =>
                '<button type="button" class="chip" data-uni="' + u.id + '" data-name="' + esc(u.name) + '">' + esc(u.name) + '</button>'
              ).join('');
              on('[data-uni]', 'click', (event) => {
                selectedUniversityId = Number(event.currentTarget.dataset.uni);
                uniInput.value = event.currentTarget.dataset.name;
                uniSuggestions.innerHTML = '';
              }, uniSuggestions);
            } catch (error) { /* автодополнение необязательно — молча пропускаем сбой */ }
          }, 300);
        });

        const courseSelect = document.getElementById('mCourse');
        const educationLevelField = document.getElementById('mEducationLevelField');
        courseSelect.addEventListener('change', () => {
          const graduated = courseSelect.value === 'graduated';
          educationLevelField.hidden = graduated;
          if (graduated) document.getElementById('mEducationLevel').value = '';
        });

        const saveMember = document.getElementById('mSave');
        const memberDialog = saveMember.closest('.modal');
        const originalFields = Array.from(memberDialog.querySelectorAll('input, select'), field => [field, field.value]);
        const hasChanges = () => selectedUniversityId !== initialUniversityId ||
          originalFields.some(([field, value]) => field.value !== value);
        const dismissMember = protectDraft(memberDialog, document.getElementById('mClose'), hasChanges, 'Закрыть карточку без сохранения?');
        const closeCard = memberDialog.querySelector('#mClose');
        let pendingMove = null;
        leaveCard = action => {
          if (pendingMove) {
            if (!action) pendingMove.abort();
            return;
          }
          if (saveMember.disabled) { toast('Сохраняем карточку…'); return; }
          dismissMember(action && (() => openFromCard(action)));
        };
        const backdrop = memberDialog.closest('.modal-backdrop');
        backdrop.requestDismiss = () => leaveCard();
        closeCard.onclick = backdrop.requestDismiss;
        const editableFields = memberDialog.querySelectorAll('.field :is(input,select):enabled');
        function saving(busy) {
          if (busy) memberDialog.querySelector('.action-error')?.remove();
          saveMember.disabled = busy;
          saveMember.textContent = busy ? 'Сохраняем…' : 'Сохранить';
          memberDialog.setAttribute('aria-busy', String(busy));
          uniSuggestions.inert = busy;
          editableFields.forEach(field => { field.disabled = busy; });
        }
        async function openFromCard(action) {
          const move = new AbortController();
          pendingMove = move;
          const actions = memberDialog.querySelectorAll('.btn-row button:enabled:not(#mClose)');
          const opener = memberDialog.contains(document.activeElement) ? document.activeElement : null;
          saving(true);
          actions.forEach(button => { button.disabled = true; });
          saveMember.textContent = 'Открываем…';
          closeCard.textContent = 'Отменить переход';
          closeCard.focus({preventScroll:true});
          try { await action(move.signal); }
          catch (error) {
            if (!move.signal.aborted && isCurrentDialog(memberDialog)) fail(error, saveMember);
          } finally {
            pendingMove = null;
            if (isCurrentDialog(memberDialog)) {
              actions.forEach(button => { button.disabled = false; });
              saving(false);
              closeCard.textContent = 'Закрыть';
              opener?.focus({preventScroll:true});
            }
          }
        }
        saveMember.onclick = async () => {
          if (saveMember.disabled) return;
          if (member && !hasChanges()) { closeModal(); return; }
          const status = document.getElementById('mStatus').value;

          const dateInputs = [
            ['mBirth', 'Дата рождения'],
            ['mActivistJoined', 'Вступление в Академисты'],
            ['mMemberInducted', 'Посвящение в Братство'],
            ['mAlumniGraduated', 'Выпуск из студенческого Братства'],
          ];
          for (const [id, label] of dateInputs) {
            const raw = document.getElementById(id).value.trim();
            if (raw && !ruDateToIso(raw)) { fieldError(id, 'Проверьте дату «' + label + '» — формат ДД.ММ.ГГГГ'); return; }
          }
          const birthDate = ruDateToIso(document.getElementById('mBirth').value);
          const activistJoinedAt = ruDateToIso(document.getElementById('mActivistJoined').value);
          const memberInductedAt = ruDateToIso(document.getElementById('mMemberInducted').value);
          const alumniGraduatedAt = ruDateToIso(document.getElementById('mAlumniGraduated').value);
          // Веха обязательна для статуса, который ей соответствует — руководитель
          // присваивает статус члена/выпускника осознанно, вместе с датой события.
          if (status === 'member' && !memberInductedAt) { fieldError('mMemberInducted', 'Укажите дату посвящения в Братство'); return; }
          if (status === 'alumni' && !alumniGraduatedAt) { fieldError('mAlumniGraduated', 'Укажите дату выпуска из студенческого Братства'); return; }

          const courseRaw = document.getElementById('mCourse').value;
          const graduatedUniversity = courseRaw === 'graduated';
          const workplace = document.getElementById('mWorkplace').value.trim() || null;
          if (graduatedUniversity && !workplace) { fieldError('mWorkplace', 'Укажите место работы'); return; }

          const uniName = uniInput.value.trim();
          const uniProblem = universityNameProblem(uniName);
          if (uniProblem) { fieldError('mUniversityInput', uniProblem); return; }
          let universityId = selectedUniversityId;
          if (!uniName) {
            universityId = null;
          } else if (!universityId) {
            saving(true);
            try {
              const created = await api('/universities', {
                method: 'POST', body: { name: uniName, region_id: state.regionId },
              });
              universityId = created.id;
            } catch (error) { saving(false); fail(error, saveMember); return; }
            if (!isCurrentDialog(memberDialog)) return;
          }
          const payload = {
            full_name: document.getElementById('mName').value.trim(),
            status: status,
            phone: document.getElementById('mPhone').value.trim() || null,
            telegram_username: document.getElementById('mTelegram').value.trim() || null,
            birth_date: birthDate,
            activist_joined_at: activistJoinedAt,
            member_inducted_at: memberInductedAt,
            alumni_graduated_at: alumniGraduatedAt,
            comment: document.getElementById('mComment').value.trim() || null,
            university_id: universityId,
            cell_id: document.getElementById('mCell').value ? Number(document.getElementById('mCell').value) : null,
            faculty: document.getElementById('mFaculty').value.trim() || null,
            course: graduatedUniversity ? null : (courseRaw ? Number(courseRaw) : null),
            graduated_university: graduatedUniversity,
            education_level: graduatedUniversity ? null : (document.getElementById('mEducationLevel').value || null),
            workplace: workplace,
          };
          if (member) {
            // Compare the rendered controls, so phone masks and formatted dates
            // do not turn an untouched field into an edit.
            const changed = new Set(originalFields.filter(([field,value]) => field.value !== value).map(([field]) => field.id));
            const controls = {
              full_name:'mName', status:'mStatus', phone:'mPhone', telegram_username:'mTelegram', birth_date:'mBirth',
              activist_joined_at:'mActivistJoined', member_inducted_at:'mMemberInducted', alumni_graduated_at:'mAlumniGraduated',
              comment:'mComment', university_id:'mUniversityInput', cell_id:'mCell', faculty:'mFaculty', course:'mCourse',
              graduated_university:'mCourse', education_level:'mEducationLevel', workplace:'mWorkplace',
            };
            if (universityId !== initialUniversityId) changed.add('mUniversityInput');
            for (const [key,control] of Object.entries(controls)) {
              if (!changed.has(control)) delete payload[key];
            }
          }
          try {
            saving(true);
            if (member) await api('/members/' + member.id, { method: 'PATCH', body: payload });
            else await api('/members', { method: 'POST', body: Object.assign({ region_id: state.regionId }, payload) });
            if (!isCurrentDialog(memberDialog)) return;
            closeModal();
            toast('Сохранено');
            startRender(renderMembers);
          } catch (error) { fail(error, saveMember); }
          finally { saving(false); }
        };
        if (member) {
          document.getElementById('mDelete').onclick = () => leaveCard(() => confirmAction(
            {title:'Исключить участника?', body:member.full_name, note:'Его карточка и личный кабинет будут удалены без возможности восстановления.', confirmLabel:'Исключить участника'},
            async () => {
              try {
                await api('/members/' + member.id, { method: 'DELETE' });
                closeModal();
                startRender(renderMembers);
              } catch (error) { fail(error); }
            }));
        }
      });
  }

  // Задания геймификации (план «Персонаж и инвентарь», MVP). Руководитель
  // баллов не начисляет: «+1» двигает счётчик выполнения, а звёзды человек
  // забирает сам в «Академии» (api/routers/quests.py). Раньше экран об этом
  // молчал — руководитель жал кнопку и не видел ни своего действия, ни его
  // последствий, ни баланса человека. Отсюда и «непонятно, начислил ли».
  async function memberQuestsModal(member, editable) {
    // Что сделано в этом окне: отметок и открывшихся звёзд по каждому
    // заданию. Живёт до закрытия — чтобы итог не пропал из виду.
    const session = new Map();

    const draw = async () => {
      const data = await api('/members/' + member.id + '/quests');
      editable = editable && data.academy_enabled && data.can_review;
      const body = document.getElementById('mqBody');
      if (!body) return;

      const marked = [...session.values()].reduce((n, x) => n + x.marks, 0);
      const opened = [...session.values()].reduce((n, x) => n + x.stars, 0);

      body.innerHTML =
        '<div class="card duty">' + avatarHtml(null, member.full_name) +
        '<span class="duty__body" style="margin-left:var(--space-8)">' +
        '<span class="duty__name">' + esc(member.full_name) + '</span>' +
        '<span class="row__sub">' + esc(member.status_label || '') + '</span></span></div>' +

        // Баланс человека. Этих цифр не было нигде.
        '<div class="stats2">' +
        '<div class="card stat2"><div class="row__sub">Уже забрал</div>' +
        '<div class="stat2__value">' + data.claimed + ' ★</div></div>' +
        '<div class="card stat2"><div class="row__sub">Ждёт в Академии</div>' +
        '<div class="stat2__value' + (data.pending ? ' stat2__value--accent' : '') + '">' + data.pending + ' ★</div></div>' +
        '</div>' +

        (marked
          ? '<div class="notice notice--done">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"></path></svg>' +
            '<div><div>' + esc(declOtmetka(marked) + (opened ? ' — открыто ' + opened + ' ★' : '')) + '</div>' +
            '<div class="row__sub">' + (opened
              ? 'Человеку ушло уведомление в бот'
              : 'Ни одна ступень пока не пройдена — звёзд не прибавилось') + '</div></div></div>'
          : '') +

        groupQuestsByBranch(data.items).map((g) =>
          '<div class="section-title">' + esc(g.label) + '</div>' +
          '<div class="card card--rows">' + g.quests.map((q) => questRow(q)).join('') + '</div>'
        ).join('') +

        '<div class="notice">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.01"></path></svg>' +
        '<div>Звёзды человек забирает сам — в «Академии», кнопкой «Получить». Поэтому «уже забрал» меняется не сейчас, а когда он туда зайдёт.</div></div>' +

        '<div class="btn-row"><button class="btn btn--ghost" id="mqClose">Закрыть</button></div>';

      if (data.history && data.history.length) {
        const labels = {assigned:'Выдано', updated:'Комментарий изменён', cancelled:'Назначение снято', approved:'Выполнение принято', rejected:'Возвращено на доработку', corrected:'Отметка исправлена', submitted:'Отправлено на проверку'};
        body.insertAdjacentHTML('beforeend', '<details class="card"><summary>История заданий</summary>' + data.history.map((h) => '<div class="row__sub">' + timeRu(h.created_at) + ' · ' + esc(labels[h.action] || h.action) + ': ' + esc(h.quest) + (h.note ? '<br>' + esc(h.note) : '') + '</div>').join('') + '</details>');
      }
      wire(data);
    };

    const questRow = (q) => {
      const was = session.get(q.id);
      const done = q.next_target === null;
      const pct = done ? 100 : Math.round((q.count / q.next_target) * 100);
      return '<div class="row quest"><div class="row__main">' +
        '<div class="row__title">' + esc(q.title) + '</div>' +
        '<div class="quest-bar"><div class="quest-bar__fill' + (done ? ' quest-bar__fill--done' : '') +
        '" style="width:' + pct + '%"></div></div>' +
        // Сколько до ступени и что она даст: награда равна номеру ступени
        // (api/routers/character.py::_earned_stars).
        '<div class="row__sub">' + esc(done
          ? 'Выполнено полностью · отмечено ' + q.count
          : q.reward_outfit ? 'После выполнения откроется образ «' + q.reward_outfit.label + '»'
          : q.count + ' из ' + q.next_target + ' — на ступени откроется ' + q.next_reward + ' ★') + '</div>' +
        (q.pending_count
          ? '<div class="quest-review"><strong>Ждёт проверки</strong>' +
            (q.submitted_note ? '<br>' + esc(q.submitted_note) : '') + '</div>'
          : '') +
        (q.assigned
          ? '<div class="quest-assigned"><strong>Назначено</strong>' +
            (q.assignment_note ? '<br>' + esc(q.assignment_note) : '') + '</div>'
          : '') +
        (was
          ? '<div class="quest__note">' +
            '<span class="' + (was.stars ? 'quest__note--good' : 'row__sub') + '">' +
            esc(declOtmetka(was.marks) + (was.stars ? ' — открылось ' + was.stars + ' ★' : '')) + '</span>' +
            (editable ? '<button type="button" class="duty__act" data-quest-undo="' + q.id + '">Отменить</button>' : '') +
            '</div>'
          : '') +
        '</div>' +
        (editable
          ? '<div class="row__side">' +
            (!done && !q.pending_count && !q.assigned ? '<button class="btn btn--small" data-quest-assign="' + q.id + '">Выдать</button>' : '') +
            (!done ? '<button class="btn btn--small' + (!q.pending_count ? ' btn--ghost' : '') + '" data-quest-mark="' + q.id + '">' +
            (q.pending_count ? 'Одобрить' : 'Отметить') + '</button>' : '') +
            (q.assigned ? '<button class="btn btn--ghost btn--small" data-quest-assign="' + q.id + '">Комментарий</button><button class="duty__act duty__act--drop" data-quest-cancel="' + q.id + '">Снять задание</button>' : '') +
            (q.pending_count ? '<button class="duty__act duty__act--drop" data-quest-reject="' + q.id + '">Вернуть</button>' : '') + '</div>'
          : '') +
        '</div>';
    };

    // Открывшиеся звёзды считаем по ответу сервера: он присылает состояние
    // задания после нажатия, а разницу берём с состоянием до него.
    const step = async (questId, path, sign, data) => {
      const before = data.items.find((q) => q.id === questId);
      const earnedBefore = before.claimable_stars + before.stars_claimed;
      try {
        const after = await api('/members/' + member.id + '/quests/' + questId + '/' + path, { method: 'POST' });
        const gained = (after.claimable_stars + after.stars_claimed) - earnedBefore;
        const was = session.get(questId) || { marks: 0, stars: 0 };
        const marks = was.marks + sign;
        if (marks <= 0) session.delete(questId);
        else session.set(questId, { marks: marks, stars: Math.max(0, was.stars + gained) });
        await draw();
      } catch (error) { fail(error); }
    };

    const wire = (data) => {
      on('[data-quest-cancel]', 'click', async (event) => {
        try { await api('/members/' + member.id + '/quests/' + event.currentTarget.dataset.questCancel + '/cancel', {method:'POST'}); toast('Назначение снято'); await draw(); } catch (error) { fail(error); }
      });
      document.getElementById('mqClose').onclick = closeModal;
      on('[data-quest-mark]', 'click', (event) =>
        step(Number(event.currentTarget.dataset.questMark), 'increment', 1, data));
      on('[data-quest-undo]', 'click', (event) =>
        step(Number(event.currentTarget.dataset.questUndo), 'decrement', -1, data));
      on('[data-quest-assign]', 'click', (event) => {
        const questId = Number(event.currentTarget.dataset.questAssign);
        const quest = data.items.find((item) => item.id === questId);
        modal('Выдать задание',
          '<p><strong>' + esc(quest.title) + '</strong></p>' +
          '<div class="field"><label>Комментарий участнику</label>' +
          '<textarea id="questAssignNote" maxlength="500" placeholder="Что важно учесть, срок или ожидаемый результат">' + esc(quest.assignment_note || '') + '</textarea></div>' +
          '<div class="btn-row"><button class="btn" id="questAssignSave">Выдать</button>' +
          '<button class="btn btn--ghost" id="questAssignCancel">Отмена</button></div>', () => {
            document.getElementById('questAssignCancel').onclick = () => memberQuestsModal(member, editable);
            document.getElementById('questAssignSave').onclick = async () => {
              try {
                await api('/members/' + member.id + '/quests/' + questId + '/assign', { method: 'POST', body: {
                  note: document.getElementById('questAssignNote').value.trim() || null,
                }});
                toast('Задание выдано'); memberQuestsModal(member, editable);
              } catch (error) { fail(error); }
            };
          });
      });
      on('[data-quest-reject]', 'click', async (event) => {
        try {
          await api('/members/' + member.id + '/quests/' + Number(event.currentTarget.dataset.questReject) + '/reject', { method: 'POST' });
          toast('Возвращено на доработку'); await draw();
        } catch (error) { fail(error); }
      });
    };

    modal('Академия — ' + member.full_name, '<div id="mqBody" class="stack"><div class="loader">Загружаю…</div></div>', () => { draw().catch(fail); });
  }

  function declOtmetka(n) {
    const tail = n % 100 >= 11 && n % 100 <= 14 ? 0 : n % 10;
    return 'Отмечено ' + n + (tail === 1 ? ' раз' : (tail >= 2 && tail <= 4 ? ' раза' : ' раз'));
  }

  async function renderAcademyManage(gen) {
    const data = await api('/academy?region_id=' + state.regionId);
    const region = (state.me.regions || []).find((item) => item.id === state.regionId);
    const rows = data.items.map((member) =>
      '<div class="card academy-member" data-academy-member="' + member.id + '">' +
      '<div class="row"><div class="row__main"><div class="row__title">' + esc(member.full_name) + '</div>' +
      '<div class="row__sub">' + esc(member.status_label) + '</div></div>' +
      (member.pending_count ? '<span class="badge badge--review">На проверке: ' + member.pending_count + '</span>' : '') +
      '</div><div class="academy-member__numbers">' +
      '<span>' + member.assigned_count + ' выдано</span></div>' +
      buildRadarSvg(member.radar) +
      (member.pending.length ? '<div class="academy-member__pending">' + member.pending.map((item) =>
        '<div><strong>' + esc(item.title) + '</strong>' + (item.note ? '<br><span>' + esc(item.note) + '</span>' : '') + '</div>'
      ).join('') + '</div>' : '') +
      '<button class="btn btn--small" data-academy-open="' + member.id + '">' +
      (member.pending_count ? 'Проверить задания' : 'Открыть задания') + '</button></div>'
    ).join('');
    setView(
      '<div class="hero-card"><div class="eyebrow">Академия</div><h2>' + esc(region ? region.name : '') + '</h2>' +
      '<p>Выдавайте задания, следите за движением участников и принимайте выполненное.</p></div>' +
      '<div class="stats3"><div class="card stat2"><div class="row__sub">Участников</div><div class="stat2__value">' + data.items.length + '</div></div>' +
      '<div class="card stat2"><div class="row__sub">Ждут проверки</div><div class="stat2__value stat2__value--accent">' + data.pending_count + '</div></div>' +
      '<div class="card stat2"><div class="row__sub">Выдано</div><div class="stat2__value">' + data.assigned_count + '</div></div></div>' +
      '<div class="field"><label for="academySearch">ФИО</label><input id="academySearch" placeholder="Начните вводить фамилию, имя или отчество" list="academyNames" autocomplete="off" />' +
      '<datalist id="academyNames">' + data.items.map((m) => '<option value="' + esc(m.full_name) + '"></option>').join('') + '</datalist></div>' +
      '<div id="academySearchEmpty" class="empty" hidden>Участник не найден</div>' +
      '<div id="academyMembers" class="stack">' + (rows || '<div class="empty">В регионе пока нет участников</div>') + '</div>', gen);
    const byId = new Map(data.items.map((member) => [String(member.id), member]));
    on('[data-academy-open]', 'click', (event) => {
      const member = byId.get(event.currentTarget.dataset.academyOpen);
      if (member) memberQuestsModal(member, true);
    });
    document.getElementById('academySearch').addEventListener('input', (event) => {
      const query = event.currentTarget.value.trim().toLocaleLowerCase('ru');
      document.querySelectorAll('[data-academy-member]').forEach((card) => {
        const member = byId.get(card.dataset.academyMember);
        card.hidden = Boolean(query && !member.full_name.toLocaleLowerCase('ru').replace(/ё/g, 'е').includes(query.replace(/ё/g, 'е')));
      });
      document.getElementById('academySearchEmpty').hidden = Array.from(document.querySelectorAll('[data-academy-member]')).some((card) => !card.hidden);
    });
  }

  async function newMemberPurchases() {
    const checkpoint = pendingUiCheckpoint();
    const data = await api('/members?region_id=' + state.regionId + '&new_purchases=true');
    if (!isUiCheckpointCurrent(checkpoint)) return;
    const returnToMembers = () => { closeModal(); startRender(renderMembers); };
    if (!data.items.length) { returnToMembers(); return; }
    modal('Новые покупки · ' + data.new_purchases,
      '<div class="card card--rows">' + data.items.map(member =>
        '<button type="button" class="row row--clickable" data-purchases-member="' + member.id + '"><span class="row__main">' +
        esc(member.full_name) + '</span>' + tabIcon('chevron') + '</button>').join('') + '</div>',
      root => on('[data-purchases-member]', 'click', e => {
        const member = data.items.find(item => item.id === Number(e.currentTarget.dataset.purchasesMember));
        memberPurchasesModal(member, canEdit()).catch(fail);
      }, root), returnToMembers);
  }

  async function memberPurchasesModal(member, editable, signal) {
    const checkpoint = pendingUiCheckpoint();
    const data = await api('/members/' + member.id + '/shop-purchases?preview=true', {signal});
    if (signal?.aborted || !isUiCheckpointCurrent(checkpoint)) return;
    let receipt = Promise.resolve();
    const dismiss = () => {
      closeModal();
      const current = pendingUiCheckpoint();
      receipt.then(() => {
        if (isUiCheckpointCurrent(current) && state.tab === 'members') startRender(renderMembers);
      });
    };
    editable = editable && !state.me.impersonated_by;
    const rows = data.items.map((p) =>
      '<div class="row"><div class="row__main"><div class="row__title">' + esc(p.label) + '</div>' +
      '<div class="row__sub">' + p.price_stars + ' ⭐' + (p.kind === 'physical' ? ' · материальная награда' : '') + '</div></div>' +
      '<div class="row__side">' +
      (p.kind !== 'physical' ? '<span class="row__sub">выдано автоматически</span>'
        : p.fulfilled ? '<span class="row__sub">выдано</span>'
        : editable ? '<button class="btn btn--small" data-fulfill-purchase="' + p.id + '">Отметить выдачу</button>'
        : '<span class="row__sub">не выдано</span>') +
      '</div></div>'
    ).join('');

    modal('Покупки — ' + member.full_name,
      '<div class="card">' + (rows || '<div class="empty">Пока ничего не куплено</div>') + '</div>' +
      '<div class="btn-row"><button class="btn btn--ghost" id="mpClose">К составу</button></div>',
      () => {
        const originDialog = document.getElementById('modal');
        document.getElementById('mpClose').onclick = dismiss;
        on('[data-fulfill-purchase]', 'click', async (event) => {
          const actionCheckpoint = pendingUiCheckpoint();
          const purchaseId = Number(event.currentTarget.dataset.fulfillPurchase);
          try {
            await api('/members/' + member.id + '/shop-purchases/' + purchaseId + '/fulfill', { method: 'POST' });
            if (!isCurrentDialog(originDialog) || !isUiCheckpointCurrent(actionCheckpoint)) return;
            memberPurchasesModal(member, editable).catch(fail);
          } catch (error) { fail(error); }
        });
      }, dismiss);
    if (member.has_unseen_purchases && data.items.length && !state.me.impersonated_by) {
      receipt = api('/members/' + member.id + '/shop-purchases/seen', {
        method:'POST', body:{ids:data.items.map(item => item.id)},
      }).then(refreshMe).catch(fail);
    }
  }

  // --- Финансы --------------------------------------------------------------

  function ensureWorkspace(name, ready) {
    if (ready()) return Promise.resolve();
    return window.CabinetModules ? window.CabinetModules.ensure(name) : Promise.reject(new Error('Workspace unavailable'));
  }

  function periodControls(period, prefix) {
    const kinds = [['month', 'Месяц'], ['semester', 'Семестр'], ['year', 'Год'], ['all', 'Всё время']];
    return '<div class="chips">' +
      kinds.map((k) => '<button class="chip' + (period.kind === k[0] ? ' chip--active' : '') +
        '" data-' + prefix + '-kind="' + k[0] + '">' + k[1] + '</button>').join('') +
      (period.kind === 'all' ? '' :
        '<button class="chip" data-' + prefix + '-shift="-1">‹ Пред.</button>' +
        '<button class="chip" data-' + prefix + '-shift="1">След. ›</button>') +
      '</div>';
  }

  function bindPeriod(period, prefix, rerender) {
    on('[data-' + prefix + '-kind]', 'click', (event) => {
      period.kind = event.currentTarget.dataset[prefix + 'Kind'];
      period.offset = 0;
      rerender();
    });
    on('[data-' + prefix + '-shift]', 'click', (event) => {
      period.offset += Number(event.currentTarget.dataset[prefix + 'Shift']);
      rerender();
    });
  }

  async function renderFunding(gen) {
    try { await ensureWorkspace('funding', () => Boolean(window.CabinetFunding)); }
    catch (error) {
      if (gen !== viewGen) return;
      setView('<div class="screen-heading"><h1>Финансирование</h1></div><section class="card" role="status">' +
        '<p>Не удалось открыть планы и выдачи. Проверьте соединение и повторите попытку.</p>' +
        '<button class="btn" id="fundingModuleRetry" type="button">Повторить</button></section>', gen);
      document.getElementById('fundingModuleRetry').onclick = () => startRender(renderFunding);
      return;
    }
    if (gen !== viewGen) return;
    return window.CabinetFunding.render({api, state, gen, setView, esc, money, modal, closeModal,
      submitOnce, on, fail, toast, dateRu, todayIsoLocal, wireDownloadLink,
      isCurrentDialog, pendingUiCheckpoint, isUiCheckpointCurrent,
      openReport: (month, region) => openContextReport({kind:'funding', month, region}),
      isCurrentView: () => gen === viewGen,
      refreshAffected: (month, region) => {
        const selected = state.cabinetMode === 'own' ? state.fundingFilter || 'all' : String(state.regionId);
        if (state.tab === 'funding' && state.fundingMonth === month && (selected === 'all' || selected === String(region))) {
          state.fundingSkip = 0;
          startRender(renderFunding);
        }
      },
      refreshFromControl: control => { if (control && control.isConnected && state.tab === 'funding') startRender(renderFunding); },
      regionId: state.regionId, refresh: () => { if (gen === viewGen && state.tab === 'funding') startRender(renderFunding); }});
  }

  async function renderFinance(gen) {
    if (needRegion(gen)) return;
    const regionId = state.regionId, period = {...state.financePeriod};
    const query = 'region_id=' + regionId + '&period=' + period.kind + '&offset=' + period.offset;
    const editable = canEdit(), withFunding = state.me.funding_enabled && !state.me.cell;
    const current = () => gen === viewGen && state.tab === 'finance';
    setView('<div class="btn-row finance-actions">' + (editable ? '<button class="btn" id="addTx">' + tabIcon('plus') + 'Записать операцию</button>' +
        (!state.me.cell ? '<button class="btn btn--ghost" id="manageCats">Категории</button>' : '') : '') +
      '<button class="btn btn--ghost" id="exportCsv">' + tabIcon('download') + 'Скачать отчёт</button></div>' +
      periodControls(period, 'fin') + '<div id="financeOverview" aria-live="polite"></div>' +
      '<section class="card"><h2 class="card__title" id="journalTitle">Операции</h2><div id="financeRows"></div><div id="financeMore" aria-live="polite"></div></section>' +
      (withFunding ? '<section class="card funding-region-summary"><h2 class="card__title" id="financePlanTitle">Планы и выдачи</h2><div id="financePlan" aria-live="polite"></div>' +
        '<button class="btn btn--ghost" id="openRegionFunding">Открыть финансирование</button></section>' : '') +
      '<div id="financeBreakdown"></div>', gen);
    const summary = document.getElementById('financeOverview'), breakdown = document.getElementById('financeBreakdown');
    const rows = document.getElementById('financeRows'), more = document.getElementById('financeMore');
    const plan = document.getElementById('financePlan'), entries = new Map();
    let skip = 0, loadingRows = false, month = '', periodLabel = '';
    const restoreJournal = returnToJournal?.scope === screenScopeKey() ? returnToJournal : null;
    returnToJournal = null;
    function retry(box, message, action) {
      box.innerHTML = '<p class="row__sub">' + message + '</p><button class="btn btn--ghost" type="button">Повторить</button>';
      box.querySelector('button').onclick = action;
    }
    async function loadPlan() {
      if (!plan || !current()) return;
      if (!month) { plan.textContent = 'Планы и выдачи учитываются по месяцам.'; return; }
      plan.textContent = 'Загрузка плана…';
      try {
        await ensureWorkspace('funding', () => Boolean(window.CabinetFunding));
        if (!current()) return;
        const allocation = await api('/funding?month=' + month + '&region_id=' + regionId);
        if (!current()) return;
        const row = allocation.items[0];
        plan.innerHTML = row ? window.CabinetFunding.summary(row, {esc, money}) : '<p class="row__sub">План на месяц ещё не задан.</p>';
      } catch (error) { if (current()) retry(plan, 'Не удалось загрузить план на месяц.', loadPlan); }
    }
    async function loadOverview() {
      summary.textContent = 'Загрузка итогов…';
      try {
        const overview = await api('/finance/overview?' + query);
        if (!current()) return;
        periodLabel = overview.period.label;
        month = period.kind === 'month' ? overview.period.start.slice(0, 7) : '';
        if (plan && month) document.getElementById('financePlanTitle').textContent = 'Планы и выдачи · ' + periodLabel;
        summary.innerHTML = '<div class="grid">' + [
          ['Баланс за всё время', overview.balance, ''], ['Доходы · ' + periodLabel, overview.income, ' stat__value--income'],
          ['Расходы · ' + periodLabel, overview.expense, ' stat__value--expense'], ['Итог периода', overview.net, '']
        ].map(([label, value, color]) => '<div class="stat"><div class="stat__label">' + esc(label) +
          '</div><div class="stat__value' + color + '">' + money(value) + '</div></div>').join('') + '</div>';
        breakdown.innerHTML = '<section class="card"><h2 class="card__title">Расходы по категориям</h2>' +
          (overview.expense_by_category.map(row => {
            const share = overview.expense ? Math.round(row.amount / overview.expense * 100) : 0;
            return '<div class="row"><div class="row__main"><div class="row__title">' + esc((row.emoji ? row.emoji + ' ' : '') + row.name) +
              '</div><div class="progress"><div class="progress__bar" style="width:' + share + '%"></div></div></div>' +
              '<div class="row__side row__side--tight">' + money(row.amount) + '<div class="row__sub">' + share + '%</div></div></div>';
          }).join('') || '<div class="empty">Расходов за период нет</div>') + '</section>';
        void loadPlan();
      } catch (error) { if (current()) retry(summary, 'Не удалось загрузить итоги периода.', loadOverview); }
    }
    async function loadRows() {
      if (loadingRows || !current()) return;
      loadingRows = true;
      more.textContent = 'Загрузка операций…';
      try {
        const page = await api('/finance/transactions?' + query + '&limit=60&skip=' + skip);
        if (!current()) return;
        periodLabel = page.period_label || periodLabel;
        document.getElementById('journalTitle').textContent = 'Операции' + (periodLabel ? ' · ' + periodLabel : '');
        skip += page.items.length;
        let html = '';
        for (const tx of page.items) {
          if (entries.has(tx.id)) continue;
          entries.set(tx.id, tx);
          html += '<div class="row"><div class="row__main"><div class="row__title">' + esc(tx.category_name || 'Без категории') + '</div>' +
            '<div class="row__sub">' + dateRu(tx.date) + [tx.event_title, tx.comment, tx.author_name].filter(Boolean).map(v => ' · ' + esc(v)).join('') + '</div></div>' +
            '<div class="row__side amount amount--' + (tx.type === 'income' ? 'income' : 'expense') + '">' + (tx.type === 'income' ? '+' : '−') + money(tx.amount) + '</div>' +
            (editable ? '<button class="btn-icon" data-tx="' + tx.id + '" aria-label="Исправить операцию на ' + esc(money(tx.amount)) + '">' + tabIcon('edit') + '</button>' : '') + '</div>';
        }
        rows.insertAdjacentHTML('beforeend', html);
        if (!entries.size) rows.innerHTML = '<div class="empty">Операций за период нет</div>';
        more.replaceChildren();
        if (page.has_more && page.items.length) {
          more.innerHTML = '<button type="button" class="btn btn--ghost" id="financeNext">Показать ещё</button>';
          more.firstChild.onclick = loadRows;
        }
      } catch (error) { if (current()) retry(more, 'Не удалось загрузить операции.', loadRows); }
      finally { loadingRows = false; }
    }
    bindPeriod(state.financePeriod, 'fin', () => startRender(renderFinance));
    if (plan) document.getElementById('openRegionFunding').onclick = () => requestNavigation(() => {
      if (month) state.fundingMonth = month;
      state.fundingSkip = 0; state.tab = 'funding'; renderTabs(); renderTab();
    });
    document.getElementById('exportCsv').onclick = () => openContextReport(
      {kind:'finance', region:String(regionId), period:period.kind, offset:period.offset, periodLabel},
      null, {count:skip, top:window.scrollY});
    if (editable) {
      document.getElementById('addTx').onclick = () => transactionForm().catch(fail);
      const manageCats = document.getElementById('manageCats');
      if (manageCats) manageCats.onclick = () => categoriesModal().catch(fail);
      rows.onclick = event => {
        const button = event.target.closest('[data-tx]');
        const tx = button && entries.get(Number(button.dataset.tx));
        if (!tx) return;
        transactionForm(tx.type,tx).catch(fail);
      };
    }
    await Promise.all([loadOverview(), loadRows()]);
    if (restoreJournal && current()) {
      while (skip < restoreJournal.count && current() && more.querySelector('#financeNext')) await loadRows();
      if (current()) window.scrollTo({top:restoreJournal.top, behavior:'instant'});
    }
  }

  // Категории, подходящие под тип операции — доход и расход не мешаются
  // в одном списке (иначе к расходу можно было бы случайно привязать
  // категорию дохода и наоборот).
  function categoryOptionsHtml(categories, type) {
    return '<option value="">Без категории</option>' +
      categories.filter((c) => c.type === type).map((c) =>
        '<option value="' + c.id + '">' + esc((c.emoji ? c.emoji + ' ' : '') + c.name) + '</option>'
      ).join('');
  }

  async function transactionForm(initialType = 'expense', tx = null) {
    const checkpoint = pendingUiCheckpoint();
    const [categories, events] = await Promise.all([
      api('/finance/categories?region_id=' + state.regionId),
      api('/events?region_id=' + state.regionId + '&scope=all'),
    ]);
    if (!isUiCheckpointCurrent(checkpoint)) return;

    modal(tx ? 'Исправить операцию' : 'Новая операция',
      '<div class="field"><label for="txType">Тип</label><select id="txType">' +
      '<option value="expense">Расход</option><option value="income">Доход</option></select></div>' +
      '<div class="field"><label for="txAmount">Сумма, ₽</label><input id="txAmount" inputmode="decimal" placeholder="2500" maxlength="32" aria-describedby="txAmountError" /><p id="txAmountError" class="field-error" role="alert" hidden></p></div>' +
      '<div class="field"><label for="txCategory">Категория</label><select id="txCategory">' + categoryOptionsHtml(categories.items, 'expense') + '</select></div>' +
      '<div class="field"><label for="txEvent">Мероприятие (необязательно)</label><select id="txEvent"><option value="">—</option>' +
      events.items.map((e) => '<option value="' + e.id + '">' + esc(e.title) + ' · ' + dateShort(e.date) + '</option>').join('') +
      '</select></div>' +
      '<div class="field"><label for="txDate">Дата</label><input id="txDate" type="date" value="' + todayIsoLocal() + '" /></div>' +
      '<div class="field"><label for="txComment">Комментарий</label><input id="txComment" maxlength="255" /></div>' +
      '<div class="btn-row"><button class="btn" id="txSave">Записать расход</button>' +
      '<button class="btn btn--ghost" id="txClose">Отмена</button></div>' +
      (tx?.revision ? '<details class="inline-help" id="txHistory"><summary>История исправлений · ' + tx.revision + '</summary><div data-tx-history-list></div><div role="status" data-tx-history-status></div></details>' : '') +
      (tx ? '<details class="inline-help"><summary>Другие действия</summary><button class="btn btn--danger" id="txDelete">Удалить операцию</button></details>' : ''),
      () => {
        const typeSelect = document.getElementById('txType');
        const formDialog = document.getElementById('modal'), formGeneration = viewGen;
        const categorySelect = document.getElementById('txCategory');
        const amountField = document.getElementById('txAmount');
        const amountError = document.getElementById('txAmountError');
        const saveButton = document.getElementById('txSave');
        typeSelect.value = initialType === 'income' ? 'income' : 'expense';
        categorySelect.innerHTML = categoryOptionsHtml(categories.items, typeSelect.value);
        const label = () => tx ? 'Сохранить исправление' : typeSelect.value === 'income' ? 'Записать доход' : 'Записать расход';
        saveButton.textContent = label();
        if (tx) {
          amountField.value = (tx.amount / 100).toFixed(2).replace('.',',');
          const eventSelect = formDialog.querySelector('#txEvent');
          if (tx.event_id && !Array.from(eventSelect.options).some(o => o.value === String(tx.event_id))) eventSelect.add(new Option(tx.event_title || 'Прежнее мероприятие',tx.event_id));
          if (tx.category_id && !Array.from(categorySelect.options).some(o => o.value === String(tx.category_id))) categorySelect.add(new Option(tx.category_name || 'Прежняя категория',tx.category_id));
          categorySelect.value = tx.category_id || '';
          eventSelect.value = tx.event_id || '';
          formDialog.querySelector('#txDate').value = tx.date;
          formDialog.querySelector('#txComment').value = tx.comment || '';
          const history = formDialog.querySelector('#txHistory');
          if (history) {
            const labels = {amount:'Сумма', type:'Тип', date:'Дата', category_id:'Категория', event_id:'Мероприятие', cell_id:'Ячейка', comment:'Комментарий'};
            const value = (field, v) => {
              if (v == null || v === '') return '—';
              if (field === 'amount') return money(v);
              if (field === 'date') return dateRu(v);
              if (field === 'type') return v === 'income' ? 'Доход' : 'Расход';
              if (field === 'category_id') return categories.items.find(c => c.id === v)?.name || '№ ' + v;
              if (field === 'event_id') return events.items.find(e => e.id === v)?.title || '№ ' + v;
              return String(v);
            };
            const list = history.querySelector('[data-tx-history-list]'), status = history.querySelector('[data-tx-history-status]');
            async function load(before) {
              status.textContent = 'Загрузка исправлений…';
              try {
                const page = await api('/finance/transactions/' + tx.id + '/changes' + (before ? '?before=' + before : ''));
                if (!isCurrentDialog(formDialog)) return;
                for (const record of page.items) {
                  const changes = Object.entries(record.changes).map(([field, diff]) => '<div>' + esc(labels[field] || field) + ': ' +
                    esc(value(field,diff.before)) + ' → ' + esc(value(field,diff.after)) + '</div>').join('');
                  list.insertAdjacentHTML('beforeend','<section class="row__main"><strong>' + esc(record.actor) + '</strong> · ' + timeRu(record.at) + changes + '</section>');
                }
                status.replaceChildren();
                if (page.next_before) {
                  status.innerHTML = '<button class="btn btn--ghost" type="button">Показать ещё</button>';
                  status.querySelector('button').onclick = () => load(page.next_before);
                }
              } catch (error) {
                if (!isCurrentDialog(formDialog)) return;
                status.innerHTML = '<p>Не удалось загрузить историю.</p><button class="btn btn--ghost" type="button">Повторить</button>';
                status.querySelector('button').onclick = () => load(before);
              }
            }
            history.ontoggle = () => {
              if (history.open) { history.ontoggle = null; void load(); }
            };
          }
          formDialog.querySelector('#txDelete').onclick = () => confirmAction({title:'Удалить операцию?',
            body:[money(tx.amount),dateRu(tx.date),tx.category_name || 'Без категории'].join(' · '),confirmLabel:'Удалить операцию'}, async () => {
            try {
              await api('/finance/transactions/' + tx.id + '?revision=' + (tx.revision || 0),{method:'DELETE'});
              if (formGeneration === viewGen && state.tab === 'finance') startRender(renderFinance);
            } catch (error) {
              if (error.status === 409 && formGeneration === viewGen && state.tab === 'finance') {
                startRender(renderFinance);
                toast('Операция изменилась. Проверьте обновлённую запись перед удалением.');
              } else { fail(error); }
            }
          });
        }
        const fields = Array.from(formDialog.querySelectorAll('input,select'));
        const initialValues = fields.map(field => field.value);
        protectDraft(formDialog, document.getElementById('txClose'),
          () => fields.some((field, index) => field.value !== initialValues[index]), 'Закрыть без сохранения?');
        const sheet = formDialog.closest('.modal-backdrop'), dismiss = sheet.requestDismiss;
        sheet.requestDismiss = () => { if (!saveButton.disabled) dismiss(); };
        document.getElementById('txClose').onclick = sheet.requestDismiss;
        let submittedBody = '', submissionKey = null;
        amountField.oninput = () => { amountField.removeAttribute('aria-invalid'); amountError.hidden = true; };
        typeSelect.onchange = () => {
          categorySelect.innerHTML = categoryOptionsHtml(categories.items, typeSelect.value);
          saveButton.textContent = label();
        };
        submitOnce(saveButton, 'Сохраняю…', async () => {
          let amount;
          try { amount = parseRubles(amountField.value, false); }
          catch (error) { amountError.textContent = error.message; amountError.hidden = false; amountField.setAttribute('aria-invalid', 'true'); amountField.focus(); return; }
          try {
            const payload = {
              region_id: state.regionId, amount, type: typeSelect.value,
              category_id: categorySelect.value ? Number(categorySelect.value) : null,
              event_id: document.getElementById('txEvent').value ? Number(document.getElementById('txEvent').value) : null,
              date: document.getElementById('txDate').value || null,
              comment: document.getElementById('txComment').value.trim() || null,
            };
            const fingerprint = JSON.stringify(payload);
            // An explicit retry after a lost response represents the same
            // financial operation until the user changes its fields.
            if (fingerprint !== submittedBody) { submittedBody = fingerprint; submissionKey = idempotencyKey(); }
            fields.forEach(field => { field.disabled = true; });
            if (tx) {
              delete payload.region_id;
              if (!payload.date) throw new Error('Укажите дату операции');
              await api('/finance/transactions/' + tx.id,{method:'PATCH', body:{...payload,revision:tx.revision || 0}});
            } else await api('/finance/transactions', {
              method: 'POST',
              headers: {'Idempotency-Key': submissionKey}, body: payload,
            });
            if (!isCurrentDialog(formDialog)) { toast('Записано'); return; }
            closeModal();
            toast(tx ? 'Операция исправлена' : 'Записано');
            if (formGeneration === viewGen && state.tab === 'finance') startRender(renderFinance);
          } catch (error) {
            if (tx && error.status === 409 && isCurrentDialog(formDialog)) {
              let conflict = formDialog.querySelector('[data-tx-conflict]');
              if (!conflict) {
                conflict = document.createElement('div');
                conflict.dataset.txConflict = '';
                conflict.innerHTML = '<p role="alert">Операцию уже исправили. Ваши изменения не записаны.</p><button class="btn btn--ghost" type="button">Вернуться к актуальному журналу</button>';
                formDialog.append(conflict);
                conflict.querySelector('button').onclick = () => {
                  closeModal();
                  if (formGeneration === viewGen && state.tab === 'finance') startRender(renderFinance);
                };
              }
              conflict.querySelector('button').focus();
            } else fail(error);
          }
          finally { fields.forEach(field => { field.disabled = false; }); }
        });
      });
  }

  async function categoriesModal() {
    const checkpoint = pendingUiCheckpoint();
    const data = await api('/finance/categories?region_id=' + state.regionId);
    if (!isUiCheckpointCurrent(checkpoint)) return;
    const rows = data.items.map((c) =>
      '<div class="row"><div class="row__main"><div class="row__title">' +
      esc((c.emoji ? c.emoji + ' ' : '') + c.name) + '</div>' +
      '<div class="row__sub">' + (c.type === 'income' ? 'Доход' : 'Расход') +
      (c.keywords.length ? ' · ' + esc(c.keywords.join(', ')) : '') + '</div></div>' +
      '<div class="row__side"><button class="btn-icon" aria-label="Удалить категорию «' + esc(c.name) + '»" data-del-cat="' + c.id + '">' + tabIcon('trash') + '</button></div></div>').join('');

    modal('Категории',
      '<div class="card">' + (rows || '<div class="empty">Категорий нет</div>') + '</div>' +
      '<div class="section-title">Новая категория</div>' +
      '<div class="field"><label for="catName">Название</label><input id="catName" maxlength="64" /></div>' +
      '<div class="field"><label for="catType">Тип</label><select id="catType"><option value="expense">Расход</option><option value="income">Доход</option></select></div>' +
      '<div class="field"><label for="catEmoji">Эмодзи (необязательно)</label><input id="catEmoji" maxlength="8" /></div>' +
      '<div class="field"><label for="catWords">Ключевые слова через запятую (необязательно)</label><input id="catWords" /></div>' +
      '<div class="btn-row"><button class="btn" id="catAdd">Добавить</button>' +
      '<button class="btn btn--ghost" id="catClose">Закрыть</button></div>',
      () => {
        const formDialog = document.getElementById('modal');
        const formGeneration = viewGen;
        document.getElementById('catClose').onclick = closeModal;
        submitOnce(document.getElementById('catAdd'), 'Добавляю…', async () => {
          const name = document.getElementById('catName').value.trim();
          if (!name) { fieldError('catName','Введите название'); return; }
          try {
            await api('/finance/categories', {
              method: 'POST',
              body: {
                region_id: state.regionId,
                name: name,
                type: document.getElementById('catType').value,
                emoji: document.getElementById('catEmoji').value.trim() || null,
                keywords: document.getElementById('catWords').value.split(',').map((w) => w.trim()).filter(Boolean),
              },
            });
            if (isCurrentDialog(formDialog) && formGeneration === viewGen) {
              closeModal(); categoriesModal().catch(fail);
            }
          } catch (error) { fail(error); }
        });
        on('[data-del-cat]', 'click', (event) => {
          const id = Number(event.currentTarget.dataset.delCat);
          confirmAction({title:'Удалить категорию?', body:'Операции сохранятся без категории.', confirmLabel:'Удалить категорию'}, async () => {
            const deletionCheckpoint = pendingUiCheckpoint();
            try {
              await api('/finance/categories/' + id, { method: 'DELETE' });
              if (isUiCheckpointCurrent(deletionCheckpoint)) categoriesModal().catch(fail);
            } catch (error) { fail(error); }
          });
        });
      });
  }

  // --- Календарь (переиспользуется «Мероприятиями» организатора и личным
  // календарём участника) ------------------------------------------------

  // Не toISOString().slice(0,10) — тот сначала переводит в UTC и в регионах
  // восточнее Гринвича (вся Россия) может откатить дату на день назад в
  // первые часы суток по местному времени. Собираем строку из локальных
  // year/month/day напрямую.
  function isoFromYMD(year, monthIndex, day) {
    const d = new Date(year, monthIndex, day); // сам нормализует переполнение (напр. day=0 → конец предыдущего месяца)
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function todayIsoLocal() {
    const now = new Date();
    return isoFromYMD(now.getFullYear(), now.getMonth(), now.getDate());
  }

  function calendarGridHtml(events, monthDate) {
    const year = monthDate.getFullYear();
    const month = monthDate.getMonth();
    const startOffset = (new Date(year, month, 1).getDay() + 6) % 7; // понедельник = 0
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const prevMonthDays = new Date(year, month, 0).getDate();

    // В клетке видны и мероприятия, и сроки задач: человек смотрит в календарь,
    // чтобы понять, что его ждёт, а срок задачи ждёт его не меньше встречи.
    // Различаются цветом точки, разбираются по строкам в окне дня.
    const eventsByDate = {};
    events.forEach((e) => { (eventsByDate[e.date] = eventsByDate[e.date] || []).push(e); });

    const cells = [];
    for (let i = startOffset - 1; i >= 0; i--) cells.push({ day: prevMonthDays - i, m: month - 1, outside: true });
    for (let d = 1; d <= daysInMonth; d++) cells.push({ day: d, m: month, outside: false });
    let nextDay = 1;
    while (cells.length % 7 !== 0) cells.push({ day: nextDay++, m: month + 1, outside: true });

    const todayIso = todayIsoLocal();
    const initialDay = cells.some(cell => !cell.outside && isoFromYMD(year, cell.m, cell.day) === todayIso)
      ? todayIso : isoFromYMD(year, month, 1);
    const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
    const monthLabel = monthDate.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });

    const dayCells = cells.map((cell) => {
      const iso = isoFromYMD(year, cell.m, cell.day);
      const dayEvents = eventsByDate[iso] || [];
      const classes = ['calendar__day'];
      if (cell.outside) classes.push('calendar__day--outside');
      if (iso === todayIso) classes.push('calendar__day--today');
      const dots = dayEvents.length
        ? '<span class="calendar__day-dots" aria-hidden="true">' + dayEvents.slice(0, 4).map((item) =>
            '<span class="calendar__dot' + (item.kind === 'task' ? ' calendar__dot--task' : '') + '"></span>').join('') +
          '</span>'
        : '';
      const fullDate = new Date(year, cell.m, cell.day).toLocaleDateString('ru-RU', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      });
      const taskCount = dayEvents.filter(item => item.kind === 'task').length;
      const label = fullDate.replace(/\.$/, '') + (iso === todayIso ? ', сегодня' : '') +
        '. Мероприятий: ' + (dayEvents.length - taskCount) + '. Сроков задач: ' + taskCount + '.';
      return '<button type="button" class="' + classes.join(' ') + '" data-cal-day="' + iso + '"' +
        ' aria-label="' + esc(label) + '" tabindex="' + (iso === initialDay ? '0' : '-1') + '"' +
        (iso === todayIso ? ' aria-current="date"' : '') + '>' +
        '<span class="calendar__day-num" aria-hidden="true">' + cell.day + '</span>' + dots + '</button>';
    }).join('');

    return '<div class="calendar__nav"><button type="button" data-cal-nav="-1" aria-label="Предыдущий месяц">‹</button>' +
      '<div class="calendar__nav-title">' + esc(monthLabel.charAt(0).toUpperCase() + monthLabel.slice(1)) + '</div>' +
      '<button type="button" data-cal-nav="1" aria-label="Следующий месяц">›</button></div>' +
      '<div class="calendar__grid" role="group" aria-label="' + esc(monthLabel) + '. Выбор даты стрелками, Home и End.">' +
      weekdays.map((w) => '<div class="calendar__weekday" aria-hidden="true">' + w + '</div>').join('') + dayCells + '</div>';
  }

  function bindCalendarKeyboard(container) {
    const dates = Array.from(container.querySelectorAll('button[data-cal-day]'));
    const select = button => dates.forEach(item => { item.tabIndex = item === button ? 0 : -1; });
    dates.forEach((button, index) => {
      button.addEventListener('focus', () => select(button));
      button.addEventListener('click', () => select(button));
      button.addEventListener('keydown', event => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const next = {
          ArrowLeft: index - 1, ArrowRight: index + 1,
          ArrowUp: index - 7, ArrowDown: index + 7,
          Home: index - index % 7, End: index - index % 7 + 6,
        }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        const target = dates[Math.max(0, Math.min(dates.length - 1, next))];
        select(target);
        target.focus({preventScroll:true});
      });
    });
  }

  // Сроки задач для календаря. Выполненные и отменённые не показываем —
  // календарь про то, что впереди, а не про то, что уже позади.
  //
  // Ящиков два, и берём мы их по-разному. В личном кабинете — только
  // входящие: там человек получает работу, и «поставленные мной» оттуда
  // убраны. В кабинете управления — ещё и поставленные им самим: руководитель
  // смотрит в календарь именно затем, чтобы увидеть, что и когда должны сдать
  // его люди. Раньше календарь везде показывал одни входящие, и у того, кто
  // задачи только раздаёт, он был пуст — сроков нет, хотя задачи есть.
  async function taskDeadlines(withOutbox) {
    const boxes = withOutbox ? ['outbox'] : ['inbox'];
    try {
      const results = await Promise.all(boxes.map((box) => api('/tasks?box=' + box + (withOutbox ? '&cabinet=management&region_id=' + state.regionId : '&personal=true'))));
      const seen = new Set();
      const items = [];
      results.forEach((data, i) => {
        const mine = boxes[i] === 'outbox';
        data.items.forEach((t) => {
          if (!t.deadline) return;
          if (t.effective_status === 'done' || t.effective_status === 'cancelled') return;
          if (seen.has(t.id)) return; // задачу самому себе иначе покажем дважды
          seen.add(t.id);
          items.push({
            id: t.id,
            kind: 'task',
            task: t,
            date: t.deadline,
            title: t.title,
            // У поставленной задачи важно, с кого спрос, — иначе в списке дня
            // висит название без адресата.
            status_label: (mine && t.to_name ? t.to_name + ' · ' : '') + t.status_label,
          });
        });
      });
      return items;
    } catch (error) {
      return []; // календарь без сроков лучше, чем календарь без календаря
    }
  }

  // handlers: { onDayClick(iso, dayEvents), onMonthChange(monthDate) }
  function renderCalendarGrid(container, events, monthDate, handlers) {
    container.innerHTML = calendarGridHtml(events, monthDate);
    bindCalendarKeyboard(container);
    on('[data-cal-nav]', 'click', (event) => {
      const next = new Date(monthDate.getFullYear(), monthDate.getMonth() + Number(event.currentTarget.dataset.calNav), 1);
      if (handlers.onMonthChange) handlers.onMonthChange(next);
      renderCalendarGrid(container, events, next, handlers);
      // The month redraw replaces the pressed button; preserve keyboard focus.
      container.querySelector('[data-cal-nav="' + event.currentTarget.dataset.calNav + '"]').focus({preventScroll:true});
    }, container);
    on('[data-cal-day]', 'click', (event) => {
      const iso = event.currentTarget.dataset.calDay;
      const dayEvents = events.filter((e) => e.date === iso);
      handlers.onDayClick(iso, dayEvents);
    }, container);
  }

  // options: { canCreate, onOpen(eventId), onCreate(iso) }
  function dayAgendaModal(iso, dayEvents, options) {
    const returnToDay = () => dayAgendaModal(iso, dayEvents, options);
    const rows = dayEvents.length ? dayEvents.map((item) =>
      item.kind === 'task'
        ? '<button type="button" class="row row--clickable" data-agenda-task="' + esc(item.id) + '"><span class="row__main">' +
          '<div class="row__title">' + esc(item.title) + '</div>' +
          '<span class="row__sub">Срок задачи · ' + esc(item.status_label) + '</span></span></button>'
        : '<div class="row row--clickable" data-agenda-event="' + item.id + '">' +
          '<div class="row__main"><div class="row__title">' + esc(item.title) + (item.is_recurring ? ' 🔁' : '') + '</div>' +
          '<div class="row__sub">' + esc(item.status_label) + '</div></div></div>'
    ).join('') : '<div class="empty">Ничего не назначено</div>';

    modal(dateRu(iso),
      '<div class="card">' + rows + '</div>' +
      (options.canCreate ? '<button class="btn btn--block" id="agendaAdd"><svg class="btn__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>Создать на этот день</button>' : '') +
      '<div class="btn-row"><button class="btn btn--ghost" id="agendaClose">Закрыть</button></div>',
      () => {
        document.getElementById('agendaClose').onclick = closeModal;
        on('[data-agenda-task]', 'click', event => {
          const item = dayEvents.find(e => e.kind === 'task' && String(e.id) === event.currentTarget.dataset.agendaTask);
          if (item) taskCard(item.task, returnToDay);
        });
        on('[data-agenda-event]', 'click', (event) => {
          closeModal();
          options.onOpen(Number(event.currentTarget.dataset.agendaEvent), returnToDay);
        });
        if (options.canCreate) {
          document.getElementById('agendaAdd').onclick = () => options.onCreate(iso, returnToDay);
        }
      });
  }

  // --- Мероприятия ----------------------------------------------------------

  function renderEventRows(items) {
    return items.length ? items.map((event) => {
      return '<div class="row row--clickable" data-event="' + event.id + '">' +
        '<div class="row__main"><div class="row__title">' + esc(event.title) +
        (event.is_recurring ? ' 🔁' : '') + '</div>' +
        '<div class="row__sub">' + dateRu(event.date) + (event.time ? ', ' + event.time : '') + ' · ' + esc(event.status_label) +
        '</div></div></div>';
    }).join('') : '<div class="empty">Мероприятий нет</div>';
  }

  async function renderEvents(gen) {
    if (needRegion(gen)) return;
    if (!state.calendarMonth) state.calendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    if (!state.eventsScope) state.eventsScope = 'upcoming';

    // Календарь и список показываем вместе, а не по переключателю: в клетке
    // видна только точка, а дату, время и статус — перенесено, отменено —
    // показывает список. Прежний переключатель «Календарь / Список» стал не
    // нужен, его место заняли рамки списка.
    const [calendarData, listData, deadlines] = await Promise.all([
      api('/events?region_id=' + state.regionId + '&scope=all'),
      api('/events?region_id=' + state.regionId + '&scope=' + state.eventsScope),
      taskDeadlines(true),
    ]);
    const calendarItems = calendarData.items.concat(deadlines);

    setView(
      (canEdit() ? '<button class="btn btn--block" id="addEvent"><svg class="btn__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>Создать мероприятие</button>' : '') +
      '<div class="card" id="calRoot"></div>' +
      '<div class="chips" role="group" aria-label="Период мероприятий">' +
      [['upcoming', 'Предстоящие'], ['past', 'Прошедшие'], ['all', 'Все']].map((s2) =>
        '<button class="chip' + (state.eventsScope === s2[0] ? ' chip--active' : '') +
        '" aria-pressed="' + (state.eventsScope === s2[0]) + '" data-scope="' + s2[0] + '">' + s2[1] + '</button>').join('') +
      '</div>' +
      '<div class="card">' + renderEventRows(listData.items) + '</div>'
    , gen);

    if (canEdit()) document.getElementById('addEvent').onclick = () => eventForm(null).catch(fail);
    renderCalendarGrid(document.getElementById('calRoot'), calendarItems, state.calendarMonth, {
      onMonthChange: (next) => { state.calendarMonth = next; },
      onDayClick: (iso, dayEvents) => dayAgendaModal(iso, dayEvents, {
        canCreate: canEdit(),
        onOpen: (id, returnToDay) => eventCard(id, returnToDay).catch(fail),
        onCreate: (day, back) => eventForm(null, day, back).catch(fail),
      }),
    });
    acknowledgeSection('events', calendarData.seen_cursor, state.regionId);
    on('[data-scope]', 'click', (event) => {
      state.eventsScope = event.currentTarget.dataset.scope;
      startRender(renderEvents);
    });
    on('[data-event]', 'click', (event) => eventCard(Number(event.currentTarget.dataset.event)).catch(fail));
  }

  // --- Мероприятия (личный кабинет участника) --------------------------------
  // Только просмотр региона + своя отметка «иду/не иду» — никакого
  // редактирования (см. api/routers/events.py::list_my_events, set_rsvp).

  // Список под календарём: в клетке видно только точку, а список показывает
  // дату, время и текущий статус мероприятия. Если мероприятие перенесли или
  // отменили, здесь это видно сразу — в отличие от новости о нём, которая
  // остаётся написанной по-старому.
  function participantEventRows(items, scope) {
    if (!items.length) return '<div class="empty" role="status">' + ({
      upcoming:'Пока нет предстоящих мероприятий', past:'Прошедших мероприятий пока нет', all:'Мероприятий пока нет',
    })[scope] + '</div>';
    return items.map((event) => {
      const mark = event.going === true ? 'иду' : event.going === false ? 'не иду' : 'нет отметки';
      return '<button type="button" class="row row--clickable participant-event" data-my-event="' + event.id + '">' +
        '<span class="row__main"><span class="row__title">' + esc(event.title) + '</span>' +
        '<span class="row__sub">' + dateRu(event.date) + (event.time ? ', ' + esc(event.time) : '') +
        ' · ' + esc(event.status_label || '') + ' · ' + mark + '</span>' +
        '<span class="row__sub">' + esc(eventOrganizerLabel(event)) + '</span></span></button>';
    }).join('');
  }

  async function renderParticipantEvents(gen) {
    if (!state.myEventsCalendarMonth) {
      state.myEventsCalendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    }
    if (!state.myEventsScope) state.myEventsScope = 'upcoming';
    const [data, deadlines] = await Promise.all([api('/events/mine?scope=all'), taskDeadlines()]);

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const isPast = (event) => new Date(event.date + 'T00:00:00') < today;
    const byScope = {
      upcoming: data.items.filter((e) => !isPast(e)).sort((a, b) => a.date.localeCompare(b.date)),
      past: data.items.filter(isPast).sort((a, b) => b.date.localeCompare(a.date)),
      all: data.items.slice().sort((a, b) => b.date.localeCompare(a.date)),
    };

    setView(
      '<div class="chips" role="group" aria-label="Период мероприятий">' +
      [['upcoming', 'Предстоящие'], ['past', 'Прошедшие'], ['all', 'Все']].map((v) =>
        '<button class="chip' + (state.myEventsScope === v[0] ? ' chip--active' : '') +
        '" aria-pressed="' + (state.myEventsScope === v[0]) + '" data-my-scope="' + v[0] + '">' + v[1] + '</button>').join('') +
      '</div>' +
      '<div class="card card--rows" id="myEventList">' + participantEventRows(byScope[state.myEventsScope].slice(0,3), state.myEventsScope) + '</div>' +
      '<button class="btn btn--ghost" id="myEventsMore"' + (byScope[state.myEventsScope].length > 3 ? '' : ' hidden') + '>Показать ещё</button>' +
      '<div class="card" id="calRootMine"></div>'
    , gen);

    renderCalendarGrid(document.getElementById('calRootMine'), data.items.concat(deadlines), state.myEventsCalendarMonth, {
      onMonthChange: (next) => { state.myEventsCalendarMonth = next; },
      onDayClick: (iso, dayEvents) => dayAgendaModal(iso, dayEvents, {
        canCreate: false,
        onOpen: (id, returnToDay) => {
          const event = dayEvents.find((e) => e.kind !== 'task' && e.id === id);
          if (event) participantEventCard(event, returnToDay);
        },
      }),
    });
    acknowledgeSection('events', data.seen_cursor);
    const list = document.getElementById('myEventList');
    let visibleCount = 3;
    const more = document.getElementById('myEventsMore');
    function showEvents() {
      const items = byScope[state.myEventsScope];
      list.innerHTML = participantEventRows(items.slice(0,visibleCount), state.myEventsScope);
      more.hidden = items.length <= visibleCount;
    }
    more.onclick = () => { visibleCount += 20; showEvents(); };
    const scopeButtons = view().querySelectorAll('[data-my-scope]');
    scopeButtons.forEach(button => {
      button.onclick = () => {
        const scope = button.dataset.myScope;
        if (state.myEventsScope === scope) return;
        state.myEventsScope = scope;
        scopeButtons.forEach(option => {
          const selected = option === button;
          option.classList.toggle('chip--active', selected);
          option.setAttribute('aria-pressed', String(selected));
        });
        visibleCount = 3; showEvents();
      };
    });
    list.onclick = event => {
      const target = event.target.closest('[data-my-event]');
      if (!target) return;
      const found = data.items.find((e) => e.id === Number(target.dataset.myEvent));
      if (found) participantEventCard(found);
    };
  }

  // Организатор — вузовская ячейка, если мероприятие её, иначе региональное
  // отделение целиком (event.cell_id / event.region_name, см. api/routers/
  // events.py::get_event и list_my_events).
  function eventOrganizerLabel(event) {
    return event.cell_name || event.region_name || '—';
  }

  function eventContactRow(event) {
    const phone = String(event.responsible_phone || '').trim();
    const number = phone.replace(/[\s()-]/g, '');
    const telegram = String(event.responsible_telegram || '').trim();
    const handle = telegram.replace(/^@/, '');
    const contacts = [];
    if (phone) contacts.push(/^\+?\d{7,15}$/.test(number)
      ? '<a href="tel:' + number + '">' + esc(phone) + '</a>' : '<span>' + esc(phone) + '</span>');
    if (telegram) contacts.push(/^[a-zA-Z0-9_]{1,32}$/.test(handle)
      ? '<a href="https://t.me/' + handle + '" target="_blank" rel="noopener noreferrer">@' + esc(handle) + '</a>'
      : '<span>' + esc(telegram) + '</span>');
    return contacts.length ? '<div class="row"><div class="row__main">Контакты</div><div class="row__side event-contacts">' + contacts.join('') + '</div></div>' : '';
  }

  function participantEventCard(event, back = closeModal) {
    const origin = screenKey();
    const rsvpLabel = event.going === true ? 'Иду' : event.going === false ? 'Не иду' : 'Ответа пока нет';
    modal(event.title,
      eventWhenWhere(event) +
      (event.status === 'planned'
        ? '<p class="event-answer">' + (event.going == null ? 'Вы пойдёте?' : 'Ваш ответ · ' + rsvpLabel) + '</p><div class="btn-row">' +
          (event.going !== true ? '<button class="btn" id="rsvpYes">Иду</button>' : '') +
          (event.going !== false ? '<button class="btn btn--ghost" id="rsvpNo">Не иду</button>' : '') +
          (event.going != null ? '<button class="btn btn--ghost" id="rsvpCancel">Снять отметку</button>' : '') + '</div>'
        : '') +
      '<div class="card event-details">' +
      '<div class="row"><div class="row__main">Организатор</div><div class="row__side">' + esc(eventOrganizerLabel(event)) + '</div></div>' +
      (event.responsible_name ? '<div class="row"><div class="row__main">Ответственный</div><div class="row__side">' + esc(event.responsible_name) + '</div></div>' : '') +
      eventContactRow(event) +
      (event.status !== 'planned' ? '<div class="row"><div class="row__main">Моя отметка</div><div class="row__side">' + esc(rsvpLabel) + '</div></div>' : '') +
      '</div>' +
      (event.description ? '<div class="card">' + esc(event.description) + '</div>' : '') +
      '<div class="btn-row"><button class="btn btn--ghost" id="evClose">Закрыть</button></div>',
      () => {
        document.getElementById('evClose').onclick = back;
        if (event.status !== 'planned') return;
        const dialog = document.getElementById('modal');
        const choices = Array.from(dialog.querySelectorAll('#rsvpYes,#rsvpNo,#rsvpCancel'));
        let saving = false;
        const rsvp = async (going) => {
          if (saving) return;
          saving = true;
          choices.forEach(button => { button.disabled = true; });
          try {
            await api('/events/' + event.id + '/rsvp', { method: 'PUT', body: { going: going } });
            if (isCurrentDialog(dialog)) {
              closeModal();
              toast(going === true ? 'Отмечено: иду' : going === false ? 'Отмечено: не иду' : 'Отметка снята');
            }
            if (screenKey() === origin) startRender(renderParticipantEvents);
          } catch (error) {
            if (isCurrentDialog(dialog)) {
              saving = false;
              choices.forEach(button => { button.disabled = false; });
              fail(error, choices[0]);
            }
          }
        };
        const yes = document.getElementById('rsvpYes');
        if (yes) yes.onclick = () => rsvp(true);
        const cancel = document.getElementById('rsvpCancel');
        if (cancel) cancel.onclick = () => rsvp(null);
        const no = document.getElementById('rsvpNo');
        if (no) no.onclick = () => rsvp(false);
      }, back);
  }

  function eventWhenWhere(event) {
    return '<div class="event-when-where"><div>' + dateRu(event.date) +
      (event.time ? ' · ' + esc(event.time) : '') + '</div>' +
      (event.location ? '<div>' + esc(event.location) + '</div>' : '') + '</div>';
  }

  async function eventCard(eventId, onBack = closeModal) {
    const checkpoint = pendingUiCheckpoint();
    let event;
    try { event = await api('/events/' + eventId); }
    catch (error) { if (isUiCheckpointCurrent(checkpoint)) fail(error); return; }
    if (!isUiCheckpointCurrent(checkpoint)) return;
    showEventCard(event,onBack);
  }
  function showEventCard(event, onBack) {
    const editable = canEdit();
    const returnToEvent = () => showEventCard(event,onBack);

    const budgetBlock = event.planned_budget
      ? '<div class="row"><div class="row__main">План / факт</div><div class="row__side">' +
        money(event.planned_budget) + ' / ' + money(event.fact_expense || 0) +
        '<div class="row__sub">' + (event.budget_diff >= 0 ? 'остаток ' : 'перерасход ') + money(Math.abs(event.budget_diff)) + '</div>' +
        '</div></div>'
      : '';
    const tasksDone = event.tasks.filter(t => t.status === 'done' || t.status === 'cancelled').length;

    modal(event.title,
      eventWhenWhere(event) +
      '<div class="stack">' +
      (editable ? '<button class="btn btn--block" id="evAttendance">Отметить посещение</button>' : '') +
      '<button class="btn btn--ghost btn--block" id="evTasks">' + tabIcon('tasks') + '<span>Задачи' + (event.tasks.length ? ' (' + tasksDone + '/' + event.tasks.length + ')' : '') + '</span></button></div>' +
      '<div class="card event-details">' +
      '<div class="row"><div class="row__main">Статус</div><div class="row__side">' + esc(event.status_label) + '</div></div>' +
      '<div class="row"><div class="row__main">Организатор</div><div class="row__side">' + esc(eventOrganizerLabel(event)) + '</div></div>' +
      (event.responsible_name ? '<div class="row"><div class="row__main">Ответственный</div><div class="row__side">' + esc(event.responsible_name) + '</div></div>' : '') +
      eventContactRow(event) +
      (event.is_recurring ? '<div class="row"><div class="row__main">Повтор</div><div class="row__side">' + esc(event.recurrence_rule) + '</div></div>' : '') +
      budgetBlock +
      '<div class="row"><div class="row__main">Всего посетителей</div><div class="row__side">' + (event.total_attendees == null ? 'Не указано' : event.total_attendees) + '</div></div>' +
      '<div class="row"><div class="row__main">Отмечено членов отделения</div><div class="row__side">' + event.attended_member_ids.length + ' из ' + event.members.length + '</div></div>' +
      (event.tasks.length ? '<div class="row"><div class="row__main">Задачи</div><div class="row__side">' + tasksDone + ' из ' + event.tasks.length + ' закрыто</div></div>' : '') +
      '</div>' +
      (event.description ? '<div class="card">' + esc(event.description) + '</div>' : '') +
      '<div class="btn-row">' +
      (editable ? '<button class="btn btn--ghost" id="evEdit">' + tabIcon('edit') + '<span>Изменить</span></button>' : '') +
      (editable ? '<button class="btn btn--danger" id="evDelete">Удалить</button>' : '') +
      '<button class="btn btn--ghost" id="evClose">Закрыть</button></div>',
      () => {
        document.getElementById('evClose').onclick = onBack;
        document.getElementById('evTasks').onclick = () => eventTasksModal(event, editable,returnToEvent).catch(fail);
        if (!editable) return;
        document.getElementById('evEdit').onclick = () => eventForm(event, null, returnToEvent).catch(fail);
        document.getElementById('evAttendance').onclick = () => attendanceModal(event,returnToEvent);
        document.getElementById('evDelete').onclick = () => confirmAction({
          title: event.is_recurring ? 'Удалить серию событий?' : 'Удалить событие?',
          body: event.title, confirmLabel: event.is_recurring ? 'Удалить серию' : 'Удалить событие',
        }, async () => {
          const checkpoint = pendingUiCheckpoint();
          try {
            await api('/events/' + event.id + (event.is_recurring ? '?with_series=true' : ''), { method: 'DELETE' });
            if (isUiCheckpointCurrent(checkpoint)) renderTab();
          } catch (error) { fail(error); }
        });
      }, onBack);
    // If Back was pressed during a save, refresh only this still-open card.
    const pending = eventWrites.get(eventWriteKey(event));
    if (pending) {
      const dialog = document.getElementById('modal');
      const checkpoint = pendingUiCheckpoint();
      pending.then(() => {
        if (isCurrentDialog(dialog) && isUiCheckpointCurrent(checkpoint)) eventCard(event.id, onBack).catch(fail);
      }, () => {});
    }
  }

  // Подзадачи цели-мероприятия — своя дата и статус, несколько исполнителей
  // на каждую. Мероприятие само закрывается, когда закрыта последняя
  // подзадача (services/сервер — см. api/routers/event_tasks.py); руками
  // закрыть мероприятие с открытыми подзадачами нельзя (api/routers/events.py).
  async function eventTasksModal(event, editable, back) {
    const checkpoint = pendingUiCheckpoint();
    const data = await api('/events/' + event.id + '/tasks');
    if (!isUiCheckpointCurrent(checkpoint)) return;
    event.tasks = data.items;
    const reopen = () => eventTasksModal(event,editable,back).catch(fail);
    const statuses = [['planned', 'Новая'], ['in_progress', 'В работе'], ['done', 'Выполнена'], ['cancelled', 'Отменена']];

    // Выполненные и отменённые — в конец списка, чтобы наверху всегда было
    // видно, что ещё в работе (порядок внутри каждой группы не трогаем).
    const closed = t => t.status === 'done' || t.status === 'cancelled';
    const sorted = [...data.items].sort((a, b) => Number(closed(a)) - Number(closed(b)));

    const rows = sorted.length ? sorted.map((t, i) =>
      '<div class="task-row"><div class="row">' +
      '<div class="row__main">' +
      '<div class="row__title">' + (i + 1) + '. ' + esc(t.title) + '</div>' +
      '<div class="row__sub">' + dateRu(t.due_date) +
      ' · ' + esc(t.assignee_name || 'без исполнителя') + '</div>' +
      '</div>' +
      (editable
        ? '<div class="row__side"><button class="btn-icon" data-task-edit="' + t.id + '" aria-label="Изменить">' + tabIcon('edit') + '</button>' +
          '<button class="btn-icon btn-icon--danger" data-task-delete="' + t.id + '" aria-label="Удалить">✕</button></div>'
        : '<span class="badge">' + esc(t.status_label) + '</span>') +
      '</div>' +
      (editable
        ? '<select class="task-row__status" aria-label="Статус задачи «' + esc(t.title) + '»" data-task-status="' + t.id + '">' +
          statuses.map((s) => '<option value="' + s[0] + '"' + (t.status === s[0] ? ' selected' : '') + '>' + s[1] + '</option>').join('') +
          '</select>'
        : '') +
      '</div>'
    ).join('') : '<div class="empty">Задач пока нет</div>';

    modal('Задачи — ' + event.title,
      '<div class="card">' + rows + '</div>' +
      (editable ? '<button class="btn btn--block" id="etAdd">+ Добавить задачу</button>' : '') +
      '<div class="btn-row"><button class="btn btn--ghost" id="etsClose">Закрыть</button></div>',
      () => {
        const originDialog = document.getElementById('modal');
        document.getElementById('etsClose').onclick = back;
        if (!editable) return;
        document.getElementById('etAdd').onclick = () => eventTaskForm(event, null, reopen);
        on('[data-task-status]', 'change', async (ev) => {
          const actionCheckpoint = pendingUiCheckpoint();
          const control = ev.currentTarget, taskId = Number(control.dataset.taskStatus);
          const previous = data.items.find(t => t.id === taskId).status;
          control.disabled = true;
          try {
            await api('/events/' + event.id + '/tasks/' + taskId, { method: 'PATCH', body: { status: control.value } });
            data.items.find(task => task.id === taskId).status = control.value;
            toast('Сохранено');
            if (!isCurrentDialog(originDialog) || !isUiCheckpointCurrent(actionCheckpoint)) return;
            await reopen();
          } catch (error) {
            if (isCurrentDialog(originDialog)) { control.value = previous; fail(error); }
          } finally { control.disabled = false; }
        });
        on('[data-task-edit]', 'click', (ev) => {
          const taskId = Number(ev.currentTarget.dataset.taskEdit);
          const task = data.items.find((t) => t.id === taskId);
          eventTaskForm(event, task, reopen);
        });
        on('[data-task-delete]', 'click', (ev) => {
          const taskId = Number(ev.currentTarget.dataset.taskDelete);
          confirmAction({title:'Удалить задачу?', body:'Задача будет удалена из события.', confirmLabel:'Удалить задачу'}, async () => {
            const actionCheckpoint = pendingUiCheckpoint();
            try {
              await api('/events/' + event.id + '/tasks/' + taskId, { method: 'DELETE' });
              if (!isUiCheckpointCurrent(actionCheckpoint)) return;
              await reopen();
            } catch (error) { fail(error); }
          });
        });
      }, back);
  }

  function eventTaskForm(event, task, back) {
    // Один исполнитель, он же ответственный: список с галочками заменён на
    // выбор одного человека — спрашивать иначе не с кого.
    const current = task ? task.assignee_member_id : null;
    modal(task ? 'Изменить задачу' : 'Новая задача',
      '<div class="field"><label>Название</label><input id="etTitle" value="' + esc(task ? task.title : '') + '" /></div>' +
      // Дату набирают руками, как везде в кабинете: календарь на телефоне
      // рисуется системным шрифтом и вылезал за край (см. applyDateMask).
      '<div class="field"><label>Срок</label><input id="etDate" placeholder="20.02.2026" inputmode="numeric" value="' +
      esc(isoToRuDate(task ? task.due_date : todayIsoLocal())) + '" /><input id="etDateCalendar" type="date" aria-label="Выбрать срок в календаре" value="' + esc(task ? task.due_date : todayIsoLocal()) + '" /></div>' +
      '<div class="field"><label>Исполнитель</label><select id="etAssignee">' +
      '<option value="">— не назначен</option>' +
      event.members.map((m) =>
        '<option value="' + m.id + '"' + (current === m.id ? ' selected' : '') + '>' +
        esc(m.full_name) + '</option>').join('') +
      '</select></div>' +
      '<div class="btn-row"><button class="btn" id="etSave">Сохранить</button>' +
      '<button class="btn btn--ghost" id="etCancel">Отмена</button></div>',
      () => {
        const originDialog = document.getElementById('modal');
        applyDateMask(document.getElementById('etDate'));
        syncDateInputs('etDate', 'etDateCalendar');
        document.getElementById('etCancel').onclick = back;
        submitOnce(document.getElementById('etSave'), 'Сохраняю…', async () => {
          const actionCheckpoint = pendingUiCheckpoint();
          const title = document.getElementById('etTitle').value.trim();
          if (title.length < 2) { toast('Введите название'); return; }
          const dueRaw = document.getElementById('etDate').value.trim();
          const dueDate = ruDateToIso(dueRaw);
          if (!dueDate) { toast('Укажите срок задачи — формат ДД.ММ.ГГГГ'); return; }
          const chosen = document.getElementById('etAssignee').value;
          const payload = {
            title: title,
            due_date: dueDate,
            assignee_member_id: chosen ? Number(chosen) : null,
          };
          try {
            if (task) await api('/events/' + event.id + '/tasks/' + task.id, { method: 'PATCH', body: payload });
            else await api('/events/' + event.id + '/tasks', { method: 'POST', body: payload });
            toast('Сохранено');
            if (!isCurrentDialog(originDialog) || !isUiCheckpointCurrent(actionCheckpoint)) return;
            await back();
          } catch (error) { fail(error); }
        });
      }, back);
  }

  function parseHeadcount(value) {
    const raw = value.trim();
    if (!raw) return null;
    if (!/^\d{1,7}$/.test(raw) || Number(raw) > 1000000) {
      toast('Введите целое число посетителей от 0 до 1 000 000');
      return undefined;
    }
    return Number(raw);
  }

  const eventWrites = new Map();
  function eventWriteKey(event, day) {
    return [screenScopeKey(), event ? event.id : 'new-' + (day || '')].join(':');
  }
  function eventWritePending(key) {
    if (!eventWrites.has(key)) return false;
    toast('Сохранение ещё идёт. Дождитесь ответа.');
    return true;
  }
  async function saveEventChange(key, path, options, fields) {
    const request = api(path, options);
    eventWrites.set(key, request);
    fields.forEach(field => { field.disabled = true; });
    try { return await request; }
    finally {
      fields.forEach(field => { field.disabled = false; });
      eventWrites.delete(key);
    }
  }

  const attendanceDrafts = new Map();
  function attendanceModal(event,back) {
    const key = eventWriteKey(event);
    if (eventWritePending(key)) return;
    const draft = attendanceDrafts.get(key);
    const checked = new Set(draft?.ids || event.attended_member_ids);
    modal('Участники · ' + event.title,
      (draft ? '<p class="row__sub" role="status">Черновик восстановлен</p>' : '') +
      '<div class="field"><label for="attTotal">Всего посетителей, включая гостей</label>' +
      '<input id="attTotal" type="text" inputmode="numeric" maxlength="7" placeholder="Например, 60" value="' +
      esc(draft?.total ?? event.total_attendees ?? '') + '" />' +
      '<p class="row__sub">Общее число людей на мероприятии. Членов отделения отметьте отдельно ниже.</p></div>' +
      '<div class="field"><input id="attSearch" aria-label="Поиск по ФИО" placeholder="Поиск по ФИО" /></div>' +
      '<div class="checklist" id="attList">' +
      event.members.map((member) =>
        '<label data-name="' + esc(member.full_name.toLocaleLowerCase('ru').replace(/ё/g,'е')) + '">' +
        '<input type="checkbox" value="' + member.id + '"' + (checked.has(member.id) ? ' checked' : '') + ' />' +
        '<span>' + esc(member.full_name) + ' <span class="badge">' + esc(member.status_label) + '</span></span></label>').join('') +
      '</div>' +
      '<div class="btn-row"><button class="btn" id="attSave">Сохранить</button>' +
      '<button class="btn btn--ghost" id="attClose">К событию</button></div>',
      () => {
        const originDialog = document.getElementById('modal');
        const search = document.getElementById('attSearch');
        search.addEventListener('input', () => {
          const needle = search.value.trim().toLocaleLowerCase('ru').replace(/ё/g,'е');
          document.querySelectorAll('#attList label').forEach((label) => {
            label.style.display = !needle || label.dataset.name.indexOf(needle) !== -1 ? 'flex' : 'none';
          });
        });
        const idsNow = () => Array.from(originDialog.querySelectorAll('#attList input:checked'), el => Number(el.value));
        const count = originDialog.querySelector('#attTotal');
        const remember = () => attendanceDrafts.set(key, {ids:idsNow(),total:count.value});
        count.oninput = remember;
        originDialog.querySelector('#attList').onchange = remember;
        document.getElementById('attClose').onclick = back;
        submitOnce(document.getElementById('attSave'), 'Сохраняю…', async () => {
          const actionCheckpoint = pendingUiCheckpoint();
          const ids = idsNow();
          const submittedDraft = attendanceDrafts.get(key);
          const total = parseHeadcount(document.getElementById('attTotal').value);
          if (total === undefined) return;
          try {
            const result = await saveEventChange(key, '/events/' + event.id + '/attendance',
              {method:'PUT', body:{member_ids:ids, total_attendees:total}}, [count, ...originDialog.querySelectorAll('#attList input')]);
            if (attendanceDrafts.get(key) === submittedDraft) attendanceDrafts.delete(key);
            event.attended_member_ids = result.attended;
            event.total_attendees = total;
            if (!isCurrentDialog(originDialog) || !isUiCheckpointCurrent(actionCheckpoint)) return;
            toast('Отмечено: ' + result.attended.length);
            await back();
          } catch (error) {
            if (isCurrentDialog(originDialog) && isUiCheckpointCurrent(actionCheckpoint)) fail(error, originDialog.querySelector('#attSave'));
          }
        });
      }, back);
  }

  // Keep interrupted forms within this session and their original authority scope.
  const eventDrafts = new Map();
  function refreshEventListAfterClose(generation) {
    if (generation !== viewGen || !['events','dashboard'].includes(state.tab)) return;
    if (document.querySelector('.modal-backdrop:not(.modal-backdrop--closing)')) {
      onModalClose(() => queueMicrotask(() => refreshEventListAfterClose(generation)));
    } else renderTab();
  }

  async function eventForm(event, prefillDate, back = closeModal) {
    const draftKey = eventWriteKey(event, prefillDate);
    if (eventWritePending(draftKey)) return;
    const checkpoint = pendingUiCheckpoint();
    let members, cellsData;
    try {
      [members,cellsData] = await Promise.all([api('/members?region_id=' + state.regionId),
        state.me.role !== 'cell_leader' ? api('/cells?region_id=' + state.regionId) : {items:[]}]);
    } catch (error) { if (isUiCheckpointCurrent(checkpoint)) fail(error); return; }
    if (!isUiCheckpointCurrent(checkpoint)) return;
    const statuses = [['planned', 'Запланировано'], ['done', 'Проведено'], ['cancelled', 'Отменено']];
    const rules = [['', 'Без повтора'], ['weekly', 'Еженедельно'], ['biweekly', 'Раз в две недели'], ['monthly', 'Ежемесячно']];
    const restored = eventDrafts.get(draftKey);

    modal(event ? 'Изменить мероприятие' : 'Новое мероприятие',
      (restored ? '<div class="event-draft" role="status">Черновик восстановлен <button type="button" class="btn btn--ghost btn--small" id="evDiscardDraft">Удалить черновик</button></div>' : '') +
      '<div class="field"><label>Название</label><input id="evTitle" maxlength="128" value="' + esc(event ? event.title : '') + '" /></div>' +
      '<div class="field"><label>Дата</label><input id="evDate" type="date" value="' + esc(event ? event.date : (prefillDate || todayIsoLocal())) + '" /></div>' +
      '<div class="field"><label>Время</label><input id="evTime" type="time" value="' + esc(event && event.time ? event.time : '') + '" /></div>' +
      '<div class="field"><label for="evLocation">Место</label><input id="evLocation" maxlength="256" value="' + esc(event && event.location || '') + '" /></div>' +
      '<div class="field"><label for="evDescription">Описание</label><textarea id="evDescription" maxlength="4000">' + esc(event ? event.description || '' : '') + '</textarea></div>' +
      '<details class="event-options"><summary>Дополнительные параметры</summary>' +
      '<div class="field"' + (event ? '' : ' hidden') + '><label for="evTotal">Всего посетителей, включая гостей</label>' +
      '<input id="evTotal" inputmode="numeric" maxlength="7" placeholder="Заполните после мероприятия" value="' +
      esc(event && event.total_attendees != null ? event.total_attendees : '') + '" /></div>' +
      (cellsData.items.length ? '<div class="field"><label>Вузовская ячейка</label><select id="evCell"><option value="">— Регионально-городское —</option>' +
        cellsData.items.map((c) => '<option value="' + c.id + '"' + (event && event.cell_id === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>').join('') +
        '</select></div>' : '') +
      '<div class="field"' + (event ? '' : ' hidden') + '><label>Статус</label><select id="evStatus">' +
      statuses.map((s) => '<option value="' + s[0] + '"' + (event && event.status === s[0] ? ' selected' : '') + '>' + s[1] + '</option>').join('') + '</select></div>' +
      '<div class="field"><label>Ответственный</label><select id="evResponsible"><option value="">—</option>' +
      members.items.map((m) => '<option value="' + m.id + '"' + (event && event.responsible_member_id === m.id ? ' selected' : '') + '>' + esc(m.full_name) + '</option>').join('') +
      '</select></div>' +
      '<div class="field"><label>Планируемый бюджет, ₽</label><input id="evBudget" inputmode="decimal" value="' +
      (event && event.planned_budget != null ? (event.planned_budget / 100) : '') + '" /></div>' +
      '<div class="field"><label>Повтор</label><select id="evRule">' +
      rules.map((r) => '<option value="' + r[0] + '"' + (event && event.recurrence_rule === r[0] ? ' selected' : '') + '>' + r[1] + '</option>').join('') + '</select></div>' +
      '<div class="field" id="evUntilField"><label>Повторять до</label><input id="evUntil" type="date" value="' + esc(event ? event.recurrence_until || '' : '') + '" /></div>' +
      '</details>' +
      '<div class="btn-row"><button class="btn" id="evSave">Сохранить</button>' +
      '<button class="btn btn--ghost" id="evCancel">Отмена</button></div>',
      () => {
        const ruleSelect = document.getElementById('evRule');
        const formDialog = document.getElementById('modal'), formGeneration = viewGen;
        const fields = Array.from(formDialog.querySelectorAll('input,select,textarea'));
        const initial = Object.fromEntries(fields.map(field => [field.id,field.value]));
        const draft = restored || {values:initial, fingerprint:'', submissionKey:null};
        const controls = formDialog.querySelector('.event-options');
        let saved = false;
        fields.forEach(field => {
          if (Object.prototype.hasOwnProperty.call(draft.values,field.id)) field.value = draft.values[field.id];
        });
        controls.open = Boolean(draft.expanded);
        const preserveDraft = () => {
          if (saved) return;
          draft.values = Object.fromEntries(fields.map(field => [field.id,field.value]));
          draft.expanded = controls.open;
          if (JSON.stringify(draft.values) === JSON.stringify(initial)) {
            if (eventDrafts.get(draftKey) === draft) eventDrafts.delete(draftKey);
          } else {
            eventDrafts.set(draftKey,draft);
          }
        };
        fields.forEach(field => { field.addEventListener('input',preserveDraft); field.addEventListener('change',preserveDraft); });
        controls.addEventListener('toggle',preserveDraft);
        modalCleanups.push(preserveDraft);
        const discardDraft = document.getElementById('evDiscardDraft');
        if (discardDraft) discardDraft.onclick = () => {
          saved = true;
          eventDrafts.delete(draftKey);
          closeModal(true);
          eventForm(event,prefillDate,back).catch(fail);
        };
        const untilField = document.getElementById('evUntilField');
        const syncUntilVisibility = () => { untilField.style.display = ruleSelect.value ? '' : 'none'; };
        syncUntilVisibility();
        ruleSelect.addEventListener('change', syncUntilVisibility);
        document.getElementById('evCancel').onclick = back;
        submitOnce(document.getElementById('evSave'), 'Сохраняю…', async () => {
          const title = document.getElementById('evTitle').value.trim();
          if (title.length < 2) { fieldError('evTitle','Введите название'); return; }
          const description = document.getElementById('evDescription').value.trim();
          if (!description) { fieldError('evDescription','Введите описание'); return; }
          const budgetField = document.getElementById('evBudget');
          const budgetRaw = budgetField.value.trim();
          let plannedBudget = null;
          try { if (budgetRaw) plannedBudget = parseRubles(budgetRaw, true); }
          catch (error) { controls.open = true; fieldError('evBudget',error.message); return; }
          budgetField.removeAttribute('aria-invalid');
          const total = parseHeadcount(document.getElementById('evTotal').value);
          if (total === undefined) return;
          const rule = document.getElementById('evRule').value;
          const responsible = document.getElementById('evResponsible').value;
          const evCellEl = document.getElementById('evCell');
          const payload = {
            title: title,
            date: document.getElementById('evDate').value,
            time: document.getElementById('evTime').value || null,
            location: document.getElementById('evLocation').value.trim() || null,
            description: description,
            responsible_member_id: responsible ? Number(responsible) : null,
            cell_id: evCellEl ? (evCellEl.value ? Number(evCellEl.value) : null) : undefined,
            status: document.getElementById('evStatus').value,
            planned_budget: plannedBudget,
            total_attendees: total,
            is_recurring: Boolean(rule),
            recurrence_rule: rule || null,
            recurrence_until: rule ? document.getElementById('evUntil').value || null : null,
          };
          try {
            const body = event ? payload : Object.assign({region_id:state.regionId},payload);
            const fingerprint = JSON.stringify(body);
            if (fingerprint !== draft.fingerprint) { draft.fingerprint = fingerprint; draft.submissionKey = idempotencyKey(); }
            const headers = {'Idempotency-Key':draft.submissionKey};
            preserveDraft();
            await saveEventChange(draftKey, event ? '/events/' + event.id : '/events',
              {method:event ? 'PATCH' : 'POST', headers, body}, discardDraft ? [...fields,discardDraft] : fields);
            saved = true;
            if (eventDrafts.get(draftKey) === draft) eventDrafts.delete(draftKey);
            if (!isCurrentDialog(formDialog) || formGeneration !== viewGen) {
              refreshEventListAfterClose(formGeneration);
              return;
            }
            closeModal();
            toast('Сохранено');
            if (['events','dashboard'].includes(state.tab)) renderTab();
          } catch (error) {
            if (isCurrentDialog(formDialog) && formGeneration === viewGen) fail(error, formDialog.querySelector('#evSave'));
          }
        });
      }, back);
  }

  // --- Документы ------------------------------------------------------------

  async function renderDocuments(gen) {
    if (needRegion(gen)) return;
    const data = await api('/documents?region_id=' + state.regionId);

    const rows = data.items.length ? data.items.map((doc) =>
      '<div class="row"><div class="row__main"><div class="row__title">' + esc(doc.title) + '</div>' +
      '<div class="row__sub">' + esc(doc.doc_type || 'Без типа') + ' · ' + Math.max(1, Math.round(doc.size_bytes / 1024)) + ' КБ' +
      (doc.event_title ? ' · ' + esc(doc.event_title) : '') +
      (doc.author_name ? ' · ' + esc(doc.author_name) : '') + '</div></div>' +
      '<div class="row__side"><button class="btn-icon" aria-label="Скачать документ" data-doc-download="' + doc.id + '" data-name="' + esc(doc.original_name) + '"><svg class="btn__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M5 16v4h14v-4"/></svg></button>' +
      (canEdit() ? '<button class="btn-icon" aria-label="Удалить документ «' + esc(doc.title) + '»" data-doc-delete="' + doc.id + '">' + tabIcon('trash') + '</button>' : '') +
      '</div></div>').join('') : '<div class="empty">Документов нет</div>';

    setView(
      (canEdit() ? '<button class="btn btn--block" id="uploadDoc">' + tabIcon('upload') + '<span>Загрузить документ</span></button>' : '') +
      '<div class="card">' + rows + '</div>'
    , gen);

    on('[data-doc-download]', 'click', (event) => {
      const id = event.currentTarget.dataset.docDownload;
      download('/documents/' + id + '/download', event.currentTarget.dataset.name).catch(fail);
    });
    if (canEdit()) {
      document.getElementById('uploadDoc').onclick = () => uploadModal().catch(fail);
      on('[data-doc-delete]', 'click', (event) => {
        const id = event.currentTarget.dataset.docDelete;
        confirmAction({title:'Удалить документ?', body:'Документ будет удалён из раздела.', confirmLabel:'Удалить документ'}, async () => {
          const checkpoint = pendingUiCheckpoint();
          try {
            await api('/documents/' + id, { method: 'DELETE' });
            if (isUiCheckpointCurrent(checkpoint)) startRender(renderDocuments);
          } catch (error) { fail(error); }
        });
      });
    }
  }

  async function uploadModal() {
    const checkpoint = pendingUiCheckpoint();
    const events = await api('/events?region_id=' + state.regionId + '&scope=all');
    if (!isUiCheckpointCurrent(checkpoint)) return;
    modal('Загрузка документа',
      '<div class="field"><label>Название</label><input id="docTitle" /></div>' +
      '<div class="field"><label>Тип</label><select id="docType">' +
      state.me.dictionaries.document_types.map((t) => '<option>' + esc(t) + '</option>').join('') + '</select></div>' +
      '<div class="field"><label>Мероприятие (необязательно)</label><select id="docEvent"><option value="">—</option>' +
      events.items.map((e) => '<option value="' + e.id + '">' + esc(e.title) + ' · ' + dateShort(e.date) + '</option>').join('') +
      '</select></div>' +
      '<div class="field"><label>Файл</label><input id="docFile" type="file" /></div>' +
      '<div class="btn-row"><button class="btn" id="docSave">Загрузить</button>' +
      '<button class="btn btn--ghost" id="docClose">Отмена</button></div>',
      () => {
        const formDialog = document.getElementById('modal'), formGeneration = viewGen;
        document.getElementById('docClose').onclick = closeModal;
        submitOnce(document.getElementById('docSave'), 'Загружаю…', async () => {
          const fileInput = document.getElementById('docFile');
          if (!fileInput.files.length) { fieldError('docFile','Выберите файл'); return; }
          const form = new FormData();
          form.append('region_id', state.regionId);
          form.append('title', document.getElementById('docTitle').value.trim() || fileInput.files[0].name);
          form.append('doc_type', document.getElementById('docType').value);
          const eventId = document.getElementById('docEvent').value;
          if (eventId) form.append('event_id', eventId);
          form.append('file', fileInput.files[0]);
          try {
            await api('/documents', { method: 'POST', body: form });
            toast('Загружено');
            if (!isCurrentDialog(formDialog)) return;
            closeModal();
            if (formGeneration === viewGen && state.tab === 'documents') startRender(renderDocuments);
          } catch (error) { fail(error); }
        });
      });
  }

  // --- Вузовские ячейки -------------------------------------------------------

  async function renderCells(gen) {
    if (needRegion(gen)) return;
    const data = await api('/cells?region_id=' + state.regionId);

    // Раньше руководитель, счётчик состава и ближайшее мероприятие слипались
    // в одну серую строку через «·» — взгляду не за что зацепиться. Бюджета
    // тут больше нет вовсе: денег на ячейки не расписывают.
    const rows = data.items.length ? data.items.map((cell) =>
      '<button type="button" class="card cell" data-cell="' + cell.id + '">' +
      '<span class="cell__head"><span class="cell__name">' + esc(cell.name) + '</span>' +
      '<span class="row__chev">›</span></span>' +

      '<span class="cell__line">' +
      '<span class="cell__chip' + (cell.leader_name ? '' : ' cell__chip--empty') + '">' +
      esc(cell.leader_name ? cell.leader_name.trim()[0].toUpperCase() : '—') + '</span>' +
      '<span class="' + (cell.leader_name ? '' : 'row__sub') + '">' +
      esc(cell.leader_name || 'Руководитель не назначен') + '</span></span>' +
      '<span class="cell__line row__sub">' + esc(cellStatusLabel(cell.formation_status)) + '</span>' +

      '<span class="cell__line row__sub">' + iconPeople() + declChelovek(cell.members_total) + ' в составе</span>' +

      (cell.next_event
        ? '<span class="cell__line row__sub">' + iconCalendar() +
          esc(cell.next_event.title) + ' — ' + dateRu(cell.next_event.date) + '</span>'
        : '') +
      '</button>').join('') : '<div class="empty">Вузовских ячеек в этом отделении нет</div>';

    setView('<div class="btn-row"><button class="btn btn--ghost" id="cellsReport">' + tabIcon('download') + 'Скачать отчёт</button></div>' + rows, gen);
    document.getElementById('cellsReport').onclick = () => openContextReport({kind:'cells', region:String(state.regionId), cell:'', mode:'list'});

    on('[data-cell]', 'click', (event) => {
      cellDetail(Number(event.currentTarget.dataset.cell)).catch(fail);
    });
    if (returnToCell && returnToCell.scope === screenScopeKey()) {
      const target = returnToCell;
      returnToCell = null;
      if (data.items.some(item => item.id === target.id)) await cellDetail(target.id, target.tab);
    }
  }

  const cellStatuses = {registered:'Зарегистрированная ячейка', administration_support:'Поддержка администрации', forming:'В процессе формирования'};
  function cellStatusLabel(value) { return cellStatuses[value] || 'Статус не указан'; }

  function iconPeople() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" class="cell__icon">' +
      '<circle cx="9" cy="8" r="3.2"></circle><path d="M3 20a6 6 0 0 1 12 0M16 5.2a3.2 3.2 0 0 1 0 5.6M18 20a6 6 0 0 0-3-5.2"></path></svg>';
  }

  function iconCalendar() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" class="cell__icon">' +
      '<rect x="3" y="5" width="18" height="16" rx="2"></rect><path d="M3 10h18M8 3v4M16 3v4"></path></svg>';
  }

  function declChelovek(n) {
    const tail = n % 100 >= 11 && n % 100 <= 14 ? 0 : n % 10;
    return n + (tail === 1 ? ' человек' : (tail >= 2 && tail <= 4 ? ' человека' : ' человек'));
  }

  // Обзор, состав, мероприятия и правка лежали в одном окне подряд — на
  // телефоне это бесконечная прокрутка внутри шторки, где не найти нужное.
  // Теперь вкладки, а правка спрятана за кнопку: её открывают редко, а места
  // она занимала больше всего.
  async function cellDetail(cellId, initialTab = 'members') {
    const checkpoint = pendingUiCheckpoint();
    const cell = await api('/cells/' + cellId);
    if (!isUiCheckpointCurrent(checkpoint)) return;
    const editable = canEdit();
    // Назначение руководителя ячейки — только настоящему руководителю
    // отделения (и superuser), не руководителю самой ячейки, даже если тому
    // формально можно править название (см. api/routers/cells.py).
    const canAssignCellLeader = state.me.role === 'leader' || state.me.role === 'superuser';
    let tab = initialTab;
    let editing = false;

    const head = () =>
      '<div class="card duty">' +
      '<span class="duty__icon">' + iconLeader() + '</span>' +
      '<span class="duty__body"><span class="duty__label">Руководитель ячейки</span>' +
      '<span class="duty__name' + (cell.leader_name ? '' : ' duty__name--empty') + '">' +
      esc(cell.leader_name || 'не назначен') + '</span></span>' +
      (canAssignCellLeader
        ? '<span class="duty__acts">' +
          '<button type="button" class="duty__act' + (cell.leader_name ? '' : ' duty__act--go') +
          '" id="cellAssignLeader">' + (cell.leader_name ? 'Сменить' : 'Назначить') + '</button>' +
          // Снять, а не только сменить: если человек выпустился, а заменить его
          // некем, ячейка оставалась с бывшим во главе навсегда.
          (cell.leader_name
            ? '<button type="button" class="duty__act duty__act--drop" id="cellDropLeader">Снять</button>'
            : '') +
          '</span>'
        : '') +
      '</div>';

    // Три раздела, и все три — то, ради чего ячейку открывают. «Обзора» не
    // стало: он пересказывал название окна (вуз, от которого ячейка и
    // произошла) и считал мероприятия, список которых лежит рядом.
    const tabsHtml = () =>
      '<div class="chips cell__tabs">' +
      [['members', 'Состав · ' + cell.members_total], ['events', 'Мероприятия'], ['links', 'Соцсети']]
        .map(([id, label]) =>
          '<button type="button" class="chip' + (tab === id ? ' chip--active' : '') + '" data-ctab="' + id + '">' +
          esc(label) + '</button>').join('') +
      '</div>';

    // Ссылку правят прямо в её строке. Отдельной «Правки ячейки» больше нет:
    // она заводила целый экран ради одного поля — название ячейке даёт вуз,
    // а состав и мероприятия собираются сами.
    const linksHtml = () =>
      '<div class="card card--rows">' +
      '<div class="row"><div class="row__main"><div class="row__title">ВКонтакте</div>' +
      '<div class="row__sub">' + (cell.vk_url ? esc(cell.vk_url) : 'страница не указана') + '</div></div>' +
      '<div class="row__side link-acts">' +
      (cell.vk_url
        ? '<a class="btn btn--ghost" href="' + esc(cell.vk_url) + '" target="_blank" rel="noopener">Открыть</a>'
        : '') +
      (editable
        ? '<button type="button" class="duty__act" id="cellVkEdit">' +
          (cell.vk_url ? 'Изменить' : 'Указать') + '</button>'
        : '') +
      '</div></div></div>';

    const vkForm = () =>
      '<div class="field"><label>Страница ВКонтакте</label>' +
      '<input id="cellVk" placeholder="https://vk.com/…" value="' + esc(cell.vk_url || '') + '" /></div>' +
      '<div class="btn-row"><button class="btn" id="cellSave">Сохранить</button>' +
      '<button class="btn btn--ghost" id="cellEditBack">Отмена</button></div>';

    const membersHtml = () => cell.members.length
      ? '<div class="card card--rows">' + cell.members.map((m) =>
          '<div class="row"><div class="row__main"><div class="row__title">' + esc(m.full_name) + '</div>' +
          (m.status_label ? '<div class="row__sub">' + esc(m.status_label) + '</div>' : '') +
          '</div></div>').join('') + '</div>'
      : '<div class="empty">Состав пуст</div>';

    const eventsHtml = () => cell.events.length
      ? '<div class="card card--rows">' + cell.events.map((e) =>
          '<div class="row"><div class="row__main"><div class="row__title">' + esc(e.title) + '</div>' +
          '<div class="row__sub">' + dateRu(e.date) + (e.time ? ', ' + e.time : '') + '</div></div></div>').join('') +
        '</div>'
      : '<div class="empty">Мероприятий нет</div>';

    const draw = () => {
      const body = document.getElementById('cellBody');
      if (!body) return;
      body.innerHTML = head() + '<div class="field"><label for="cellFormationStatus">Статус ячейки</label>' +
        (editable && state.me.role !== 'cell_leader' ? '<select id="cellFormationStatus"><option value="">Не указан</option>' + Object.entries(cellStatuses).map(([id,label]) => '<option value="' + id + '"' + (cell.formation_status === id ? ' selected' : '') + '>' + esc(label) + '</option>').join('') + '</select>' : '<p>' + esc(cellStatusLabel(cell.formation_status)) + '</p>') + '</div>' + tabsHtml() +
        (tab === 'members' ? membersHtml()
          : tab === 'events' ? eventsHtml()
            : editing ? vkForm() : linksHtml());
      wire();
    };

    const wire = () => {
      const exportButton = document.getElementById('cellReport');
      if (exportButton) exportButton.onclick = () => {
        closeModal(true);
        openContextReport({kind:'cells', region:String(state.regionId), cell:String(cellId), mode:'all'}, {id:cellId, tab});
      };
      on('[data-ctab]', 'click', (event) => { tab = event.currentTarget.dataset.ctab; editing = false; draw(); });

      const statusInput = document.getElementById('cellFormationStatus');
      if (statusInput) statusInput.onchange = async () => {
        const before = cell.formation_status; statusInput.disabled = true;
        try { await api('/cells/' + cellId, {method:'PATCH',body:{formation_status:statusInput.value || null}}); cell.formation_status = statusInput.value || null; toast('Статус сохранён'); }
        catch(error) { statusInput.value = before || ''; fail(error); }
        finally { statusInput.disabled = false; }
      };
      const editLink = document.getElementById('cellVkEdit');
      if (editLink) editLink.onclick = () => { editing = true; draw(); };

      const back = document.getElementById('cellEditBack');
      if (back) back.onclick = () => { editing = false; draw(); };

      // Без раннего выхода: шапка с должностью рисуется и в режиме правки,
      // и её кнопкам тоже нужны обработчики.
      const save = document.getElementById('cellSave');
      if (save) submitOnce(save, 'Сохраняю…', async () => {
        const url = document.getElementById('cellVk').value.trim() || null;
        try {
          await api('/cells/' + cellId, { method: 'PATCH', body: { vk_url: url } });
          cell.vk_url = url;
          editing = false;
          toast('Сохранено');
          draw();
          startRender(renderCells);
        } catch (error) { fail(error); }
      });
      const assign = document.getElementById('cellAssignLeader');
      // Руководителя ячейки берём из её же состава, а не ищем по всему
      // отделению: человек из другого вуза руководить этой ячейкой не может,
      // а поиск по фамилии позволял его выбрать и упереться в отказ сервера.
      if (assign) assign.onclick = () => cellLeaderPicker(cell, () => {
        closeModal();
        startRender(renderCells);
      });

      const drop = document.getElementById('cellDropLeader');
      if (drop) drop.onclick = () => confirmAction({
        title: 'Снять руководителя?',
        body: cell.leader_name + ' — ячейка «' + cell.name + '» останется без руководителя.',
        confirmLabel: 'Снять',
      }, async () => {
        try {
          await api('/cells/' + cellId + '/leader', { method: 'DELETE' });
          toast('Руководитель снят');
          closeModal();
          startRender(renderCells);
        } catch (error) { fail(error); }
      });
    };

    modal(cell.name, '<div id="cellBody" class="stack"></div><div class="btn-row"><button class="btn btn--ghost" id="cellReport">' +
      tabIcon('download') + 'Скачать отчёт</button></div>', draw);
  }

  // Состав ячейки — готовый и короткий список: выбирать не из кого, кроме
  // тех, кто в этом вузе. Поэтому не поиск по фамилии, а перечень.
  function cellLeaderPicker(cell, onDone) {
    const people = (cell.members || []).filter((m) => m.full_name !== cell.leader_name);
    modal('Руководитель ячейки',
      '<div class="row__sub">' + esc(cell.name) + '</div>' +
      (people.length
        ? '<div class="card card--rows">' + people.map((m) =>
            // Кто без аккаунта — строкой видно и нажать нельзя: назначение это
            // повышение существующего аккаунта, а не создание нового. Раньше
            // отказ приходил уже после нажатия, и было непонятно, при чём тут
            // выбранный человек.
            '<button type="button" class="row' + (m.has_account ? ' row--clickable' : ' row--off') + '"' +
            (m.has_account ? ' data-cell-leader="' + m.id + '"' : ' disabled') + '>' +
            '<span class="row__main"><span class="row__title">' + esc(m.full_name) + '</span>' +
            '<span class="row__sub">' +
            (m.has_account
              ? esc(m.status_label || '')
              : 'ещё не зарегистрировался — назначить нельзя') +
            '</span></span></button>').join('') + '</div>'
        // Пустой состав — не «никого не нашлось», а «сначала заведите людей».
        : '<div class="empty">В составе ячейки пока никого нет. Человек попадает сюда, когда ему вписывают этот вуз.</div>') +
      '<div class="btn-row"><button class="btn btn--ghost" id="cellLeaderCancel">Отмена</button></div>',
      () => {
        document.getElementById('cellLeaderCancel').onclick = closeModal;
        on('[data-cell-leader]', 'click', async (event) => {
          const memberId = Number(event.currentTarget.dataset.cellLeader);
          try {
            await api('/cells/' + cell.id + '/leader', { method: 'POST', body: { member_id: memberId } });
            toast('Руководитель ячейки назначен');
            onDone();
          } catch (error) { fail(error); }
        });
      });
  }

  // Из какого кабинета смотрят «Задачи». В личном это почтовый ящик: работу
  // там получают, а не раздают. Сервер решает то же самое сам
  // (api/routers/tasks.py), это лишь говорит ему, откуда пришли.
  function syncDateInputs(textId, calendarId) {
    const text = document.getElementById(textId), calendar = document.getElementById(calendarId);
    calendar.addEventListener('change', () => { text.value = isoToRuDate(calendar.value); });
    text.addEventListener('input', () => { calendar.value = ruDateToIso(text.value.trim()) || ''; });
  }

  function tasksScope() {
    return state.cabinetMode === 'personal' ? 'personal=true' : 'cabinet=management';
  }

  async function renderTasks(gen) {
    const personal = state.cabinetMode === 'personal';
    const context = [state.me.id, state.cabinetMode, state.cabinetMode === 'region' ? state.regionId : 'all'].join(':');
    const preferences = state.tasksViews[context] || (state.tasksViews[context] = {
      box: personal || !state.me.has_personal_cabinet ? 'inbox' : 'outbox', status: 'active', query: '',
    });
    // Restore a box only when entering another account/cabinet/region. A local
    // rerender must retain the user's choice and taskForm's explicit outbox.
    if (state.tasksContext !== context) {
      state.tasksContext = context;
      state.tasksBox = preferences.box;
    }
    if (state.tasksRequestedBox) {
      state.tasksBox = state.tasksRequestedBox;
      state.tasksRequestedBox = null;
    }
    if (personal) state.tasksBox = 'inbox';
    let box = state.tasksBox;
    let data = await api('/tasks?box=' + box + '&' + tasksScope());
    if (gen !== viewGen) throw STALE_RENDER;
    if (!personal && !data.has_inbox && box === 'inbox') {
      state.tasksBox = box = 'outbox';
      data = await api('/tasks?box=outbox&' + tasksScope());
      if (gen !== viewGen) throw STALE_RENDER;
    }
    preferences.box = box;
    const linkedRecord = state.pendingTaskLink;
    if (linkedRecord && linkedRecord.box === box && !linkedRecord.displayOnly &&
        !data.items.some(task => String(task.id) === String(linkedRecord.item.id))) data.items.unshift(linkedRecord.item);
    const isActive = task => task.status !== 'done' && task.status !== 'cancelled';
    const activeCount = data.items.filter(isActive).length;
    const shownItems = (status = preferences.status) => {
      const query = preferences.query.trim().toLocaleLowerCase('ru').replace(/ё/g,'е');
      return data.items.filter(task => (status === 'all' || isActive(task)) &&
        (!query || [task.title, task.text, task.from_name, task.to_name].filter(Boolean).join(' ').toLocaleLowerCase('ru').replace(/ё/g,'е').includes(query)));
    };
    async function acknowledgeList() {
      if (state.me.impersonated_by) return;
      const unseen = data.items.filter(task => task.is_new_arrival)
        .map(task => ({id:String(task.id), submitted_at:task.submitted_at || null})).concat(data.older_arrivals || []);
      if (!unseen.length) return;
      try {
        for (let index = 0; index < unseen.length; index += 400) {
          await api('/tasks/visit', {method:'POST', body:{box, items:unseen.slice(index, index + 400)}});
        }
        await refreshMe();
      } catch (error) {
        if (gen === viewGen) fail(error);
      }
    }

    setView('<div class="tasks-layout">' +
      '<div class="tasks-toolbar">' +
      (data.can_assign && data.has_inbox ? '<div class="chips tasks-boxes" aria-label="Ящик задач">' +
        '<button class="chip' + (box === 'inbox' ? ' chip--active' : '') + '" data-box="inbox" aria-pressed="' + (box === 'inbox') + '">Мне</button>' +
        '<button class="chip' + (box === 'outbox' ? ' chip--active' : '') + '" data-box="outbox" aria-pressed="' + (box === 'outbox') + '">Я поручил</button></div>' :
        (!personal && box === 'outbox' ? '<span class="tasks-context">Поручения</span>' : '')) +
      (data.can_assign ? '<button type="button" class="btn tasks-create" id="addTask" aria-label="Поставить задачу">' + tabIcon('plus') + '<span>Создать</span></button>' : '') + '</div>' +
      '<div class="field tasks-search"><label class="sr-only" for="taskSearch">Поиск задач</label><input id="taskSearch" type="search" maxlength="128" placeholder="Поиск задач" value="' + esc(preferences.query) + '" autocomplete="off"></div>' +
      '<div class="chips tasks-filters" aria-label="Статус задач"><button class="chip' + (preferences.status === 'active' ? ' chip--active' : '') + '" data-task-filter="active" aria-pressed="' + (preferences.status === 'active') + '">Активные <span class="tasks-segment-count">' + activeCount + '</span></button>' +
      '<button class="chip' + (preferences.status === 'all' ? ' chip--active' : '') + '" data-task-filter="all" aria-pressed="' + (preferences.status === 'all') + '">Все <span class="tasks-segment-count">' + data.items.length + '</span></button></div>' +
      '<div class="card card--rows task-list" id="taskList" aria-label="Список задач"></div>' +
      '<button type="button" id="taskOlder" class="btn btn--ghost btn--block" hidden>Показать ещё</button></div>', gen);
    const olderButton = document.getElementById('taskOlder');
    olderButton.onclick = async () => {
      olderButton.disabled = true;
      const query = preferences.query;
      try {
        do {
          const page = await api('/tasks?box=' + box + '&' + tasksScope() + '&' + new URLSearchParams(data.next_page));
          if (gen !== viewGen) return;
          data.items.push(...page.items);
          data.next_page = page.next_page;
        } while (data.next_page && query.trim() && preferences.query === query && !shownItems('all').length);
        if (query.trim() && preferences.query === query && !shownItems().length && shownItems('all').length) selectStatus('all');
        else paintList();
      } catch (error) { if (gen === viewGen) fail(error); }
      finally { olderButton.disabled = false; }
    };

    function paintList() {
      if (gen !== viewGen) return;
      const items = shownItems();
      olderButton.hidden = !data.next_page;
      olderButton.textContent = preferences.query.trim() ? 'Искать в предыдущих задачах' : 'Показать ещё';
      const counts = view().querySelectorAll('.tasks-segment-count');
      counts[0].textContent = data.next_page ? '' : data.items.filter(isActive).length;
      counts[1].textContent = data.items.length + (data.next_page ? '+' : '');
      const list = document.getElementById('taskList');
      const rows = items.map(task => '<button type="button" class="row row--clickable" data-task="' + esc(String(task.id)) + '">' +
        '<div class="row__main"><div class="row__title">' + (task.is_unread ? '<span class="task-unread" role="img" aria-label="Новая задача"></span>' : '') + esc(task.title) + '</div>' +
        '<div class="row__sub">' + esc(task.kind === 'event' ? task.from_name || 'Мероприятие' :
          (box === 'inbox' ? 'от ' + (task.from_name || '') : 'кому: ' + (task.to_name || ''))) +
        (task.deadline ? ' · <span class="nowrap">до ' + dateNum(task.deadline) + '</span>' : '') + '</div></div>' +
        '<div class="row__side row__side--tight"><span class="badge badge--' + esc(task.effective_status) + '">' + esc(task.status_label) + '</span></div></button>').join('');
      list.innerHTML = rows || '<div class="empty task-empty"><h2>' +
        (preferences.query.trim() ? 'Ничего не найдено' : data.items.length && preferences.status === 'active' ? 'Нет активных задач' : 'Задач пока нет') + '</h2>' +
        (preferences.query.trim() && preferences.status === 'active' && shownItems('all').length
          ? '<button class="btn btn--ghost btn--small" id="taskShowAll">Искать во всех задачах</button>'
          : preferences.query.trim() ? '<button class="btn btn--ghost btn--small" id="taskResetSearch">Сбросить поиск</button>' :
          data.items.length && preferences.status === 'active' ? '<button class="btn btn--ghost btn--small" id="taskShowAll">Показать все</button>' : '') + '</div>';
      on('[data-task]', 'click', async event => {
        const task = data.items.find(item => String(item.id) === event.currentTarget.dataset.task);
        if (!task) return;
        taskCard(task);
        if (!task.is_unread || state.me.impersonated_by) return;
        try {
          await api('/tasks/seen', {method:'POST', body:{box, items:[{id:String(task.id), submitted_at:task.submitted_at || null}]}});
          task.is_unread = false;
          if (gen === viewGen) paintList();
        } catch (error) { if (gen === viewGen) fail(error); }
      }, list);
      const reset = document.getElementById('taskResetSearch');
      if (reset) reset.onclick = () => { preferences.query = ''; document.getElementById('taskSearch').value = ''; paintList(); document.getElementById('taskSearch').focus(); };
      const all = document.getElementById('taskShowAll');
      if (all) all.onclick = () => selectStatus('all');
      return items;
    }
    function selectStatus(status) {
      preferences.status = status;
      document.querySelectorAll('[data-task-filter]').forEach(button => {
        const selected = button.dataset.taskFilter === status;
        button.classList.toggle('chip--active', selected); button.setAttribute('aria-pressed', String(selected));
      });
      paintList();
    }
    on('[data-box]', 'click', event => { state.tasksBox = event.currentTarget.dataset.box; preferences.box = state.tasksBox; startRender(renderTasks); });
    on('[data-task-filter]', 'click', event => selectStatus(event.currentTarget.dataset.taskFilter));
    // Filtering a loaded list never issues a request or replaces the input.
    document.getElementById('taskSearch').oninput = event => { preferences.query = event.target.value; paintList(); };
    const add = document.getElementById('addTask');
    if (add) add.onclick = () => taskForm().catch(fail);
    const linked = state.pendingTaskLink;
    if (linked && linked.box === box) {
      state.pendingTaskLink = null;
      preferences.status = 'all'; preferences.query = '';
      document.getElementById('taskSearch').value = '';
      selectStatus('all');
      taskCard(linked.item);
      if (linked.item.is_unread && !state.me.impersonated_by) {
        try {
          await api('/tasks/seen', {method:'POST', body:{box:linked.originalBox || box, items:[{id:String(linked.item.id), submitted_at:linked.item.submitted_at || null}]}});
          linked.item.is_unread = false;
        } catch (error) { if (gen === viewGen) fail(error); }
      }
    }
    paintList();
    await acknowledgeList();
  }

  function taskCard(task, back = closeModal) {
    const isEvent = task.kind === 'event';
    const isAssignee = isEvent || task.to_user_id === state.me.id;
    const isAuthor = !isEvent && task.from_user_id === state.me.id;
    const open = task.status === 'new' || task.status === 'in_progress';

    const actions = [];
    if (isEvent) {
      // Те же три состояния, что и у обычной задачи: человек берётся, потом
      // отчитывается. Ошибочное нажатие исправляет он же — иначе снова
      // оказывался бы ни при чём.
      if (task.status === 'planned') actions.push(['in_progress', 'Взять в работу', 'btn']);
      if (task.status !== 'done') actions.push(['done', 'Выполнена', 'btn']);
      if (task.status === 'done') actions.push(['planned', 'Вернуть', 'btn btn--ghost']);
    } else {
      if (isAssignee && task.status === 'new') actions.push(['in_progress', 'Взять в работу', 'btn']);
      if (isAssignee && open) actions.push(['review', 'Отправить на проверку', 'btn']);
      if (isAuthor && task.status === 'review') {
        actions.push(['done', 'Одобрить выполнение', 'btn']);
        actions.push(['in_progress', 'Вернуть в работу', 'btn btn--ghost']);
      }
      // Снятая задача исчезает, а не оседает строкой «Отменена» в чужом ящике.
      if (isAuthor && task.status !== 'done') actions.push(['delete', 'Снять задачу', 'btn btn--danger']);
    }

    modal(task.title,
      '<div class="card">' +
      '<div class="row"><div class="row__main">Статус</div><div class="row__side row__side--tight"><span class="badge badge--' +
      task.effective_status + '">' + esc(task.status_label) + '</span></div></div>' +
      '<div class="row"><div class="row__main">' + (isEvent ? 'Мероприятие' : 'Постановщик') + '</div>' +
      '<div class="row__side">' + esc(task.from_name || '—') + '</div></div>' +
      (isEvent ? '' :
        '<div class="row"><div class="row__main">Исполнитель</div><div class="row__side">' + esc(task.to_name || '—') + '</div></div>') +
      (task.deadline ? '<div class="row"><div class="row__main">Срок</div><div class="row__side">' + dateRu(task.deadline) + '</div></div>' : '') +
      '</div>' +
      (task.text ? '<div class="card">' + esc(task.text) + '</div>' : '') +
      '<div class="btn-row">' +
      actions.map((a) => '<button class="' + a[2] + '" data-status="' + a[0] + '">' + a[1] + '</button>').join('') +
      '<button class="btn btn--ghost" id="taskClose">Закрыть</button></div>',
      () => {
        document.getElementById('taskClose').onclick = back;
        on('[data-status]', 'click', async (event) => {
          const action = event.currentTarget.dataset.status;
          const originDialog = event.currentTarget.closest('.modal');
          const actionGeneration = viewGen;
          // Снятие — не статус, а удаление: спрашиваем, потому что вернуть
          // задачу будет нечем, её больше нет.
          if (action === 'delete') {
            confirmAction({
              title: 'Снять задачу?',
              body: 'Задача «' + task.title + '» исчезнет и у исполнителя тоже.',
              note: 'Вернуть её будет нельзя — поставьте заново.',
              confirmLabel: 'Снять',
            }, async () => {
              try {
                await api('/tasks/' + task.id, { method: 'DELETE' });
                toast('Задача снята');
                await refreshMe();
                if (actionGeneration === viewGen && state.tab === 'tasks') startRender(renderTasks);
              } catch (error) { fail(error); }
            });
            return;
          }
          try {
            const path = isEvent
              ? '/tasks/event/' + String(task.id).replace('event-', '') + '/status'
              : '/tasks/' + task.id + '/status';
            await api(path, { method: 'POST', body: { status: action } });
            if (actionGeneration !== viewGen) return;
            if (isCurrentDialog(originDialog)) closeModal();
            await refreshMe();
            const refreshList = () => {
              if (actionGeneration === viewGen && state.tab === 'tasks') startRender(renderTasks);
            };
            const currentDialog = document.getElementById('modal');
            if (isCurrentDialog(currentDialog)) onModalClose(refreshList);
            else refreshList();
          } catch (error) { if (isCurrentDialog(originDialog)) fail(error); }
        });
      }, back, {directional:true});
  }

  // Keep an unconfirmed submission in this cabinet until the server confirms
  // it or its author discards it. Closing the sheet doesn't cancel a request.
  const taskSubmissions = new Map();
  async function taskForm(assigneeId, signal) {
    const checkpoint = pendingUiCheckpoint();
    const scope = screenScopeKey(), draftKey = [scope, assigneeId || 'new'].join(':');
    const people = await api('/tasks/assignees?' + tasksScope(), {signal});
    if (signal?.aborted || !isUiCheckpointCurrent(checkpoint)) return;
    const previous = taskSubmissions.get(draftKey);
    if (previous?.sending) { toast('Задача ещё отправляется'); return; }
    if (!people.items.length) { toast('Нет доступных исполнителей'); return; }
    if (assigneeId && !people.items.some((p) => p.id === assigneeId)) {
      toast('Этому участнику сейчас нельзя назначить задачу'); return;
    }

    const initialRecipient = previous
      ? people.items.find(person => person.id === previous.payload.to_user_id)
      : people.items.find(person => person.id === assigneeId) || (people.items.length === 1 ? people.items[0] : null);
    const chooseRecipient = people.items.length > 1 || !initialRecipient;
    const recipientLabel = person => [person.full_name, person.role_label].filter(Boolean).join(' · ');
    const recipientValue = person => person ? esc(recipientLabel(person)) : 'Выберите исполнителя';
    modal('Новая задача',
      '<div id="taskRecovery"' + (previous ? '' : ' hidden') + '><p class="row__sub" role="status">Отправка не подтверждена. Проверьте, появилась ли задача.</p>' +
      '<button class="btn btn--ghost" type="button" id="taskCheckOutbox">Проверить поставленные</button></div>' +
      '<div class="field"><label id="tAssigneeLabel" for="tAssignee">Исполнитель</label>' +
      '<button type="button" class="recipient-choice" id="tAssignee" aria-labelledby="tAssigneeLabel recipientValue" value="' + (initialRecipient?.id || '') + '"' +
      (chooseRecipient ? ' aria-controls="recipientPicker" aria-expanded="false"' : ' disabled') + '>' +
      '<span id="recipientValue">' + recipientValue(initialRecipient) + '</span>' + (chooseRecipient ? tabIcon('chevron') : '') + '</button>' +
      '<div id="recipientPicker" hidden>' + (people.items.length > 8
        ? '<input type="search" id="tAssigneeSearch" aria-label="Поиск по имени или роли" placeholder="Поиск по имени или роли" autocomplete="off">' : '') +
      '<div id="recipientList" class="recipient-list"></div></div></div>' +
      '<div class="field"><label>Название</label><input id="tTitle" maxlength="255" /></div>' +
      '<div class="field"><label>Описание</label><textarea id="tText" maxlength="3000"></textarea></div>' +
      '<div class="field"><label for="tDeadline">Срок (необязательно)</label><div class="date-choice">' +
      '<input id="tDeadline" placeholder="ДД.ММ.ГГГГ" inputmode="numeric" />' +
      '<input id="tDeadlineCalendar" type="date" aria-label="Выбрать дату в календаре" /></div>' +
      '</div>' +
      '<div class="btn-row"><button class="btn" id="tSave">Поставить</button>' +
      '<button class="btn btn--ghost" id="tCancel">Отмена</button></div>',
      () => {
        const formDialog = document.getElementById('modal'), formGeneration = viewGen;
        const titleInput = formDialog.querySelector('#tTitle'), textInput = formDialog.querySelector('#tText');
        const dueInput = formDialog.querySelector('#tDeadline'), cancel = formDialog.querySelector('#tCancel');
        const recovery = formDialog.querySelector('#taskRecovery'), checkOutbox = recovery.querySelector('button');
        checkOutbox.onclick = async () => {
          const attempt = taskSubmissions.get(draftKey);
          if (!attempt || attempt.sending || checkOutbox.disabled) return;
          checkOutbox.disabled = true;
          try {
            const list = await api('/tasks?box=outbox&' + tasksScope());
            if (!isCurrentDialog(formDialog) || attempt !== taskSubmissions.get(draftKey)) return;
            const match = list.items.find(item => item.kind !== 'event' && item.to_user_id === attempt.payload.to_user_id &&
              item.title === attempt.payload.title && (item.text || '') === (attempt.payload.text || '') &&
              (item.deadline || '') === (attempt.payload.deadline || ''));
            recovery.querySelector('[role="status"]').textContent = match
              ? 'Такая задача уже есть среди поставленных. Проверьте её перед повторной отправкой.'
              : 'Среди последних поставленных задач совпадений не найдено.';
          } catch (error) { if (isCurrentDialog(formDialog)) fail(error, checkOutbox); }
          finally { checkOutbox.disabled = false; }
        };
        applyDateMask(document.getElementById('tDeadline'));
        syncDateInputs('tDeadline', 'tDeadlineCalendar');
        if (previous) {
          titleInput.value = previous.title;
          textInput.value = previous.text;
          dueInput.value = previous.due;
          formDialog.querySelector('#tDeadlineCalendar').value = previous.payload.deadline || '';
        }
        const assignee = formDialog.querySelector('#tAssignee'), initialAssignee = assignee.value;
        protectDraft(formDialog, cancel, () => !taskSubmissions.get(draftKey)?.sending &&
          (taskSubmissions.has(draftKey) || assignee.value !== initialAssignee || [titleInput,textInput,dueInput].some(input => input.value)),
          'Закрыть черновик задачи?', () => taskSubmissions.delete(draftKey));
        if (chooseRecipient) {
          const picker = formDialog.querySelector('#recipientPicker'), list = formDialog.querySelector('#recipientList');
          const search = picker.querySelector('input'), backdrop = formDialog.closest('.modal-backdrop');
          const dismissForm = backdrop.requestDismiss;
          const normalize = value => value.toLocaleLowerCase('ru').replace(/ё/g, 'е');
          const names = people.items.map(person => normalize(recipientLabel(person)));
          function showMatches() {
            const words = normalize(search?.value || '').trim().split(/\s+/).filter(Boolean);
            const matches = people.items.filter((person, index) => words.every(word => names[index].includes(word)));
            list.innerHTML = matches.map(person => '<button type="button" class="recipient-option" data-recipient="' + person.id +
              '" aria-pressed="' + (String(person.id) === assignee.value) + '"><span>' + esc(person.full_name) + '</span>' +
              (person.role_label ? '<small>' + esc(person.role_label) + '</small>' : '') + '</button>').join('') ||
              '<p class="row__sub" role="status">Никого не найдено. Попробуйте другую часть имени.</p>';
            list.scrollTop = 0;
          }
          function togglePicker(open) {
            picker.hidden = !open;
            assignee.setAttribute('aria-expanded', String(open));
            if (!open) { assignee.focus({preventScroll:true}); return; }
            if (search) search.value = '';
            showMatches();
            (search || list.querySelector('[aria-pressed="true"]') || list.firstElementChild).focus();
          }
          assignee.onclick = () => togglePicker(picker.hidden);
          if (search) search.oninput = showMatches;
          list.onclick = event => {
            const option = event.target.closest('[data-recipient]');
            if (!option) return;
            const person = people.items.find(item => String(item.id) === option.dataset.recipient);
            assignee.value = String(person.id);
            formDialog.querySelector('#recipientValue').textContent = recipientLabel(person);
            assignee.dispatchEvent(new Event('change'));
            togglePicker(false);
          };
          backdrop.requestDismiss = () => picker.hidden ? dismissForm() : togglePicker(false);
          formDialog.querySelector('#tCancel').onclick = backdrop.requestDismiss;
        }
        submitOnce(document.getElementById('tSave'), 'Сохраняю…', async () => {
          if (!formDialog.querySelector('#recipientPicker').hidden) {
            fieldError('tAssignee', 'Завершите выбор исполнителя'); return;
          }
          if (!assignee.value) { fieldError('tAssignee','Выберите, кому поставить задачу'); return; }
          const title = titleInput.value.trim();
          if (title.length < 2) { fieldError('tTitle','Введите название задачи'); return; }
          // Срок необязателен, но если написан — то по-человечески.
          const deadlineRaw = dueInput.value.trim();
          const deadline = deadlineRaw ? ruDateToIso(deadlineRaw) : null;
          if (deadlineRaw && !deadline) { fieldError('tDeadline', /^\d{2}\.\d{2}\.\d{4}$/.test(deadlineRaw) ? 'Такой даты нет в календаре' : 'Введите дату полностью — ДД.ММ.ГГГГ'); return; }
          const payload = {to_user_id:Number(assignee.value), title, text:textInput.value.trim() || null, deadline};
          const fingerprint = JSON.stringify(payload), last = taskSubmissions.get(draftKey);
          const submission = {
            payload, fingerprint, key:last?.fingerprint === fingerprint ? last.key : idempotencyKey(),
            title:titleInput.value, text:textInput.value, due:dueInput.value, sending:true,
          };
          taskSubmissions.set(draftKey, submission);
          const locked = formDialog.querySelectorAll('.field :is(button,input,textarea):enabled');
          locked.forEach(input => { input.disabled = true; });
          cancel.textContent = 'Закрыть';
          try {
            await api('/tasks?' + tasksScope(), {
              method: 'POST', headers: {'Idempotency-Key':submission.key}, body: payload,
            });
            taskSubmissions.delete(draftKey);
            if (!isCurrentDialog(formDialog) || formGeneration !== viewGen) {
              if (scope === screenScopeKey() && state.tab === 'tasks' && !document.getElementById('modal')) startRender(renderTasks);
              return;
            }
            closeModal();
            toast('Задача поставлена');
            requestNavigation(() => {
              state.tab = 'tasks'; state.tasksBox = 'outbox'; state.tasksRequestedBox = 'outbox'; renderTabs();
              startRender(renderTasks, true);
            });
          } catch (error) {
            if (isCurrentDialog(formDialog)) {
              recovery.hidden = false;
              fail(error, formDialog.querySelector('#tSave'));
            }
          } finally {
            submission.sending = false;
            locked.forEach(input => { input.disabled = false; });
            cancel.textContent = 'Отмена';
          }
        });
      });
  }

  // --- Аналитика ------------------------------------------------------------

  async function renderAnalytics(gen) {
    const period = state.analyticsPeriod;
    const data = await api('/analytics/regions?period=' + period.kind + '&offset=' + period.offset);

    const head = '<tr><th>Регион</th><th class="num">Состав</th><th class="num">Новых</th><th class="num">Баланс</th>' +
      '<th class="num">Доходы</th><th class="num">Расходы</th><th class="num">Мероприятия<br><small>проведено / всего</small></th></tr>';
    const body = data.items.map((row) =>
      '<tr data-region="' + row.region_id + '"><th scope="row"><button type="button" class="analytics-region">' + esc(row.region) + '</button>' +
      '<div class="row__sub">' + esc(row.leader || '—') + '</div></th>' +
      '<td class="num">' + row.members_total + '</td>' +
      '<td class="num">' + row.new_members + '</td>' +
      '<td class="num">' + money(row.balance) + '</td>' +
      '<td class="num">' + money(row.income) + '</td>' +
      '<td class="num">' + money(row.expense) + '</td>' +
      '<td class="num">' + row.events_done + ' / ' + row.events_total + '</td></tr>').join('');

    setView(
      periodControls(period, 'an') +
      '<details class="inline-help"><summary>Как считаются новые участники</summary><p>Новых — действующие участники, у которых дата вступления корпорантом попадает в выбранный период. После одобрения анкеты и сохранения этой даты показатель обновляется. Создание аккаунта само по себе его не меняет.</p></details>' +
      '<div class="grid">' +
      '<div class="stat"><div class="stat__label">Регионов</div><div class="stat__value">' + data.items.length + '</div></div>' +
      '<div class="stat"><div class="stat__label">Всего людей</div><div class="stat__value">' + (data.totals.members || 0) + '</div></div>' +
      '<div class="stat"><div class="stat__label">Новых · ' + esc(data.period_label) + '</div><div class="stat__value">' + (data.totals.new_members || 0) + '</div></div>' +
      '<div class="stat"><div class="stat__label">Суммарный баланс</div><div class="stat__value">' + money(data.totals.balance || 0) + '</div></div>' +
      '<div class="stat"><div class="stat__label">Мероприятий · ' + esc(data.period_label) + '</div><div class="stat__value">' + (data.totals.events || 0) + '</div></div>' +
      '</div>' +
      '<div class="card"><div class="card__title">Сравнение регионов · ' + esc(data.period_label) + '</div>' +
      '<div class="table-scroll" role="region" aria-label="Сравнение регионов: таблица с горизонтальной прокруткой" tabindex="0"><table><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div></div>'
    , gen);

    bindPeriod(period, 'an', () => startRender(renderAnalytics));
    on('tr[data-region]', 'click', (event) => {
      switchCabinet('region:' + event.currentTarget.dataset.region, 'dashboard', true);
    });
  }

  // --- Отчёты ---------------------------------------------------------------

  const reportViews = new Map();
  let reportOrigin = null, returnToCell = null, returnToJournal = null, reportExpiryTimer = 0;

  function rememberReportOrigin(tab, cell = null, journal = null) {
    reportOrigin = {scope:screenScopeKey(), tab, cell, journal};
    returnToCell = null;
    returnToJournal = null;
  }
  function openContextReport(criteria, cell, journal) {
    requestNavigation(() => {
      rememberReportOrigin(state.tab, cell, journal);
      const scope = screenScopeKey();
      reportViews.set(scope, {...reportViews.get(scope), ...criteria});
      state.tab = 'reports'; renderTabs(); renderTab();
    });
  }
  function reportDestination() {
    const home = state.cabinetMode === 'own' ? 'analytics' : 'dashboard';
    const origin = reportOrigin?.scope === screenScopeKey() ? reportOrigin : null;
    if (origin?.tab === 'funding' && state.me.funding_enabled && !state.me.cell) return origin;
    return origin && tabsConfig().some(item => item.id === origin.tab) ? origin : {tab:home};
  }
  function backFromReport() {
    const destination = reportDestination(), scope = screenScopeKey();
    if (destination.cell) returnToCell = {...destination.cell, scope};
    if (destination.journal) returnToJournal = {...destination.journal, scope};
    reportOrigin = null;
    goSection(destination.tab);
  }

  // The OS picker handles selection. Mirror the current option on the button
  // so a long region name can wrap on a narrow screen before exporting.
  function wrapReportChoice(select, placeholder = 'Нет доступных регионов') {
    const shell = document.createElement('div');
    shell.className = 'report-choice';
    const value = document.createElement('span');
    value.className = 'report-choice__value';
    value.setAttribute('aria-hidden', 'true');
    select.before(shell);
    shell.append(select, value);
    return () => { value.textContent = select.selectedOptions[0]?.textContent || placeholder; };
  }

  async function renderReports(gen) {
    const scope = screenScopeKey(), saved = reportViews.get(scope) || {};
    const own = state.cabinetMode === 'own', cellOnly = Boolean(state.me.cell || state.me.role === 'cell_leader');
    const regions = (state.me.regions || []).filter(r => own || !cellOnly || r.id === state.regionId);
    const kinds = cellOnly ? [['finance','Доходы и расходы ячейки']] : [
      ['region','Полный отчёт по региону'], ['cells','Вузовские ячейки'], ['finance','Доходы и расходы'],
      ...(state.me.funding_enabled ? [['funding','Планы и выдачи']] : [])];
    const option = ([value,label]) => '<option value="' + esc(String(value)) + '">' + esc(label) + '</option>';
    const destination = reportDestination();
    const returnLabel = destination.cell ? 'К ячейке' : ({finance:'К операциям', cells:'К ячейкам', funding:'К планам и выдачам',
      analytics:'К аналитике', dashboard:'К сводке', regions:'К регионам'})[destination.tab] || 'Назад';
    setView('<header class="screen-heading"><h1>' + (cellOnly ? 'Отчёт по операциям' : 'Отчёты') + '</h1></header>' +
      '<button class="btn btn--small btn--ghost guide-back" id="reportBack">' + tabIcon('arrowLeft') + esc(returnLabel) + '</button>' +
      '<section class="card"><div class="field"><label for="rpKind">Что скачать</label><select id="rpKind" aria-describedby="rpHelp">' +
      kinds.map(option).join('') + '</select></div>' +
      '<div class="field" id="rpModeField" hidden><label for="rpMode">Содержание отчёта</label><select id="rpMode">' +
      [['list','Список ячеек'],['members','Численность и состав'],['finance','Финансы'],['all','Всё вместе']].map(option).join('') + '</select></div>' +
      '<div class="field"><label for="rpRegion">Регион</label><select id="rpRegion">' + regions.map(r => option([r.id,r.name])).join('') +
      (!cellOnly ? '<option value="all">Все доступные регионы</option>' : '') + '</select></div>' +
      '<div class="field" id="rpCellField" hidden><label for="rpCell">Ячейка</label><select id="rpCell"></select><div id="rpCellStatus" role="status"></div></div>' +
      '<div class="field" id="rpPeriodField"><label for="rpPeriod">Период</label><select id="rpPeriod">' +
      [['month','Текущий месяц'],['semester','Текущий семестр'],['year','Текущий год'],['all','За всё время']].map(option).join('') + '</select></div>' +
      '<div class="field" id="rpMonthField" hidden><label for="rpMonth">Месяц плана</label><input type="month" id="rpMonth" min="2000-01" max="2100-12" /></div>' +
      '<p id="rpHelp" class="row__sub"></p><div class="field"><span id="rpFormatLabel">Подготовить отчёт</span><div class="btn-row" role="group" aria-labelledby="rpFormatLabel"><button class="btn" id="rpXlsx">Excel</button>' +
      '<button class="btn btn--ghost" id="rpPdf">PDF</button></div></div><div id="rpResult" aria-live="polite"></div></section>', gen);
    document.getElementById('reportBack').onclick = backFromReport;
    const field = id => document.getElementById(id);
    const kind = field('rpKind'), mode = field('rpMode'), region = field('rpRegion'), cell = field('rpCell'),
      period = field('rpPeriod'), month = field('rpMonth'), buildButton = field('rpXlsx'), pdf = field('rpPdf'), result = field('rpResult');
    const current = () => gen === viewGen && result.isConnected && !result.closest('.page-ghost');
    function choose(select, value) {
      if (Array.from(select.options).some(o => o.value === String(value))) select.value = String(value);
    }
    choose(kind, saved.kind); choose(mode, saved.mode);
    choose(region, state.regionId); choose(region, saved.region);
    choose(period, saved.period || 'year');
    month.value = saved.month || todayIsoLocal().slice(0,7);
    let historicalPeriod = null;
    if (saved.offset && ['month','semester','year'].includes(saved.period)) {
      historicalPeriod = {kind:saved.period, offset:saved.offset, label:saved.periodLabel || 'Выбранный период (' + saved.offset + ')'};
      period.add(new Option(historicalPeriod.label, 'selected'), 0);
      period.value = 'selected';
    }
    const displayKind = wrapReportChoice(kind), displayRegion = wrapReportChoice(region), displayCell = wrapReportChoice(cell, 'Выберите ячейку');
    let desiredCell = saved.cell || '', cellStatus = '', cellRegion = null, cellRequest = 0, busy = false;
    const cellStatusBox = field('rpCellStatus');
    const filters = [kind, mode, region, cell, period, month];
    function criteria() {
      const historic = period.value === 'selected' && historicalPeriod;
      return {kind:kind.value, mode:mode.value, region:region.value, cell:desiredCell,
        period:historic ? historic.kind : period.value, offset:historic ? historic.offset : 0,
        periodLabel:historic ? historic.label : '', month:month.value};
    }
    function availability() {
      const needsCells = kind.value === 'cells' && region.value !== 'all';
      const pending = needsCells && cellStatus !== 'ready';
      filters.forEach(control => { control.disabled = busy; });
      cell.disabled = busy || cellStatus !== 'ready';
      buildButton.disabled = pdf.disabled = busy || !region.value || pending;
    }
    async function loadCells() {
      const rid = region.value, request = ++cellRequest;
      cellRegion = rid; cellStatus = 'loading'; cellStatusBox.textContent = 'Загрузка ячеек…';
      cell.replaceChildren(); displayCell(); availability();
      try {
        const data = await api('/cells?region_id=' + encodeURIComponent(rid));
        if (!current() || request !== cellRequest) return;
        cell.innerHTML = option(['','Все ячейки региона']) + data.items.map(item => option([item.id,item.name])).join('');
        cellStatus = 'ready'; cellStatusBox.replaceChildren();
        if (desiredCell && !data.items.some(item => String(item.id) === desiredCell)) {
          cell.add(new Option('Выберите доступную ячейку', '_missing'), 0); cell.value = '_missing';
          cellStatus = 'missing'; cellStatusBox.textContent = 'Прежняя ячейка больше недоступна.';
        } else choose(cell, desiredCell);
      } catch (error) {
        if (!current() || request !== cellRequest) return;
        cellStatus = 'error';
        cellStatusBox.innerHTML = '<p>Не удалось загрузить ячейки.</p><button class="btn btn--ghost" type="button">Повторить</button>';
        cellStatusBox.querySelector('button').onclick = loadCells;
      }
      displayCell(); availability();
      if (cellStatus === 'missing') cell.disabled = false;
    }
    function update(event) {
      clearTimeout(reportExpiryTimer);
      result.replaceChildren();
      const k = kind.value, all = region.querySelector('[value="all"]');
      if (all) {
        all.disabled = !(k === 'cells' && regions.length || k === 'funding' && own);
        all.hidden = all.disabled;
        all.textContent = k === 'funding' && state.me.funding_department_enabled ? 'Все доступные регионы и бюджет отдела' : 'Все доступные регионы';
        if (all.disabled && region.value === 'all') region.value = String(state.regionId || regions[0]?.id || '');
        if (!regions.length && !all.disabled) region.value = 'all';
      }
      if (event?.target === region) desiredCell = '';
      if (event?.target === cell) {
        desiredCell = cell.value;
        if (desiredCell !== '_missing') { cellStatus = 'ready'; cell.querySelector('[value="_missing"]')?.remove(); cellStatusBox.replaceChildren(); }
      }
      const singleRegionCells = k === 'cells' && region.value && region.value !== 'all';
      field('rpCellField').hidden = !singleRegionCells;
      field('rpModeField').hidden = k !== 'cells';
      field('rpPeriodField').hidden = ['cells','funding'].includes(k);
      field('rpMonthField').hidden = k !== 'funding';
      pdf.hidden = k !== 'region';
      buildButton.textContent = k === 'finance' ? 'CSV' : 'Excel';
      field('rpHelp').textContent = !region.value ? 'Для отчёта нужен доступ к региону.' : {
        region:'Состав, операции и посещаемость мероприятий.', cells:'Сведения о ячейках на сегодня.',
        finance:'Журнал операций за выбранный период.', funding:'План, выданные суммы и остаток за месяц.'}[k];
      if (!singleRegionCells) { ++cellRequest; cellRegion = null; cellStatus = ''; }
      else if (region.value !== cellRegion) void loadCells();
      reportViews.set(scope, criteria());
      displayKind(); displayRegion(); displayCell(); availability();
      if (cellStatus === 'missing') cell.disabled = false;
    }
    for (const filter of filters) filter.onchange = update;
    update();
    async function build(format) {
      if (busy || buildButton.disabled) return;
      const c = criteria(), rid = c.region === 'all' ? null : Number(c.region);
      if (c.kind === 'funding' && !/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/.test(c.month)) { month.focus(); toast('Выберите месяц плана'); return; }
      busy = true; availability(); clearTimeout(reportExpiryTimer); result.textContent = 'Готовим файл…';
      try {
        let file;
        if (c.kind === 'region') file = await api('/reports/region/file?region_id=' + rid + '&format=' + format + '&period=' + c.period + '&offset=' + c.offset, {method:'POST'});
        else if (c.kind === 'funding') file = await api('/funding/export?month=' + c.month + (rid ? '&region_id=' + rid : ''), {method:'POST'});
        else if (c.kind === 'finance') file = await api('/downloads/prepare', {method:'POST',body:{kind:c.kind,region_id:rid,period:c.period,offset:c.offset}});
        else file = await api('/downloads/prepare', {method:'POST',body:{kind:'cells',mode:c.mode,region_id:rid,cell_id:rid && c.cell ? Number(c.cell) : null}});
        if (!current()) return;
        const label = format === 'pdf' ? 'PDF' : c.kind === 'finance' ? 'CSV' : 'Excel';
        const selectedText = control => control.selectedOptions[0]?.textContent || '';
        const description = [selectedText(kind), selectedText(region), c.kind === 'funding' ? c.month : c.kind === 'cells'
          ? [selectedText(mode), c.region === 'all' ? '' : selectedText(cell), dateRu(todayIsoLocal())].filter(Boolean).join(' · ')
          : c.periodLabel || selectedText(period)].filter(Boolean).join(' · ');
        result.innerHTML = '<p><strong>Файл готов</strong><br>' + esc(description) + '</p><a class="btn" id="rpDownload" href="' + esc(new URL(file.url,location.origin).href) +
          '" download="' + esc(file.filename) + '">' + tabIcon('download') + 'Скачать ' + label + '</a>';
        const link = field('rpDownload');
        const lifetime = Number(file.expires_in ?? 600) * 1000;
        const expiry = Date.now() + Math.max(0, lifetime - Math.min(5000, lifetime / 10));
        wireDownloadLink(link, file, expiry);
        function expire() {
          if (!current() || !result.contains(link)) return;
          result.innerHTML = '<p>Срок скачивания истёк.</p><button type="button" class="btn" id="rpRenew">Подготовить заново</button>';
          result.querySelector('button').onclick = () => build(format);
        }
        reportExpiryTimer = setTimeout(expire, Math.max(0, expiry - Date.now()));
        link.addEventListener('click', event => {
          if (Date.now() >= expiry) { event.preventDefault(); event.stopImmediatePropagation(); expire(); }
        }, true);
        if ([document.body,buildButton,pdf].includes(document.activeElement)) {
          link.focus({preventScroll:true});
          const bounds = link.getBoundingClientRect();
          if (bounds.bottom > field('tabs').getBoundingClientRect().top - 8 || bounds.top < document.querySelector('.topbar').getBoundingClientRect().bottom + 8)
            link.scrollIntoView({block:'center', behavior:motionPreference.matches ? 'instant' : 'smooth'});
        }
      } catch (error) { if (current()) result.textContent = 'Не удалось подготовить файл. ' + error.message; }
      finally { busy = false; if (current()) availability(); }
    }
    buildButton.onclick = () => build('xlsx'); pdf.onclick = () => build('pdf');
  }

  // --- Регионы (создание, назначение руководителя/координатора) -------------
  // Видна federal/coordinator/superuser — замена бывших кнопок бота
  // (handlers/create_account.py, удалён), см. api/routers/regions.py.
  // Назначение руководителя вузовской ячейки — не здесь, а во вкладке
  // «Вузовские ячейки» (см. cellDetail ниже) — так руководитель региона
  // работает с этим прямо там, где смотрит свои ячейки.

  function personPicker(regionId, onPick) {
    // picked — защита от двойного клика/тапа: без неё onPick мог уйти дважды
    // до того, как первый запрос успевал закрыть модалку (два одинаковых
    // уведомления при назначении на должность).
    let picked = false;
    modal('Выберите человека из состава',
      '<div class="field"><input id="apSearch" placeholder="Начните вводить ФИО" autocomplete="off" /></div>' +
      '<div id="apResults" class="card"></div>' +
      '<div class="btn-row"><button class="btn btn--ghost" id="apClose">Отмена</button></div>',
      () => {
        document.getElementById('apClose').onclick = closeModal;
        const input = document.getElementById('apSearch');
        const results = document.getElementById('apResults');
        let timer;
        input.addEventListener('input', () => {
          clearTimeout(timer);
          const q = input.value.trim();
          if (q.length < 2) { results.innerHTML = ''; return; }
          timer = setTimeout(async () => {
            try {
              const params = new URLSearchParams({ q: q });
              if (regionId) params.set('region_id', regionId);
              const data = await api('/members/search?' + params.toString());
              results.innerHTML = data.items.length
                ? data.items.map((m) =>
                    '<div class="row row--clickable" data-pick="' + m.id + '"><div class="row__main"><div class="row__title">' +
                    esc(m.full_name) + '</div>' +
                    '</div></div>'
                  ).join('')
                : '<div class="empty">Совпадений нет</div>';
              on('[data-pick]', 'click', (event) => {
                if (picked) return;
                picked = true;
                onPick(Number(event.currentTarget.dataset.pick));
              }, results);
            } catch (error) { /* автодополнение необязательно */ }
          }, 300);
        });
      });
  }

  function regionsCreateForm() {
    // Без родительного падежа — подпись «Академисты | Название» строится
    // из одного и того же названия везде (utils/roles.py::region_display_name),
    // отдельно склонять регион при создании больше не нужно.
    modal('Новый регион',
      '<div class="field"><label>Название</label><input id="arName" placeholder="Новосибирск" /></div>' +
      '<div class="btn-row"><button class="btn" id="arSave">Создать</button><button class="btn btn--ghost" id="arClose">Отмена</button></div>',
      () => {
        document.getElementById('arClose').onclick = closeModal;
        document.getElementById('arSave').onclick = async () => {
          const name = document.getElementById('arName').value.trim();
          if (name.length < 2) { toast('Введите название'); return; }
          try {
            await api('/regions', { method: 'POST', body: { name: name } });
            closeModal();
            toast('Регион создан');
            startRender(renderRegionsTab);
          } catch (error) { fail(error); }
        };
      });
  }

  // Два шага вместо одного. Прежний порядок был обратный: сначала галочки
  // отделений, потом поиск человека — и щелчок по фамилии сразу всё применял.
  // Не отметил отделения — узнавал об этом уже после нажатия, а шага
  // «проверьте и подтвердите» не было вовсе.
  function coordinatorForm(regions, preselectRegionId) {
    let person = null;
    let picked = preselectRegionId ? [preselectRegionId] : [];

    const draw = () => {
      const body = document.getElementById('coordBody');
      if (!body) return;
      body.innerHTML = person ? stepRegions() : stepPerson();
      wire();
    };

    const stepPerson = () =>
      '<div class="field"><input id="coordSearch" placeholder="ФИО человека из состава" autocomplete="off" /></div>' +
      '<div id="coordResults"></div>';

    const stepRegions = () => {
      const chosen = regions.filter((r) => picked.includes(r.id));
      const taken = chosen.filter((r) => r.coordinator_user_id);
      return '<div class="card duty">' +
        avatarHtml(null, person.full_name) +
        '<span class="duty__body" style="margin-left:var(--space-8)">' +
        '<span class="duty__label">Куратор</span>' +
        '<span class="duty__name">' + esc(person.full_name) + '</span></span>' +
        '<span class="duty__acts"><button type="button" class="duty__act" id="coordBack">Другой</button></span></div>' +

        '<div class="section-title">Какие отделения ведёт</div>' +
        // Видимая галочка, а не спрятанная: раньше здесь стоял .row--switch,
        // который гасит сам чекбокс и рисует вместо него тумблер, — а тумблера
        // не было, и выбранное от невыбранного не отличалось ничем.
        '<div class="card card--rows">' +
        regions.map((r) =>
          '<label class="row row--pick' + (picked.includes(r.id) ? ' row--pick-on' : '') + '">' +
          '<input type="checkbox" class="check" value="' + r.id + '"' + (picked.includes(r.id) ? ' checked' : '') + ' />' +
          '<span class="pick__box">' + iconTick() + '</span>' +
          '<span class="row__main">' +
          '<span class="row__title">' + esc(r.name) + '</span>' +
          '<span class="row__sub">' +
          (r.coordinator_name ? 'сейчас ведёт ' + esc(r.coordinator_name) : 'куратора нет') +
          '</span></span>' +
          '</label>').join('') +
        '</div>' +

        // Итог словами до нажатия, а не после.
        '<div class="notice' + (picked.length ? '' : ' notice--warn') + '" id="coordSummary">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.01"></path></svg>' +
        '<div>' + esc(
          !picked.length
            ? 'Отметьте хотя бы одно отделение — без этого назначать нечего.'
            : 'Возьмёт ' + declOtdelenie(picked.length) + ': ' + chosen.map((r) => r.name).join(', ') + '.' +
              (taken.length
                ? ' У ' + taken.map((r) => r.name).join(', ') + ' сменится куратор — ' +
                  taken.map((r) => r.coordinator_name).join(', ') + ' его потеряет.'
                : '')
        ) + '</div></div>' +

        '<div class="btn-row">' +
        '<button class="btn" id="coordSave"' + (picked.length ? '' : ' disabled') + '>Назначить</button>' +
        '<button class="btn btn--ghost" id="coordCancel">Отмена</button></div>';
    };

    const wire = () => {
      const search = document.getElementById('coordSearch');
      if (search) {
        const results = document.getElementById('coordResults');
        let timer;
        search.addEventListener('input', () => {
          clearTimeout(timer);
          const q = search.value.trim();
          if (q.length < 2) { results.innerHTML = ''; return; }
          timer = setTimeout(async () => {
            try {
              const found = await api('/members/search?q=' + encodeURIComponent(q));
              // Человека без личного кабинета назначить нельзя — сервер
              // откажет (services/admin_actions.py). Раньше об этом узнавали
              // только после нажатия: строка выглядела обычной.
              results.innerHTML = found.items.length
                ? '<div class="card card--rows">' + found.items.map((m) =>
                    '<div class="row' + (m.has_account ? ' row--clickable' : ' row--muted') + '"' +
                    (m.has_account ? ' data-pick="' + m.id + '"' : '') + '>' +
                    '<div class="row__main"><div class="row__title">' + esc(m.full_name) + '</div>' +
                    (m.has_account ? '' : '<div class="row__sub">нет личного кабинета — сначала регистрация</div>') +
                    '</div></div>').join('') +
                  '</div>'
                : '<div class="empty">Совпадений нет</div>';
              on('[data-pick]', 'click', (event) => {
                const row = found.items.find((m) => String(m.id) === event.currentTarget.dataset.pick);
                person = row;
                draw();
              }, results);
            } catch (error) { /* автодополнение необязательно */ }
          }, 300);
        });
        search.focus();
        return;
      }

      document.getElementById('coordBack').onclick = () => { person = null; draw(); };
      document.getElementById('coordCancel').onclick = closeModal;
      on('.check', 'change', (event) => {
        const id = Number(event.currentTarget.value);
        picked = event.currentTarget.checked ? picked.concat([id]) : picked.filter((x) => x !== id);
        draw();
      });
      submitOnce(document.getElementById('coordSave'), 'Назначаю…', async () => {
        try {
          await api('/regions/coordinators', {
            method: 'POST',
            body: { member_id: person.id, region_ids: picked },
          });
          closeModal();
          toast('Куратор назначен');
          startRender(renderRegionsTab);
        } catch (error) { fail(error); }
      });
    };

    modal('Назначить куратора', '<div id="coordBody" class="stack"></div>', draw);
  }

  function iconTick() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" ' +
      'stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"></path></svg>';
  }

  function declOtdelenie(n) {
    const tail = n % 100 >= 11 && n % 100 <= 14 ? 0 : n % 10;
    return n + (tail === 1 ? ' отделение' : (tail >= 2 && tail <= 4 ? ' отделения' : ' отделений'));
  }

  function regionEditForm(region) {
    modal('Управление регионом · ' + region.name,
      '<div class="field"><label>Название</label><input id="reName" value="' + esc(region.name) + '" /></div>' +
      '<div class="btn-row"><button class="btn" id="reSave">Сохранить</button>' +
      '<button class="btn btn--ghost" id="reClose">Закрыть</button></div>' +
      '<div class="btn-row" style="margin-top:var(--space-16)"><button class="btn btn--danger" id="reDelete">Архивировать регион</button></div>',
      () => {
        document.getElementById('reClose').onclick = closeModal;
        document.getElementById('reSave').onclick = async () => {
          const name = document.getElementById('reName').value.trim();
          if (name.length < 2) { fieldError('reName', 'Введите название'); return; }
          try {
            await api('/regions/' + region.id, { method: 'PATCH', body: { name: name } });
            closeModal();
            toast('Сохранено');
            startRender(renderRegionsTab);
          } catch (error) { fail(error); }
        };
        document.getElementById('reDelete').onclick = () => confirmAction(
          {title:'Архивировать регион?', body:region.name, note:'Регистрация закроется. Регион можно будет восстановить из архива.', confirmLabel:'Архивировать регион'},
          async () => {
            try {
              await api('/regions/' + region.id, { method: 'DELETE' });
              closeModal();
              toast('Регион архивирован');
              startRender(renderRegionsTab);
            } catch (error) { fail(error); }
          });
      });
  }

  async function renderRegionsTab(gen) {
    const data = await api('/regions');

    // Должность — своей строкой со своим действием. Раньше руководителя можно
    // было только сменить, а просто снять — нет; у координатора всё наоборот:
    // снять из строки можно, а назначить — только отдельной кнопкой внизу
    // экрана, оторванной от того региона, о котором речь.
    const post = (icon, label, name, sub, actions) =>
      '<div class="duty">' +
      '<span class="duty__icon">' + icon + '</span>' +
      '<span class="duty__body">' +
      '<span class="duty__label">' + esc(label) + '</span>' +
      '<span class="duty__name' + (name ? '' : ' duty__name--empty') + '">' + esc(name || 'не назначен') + '</span>' +
      (sub ? '<span class="row__sub">' + esc(sub) + '</span>' : '') +
      '</span>' +
      '<span class="duty__acts">' + actions + '</span></div>';

    const act = (attr, id, label, kind) =>
      '<button type="button" class="duty__act' + (kind === 'drop' ? ' duty__act--drop' : ' duty__act--go') +
      '" ' + attr + '="' + id + '">' + esc(label) + '</button>';

    const activeRegions = data.items.filter((r) => r.is_active !== false);
    const archivedRegions = data.items.filter((r) => r.is_active === false);
    const accessible = new Set((state.me.regions || []).map(region => region.id));
    const rows = activeRegions.map((r) =>
      '<div class="card region" data-region-text="' + esc([r.name,r.leader_name,r.coordinator_name].filter(Boolean).join(' ').toLocaleLowerCase('ru').replace(/ё/g,'е')) + '">' +
      '<div class="region__head">' + (accessible.has(r.id)
        ? '<button type="button" class="region__name region-open" data-open-region="' + r.id + '" aria-label="' + esc('Открыть отделение «' + r.name + '»') + '">' + esc(r.name) + tabIcon('chevron') + '</button>'
        : '<span class="region__name">' + esc(r.name) + '</span>') +
      '</div>' +
      '<div class="region__summary row__sub">' + esc(r.leader_name || 'Руководитель не назначен') +
      (r.coordinator_name ? '<br>Куратор · ' + esc(r.coordinator_name) : '<br>Куратор не назначен') + '</div>' +
      '<details class="region-management"><summary>Управление регионом</summary>' +
      post(iconLeader(), 'Руководитель', r.leader_name, null,
        (r.can_assign_leader
          ? (r.leader_name
              ? act('data-drop-leader', r.id, 'Снять', 'drop')
              : act('data-assign-leader', r.id, 'Назначить', 'go'))
          : '')) +

      post(iconCurator(), 'Куратор', r.coordinator_name,
        // Остальные его отделения: снятие затрагивает их все.
        (r.coordinator_other_regions || []).length
          ? 'ведёт ещё: ' + r.coordinator_other_regions.join(', ')
          : null,
        (data.can_assign_coordinator
          ? (r.coordinator_user_id
              ? act('data-drop-coord', r.coordinator_user_id, 'Снять', 'drop')
              : act('data-assign-coord', r.id, 'Назначить', 'go'))
          : '')) +
      (data.can_create_region
        ? '<button type="button" class="duty__act" data-edit-region="' + r.id + '">Переименовать или архивировать</button>'
        : '') + '</details></div>').join('');

    const archivedRows = archivedRegions.length
      ? '<div class="section-title">Архив</div>' + archivedRegions.map((r) =>
          '<div class="card region"><div class="region__head">' +
          '<span class="region__name">' + esc(r.name) + '</span>' +
          '<button type="button" class="duty__act duty__act--go" data-restore-region="' + r.id + '">Восстановить</button>' +
          '</div><div class="row__sub">Регистрация закрыта, данные сохранены</div></div>'
        ).join('')
      : '';

    setView(
      (activeRegions.length > 5 ? '<div class="field"><label for="regionSearch">Найти регион или руководителя</label><input id="regionSearch" type="search" autocomplete="off" placeholder="Регион или имя" /></div>' : '') +
      (rows || '<div class="empty">Активных отделений нет</div>') + archivedRows +
      '<p id="regionSearchEmpty" role="status" hidden>Регионы не найдены</p>' +
      (data.can_create_region
        ? '<button class="btn btn--block btn--dashed" id="regionsCreate"><svg class="btn__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>Создать отделение</button>'
        : '')
    , gen);

    if (data.can_create_region) document.getElementById('regionsCreate').onclick = () => regionsCreateForm();
    const regionSearch = document.getElementById('regionSearch');
    if (regionSearch) {
      const scope = screenScopeKey();
      regionSearch.value = regionQueries.get(scope) || '';
      regionSearch.oninput = () => {
        regionQueries.set(scope, regionSearch.value);
        const words = regionSearch.value.toLocaleLowerCase('ru').replace(/ё/g,'е').trim().split(/\s+/).filter(Boolean);
        let found = 0;
        view().querySelectorAll('[data-region-text]').forEach(row => {
          row.hidden = !words.every(word => row.dataset.regionText.includes(word));
          if (!row.hidden) found++;
        });
        document.getElementById('regionSearchEmpty').hidden = Boolean(found);
      };
      regionSearch.oninput();
    }

    on('[data-open-region]', 'click', event => switchCabinet('region:' + event.currentTarget.dataset.openRegion, 'dashboard', true), view());
    on('[data-restore-region]', 'click', (event) => {
      const region = data.items.find((r) => r.id === Number(event.currentTarget.dataset.restoreRegion));
      if (!region) return;
      confirmAction({
        title: 'Восстановить регион?',
        body: 'Отделение «' + region.name + '» снова появится в рабочих списках. Для него будет создана новая ссылка регистрации.',
        confirmLabel: 'Восстановить',
      }, async () => {
        try {
          await api('/regions/' + region.id + '/restore', { method: 'POST' });
          toast('Регион восстановлен');
          startRender(renderRegionsTab);
        } catch (error) { fail(error); }
      });
    });

    on('[data-drop-leader]', 'click', (event) => {
      const region = data.items.find((r) => String(r.id) === event.currentTarget.dataset.dropLeader);
      if (!region) return;
      confirmAction({
        title: 'Снять руководителя?',
        body: region.leader_name + ' — отделение «' + region.name + '» останется без руководителя.',
        confirmLabel: 'Снять',
      }, async () => {
        try {
          await api('/regions/' + region.id + '/leader', { method: 'DELETE' });
          toast('Руководитель снят');
          startRender(renderRegionsTab);
        } catch (error) { fail(error); }
      });
    });

    on('[data-drop-coord]', 'click', (event) => {
      const id = Number(event.currentTarget.dataset.dropCoord);
      const region = data.items.find((r) => r.coordinator_user_id === id);
      if (!region) return;
      const all = [region.name].concat(region.coordinator_other_regions || []);
      confirmAction({
        title: 'Снять куратора?',
        body: region.coordinator_name + ' перестанет вести ' +
          (all.length > 1 ? all.length + ' отделения: ' + all.join(', ') : '«' + region.name + '»') + '.',
        confirmLabel: 'Снять',
      }, async () => {
        try {
          await api('/regions/coordinators/' + id, { method: 'DELETE' });
          toast('Куратор снят');
          startRender(renderRegionsTab);
        } catch (error) { fail(error); }
      });
    });

    on('[data-assign-leader]', 'click', (event) => {
      const regionId = Number(event.currentTarget.dataset.assignLeader);
      personPicker(regionId, async (memberId) => {
        try {
          await api('/regions/' + regionId + '/leader', { method: 'POST', body: { member_id: memberId } });
          toast('Руководитель назначен');
          closeModal();
          startRender(renderRegionsTab);
        } catch (error) { fail(error); }
      });
    });

    on('[data-assign-coord]', 'click', (event) => {
      const regionId = Number(event.currentTarget.dataset.assignCoord);
      coordinatorForm(data.items, regionId);
    });

    on('[data-edit-region]', 'click', (event) => {
      const region = data.items.find((r) => r.id === Number(event.currentTarget.dataset.editRegion));
      if (region) regionEditForm(region);
    });
  }

  function iconLeader() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
      '<circle cx="12" cy="8" r="3.2"></circle><path d="M4.5 20a7.5 7.5 0 0 1 15 0"></path></svg>';
  }

  function iconCurator() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M12 3l7 3v6c0 4.4-3 7.8-7 9-4-1.2-7-4.6-7-9V6z"></path></svg>';
  }

  // --- Заявки -----------------------------------------------------------------

  // Подтверждение анкет саморегистрации — второй вход в тот же
  // MembershipApplication, что и «📝 Подтверждения» в боте (см.
  // api/routers/applications.py); пока виден только superuser. Правка
  // полей анкеты («Исправить» в боте) сюда не переносим — редкий сценарий,
  // для него хватает бота.
  async function renderApplicationsTab(gen) {
    const data = await api('/applications/pending');

    const records = new Map(data.items.map(item => [item.id,item]));
    const card = a => {
      const eduLine = a.graduated_university
        ? 'Окончил ВУЗ'
        : 'Курс ' + (a.course != null ? a.course : '—') + (a.education_level_label ? ' · ' + esc(a.education_level_label) : '');
      return '<div class="card" data-application="' + a.id + '">' +
        '<div class="card__title">' + esc(a.full_name) + '</div>' +
        '<div class="row__sub">' + esc(a.region_name || '—') + ' · ' + esc(a.status_label) + '</div>' +
        '<div class="row__sub">' + esc(a.phone || '—') + ' · ' + dateRu(a.birth_date) + '</div>' +
        (a.contact_note ? '<div class="row__sub">' + esc(a.contact_note) + '</div>' : '') +
        '<div class="row__sub">' + esc(a.university_name || 'ВУЗ не указан') + (a.faculty ? ' · ' + esc(a.faculty) : '') + '</div>' +
        '<div class="row__sub">' + esc(eduLine) + '</div>' +
        (a.workplace ? '<div class="row__sub">' + esc(a.workplace) + '</div>' : '') +
        '<div class="btn-row">' +
        '<button class="btn" data-approve="' + a.id + '"><svg class="btn__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>Подтвердить</button>' +
        '<button class="btn btn--ghost" data-edit-application="' + a.id + '">' + tabIcon('edit') + '<span>Исправить</span></button>' +
        '<button class="btn btn--danger" data-reject="' + a.id + '">' + tabIcon('close') + '<span>Отклонить</span></button>' +
        '</div></div>';
    };
    setView('<div id="pendingApplications">' + data.items.map(card).join('') + '</div>' +
      '<p class="row__sub" id="pendingCount" role="status"></p><button class="btn btn--ghost" id="pendingMore">Показать ещё</button>', gen);
    const list = document.getElementById('pendingApplications'), more = document.getElementById('pendingMore');
    let offset = data.items.length, cursor = data.next_after, hasMore = data.has_more ?? offset === 50;
    const current = () => gen === viewGen && list.isConnected && state.tab === 'applications';
    const count = document.getElementById('pendingCount');
    function updateCount() {
      count.textContent = records.size || hasMore ? 'Загружено анкет: ' + records.size : 'Анкет на подтверждении нет';
      more.hidden = !hasMore;
    }
    updateCount();
    submitOnce(more, 'Загрузка…', async () => {
      try {
        const page = await api('/applications/pending?limit=50&offset=' + offset + (cursor ? '&after=' + cursor : ''));
        if (!current()) return;
        const fresh = page.items.filter(a => !records.has(a.id));
        fresh.forEach(a => records.set(a.id,a));
        list.insertAdjacentHTML('beforeend',fresh.map(card).join(''));
        offset += page.items.length; cursor = page.next_after;
        hasMore = page.has_more ?? page.items.length === 50;
        updateCount();
      } catch (error) { if (current()) fail(error); }
    });
    list.onclick = event => {
      const button = event.target.closest('button');
      if (!button || button.disabled) return;
      const row = button.closest('[data-application]'), id = Number(row.dataset.application);
      if (button.hasAttribute('data-edit-application')) {
        applicationEditForm(records.get(id), updated => {
          if (!current()) return;
          records.set(id,updated); row.outerHTML = card(updated);
        });
        return;
      }
      const approve = button.hasAttribute('data-approve');
      async function review() {
        row.querySelectorAll('button').forEach(el => {el.disabled = true;});
        try {
          await api('/applications/' + id + (approve ? '/approve' : '/reject'), {method:'POST'});
          if (current()) {records.delete(id); row.remove(); offset = Math.max(0,offset - 1); updateCount();}
          toast(approve ? 'Подтверждено' : 'Отклонено');
          await refreshMe();
        } catch (error) { fail(error); }
        finally { row.querySelectorAll('button').forEach(el => {el.disabled = false;}); }
      }
      if (approve) void review();
      else confirmAction({title:'Отклонить анкету?',body:records.get(id).full_name,confirmLabel:'Отклонить анкету'}, review);
    };
  }

  // Те же поля, что у «Исправить» в боте (handlers/apply.py::_EDIT_FIELDS) —
  // ФИО, телефон, дата рождения, факультет, место работы.
  function applicationEditForm(application, onSaved) {
    modal('Исправить анкету',
      '<div class="field"><label>ФИО</label><input id="aeName" value="' + esc(application.full_name) + '" /></div>' +
      '<div class="field"><label>Телефон</label><input id="aePhone" value="' + esc(application.phone || '') + '" /></div>' +
      '<div class="field"><label>Дата рождения</label><input id="aeBirth" placeholder="20.02.2000" inputmode="numeric" value="' + esc(isoToRuDate(application.birth_date)) + '" /></div>' +
      '<div class="field"><label>Факультет</label><input id="aeFaculty" value="' + esc(application.faculty || '') + '" /></div>' +
      '<div class="field"><label>Место работы</label><input id="aeWorkplace" value="' + esc(application.workplace || '') + '" /></div>' +
      '<div class="btn-row"><button class="btn" id="aeSave">Сохранить</button>' +
      '<button class="btn btn--ghost" id="aeClose">Отмена</button></div>',
      () => {
        applyPhoneMask(document.getElementById('aePhone'));
        applyDateMask(document.getElementById('aeBirth'));
        document.getElementById('aeClose').onclick = closeModal;
        document.getElementById('aeSave').onclick = async () => {
          const birthRaw = document.getElementById('aeBirth').value;
          if (birthRaw && !ruDateToIso(birthRaw)) { toast('Проверьте дату рождения — формат ДД.ММ.ГГГГ'); return; }
          try {
            const originDialog = document.getElementById('modal');
            const updated = await api('/applications/' + application.id, {
              method: 'PATCH',
              body: {
                full_name: document.getElementById('aeName').value.trim(),
                phone: document.getElementById('aePhone').value.trim() || null,
                birth_date: ruDateToIso(birthRaw),
                faculty: document.getElementById('aeFaculty').value.trim() || null,
                workplace: document.getElementById('aeWorkplace').value.trim() || null,
              },
            });
            if (isCurrentDialog(originDialog)) closeModal();
            toast('Сохранено');
            onSaved(updated);
          } catch (error) { fail(error); }
        };
      });
  }

  // --- Личный кабинет ---------------------------------------------------------

  // Профиль — экран просмотра: правка открывается кнопкой, а не висит
  // формой всё время. Герб рядом с именем носит только член Братства —
  // это знак посвящения; руководство обозначается отдельной строкой.
  function memberBadgeHtml(isMember) {
    if (!isMember) return '';
    return '<img class="badge-member" src="/static/badge-member.webp" alt="Член Братства" title="Член Братства">';
  }

  function roleLineHtml(roleTitle) {
    if (!roleTitle) return '';
    return '<div class="role-line">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 4.4-3 7.8-7 9-4-1.2-7-4.6-7-9V6z"></path></svg>' +
      '<span>' + esc(roleTitle) + '</span></div>';
  }

  // Бюро — отдельной строкой, а не вместо должности: человек бывает и
  // руководителем отделения, и куратором в бюро одновременно. Значок другой,
  // чтобы два золотых ряда не сливались в один.
  function bureauLineHtml(title) {
    if (!title) return '';
    return '<div class="role-line">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6L7.1 18.2l.9-5.5-4-3.9L9.6 8z"></path></svg>' +
      '<span>Федеральное бюро · ' + esc(title) + '</span></div>';
  }

  function shortName(fullName) {
    const parts = (fullName || '').trim().split(/\s+/);
    return parts.slice(0, 2).join(' ');
  }

  function profileHeadHtml(data, name, editablePhoto = false) {
    const avatar = data.avatar
      ? '<img class="avatar avatar--lg" src="' + esc(data.avatar) + '" alt="">'
      : '<span class="avatar avatar--lg avatar--letter" aria-hidden="true">' + esc((name || '?').trim()[0] || '?') + '</span>';
    return '<div class="profile-top">' +
      (editablePhoto ? '<div class="profile-photo-control"><div id="pPhotoPreview" aria-hidden="true">' + avatar + '</div><button type="button" class="photo-edit-trigger" id="pEditPhoto" aria-label="Изменить фото профиля">Фото</button></div>' : avatar) +
      '<div class="profile-top__main">' +
      '<div class="profile-top__name"><h1 class="pf-name">' + esc(name) + '</h1>' +
      memberBadgeHtml(data.is_member) + '</div>' +
      roleLineHtml(data.role_title) +
      bureauLineHtml(data.bureau_title) +
      '<div class="row__sub">' + esc(data.region_name || data.region || '') +
      (data.cell_name || data.cell ? ' · ' + esc(data.cell_name || data.cell) : '') + '</div>' +
      '</div></div>';
  }

  async function renderProfile(gen) {
    if (state.profileEdit) return renderProfileForm(gen);
    const profile = await api('/profile/me');

    setView(
      // Фамилия и имя, как в ленте и в чужом профиле: отчество осталось бы
      // единственным местом, где человек выглядит иначе, чем везде.
      profileHeadHtml(profile, shortName(profile.full_name), true) +
      '<div class="btn-row"><button class="btn" id="pEdit">Изменить профиль</button><button class="btn btn--ghost" data-section-go="shop">' + tabIcon('shop') + 'Магазин</button>' +
      (state.authOptions && (state.authOptions.vk || state.authOptions.vk_mini) ? '<button type="button" class="btn btn--ghost btn--block" id="profileLoginSettings">Способы входа</button>' : '') +
      '</div><div id="profileTabBody" class="ptab-body"></div>'
    , gen);

    const previewProfile = document.getElementById('previewProfile');
    if (!previewProfile.hidden) {
      previewProfile.innerHTML = avatarHtml(esc(profile.avatar || ''), profile.full_name);
      const browserLogout = document.getElementById('browserLogout');
      if (browserLogout) {
        const logout = document.createElement('button');
        logout.type = 'button';
        logout.className = 'btn btn--ghost';
        logout.textContent = browserLogout.textContent;
        logout.onclick = browserLogout.onclick;
        view().append(logout);
      }
    }

    // Вкладок больше нет: публикации ушли вместе с личными постами, и
    // выбирать стало не из чего — в профиле осталось «О себе».
    const body = document.getElementById('profileTabBody');
    body.innerHTML = myAboutHtml(profile);
    wireProfileTabBody(profile);
    document.getElementById('pEditPhoto').onclick = () => openProfilePhoto(profile, gen);
    const loginSettingsButton = document.getElementById('profileLoginSettings');
    if (loginSettingsButton) loginSettingsButton.onclick = () => loginSettings().catch(fail);

    document.getElementById('pEdit').onclick = () => {
      state.profileEdit = true;
      startRender(renderProfile);
    };
  }

  // «Мои данные» — короткая сверка: человек смотрит, что о нём записано, и
  // правит, если устарело. Не витрина: смотреть её, кроме него, некому.
  //
  // Отсюда убраны две вещи. «Рассказ о себе» писался для тех, кто откроет
  // чужой профиль, — открывать его больше неоткуда, и текст уходил в пустоту:
  // руководство его не видит даже в «Составе», там для заметок своё поле.
  // Переключатель телефона прятал номер от тех же несуществующих читателей, а
  // руководство видит номер в «Составе» при любом его положении — то есть он
  // ничего не переключал.
  function myAboutHtml(profile) {
    return (profile.education && profile.education.length
        ? section('Учёба', '<div class="card card--rows">' + rowsHtml(profile.education) + '</div>')
        : '') +

      section('Контакты',
        '<div class="card card--rows">' +
        '<div class="row"><div class="row__main">' +
        '<div class="row__title">Телеграм</div>' +
        '</div>' +
        '<div class="row__side">' +
        (profile.telegram_username ? esc(profile.telegram_username) : '<span class="row__sub">не указан</span>') +
        '</div></div>' +
        '<div class="row"><div class="row__main">' +
        '<div class="row__title">Телефон</div></div>' +
        '<div class="row__side">' +
        (profile.phone ? esc(profile.phone) : '<span class="row__sub">не указан</span>') +
        '</div></div>' +
        '</div>' +
        '<div class="card__note">Эти данные видит руководство. ' +
        'Если что-то устарело, поправьте кнопкой выше.</div>' +
        (profile.telegram_username ? '' :
          '<div class="notice">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.01"></path></svg>' +
          '<div><div>Ник в телеграме не указан — с вами не смогут связаться.</div>' +
          '<button type="button" class="btn btn--small" id="pAskTelegram">Указать ник</button></div></div>'));
  }

  function section(title, html) {
    return '<div class="psection"><div class="section-title">' + esc(title) + '</div>' + html + '</div>';
  }

  function rowsHtml(rows) {
    return rows.map((row) =>
      '<div class="row"><div class="row__main"><div class="row__title">' + esc(row.label) + '</div></div>' +
      '<div class="row__side">' + esc(row.value) + '</div></div>').join('');
  }

  function wireProfileTabBody(profile) {
    const body = document.getElementById('profileTabBody');
    body.insertAdjacentHTML('beforeend', '<div class="psection appearance-setting field"><label for="profileAppearance">Оформление</label><select id="profileAppearance"><option value="dark">Графитовое</option><option value="light">Светлое</option><option value="system">Как в системе</option></select></div>');
    const appearance = document.getElementById('profileAppearance');
    appearance.value = themeChoice;
    appearance.onchange = () => {
      themeChoice = appearance.value;
      try { localStorage.setItem(THEME_KEY, themeChoice); } catch (_) {}
      applyTheme();
    };
    const ask = document.getElementById('pAskTelegram');
    if (ask) ask.onclick = () => {
      state.profileEdit = true;
      startRender(renderProfile);
    };
  }

  function openProfilePhoto(profile, gen) {
    function avatarMarkup(url) {
      return url ? '<img class="avatar" src="' + esc(url) + '" alt="">' :
        '<span class="avatar avatar--letter">' + esc((profile.full_name || '?').trim()[0] || '?') + '</span>';
    }
    modal('Фото профиля',
      '<div class="avatar-edit">' +
      '<span id="pAvatarPreview">' + avatarMarkup(profile.avatar) + '</span>' +
      '<div class="btn-row">' +
      '<button class="btn btn--small" id="pAvatarPick">Сменить фото</button>' +
      '<button class="btn btn--small btn--ghost" id="pAvatarDrop"' + (profile.avatar ? '' : ' hidden') + '>Убрать</button>' +
      '</div>' +
      '<input type="file" id="pAvatarFile" accept="image/*" hidden />' +
      '</div>' +
      '<div role="status" id="pAvatarStatus" class="field-hint"></div>' +
      '<button class="btn btn--ghost btn--small" id="pAvatarRetry" hidden>Повторить</button>',
      () => wireProfilePhoto(profile, gen, avatarMarkup));
  }

  let profileDraft = null;
  const profileDraftKey = 'academist.profile.tab';
  function rememberProfileDraft(draft) {
    try {
      if (!draft || !Object.keys(draft.values).length) sessionStorage.removeItem(profileDraftKey);
      else sessionStorage.setItem(profileDraftKey, JSON.stringify({
        owner:draft.owner, memberId:draft.memberId, values:draft.values, expected:draft.expected,
        university:draft.university, until:Date.now()+30*60*1000,
      }));
    } catch (_) { /* The in-memory draft also works when storage is disabled. */ }
  }
  const profileColumns = {
    pPhone:['phone'], pTelegram:['telegram_username'], pBirth:['birth_date'],
    pUniversityInput:['university_id','region_id'], pFaculty:['faculty'],
    pCourse:['course','graduated_university','education_level'], pEducationLevel:['education_level','graduated_university'],
    pWorkplace:['workplace'],
  };
  const profileFields = Object.keys(profileColumns);
  async function renderProfileForm(gen) {
    const profile = await api('/profile/me');
    const owner = state.me.id;
    if (gen !== viewGen) throw STALE_RENDER;
    if (!profileDraft || profileDraft.owner !== owner || profileDraft.memberId !== profile.id) {
      profileDraft = {owner, memberId:profile.id, values:{}, expected:{}, university:profile.university_id, saving:false};
      try {
        const saved = JSON.parse(sessionStorage.getItem(profileDraftKey));
        if (saved?.owner === owner && (saved.memberId === undefined || saved.memberId === profile.id) && saved.until > Date.now() && saved.values) {
          for (const id of profileFields) if (typeof saved.values[id] === 'string') {
            profileDraft.values[id] = saved.values[id];
            if (saved.expected?.[id]) profileDraft.expected[id] = saved.expected[id];
          }
          profileDraft.university = Number.isSafeInteger(saved.university) ? saved.university : null;
        } else if (saved) rememberProfileDraft(null);
      } catch (_) {}
    }
    const draft = profileDraft;
    setView(
      '<div class="card">' +
      '<div class="field"><label>Телефон</label><input id="pPhone" value="' + esc(profile.phone || '') + '" /></div>' +
      '<div class="field"><label>Telegram</label><input id="pTelegram" placeholder="@qwerty" value="' + esc(profile.telegram_username || '') + '" /></div>' +
      // Ручной ввод, а не календарь: нативное поле с датой рисуется системным
      // шрифтом, со своей кнопкой и своей минимальной шириной — на телефоне оно
      // вылезало за край карточки. Во всём остальном приложении дату вводят
      // так же (см. applyDateMask).
      '<div class="field"><label>Дата рождения</label><input id="pBirth" placeholder="20.02.2000" inputmode="numeric" value="' + esc(isoToRuDate(profile.birth_date)) + '" /></div>' +
      '<div class="field"><label>ВУЗ</label><input id="pUniversityInput" placeholder="Начните вводить название" autocomplete="off" value="' +
        esc(profile.university_name || '') + '" />' +
        '<div id="pUniversitySuggestions" class="chips" style="margin-top:var(--space-8)"></div></div>' +
      '<div class="field"><label>Факультет</label><input id="pFaculty" value="' + esc(profile.faculty || '') + '" /></div>' +
      '<div class="field"><label>Курс</label><select id="pCourse">' +
      '<option value="">—</option>' +
      [1, 2, 3, 4, 5, 6].map((n) => '<option value="' + n + '"' + (profile.course === n ? ' selected' : '') + '>' + n + '</option>').join('') +
      '<option value="graduated"' + (profile.graduated_university ? ' selected' : '') + '>Окончил</option>' +
      '</select></div>' +
      '<div class="field" id="pEducationLevelField"' + (profile.graduated_university ? ' hidden' : '') + '><label>Уровень обучения</label><select id="pEducationLevel">' +
      '<option value="">—</option>' +
      ['bachelor:Бакалавриат', 'master:Магистратура', 'postgraduate:Аспирантура', 'residency:Ординатура'].map((pair) => {
        const [value, label] = pair.split(':');
        return '<option value="' + value + '"' + (profile.education_level === value ? ' selected' : '') + '>' + label + '</option>';
      }).join('') +
      '</select></div>' +
      '<div class="field"><label>Место работы</label><input id="pWorkplace" value="' + esc(profile.workplace || '') + '" /></div>' +
      '<div class="btn-row"><button class="btn" id="pSave">Сохранить</button>' +
      '<button class="btn btn--ghost" id="pCancel">Отмена</button></div>' +
      '</div>'
    , gen);
    applyPhoneMask(document.getElementById('pPhone'));
    applyDateMask(document.getElementById('pBirth'));
    const initial = {};
    for (const id of profileFields) {
      const field = document.getElementById(id);
      initial[id] = field.value;
      if (id in draft.values) field.value = draft.values[id];
    }
    if (!('pUniversityInput' in draft.values)) draft.university = profile.university_id;
    wireProfileFields(profile, gen, draft, initial);
  }

  function wireProfilePhoto(profile, gen, avatarMarkup) {
    const avatarFile = document.getElementById('pAvatarFile');
    const avatarPick = document.getElementById('pAvatarPick');
    const avatarDrop = document.getElementById('pAvatarDrop');
    const avatarRetry = document.getElementById('pAvatarRetry');
    const avatarStatus = document.getElementById('pAvatarStatus');
    const preview = document.getElementById('pAvatarPreview');
    avatarPick.onclick = () => avatarFile.click();
    async function saveAvatar(file) {
      avatarPick.disabled = avatarDrop.disabled = true;
      avatarRetry.hidden = true;
      avatarStatus.textContent = file ? 'Загружаем фото…' : 'Убираем фото…';
      try {
        const form = new FormData();
        if (file) form.append('file', file);
        const result = await api('/profile/me/avatar', file ? {method:'POST', body:form} : {method:'DELETE'});
        const url = file && result.avatar ? result.avatar + (result.avatar.includes('?') ? '&' : '?') + 'v=' + Date.now() : result.avatar;
        profile.avatar = url;
        if (gen === viewGen) {
          const headPhoto = document.getElementById('pPhotoPreview');
          if (headPhoto) headPhoto.innerHTML = avatarMarkup(url).replace('class="avatar','class="avatar avatar--lg');
        }
        if (!preview.isConnected) return;
        preview.innerHTML = avatarMarkup(url);
        avatarDrop.hidden = !result.avatar;
        avatarStatus.textContent = file ? 'Фото обновлено' : 'Фото убрано';
        avatarRetry.onclick = null;
      } catch (error) {
        if (!avatarStatus.isConnected) { fail(error); return; }
        avatarStatus.textContent = error.message || 'Не удалось сохранить фото';
        avatarRetry.hidden = false;
        avatarRetry.onclick = () => saveAvatar(file);
      } finally {
        avatarPick.disabled = avatarDrop.disabled = false;
      }
    }
    avatarFile.onchange = () => {
      const file = avatarFile.files[0];
      avatarFile.value = '';
      if (file) saveAvatar(file);
    };
    avatarDrop.onclick = () => confirmAction({title:'Убрать фото?', body:'В профиле останутся инициалы.', confirmLabel:'Убрать фото'}, () => saveAvatar(null));
  }

  function wireProfileFields(profile, gen, draft, initial) {
    function baseline(id) {
      return Object.fromEntries(profileColumns[id].map(key => [key, profile[key] ?? (key === 'graduated_university' ? false : null)]));
    }
    function comparedColumns(id) {
      if (id === 'pCourse' && document.getElementById(id).value !== 'graduated') return ['course','graduated_university'];
      return profileColumns[id];
    }
    function changed(id) {
      return document.getElementById(id).value !== initial[id] ||
        (id === 'pUniversityInput' && (draft.university ?? null) !== (profile.university_id ?? null));
    }
    function remember(id) {
      if (changed(id)) {
        if (!(id in draft.values)) draft.expected[id] = baseline(id);
        draft.values[id] = document.getElementById(id).value;
      } else {
        delete draft.values[id];
        delete draft.expected[id];
      }
      rememberProfileDraft(draft);
      showConflicts();
    }
    function leaveForm() {
      if (draft !== profileDraft || gen !== viewGen) return;
      profileDraft = null;
      rememberProfileDraft(null);
      state.profileEdit = false;
      startRender(renderProfile);
    }
    document.getElementById('pCancel').onclick = () => {
      if (draft.saving) return;
      if (!profileFields.some(changed)) { leaveForm(); return; }
      confirmAction({title:'Удалить черновик профиля?', body:'Введённые изменения будут потеряны.', confirmLabel:'Удалить черновик', cancelLabel:'Продолжить редактирование'}, leaveForm);
    };
    const pCourseSelect = document.getElementById('pCourse');
    const pEducationLevelField = document.getElementById('pEducationLevelField');
    pEducationLevelField.hidden = pCourseSelect.value === 'graduated';
    pCourseSelect.addEventListener('change', () => {
      pEducationLevelField.hidden = pCourseSelect.value === 'graduated';
    });

    // Поиск вуза — тот же паттерн, что в форме «Состав» (memberForm): два
    // независимых места используют одинаковый виджет, не выносил в общую
    // функцию ради двух вызовов — см. правило проекта против преждевременных
    // абстракций.
    const uniInput = document.getElementById('pUniversityInput');
    const uniSuggestions = document.getElementById('pUniversitySuggestions');
    let uniTimer;
    uniInput.addEventListener('input', () => {
      draft.university = null;
      clearTimeout(uniTimer);
      const q = uniInput.value.trim();
      if (!q) { uniSuggestions.innerHTML = ''; return; }
      uniTimer = setTimeout(async () => {
        try {
          const data = await api('/universities?region_id=' + profile.region_id + '&q=' + encodeURIComponent(q));
          if (gen !== viewGen || uniInput.value.trim() !== q) return;
          uniSuggestions.innerHTML = data.items.map((u) =>
            '<button type="button" class="chip" data-uni="' + u.id + '" data-name="' + esc(u.name) + '">' + esc(u.name) + '</button>'
          ).join('');
          on('[data-uni]', 'click', (event) => {
            draft.university = Number(event.currentTarget.dataset.uni);
            uniInput.value = event.currentTarget.dataset.name;
            remember('pUniversityInput');
            uniSuggestions.innerHTML = '';
          }, uniSuggestions);
        } catch (error) { /* автодополнение необязательно — молча пропускаем сбой */ }
      }, 300);
    });

    const save = document.getElementById('pSave');
    function showConflicts() {
      const card = save.closest('.card');
      card.querySelectorAll('[data-profile-conflict]').forEach(node => node.remove());
      let blocked = false;
      for (const id of profileFields) {
        if (!(id in draft.values) || !changed(id)) continue;
        const latest = baseline(id);
        if (comparedColumns(id).every(key => draft.expected[id]?.[key] === latest[key])) continue;
        blocked = true;
        const field = document.getElementById(id);
        const note = document.createElement('div');
        note.dataset.profileConflict = id;
        let saved = initial[id];
        if (field.tagName === 'SELECT') saved = Array.from(field.options).find(option=>option.value===saved)?.textContent || '—';
        if (id === 'pCourse' && field.value === 'graduated' && profile.education_level_label) saved += ' · ' + profile.education_level_label;
        if (id === 'pEducationLevel' && profile.graduated_university) saved = 'Вуз окончен';
        if (id === 'pUniversityInput' && profile.region_name) saved = (saved || '—') + ' · ' + profile.region_name;
        note.innerHTML = '<p class="field-hint" role="status">' + esc(field.labels[0].textContent) + ' в сохранённом профиле: ' + esc(saved || 'не указано') + '.</p>' +
          '<div class="btn-row draft-confirm-actions"><button type="button" class="btn btn--ghost" data-use-saved>Взять сохранённое</button>' +
          '<button type="button" class="btn" data-use-draft>Оставить мой вариант</button></div>';
        field.closest('.field').after(note);
        note.querySelector('[data-use-saved]').onclick = () => {
          field.value = initial[id];
          if (id === 'pUniversityInput') draft.university = profile.university_id;
          if (id === 'pCourse') pEducationLevelField.hidden = field.value === 'graduated';
          remember(id);
          field.focus();
        };
        note.querySelector('[data-use-draft]').onclick = () => {
          draft.expected[id] = latest;
          rememberProfileDraft(draft);
          showConflicts();
          field.focus();
        };
      }
      save.disabled = blocked || draft.saving;
    }
    const lock = busy => {
      for (const id of [...profileFields,'pSave','pCancel']) document.getElementById(id).disabled = busy;
      save.textContent = busy ? 'Сохраняем…' : 'Сохранить';
    };
    lock(draft.saving);
    showConflicts();
    const firstConflict = save.closest('.card').querySelector('[data-profile-conflict]');
    if (firstConflict) requestAnimationFrame(() => {
      if (firstConflict.isConnected && gen === viewGen) {
        firstConflict.tabIndex = -1;
        firstConflict.focus({preventScroll:true});
        firstConflict.scrollIntoView({block:'center', behavior:'instant'});
      }
    });
    if (draft.error) fail(draft.error, save);
    for (const id of profileFields) {
      const field = document.getElementById(id);
      field.addEventListener('input', () => remember(id));
      field.addEventListener('change', () => remember(id));
    }
    save.onclick = async () => {
      if (draft.saving) return;
      const edited = profileFields.filter(changed);
      if (!edited.length) { leaveForm(); return; }
      for (const id of edited) if (!(id in draft.values)) remember(id); // Browser autofill.
      if (save.disabled) return;
      const birthRaw = document.getElementById('pBirth').value.trim();
      const dateError = edited.includes('pBirth') && birthRaw && birthDateProblem(birthRaw, '1900-01-01', new Date().toLocaleDateString('sv-SE', {timeZone:'Europe/Moscow'}));
      if (dateError) return fieldError('pBirth', dateError);

      const courseRaw = document.getElementById('pCourse').value;
      const graduatedUniversity = courseRaw === 'graduated';
      const workplace = document.getElementById('pWorkplace').value.trim() || null;
      if ((edited.includes('pCourse') || edited.includes('pWorkplace')) && graduatedUniversity && !workplace) return fieldError('pWorkplace', 'Укажите место работы');

      const uniName = uniInput.value.trim();
      if (edited.includes('pUniversityInput')) {
        const uniProblem = universityNameProblem(uniName);
        if (uniProblem) return fieldError('pUniversityInput', uniProblem);
        if (uniName && !draft.university) return fieldError('pUniversityInput', 'Такого вуза нет в списке региона. Попросите руководителя добавить его.');
      }
      const patches = {
        pPhone: {phone: document.getElementById('pPhone').value.trim() || null},
        pTelegram: {telegram_username: document.getElementById('pTelegram').value.trim() || null},
        pBirth: {birth_date: ruDateToIso(birthRaw)},
        pUniversityInput: {university_id: uniName ? draft.university : null},
        pFaculty: {faculty: document.getElementById('pFaculty').value.trim() || null},
        pCourse: {course: graduatedUniversity || !courseRaw ? null : Number(courseRaw), graduated_university: graduatedUniversity},
        pEducationLevel: {education_level: graduatedUniversity ? null : (document.getElementById('pEducationLevel').value || null)},
        pWorkplace: {workplace},
      };
      const payload = Object.assign({}, ...edited.map(id => patches[id]));
      payload.expected = {id:profile.id};
      for (const id of edited) for (const key of comparedColumns(id)) payload.expected[key] = draft.expected[id][key];
      draft.error = null;
      save.closest('.card').querySelector('.action-error')?.remove();
      draft.saving = true; lock(true);
      const viewingProfile = () => state.me?.id === draft.owner && state.tab === 'profile' && state.cabinetMode === 'personal';
      try {
        await api('/profile/me', { method: 'PATCH', body: payload });
        if (profileDraft === draft && state.me?.id === draft.owner) {
          profileDraft = null;
          rememberProfileDraft(null);
          state.profileEdit = false;
          if (viewingProfile()) {
            toast('Профиль сохранён');
            startRender(renderProfile);
          }
        }
      } catch (error) {
        draft.saving = false;
        draft.error = error;
        if (profileDraft !== draft || !viewingProfile() || !state.profileEdit) return;
        if (error.status === 409) startRender(renderProfile);
        else if (gen === viewGen && save.isConnected) {
          lock(false);
          fail(error, save);
        } else startRender(renderProfile);
      }
    };
  }

  // --- Академия: утверждённые материалы ----------------------------------------
  let loadedBallUI;
  async function getBallUI() {
    await ensureWorkspace('ball', () => Boolean(window.BratstvoBall));
    if (!loadedBallUI) loadedBallUI = window.BratstvoBall.create({
      api, esc, setView, on, modal, toast, fail, confirmAction,
      refreshMe: async () => { state.me = await api('/me'); renderTabs(); renderCabinetSwitch(); },
      openLink: tg && typeof tg.openLink === 'function' ? url => tg.openLink(url) : null,
    });
    return loadedBallUI;
  }
  const ballUI = {
    async materials() {
      let workspace;
      try { workspace = await getBallUI(); }
      catch (error) {
        return '<section class="card" role="status"><p>Не удалось открыть подготовку к балу. Проверьте соединение и повторите попытку.</p>' +
          '<button class="btn" id="ballModuleRetry" type="button">Повторить</button></section>';
      }
      return workspace.materials();
    },
    wireMaterials() {
      const retry = document.getElementById('ballModuleRetry');
      if (retry) retry.onclick = () => startRender(renderAcademy);
      else if (loadedBallUI) loadedBallUI.wireMaterials();
    },
    async renderManagement(gen, regionId) {
      let workspace;
      try { workspace = await getBallUI(); }
      catch (error) {
        if (gen !== viewGen) return;
        setView('<section class="card" role="status"><p>Не удалось открыть участников бала. Проверьте соединение и повторите попытку.</p>' +
          '<button class="btn" id="ballModuleRetry" type="button">Повторить</button></section>', gen);
        document.getElementById('ballModuleRetry').onclick = () => startRender(renderBallManagement);
        return;
      }
      if (gen === viewGen) return workspace.renderManagement(gen, regionId);
    },
  };
  async function renderBallManagement(gen) {
    if (!(state.me && state.me.ball && state.me.ball.can_manage)) {
      goSection('character');
      return;
    }
    return ballUI.renderManagement(gen, state.cabinetMode === 'region' ? state.regionId : null);
  }

  const preparationVisibility = new Map();
  const recentlyOpenedBooks = new Map();
  async function renderAcademy(gen) {
    const me = await api('/me');
    if (gen !== viewGen) throw STALE_RENDER;
    state.me = me;
    renderTabs(); renderCabinetSwitch();
    const scope = screenScopeKey();
    const isCurrent = () => gen === viewGen && scope === screenScopeKey();
    let section = ['vocabulary','preparation','ball'].includes(state.academySection) ? state.academySection : 'library';
    if (section === 'ball' && !(state.me.ball && state.me.ball.invited)) {
      state.academySection = section = 'library';
    }
    const focusedSection = document.activeElement && document.activeElement.dataset.academySection;
    const accessFailure = error => [401,403,404].includes(error.status);
    let hasPreparation = preparationVisibility.get(scope) ?? Boolean(me.can_manage_preparation);
    let preparationButtonContainer = null;
    const access = api('/academy/preparation/me').then(data => {
      if (isCurrent()) {
        hasPreparation = Boolean(data.item || data.can_manage);
        preparationVisibility.set(scope, hasPreparation);
        syncPreparationButton();
      }
      return data;
    }, error => {
      if (isCurrent() && accessFailure(error)) {
        hasPreparation = false;
        preparationVisibility.set(scope, false);
        syncPreparationButton();
      }
      return {error:'Проверьте соединение и попробуйте ещё раз.'};
    });
    const sections = [['library','Библиотека','book'],['vocabulary','Словарь','documents']];
    if (me.ball && me.ball.invited) sections.push(['ball','Подготовка к балу','myEvents']);
    setView('<div class="academy-layout">' +
      '<div class="chips academy-sections" aria-label="Разделы Академии">' +
      sections.map(sectionButton).join('') + '</div>' +
      (state.cabinetMode !== 'personal' && me.ball && me.ball.can_manage
        ? '<div class="academy-ball-manage"><button class="btn btn--small btn--ghost" data-section-go="ballManage">' + tabIcon('people') + '<span>Участники бала</span></button></div>' : '') +
      '<div id="academyContent" aria-busy="true"><div class="screen-loading" role="status">Загрузка…</div></div></div>', gen);
    const panel = view().querySelector('#academyContent');
    preparationButtonContainer = view().querySelector('.academy-sections');
    syncPreparationButton();
    preparationButtonContainer.addEventListener('click', event => {
      const button = event.target.closest('[data-academy-section]');
      if (!button || state.tab !== 'character' || scope !== screenScopeKey() || button.dataset.academySection === (state.academySection || 'library')) return;
      state.academySection = button.dataset.academySection;
      startRender(renderAcademy);
    });
    if (focusedSection) preparationButtonContainer.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
    const preparation = section === 'preparation' ? await access : null;
    if (!isCurrent()) throw STALE_RENDER;
    if (section === 'preparation' && !hasPreparation) {
      state.academySection = 'library';
      return renderAcademy(gen);
    }
    const materialData = endpoint => api(endpoint).then(data => {
      if (!data || !Array.isArray(data.items)) throw new Error('Материалы не загрузились');
      return data;
    }).catch(error => ({items:[], error:
      accessFailure(error) ? 'Материал недоступен.' : 'Проверьте соединение и попробуйте ещё раз.'}));
    const books = section === 'library' ? await materialData('/academy/books') : {items:[]};
    const vocabulary = section === 'vocabulary' ? await materialData('/academy/vocabulary') : {items:[]};
    if (!isCurrent()) throw STALE_RENDER;
    const empty = section === 'library'
      ? '<div class="academy-empty">' + tabIcon('book') + '<h2>Книг пока нет</h2></div>'
      : '<div class="academy-empty">' + tabIcon('documents') + '<h2>Словарь пока пуст</h2></div>';
    const bookRows = books.items.map((book) => '<article class="academy-book" data-academy-search-text="' + esc(book.title) + '">' +
      '<span class="academy-book__icon" aria-hidden="true">' + tabIcon('book') + '</span>' +
      '<div class="academy-book__main"><h2><button class="academy-book__title" type="button" data-academy-book="' + book.id + '">' + esc(book.title) + '</button></h2><p class="row__sub">PDF · ' +
      esc(book.size_bytes < 1024 * 1024 ? Math.max(1, Math.ceil(book.size_bytes / 1024)) + ' КБ' : (book.size_bytes / (1024 * 1024)).toLocaleString('ru-RU', {maximumFractionDigits:1}) + ' МБ') + '<span data-book-recent="' + book.id + '"' + (book.id === recentlyOpenedBooks.get(scope) ? '' : ' hidden') + '> · Запрошено скачивание</span></p></div>' +
      '<button type="button" class="btn btn--ghost btn-icon academy-book__download" data-academy-book="' + book.id +
      '" aria-label="' + esc('Скачать PDF: ' + book.title) + '" title="Скачать PDF">' + tabIcon('download') + '</button></article>').join('');
    const terms = vocabulary.items.map((item) => '<div class="academy-term" data-academy-search-text="' + esc(item.term + ' ' + item.definition) + '"><dt>' + esc(item.term) +
      '</dt><dd>' + esc(item.definition) + '</dd></div>').join('');
    let ballMaterials = '';
    if (section === 'ball') {
      try { ballMaterials = await ballUI.materials(); }
      catch (error) {
        if (!isCurrent()) throw STALE_RENDER;
        if (accessFailure(error)) {
          state.academySection = 'library';
          return renderAcademy(gen);
        }
        ballMaterials = '<div class="card academy-empty" role="status"><h2>Материалы не загрузились</h2><button class="btn" id="academyRetry">Повторить</button></div>';
      }
    }
    const materials = section === 'vocabulary' ? vocabulary : books;
    const canSearch = ['library','vocabulary'].includes(section) && materials.items.length > 0;
    state.academyQueries = state.academyQueries || {};
    const queries = state.academyQueries[scope] || (state.academyQueries[scope] = {});
    const search = canSearch ? '<div class="academy-search">' + tabIcon('search') +
      '<input id="academySearch" type="search" autocomplete="off" maxlength="128" aria-label="' + (section === 'library' ? 'Поиск по книгам' : 'Поиск по словарю') +
      '" placeholder="' + (section === 'library' ? 'Название книги' : 'Термин или значение') + '" value="' + esc(queries[section] || '') + '"></div>' : '';
    const materialError = materials.error ? '<div class="academy-empty" role="status"><h2>Материалы не загрузились</h2><p>' + esc(materials.error) +
      '</p><button class="btn btn--ghost" id="academyRetry">Повторить</button></div>' : '';
    const content = section === 'ball' ? ballMaterials : section === 'preparation' && hasPreparation ? '<div id="prepContent" class="stack"></div>' :
      search + '<section class="card academy-materials" aria-label="' + (section === 'vocabulary' ? 'Вокабуляр Академиста' : 'Библиотека') + '">' +
      (materialError || (section === 'vocabulary' ? (terms ? '<dl class="academy-vocabulary">' + terms + '</dl>' : empty) : (bookRows || empty))) +
      '<div id="academySearchEmpty" class="academy-empty academy-result-empty" role="status" hidden><p>Ничего не найдено</p>' +
      '<button type="button" class="btn btn--ghost btn--small" id="academyResetSearch">Сбросить поиск</button></div></section>';
    function sectionButton([id,label,icon]) {
      return '<button type="button" class="chip' + (section === id ? ' chip--active' : '') + '" data-academy-section="' + id +
        '" aria-controls="academyContent" aria-pressed="' + (section === id) + '"><span class="academy-section-icon">' + tabIcon(icon) + '</span><span>' + label + '</span></button>';
    }
    function syncPreparationButton() {
      if (!preparationButtonContainer || !preparationButtonContainer.isConnected) return;
      const button = preparationButtonContainer.querySelector('[data-academy-section="preparation"]');
      if (!hasPreparation && button) button.remove();
      if (hasPreparation && !button) preparationButtonContainer.insertAdjacentHTML('beforeend', sectionButton(['preparation','К менторству','people']));
    }
    if (!isCurrent() || !panel.isConnected) throw STALE_RENDER;
    panel.innerHTML = content;
    panel.removeAttribute('aria-busy');
    on('[data-academy-book]', 'click', (event) => {
      const id = Number(event.currentTarget.dataset.academyBook);
      download('/academy/books/' + id + '/download', 'book.pdf', () => {
        recentlyOpenedBooks.set(scope, id);
        panel.querySelectorAll('[data-book-recent]').forEach(label => {label.hidden = Number(label.dataset.bookRecent) !== id;});
      }).catch(fail);
    });
    on('#academyRetry', 'click', () => startRender(renderAcademy));
    const searchInput = document.getElementById('academySearch');
    if (searchInput) {
      const normalize = value => value.toLocaleLowerCase('ru').replace(/ё/g,'е').trim();
      const filterMaterials = () => {
        queries[section] = searchInput.value;
        const query = normalize(searchInput.value);
        let visible = 0;
        document.querySelectorAll('#academyContent [data-academy-search-text]').forEach(item => {
          item.hidden = !normalize(item.dataset.academySearchText).includes(query);
          if (!item.hidden) visible++;
        });
        document.getElementById('academySearchEmpty').hidden = visible > 0;
      };
      searchInput.addEventListener('input', filterMaterials);
      on('#academyResetSearch', 'click', () => {
        searchInput.value = '';
        filterMaterials();
        searchInput.focus();
      });
      filterMaterials();
    }
    if (section === 'ball') ballUI.wireMaterials();
    if (section === 'preparation' && hasPreparation) {
      try { await renderPreparation(preparation, gen); }
      catch (error) {
        if (!isCurrent()) throw STALE_RENDER;
        if (accessFailure(error)) {
          preparationVisibility.set(scope, false);
          state.academySection = 'library';
          return renderAcademy(gen);
        }
        await renderPreparation({error:'Проверьте соединение и попробуйте ещё раз.'}, gen);
      }
    }
  }

  const prepDrafts = new Map(); // Unsaved text stays only in this session's memory.
  const PREP_STEP_LABELS = {draft:'Черновик',submitted:'На проверке',changes:'Доработка',approved:'Принято'};
  const PREP_ACTION_LABELS = {invited:'Приглашение',accept:'Участие подтверждено',pause:'Пауза',resume:'Подготовка продолжена',withdraw:'Участие завершено',draft:'Черновик сохранён',submit:'Ответ отправлен',approve:'Шаг принят',changes:'Возвращён на доработку',recommend:'Рекомендация',waitlist:'Ожидание места',reinvite:'Повторное приглашение'};
  function prepBody(item, reviewing) {
    const working = item.status === 'active' && item.eligible;
    const reviewable = reviewing && item.can_review;
    let actions = '';
    if (!reviewing && item.eligible) {
      if (item.status === 'invited') actions += '<button class="btn" data-prep-action="accept">Принять приглашение</button>';
      if (item.status === 'paused') actions += '<button class="btn" data-prep-action="resume">Продолжить</button>';
      if (['active','ready','recommended','waitlist'].includes(item.status)) actions += '<button class="btn btn--ghost" data-prep-action="pause">Взять паузу</button>';
      if (item.status !== 'withdrawn') actions += '<button class="btn btn--ghost" data-prep-action="withdraw">Отказаться от участия</button>';
    }
    if (reviewable && item.eligible && ['ready','recommended','waitlist'].includes(item.status)) actions +=
      '<div class="field prep-decision"><label for="prepDecision">Дальнейшие шаги и обратная связь</label><textarea id="prepDecision" maxlength="2000">' + esc(item.decision) + '</textarea></div>' +
      '<button class="btn" data-prep-action="recommend">Рекомендовать к менторству</button><button class="btn btn--ghost" data-prep-action="waitlist">Ожидание места</button>';
    if (reviewable && item.eligible && item.status === 'withdrawn') actions += '<div class="field prep-decision"><label for="prepDecision">Новое приглашение</label><textarea id="prepDecision" maxlength="2000"></textarea></div><button class="btn" data-prep-action="reinvite">Пригласить повторно</button>';
    return '<div class="card prep-overview" data-prep-revision="' + item.revision + '"><h2>' + (reviewing ? esc(item.name) : 'Подготовка к менторству') + '</h2>' +
      '<p class="prep-status">' + esc(item.status_label) + '</p><details class="prep-about"' + (item.status === 'invited' ? ' open' : '') + '><summary>О программе и приглашении</summary><p>Четыре шага с обратной связью: цель, план, практика и разбор результата. Темп можно обсудить с руководителем.</p>' +
      '<p class="row__sub">Завершение подготовки не меняет статус в Братстве и не гарантирует место у наставника. Дальнейшее участие обсуждается лично.</p>' +
      '<p class="prep-note">' + esc(item.invitation) + '</p></details>' +
      '<div class="prep-progress" role="progressbar" aria-label="Принятые шаги" aria-valuemin="0" aria-valuemax="4" aria-valuenow="' + item.completed + '"><span style="width:' + (item.completed * 25) + '%"></span></div><p>' + item.completed + ' из 4 шагов принято</p>' +
      (item.decision ? '<p class="prep-note">' + esc(item.decision) + '</p>' : '') +
      (!item.eligible ? '<p>Участие сейчас недоступно. История сохранена.</p>' : '') + '<div class="btn-row prep-actions">' + actions + '</div></div>' +
      item.steps.map((step,i) => {
        const key = state.me.id + '/' + item.id + '/' + i;
        const editable = !reviewing && working && step.open && ['draft','changes'].includes(step.status);
        const feedback = reviewable && working && step.status === 'submitted';
        return '<details class="card prep-step"' + (step.status === 'submitted' || step.status === 'changes' || (step.open && step.status !== 'approved') ? ' open' : '') + '><summary><span>' + (i+1) + '. ' + esc(step.title) + '</span><span class="prep-step__status">' + (step.open ? esc(PREP_STEP_LABELS[step.status]) : 'После предыдущего шага') + '</span></summary>' +
          '<div class="prep-step__body"><p>' + esc(step.purpose) + '</p><p class="row__sub">' + esc(step.prompt) + '</p>' +
          (step.feedback ? '<div class="prep-note"><strong>Обратная связь</strong><p>' + esc(step.feedback) + '</p></div>' : '') +
          (editable ? '<div class="field"><label for="prepAnswer' + i + '">Ваш ответ</label><textarea id="prepAnswer' + i + '" maxlength="4000" rows="6" data-prep-draft="' + i + '">' + esc(prepDrafts.has(key) ? prepDrafts.get(key) : step.response) + '</textarea><p class="row__sub">Сохраните черновик, чтобы вернуться к нему после закрытия приложения.</p></div><div class="btn-row"><button class="btn btn--ghost" data-prep-action="draft" data-prep-step="' + i + '">Сохранить черновик</button><button class="btn" data-prep-action="submit" data-prep-step="' + i + '">На проверку</button></div>' : (step.response ? '<p class="prep-response">' + esc(step.response) + '</p>' : '')) +
          (feedback ? '<div class="field"><label for="prepFeedback' + i + '">Обратная связь участнику</label><textarea id="prepFeedback' + i + '" maxlength="2000"></textarea></div><div class="btn-row"><button class="btn" data-prep-action="approve" data-prep-step="' + i + '">Принять шаг</button><button class="btn btn--ghost" data-prep-action="changes" data-prep-step="' + i + '">На доработку</button></div>' : '') + '</div></details>';
      }).join('') +
      '<details class="card prep-history"><summary>История подготовки</summary>' + item.history.slice().reverse().map(h=>'<p><strong>' + esc(PREP_ACTION_LABELS[h.action] || 'Изменение') + '</strong> · ' + esc(dateRu(h.at)) + (h.note ? '<br>' + esc(h.note) : '') + '</p>').join('') + '</details>';
  }

  function wirePreparation(item, reviewing, refresh) {
    on('[data-prep-draft]', 'input', event => prepDrafts.set(state.me.id + '/' + item.id + '/' + event.currentTarget.dataset.prepDraft, event.currentTarget.value));
    on('[data-prep-action]', 'click', async event => {
      const button = event.currentTarget, action = button.dataset.prepAction;
      const step = button.dataset.prepStep === undefined ? null : Number(button.dataset.prepStep);
      const field = document.getElementById((reviewing ? 'prepFeedback' : 'prepAnswer') + step) || document.getElementById('prepDecision');
      const perform = async () => {
        try {
          await api('/academy/preparation/' + item.id, {method:'POST',body:{revision:item.revision,action,step,text:field ? field.value : ''}});
          if (step !== null) prepDrafts.delete(state.me.id + '/' + item.id + '/' + step);
          toast(action === 'draft' ? 'Черновик сохранён' : 'Изменения сохранены');
          await refresh();
        } catch(error) { fail(error); }
      };
      if (action === 'withdraw') { confirmAction({title:'Завершить участие?',body:'Ответы и обратная связь сохранятся. Вернуться можно будет по новому приглашению.',confirmLabel:'Завершить участие'},perform); }
      else await perform();
    });
  }

  async function prepDetail(id) {
    const item = await api('/academy/preparation/' + id);
    modal('Подготовка участника', prepBody(item,true) + '<button class="btn btn--ghost" id="prepClose">Закрыть</button>', () => {
      document.getElementById('prepClose').onclick = closeModal;
      wirePreparation(item,true,async()=>{closeModal();startRender(renderAcademy);await prepDetail(id);});
    });
  }

  async function prepInvite(memberId) {
    const regions = state.me.regions || [];
    if (!regions.length) { toast('Нет доступных регионов'); return; }
    modal('Пригласить на подготовку', '<div class="field"><label for="prepRegion">Регион</label><select id="prepRegion">' + regions.map(r=>'<option value="'+r.id+'"'+(r.id===state.regionId?' selected':'')+'>'+esc(r.name)+'</option>').join('') + '</select></div>' +
      (!memberId ? '<div class="field" id="prepSearchField" hidden><label for="prepSearch">Найти участника</label><input id="prepSearch" type="search" placeholder="Имя или фамилия"></div><div class="field"><label for="prepCandidate">Корпорант</label><select id="prepCandidate" disabled><option>Загрузка…</option></select></div>' : '') +
      '<div class="field"><label for="prepInvitation">Зачем приглашаете и к кому обращаться</label><textarea id="prepInvitation" minlength="5" maxlength="2000" aria-describedby="prepNoteHint"></textarea><small id="prepNoteHint">Не менее 5 знаков</small></div><p class="row__sub">Участник сам решит, принимать ли приглашение.</p><div class="btn-row"><button class="btn" id="prepInviteSave">Пригласить</button><button class="btn btn--ghost" id="prepInviteCancel">Отмена</button></div>', () => {
        const region=document.getElementById('prepRegion'), candidate=document.getElementById('prepCandidate'), save=document.getElementById('prepInviteSave');
        const searchField = document.getElementById('prepSearchField'), search = document.getElementById('prepSearch');
        let generation=0, candidates=[];
        function filterCandidates() {
          const words = search.value.toLocaleLowerCase('ru').replace(/ё/g,'е').trim().split(/\s+/).filter(Boolean);
          const selected = candidate.value;
          const matches = candidates.filter(m => words.every(w => m.name.toLocaleLowerCase('ru').replace(/ё/g,'е').includes(w)));
          candidate.replaceChildren(new Option(matches.length ? 'Выберите участника' : words.length ? 'Никого не найдено' : 'Нет доступных корпорантов',''),
            ...matches.map(member => new Option(member.name, member.id)));
          candidate.value = matches.some(m=>String(m.id)===selected) ? selected : '';
          candidate.disabled = !matches.length; save.disabled = !candidate.value;
        }
        if (search) search.oninput = filterCandidates;
        const load = async () => {
          if (!candidate) return;
          const n = ++generation;
          candidates = []; search.value = ''; searchField.hidden = true;
          candidate.replaceChildren(new Option('Загрузка…','')); candidate.disabled = true; save.disabled = true;
          try {
            const data = await api('/academy/preparation/candidates?region_id=' + region.value);
            if (n !== generation || !candidate.isConnected) return;
            candidates = data.items; searchField.hidden = candidates.length < 6; filterCandidates();
          } catch (error) {if (n === generation && candidate.isConnected) fail(error);}
        };
        if (candidate) candidate.onchange = () => {save.disabled = !candidate.value;};
        region.onchange=load;load();
        if(memberId)region.closest('.field').hidden=true;
        document.getElementById('prepInviteCancel').onclick=closeModal;
        save.onclick=async()=>{if(!memberId&&!candidate?.value)return;const note=document.getElementById('prepInvitation').value.trim();if(note.length<5){fieldError('prepInvitation','Введите не менее 5 знаков');return;}save.disabled=true;try{await api('/academy/preparation/invite',{method:'POST',body:{member_id:memberId||Number(candidate.value),note}});if(!save.isConnected)return;closeModal();toast('Приглашение отправлено');requestNavigation(()=>{state.academySection='preparation';state.tab='character';renderTabs();renderTab();});}catch(error){save.disabled=false;fail(error);}};
      });
  }

  async function renderPreparation(data, gen) {
    const root=document.getElementById('prepContent');
    if(data.error){root.innerHTML='<div class="card academy-empty"><h2>Подготовка не загрузилась</h2><p>'+esc(data.error)+'</p><button class="btn" id="prepRetry">Повторить</button></div>';document.getElementById('prepRetry').onclick=()=>startRender(renderAcademy);return;}
    if (data.can_manage && (state.cabinetMode!=='personal' || !data.item)) {
      const offset=state.prepOffset||0;
      const list=await api('/academy/preparation/participants?offset='+offset);
      if(gen!==viewGen)throw STALE_RENDER;
      root.innerHTML='<div class="card prep-overview"><h2>Подготовка к менторству</h2><p>Пригласите корпорантов, для которых готовы организовать обратную связь. Программа доступна после их согласия.</p><button class="btn" id="prepInvite">Пригласить корпоранта</button></div>' +
        '<div class="card prep-roster">'+(list.items.length?list.items.map(i=>'<button class="prep-person" data-prep-person="'+i.id+'"><span><strong>'+esc(i.name)+'</strong><span>'+esc(i.status_label)+' · '+i.completed+'/4 принято'+(i.pending?' · На проверке: '+i.pending:'')+'</span></span><span aria-hidden="true">›</span></button>').join(''):'<div class="academy-empty"><h2>Участников пока нет</h2><p>Приглашайте только тех, кому сможете уделять внимание. Библиотека и вокабуляр остаются доступны всем.</p></div>')+'</div><div class="btn-row">'+(offset?'<button class="btn btn--ghost" id="prepPrev">Предыдущие</button>':'')+(list.has_more?'<button class="btn btn--ghost" id="prepNext">Следующие</button>':'')+'</div>';
      document.getElementById('prepInvite').onclick=()=>prepInvite().catch(fail);
      on('[data-prep-person]','click',e=>prepDetail(Number(e.currentTarget.dataset.prepPerson)).catch(fail));
      for(const [id,value] of [['prepPrev',offset-50],['prepNext',offset+50]]){const button=document.getElementById(id);if(button)button.onclick=()=>{state.prepOffset=value;startRender(renderAcademy);};}
    } else if(data.item) {
      root.innerHTML=prepBody(data.item,false);
      wirePreparation(data.item,false,async()=>startRender(renderAcademy));
    }
  }

  // --- Прежние достижения и награды: данные сохранены ---------------------------
  // Персонаж — не собирается из частей, а выбирается из готовых образов
  // (картинки отдаёт бэкенд, см. api/routers/character.py::OUTFITS).

  const TIER_LABELS = { bronze: 'Бронза', silver: 'Серебро', gold: 'Золото' };
  // Образы с видео вместо статичной картинки — файлы {id}_wave.mp4 (жест,
  // играет один раз при входе) и {id}_idle.mp4 (дальше зацикленный кадр)
  // в webapp/avatars/. У остальных образов таких файлов нет.
  const VIDEO_OUTFITS = ['polo', 'ataman'];

  // Радар «к чему тяготеет» — N осей (ролей) по кругу, значения 0-100.
  function buildRadarSvg(points) {
    const n = points.length;
    if (!n) return '';
    const width = 280, height = 240, cx = width / 2, cy = height / 2, r = 60;
    const angleFor = (i) => -Math.PI / 2 + (i * 2 * Math.PI) / n;
    const ringPoints = (frac) => points.map((_, i) => {
      const a = angleFor(i);
      return (cx + Math.cos(a) * r * frac).toFixed(1) + ',' + (cy + Math.sin(a) * r * frac).toFixed(1);
    }).join(' ');
    const grid = [0.33, 0.66, 1].map((f) =>
      '<polygon points="' + ringPoints(f) + '" fill="none" stroke="var(--border)" stroke-width="1"/>').join('');
    const axes = points.map((_, i) => {
      const a = angleFor(i);
      const x = (cx + Math.cos(a) * r).toFixed(1), y = (cy + Math.sin(a) * r).toFixed(1);
      return '<line x1="' + cx + '" y1="' + cy + '" x2="' + x + '" y2="' + y + '" stroke="var(--border)" stroke-width="1"/>';
    }).join('');
    const dataPoly = points.map((p, i) => {
      const a = angleFor(i);
      const frac = Math.max(0, Math.min(100, p.value)) / 100;
      return (cx + Math.cos(a) * r * frac).toFixed(1) + ',' + (cy + Math.sin(a) * r * frac).toFixed(1);
    }).join(' ');
    const labels = points.map((p, i) => {
      const a = angleFor(i);
      const cosA = Math.cos(a);
      const lx = (cx + cosA * (r + 28)).toFixed(1), ly = (cy + Math.sin(a) * (r + 28)).toFixed(1);
      return '<text x="' + lx + '" y="' + ly + '" text-anchor="middle" dominant-baseline="middle" font-size="12" fill="var(--hint)">' +
        esc(p.label) + '</text>';
    }).join('');
    return '<svg class="radar-svg" role="img" aria-label="Прогресс по направлениям Академии" viewBox="0 0 ' + width + ' ' + height + '">' +
      grid + axes +
      '<polygon points="' + dataPoly + '" fill="var(--button)" fill-opacity="0.16" stroke="var(--button)" stroke-width="2"/>' +
      labels + '</svg>';
  }

  // Группировка плоского списка заданий по роли — порядок ролей как при
  // первом упоминании внутри списка (бэкенд уже отдаёт их стабильно).
  function groupQuestsByBranch(quests) {
    const groups = [];
    const byLabel = {};
    quests.forEach((q) => {
      const label = q.branch_label || 'Другое';
      if (!byLabel[label]) {
        byLabel[label] = { label, quests: [] };
        groups.push(byLabel[label]);
      }
      byLabel[label].quests.push(q);
    });
    return groups;
  }

  function outfitPickerModal(data) {
    const cards = data.outfits.map((o) => {
      const locked = !o.unlocked;
      return (
        '<div class="outfit-card' + (locked ? ' outfit-card--locked' : '') +
        (o.id === data.active_outfit ? ' outfit-card--active' : '') + '"' +
        (locked ? '' : ' data-outfit="' + o.id + '"') + '>' +
        '<img src="' + o.image + '" alt="' + esc(o.label) + '">' +
        '<div class="outfit-card__label">' + esc(o.label) + '</div>' +
        (locked ? '<div class="outfit-card__hint">🔒 ' + esc(o.hint || '') + '</div>' : '') +
        '</div>'
      );
    }).join('');

    modal('Выбор образа',
      '<div class="outfit-grid">' + cards + '</div>' +
      '<div class="btn-row"><button class="btn btn--ghost" id="outfitClose">Закрыть</button></div>',
      () => {
        document.getElementById('outfitClose').onclick = closeModal;
        on('[data-outfit]', 'click', async (event) => {
          const outfit = event.currentTarget.dataset.outfit;
          try {
            await api('/character/me/avatar', { method: 'PATCH', body: { outfit } });
            closeModal();
            toast('Образ выбран');
            startRender(renderCharacter);
          } catch (error) { fail(error); }
        });
      });
  }

  function renderAvatarMeta(data, active) {
    const questsCompleted = data.quests.filter((q) => q.completed).length;
    return esc(active.label) +
      (data.tier ? ' · Уровень: ' + TIER_LABELS[data.tier] : '') +
      '<br>⭐ ' + data.stars;
  }

  function renderQuestsCard(data) {
    const branchTabs = data.branches.map((b) =>
      '<button type="button" class="chip' + (b.id === state.lobbyBranch ? ' chip--active' : '') +
      '" data-lobby-branch="' + b.id + '">' + esc(b.label) +
      (data.quests.some((q) => q.branch_id === b.id && q.is_unread) ? ' <span class="dot dot--alert"></span>' : '') + '</button>'
    ).join('');

    const branchQuests = data.academy_enabled ? data.quests.filter((q) => q.branch_id === state.lobbyBranch) : data.quests.filter((q) => q.claimable_stars > 0);
    const questsHtml = branchQuests.map((q) => {
      const pct = q.next_target ? Math.max(0, Math.min(100, Math.round((q.count / q.next_target) * 100))) : 100;
      return '<div class="row quest quest--personal" data-personal-quest="' + q.id + '" data-notice-token="' + (q.notice_token || '') + '"><div class="row__main"><div class="row__title">' + (q.is_unread ? '<span class="dot dot--alert" aria-label="Новое"></span> ' : '') + esc(q.title) + '</div>' +
        (q.description ? '<div class="row__sub quest-description">' + esc(q.description) + '</div>' : '') +
        '<div class="quest-bar"><div class="quest-bar__fill" style="width:' + pct + '%"></div></div>' +
        '<div class="row__sub">' + esc(q.progress_label) + '</div>' +
        (q.pending_count ? '<div class="quest-review">⏳ Выполнение отправлено на проверку</div>' : '') +
        (q.assigned && data.academy_enabled ? '<div class="quest-assigned">Задание выдано руководителем' +
          (q.assignment_note ? '<br>' + esc(q.assignment_note) : '') + '</div>' : '') +
        '</div>' +
        '<div class="row__side">' +
        (q.claimable_stars > 0
          ? '<button class="btn btn--small btn--claim" data-claim-quest="' + q.id + '">Получить <span class="reward-badge">' + q.claimable_stars + ' ⭐</span></button>'
          : q.next_target !== null && data.academy_enabled
            ? (q.pending_count
              ? '<span class="reward-badge reward-badge--pending">Проверяется</span>'
              : '<button class="btn btn--small btn--ghost" data-submit-quest="' + q.id + '">Сдать</button>')
            : '') +
        (q.reward_outfit ? '<div class="reward-skin"><img src="' + q.reward_outfit.image + '" alt="' + esc(q.reward_outfit.label) + '"><span>' + esc(q.reward_outfit.label) + '</span></div>' : '') +
        '</div></div>';
    }).join('');

    const legacy = (data.legacy_quests || []).map((q) => '<div class="row quest" data-personal-quest="' + q.id + '" data-notice-token="' + (q.notice_token || '') + '"><div class="row__main">' + (q.is_unread ? '<span class="dot dot--alert" aria-label="Новое"></span> ' : '') + esc(q.title) + '<div class="row__sub">Награда за прежнее задание</div></div><button class="btn btn--small" data-claim-quest="' + q.id + '">Получить ' + q.claimable_stars + ' ⭐</button></div>').join('');
    return (data.academy_enabled ? '<div class="chips" style="margin-bottom:var(--space-12)">' + branchTabs + '</div>' : '<p>Сохранились ваши образы, баланс и заработанные награды.</p>') +
      (questsHtml || '<div class="empty">' + (data.academy_enabled ? 'Заданий пока нет' : 'Все награды получены') + '</div>') + (legacy ? '<h3>Прежние награды</h3>' + legacy : '');
  }

  function wireQuestsCard(data) {
    // Only acknowledge entries actually rendered in this branch, never later arrivals.
    const shown = new Set(Array.from(document.querySelectorAll('[data-personal-quest]')).map((el) => Number(el.dataset.personalQuest)));
    const unread = data.quests.concat(data.legacy_quests || []).filter((q) => shown.has(q.id) && q.is_unread && q.notice_token);
    if (unread.length) api('/character/me/seen', {method:'POST', body:{items:unread.map((q) => ({quest_id:q.id, token:q.notice_token}))}}).then(async () => {
      unread.forEach((q) => { q.is_unread = false; });
      document.querySelectorAll('[data-personal-quest]').forEach((el) => {
        if (unread.some((q) => q.id === Number(el.dataset.personalQuest) && q.notice_token === el.dataset.noticeToken)) {
          const dot = el.querySelector('.dot--alert'); if (dot) dot.remove();
        }
      });
      document.querySelectorAll('[data-lobby-branch]').forEach((el) => {
        if (!data.quests.some((q) => q.branch_id === el.dataset.lobbyBranch && q.is_unread)) {
          const dot = el.querySelector('.dot--alert'); if (dot) dot.remove();
        }
      });
      const freshMe = await api('/me');
      state.me = freshMe; renderTabs(); renderCabinetSwitch();
    }).catch(() => {});
    on('[data-lobby-branch]', 'click', async (event) => {
      const branchId = event.currentTarget.dataset.lobbyBranch;
      state.lobbyBranch = branchId;
      document.getElementById('questsCard').innerHTML = renderQuestsCard(data);
      wireQuestsCard(data);
    });
    on('[data-claim-quest]', 'click', async (event) => {
      const questId = Number(event.currentTarget.dataset.claimQuest);
      try {
        await api('/character/me/quests/' + questId + '/claim', { method: 'POST' });
        toast('Звёзды получены');
        const fresh = await api('/character/me');
        const active = fresh.outfits.find((o) => o.id === fresh.active_outfit) || fresh.outfits[0];
        document.getElementById('avatarMeta').innerHTML = renderAvatarMeta(fresh, active);
        document.getElementById('questsCard').innerHTML = renderQuestsCard(fresh);
        wireQuestsCard(fresh);
      } catch (error) { fail(error); }
    });
    on('[data-submit-quest]', 'click', (event) => {
      const questId = Number(event.currentTarget.dataset.submitQuest);
      const quest = data.quests.find((q) => q.id === questId);
      modal('Сдать задание',
        '<p>' + esc(quest.title) + '</p><div class="field"><label>Короткий комментарий</label>' +
        '<textarea id="questSubmitNote" placeholder="Что сделано, где и когда"></textarea></div>' +
        '<div class="btn-row"><button class="btn" id="questSubmitSave">Отправить</button>' +
        '<button class="btn btn--ghost" id="questSubmitCancel">Отмена</button></div>', () => {
          document.getElementById('questSubmitCancel').onclick = closeModal;
          document.getElementById('questSubmitSave').onclick = async () => {
            try {
              await api('/character/me/quests/' + questId + '/submit', { method: 'POST', body: {
                note: document.getElementById('questSubmitNote').value.trim() || null,
              }});
              closeModal(); toast('Отправлено на проверку'); startRender(renderCharacter);
            } catch (error) { fail(error); }
          };
        });
    });
  }

  async function renderCharacter(gen) {
    let data = await api('/character/me');

    if (!state.lobbyBranch || !data.branches.some((b) => b.id === state.lobbyBranch)) {
      const withClaimable = data.branches.find((b) => b.claimable_stars > 0);
      state.lobbyBranch = (withClaimable || data.branches[0] || {}).id || null;
    }
    const active = data.outfits.find((o) => o.id === data.active_outfit) || data.outfits[0];

    // Жест приветствия пока сделан только для части образов (см.
    // VIDEO_OUTFITS) — играет при каждом входе во вкладку «Академия», затем
    // плавно сменяется idle-циклом. У остальных образов такого кадра нет,
    // просто картинка. Видео живёт в #avatarHolder, который переключение
    // вкладок ролей ниже не трогает — иначе оно бы перезапускалось при
    // каждом клике.
    const showWave = VIDEO_OUTFITS.indexOf(active.id) !== -1 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    setView(
      '<div class="card character-portrait">' +
      '<div id="avatarHolder" class="character-portrait__frame">' +
      (showWave
        ? '<video src="/static/avatars/' + active.id + '_wave.mp4" poster="' + esc(active.image) + '" id="avatarWaveVideo" autoplay muted playsinline style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:1;transition:opacity .6s ease"></video>' +
          '<video src="/static/avatars/' + active.id + '_idle.mp4" poster="' + esc(active.image) + '" id="avatarIdleVideo" muted playsinline loop style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity .6s ease"></video>'
        : '<img src="' + active.image + '" alt="' + esc(active.label) + '" class="avatar-idle" style="width:100%;height:100%;object-fit:cover;display:block">') +
      '</div>' +
      '<div class="row__sub" id="avatarMeta">' + renderAvatarMeta(data, active) + '</div>' +
      '<button class="btn" id="avatarEdit">Сменить образ</button>' +
      '</div>' +
      (data.academy_enabled ? '<div class="card academy-progress"><div class="card__title">Мой прогресс</div>' +
      '<div class="row__sub">Диаграмма показывает развитие твоих навыков при выполнении заданий</div>' + buildRadarSvg(data.radar) + '</div>' : '') +
      '<div class="card character-quests"><div class="card__title">' + (data.academy_enabled ? 'Задания' : 'Награды') + '</div><div id="questsCard">' + renderQuestsCard(data) + '</div></div>'
    , gen);

    if (showWave) {
      const waveVideo = document.getElementById('avatarWaveVideo');
      const idleVideo = document.getElementById('avatarIdleVideo');
      waveVideo.addEventListener('ended', () => {
        waveVideo.style.opacity = '0';
        idleVideo.style.opacity = '1';
        idleVideo.play().catch(() => {});
      });
    }

    document.getElementById('avatarEdit').onclick = () => outfitPickerModal(data);
    wireQuestsCard(data);
  }

  // --- Магазин (геймификация, MVP) --------------------------------------

  // Товары за рубли, ведущие на внешний магазин. Настоящие стоят первыми и
  // ведут на живую карточку товара; помеченные sample — образцы вёрстки,
  // оставшиеся с тех пор, когда настоящих не было ни одного: у них
  // выдуманные цены, отзывы и ссылка на главную страницу магазина.
  // Отзывы и рейтинг есть только у образцов — у настоящего товара мы их не
  // придумываем, вместо них подписан магазин, куда ведёт ссылка.
  const RUBLE_MERCH = [
    { id: 's-nami-bog', category: 'clothing', icon: '👕', title: 'Футболка «С нами Бог!»',
      price: 4990, oldPrice: null, shop: 'tsargrad.shop',
      fit: 'Обычная посадка', fabric: '100% хлопок', color: 'Чёрная',
      // Первой — спина: на ней вся печать, ради неё футболку и берут.
      // Дальше перёд и бирка. Снимки лежат в webapp/merch/.
      photos: ['/static/merch/s-nami-bog-1.jpg', '/static/merch/s-nami-bog-2.jpg', '/static/merch/s-nami-bog-3.jpg'],
      url: 'https://tsargrad.shop/catalogue/futbolki/futbolka-s-nami-bog' },
    { id: 'georgiy', category: 'clothing', icon: '👕', title: 'Футболка «св. Георгий Победоносец»',
      price: 4990, oldPrice: null, shop: 'tsargrad.shop',
      fit: 'Оверсайз', fabric: '100% хлопок', color: 'Серая',
      // Перёд с иконой первым, потом спина, потом два студийных снимка.
      photos: ['/static/merch/georgiy-1.jpg', '/static/merch/georgiy-2.jpg',
               '/static/merch/georgiy-3.jpg', '/static/merch/georgiy-4.jpg'],
      url: 'https://tsargrad.shop/catalogue/futbolki/futbolka-sv-georgii-pobedonosets' },
    { id: 'krest', category: 'clothing', icon: '👕', title: 'Футболка «Цареградский крест»',
      price: 4990, oldPrice: null, shop: 'tsargrad.shop',
      fit: 'Оверсайз', fabric: '95% хлопок, 5% эластан', color: 'Белая',
      photos: ['/static/merch/krest-1.jpg', '/static/merch/krest-2.jpg', '/static/merch/krest-3.jpg'],
      url: 'https://tsargrad.shop/catalogue/futbolki/futbolka-tsaregradskii-krest-lik-sv-georgiya-pobedonostsa' },
    // Образцы одежды убраны: рядом с настоящими футболками выдуманное худи со
    // ссылкой на главную Ozon выглядело обманом. В «Книгах» настоящих товаров
    // пока нет, там образцы остаются — и помечены как образцы.
    { id: 'ozon-books', category: 'books', icon: '📚', title: 'Книги на Ozon', price: null, shop: 'Ozon', fit: 'Подборка книг', fabric: 'Цена на странице магазина', url: 'https://ozon.ru/t/v0uWGiY' },
    { id: 'empire-malofeev', category: 'books', icon: '📖', title: 'Империя. Книга 1 — К. В. Малофеев', price: null, shop: 'Литрес', fit: 'Электронная книга', fabric: 'Цена на странице магазина', url: 'https://www.litres.ru/book/konstantin-malofeev/imperiya-kniga-1-66834413/' },
  ];
  const RUBLE_FILTERS = [['clothing', 'Одежда'], ['books', 'Книги']];
  const TOKEN_FILTERS = [['outfit', 'Скины'], ['physical', 'Мерч']];

  function tokenCard(item, purchasesOpen) {
    // Пока покупка закрыта, вместо кнопки — цена и куда идти. Цену прячем
    // не зря: человек копит именно на неё, и убрать её значило бы отнять
    // смысл у звёзд, пока магазин настраивается.
    const bottom = item.owned
      ? '<div class="row__sub" style="margin-top:var(--space-8)">Куплено</div>'
      : !purchasesOpen
      ? '<div class="row__sub" style="margin-top:var(--space-8)">' + item.price + ' ⭐ · пока недоступно</div>'
      : '<button class="btn btn--small' + (item.affordable ? '' : ' btn--ghost') +
        '" data-buy-item="' + item.id + '" style="margin-top:var(--space-8);width:100%"' + (item.affordable ? '' : ' disabled') + '>Купить за ' + item.price + ' ⭐</button>';
    // У вещи со снимками картинка открывается на весь экран — рассмотреть,
    // за что отдаёшь звёзды. У образа этого не нужно: его и так примеряют.
    const photos = item.photos || [];
    return (
      '<div class="ozon-card">' +
      (photos.length ? '<button type="button" class="ozon-card__img" data-token-photos="' + esc(item.id) + '" aria-label="Посмотреть фотографии: ' + esc(item.label) + '">' : '<div class="ozon-card__img">') +
      (photos.length
        ? '<img src="' + esc(photos[0]) + '" alt="' + esc(item.label) + '" class="ozon-card__photo">'
        : item.image
        ? '<img src="' + item.image + '" alt="' + esc(item.label) + '" style="width:100%;height:100%;object-fit:contain' + (item.owned ? '' : ';filter:grayscale(.3)') + '">'
        : '🎁') +
      (photos.length ? '</button>' : '</div>') +
      '<div class="ozon-card__title">' + esc(item.label) + '</div>' +
      '<div class="ozon-card__rating">' + esc(item.description) + '</div>' +
      bottom +
      '</div>'
    );
  }

  async function shopTokensBody() {
    const data = await api('/shop');
    if (!state.shopFilter) state.shopFilter = TOKEN_FILTERS[0][0];
    const filterTabs = '<div class="chips" style="margin-bottom:var(--space-12)">' +
      TOKEN_FILTERS.map((f) => '<button type="button" class="chip' + (state.shopFilter === f[0] ? ' chip--active' : '') +
        '" data-shop-filter="' + f[0] + '">' + f[1] + '</button>').join('') + '</div>';
    const filtered = data.items.filter((item) => item.kind === state.shopFilter);
    return {
      html: '<div class="card" style="text-align:center"><div class="card__title">Баланс</div><div style="font-size:22px">⭐ ' + data.stars + '</div></div>' +
        (data.purchases_open ? '' :
          '<div class="notice">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.01"></path></svg>' +
          '<div>' + esc(data.closed_hint || 'Покупка за звёзды пока недоступна') + '</div></div>') +
        filterTabs + '<div class="ozon-grid">' +
        filtered.map((item) => tokenCard(item, data.purchases_open)).join('') + '</div>',
      wire: () => {
        on('[data-shop-filter]', 'click', (event) => {
          state.shopFilter = event.currentTarget.dataset.shopFilter;
          startRender(renderShop);
        });
        on('[data-token-photos]', 'click', (event) => {
          const found = data.items.find((i) => String(i.id) === event.currentTarget.dataset.tokenPhotos);
          if (found) photoViewer(found.photos.map((url) => ({url,description:found.label})), 0, event.currentTarget);
        });
        on('[data-buy-item]', 'click', async (event) => {
          const itemId = event.currentTarget.dataset.buyItem;
          try {
            await api('/shop/' + itemId + '/buy', { method: 'POST' });
            toast('Покупка совершена');
            startRender(renderShop);
          } catch (error) { fail(error); }
        });
      },
    };
  }

  function rubleMerchCard(item) {
    const discountPct = item.oldPrice ? Math.round((1 - item.price / item.oldPrice) * 100) : null;
    // Подпись под ценой: у образца — выдуманный рейтинг, у настоящего товара
    // магазин и краткое описание. Отзывов у него нет, и рисовать их нечем.
    const foot = item.sample
      ? '★ ' + item.rating + ' · ' + item.reviews + ' отзывов'
      : esc(item.fit) + ' · ' + esc(item.fabric);
    const photos = item.photos || [];
    // У кого есть снимки — карточка открывает товар со всеми фотографиями,
    // у образца открывать нечего, он так и остаётся ссылкой наружу.
    const tag = photos.length ? 'div' : 'a';
    const attrs = photos.length
      ? ' data-merch="' + esc(item.id) + '"'
      : ' href="' + esc(item.url) + '" target="_blank" rel="noopener" data-ext="' + esc(item.url) + '"';
    return (
      '<' + tag + ' class="ozon-card"' + attrs + '>' +
      '<div class="ozon-card__img">' +
      (photos.length
        ? '<img src="' + esc(photos[0]) + '" alt="' + esc(item.title) + '" class="ozon-card__photo">'
        : item.icon) +
      (item.sample ? '<span class="ozon-card__discount ozon-card__discount--sample">образец</span>'
        : discountPct ? '<span class="ozon-card__discount">-' + discountPct + '%</span>' : '') + '</div>' +
      '<div class="ozon-card__price">' +
      '<span class="ozon-card__price-now">' + (item.price == null ? esc(item.shop) : item.price + ' ₽') + '</span>' +
      (item.oldPrice ? '<span class="ozon-card__price-old">' + item.oldPrice + ' ₽</span>' : '') +
      '</div>' +
      '<div class="ozon-card__title">' + esc(item.title) + '</div>' +
      '<div class="ozon-card__rating">' + foot + '</div>' +
      '</' + tag + '>'
    );
  }

  // Карточка товара: все снимки подряд, цена и одна кнопка — в магазин.
  // Купить внутри приложения нельзя, деньги идут мимо нас, и делать вид, что
  // покупка происходит здесь, было бы враньём.
  function merchModal(item) {
    modal(item.title,
      '<div class="merch-shots">' +
      (item.photos || []).map((src, i) =>
        '<img src="' + esc(src) + '" alt="' + esc(item.title) + ' — снимок ' + (i + 1) + '" class="merch-shots__img">').join('') +
      '</div>' +
      '<div class="card">' +
      '<div class="row"><div class="row__main">Цена</div><div class="row__side">' + item.price + ' ₽</div></div>' +
      '<div class="row"><div class="row__main">Посадка</div><div class="row__side">' + esc(item.fit) + '</div></div>' +
      '<div class="row"><div class="row__main">Состав</div><div class="row__side">' + esc(item.fabric) + '</div></div>' +
      '<div class="row"><div class="row__main">Цвет</div><div class="row__side">' + esc(item.color) + '</div></div>' +
      '<div class="row"><div class="row__main">Магазин</div><div class="row__side">' + esc(item.shop) + '</div></div>' +
      '</div>' +
      '<div class="btn-row"><button class="btn" id="merchOpen">Открыть в магазине</button>' +
      '<button class="btn btn--ghost" id="merchClose">Закрыть</button></div>',
      () => {
        document.getElementById('merchClose').onclick = closeModal;
        document.getElementById('merchOpen').onclick = () => {
          if (tg && typeof tg.openLink === 'function') tg.openLink(item.url);
          else window.open(item.url, '_blank', 'noopener');
        };
      });
  }

  function shopRublesBody() {
    if (!state.shopFilter) state.shopFilter = RUBLE_FILTERS[0][0];
    const filterTabs = '<div class="chips" style="margin-bottom:var(--space-12)">' +
      RUBLE_FILTERS.map((f) => '<button type="button" class="chip' + (state.shopFilter === f[0] ? ' chip--active' : '') +
        '" data-shop-filter="' + f[0] + '">' + f[1] + '</button>').join('') + '</div>';
    const filtered = RUBLE_MERCH.filter((item) => item.category === state.shopFilter);
    const samples = filtered.filter((item) => item.sample).length;
    return {
      // Пока настоящих товаров мало, честнее сказать, сколько тут образцов,
      // чем объявлять ненастоящим весь раздел: одна карточка уже живая.
      html: (samples
        ? '<div class="empty" style="margin-bottom:var(--space-12)">Помеченные «образец» — пример вёрстки: цены и ссылки у них ненастоящие</div>'
        : '') +
        filterTabs + '<div class="ozon-grid">' + filtered.map(rubleMerchCard).join('') + '</div>',
      wire: () => {
        on('[data-shop-filter]', 'click', (event) => {
          state.shopFilter = event.currentTarget.dataset.shopFilter;
          startRender(renderShop);
        });
        // Внутри Телеграма обычная ссылка в новой вкладке открывается не
        // всегда — у мини-приложения для этого свой вызов.
        on('[data-ext]', 'click', (event) => {
          if (!tg || typeof tg.openLink !== 'function') return;
          event.preventDefault();
          tg.openLink(event.currentTarget.dataset.ext);
        });
        on('[data-merch]', 'click', (event) => {
          const found = RUBLE_MERCH.find((i) => i.id === event.currentTarget.dataset.merch);
          if (found) merchModal(found);
        });
      },
    };
  }

  async function renderShop(gen) {
    if (!state.shopTab) state.shopTab = 'tokens';
    const tabsHtml = '<div class="chips" style="margin-bottom:var(--space-12)">' +
      '<button type="button" class="chip' + (state.shopTab === 'tokens' ? ' chip--active' : '') + '" data-shop-tab="tokens">За звёзды</button>' +
      '<button type="button" class="chip' + (state.shopTab === 'rubles' ? ' chip--active' : '') + '" data-shop-tab="rubles">Рубли</button>' +
      '</div>';
    const body = state.shopTab === 'tokens' ? await shopTokensBody() : shopRublesBody();
    setView((state.cabinetMode === 'personal' ? '<header class="shop-header"><button class="btn-icon" data-section-go="profile" aria-label="Вернуться в профиль" title="В профиль">' + tabIcon('arrowLeft') + '</button><h1>Магазин</h1></header>' : '') + tabsHtml + body.html, gen);
    on('[data-shop-tab]', 'click', (event) => {
      state.shopTab = event.currentTarget.dataset.shopTab;
      state.shopFilter = null;
      startRender(renderShop);
    });
    body.wire();
  }

  // --- Новости --------------------------------------------------------------
  // Писать может любой, видят все. Роль решает не аудиторию, а подпись под
  // постом, поэтому в форме показываем строку «опубликуется как»
  // (services/news.py::byline_for).

  // --- Лента новостей ---------------------------------------------------------
  // Работает как канал: посты снизу вверх по времени, экран открывается на
  // свежем, реакции и счётчик просмотров под постом. У участника этой же
  // лентой служит «Главная» — над ней закреплены его личные карточки.

  async function openLinkedPost(id) {
    const checkpoint = pendingUiCheckpoint();
    try {
      const data = await api('/news/posts/' + id + feedScope());
      if (!isUiCheckpointCurrent(checkpoint)) return;
      const item = data.items && data.items[0];
      if (!item) throw new Error('Публикация недоступна');
      if (item.content_kind === 'article') { await articleUI.open(id); return; }
      modal('Публикация', '<div id="linkedPost">' + newsPostHtml(item, data.reaction_set || [], false) + '</div>', root => {
        const node = root.querySelector('[data-post]');
        node.querySelector('.post__text')?.classList.remove('post__text--clamped');
        node.querySelector('.post__more')?.remove();
        wirePost(node, data);
      });
      api('/news/views', {method:'POST', body:{post_ids:[id]}}).catch(() => {});
    } catch (error) {
      if (!isUiCheckpointCurrent(checkpoint)) return;
      const unavailable = [403,404].includes(error.status);
      modal(unavailable ? 'Публикация недоступна' : 'Публикация не загрузилась',
        '<p>' + (unavailable ? 'Её удалили или доступ к ней изменился.' : 'Проверьте соединение и попробуйте ещё раз.') + '</p>' +
        '<div class="btn-row">' + (unavailable ? '' : '<button type="button" class="btn" id="linkedPostRetry">Повторить</button>') +
        '<button type="button" class="btn btn--ghost" id="linkedPostClose">К новостям</button></div>', root => {
          const retry = root.querySelector('#linkedPostRetry');
          if (retry) retry.onclick = () => { closeModal(true); openLinkedPost(id); };
          root.querySelector('#linkedPostClose').onclick = closeModal;
        });
    }
  }

  async function renderHome(gen) { return renderFeed(gen); }
  async function renderNews(gen) { return renderFeed(gen); }

  async function articleIdentities() {
    const choices = [{official:false}];
    if (meHasRole('superuser') || meHasRole('federal') || state.me.cell) choices.unshift({official:true});
    if (!state.me.cell) (state.me.regions || []).forEach((r) => choices.push({official:true, regionId:r.id}));
    return Promise.all(choices.map(async (c) => {
      const info = await api('/news/byline?official=' + c.official + (c.regionId ? '&region_id=' + c.regionId : ''));
      return Object.assign({}, c, {label:info.byline, kind:info.byline_kind, audience:info.audience,
        media_limits:{max_bytes:info.photo_max_bytes || 25*1024*1024, max_photos:info.photo_limit || 10}});
    }));
  }

  let loadedArticleUI;
  async function articleAction(method, args) {
    if (typeof window.CabinetArticles !== 'function') {
      modal('Статьи', '<p role="status">Открываем статьи…</p>');
      const checkpoint = pendingUiCheckpoint();
      try { await ensureWorkspace('articles', () => typeof window.CabinetArticles === 'function'); }
      catch (error) {
        if (!isUiCheckpointCurrent(checkpoint)) return;
        modal('Статьи', '<p role="status">Не удалось открыть статьи. Проверьте соединение и повторите попытку.</p>' +
          '<button type="button" class="btn" id="articleModuleRetry">Повторить</button>', root => {
            root.querySelector('#articleModuleRetry').onclick = () => articleAction(method, args).catch(fail);
          });
        return;
      }
      if (!isUiCheckpointCurrent(checkpoint)) return;
      closeModal(true);
    }
    if (!loadedArticleUI) loadedArticleUI = window.CabinetArticles({api, esc, toast, modal, closeModal, on, photoViewer, pushBackLayer, pendingUiCheckpoint, isUiCheckpointCurrent,
      identities:articleIdentities,
      canEdit:() => state.cabinetMode !== 'personal',
      refreshFeed:() => startRender(renderFeed),
    });
    return loadedArticleUI[method](...args);
  }
  const articleUI = {
    open: (...args) => articleAction('open', args),
    create: (...args) => articleAction('create', args),
    drafts: (...args) => articleAction('drafts', args),
  };

  // Личный кабинет — не место для управления чужим. Сервер решает то же самое
  // сам (services/news.py::can_delete_post), это лишь говорит ему, откуда
  // смотрят: одна и та же лента открывается из обоих кабинетов.
  function feedScope() {
    return state.cabinetMode === 'personal' ? '?personal=true' : '';
  }

  async function acknowledgeSection(section, cursor, regionId) {
    if (!cursor) return;
    try {
      await api('/me/seen', {method:'POST', body:{section:section, cursor:cursor, region_id:regionId || null}});
      state.me = await api('/me'); renderTabs(); renderCabinetSwitch();
    } catch (error) { console.warn('Не удалось сохранить просмотр раздела'); }
  }

  const feedViews = new Map();

  async function renderFeed(gen) {
    const data = await api('/news' + feedScope());
    if (gen !== viewGen) throw STALE_RENDER;
    renderedPosts = 0;
    const scope = screenScopeKey();
    if (!feedViews.has(scope)) feedViews.set(scope, {filter:'all', query:'', searching:false});
    const prefs = feedViews.get(scope);

    // Разделителей по дням больше нет: время у каждого поста теперь со днём
    // («сегодня в 18:20», «22 авг в 14:05»), и плашка между постами только
    // рвала ленту пополам.

    const posts = data.items.map(item => newsPostHtml(item, data.reaction_set || [])).join('');
    const emptyFeed = state.cabinetMode === 'personal'
      ? '<section class="card feed-empty"><span class="feed-empty__icon">' + tabIcon('news') + '</span>' +
        '<h2 class="card__title">Новостей пока нет</h2><p class="row__sub">Здесь будут публикации Братства.</p>' +
        '<div class="btn-row"><button class="btn" data-section-go="character">Академия</button>' +
        '<button class="btn btn--ghost" data-section-go="myEvents">События</button></div></section>'
      : '<div class="empty">Новостей пока нет</div>';
    const createPost = data.can_post ? (data.items.length
      ? '<button type="button" class="btn-icon btn-icon--accent" id="addNews" aria-label="Создать публикацию" title="Создать публикацию">' + tabIcon('plus') + '</button>'
      : '<button type="button" class="btn" id="addNews">Создать публикацию</button>') : '';

    setView(
      (data.items.length ? '<div class="feed-toolbar">' +
      ('<div class="chips feed-filters" aria-label="Вид публикаций"><button class="chip" data-feed-filter="all">Все</button><button class="chip" data-feed-filter="articles">Статьи</button></div>') +
      '<div class="feed-toolbar__actions">' +
      (data.items.length ? '<button type="button" class="btn-icon" id="feedSearchToggle" aria-label="Поиск по ленте" title="Поиск по ленте" aria-controls="feedSearchBox">' + tabIcon('search') + '</button>' : '') +
      createPost + '</div></div>' : '') +
      (data.items.length ? '<div id="feedSearchBox" hidden><div class="field"><label class="sr-only" for="feedQuery">Поиск по ленте</label>' +
        '<input type="search" id="feedQuery" maxlength="128" placeholder="Название или текст" autocomplete="off" enterkeyhint="search"' +
        ' aria-describedby="feedSearchScope"></div>' +
        '<p class="row__sub" id="feedSearchScope">По всем новостям и статьям</p>' +
        '</div><p id="feedMatchCount" class="row__sub" role="status"></p><div class="feed" id="feedRecent">' + posts + '</div>' +
        '<button type="button" class="btn btn--ghost" id="olderNews" hidden>Более ранние публикации</button><p class="row__sub" id="olderNewsStatus" role="status" hidden></p>' +
        '<div class="feed" id="feedArchive" aria-label="Найденные публикации" hidden></div>' +
        '<div id="feedSearchActions" class="btn-row" hidden><button type="button" class="btn btn--ghost" id="feedSearchMore" hidden>Показать ещё</button>' +
        '<button type="button" class="btn btn--ghost" id="feedSearchRetry" hidden>Повторить поиск</button></div>' +
        '<div class="card feed-empty" id="feedSearchEmpty" hidden><h2 class="card__title" role="status" id="feedEmptyTitle"></h2>' +
        '<button type="button" class="btn btn--small btn--ghost" id="feedSearchReset">Очистить запрос</button></div>' : emptyFeed + createPost)
    , gen);

    if (data.can_post) document.getElementById('addNews').onclick = () => modal('Создать',
      '<div class="more-list"><button class="more-list__item" id="newPost">' + tabIcon('news') +
      '<span>' + (newsDrafts.get(scope)?.error ? 'Продолжить черновик новости' : 'Новость') + '</span></button>' +
      '<button class="more-list__item" id="newArticle">' + tabIcon('book') + '<span>Статья</span></button>' +
      '<button class="more-list__item" id="articleDrafts">' + tabIcon('documents') + '<span>Черновики</span></button></div>', () => {
        on('#newPost', 'click', () => { closeModal(true); return newsForm(); });
        on('#newArticle', 'click', () => { closeModal(true); return articleUI.create(); });
        on('#articleDrafts', 'click', () => { closeModal(true); return articleUI.drafts(); });
      });
    const root = view();
    const nodes = Array.from(root.querySelectorAll('.post[data-post]'));
    let stopViews = wireFeed(data, nodes);
    let timer = null, controller = null, sequence = 0;
    let rememberArchive = () => {};
    disconnectFeed = () => {
      rememberArchive();
      clearTimeout(timer);
      sequence++;
      if (controller) controller.abort();
      stopViews();
    };
    const toggle = root.querySelector('#feedSearchToggle');
    if (!toggle) return;
    const filters = Array.from(root.querySelectorAll('[data-feed-filter]'));
    const field = root.querySelector('#feedQuery'), box = root.querySelector('#feedSearchBox');
    const status = root.querySelector('#feedMatchCount'), empty = root.querySelector('#feedSearchEmpty');
    const recent = root.querySelector('#feedRecent'), archive = root.querySelector('#feedArchive');
    const older = root.querySelector('#olderNews'), olderStatus = root.querySelector('#olderNewsStatus');
    let hasOlder = Boolean(data.has_more), olderBusy = false;
    const more = root.querySelector('#feedSearchMore'), retry = root.querySelector('#feedSearchRetry');
    const actions = root.querySelector('#feedSearchActions');
    let results = {items:[], reaction_set:[]}, nextOffset = null, retryAppend = false, seen = false;
    const current = () => gen === viewGen && scope === screenScopeKey() && archive.isConnected;
    const archiveMode = () => Boolean(prefs.query.trim()) || prefs.filter === 'articles';
    let restoring = prefs.bookmark || null, loadedThrough = 0;
    let recentMark = prefs.recentBookmark || null;
    const stopRestoring = () => { restoring = null; recentMark = null; };
    const interrupts = ['wheel','touchstart','pointerdown','keydown'];
    interrupts.forEach(name => window.addEventListener(name, stopRestoring, {passive:true}));
    rememberArchive = () => {
      interrupts.forEach(name => window.removeEventListener(name, stopRestoring));
      if (!archiveMode() && !recentMark) {
        const top = Math.max(0, document.querySelector('.topbar')?.getBoundingClientRect().bottom || 0);
        const anchor = nodes.find(node => node.getBoundingClientRect().bottom > top);
        if (anchor) prefs.recentBookmark = {id:anchor.dataset.post, offset:anchor.getBoundingClientRect().top,
          through:Math.min(nodes.length, nodes.indexOf(anchor) + 10)};
      }
      if (!archiveMode() || !loadedThrough || restoring) return;
      const inset = Math.max(0, document.querySelector('.topbar')?.getBoundingClientRect().bottom || 0);
      const anchor = Array.from(archive.children).find(card => card.getBoundingClientRect().bottom > inset);
      prefs.bookmark = {through:loadedThrough, id:anchor?.dataset.post, offset:anchor?.getBoundingClientRect().top, y:window.scrollY};
    };

    function cancelSearch() {
      clearTimeout(timer);
      sequence++;
      if (controller) controller.abort();
      controller = null;
    }
    async function loadOlder() {
      if (!hasOlder || olderBusy || !current() || archiveMode()) return;
      const last = data.items[data.items.length-1];
      if (!last) return;
      olderBusy = true; older.disabled = true; olderStatus.hidden = true;
      try {
        const params = new URLSearchParams({before_time:last.created_at,before_id:String(last.id)});
        if (state.cabinetMode === 'personal') params.set('personal','true');
        const page = await api('/news?' + params);
        if (!current() || archiveMode()) return;
        const known = new Set(data.items.map(item => item.id));
        const fresh = page.items.filter(item => !known.has(item.id));
        data.items.push(...fresh);
        const fragment = document.createElement('template');
        fragment.innerHTML = fresh.map(item => newsPostHtml(item,data.reaction_set || [])).join('');
        const appended = Array.from(fragment.content.children);
        recent.append(fragment.content);
        appended.forEach(node => wirePost(node,data)); nodes.push(...appended);
        stopViews(); stopViews = wireFeed(data,nodes,false);
        hasOlder = Boolean(page.has_more && fresh.length); older.hidden = !hasOlder;
        if (!hasOlder && !recentMark) {olderStatus.textContent = 'Показаны все публикации'; olderStatus.hidden = false;}
      } catch {
        if (current() && !archiveMode()) {
          olderStatus.textContent = 'Не удалось загрузить публикации. Попробуйте ещё раз.'; olderStatus.hidden = false;
        }
        recentMark = null;
      } finally {olderBusy = false; older.disabled = false;}
    }
    older.onclick = () => loadOlder();
    async function restoreChronology() {
      while (recentMark && current() && !archiveMode() && hasOlder && (nodes.length < recentMark.through ||
             (!nodes.some(n => n.dataset.post === recentMark.id) && nodes.length < recentMark.through + 50))) await loadOlder();
      if (!recentMark || !current() || archiveMode()) return;
      const anchor = nodes.find(n => n.dataset.post === recentMark.id);
      if (anchor) window.scrollBy({top:anchor.getBoundingClientRect().top - recentMark.offset, behavior:'instant'});
      recentMark = null;
    }
    function observeResults(newNodes) {
      stopViews();
      newNodes.forEach(node => wirePost(node, results));
      stopViews = wireFeed(results, Array.from(archive.querySelectorAll('.post[data-post]')), false);
    }
    async function searchArchive(append) {
      if (!current()) return;
      cancelSearch();
      const ticket = sequence;
      controller = new AbortController();
      const signal = controller.signal;
      const params = new URLSearchParams({
        query:prefs.query.trim(), kind:prefs.filter, offset:String(append ? nextOffset : 0), limit:'20',
      });
      if (state.cabinetMode === 'personal') params.set('personal', 'true');
      retryAppend = append;
      more.disabled = true;
      retry.hidden = true;
      actions.hidden = !append;
      empty.hidden = true;
      archive.setAttribute('aria-busy', 'true');
      status.textContent = 'Поиск…';
      try {
        const found = await api('/news/search?' + params, {signal:signal});
        if (signal.aborted || ticket !== sequence || !current()) return;
        const existing = new Set(results.items.map(item => item.id));
        const fresh = append ? found.items.filter(item => !existing.has(item.id)) : found.items;
        if (!append) {
          stopViews();
          archive.replaceChildren();
          results = {items:[], reaction_set:found.reaction_set || []};
        }
        results.items.push(...fresh);
        loadedThrough = Number(params.get('offset')) + found.items.length;
        results.query = prefs.query.trim();
        const fragment = document.createElement('template');
        fragment.innerHTML = fresh.map(item => newsPostHtml(item, results.reaction_set)).join('');
        const newNodes = Array.from(fragment.content.children);
        archive.append(fragment.content);
        window.CabinetGlassMotion?.results(newNodes);
        observeResults(newNodes);
        nextOffset = found.has_more ? found.next_offset : null;
        more.hidden = nextOffset === null;
        more.disabled = false;
        actions.hidden = more.hidden;
        empty.hidden = results.items.length > 0;
        status.textContent = results.items.length
          ? (nextOffset === null ? 'Найдено публикаций — ' : 'Показано публикаций — ') + results.items.length
          : '';
        if (!results.items.length) {
          root.querySelector('#feedEmptyTitle').textContent = prefs.filter === 'articles'
            ? (prefs.query.trim() ? 'Статей по этому запросу нет' : 'Статей пока нет') : 'Ничего не найдено';
          root.querySelector('#feedSearchReset').hidden = !prefs.query.trim();
        }
        const mark = restoring;
        if (mark && nextOffset !== null && loadedThrough < mark.through && nextOffset > Number(params.get('offset'))) {
          return searchArchive(true);
        }
        if (mark) requestAnimationFrame(() => {
          if (!current() || mark !== restoring) return;
          const anchor = Array.from(archive.children).find(card => card.dataset.post === mark.id);
          const top = anchor ? window.scrollY + anchor.getBoundingClientRect().top - mark.offset : mark.y;
          window.scrollTo({top, behavior:'instant'});
          restoring = null;
        });
      } catch (error) {
        if (signal.aborted || ticket !== sequence || !current()) return;
        status.textContent = 'Не удалось выполнить поиск. Проверьте соединение и повторите.';
        retry.hidden = false;
        more.hidden = true;
        actions.hidden = false;
      } finally {
        if (ticket === sequence && current()) archive.setAttribute('aria-busy', 'false');
      }
    }
    function filterFeed(immediate, returning = false) {
      cancelSearch();
      if (!returning) { restoring = null; delete prefs.bookmark; }
      loadedThrough = 0;
      root.querySelector('#feedSearchScope').textContent = prefs.filter === 'articles' ? 'По всем статьям' : 'По всем новостям и статьям';
      filters.forEach(button => {
        const selected = button.dataset.feedFilter === prefs.filter;
        button.classList.toggle('chip--active', selected);
        button.setAttribute('aria-pressed', String(selected));
      });
      const searching = archiveMode();
      recent.hidden = searching;
      older.hidden = searching || !hasOlder; olderStatus.hidden = true;
      archive.hidden = !searching;
      stopViews();
      results = {items:[], reaction_set:[]};
      nextOffset = null;
      archive.replaceChildren();
      empty.hidden = true;
      actions.hidden = true;
      if (searching) {
        status.textContent = 'Поиск…';
        if (immediate) searchArchive(false);
        else timer = setTimeout(() => searchArchive(false), 300);
      } else {
        status.textContent = '';
        archive.setAttribute('aria-busy', 'false');
        stopViews = wireFeed(data, nodes, false);
        if (!seen) {
          seen = true;
          acknowledgeSection('news', data.seen_cursor);
        }
      }
    }
    function showSearch(open, returning = false) {
      prefs.searching = open;
      box.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      syncTelegramBack();
      toggle.setAttribute('aria-label', open ? 'Закрыть поиск' : 'Поиск по всем публикациям');
      toggle.title = toggle.getAttribute('aria-label');
      if (!open) prefs.query = '';
      field.value = prefs.query;
      filterFeed(true, returning);
    }
    function toggleSearch(open) {
      const applySearchState = () => showSearch(open);
      if (window.CabinetGlassMotion) window.CabinetGlassMotion.search(toggle, field.parentElement, open, applySearchState);
      else applySearchState();
      if (prefs.searching) field.focus(); else toggle.focus({preventScroll:true});
    }
    toggle.onclick = () => toggleSearch(!prefs.searching);
    field.oninput = event => {
      prefs.query = field.value;
      if (!event.isComposing) filterFeed(false);
    };
    field.oncompositionend = () => { prefs.query = field.value; filterFeed(false); };
    field.onkeydown = event => {
      if (event.key === 'Escape') { event.preventDefault(); toggleSearch(false); }
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        if (archiveMode()) searchArchive(false);
        field.blur();
      }
    };
    root.querySelector('#feedSearchReset').onclick = () => {
      field.value = ''; prefs.query = ''; filterFeed(true); field.focus();
    };
    more.onclick = () => { if (nextOffset !== null && !more.disabled) searchArchive(true); };
    retry.onclick = () => searchArchive(retryAppend);
    filters.forEach(button => {
      button.onclick = () => {
        if (prefs.filter === button.dataset.feedFilter) return;
        prefs.filter = button.dataset.feedFilter;
        filterFeed(true);
      };
    });
    showSearch(prefs.searching, true);
    if (recentMark && !archiveMode()) requestAnimationFrame(restoreChronology);
  }

  function newsPostHtml(item, reactionSet, showActionsMenu = true) {
    const reactions = item.reactions || [];
    const liked = reactions.find((r) => r.emoji === '❤️' && r.mine);
    const likeCount = reactions.reduce((sum, r) => sum + r.count, 0);

    // Шапка: круглый аватар и подпись сверху. Профиль по ней не открывается
    // ни у кого — в ленте теперь говорит ячейка, отделение или Братство, и за
    // подписью стоит организация, а не человек. Ходить из ленты в чужие
    // карточки стало незачем.
    const head = '<div class="post__head">' +
      '<div class="post__author post__author--static">' +
      avatarHtml(item.avatar, item.byline) +
      '<span class="post__identity"><span class="post__byline">' + esc(item.byline || item.author_name || '') + '</span>' +
      '<time class="post__time" datetime="' + esc(item.created_at || '') + '">' + timeRu(item.created_at) + '</time></span>' +
      '</div>' +
      (showActionsMenu && window.CabinetGlassMotion ? '<button type="button" class="btn-icon motion-post-trigger" data-motion-post-menu aria-label="Действия с публикацией" aria-expanded="false">⋯</button>' : '') +
      (item.can_delete
        ? '<button type="button" class="post__menu" data-del-news="' + item.id + '" aria-label="Удалить публикацию" title="Удалить публикацию">' + tabIcon('trash') + '</button>'
        : '') +
      '</div>';

    // Комментарии убраны: лента — объявления движения, а не обсуждение.
    // Отклик остался один, безымянный, — сердце. Оно говорит «прочитал и
    // согласен», не втягивая в разговор.
    const actions = '<div class="post__actions">' +
      '<button type="button" class="act' + (liked ? ' act--on' : '') + '" data-like="' + item.id + '" aria-label="Поддержать публикацию" aria-pressed="' + Boolean(liked) + '">' +
      iconLike(Boolean(liked)) + '<span class="sr-only">Поддержать публикацию</span><span>' + (likeCount || '') + '</span></button>' +
      '<span class="act act--views">' + iconEye() + '<span>' + (item.views || 0) + '</span></span>' +
      '</div>';

    const isArticle = item.content_kind === 'article';
    const articleCover = (item.photos || []).find((p) => p.id === item.cover_photo_id);
    const excerpt = item.search_excerpt ? '<span class="post__search-excerpt">' + esc(item.search_excerpt) + '</span>' : '';
    const articleCard = '<button type="button" class="article-teaser" data-read-article="' + item.id + '">' +
      (articleCover ? '<img class="article-teaser__cover" src="' + esc(articleCover.url) + '" alt="" loading="lazy">' : '') +
      '<span class="article-teaser__body"><span class="article-kicker">Статья</span><span class="article-teaser__title">' + esc(item.article_title || item.text) + '</span>' +
      (item.article_summary ? '<span class="article-teaser__summary">' + esc(item.article_summary) + '</span>' : '') +
      '<span class="article-teaser__read">Читать статью <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h16M14 6l6 6-6 6"/></svg></span></span></button>' +
      (excerpt ? '<button type="button" class="post__search-excerpt post__excerpt-link" data-read-excerpt="' + item.id + '"><span class="sr-only">Открыть найденный фрагмент. </span>' + esc(item.search_excerpt) + '</button>' : '');
    return '<div class="post' + (isArticle ? ' post--article' : '') + '" data-post="' + item.id + '">' +
      head +
      (isArticle ? articleCard : (excerpt ? '<div class="post__body">' + excerpt + '</div>' : '') +
        (item.article_title ? '<h2 class="post__title">' + esc(item.article_title) + '</h2>' : '') +
        (item.text ? postTextHtml(item) : '') + newsPhotosHtml(item)) +
      actions +
      '</div>';
  }

  // Длинный пост в ленте сворачиваем. Порог по числу знаков, а не по высоте:
  // высоту до отрисовки не знать, а перемерять каждый пост после — дёргать
  // вёрстку. Восемь строк примерно и есть эти четыреста знаков.
  const POST_CLAMP_CHARS = 400;

  function linkedNewsText(value) {
    const text = String(value || '');
    const matches = text.matchAll(/https?:\/\/[^\s<>"'«»]+|@[a-z][a-z0-9_]{3,30}[a-z0-9_]\b/gi);
    let html = '', start = 0;
    for (const match of matches) {
      let label = match[0].replace(/[.,!?;:]+$/,'');
      if (label.startsWith('@') && match.index && /[\wа-яё@]/i.test(text[match.index-1])) continue;
      while (label.endsWith(')') && (label.match(/\)/g)||[]).length > (label.match(/\(/g)||[]).length) label = label.slice(0,-1);
      let url;
      try { url = new URL(label.startsWith('@') ? 'https://t.me/' + label.slice(1) : label); } catch { continue; }
      if (!['https:','http:'].includes(url.protocol) || url.username || url.password) continue;
      html += esc(text.slice(start,match.index)) + '<a href="' + esc(url.href) + '" rel="noopener noreferrer" target="_blank">' + esc(label) + '</a>';
      start = match.index + label.length;
    }
    return html + esc(text.slice(start));
  }

  function postTextHtml(item) {
    const long = (item.text || '').length > POST_CLAMP_CHARS;
    return '<div class="post__body">' +
      '<div class="post__text' + (long ? ' post__text--clamped' : '') + '">' + linkedNewsText(item.text) + '</div>' +
      (long ? '<button type="button" class="post__more" data-more="' + item.id + '">Показать ещё</button>' : '') +
      '</div>';
  }

  // Круглый аватар; если его нет — кружок с первой буквой подписи.
  function avatarHtml(url, name) {
    if (url) return '<img class="avatar" src="' + url + '" alt="">';
    const letter = ((name || '?').trim()[0] || '?').toUpperCase();
    return '<span class="avatar avatar--letter">' + esc(letter) + '</span>';
  }

  function iconLike(filled) {
    return '<svg viewBox="0 0 24 24" fill="' + (filled ? 'currentColor' : 'none') +
      '" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M7 21V10l4.5-7a2 2 0 0 1 2.9 2.4L13 9h5.4a2 2 0 0 1 2 2.5l-1.7 7A2.5 2.5 0 0 1 16.2 21z"/>' +
      '<path d="M7 10H4v11h3"/></svg>';
  }

  function iconEye() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" ' +
      'stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6-10-6-10-6z"/>' +
      '<circle cx="12" cy="12" r="2.5"/></svg>';
  }

  // Альбом как в Telegram: одна во всю ширину, две в ряд, три — крупная
  // слева и две справа, четыре и больше — сетка с «+N» на последней.
  // eager у первых постов: приложение при входе разворачивается на весь экран
  // и меняет высоту окна уже после отрисовки. Отложенная загрузка успевает
  // решить, что картинка «за экраном», и повторно этого не пересматривает —
  // фотография так и висит пустой, пока не прокрутишь. Вся лента весит меньше
  // мегабайта, так что первым нескольким постам откладывать нечего.
  const EAGER_POSTS = 3;
  let renderedPosts = 0;
  // A photo's database id survives signed-URL renewal. Keep only dimensions,
  // in this page's memory, so WebKit can lay out a returning feed before decode.
  const knownNewsPhotoSizes = new Map();
  function rememberNewsPhotoSize(img) {
    const id = img && img.dataset && img.dataset.newsPhoto;
    if (!id || !img.naturalWidth || !img.naturalHeight) return;
    knownNewsPhotoSizes.delete(id);
    knownNewsPhotoSizes.set(id, {width:img.naturalWidth, height:img.naturalHeight});
    if (knownNewsPhotoSizes.size > 192) knownNewsPhotoSizes.delete(knownNewsPhotoSizes.keys().next().value);
    img.setAttribute('width', String(img.naturalWidth));
    img.setAttribute('height', String(img.naturalHeight));
  }
  document.addEventListener('load', event => {
    if (event.target && event.target.tagName === 'IMG') rememberNewsPhotoSize(event.target);
  }, true);

  function newsPhotosHtml(item) {
    const photos = item.photos || [];
    if (!photos.length) return '';
    const eager = renderedPosts++ < EAGER_POSTS;
    const layout = photos.length === 1 ? 'one' : photos.length === 2 ? 'two' : photos.length === 3 ? 'three' : 'many';
    return '<div class="album album--' + layout + '">' +
      photos.slice(0, 4).map((photo, index) => {
        const rest = index === 3 && photos.length > 4 ? photos.length - 4 : 0;
        const photoId = photo.id == null ? '' : String(photo.id);
        const size = layout === 'one' && knownNewsPhotoSizes.get(photoId);
        const geometry = size ? ' width="' + size.width + '" height="' + size.height + '" style="aspect-ratio:' + size.width + '/' + size.height + '"' : '';
        const name = photo.description ? ': ' + esc(photo.description) : '';
        return '<button type="button" class="album__cell" aria-label="Открыть фото ' + (index + 1) + ' из ' + photos.length + name + '" data-photo="' + item.id + ':' + index + '">' +
          '<img src="' + esc(photo.url) + '" alt="' + esc(photo.description || '') + '" data-news-photo="' + esc(photoId) + '"' + geometry + (eager ? '' : ' loading="lazy"') +
          ' data-retry="0">' +
          (rest ? '<span class="album__more">+' + rest + '</span>' : '') +
          '</button>';
      }).join('') + '</div>';
  }

  // Signed URLs expire while the WebView is suspended or a lazy image waits.
  // Refresh with authentication, rather than retrying the same expired token.
  const mediaRefreshes = new Map();
  let mediaRefreshQueue = Promise.resolve();
  async function refreshMedia(img) {
    if (img.closest('.page-ghost')) return;
    const path = new URL(img.src, location.href).pathname;
    if (!/^\/api\/(news\/photos|profile\/avatar)\/\d+$/.test(path)) return;
    const tries = Number(img.dataset.retry || 0);
    if (tries >= 2) { img.alt = 'Не удалось загрузить фотографию'; return; }
    if (img.dataset.refreshing) return;
    img.dataset.refreshing = '1';
    img.dataset.retry = String(tries + 1);
    try {
      let pending = mediaRefreshes.get(path);
      if (!pending) {
        // A resumed album must not produce a burst of dozens of API calls.
        pending = mediaRefreshQueue.catch(() => {}).then(async () => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return api(path.slice(4) + '/url');
        });
        mediaRefreshQueue = pending;
        mediaRefreshes.set(path, pending);
        pending.finally(() => mediaRefreshes.delete(path)).catch(() => {});
      }
      const data = await pending;
      if (img.isConnected && !img.closest('.page-ghost')) img.src = data.url + '&retry=' + Date.now();
    } catch (error) {
      img.alt = 'Фотография временно недоступна';
    } finally { delete img.dataset.refreshing; }
  }
  document.addEventListener('error', (event) => {
    if (event.target && event.target.tagName === 'IMG') refreshMedia(event.target);
  }, true);
  function renewVisibleMedia() {
    document.querySelectorAll('img[src*="?t="]').forEach((img) => {
      const rect = img.getBoundingClientRect();
      if (rect.bottom < -200 || rect.top > window.innerHeight + 200) return;
      const token = new URL(img.src, location.href).searchParams.get('t') || '';
      if ((img.complete && !img.naturalWidth) || Number(token.split('.')[0]) * 1000 < Date.now() + 30000) {
        img.dataset.retry = '0';
        refreshMedia(img);
      }
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) renewVisibleMedia();
  });
  window.addEventListener('online', renewVisibleMedia);
  window.addEventListener('cabinet:restore', renewVisibleMedia);
  if (tg && typeof tg.onEvent === 'function') tg.onEvent('activated', renewVisibleMedia);

  // «сегодня в 18:20» вместо голого «18:20»: в ленте, где посты идут за
  // несколько дней, одно время без дня ничего не говорит.
  function timeRu(iso) {
    if (!iso) return '';
    const d = new Date(iso.length <= 10 ? iso + 'T00:00:00' : iso);
    const clock = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const today = new Date();
    const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const daysAgo = Math.round((midnight - day) / 86400000);

    if (daysAgo === 0) return 'сегодня в ' + clock;
    if (daysAgo === 1) return 'вчера в ' + clock;
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short',
      year:d.getFullYear() === today.getFullYear() ? undefined : 'numeric' }) + ' в ' + clock;
  }

  function composeRowHtml(avatarUrl, name) {
    return '<button type="button" class="compose" id="addNews">' +
      avatarHtml(avatarUrl, name) +
      '<span class="compose__hint">Что нового?</span>' +
      '<svg class="compose__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
      '<rect x="3" y="5" width="18" height="14" rx="2"></rect><circle cx="9" cy="11" r="2"></circle>' +
      '<path d="M4 17l5-4 4 3 3-2 4 3"></path></svg>' +
      '</button>';
  }

  // Обвязка разделена: то, что живёт на всю ленту (счётчик просмотров), и то,
  // что принадлежит одному посту. Иначе перерисовка одного поста после лайка
  // навесила бы обработчики на остальные по второму разу — on() вешает их
  // прямо на узлы, а не делегированием.
  // В Telegram WebView клавиатуру нечем закрыть: тап по пустому месту не
  // снимает фокус сам, кнопки «Готово» над клавиатурой нет. Вешаем это один
  // раз на весь документ — касание мимо поля убирает фокус, как в обычном
  // приложении.
  let dismissKeyboardWired = false;
  function wireKeyboardDismiss() {
    if (dismissKeyboardWired) return;
    dismissKeyboardWired = true;
    document.addEventListener('touchstart', (event) => {
      const active = document.activeElement;
      if (!active || !/^(INPUT|TEXTAREA)$/.test(active.tagName)) return;
      if (event.target === active || event.target.closest('.modal')) return;
      active.blur();
    }, { passive: true });
  }

  function wireFeed(data, nodes, bindPosts = true) {
    wireKeyboardDismiss();
    if (bindPosts) nodes.forEach(node => wirePost(node, data));
    if (!nodes.length || typeof IntersectionObserver !== 'function') return () => {};

    // Просмотры считаем по факту появления поста на экране, пачкой — иначе
    // вышел бы запрос на каждый пост ленты.
    const pending = new Set();
    let timer = null;
    const flush = () => {
      timer = null;
      if (!pending.size) return;
      const ids = [...pending];
      pending.clear();
      api('/news/views', { method: 'POST', body: { post_ids: ids } }).catch(() => {});
    };
    const seen = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.target.isConnected || entry.target.closest('.page-ghost')) { seen.unobserve(entry.target); return; }
        if (!entry.isIntersecting || entry.target.hidden) return;
        pending.add(Number(entry.target.dataset.post));
        seen.unobserve(entry.target);
        if (timer === null) timer = setTimeout(flush, 1200);
      });
    }, { threshold: 0.4 });
    nodes.forEach(el => seen.observe(el));
    return () => {
      seen.disconnect();
      clearTimeout(timer);
      flush();
    };
  }

  function wirePost(node, data) {
    const postId = node.dataset.post;
    const post = data.items.find((i) => String(i.id) === String(postId));

    const menuTrigger = node.querySelector('[data-motion-post-menu]');
    if (menuTrigger) menuTrigger.onclick = () => {
      const reaction = node.querySelector('[data-like]');
      const read = node.querySelector('[data-read-article]');
      const actions = [
        {label:'Скопировать ссылку', run:async () => {
          const link = new URL('/', location.origin);
          link.searchParams.set(read ? 'article' : 'post', postId);
          try { await navigator.clipboard.writeText(link.href); toast('Ссылка скопирована'); }
          catch { toast('Не удалось скопировать ссылку'); }
        }}
      ];
      if (reaction) actions.unshift({
        label:reaction.getAttribute('aria-pressed') === 'true' ? 'Убрать отметку' : 'Поддержать',
        run:() => reaction.click()
      });
      if (read) actions.unshift({label:'Читать статью', run:() => read.click()});
      window.CabinetGlassMotion?.postMenu(menuTrigger, actions);
    };

    on('[data-like]', 'click', () => sendReaction(postId, '❤️'), node);
    on('[data-read-article]', 'click', event => { articleUI.open(Number(postId), event.currentTarget).catch(fail); }, node);
    on('[data-read-excerpt]', 'click', event => {
      articleUI.open(Number(postId), event.currentTarget, {query:data.query, excerpt:post.search_excerpt}).catch(fail);
    }, node);

    // Разворачиваем насовсем: свернуть обратно незачем — человек нажал,
    // потому что хочет дочитать, а не полистать туда-сюда.
    on('[data-more]', 'click', (event) => {
      const text = node.querySelector('.post__text');
      if (text) text.classList.remove('post__text--clamped');
      event.currentTarget.remove();
    }, node);

    on('[data-photo]', 'click', (event) => {
      const index = Number(event.currentTarget.dataset.photo.split(':')[1]);
      if (post) photoViewer(post.photos, index, event.currentTarget);
    }, node);

    on('[data-del-news]', 'click', () => {
      const label = post && post.content_kind === 'article' ? 'Удалить статью' : 'Удалить новость';
      confirmAction({title:label + '?', body:'Публикация исчезнет из ленты.', confirmLabel:label}, async () => {
        try {
          await api('/news/' + postId + feedScope(), { method: 'DELETE' });
          if (node.closest('#linkedPost')) closeModal();
          toast('Новость удалена');
          startRender(renderFeed);
        } catch (error) { fail(error); }
      });
    }, node);

    async function sendReaction(id, emoji) {
      try {
        const result = await api('/news/' + id + '/reactions', { method: 'POST', body: { emoji: emoji } });
        const target = data.items.find((i) => String(i.id) === String(id));
        if (!target) return;
        target.reactions = result.reactions;

        // Перерисовываем только саму кнопку лайка. Раньше заменялся весь пост
        // целиком — вместе с ним пересоздавались теги <img>, и фотографии
        // мигали при каждом нажатии.
        const button = node.querySelector('[data-like]');
        if (!button) return;
        const liked = (result.reactions || []).some((r) => r.emoji === '❤️' && r.mine);
        const count = (result.reactions || []).reduce((sum, r) => sum + r.count, 0);
        button.classList.toggle('act--on', liked);
        button.innerHTML = iconLike(liked) + '<span>' + (count || '') + '</span>';
        button.setAttribute('aria-pressed', String(liked));
      } catch (error) { fail(error); }
    }
  }

  // Чужой профиль. Сейчас сюда ниоткуда не переходят: из ленты убрали
  // и подпись-ссылку, и комментарии, а имя в бюро перестало быть кнопкой —
  // ходить друг к другу в карточки в приложении больше незачем. Экран
  // оставлен целым: понадобится — вернуть ссылку на него это одна строка.
  function openPerson(userId) {
    requestNavigation(() => {
    state.personId = userId;
    // Чужой профиль открываем с публикаций, а не с той вкладки, на которой
    // человек оставил свой: ради постов сюда и переходят.
    state.personBackTab = state.tab === 'person' ? state.personBackTab : state.tab;
    state.tab = 'person';
    renderTabs();
    renderTab();
    });
  }

  function backFromPerson() {
    requestNavigation(() => {
    state.tab = state.personBackTab || 'home';
    state.personId = null;
    renderTabs();
    renderTab();
    });
  }

  // --- Федеральное бюро ------------------------------------------------------
  // Один экран на всех: смотрят все, кроме корпорантов, а правят федеральный
  // координатор и админ — им же на этом экране показываются кнопки. Заводить
  // ради правки отдельный экран незачем.

  async function renderBureau(gen) {
    const data = await api('/bureau');
    const items = data.items || [];

    const rows = items.length
      ? items.map((item) =>
          '<div class="row">' +
          avatarHtml(item.avatar, item.name) +
          '<div class="row__main" style="margin-left:var(--space-12)">' +
          '<span class="bureau__name">' + esc(item.name) + '</span>' +
          '<div class="row__sub">' + esc(item.title) +
          (item.regions && item.regions.length ? ' · ' + esc(item.regions.join(', ')) : ' · федеральные проекты') + '</div></div>' +
          (data.can_edit
            ? '<span class="bureau__acts">' +
              '<button type="button" class="bureau__act" data-edit="' + item.id + '">Должность</button>' +
              '<button type="button" class="bureau__act bureau__actions-trigger" aria-label="Другие действия: ' + esc(item.name) + '" data-bureau-actions="' + item.id + '">⋯</button></span>'
            : '') +
          '</div>').join('')
      : '<div class="empty">В бюро пока никого нет</div>';

    setView(
      '<div class="card" style="padding:0 var(--space-12)">' + rows + '</div>' +
      (data.can_edit
        ? '<div class="btn-row"><button class="btn btn--block" id="bureauAdd">Добавить человека</button></div>'
        : '')
    , gen);

    const add = document.getElementById('bureauAdd');
    if (add) add.onclick = () => personPicker(null, (memberId) => {
      closeModal();
      bureauTitleForm(null, '', memberId, [], data.regions || []);
    }, false);

    on('[data-edit]', 'click', (event) => {
      const item = items.find((i) => String(i.id) === event.currentTarget.dataset.edit);
      if (item) bureauTitleForm(item.id, item.title, null, item.region_ids || [], data.regions || []);
    });

    on('[data-bureau-actions]', 'click', event => {
      const item = items.find(i => String(i.id) === event.currentTarget.dataset.bureauActions);
      if (!item) return;
      modal(item.name, '<button type="button" class="btn btn--ghost btn--block" data-bureau-remove>Убрать из бюро</button>', root => {
        root.querySelector('[data-bureau-remove]').onclick = () => confirmAction({title:'Убрать из бюро?', body:item.name, confirmLabel:'Убрать'}, async () => {
          const checkpoint = pendingUiCheckpoint();
          try {
            await api('/bureau/' + item.id, { method: 'DELETE' });
            toast('Убран из бюро');
            if (isUiCheckpointCurrent(checkpoint)) startRender(renderBureau);
          } catch (error) { fail(error); }
        });
      });
    });
  }

  // Одна форма и на добавление, и на смену должности: поля те же, отличается
  // только куда отправить.
  function bureauTitleForm(rowId, title, memberId, selectedRegionIds, regions) {
    const selected = new Set(selectedRegionIds || []);
    modal(rowId ? 'Должность в бюро' : 'Новый человек в бюро',
      '<div class="field"><label>Должность</label>' +
      '<input id="bTitle" value="' + esc(title || '') + '" placeholder="Координатор федеральных проектов" /></div>' +
      '<div class="field"><label>Регионы в ведении</label>' +
      '<div class="row__sub">Можно выбрать несколько. Без выбора человек ведёт федеральные проекты.</div>' +
      '<div class="card card--rows">' + regions.map((r) =>
        '<label class="row row--pick' + (selected.has(r.id) ? ' row--pick-on' : '') + '">' +
        '<input type="checkbox" class="check" value="' + r.id + '"' + (selected.has(r.id) ? ' checked' : '') + ' />' +
        '<span class="pick__box">' + iconTick() + '</span><span class="row__main"><span class="row__title">' + esc(r.name) + '</span></span></label>'
      ).join('') + '</div></div>' +
      '<div class="btn-row"><button class="btn" id="bSave">Сохранить</button>' +
      '<button class="btn btn--ghost" id="bCancel">Отмена</button></div>',
      () => {
        document.getElementById('bCancel').onclick = closeModal;
        document.getElementById('bSave').onclick = async () => {
          const value = document.getElementById('bTitle').value.trim();
          if (value.length < 2) { toast('Укажите должность'); return; }
          const regionIds = Array.from(document.querySelectorAll('#modal .check:checked')).map((x) => Number(x.value));
          try {
            if (rowId) {
              await api('/bureau/' + rowId, { method: 'PATCH', body: { title: value, region_ids: regionIds } });
            } else {
              await api('/bureau', { method: 'POST', body: { member_id: memberId, title: value, region_ids: regionIds } });
            }
            closeModal();
            toast('Сохранено');
            startRender(renderBureau);
          } catch (error) { fail(error); }
        };
      });
  }

  async function renderPersonPage(gen) {
    const data = await api('/profile/' + state.personId);

    // Написать можно всем и всегда — кнопка ни от какой настройки не зависит.
    // Единственное, что ей нужно, — ник, по которому открыть переписку. У тех,
    // кого руководитель завёл через «Состав», ника может не быть: тогда кнопка
    // не притворяется рабочей, а честно говорит почему.
    const write = data.telegram
      ? '<a class="btn btn--block" href="https://t.me/' +
        encodeURIComponent(String(data.telegram).replace(/^@/, '')) +
        '" target="_blank" rel="noopener">' + iconSend() + 'Написать в Телеграм</a>'
      : '<div class="btn btn--block btn--off">' + iconSend() + 'Телеграм не указан</div>';

    setView(
      '<button type="button" class="back-link" id="personBack">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"></path></svg>' +
      '<span>Назад</span></button>' +
      profileHeadHtml(data, data.name) +
      (data.is_me
        ? '<div class="btn-row"><button class="btn btn--block" id="personEdit">Редактировать</button></div>'
        : '<div class="btn-row">' + write + '</div>') +
      '<div id="profileTabBody" class="ptab-body"></div>'
    , gen);

    document.getElementById('profileTabBody').innerHTML = personAboutHtml(data);

    document.getElementById('personBack').onclick = backFromPerson;
    const edit = document.getElementById('personEdit');
    if (edit) edit.onclick = () => {
      requestNavigation(() => {
      state.profileEdit = true;
      state.tab = 'profile';
      state.personId = null;
      renderTabs();
      renderTab();
      });
    };
  }

  function personAboutHtml(data) {
    // Скрытого телефона тут нет вовсе: не строка «скрыто», а её отсутствие —
    // скрытое не должно себя выдавать.
    const contacts =
      (data.telegram
        ? '<div class="row"><div class="row__main"><div class="row__title">Телеграм</div></div>' +
          '<div class="row__side">' + esc(data.telegram) + '</div></div>'
        : '') +
      (data.phone
        ? '<div class="row"><div class="row__main"><div class="row__title">Телефон</div></div>' +
          '<div class="row__side">' + esc(data.phone) + '</div></div>'
        : '');

    const html =
      (data.education && data.education.length
        ? section('Учёба', '<div class="card card--rows">' + rowsHtml(data.education) + '</div>')
        : '') +
      (contacts ? section('Контакты', '<div class="card card--rows">' + contacts + '</div>') : '');

    return html || '<div class="empty">Человек о себе пока ничего не рассказал</div>';
  }

  function iconSend() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="btn__icon"><path d="M21 4L3 11l6 2 2 6z"></path><path d="M21 4l-10 9"></path></svg>';
  }

  // Полноэкранный просмотр с листанием: свайп пальцем, стрелки с клавиатуры и
  // Escape на закрытие. Лента — один ряд с translateX, как в Telegram, чтобы
  // соседний кадр «выезжал» вместе с пальцем, а не появлялся рывком.
  function photoViewer(photos, startIndex, opener = document.activeElement) {
    if (!photos || !photos.length || document.querySelector('.viewer')) return;
    let index = Math.min(Math.max(startIndex || 0, 0), photos.length - 1);

    const root = document.createElement('dialog');
    root.className = 'viewer';
    root.setAttribute('aria-label', 'Фотографии');
    root.setAttribute('aria-modal', 'true');
    root.innerHTML =
      '<div class="viewer__bar">' +
      '<div class="viewer__pages">' +
      (photos.length > 1 ? '<button type="button" class="btn-icon viewer__prev" aria-label="Предыдущее фото">' + tabIcon('chevron') + '</button>' : '') +
      '<span class="viewer__counter" role="status" aria-atomic="true"></span>' +
      (photos.length > 1 ? '<button type="button" class="btn-icon viewer__next" aria-label="Следующее фото">' + tabIcon('chevron') + '</button>' : '') + '</div>' +
      '<button type="button" class="viewer__close" aria-label="Закрыть">×</button></div>' +
      '<div class="viewer__track">' +
      photos.map((photo, i) => '<div class="viewer__slide"><img src="' + esc(photo.url) + '" alt="' + esc(photo.description || ('Фото ' + (i + 1) + ' из ' + photos.length)) + '"></div>').join('') +
      '</div><p class="viewer__description" aria-hidden="true" hidden></p>';
    document.body.appendChild(root);
    document.body.classList.add('viewer-open');

    const track = root.querySelector('.viewer__track');
    const counter = root.querySelector('.viewer__counter');
    const previous = root.querySelector('.viewer__prev'), next = root.querySelector('.viewer__next');
    const dismiss = root.querySelector('.viewer__close');
    const fallbackBackground = [];
    if (typeof root.showModal === 'function') root.showModal();
    else {
      root.setAttribute('open', '');
      root.setAttribute('role', 'dialog');
      for (const node of document.querySelectorAll('.topbar, #view, #tabs, #modalRoot, .article-overlay')) {
        fallbackBackground.push([node,node.inert]);
        node.inert = true;
      }
    }
    const releaseBack = pushBackLayer(close);
    dismiss.focus({preventScroll:true});
    let displayedIndex = -1;

    function draw(offset, animate) {
      track.style.transition = animate && !motionPreference.matches ? 'transform .25s ease' : 'none';
      track.style.transform = 'translateX(calc(' + (-index * 100) + '% + ' + (offset || 0) + 'px))';
      if (displayedIndex === index) return;
      if (displayedIndex < 0) Array.from(track.children).forEach(slide => slide.setAttribute('aria-hidden','true'));
      else track.children[displayedIndex].setAttribute('aria-hidden','true');
      displayedIndex = index;
      track.children[index].removeAttribute('aria-hidden');
      counter.textContent = (index + 1) + ' / ' + photos.length;
      const description = root.querySelector('.viewer__description');
      description.textContent = photos[index].description || ''; description.hidden = !description.textContent;
      if (previous) previous.setAttribute('aria-disabled', String(index === 0));
      if (next) next.setAttribute('aria-disabled', String(index === photos.length - 1));
    }
    function go(step) {
      index = Math.min(Math.max(index + step, 0), photos.length - 1);
      draw(0, true);
    }
    function close() {
      if (!root.isConnected) return;
      if (typeof root.close === 'function' && root.open) root.close();
      document.body.classList.remove('viewer-open');
      root.remove();
      for (const [node, inert] of fallbackBackground) if (node.isConnected) node.inert = inert;
      releaseBack();
      if (opener && opener.isConnected && !opener.closest('[inert]')) opener.focus({preventScroll:true});
    }
    function onKey(event) {
      if (event.key === 'Tab') {
        const first = previous || dismiss;
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); dismiss.focus(); }
        else if (!event.shiftKey && document.activeElement === dismiss) { event.preventDefault(); first.focus(); }
        return;
      }
      if (!['Escape','ArrowRight','ArrowLeft'].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === 'Escape') close(); else go(event.key === 'ArrowRight' ? 1 : -1);
    }

    let startX = null;
    track.addEventListener('touchstart', (event) => {
      startX = event.touches.length === 1 && (!window.visualViewport || window.visualViewport.scale <= 1.01)
        ? event.touches[0].clientX : null;
      if (startX === null) draw(0, false);
    }, { passive: true });
    track.addEventListener('touchmove', (event) => {
      if (startX === null) return;
      draw(event.touches[0].clientX - startX, false);
    }, { passive: true });
    track.addEventListener('touchend', (event) => {
      if (startX === null) return;
      const delta = event.changedTouches[0].clientX - startX;
      startX = null;
      // Порог примерно в четверть экрана — иначе случайное касание листает.
      if (Math.abs(delta) > root.clientWidth / 4) go(delta < 0 ? 1 : -1);
      else draw(0, true);
    });

    track.addEventListener('touchcancel', () => { startX = null; draw(0, true); }, {passive:true});
    if (previous) previous.onclick = () => go(-1);
    if (next) next.onclick = () => go(1);
    dismiss.onclick = close;
    root.addEventListener('cancel', event => { event.preventDefault(); close(); });
    root.addEventListener('click', (event) => { if (event.target === root) close(); });
    root.addEventListener('keydown', onKey);
    draw(0, false);
  }

  const newsDrafts = new Map();
  async function newsForm() {
    const checkpoint = pendingUiCheckpoint();
    const scope = screenScopeKey();
    let draft = newsDrafts.get(scope);
    if (draft?.sending) { toast('Публикация отправляется'); return; }
    // Подпись всегда официальная: в ленте говорит ячейка, отделение или
    // Братство. Личных записей в ней больше нет, поэтому и выбирать не из
    // чего — прежняя развилка «из личного кабинета от себя, из управления от
    // отделения» исчезла вместе с личными постами.
    const choices = [{key:'false', official:false}];
    if (meHasRole('superuser') || meHasRole('federal')) choices.unshift({key:'true', official:true});
    if (state.me.cell) choices.unshift({key:'true', official:true});
    else (state.me.regions || []).forEach((r) => choices.push({key:'region:' + r.id, official:true, regionId:r.id}));
    const identities = await Promise.all(choices.map((c) => api('/news/byline?official=' + c.official + (c.regionId ? '&region_id=' + c.regionId : ''))));
    if (!isUiCheckpointCurrent(checkpoint)) return;
    if (!draft) draft = {text:'',title:'',choice:choices[0].key,files:[],descriptions:new Map()};
    if (!choices.some(c => c.key === draft.choice)) draft.choice = choices[0].key;
    let info = identities[choices.findIndex(c => c.key === draft.choice)];
    const limit = info.photo_limit || 10;

    // Свой набор файлов вместо того, что держит поле выбора: из него нельзя
    // убрать одну лишнюю картинку — список файлов у поля только для чтения,
    // и раньше передумавшему приходилось выбирать всё заново.
    const chosen = draft.files;
    const previews = new Map(chosen.map(file => [file,URL.createObjectURL(file)]));
    const changed = () => newsDrafts.set(scope,draft);

    modal('Новость',
      // Подпись показываем так, как она будет выглядеть в ленте, — с аватаром.
      // И сразу говорим, кого потревожит уведомление: раньше об этом узнавали
      // уже после публикации.
      '<div class="field"><label>Опубликовать от лица</label><select id="newsIdentity">' +
      choices.map((c,i) => '<option value="' + c.key + '"' + (c.key === draft.choice ? ' selected' : '') + '>' + esc(identities[i].byline) + '</option>').join('') + '</select></div>' +
      '<div class="compose-as" id="newsIdentityPreview">' + avatarHtml(info.avatar, info.byline) +
      '<span class="compose-as__text"><span class="compose-as__name">' + esc(info.byline) + '</span>' +
      (info.audience ? '<span class="row__sub">' + esc(info.audience) + '</span>' : '') +
      '</span></div>' +
      '<div class="field"><label for="newsTitle">Заголовок <small>необязательно</small></label><input id="newsTitle" maxlength="256" value="' + esc(draft.title) + '"></div>' +
      '<textarea id="newsText" class="compose-text" maxlength="4000" aria-label="Текст новости" placeholder="Что нового?">' + esc(draft.text) + '</textarea>' +
      '<div class="compose-sep"></div>' +
      '<input type="file" id="newsPhotos" accept="image/jpeg,image/png,image/gif,image/webp" multiple hidden />' +
      '<div id="newsAlbum"></div><p id="newsFileErrors" class="row__sub" role="status" hidden></p><button type="button" class="btn btn--ghost" id="newsPreviewToggle" aria-expanded="false" aria-controls="newsPreview">Предпросмотр</button><div id="newsPreview" hidden></div>' +
      '<div id="newsPublishRecovery"' + (draft.error ? '' : ' hidden') + '><p id="newsPublishError" class="field-error" role="alert">' +
      esc(draft.error || '') + '</p><button type="button" class="btn btn--ghost" id="newsCheckFeed">К ленте с черновиком</button></div>' +
      '<div class="btn-row compose-actions">' +
      '<button class="btn" id="newsSave">Опубликовать</button>' +
      '<button class="btn btn--ghost" id="newsCancel">Отмена</button></div>',
      () => {
        const formDialog = document.getElementById('modal'), formGeneration = viewGen;
        const picker = document.getElementById('newsPhotos');
        const album = document.getElementById('newsAlbum');
        const publishError = formDialog.querySelector('#newsPublishError');
        const recovery = formDialog.querySelector('#newsPublishRecovery');
        formDialog.querySelector('#newsCheckFeed').onclick = () => {
          closeModal();
          startRender(renderNews);
        };
        const preview = formDialog.querySelector('#newsPreview'), toggle = formDialog.querySelector('#newsPreviewToggle');
        const hidePreview = () => { preview.hidden = true; toggle.setAttribute('aria-expanded','false'); };
        toggle.onclick = () => {
          if (!preview.hidden) {hidePreview(); return;}
          const sample = {id:0,text:draft.text,article_title:draft.title,byline:info.byline,avatar:info.avatar,created_at:new Date().toISOString(),
            photos:chosen.map(f=>({url:previews.get(f),description:draft.descriptions.get(f)||''})),reactions:[],views:0};
          preview.innerHTML = newsPostHtml(sample,[]);
          preview.querySelector('.post__more')?.remove(); preview.querySelector('.post__text')?.classList.remove('post__text--clamped');
          preview.querySelectorAll('button').forEach(b=>b.disabled=true);
          preview.hidden = false; toggle.setAttribute('aria-expanded','true');
        };
        formDialog.addEventListener('input', () => {draft.text=formDialog.querySelector('#newsText').value;draft.title=formDialog.querySelector('#newsTitle').value;changed();hidePreview();});
        document.getElementById('newsIdentity').addEventListener('change', (event) => {
          draft.choice = event.currentTarget.value; changed(); hidePreview();
          info = identities[choices.findIndex((c) => c.key === event.currentTarget.value)];
          document.getElementById('newsIdentityPreview').innerHTML = avatarHtml(info.avatar, info.byline) +
            '<span class="compose-as__text"><span class="compose-as__name">' + esc(info.byline) + '</span>' +
            (info.audience ? '<span class="row__sub">' + esc(info.audience) + '</span>' : '') + '</span>';
        });

        const drawAlbum = () => {
          if (!chosen.length) {
            album.innerHTML =
              '<button type="button" class="attach" id="attachEmpty">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="attach__icon"><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M3 16l4.5-4.5 3.5 3.5 3-3L21 17"></path><circle cx="8.5" cy="9.5" r="1.3"></circle></svg>' +
              '<span class="attach__title">Добавить фотографии</span>' +
              '<span class="attach__hint">Можно несколько сразу</span></button>';
          } else {
            album.innerHTML =
              '<div class="thumbs">' +
              chosen.map((file, index) =>
                '<span class="thumb"><img src="' + previews.get(file) + '" alt="">' +
                '<button type="button" class="thumb__drop" data-drop-photo="' + index + '" aria-label="Убрать фото ' + (index + 1) + '">' +
                '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"></path></svg>' +
                '</button></span>').join('') +
              (chosen.length < limit
                ? '<button type="button" class="thumb thumb--add" id="attachMore" aria-label="Добавить ещё">' +
                  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg></button>'
                : '') +
              '</div>' +
              '<div class="row__sub compose-count">' + photoCount(chosen.length) +
              (chosen.length >= limit ? ' · это предел' : '') + '</div>' +
              chosen.map((file,i)=>'<div class="field"><label for="newsAlt' + i + '">Описание фото ' + (i+1) + '</label><input id="newsAlt' + i + '" data-photo-description="' + i + '" maxlength="500" placeholder="Что важно узнать по этому изображению?" value="' + esc(draft.descriptions.get(file)||'') + '"></div>').join('');
          }
          on('[data-photo-description]', 'input', event => {draft.descriptions.set(chosen[Number(event.currentTarget.dataset.photoDescription)],event.currentTarget.value);},album);
          on('#attachEmpty, #attachMore', 'click', () => picker.click(), album);
          on('[data-drop-photo]', 'click', (event) => {
            const index = Number(event.currentTarget.dataset.dropPhoto);
            const [gone] = chosen.splice(index, 1);
            draft.descriptions.delete(gone); changed(); hidePreview();
            URL.revokeObjectURL(previews.get(gone));
            previews.delete(gone);
            drawAlbum();
          }, album);
        };

        picker.onchange = () => {
          const errors = [], maxBytes = info.photo_max_bytes || 25 * 1024 * 1024;
          for (const file of picker.files) {
            if (chosen.length >= limit) { toast('Больше ' + limit + ' фотографий за раз нельзя'); break; }
            const supported = file.type ? /^image\/(?:jpeg|png|gif|webp)$/i.test(file.type) : /\.(?:jpe?g|png|gif|webp)$/i.test(file.name);
            if (!supported || !file.size || file.size > maxBytes) {
              const reason = !supported ? 'поддерживаются JPEG, PNG, GIF и WebP' : !file.size ? 'пустой файл' : 'файл больше ' + Math.floor(maxBytes/1048576) + ' МБ';
              errors.push(file.name + ' — ' + reason); continue;
            }
            chosen.push(file);
            previews.set(file, URL.createObjectURL(file));
          }
          const fileErrors = formDialog.querySelector('#newsFileErrors');
          fileErrors.textContent = errors.join('. '); fileErrors.hidden = !errors.length;
          // Обнуляем поле: иначе повторный выбор того же файла не вызовет
          // событие, и человек решит, что кнопка не работает.
          picker.value = ''; changed(); hidePreview();
          drawAlbum();
        };
        drawAlbum();

        onModalClose(() => previews.forEach((url) => URL.revokeObjectURL(url)));
        protectDraft(formDialog, formDialog.querySelector('#newsCancel'), () => !draft.sending &&
          (chosen.length > 0 || draft.title.trim() || draft.text.trim()), 'Закрыть черновик новости?', () => newsDrafts.delete(scope));

        submitOnce(document.getElementById('newsSave'), 'Публикую…', async () => {
          const text = document.getElementById('newsText').value.trim();
          if (!text) { fieldError('newsText','Введите текст новости'); return; }
          // multipart — текст и файлы одним запросом (api/routers/news.py::publish)
          const form = new FormData();
          form.append('text', text); form.append('title', draft.title.trim());
          const identity = choices.find((c) => c.key === document.getElementById('newsIdentity').value);
          form.append('official', String(identity.official));
          if (identity.regionId) form.append('region_id', String(identity.regionId));
          // Кабинет передаём и здесь: сервер отказывает личному, а не только
          // приложение прячет кнопку.
          form.append('personal', state.cabinetMode === 'personal' ? 'true' : 'false');
          const descriptions = chosen.map(file => draft.descriptions.get(file) || '');
          chosen.forEach((file, index) => {
            form.append('files', file);
            form.append('descriptions', descriptions[index]);
          });
          // A rejected file or an undone edit leaves the actual upload unchanged.
          const content = JSON.stringify([text, draft.title.trim(), identity.key, descriptions]);
          const attempt = draft.attempt;
          if (!attempt || attempt.content !== content || chosen.some((file, index) => file !== attempt.files[index])) {
            draft.attempt = {content, files:chosen.slice(), key:idempotencyKey()};
          }
          draft.error = '';
          recovery.hidden = true;
          draft.sending = true; newsDrafts.set(scope,draft);
          const locked = Array.from(formDialog.querySelectorAll('#newsIdentity,#newsTitle,#newsText,#newsPhotos,[data-photo-description],[data-drop-photo],#attachMore,#attachEmpty'));
          locked.forEach(el=>{el.disabled=true;});
          try {
            await api('/news', { method: 'POST', body: form, headers:{'Idempotency-Key':draft.attempt.key} });
            newsDrafts.delete(scope);
            if (isCurrentDialog(formDialog)) closeModal();
            if (formGeneration === viewGen && scope === screenScopeKey() && ['home','news'].includes(state.tab)) {
              toast('Опубликовано');
              startRender(renderNews);
            }
          } catch (error) {
            draft.error = error.message || 'Не удалось опубликовать новость. Попробуйте ещё раз.';
            if (isCurrentDialog(formDialog)) {
              publishError.textContent = draft.error;
              recovery.hidden = false;
              recovery.scrollIntoView({block:'nearest'});
            } else if (formGeneration === viewGen && scope === screenScopeKey()) {
              toast('Не удалось опубликовать. Введённые данные остались в черновике новости.');
            }
          }
          finally { draft.sending = false; locked.forEach(el=>{el.disabled=false;}); }
        });
      });
  }

  function photoCount(n) {
    const tail = n % 100 >= 11 && n % 100 <= 14 ? 0 : n % 10;
    const word = tail === 1 ? 'фотография' : (tail >= 2 && tail <= 4 ? 'фотографии' : 'фотографий');
    return n + ' ' + word;
  }

  // --- Регистрация (?view=register) ------------------------------------------
  // Отдельный самодостаточный экран без топбара/вкладок — для человека, у
  // которого ещё нет аккаунта в системе (см. api/routers/register.py,
  // handlers/start.py). prefillRegionId — переход по APPLY_-ссылке региона,
  // пропускает шаг выбора отделения.

  async function renderRegisterView(gen, prefillRegionId) {
    const data = await api('/register/context');
    if (gen !== viewGen) throw STALE_RENDER;
    const draftKey = 'academist.registration.tab';
    const forgetDraft = () => { try { sessionStorage.removeItem(draftKey); } catch (_) {} };
    let restored = null;
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey));
      if (saved && data.draft_scope && saved.scope === data.draft_scope && Date.now() < saved.until) restored = saved;
      else if (saved) forgetDraft();
    } catch (_) { forgetDraft(); }
    if (data.already_registered) {
      forgetDraft();
      setView('<div class="empty">Личный кабинет уже создан — открываю…</div>', gen);
      if (vkMini) { await boot(); return; }
      if (!tg?.initData) {
        const status = await api('/auth/browser/status');
        if (gen !== viewGen) return;
        if (!status.authenticated) {
          renderBrowserLogin();
          document.getElementById('browserLoginStatus').textContent = 'Кабинет создан. Подтвердите вход ещё раз.';
          return;
        }
      }
      const next = new URL('/',location.origin);
      if (!tg || !tg.initData) next.searchParams.set('web','1');
      const article = Number(new URLSearchParams(location.search).get('article'));
      if (Number.isSafeInteger(article) && article > 0) next.searchParams.set('article',article);
      if (tg?.initData) next.hash = location.hash;
      location.replace(next.href);
      return;
    }

    const vkRegistration = data.provider === 'vk' || data.provider === 'vk_mini';
    const vkLabel = vkMini ? 'ВКонтакте' : 'VK ID';
    if (data.application && data.application.state === 'pending') {
      forgetDraft();
      setView('<div class="card register-card"><div class="card__title">Заявка на рассмотрении</div><p>Руководитель отделения проверит анкету. После одобрения здесь откроется ваш кабинет.</p><div class="btn-row"><button type="button" class="btn" id="registerRefresh">Проверить статус</button>' + (vkRegistration && !vkMini ? '<button type="button" class="btn btn--ghost" id="registerLogout">Выйти</button>' : '') + '</div>' + (vkMini ? '<button type="button" class="btn btn--ghost btn--block" id="miniExistingCabinet">У меня уже есть кабинет в Telegram</button>' : '') + '</div>', gen);
      wireMiniPairEntry();
      document.getElementById('registerRefresh').onclick = () => startRender((next) => renderRegisterView(next, prefillRegionId));
      const logout = document.getElementById('registerLogout');
      if (logout) logout.onclick = async () => { logout.disabled = true; try { await api('/auth/browser/logout',{method:'POST'}); location.href='/'; } catch (error) { fail(error); logout.disabled = false; } };
      return;
    }
    if (vkRegistration && data.existing_account) {
      if (vkMini) {
        setView('<div class="card register-card"><div class="card__title">У вас уже есть кабинет</div><p>Подключите ВКонтакте к существующему кабинету Telegram. Повторная регистрация не требуется.</p><button type="button" class="btn btn--block" id="miniExistingCabinet">У меня уже есть кабинет в Telegram</button><p class="row__sub">Роли и история сохранятся. Если Telegram недоступен, обратитесь к руководителю отделения.</p></div>', gen);
        wireMiniPairEntry();
        return;
      }
      setView('<div class="card register-card"><div class="card__title">У вас уже есть кабинет</div><p>Войдите через Telegram, откройте меню кабинетов → «Способы входа» и подключите VK ID. Так сохранятся ваши роли и история.</p><p class="row__sub">Если Telegram недоступен, обратитесь к руководителю отделения. По одному совпадению телефона доступ не выдаётся.</p><button type="button" class="btn" id="registerChooseOther">Выбрать другой способ входа</button></div>', gen);
      document.getElementById('registerChooseOther').onclick = async (event) => { const button = event.currentTarget; button.disabled = true; try { await api('/auth/browser/logout',{method:'POST'}); location.href='/'; } catch (error) { fail(error); button.disabled = false; } };
      return;
    }
    const regions = data.regions || [];
    setView(
      '<div class="card register-card"><h1 class="card__title">Создание личного кабинета</h1>' +
      '<p class="register-lead">Руководитель отделения проверит вашу анкету.</p>' +
      (vkMini ? '<button type="button" class="btn btn--ghost btn--block" id="miniExistingCabinet">У меня уже есть кабинет в Telegram</button><p class="row__sub">Подключите его один раз и входите через VK без повторной регистрации.</p>' : '') +
      (data.application && data.application.state === 'rejected' ? '<div class="notice notice--warn">Предыдущая заявка отклонена. ' + esc(data.application.reason || 'Уточните данные у руководителя перед повторной подачей.') + '</div>' : '') +
      '<div class="field"><label for="rPhone">' + (vkMini ? 'Контактный телефон' : 'Телефон') + '</label><div class="phone-verify"><input id="rPhone" maxlength="32" autocomplete="tel" aria-describedby="rPhoneStatus" />' +
      '<button type="button" class="btn btn--ghost" id="rVerifyPhone">Подтвердить через Telegram</button></div>' +
      '<div class="field-hint" id="rPhoneStatus" role="status">Номер ещё не подтверждён</div>' +
      '<div id="rPhoneChat" class="btn-row" hidden><a class="btn btn--ghost" id="rPhoneBot" href="https://t.me/academist_lk_bot" target="_blank" rel="noopener noreferrer">Открыть чат с ботом</a><button type="button" class="btn btn--ghost" id="rPhoneCheck">Проверить номер</button></div></div>' +
      '<button class="btn" type="button" id="rPhoneNext" hidden>Продолжить</button>' +
      '<div id="rDetails" hidden><div class="field"><label>ФИО</label><input id="rName" autocomplete="name" placeholder="Иванов Иван Иванович" /></div>' +
      '<div class="field"><label for="rBirth">Дата рождения</label><input id="rBirth" placeholder="20.02.2000" inputmode="numeric" maxlength="10" autocomplete="bday" aria-describedby="rBirthStatus" /><div class="field-hint" id="rBirthStatus" aria-live="polite">ДД.ММ.ГГГГ</div></div>' +
      '<div class="field"><label>Ник в Telegram <span class="label-optional">необязательно</span></label>' +
      '<input id="rTelegram" placeholder="@qwerty, если есть" /></div>' +
      '<div class="field"><label>Регион участия</label><select id="rRegion"><option value="">Выберите регион</option>' +
      regions.map((r) => '<option value="' + r.id + '">' + esc(r.label) + '</option>').join('') +
      '</select></div>' +
      '<div class="field"><label>Ячейка Братства</label><select id="rCell" disabled><option value="">Сначала выберите регион</option></select>' +
      '<div class="row__sub" style="margin-top:var(--space-4)">Выбирается отдельно от места учёбы. Если нужной ячейки нет, оставьте «Региональное отделение».</div></div>' +
      '<div class="field"><label id="rUniversityLabel">Вуз</label><input id="rUniversityInput" autocomplete="off" placeholder="Название вуза" />' +
      '<div class="row__sub" style="margin-top:var(--space-4)">Если вуза нет в списке, напишите его полное название — он будет добавлен вместе с заявкой.</div>' +
      '<div id="rUniversitySuggestions" class="chips" style="margin-top:var(--space-8)"></div></div>' +
      '<div class="field"><label id="rFacultyLabel">Факультет</label><input id="rFaculty" /></div>' +
      '<div class="field"><label>Курс</label><select id="rCourse">' +
      '<option value="">Выберите курс</option>' +
      [1, 2, 3, 4, 5, 6].map((n) => '<option value="' + n + '">' + n + '</option>').join('') +
      '<option value="graduated">Окончил</option>' +
      '</select></div>' +
      '<div class="field" id="rWorkplaceField" hidden><label>Место работы</label><input id="rWorkplace" /></div>' +
      '<div class="field" id="rEducationLevelField"><label>Уровень обучения</label><select id="rEducationLevel">' +
      '<option value="">Выберите уровень</option>' +
      '<option value="bachelor">Бакалавриат</option>' +
      '<option value="master">Магистратура</option>' +
      '<option value="postgraduate">Аспирантура</option>' +
      '<option value="residency">Ординатура</option>' +
      '</select></div>' +
      '<div class="field"><label>Статус</label><select id="rStatus">' +
      '<option value="">Выберите статус</option>' +
      '<option value="activist">Корпорант</option>' +
      '<option value="member">Член Братства</option>' +
      '<option value="alumni">Выпускник</option>' +
      '</select></div>' +
      '<button class="btn btn--block" id="rSubmit">Отправить анкету</button></div>' +
      '</div>'
    , gen);

    wireMiniPairEntry();
    const phoneInput = document.getElementById('rPhone');
    const phoneStatus = document.getElementById('rPhoneStatus');
    const phoneButton = document.getElementById('rVerifyPhone');
    const submitButton = document.getElementById('rSubmit');
    const updateRequiredFields = () => {
      const graduated = document.getElementById('rCourse').value === 'graduated';
      for (const id of ['rName','rBirth','rPhone','rRegion','rUniversityInput','rFaculty','rCourse','rStatus','rWorkplace','rEducationLevel']) {
        const input = document.getElementById(id);
        input.required = id === 'rWorkplace' ? graduated : id === 'rEducationLevel' ? !graduated : true;
        const label = input.closest('.field').querySelector('label');
        label.htmlFor = id;
        if (input.required && !label.querySelector('.required-mark')) {
          label.insertAdjacentHTML('beforeend', ' <span class="required-mark" aria-hidden="true">*</span>');
        } else if (!input.required) label.querySelector('.required-mark')?.remove();
      }
    };
    updateRequiredFields();
    const inTelegram = Boolean(tg && tg.initData);
    const canRequestContact = Boolean(inTelegram && typeof tg.requestContact === 'function' && (!tg.isVersionAtLeast || tg.isVersionAtLeast('6.9')));
    const manualContactAllowed = Boolean(vkMini && data.manual_contact_allowed);
    let phoneVerified = Boolean(data.verified_phone);
    let submitting = false;

    if (manualContactAllowed) { phoneInput.type = 'tel'; phoneInput.inputMode = 'tel'; phoneInput.placeholder = '+7 900 000-00-00'; }
    else applyPhoneMask(phoneInput);
    if (vkRegistration) document.getElementById('rName').value = data.full_name || '';
    const details = document.getElementById('rDetails');
    const next = document.getElementById('rPhoneNext');
    const phoneChat = document.getElementById('rPhoneChat');
    const phoneBot = document.getElementById('rPhoneBot');
    if (typeof tg?.openTelegramLink === 'function') phoneBot.onclick = event => {
      event.preventDefault(); tg.openTelegramLink(phoneBot.href);
    };
    document.getElementById('rPhoneCheck').onclick = async function () {
      this.disabled = true;
      try {
        const status = await api('/register/phone');
        if (gen !== viewGen || !phoneInput.isConnected) return;
        if (status.verified) showPhoneState(status.phone);
        else phoneStatus.textContent = 'Отправьте /phone в чат с ботом, поделитесь номером и вернитесь сюда.';
      } catch (error) {phoneStatus.textContent = error.message;}
      finally {this.disabled = false;}
    };
    const canTypePhone = manualContactAllowed || (!inTelegram && !vkRegistration);
    function revealDetails(focus) {
      next.hidden = true; details.hidden = false;
      if (focus) document.getElementById('rName').focus();
    }
    next.onclick = () => {
      const number = phoneInput.value.trim();
      if (!/^[+0-9()\s-]+$/.test(number) || !/^\d{10,15}$/.test(number.replace(/\D/g,''))) return fieldError('rPhone','Введите действующий номер телефона');
      revealDetails(true);
    };
    function showPhoneState(phone) {
      phoneVerified = Boolean(phone);
      if (phone) phoneInput.value = phone;
      phoneInput.readOnly = phoneVerified || inTelegram || (vkRegistration && !manualContactAllowed);
      phoneStatus.textContent = phoneVerified
        ? '✓ Номер подтверждён ' + (vkRegistration ? vkLabel : 'Telegram')
        : (manualContactAllowed ? 'Введите номер для связи. Его проверит руководитель. Получение из VK — по желанию.' : vkRegistration ? 'Разрешите ' + vkLabel + ' передать номер телефона.' : canRequestContact
          ? 'Нажмите кнопку — Telegram покажет системное подтверждение'
          : (inTelegram ? 'Отправьте команду /phone в чат с ботом и снова откройте форму' : 'Введите номер телефона'));
      phoneStatus.classList.toggle('field-hint--success', phoneVerified);
      phoneButton.textContent = vkMini ? 'Получить из VK' : vkRegistration ? 'Подтвердить через ' + vkLabel : 'Подтвердить через Telegram';
      phoneButton.hidden = phoneVerified || (!vkRegistration && !canRequestContact);
      phoneButton.disabled = false;
      phoneChat.hidden = phoneVerified || !inTelegram || canRequestContact;
      if (phoneVerified) revealDetails(false);
      else next.hidden = !canTypePhone || !details.hidden;
      submitButton.disabled = submitting;
      if (phoneVerified) phoneInput.dispatchEvent(new Event('change'));
    }
    showPhoneState(data.verified_phone);

    async function waitForVerifiedPhone() {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const status = await api('/register/phone');
        if (gen !== viewGen || !phoneInput.isConnected) return;
        if (status.verified && status.phone) {
          showPhoneState(status.phone);
          toast('Номер подтверждён');
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      phoneStatus.textContent = 'Не получили номер. Вернитесь в чат с ботом и попробуйте ещё раз.';
      phoneChat.hidden = false;
      phoneButton.disabled = false;
    }

    phoneButton.onclick = async () => {
      if (vkMini) {
        phoneButton.disabled = true;
        phoneStatus.textContent = 'Ожидаю разрешение во ВКонтакте…';
        try {
          const proof = await vkMini.requestPhone();
          if (!proof.sign && manualContactAllowed) {
            if (gen !== viewGen) return;
            phoneInput.value = proof.phone_number;
            phoneStatus.textContent = 'Номер получен из VK как контактный. Его проверит руководитель; при необходимости исправьте его.';
            phoneButton.disabled = false;
            return;
          }
          const result = await api('/auth/vk-mini/phone', {method:'POST', body:proof});
          const current = await api('/register/context');
          if (gen !== viewGen) return;
          if (current.existing_account) { await renderRegisterView(gen, prefillRegionId); return; }
          showPhoneState(result.phone);
        } catch (error) {
          if (gen !== viewGen) return;
          phoneStatus.textContent = error.message + (manualContactAllowed && !/вручную/.test(error.message) ? ' Можно продолжить с номером, указанным вручную.' : '');
          phoneButton.disabled = false;
        }
        return;
      }
      if (vkRegistration) { phoneButton.disabled = true; try { await beginVkLogin(false); } catch(e) { toast(e.message); phoneButton.disabled = false; } return; }
      phoneButton.disabled = true;
      phoneStatus.textContent = 'Ожидаю подтверждение в Telegram…';
      try {
        tg.requestContact((granted) => {
          if (!granted) {
            phoneStatus.textContent = 'Можно подтвердить номер в чате с ботом командой /phone.';
            phoneChat.hidden = false;
            phoneButton.disabled = false;
            return;
          }
          waitForVerifiedPhone().catch((error) => {
            phoneButton.disabled = false;
            fail(error);
          });
        });
      } catch (error) {
        phoneButton.disabled = false;
        fail(error);
      }
    };
    const birthInput = document.getElementById('rBirth');
    applyDateMask(birthInput);
    const birthMin = data.birth_date_min || '1900-01-01';
    const birthMax = data.birth_date_max || new Date().toISOString().slice(0, 10);
    const checkBirth = () => {
      const problem = birthDateProblem(birthInput.value.trim(), birthMin, birthMax);
      birthInput.setAttribute('aria-invalid', problem ? 'true' : 'false');
      birthInput.setCustomValidity(problem);
      document.getElementById('rBirthStatus').textContent = problem || 'Дата указана верно';
      return problem;
    };
    birthInput.addEventListener('blur', checkBirth);
    birthInput.addEventListener('input', () => { if (birthInput.value.length === 10 || birthInput.getAttribute('aria-invalid') === 'true') checkBirth(); });

    const courseSelect = document.getElementById('rCourse');
    const workplaceField = document.getElementById('rWorkplaceField');
    const educationLevelField = document.getElementById('rEducationLevelField');
    const uniLabel = document.getElementById('rUniversityLabel');
    const facultyLabel = document.getElementById('rFacultyLabel');
    courseSelect.addEventListener('change', () => {
      const graduated = courseSelect.value === 'graduated';
      workplaceField.hidden = !graduated;
      // Окончил — уровень обучения больше не актуален, поле убираем совсем.
      educationLevelField.hidden = graduated;
      if (graduated) document.getElementById('rEducationLevel').value = '';
      // Вуз и факультет спрашиваем и у выпускника, но в прошедшем времени:
      // иначе «ВУЗ» рядом с «Окончил» читается как вопрос про сейчас, и
      // человек не понимает, что писать.
      uniLabel.textContent = graduated ? 'Где учились' : 'ВУЗ';
      facultyLabel.textContent = graduated ? 'Какой факультет окончили' : 'Факультет';
      updateRequiredFields();
    });

    const regionSelect = document.getElementById('rRegion');
    const cellSelect = document.getElementById('rCell');
    const uniInput = document.getElementById('rUniversityInput');
    const uniSuggestions = document.getElementById('rUniversitySuggestions');
    let selectedUniversityId = null;
    let uniTimer;

    async function loadCells() {
      const regionId = regionSelect.value;
      cellSelect.disabled = !regionId;
      cellSelect.innerHTML = '<option value="">Региональное отделение</option>';
      if (!regionId) return;
      try {
        const data = await api('/register/cells?region_id=' + regionId);
        if (gen !== viewGen || regionSelect.value !== regionId) return;
        cellSelect.innerHTML += data.items.map((c) => '<option value="' + c.id + '">' + esc(c.name) + '</option>').join('');
      } catch (error) { /* ячейка необязательна */ }
    }

    if (prefillRegionId && regions.some((r) => r.id === prefillRegionId)) {
      regionSelect.value = String(prefillRegionId);
    }
    const draftFields = ['rName','rBirth','rTelegram','rRegion','rCell','rUniversityInput','rFaculty','rCourse','rWorkplace','rEducationLevel','rStatus'];
    if (canTypePhone && !phoneVerified) draftFields.push('rPhone');
    if (restored) {
      for (const id of draftFields) {
        if (id !== 'rCell' && typeof restored.fields?.[id] === 'string') document.getElementById(id).value = restored.fields[id];
      }
      selectedUniversityId = Number.isSafeInteger(restored.university) ? restored.university : null;
      courseSelect.dispatchEvent(new Event('change'));
      if (canTypePhone && restored.details && /^\d{10,15}$/.test(phoneInput.value.replace(/\D/g,''))) revealDetails(false);
    }
    const initialRegion = regionSelect.value;
    loadCells().then(() => {
      if (restored?.fields?.rCell && regionSelect.value === initialRegion && gen === viewGen && !cellSelect.value) cellSelect.value = restored.fields.rCell;
    });
    const remember = () => {
      if (!data.draft_scope || gen !== viewGen || !details.isConnected) return;
      const fields = Object.fromEntries(draftFields.map(id => [id, document.getElementById(id).value]));
      try { sessionStorage.setItem(draftKey, JSON.stringify({scope:data.draft_scope, until:Date.now()+30*60*1000, fields, university:selectedUniversityId, details:!details.hidden})); } catch (_) {}
    };
    details.closest('.register-card').addEventListener('input', remember);
    details.closest('.register-card').addEventListener('change', remember);
    regionSelect.addEventListener('change', loadCells);

    uniInput.addEventListener('input', () => {
      selectedUniversityId = null;
      clearTimeout(uniTimer);
      const q = uniInput.value.trim();
      if (!q) { uniSuggestions.innerHTML = ''; return; }
      uniTimer = setTimeout(async () => {
        try {
          const res = await api('/register/universities?q=' + encodeURIComponent(q));
          if (gen !== viewGen || uniInput.value.trim() !== q) return;
          uniSuggestions.innerHTML = res.items.map((u) =>
            '<button type="button" class="chip" data-uni="' + u.id + '" data-name="' + esc(u.name) + '">' + esc(u.name) + '</button>'
          ).join('');
          on('[data-uni]', 'click', (event) => {
            selectedUniversityId = Number(event.currentTarget.dataset.uni);
            uniInput.value = event.currentTarget.dataset.name;
            uniSuggestions.innerHTML = '';
            remember();
          }, uniSuggestions);
        } catch (error) { /* автодополнение необязательно — молча пропускаем сбой */ }
      }, 300);
    });

    document.getElementById('rSubmit').onclick = async () => {
      if (submitting) return;
      // Все поля обязательны — эта анкета уже упрощённая версия отбора на
      // сайте, сокращать её дальше не нужно.
      const regionId = regionSelect.value ? Number(regionSelect.value) : null;
      const fullName = document.getElementById('rName').value.trim();
      if (fullName.length < 2) return fieldError('rName', 'Введите ФИО');
      const birthRaw = document.getElementById('rBirth').value.trim();
      const birthProblem = checkBirth();
      if (birthProblem) {
        birthInput.focus({preventScroll:true});
        birthInput.closest('.field').scrollIntoView({block:'center'});
        return;
      }
      const phone = document.getElementById('rPhone').value.trim();
      if ((inTelegram || vkRegistration) && !phoneVerified && !manualContactAllowed) return fieldError('rPhone', 'Подтвердите номер телефона');
      if (!phone) return fieldError('rPhone', 'Введите телефон');
      if (!/^[+0-9()\s-]+$/.test(phone) || phone.replace(/\D/g, '').length < 10 || phone.replace(/\D/g, '').length > 15) return fieldError('rPhone', 'Введите действующий номер телефона');
      let telegramUsername = document.getElementById('rTelegram').value.trim();
      if (telegramUsername && !telegramUsername.startsWith('@')) telegramUsername = '@' + telegramUsername;
      if (telegramUsername && !/^@[A-Za-z][A-Za-z0-9_]{2,31}$/.test(telegramUsername)) {
        return fieldError('rTelegram', 'Введите ник латиницей, например @qwerty');
      }
      if (!regionId) return fieldError('rRegion', 'Выберите отделение');
      const uniName = uniInput.value.trim();
      if (!uniName) return fieldError('rUniversityInput', 'Введите название вуза');
      const uniProblem = universityNameProblem(uniName);
      if (uniProblem) return fieldError('rUniversityInput', uniProblem);
      const faculty = document.getElementById('rFaculty').value.trim();
      if (!faculty) return fieldError('rFaculty', 'Введите факультет');
      const courseRaw = document.getElementById('rCourse').value;
      if (!courseRaw) return fieldError('rCourse', 'Выберите курс');
      const graduatedUniversity = courseRaw === 'graduated';
      const workplace = document.getElementById('rWorkplace').value.trim();
      if (graduatedUniversity && !workplace) return fieldError('rWorkplace', 'Укажите место работы');
      const educationLevel = document.getElementById('rEducationLevel').value;
      if (!graduatedUniversity && !educationLevel) return fieldError('rEducationLevel', 'Выберите уровень обучения');
      const status = document.getElementById('rStatus').value;
      if (!status) return fieldError('rStatus', 'Выберите статус');

      const universityId = selectedUniversityId;
      submitting = true; submitButton.disabled = true;
      try {
        await api('/register/submit', {
          method: 'POST',
          body: {
            full_name: fullName,
            birth_date: birthRaw,
            phone: phone,
            telegram_username: telegramUsername,
            region_id: regionId,
            cell_id: cellSelect.value ? Number(cellSelect.value) : null,
            university_id: universityId,
            university_name: uniName,
            faculty: faculty,
            course: graduatedUniversity ? null : Number(courseRaw),
            graduated_university: graduatedUniversity,
            workplace: graduatedUniversity ? workplace : null,
            education_level: graduatedUniversity ? null : educationLevel,
            status: status,
          },
        });
        forgetDraft();
        if (vkRegistration) { startRender((next) => renderRegisterView(next, prefillRegionId)); return; }
        setView('<div class="empty">✅ Анкета отправлена — ждите подтверждения. Можно закрыть это окно.</div>', gen);
      } catch (error) { if (gen === viewGen) fail(error); }
      finally { submitting = false; if (gen === viewGen) showPhoneState(phoneVerified ? data.verified_phone || phoneInput.value : null); }
    };
  }

  // --- Запуск ---------------------------------------------------------------

  function renderImpersonationBanner() {
    const banner = document.getElementById('impersonationBanner');
    if (state.me && state.me.impersonated_by) {
      banner.hidden = false;
      document.getElementById('impersonationName').textContent = state.me.full_name;
      document.getElementById('impersonationExit').onclick = async () => {
        try {
          await api('/me/stop-impersonation', { method: 'POST' });
          toast('Вернулись в свой аккаунт');
          location.reload();
        } catch (error) { fail(error); }
      };
    } else {
      banner.hidden = true;
    }
  }

  let countersRefreshTimer = null;
  function scheduleCountersRefresh() {
    clearTimeout(countersRefreshTimer);
    countersRefreshTimer = setTimeout(() => { refreshMe().then(() => { if (state.tab === 'academyManage') startRender(renderAcademyManage); }).catch(() => {}); }, 200);
  }

  async function refreshMe() {
    state.me = await api('/me');
    renderImpersonationBanner();
    renderCabinetSwitch();
    renderTabs();
    return state.me;
  }

  function renderBrowserLogin(session) {
    finishStartup();
    window.CabinetStartup.publicLogin(window.CabinetStartup.options || state.authOptions, () => location.reload(), session?.pending);
  }

  async function boot() {
    const introEl = document.getElementById('intro');
    const params = new URLSearchParams(location.search);
    const initialSession = window.CabinetStartup.initialSession;
    window.CabinetStartup.initialSession = null;
    const authOptionsRequest = window.CabinetStartup.options || api('/auth/options').catch(() => ({vk:false}));
    if (!vkMini && (tg?.initData || window.CabinetStartup.options)) {
      // Public login options are optional for an authenticated Telegram entry.
      // A stalled options request must not hold up the user's own account.
      state.authOptions = {vk:false};
      authOptionsRequest.then(options => { state.authOptions = options; });
    } else state.authOptions = await authOptionsRequest;
    if (vkMini) {
      if (introEl) introEl.classList.add('intro--hidden');
      document.querySelector('.topbar').hidden = true;
      document.getElementById('tabs').hidden = true;
      if (vkMini.linkToken) {
        let target;
        try { target = await api('/auth/vk-mini/link-preview', {method:'POST', body:{link_token:vkMini.linkToken}}); }
        catch (error) {
          setView('<div class="card register-card"><div class="card__title">Подключение недоступно</div><p>' + esc(error.message) + '</p><button class="btn" id="miniCancelLink">Продолжить без подключения</button></div>');
          document.getElementById('miniCancelLink').onclick = () => { vkMini.clearLink(); boot().catch(fail); };
          return;
        }
        setView('<div class="card register-card"><div class="card__title">Подключить ВКонтакте</div><p>Кабинет в Telegram: <strong>' + esc(target.full_name) + '</strong>.</p><p>Все роли, задания и история сохранятся. Если из VK уже отправлена повторная анкета, она будет закрыта после подключения.</p><p class="row__sub">Подтверждайте, только если это ваш кабинет и ссылку создали вы сами.</p><div class="btn-row"><button class="btn" id="miniConfirmLink">Подключить мой VK-аккаунт</button><button class="btn btn--ghost" id="miniCancelLink">Отмена</button></div></div>');
        submitOnce(document.getElementById('miniConfirmLink'), 'Подключаю…', async () => {
          try {
            await api('/auth/vk-mini/start', {method:'POST', body:{full_name:vkMini.fullName || '',link_token:vkMini.linkToken}});
            vkMini.clearLink(); await boot();
          } catch (error) { fail(error); }
        });
        document.getElementById('miniCancelLink').onclick = () => { vkMini.clearLink(); boot().catch(fail); };
        return;
      }
      try {
        const result = await api('/auth/vk-mini/start', {method:'POST', body:{full_name:vkMini.fullName || ''}});
        if (!result.registered) { startRender((gen) => renderRegisterView(gen, null)); return; }
      } catch (error) {
        const appId = state.authOptions && state.authOptions.vk_mini && String(state.authOptions.vk_mini.app_id);
        const reopen = error.status === 401 && /^[0-9]{1,20}$/.test(appId || '')
          ? '<a class="btn btn--ghost" target="_blank" rel="noopener noreferrer" href="https://vk.ru/app' + appId + '">Открыть заново в VK</a>' : '';
        setView('<div class="card register-card"><div class="card__title">Кабинет не открылся</div><p>' + esc(error.message) + '</p><div class="btn-row"><button class="btn" id="miniRetry">Попробовать снова</button>' + reopen + '</div></div>');
        document.getElementById('miniRetry').onclick = () => boot().catch(fail);
        return;
      }
    }
    if (params.get('login_error')) {
      const messages = {vk_unavailable:'VK ID временно недоступен. Повторите вход позже.',vk_conflict:'VK ID уже подключён к другому кабинету либо у кабинета уже есть другая привязка.',vk_access_closed:'Доступ к кабинету закрыт. Обратитесь к руководителю отделения.',vk_expired:'Ссылка входа устарела или уже использована. Начните вход заново.',vk_cancelled:'Вход через VK ID отменён.'};
      toast(messages[params.get('login_error')] || 'Не удалось подтвердить вход через VK ID. Начните вход заново.');
      const clean = new URL(location.href); clean.searchParams.delete('login_error'); history.replaceState(null,'',clean.pathname + clean.search);
    }
    if ((params.get('view') === 'register' || initialSession?.registration) && !vkMini) {
      // Незнакомый telegram_id — своя, самодостаточная форма без топбара/
      // вкладок (см. handlers/start.py, api/routers/register.py). Имени тут
      // ещё нет, приветствовать некого — прячем заставку сразу.
      if (introEl) introEl.classList.add('intro--hidden');
      const topbar = document.querySelector('.topbar');
      if (topbar) topbar.hidden = true;
      const regionParam = params.get('region_id');
      startRender((gen) => renderRegisterView(gen, regionParam ? Number(regionParam) : null));
      return;
    }

    try {
      state.me = await api('/me');
    } catch (error) {
      if (!vkMini && (!tg || !tg.initData) && error.status === 401) {
        if (introEl) introEl.classList.add('intro--hidden');
        const loginStatus = initialSession || await api('/auth/browser/status').catch(() => ({}));
        if (loginStatus.registration) { startRender((gen) => renderRegisterView(gen, null)); return; }
        renderBrowserLogin(loginStatus);
        return;
      }
      // Кабинет иногда не открывается по кнопке — по разовому сбою сети или
      // проверки подписи. Раньше здесь оставалась одна строка текста, и
      // единственным выходом было закрыть окно и открыть заново. Теперь
      // попытку можно повторить, не выходя.
      if (introEl) introEl.classList.add('intro--hidden');
      const needsBot = !vkMini && error.status === 403 && error.message.includes('/start');
      setView(
        '<div class="notice notice--warn">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.01"></path></svg>' +
        '<div><div>' + esc(needsBot ? 'Откройте бота и нажмите «Начать». Он подскажет, как получить доступ.' : 'Кабинет не открылся. ' + error.message) + '</div>' +
        (needsBot ? '<a class="btn" id="openStartBot" href="https://t.me/academist_lk_bot?start=welcome" target="_blank" rel="noopener noreferrer">Открыть бота</a>' : '') +
        '<button class="btn btn--small' + (needsBot ? ' btn--ghost' : '') + '" id="bootRetry">' + (needsBot ? 'Проверить доступ' : 'Попробовать снова') + '</button></div></div>');
      const startBot = document.getElementById('openStartBot');
      if (startBot && typeof tg?.openTelegramLink === 'function') startBot.onclick = event => {
        event.preventDefault(); tg.openTelegramLink(startBot.href);
      };
      const retry = document.getElementById('bootRetry');
      if (retry) retry.onclick = () => { setView('<div class="loader">Загружаю…</div>'); boot().catch(fail); };
      return;
    }

    try {
      sessionStorage.removeItem('academist.registration.tab');
      const stored = JSON.parse(sessionStorage.getItem(profileDraftKey));
      if (stored && (stored.owner !== state.me.id || stored.until <= Date.now())) rememberProfileDraft(null);
    } catch (_) {}
    document.querySelector('.topbar').hidden = false;
    document.getElementById('tabs').hidden = false;
    const previewProfile = document.getElementById('previewProfile');
    if (chatPreview) {
      previewProfile.innerHTML = avatarHtml(null, state.me.full_name);
      previewProfile.onclick = () => goSection('profile', true);
    }
    if (!vkMini && (!tg || !tg.initData) && !document.getElementById('browserLogout')) {
      const button = document.createElement('button');
      button.id = 'browserLogout'; button.className = 'btn btn--small btn--ghost';
      button.textContent = 'Выйти';
      button.onclick = async () => {
        try { await api('/auth/browser/logout', { method: 'POST' }); rememberProfileDraft(null); location.reload(); }
        catch (error) { fail(error); }
      };
      document.querySelector('.topbar__actions').appendChild(button);
    }
    const requestedArticle = Number(params.get('article'));
    const requestedPost = Number(params.get('post'));
    const taskReference = params.get('task') || '';
    let linkedTask = null, linkedTaskError = null;
    if (/^(?:event-)?[1-9][0-9]{0,15}$/.test(taskReference)) {
      try { linkedTask = await api('/tasks/entry/' + taskReference); }
      catch (error) { linkedTaskError = error; }
    }
    if (requestedArticle > 0 || requestedPost > 0 || taskReference) { if (introEl) introEl.classList.add('intro--hidden'); }
    else showIntroGreeting(state.me.full_name);

    state.regionId = state.me.regions.length ? state.me.regions[0].id : null;
    // Участнику без управленческих регионов переключаться не на что — сразу
    // в личный кабинет. У federal/coordinator/superuser — свой собственный
    // кабинет по умолчанию (аналитика по всем регионам и т.п.), а не первый
    // попавшийся регион. У leader/cell_leader — как и раньше, сразу в их
    // единственный регион.
    // Открывается всегда личный кабинет — у всех, независимо от должности.
    // Раньше руководителя встречала сводка его отделения, а федерального —
    // аналитика: приложение начиналось с работы, а не с человека. В кабинет
    // управления теперь заходят сами, переключателем в шапке.
    if (state.me.has_personal_cabinet) {
      state.cabinetMode = 'personal';
      state.tab = 'home';
    } else if (hasOwnCabinet()) {
      // Сюда попадает только первый superuser на пустой системе: он заводится
      // до того, как появилось хоть одно отделение (utils/users.py::
      // ensure_superuser), и карточки в составе у него ещё нет физически —
      // класть её некуда. Как только отделения появились, ему заводят карточку,
      // и он открывается личным кабинетом, как все. На боевой системе таких
      // сейчас ноль.
      state.cabinetMode = 'own';
      state.tab = 'analytics';
    } else {
      state.cabinetMode = 'region';
      state.tab = 'dashboard';
    }

    if ((requestedArticle > 0 && Number.isSafeInteger(requestedArticle)) || (requestedPost > 0 && Number.isSafeInteger(requestedPost))) state.tab = state.me.has_personal_cabinet ? 'home' : 'news';
    if (linkedTask) {
      if (linkedTask.box === 'outbox') {
        if (hasOwnCabinet()) state.cabinetMode = 'own';
        else if (state.me.regions.length) state.cabinetMode = 'region';
      }
      state.tab = 'tasks';
      if (state.cabinetMode === 'personal' && linkedTask.box === 'outbox') {
        // A former manager retains access to a task they authored. Their
        // current personal inbox remains the safe return destination.
        state.pendingTaskLink = {...linkedTask, box:'inbox', originalBox:'outbox', displayOnly:true};
      } else {
        state.tasksRequestedBox = linkedTask.box;
        state.pendingTaskLink = linkedTask;
      }
    }
    renderImpersonationBanner();
    renderCabinetSwitch();
    renderTabs();
    renderTab();
    if (requestedArticle > 0 && Number.isSafeInteger(requestedArticle)) articleUI.open(requestedArticle).catch(fail);
    else if (requestedPost > 0 && Number.isSafeInteger(requestedPost)) openLinkedPost(requestedPost);
    if (linkedTaskError || (taskReference && !linkedTask)) {
      const unavailable = !linkedTaskError || [403,404].includes(linkedTaskError.status);
      modal(unavailable ? 'Задача недоступна' : 'Задача не загрузилась',
        '<p>' + (unavailable ? 'Задачу удалили или она больше не назначена вам.' : 'Проверьте соединение и попробуйте ещё раз.') + '</p><div class="btn-row">' +
        (unavailable ? '' : '<button type="button" class="btn" id="linkedTaskRetry">Повторить</button>') +
        '<button type="button" class="btn btn--ghost" id="linkedTaskClose">В кабинет</button></div>', root => {
          root.querySelector('#linkedTaskClose').onclick = closeModal;
          const retry = root.querySelector('#linkedTaskRetry');
          if (retry) retry.onclick = () => { closeModal(true); boot().catch(fail); };
        });
    }
  }

  function finishStartup() {
    clearTimeout(greetingTimer);
    const intro = document.getElementById('intro');
    if (intro && !intro.inert) {
      intro.inert = true;
      intro.setAttribute('aria-hidden', 'true');
      if (!intro.querySelector('.intro__bg--visible') || motionPreference.matches) intro.hidden = true;
      intro.classList.add('intro--hidden');
    }
    const progress = document.getElementById('startupStatus');
    if (progress) progress.hidden = true;
  }

  boot().catch(() => {
    const intro = document.getElementById('intro');
    if (intro) intro.classList.add('intro--hidden');
    setView('<div class="card browser-login"><h2>Не удалось открыть кабинет</h2><p>Повторите загрузку. Если ошибка сохраняется, сообщите руководителю.</p><button class="btn" id="startupRetry">Попробовать снова</button></div>');
    document.getElementById('startupRetry').onclick = () => location.reload();
  });
})();

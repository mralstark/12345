/* Serve the official Telegram bridge locally so regional domain failures do
   not prevent an otherwise reachable Mini App from opening. */
(function () {
  'use strict';
  const script = document.querySelector("script[data-app]");
  const params = new URLSearchParams(location.search);
  const launch = new URLSearchParams(location.hash.replace(/^#/, ''));
  const vk = params.get('web') !== '1' && ['vk_app_id', 'vk_user_id', 'sign'].some((name) => params.has(name));
  const embedded = !vk && params.get('web') !== '1' && (launch.has('tgWebAppData') ||
    Boolean(window.TelegramWebviewProxy || window.external && window.external.notify));
  const version = document.documentElement.dataset.cabinetRelease;
  const app = version ? '/static/_release/' + version + '/app.js' : new URL(script.dataset.app || '/static/app.js', location.href).pathname;
  const cancellation = new AbortController();
  const startup = window.CabinetStartup = { cancelled: false };
  const deadline = setTimeout(() => cancellation.abort(), 60000);
  const deadlineReached = new Promise((resolve, reject) => {
    cancellation.signal.addEventListener('abort', () => reject(new Error('timeout')), {once:true});
  });

  let versionRequest;
  let offered = '';
  let releaseNotice;
  const edited = new WeakSet();
  function recordChange({target}) {
    if (target.matches?.('input:not([type=search]),textarea,select,[contenteditable=true]')) edited.add(target);
  }
  document.addEventListener('input', recordChange, true);
  document.addEventListener('change', recordChange, true);
  function unfinished() {
    if (startup.pendingWrites) return true;
    return [...document.querySelectorAll('input,textarea,select,[contenteditable=true]')].some(field => {
      if (field.type === 'file') return field.files.length > 0;
      if (!edited.has(field)) return false;
      if (field.type === 'checkbox' || field.type === 'radio') return field.defaultChecked !== field.checked;
      if (field.isContentEditable) return Boolean(field.textContent.trim());
      if (field.tagName === 'SELECT') return [...field.options].some(o => o.selected !== o.defaultSelected);
      return field.value !== field.defaultValue;
    });
  }
  // Keep the offer in the reading order. Never cover navigation, the
  // editor, or its save button, even if a dialog opens during the check.
  function positionNotice() {
    if (!releaseNotice) return;
    const dialog = document.querySelector('#modalRoot .modal-backdrop:not([inert]) .modal');
    if (dialog) dialog.append(releaseNotice);
    else document.getElementById('view')?.before(releaseNotice);
  }
  const modalRoot = document.getElementById('modalRoot');
  if (modalRoot) new MutationObserver(positionNotice).observe(modalRoot, {childList:true});
  async function checkRelease(afterAssetFailure = false) {
    if (!version || document.hidden) return;
    try {
      if (!versionRequest) {
        versionRequest = fetch('/webapp-version', {cache:'no-store'})
          .then(response => response.ok ? response.json() : null)
          .then(data => data?.version == null ? '' : String(data.version))
          .finally(() => { versionRequest = null; });
      }
      const next = await versionRequest;
      if (!next || next === version || document.hidden) return;
      const previous = releaseNotice;
      if (next === offered && (!afterAssetFailure || previous)) return;
      offered = next;
      const notice = document.createElement('aside');
      notice.className = 'release-notice';
      notice.setAttribute('aria-label','Обновление кабинета');
      const message = document.createElement('span');
      message.setAttribute('role','status');
      message.textContent = 'Доступна новая версия кабинета.';
      const update = document.createElement('button');
      update.type = 'button'; update.textContent = 'Обновить';
      update.onclick = () => {
        if (unfinished()) {
          message.textContent = startup.pendingWrites ? 'Дождитесь сохранения.' : 'Сначала сохраните изменения или закройте форму.';
          return;
        }
        if (!window.confirm('Сохраните незавершённый ввод. Перезагрузить кабинет сейчас?')) return;
        const url = new URL(location.href);
        url.searchParams.set('_r', next);
        location.replace(url.href);
      };
      const later = document.createElement('button');
      later.type = 'button'; later.textContent = 'Позже';
      later.onclick = () => { releaseNotice = null; notice.remove(); };
      previous?.remove();
      notice.append(message, update, later);
      releaseNotice = notice;
      positionNotice();
    } catch { /* Offline sessions can keep working on the currently loaded release. */ }
  }
  startup.assetFailed = () => checkRelease(true);
  startup.unfinished = unfinished;
  window.addEventListener('pageshow', () => checkRelease());
  document.addEventListener('visibilitychange', () => checkRelease());

  function progress(message) {
    const label = document.getElementById('startupMessage');
    if (label) label.textContent = message;
  }

  function workspaceStyles() {
    return Promise.all(Array.from(document.querySelectorAll('link[data-workspace-style]'), link => new Promise((resolve,reject) => {
      link.onload = resolve; link.onerror = () => reject(new Error('stylesheet'));
      link.rel = 'stylesheet';
    })));
  }

  async function publicRequest(path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const options = {signal:controller.signal, cache:'no-store', credentials:'same-origin'};
      if (body !== undefined) {
        options.method = 'POST'; options.headers = {'Content-Type':'application/json'}; options.body = JSON.stringify(body);
      }
      const response = await fetch('/api' + path, options);
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) throw new Error(typeof result?.detail === 'string' ? result.detail : 'Сервер временно недоступен. Попробуйте ещё раз.');
      return result;
    } catch (error) {
      if (error.name === 'AbortError' || error instanceof TypeError) throw new Error('Нет ответа от сервера. Проверьте соединение и повторите попытку.');
      throw error;
    } finally { clearTimeout(timer); }
  }

  function publicLogin(optionsPromise, authenticated, pendingApproval) {
    if (startup.stopPublicLogin) startup.stopPublicLogin();
    try {
      sessionStorage.removeItem('academist.profile.tab');
      sessionStorage.removeItem('academist.messages.v1');
      sessionStorage.removeItem('academist.registration.tab');
    } catch (_) { /* A storage-disabled browser can still sign in. */ }
    const view = document.getElementById('view');
    document.getElementById('intro').hidden = true;
    document.getElementById('impersonationBanner').hidden = true;
    document.getElementById('tabs').hidden = true;
    view.innerHTML = '<section class="card browser-login"><header class="browser-login__brand"><img src="/static/entry-mark.webp" width="50" height="53" alt="Братство Академистов"><h1>Личный кабинет</h1></header>'+
      '<p id="browserLoginHint">Подтвердите вход в боте и вернитесь в эту вкладку.</p>'+
      '<div id="browserLoginStatus" role="status" aria-live="polite"></div>'+
      '<button class="btn" type="button" id="browserLoginStart">Войти через Telegram</button><div id="browserLoginOther"></div>'+
      '<a class="public-join" href="https://t.me/academist_lk_bot?start=welcome" target="_blank" rel="noopener noreferrer">Создать кабинет или подать заявку</a></section>';
    const button = view.querySelector('#browserLoginStart'), status = view.querySelector('#browserLoginStatus');
    const hint = view.querySelector('#browserLoginHint');
    function link(label, url, className) {
      const el = document.createElement('a'); el.href = url; el.textContent = label;
      el.target = '_blank'; el.rel = 'noopener noreferrer'; el.className = className; return el;
    }
    Promise.resolve(optionsPromise).then(options => {
      if (!button.isConnected) return;
      const other = view.querySelector('#browserLoginOther');
      const id = String(options?.vk_mini?.app_id || '');
      if (/^[0-9]{1,20}$/.test(id)) other.append(link('Открыть через ВКонтакте','https://vk.ru/app'+id,'btn btn--vk'));
      if (options?.vk) {
        const vkButton = document.createElement('button'); vkButton.type = 'button'; vkButton.className = 'btn btn--vk'; vkButton.textContent = 'Войти с VK ID';
        vkButton.onclick = async () => {
          vkButton.disabled = true;
          try {
            const article = Number(params.get('article'));
            const result = await publicRequest('/auth/vk/start',{article_id:Number.isSafeInteger(article) && article > 0 ? article : null});
            const address = new URL(result.url); if (address.origin !== 'https://id.vk.ru') throw new Error('Не удалось открыть VK ID.');
            location.assign(address.href);
          } catch (error) {status.textContent = error.message; vkButton.disabled = false;}
        };
        other.append(vkButton);
      }
    }).catch(()=>{});
    let waiting = null, timer;
    function stopWaiting() {
      waiting = null;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', checkApproval);
      window.removeEventListener('online', checkApproval);
    }
    startup.stopPublicLogin = stopWaiting;
    function showPending(approval, address) {
      stopWaiting();
      waiting = {code: approval.code, until: Date.now() + 1000 * approval.expires_in, checking: false};
      hint.textContent = 'Сверьте код в боте и нажмите «Подтвердить вход». Затем вернитесь в эту вкладку.';
      status.innerHTML = '<p>Код подтверждения <strong></strong></p><p data-expiry></p><span data-connection></span>';
      status.querySelector('strong').textContent = String(approval.code);
      status.querySelector('[data-expiry]').textContent = 'Ждём подтверждения до ' +
        new Date(waiting.until).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
      if (address) status.append(link('Открыть бота', address.href, 'btn'));
      button.hidden = Boolean(address);
      button.disabled = false;
      button.textContent = 'Получить новую ссылку';
      document.addEventListener('visibilitychange', checkApproval);
      window.addEventListener('online', checkApproval);
      timer = setTimeout(checkApproval, 2000);
    }
    async function checkApproval() {
      clearTimeout(timer);
      if (!button.isConnected) { stopWaiting(); return; }
      const attempt = waiting;
      if (!attempt || attempt.checking || document.hidden) return;
      attempt.checking = true;
      let delay = 4000;
      try {
        const session = await publicRequest('/auth/browser/status');
        if (waiting !== attempt || !button.isConnected) return;
        if (session.authenticated || session.registration) { stopWaiting(); authenticated(); return; }
        if (session.pending && session.pending.code !== attempt.code) { showPending(session.pending); return; }
        // The user may have approved before expiry and returned much later.
        // Only a successful server response may retire the displayed attempt.
        if (!session.pending && Date.now() >= attempt.until) {
          stopWaiting();
          hint.textContent = 'Время подтверждения истекло. Начните вход заново.';
          status.replaceChildren();
          button.hidden = false; button.textContent = 'Войти через Telegram'; return;
        }
        status.querySelector('[data-connection]').textContent = '';
      } catch (_) {
        if (waiting !== attempt || !button.isConnected) return;
        status.querySelector('[data-connection]').textContent = 'Нет связи с кабинетом. Проверим подтверждение при восстановлении соединения.';
        delay = 8000;
      } finally {
        attempt.checking = false;
        if (waiting === attempt && button.isConnected && !document.hidden) timer = setTimeout(checkApproval, delay);
      }
    }
    button.onclick = async () => {
      const previous = waiting;
      stopWaiting();
      button.disabled = true; status.textContent = 'Подготавливаем вход…';
      try {
        const result = await publicRequest('/auth/browser/start',{});
        if (!button.isConnected) return;
        const address = new URL(result.url);
        if (address.origin !== 'https://t.me') throw new Error('Не удалось открыть Telegram.');
        showPending(result, address);
      } catch (error) {
        if (!button.isConnected) return;
        if (previous) {
          showPending({code:previous.code, expires_in:Math.max(0, (previous.until - Date.now()) / 1000)});
          status.querySelector('[data-connection]').textContent = error.message;
        } else { status.textContent = error.message; button.disabled = false; }
      }
    };
    if (pendingApproval) showPending(pendingApproval);
  }
  startup.publicLogin = publicLogin;

  function load(source, timeout, signal = cancellation.signal) {
    return new Promise((resolve, reject) => {
      const el = document.createElement('script');
      if (source === app) el.type = 'module';
      let settled = false;
      const done = (error) => {
        if (settled) return; settled = true; clearTimeout(timer);
        window.removeEventListener('error', executionError);
        if (signal) signal.removeEventListener('abort', aborted);
        el.onload = el.onerror = null;
        if (error) {
          el.remove();
          if (!signal?.aborted) void startup.assetFailed();
          reject(error);
        } else resolve();
      };
      const executionError = (event) => {
        if (event.filename && new URL(event.filename, location.href).href === new URL(source, location.href).href) {
          done(new Error('execution'));
        }
      };
      const timer = setTimeout(() => done(new Error('timeout')), timeout);
      const aborted = () => done(new Error('timeout'));
      if (signal && signal.aborted) { done(new Error('timeout')); return; }
      if (signal) signal.addEventListener('abort', aborted, {once:true});
      window.addEventListener('error', executionError);
      el.onload = () => done(); el.onerror = () => done(new Error('network'));
      el.src = source; document.head.appendChild(el);
    });
  }

  const modules = {
    messenger: {source: script.dataset.messenger || '/static/messenger.js', ready: () => Boolean(window.CabinetMessenger)},
    messengerRoom: {source: script.dataset.messengerRoom || '/static/messenger-room.js', ready: () => Boolean(window.CabinetMessengerRoom)},
    messengerMedia: {source: script.dataset.messengerMedia || '/static/messenger-media.js', ready: () => Boolean(window.CabinetMessengerMedia)},
    articles: {source: script.dataset.articles || '/static/articles.js', ready: () => typeof window.CabinetArticles === 'function'},
    funding: {source: script.dataset.funding || '/static/funding.js', ready: () => Boolean(window.CabinetFunding)},
    ball: {source: script.dataset.ball || '/static/ball.js', ready: () => Boolean(window.BratstvoBall)},
  };
  const pending = new Map();
  window.CabinetModules = {
    ensure(name) {
      const module = modules[name];
      if (!module) return Promise.reject(new Error('Unknown module'));
      if (module.ready()) return Promise.resolve();
      if (!pending.has(name)) {
        const request = load(module.source, 15000, null).then(() => {
          if (!module.ready()) throw new Error('Module unavailable');
        }).finally(() => pending.delete(name));
        pending.set(name, request);
      }
      return pending.get(name);
    },
  };

  Promise.race([(async () => {
    const plainBrowser = !embedded && !vk && !(window.Telegram?.WebApp?.initData && params.get('web') !== '1');
    if (plainBrowser && params.get('view') !== 'register' && !params.has('login_error')) {
      startup.options = publicRequest('/auth/options').catch(() => ({vk:false}));
      const session = await publicRequest('/auth/browser/status').catch(() => null);
      if (session && session.authenticated === false && session.registration === false) {
        publicLogin(startup.options, () => location.reload(), session.pending); return;
      }
      startup.initialSession = session;
    }
    const preload = document.createElement('link'); preload.rel = 'modulepreload'; preload.href = app; document.head.appendChild(preload);
    // Let Telegram reveal the lightweight entry even if a workspace stylesheet stalls.
    async function preparePlatform() {
      if (vk) {
        progress('Подготавливаем вход…');
        await load(script.dataset.vkBridge || '/static/vendor/vk-bridge.min.js', 45000);
        await load(script.dataset.vk || '/static/vk-platform.js', 45000);
        await window.CabinetVK.initialize();
      } else if (embedded) {
        progress('Подготавливаем вход через Telegram…');
        if (!window.Telegram?.WebApp) await load(script.dataset.telegram || '/static/vendor/telegram-web-app.js', 30000);
        try { window.Telegram.WebApp.ready(); } catch (_) { /* Older clients. */ }
      }
    }
    await Promise.all([preparePlatform(), workspaceStyles()]);
    if (startup.cancelled) return;
    document.documentElement.classList.remove('entry-shell');
    progress('Открываем ваш кабинет…');
    await load(app, 45000);
  })(), deadlineReached]).catch(() => {
    startup.cancelled = true;
    cancellation.abort();
    document.documentElement.classList.add('entry-shell');
    document.getElementById('impersonationBanner').hidden = true;
    const tabs = document.getElementById('tabs'); if (tabs) tabs.hidden = true;
    const view = document.getElementById('view');
    if (!view) return;
    view.replaceChildren();
    const card = document.createElement('div'); card.className = 'card browser-login';
    const text = document.createElement('p');
    text.textContent = 'Не удалось загрузить кабинет. Проверьте соединение и повторите попытку.';
    const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'btn';
    retry.textContent = 'Попробовать снова'; retry.onclick = () => location.reload();
    const web = document.createElement('a'); web.className = 'btn btn--ghost';
    const url = new URL(location.href); url.hash = ''; url.searchParams.set('web','1');
    for (const key of [...url.searchParams.keys()]) if (key.startsWith('vk_') || key === 'sign') url.searchParams.delete(key);
    web.href = url.href; web.textContent = 'Открыть веб-вход';
    card.append(text,retry,web); view.appendChild(card);
    const intro = document.getElementById('intro'); if (intro) intro.classList.add('intro--hidden');
  }).finally(() => clearTimeout(deadline));
})();

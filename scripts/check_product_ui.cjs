/* Product workflows against synthetic fixtures. Never connects to production. */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { launchBrowser, findAxe, openAccountAction, openSection } = require('./ui_test_runtime.cjs');
const root = path.resolve(__dirname, '..', 'webapp');
const output = path.resolve(process.argv[2] || path.join(__dirname, '..', 'test-artifacts', 'product'));
const origin = 'http://127.0.0.1:8357';
const screenshotDir = path.join(output, 'product-screenshots');
const axePath = findAxe();
const glassChecks = process.env.PRODUCT_GLASS_CHECK === '1';
const microChecks = process.env.PRODUCT_MICRO_CHECK === '1';
const browserEngine = process.env.PRODUCT_BROWSER || 'chromium';
const borderlessChecks = process.env.PRODUCT_BORDERLESS_CHECK === '1';
fs.mkdirSync(screenshotDir, { recursive: true });
const cover = '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="500"><rect width="900" height="500" fill="#302b22"/><path d="M0 450 900 80M100 500 900 170" stroke="#b49a68" stroke-width="2"/></svg>';
const lensPhases = [0, .12, .18, .3, .44, .54, .66, .72, .84, .9, 1];

function assertLensMotion(motion, label) {
  assert(motion, `${label} must animate`);
  assert(motion.duration >= 250 && motion.duration <= 350, `${label} must settle within the tab transition budget`);
  assert.deepEqual(motion.offsets, lensPhases, `${label} must keep the previous motion phases`);
  assert(motion.transformOnly && motion.minimumOpacity < .9, `${label} must stretch and lighten without changing layout`);
  assert(motion.arrivalScale >= 1.04 && motion.finalScale === 1, `${label} must grow briefly then settle at button size`);
  assert(Math.hypot(motion.finalX - motion.initialX, motion.finalY - motion.initialY) > 5, `${label} must travel between buttons`);
}

async function observeSurfaceMotion(page) {
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    window.fixtureSurfaceMotions = [];
    Element.prototype.animate = function (frames, options) {
      const target = this.matches('#view') ? 'page' : this.matches('.page-cover') ? 'cover' :
        this.matches('.modal') ? 'sheet' : this.matches('.tabs__marker') ? 'dock' :
        this.matches('.segment-selection') ? 'segment' :
        this.matches('.management-metrics') ? 'metrics' : null;
      if (target) {
        const first = new DOMMatrixReadOnly(frames[0].transform);
        const last = new DOMMatrixReadOnly(frames.at(-1).transform);
        const ghost = document.querySelector('.page-ghost');
        const previousPage = ghost?.querySelector('.page-ghost__page');
        let coverAlpha;
        if (target === 'cover') {
          const canvas = document.createElement('canvas').getContext('2d');
          canvas.fillStyle = getComputedStyle(this).backgroundColor;
          canvas.fillRect(0, 0, 1, 1);
          coverAlpha = canvas.getImageData(0, 0, 1, 1).data[3];
        }
        const marker = target === 'dock' || target === 'segment';
        const props = ['transform', 'easing', 'offset'];
        if (marker) props.push('opacity');
        const arrival = marker && new DOMMatrixReadOnly(frames.find(frame => frame.offset === .84)?.transform);
        window.fixtureSurfaceMotions.push({
          target, duration: options.duration,
          previousScreen: previousPage?.dataset.screen, screen: this.dataset.screen,
          transformOnly: frames.every(frame => Object.keys(frame).every(key => props.includes(key))),
          initialX: first.m41, initialY: first.m42, finalX: last.m41, finalY: last.m42,
          offsets: frames.map(frame => frame.offset), minimumOpacity: Math.min(...frames.map(frame => frame.opacity ?? 1)),
          arrivalScale: arrival ? Math.max(arrival.m11, arrival.m22) : null, finalScale: Math.max(last.m11, last.m22),
          coverAlpha, ghostInert: Boolean(ghost?.inert && ghost.getAttribute('aria-hidden') === 'true'),
          previousPageStatic: Boolean(previousPage && !previousPage.getAnimations().length),
        });
      }
      return animate.call(this, frames, options);
    };
  });
}

function assertPageSlides(motions, expected) {
  const pages = motions.filter(motion => motion.target === 'page');
  const covers = motions.filter(motion => motion.target === 'cover');
  assert.deepEqual(pages.map(page => [page.previousScreen, page.screen, page.initialX < 0 ? 'left' : 'right']), expected);
  assert.equal(covers.length, pages.length);
  pages.forEach((page, index) => {
    const cover = covers[index];
    assert(page.initialX && page.finalX === 0 && page.initialY === 0 && page.finalY === 0,
      'Each incoming screen must travel horizontally to its resting position');
    assert(page.transformOnly && cover.transformOnly && cover.coverAlpha === 255 &&
      cover.initialX === page.initialX && cover.finalX === page.finalX && cover.duration === page.duration,
      'The opaque cover must track the incoming screen in both directions');
    assert(page.ghostInert && page.previousPageStatic, 'Keep the previous page stationary and inert until covered');
  });
  return pages;
}

async function selectionGeometry(group, selectedSelector, markerSelector) {
  return group.evaluate((node, { selectedSelector, markerSelector }) => {
    const button = node.querySelector(selectedSelector);
    const markers = node.querySelectorAll(markerSelector);
    if (!button || markers.length !== 1) return { count: markers.length, selected: Boolean(button) };
    const marker = markers[0];
    const buttonRect = button.getBoundingClientRect();
    const face = marker.querySelector(':scope > .glass-lens');
    const markerRect = face.getBoundingClientRect();
    const groupRect = node.getBoundingClientRect();
    const style = getComputedStyle(face);
    const canvas = document.createElement('canvas').getContext('2d');
    canvas.fillStyle = style.backgroundColor;
    canvas.fillRect(0, 0, 1, 1);
    return {
      count: markers.length,
      hidden: marker.getAttribute('aria-hidden') === 'true',
      interactive: style.pointerEvents !== 'none' || getComputedStyle(marker).pointerEvents !== 'none',
      focused: button === document.activeElement,
      centered: Math.abs(buttonRect.x + buttonRect.width / 2 - markerRect.x - markerRect.width / 2) <= 2 &&
        Math.abs(buttonRect.y + buttonRect.height / 2 - markerRect.y - markerRect.height / 2) <= 2,
      inset: markerRect.width > 0 && markerRect.height > 0 &&
        markerRect.width <= buttonRect.width + 1 && markerRect.height <= buttonRect.height + 1,
      contained: markerRect.left >= groupRect.left - 1 && markerRect.right <= groupRect.right + 1 &&
        markerRect.top >= groupRect.top - 1 && markerRect.bottom <= groupRect.bottom + 1,
      image: style.backgroundImage,
      face: [...canvas.getImageData(0, 0, 1, 1).data],
      opacity: Number(style.opacity) * Number(getComputedStyle(marker).opacity),
      buttonHeight: buttonRect.height,
      buttonWidth: buttonRect.width,
    };
  }, { selectedSelector, markerSelector });
}

function assertSelectionGeometry(state, label) {
  assert(state.count === 1 && state.hidden && !state.interactive && state.centered && state.inset && state.contained,
    `${label} must use one decorative marker centered behind its selected button ${JSON.stringify(state)}`);
  assert(state.buttonWidth >= 43.5 && state.buttonHeight >= 43.5, `${label} must preserve its 44px touch target`);
  assert.equal(state.opacity, 1, `${label} must settle on the active button`);
}

async function scenario(browser, role, membership, width, variant = 'content', options = {}) {
  const manager = ['leader', 'coordinator', 'superuser'].includes(role);
  const own = ['coordinator', 'superuser'].includes(role);
  const empty = variant === 'empty';
  let feedError = variant === 'error';
  let liked = false;
  let taskStatus = 'new';
  let taskUnread = true;
  let taskArrived = true;
  let statusChanges = 0;
  let taskBoxRequests = [];
  let profileLoadGate = null;
  let dashboardLoadGate = null;
  const academyReplies = new Map();
  let taskVisitGate = null;
  let browserMismatchGate = null;
  let cabinetReloadGate = null;
  const browserAccountRequests = [];
  let taskResponseDelay = 0;
  let failOlderTaskPage = false;
  let olderTaskPageGate = null;
  const taskSearchCursors = [];
  let statusResponseDelay = 0;
  let taskStatusGate = null;
  let failTaskStatus = false;
  const taskReceipt = () => ({id:1, title:'Подготовить конспект для общей встречи', text:'Прочитать материал и записать три вопроса для обсуждения.',
    from_name:'Тестовый руководитель', to_name:'Тестовый участник', from_user_id:2, to_user_id:1,
    status:taskStatus, effective_status:taskStatus, status_label:{new:'Новая',in_progress:'В работе',review:'На проверке'}[taskStatus],
    deadline:'2026-12-10', is_read:!taskUnread, review_note:null});
  const createdTasks = [];
  const taskSubmissionKeys = [];
  let releaseTaskRequest;
  const newsSubmissionKeys = [];
  const invalidDateRequests = [];
  let deletedTaskRequests = 0;
  const externalRequests = [];
  let releaseHomeNews;
  const homeNewsGate = options.homeShortcut ? new Promise(resolve => { releaseHomeNews = resolve; }) : null;
  const requests = [];
  const errors = [];
  const audits = [];
  const loadedAssets = {};
  const planWrites = [];
  let plan = {id: 5, revision: 1, amount: 150000, note: 'Исходный план'};
  let microProgress = null;
  const name = `${role}-${membership}-${width}-${variant}${options.mode ? '-' + options.mode : ''}`;
  const regions = [{ id: 1, name: 'Тестовый регион с длинным названием' }, { id: 2, name: 'Второй регион' }];
  const context = await browser.newContext({ viewport: { width, height: 940 }, reducedMotion: options.reducedMotion || 'reduce',
    hasTouch: Boolean(options.touchCheck || options.searchBack), isMobile: Boolean(options.touchCheck || options.searchBack) });
  await context.addInitScript(searchHost => {
    if (searchHost === 'browser') return;
    window.Telegram = { WebApp: { initData: 'synthetic-only', ready() {}, expand() {},
      onEvent(name, fn) { if (name === 'themeChanged') this.themeChanged = fn; },
      setHeaderColor(color) { this.header = color; },
      setBackgroundColor(color) { this.background = color; },
      setBottomBarColor(color) { this.bottom = color; },
      isVersionAtLeast(version) { return searchHost === 'telegram' && Number(version) <= 8; }, openLink() {},
      BackButton: { isVisible: false, onClick(fn) {this.callback = fn;}, offClick() {}, show() { this.isVisible = true; }, hide() { this.isVisible = false; } },
    } };
  }, options.searchBack || '');
  if (options.mode === 'preflight') await context.addInitScript(() => {
    const calls = window.feedbackCalls = [];
    window.Telegram.WebApp.HapticFeedback = {
      selectionChanged() { calls.push('selection'); },
      impactOccurred(kind) { calls.push(kind); },
      notificationOccurred(kind) { calls.push(kind); },
    };
  });
  if (options.theme) await context.addInitScript(theme => localStorage.setItem('bratstvo_theme', theme), options.theme);
  const fixtureAccountCookie = 'fixture_cabinet_account';
  const setBrowserAccount = id => context.addCookies([
    {name:fixtureAccountCookie, value:String(id), url:origin, httpOnly:true, sameSite:'Strict'},
  ]);
  if (options.browserAccountSwitch) {
    await setBrowserAccount(1);
    await context.addInitScript(() => window.addEventListener('beforeunload', () => {
      const view = document.getElementById('view');
      if (!view) return;
      const oldViewCleared = !view.hasChildNodes() &&
        !document.querySelector('.page-ghost, .page-cover, .modal-backdrop, #impersonationBanner:not([hidden])') &&
        document.getElementById('tabs')?.hidden;
      sessionStorage.setItem('fixture_previous_cabinet_cleared', String(Boolean(oldViewCleared)));
    }));
  }
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { externalRequests.push(url.hostname); return route.abort(); }
    if (url.pathname === '/fixture/cover.svg') return route.fulfill({ contentType: 'image/svg+xml', body: cover });
    const method = route.request().method();
    let sessionActor = 1;
    if (url.pathname.startsWith('/api/')) {
      requests.push({path:url.pathname, method});
      if (options.browserAccountSwitch) {
        const cookie = (await context.cookies(origin)).find(item => item.name === fixtureAccountCookie);
        sessionActor = Number(cookie?.value);
        const actor = route.request().headers()['x-cabinet-actor'] || null;
        browserAccountRequests.push({path:url.pathname, method, actor, sessionActor});
        if (actor && actor !== String(sessionActor)) {
          // Hold background account probes so the submit exercises this branch.
          await (url.pathname === '/api/tasks/1/status' ? browserMismatchGate : cabinetReloadGate);
          return route.fulfill({status:409, headers:{'X-Cabinet-Session-Changed':'1'}, json:{detail:'Аккаунт изменился'}});
        }
      }
    }
    if (cabinetReloadGate && route.request().isNavigationRequest()) await cabinetReloadGate;
    const academyReply = academyReplies.get(url.pathname);
    if (academyReply) {
      if (academyReply.delay) await new Promise(resolve => setTimeout(resolve, academyReply.delay));
      if (academyReply.gate) await academyReply.gate;
      if (academyReply.status) return route.fulfill({status:academyReply.status, json:{detail:'Учебный отказ доступа'}});
    }
    let body, status = 200;
    if (url.pathname === '/api/auth/options') body = { vk: false };
    else if (url.pathname === '/api/auth/browser/status' && options.searchBack === 'browser') body = {authenticated:true,registration:false};
    else if (url.pathname === '/api/news/search' && options.searchBack) body = {
      items:[{id:102,content_kind:'article',article_title:'Как читать внимательно и запоминать важное',byline:'Академия',
        created_at:'2026-11-28T10:00:00Z',photos:[],reactions:[],views:1}],has_more:false,reaction_set:[],
    };
    else if (url.pathname === '/api/me') body = {
      id: sessionActor, full_name: sessionActor === 2 ? 'Сменённый Тестовый Аккаунт' : 'Константинопольская-Андреевская Александра', role, roles: [role], role_label: 'Тестовая роль',
      personal_status: membership, personal_status_label: membership === 'member' ? 'Академист' : 'Корпорант', has_personal_cabinet: true,
      is_supervisor: manager, can_post_news: manager, funding_enabled: own,
      messenger_enabled: options.mode === 'section-speed',
      regions: role === 'participant' ? [] : own ? regions : [regions[0]], editable_region_ids: manager ? [1] : [],
      counters: { news: 2, new_tasks: taskArrived ? 1 : 0, personal_events: 0 },
      ball: { invited: false, can_view_course: true, can_manage: manager },
    };
    else if (url.pathname === '/api/news' && method === 'POST' && options.authoring) {
      newsSubmissionKeys.push(route.request().headers()['idempotency-key']);
      if (newsSubmissionKeys.length === 1) return route.abort('failed');
      body = {id:103};
    } else if (url.pathname === '/api/news/byline') body = {byline:'Тестовое отделение'};
    else if (url.pathname === '/api/news') {
      if (homeNewsGate) await homeNewsGate;
      if (feedError || homeNewsGate) { status = 503; body = { detail: 'Synthetic temporary failure' }; }
      else body = { can_post: Boolean(options.authoring && !url.searchParams.has('personal')), reaction_set: [], seen_cursor: null, items: empty ? [] : [
        { id: 101, content_kind: 'post', byline: 'Тестовое отделение с длинным названием', text: 'Встречаемся в субботу. Возьмите с собой книгу и подготовьте вопросы для обсуждения.', created_at: '2026-11-29T10:00:00Z', photos: [{ id: 1, url: '/fixture/cover.svg' }], views: 12, reactions: liked ? [{ emoji: '❤️', mine: true, count: 1 }] : [], can_delete: false },
        { id: 102, content_kind: 'article', byline: 'Академия', text: 'Как читать и запоминать', article_title: 'Как читать внимательно и запоминать важное', article_summary: 'Практика чтения, заметок и самостоятельной работы.', created_at: '2026-11-28T10:00:00Z', photos: [], views: 8, reactions: [], can_delete: false },
      ] };
      if (status === 200 && !empty && options.longContent) {
        for (let i = 0; i < 18; i++) body.items.push({ id: 200 + i, content_kind: 'post', byline: 'Тестовая лента', text: 'Материал для проверки сохранения прокрутки. '.repeat(12), created_at: '2026-11-29T10:00:00Z', photos: [], views: i, reactions: [], can_delete: false });
      }
    } else if (url.pathname === '/api/news/101/reactions') { liked = !liked; body = { reactions: liked ? [{ emoji: '❤️', mine: true, count: 1 }] : [] }; }
    else if (url.pathname === '/api/news/articles/102') body = { id: 102, title: 'Как читать внимательно и запоминать важное', byline: 'Академия', created_at: '2026-11-28T10:00:00Z', reading_minutes: 2, summary: 'Небольшой текст для проверки чтения.', content: [{ tag: 'p', children: ['Читайте постепенно и записывайте главную мысль своими словами.'] }], photos: [], can_edit: false };
    else if (url.pathname === '/api/tasks' && method === 'POST') {
      const payload = route.request().postDataJSON();
      if (payload.deadline !== '2026-12-10') {
        invalidDateRequests.push(payload.deadline); status = 422; body = {detail:'Invalid synthetic deadline'};
      } else {
        taskSubmissionKeys.push(route.request().headers()['idempotency-key']);
        if (options.authoring && taskSubmissionKeys.length === 1) {
          await new Promise(resolve => { releaseTaskRequest = resolve; });
          return route.abort('failed');
        }
        const created = { id: 42, kind: 'task', title: payload.title, text: payload.text, from_name: 'Тестовый руководитель', to_name: 'Тестовый исполнитель', from_user_id: 1, to_user_id: 3, status: 'new', effective_status: 'new', status_label: 'Новая', deadline: payload.deadline, is_unread: false };
        createdTasks.push(created); body = created;
      }
    }
    else if (url.pathname === '/api/tasks/assignees') body = {items:[{id:3,full_name:'Тестовый исполнитель',role_label:'Участник'}]};
    else if (url.pathname === '/api/tasks/42' && method === 'DELETE') { deletedTaskRequests++; body = {ok:true}; }
    else if (url.pathname === '/api/tasks') {
      if (taskResponseDelay) await new Promise(resolve => setTimeout(resolve, taskResponseDelay));
      taskBoxRequests.push(url.searchParams.get('box'));
      body = { can_assign: manager && !url.searchParams.has('personal'), has_inbox: true,
        items: empty ? [] : [{...taskReceipt(), kind:'task', is_unread:taskUnread}] };
      if (body.items[0]) body.items[0].is_new_arrival = taskArrived;
      if (options.browserAccountSwitch && sessionActor === 1 && taskArrived) {
        // Along with the current task, this requires two acknowledgement batches.
        body.older_arrivals = Array.from({length:400}, (_, index) => ({id:String(1000 + index), submitted_at:null}));
      }
      if (!empty && options.longContent) {
        for (let i = 0; i < 16; i++) body.items.push({ ...body.items[0], id: 20 + i, title: 'Учебная задача ' + (i + 1), is_unread: false, is_new_arrival: false });
      }
      body.items.unshift(...createdTasks);
      if (options.taskSearch) {
        const cursor = url.searchParams.get('before_task');
        const fixture = (id, title, status) => ({...body.items[0], id, title, status, effective_status:status,
          status_label:status === 'done' ? 'Выполнена' : 'В работе', is_unread:false, is_new_arrival:false});
        if (cursor) {
          taskSearchCursors.push([cursor, url.searchParams.get('before_event')]);
          if (olderTaskPageGate) await olderTaskPageGate;
        }
        if (cursor === '80' && failOlderTaskPage) {
          failOlderTaskPage = false;
          return route.fulfill({status:503, json:{detail:'Учебный сбой загрузки'}});
        }
        if (cursor === '80') {
          body.items = [fixture(70, 'Закрыть архив прошлой встречи', 'done'), fixture(60, 'Переслать конспект участникам', 'in_progress')];
          body.next_page = {before_task:50, before_event:0};
        } else if (cursor === '50') {
          body.items = [fixture(40, 'Разобрать архив конспекта', 'in_progress')];
          body.next_page = null;
        } else {
          body.items = [fixture(90, 'Подготовить конспект для общей встречи', 'in_progress')];
          body.next_page = {before_task:80, before_event:0};
        }
      }
    } else if (url.pathname === '/api/tasks/1/status') {
      if (taskStatusGate) await taskStatusGate;
      if (statusResponseDelay) await new Promise(resolve => setTimeout(resolve, statusResponseDelay));
      statusChanges++;
      if (failTaskStatus) {
        failTaskStatus = false;
        status = 503;
        body = {detail:'Не удалось сохранить статус. Повторите попытку.'};
      } else {
        taskStatus = route.request().postDataJSON().status;
        body = taskReceipt();
      }
    }
    else if (url.pathname === '/api/tasks/visit') {
      if (taskVisitGate) await taskVisitGate;
      taskArrived = false;
      body = {ok:true};
    }
    else if (url.pathname === '/api/tasks/seen') { taskUnread = false; body = { ok: true }; }
    else if (url.pathname === '/api/academy/books') body = { items: empty ? [] : [{ id: 1, title: 'Введение в историю идей', size_bytes: 1258291 }, { id: 2, title: 'Практика внимательного чтения', size_bytes: 650000 }] };
    else if (url.pathname === '/api/academy/vocabulary') body = { items: empty ? [] : [{ term: 'Ответственность', definition: 'Готовность отвечать за собственные решения и результат.' }, { term: 'Наставник', definition: 'Человек, который помогает обсуждать цели и опыт.' }] };
    else if (url.pathname === '/api/downloads/prepare') body = { url: '/fixture/book.pdf', filename: 'test-book.pdf', expires_in: 600 };
    else if (url.pathname === '/api/profile/me' && profileLoadGate) {
      await profileLoadGate;
      return route.fulfill({status:403, json:{detail:'Доступ к профилю отозван'}});
    }
    else if (url.pathname === '/api/profile/me') {
      const university = sessionActor === 2 ? 'Второй учебный университет' : 'Тестовый университет';
      body = {id:sessionActor, avatar:options.hoverCheck ? '/fixture/cover.svg' : null,
        full_name:sessionActor === 2 ? 'Сменённый Тестовый Аккаунт' : 'Константинопольская-Андреевская Александра Петровна',
        status_label:membership === 'member' ? 'Академист' : 'Корпорант', is_member:membership === 'member',
        region_name:regions[0].name, role_title:manager ? 'Тестовая должность' : null, phone:'+79990000000',
        telegram_username:'@synthetic_example', birth_date:'2000-01-20', education:[{label:'ВУЗ', value:university}],
        university_name:university, course:3};
    }
    else if (url.pathname === '/api/shop') body = { items: [], stars: 0, purchases_open: false };
    else if (url.pathname === '/api/analytics/regions') body = {
      items: options.mode === 'navigation-browser' ? [{region_id:1, region:regions[0].name, members_total:1,
        new_members:0, income:0, expense:0, balance:0, events_done:0, events_total:1}] : [],
      totals: {}, period_label: 'Ноябрь',
    };
    else if (url.pathname === '/api/funding') body = {
      month: '2026-12', items: [{name: regions[0].name, region_id: 1, plan, issued: 0, remaining: plan.amount, can_manage: true}],
      totals: {planned: plan.amount, issued: 0, remaining: plan.amount, without_plan: 0},
    };
    else if (url.pathname === '/api/funding/entries') body = {items: [], has_more: false, month: '2026-12'};
    else if (url.pathname === '/api/funding/plan' && method === 'PUT') {
      const input = route.request().postDataJSON();
      planWrites.push(input);
      if (planWrites.length === 1) {
        plan = {...plan, revision: 2, amount: 180000, note: 'Правка коллеги'};
        status = 409; body = {detail: 'План уже изменился'};
      } else {
        plan = {...plan, revision: plan.revision + 1, amount: input.amount, note: input.note};
        body = plan;
      }
    }
    else if (url.pathname === '/api/dashboard') {
      if (dashboardLoadGate) await dashboardLoadGate;
      body = { members: { by_status: [], total: 0 }, upcoming_events: [], birthdays: [], finance: { balance: 0 }, counters: {} };
    }
    else if (url.pathname.startsWith('/api/')) body = {};
    if (body !== undefined) return route.fulfill({ status, json: body });
    const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/static\//, '');
    const file = path.resolve(root, relative);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404 });
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.webp': 'image/webp' };
    const source = fs.readFileSync(file);
    if (['app.js', 'product-ui.css', 'styles.css'].includes(relative)) loadedAssets[relative] = crypto.createHash('sha256').update(source).digest('hex');
    return route.fulfill({ contentType: types[path.extname(file)] || 'application/octet-stream', body: source });
  });
  const page = await context.newPage();
  if (options.reducedTransparency) {
    const session = await context.newCDPSession(page);
    await session.send('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-reduced-transparency', value: 'reduce' },
      { name: 'prefers-reduced-motion', value: options.reducedMotion || 'reduce' },
    ] });
  }
  page.on('pageerror', error => errors.push(error.message));

  async function audit(stage) {
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    // Entry transforms briefly scale a 44px control below its resting size.
    // Measure hit targets after that bounded animation, not midway through it.
    await page.waitForFunction(() => ['#view','#tabs','#modalRoot'].every(selector =>
      !document.querySelector(selector)?.getAnimations({subtree:true})
        .some(animation => animation.pending || animation.playState === 'running')));
    const result = await page.evaluate(() => {
      const visible = node => {
        const r = node.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[hidden],[inert]');
      };
      const buttons = Array.from(document.querySelectorAll('button,[role="button"],a[href],summary')).filter(visible);
      const describe = node => node.id || (node.dataset.tab && 'tab:' + node.dataset.tab) || node.className || node.tagName;
      const named = node => node.getAttribute('aria-label') || node.getAttribute('aria-labelledby') || node.getAttribute('title') || node.textContent.trim() || node.querySelector('img[alt]')?.alt;
      const blur = style => (style.backdropFilter || style.webkitBackdropFilter || 'none') !== 'none';
      const alpha = color => {
        const parts = color.match(/[\d.]+/g) || [];
        return color === 'transparent' ? 0 : parts.length === 4 ? Number(parts[3]) : 1;
      };
      const glassStyle = node => getComputedStyle(node, node.matches('#tabs,.glass-segments--ready') ? '::before' : null);
      const material = node => {
        const style = glassStyle(node);
        let glassParent = false;
        for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
          if (blur(glassStyle(parent))) { glassParent = true; break; }
        }
        const imageColors = style.backgroundImage.match(/rgba?\([^)]*\)/g) || [];
        const opaque = alpha(style.backgroundColor) >= .999 || imageColors.some(color => alpha(color) >= .999);
        return { target: describe(node), selected:node.matches('.chip--active,.more-list__item--active,.calendar__day--today,[aria-pressed="true"],[aria-selected="true"]'), ownBlur: blur(style), glassParent, opaque,
          backgroundColor: style.backgroundColor, backgroundImage: style.backgroundImage,
          backdrop: style.backdropFilter || style.webkitBackdropFilter || 'none' };
      };
      const framed = node => {
        const style = getComputedStyle(node);
        const sides = ['Top','Right','Bottom','Left'].filter(side => parseFloat(style['border' + side + 'Width']) > 0 &&
          style['border' + side + 'Style'] !== 'none' && alpha(style['border' + side + 'Color']) > .001);
        // A single horizontal rule separates rows on a shared surface.
        if (node.matches('.card .row') && sides.length === 1 && sides[0] === 'Bottom') return false;
        return sides.length > 0;
      };
      const controls = Array.from(document.querySelectorAll('button,[role="button"],a[href],summary,input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]),select,textarea')).filter(visible)
        .filter(node => !node.matches('.skip-link:not(:focus),.album__cell'));
      const chrome = glassStyle(document.getElementById('tabs'));
      return {
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        hasAppHeader: Boolean(document.querySelector('.topbar')),
        unnamed: buttons.filter(node => !named(node)).map(describe),
        smallTargets: buttons.filter(node => { const r = node.getBoundingClientRect(); return r.width < 43.5 || r.height < 43.5; }).map(node => ({ target: describe(node), width: Math.round(node.getBoundingClientRect().width), height: Math.round(node.getBoundingClientRect().height) })),
        blurSupported: CSS.supports('backdrop-filter', 'blur(1px)') || CSS.supports('-webkit-backdrop-filter', 'blur(1px)'),
        reducedTransparency: matchMedia('(prefers-reduced-transparency: reduce)').matches,
        glassControls: controls.map(material),
        floatingNavigation: Array.from(document.querySelectorAll('.bottom-nav')).filter(visible).map(material),
        framedControls: controls.filter(node => !node.matches('[aria-invalid="true"]') && framed(node)).map(describe),
        framedPanels: Array.from(document.querySelectorAll('.card,.post,.modal,.bottom-nav')).filter(visible).filter(framed).map(describe),
        gradientsOnSecondary: controls.filter(node => node.matches('.chip,.more-list__item,.act,.tab') &&
          getComputedStyle(node).backgroundImage.includes('gradient(')).map(describe),
        chromeMaterial: {backdrop:chrome.backdropFilter, prefixed:chrome.webkitBackdropFilter, background:chrome.backgroundColor, image:chrome.backgroundImage},
      };
    });
    audits.push({ stage, ...result });
    assert.equal(result.overflow, false, `${name} horizontal overflow on ${stage}`);
    assert.equal(result.hasAppHeader, false, `${name} unexpectedly has a persistent app header on ${stage}`);
    if (width === 390 && ((role === 'participant' && membership === 'activist') || role === 'superuser') &&
        ['feed', 'tasks', 'academy-books', 'profile', 'management-more', 'funding-plan-conflict'].includes(stage)) {
      if (fs.existsSync(axePath)) {
        if (!(await page.evaluate(() => Boolean(window.axe)))) await page.addScriptTag({ path: axePath });
        const accessibility = await page.evaluate(async () => {
          const result = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa'] } });
          return { violations: result.violations.map(item => ({ id: item.id, impact: item.impact,
            targets: item.nodes.map(node => node.target) })), incomplete: result.incomplete.length };
        });
        audits.at(-1).accessibility = accessibility;
      }
    }
  }

  async function settleMotion() {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.waitForFunction(() => !document.querySelector('.page-ghost, .page-cover') &&
      ['#view', '#tabs'].every(selector =>
        !document.querySelector(selector)?.getAnimations({subtree:true})
          .some(animation => animation.pending || animation.playState === 'running')));
  }

  async function checkSelectionMaterials(useTouch) {
    const activate = locator => useTouch ? locator.tap() : locator.click();
    const tab = page.locator('#tabs [data-tab="tasks"]');
    await activate(tab);
    const all = page.locator('[data-task-filter="all"]'), active = page.locator('[data-task-filter="active"]');
    await all.waitFor();
    await activate(all);
    await page.waitForFunction(() => document.querySelector('[data-task-filter="all"]')?.getAttribute('aria-pressed') === 'true');
    await settleMotion();
    const dock = page.locator('#tabs');
    assert.equal(await dock.locator('[aria-current="page"]').count(), 1);
    assert.equal(await tab.getAttribute('aria-current'), 'page');
    assert.equal(await active.getAttribute('aria-pressed'), 'false');
    const dockState = await selectionGeometry(dock, '[aria-current="page"]', '.tabs__marker');
    const filter = page.locator('.tasks-filters[data-glass-segments]');
    const filterState = await selectionGeometry(filter, '[aria-pressed="true"]', '.segment-selection');
    assertSelectionGeometry(dockState, 'Dock');
    assertSelectionGeometry(filterState, 'Task filter');
    assert.match(dockState.image, /gradient\(/, 'Dock must retain the previous Liquid Glass highlight');
    for (const [red, green, blue, alpha] of [dockState.face, filterState.face]) {
      assert(red > green && green > blue && alpha > 0 && alpha <= 115,
        'Each copper lens must let more than half the backdrop through');
    }
    const selectedButton = await all.evaluate(node => {
      const style = getComputedStyle(node);
      return {image: style.backgroundImage, color: style.backgroundColor};
    });
    assert.equal(selectedButton.image, 'none');
    assert.match(selectedButton.color, /^(transparent|rgba\(0,\s*0,\s*0,\s*0\))$/,
      'The selected filter uses only its sliding marker as the background');
    return {dock: dockState, filter: filterState};
  }

  async function checkPressedGlass(selector) {
    const group = page.locator(selector);
    const active = group.locator('button:is([aria-current="page"],[aria-pressed="true"])');
    const marker = group.locator(':scope > :is(.tabs__marker,.segment-selection)');
    const snapshot = () => marker.evaluate(node => {
      const face = node.querySelector('.glass-lens');
      const bounds = face.getBoundingClientRect();
      const style = getComputedStyle(face), optical = getComputedStyle(node, '::before');
      const pixel = document.createElement('canvas').getContext('2d');
      pixel.fillStyle = style.backgroundColor;
      pixel.fillRect(0,0,1,1);
      return { lift:node.dataset.lift, width:bounds.width, height:bounds.height,
        x:bounds.x + bounds.width/2, y:bounds.y + bounds.height/2,
        alpha:pixel.getImageData(0,0,1,1).data[3], bend:Number(optical.opacity) };
    });
    await marker.waitFor();
    await settleMotion();
    const rest = await snapshot();
    const target = await active.elementHandle();
    await page.mouse.move(rest.x, rest.y);
    await page.mouse.down();
    try {
      await settleMotion();
      const held = await snapshot();
      assert.equal(held.lift, 'held');
      assert(held.width > rest.width + 3 && held.height > rest.height + 5);
      assert(Math.abs(held.x - rest.x) <= 1 && Math.abs(held.y - rest.y) <= 1);
      assert(held.alpha < rest.alpha && held.bend > rest.bend);
      await page.mouse.move(rest.x + 32, rest.y);
      await settleMotion();
      const drag = await snapshot();
      assert.equal(drag.lift, 'drag');
      assert(drag.height > held.height && drag.alpha < held.alpha && drag.bend > held.bend);
      assert(drag.alpha <= 20 && drag.bend > .9, 'The dragged bubble must be clear with strong refraction');
      assert(Math.abs(drag.x - rest.x - 32) < 2);
      assert(await target.evaluate(node => node.matches('[aria-current="page"],[aria-pressed="true"]')));
      // Releasing off the control must return to the original selection.
      await page.mouse.move(rest.x + 32, rest.y - 80);
    } finally { await page.mouse.up(); }
    await settleMotion();
    const returned = await snapshot();
    assert.equal(returned.lift, undefined);
    assert.equal(returned.alpha, rest.alpha);
    assert(Math.abs(returned.x - rest.x) < 1 && Math.abs(returned.width - rest.width) < 1);
    await target.dispose();
  }

  async function checkSliderDrags() {
    const device = await context.newCDPSession(page);
    const touch = (type, point) => device.send('Input.dispatchTouchEvent', {type, touchPoints:point ? [point] : []});
    const center = async selector => {
      const {x, y, width, height} = await page.locator(selector).boundingBox();
      return {x:x + width / 2, y:y + height / 2};
    };
    async function drag(from, to, marker, cancel) {
      const start = await center(from), end = await center(to);
      const half = {x:(start.x + end.x) / 2, y:start.y};
      await touch('touchStart', start);
      await touch('touchMove', half);
      await page.waitForFunction(({marker, x}) => {
        const box = document.querySelector(marker).getBoundingClientRect();
        return Math.abs(box.left + box.width / 2 - x) < 4;
      }, {marker, x:half.x}, {timeout:3000});
      assert(await page.locator(from).evaluate(node => node.matches('[aria-current="page"],[aria-pressed="true"]')),
        'The preview must leave the current screen or filter selected until release');
      await touch('touchMove', end);
      await touch(cancel ? 'touchCancel' : 'touchEnd');
      await settleMotion();
    }
    try {
      const all = '[data-task-filter="all"]', active = '[data-task-filter="active"]';
      await drag(all, active, '.tasks-filters .segment-selection', true);
      assert.equal(await page.locator(all).getAttribute('aria-pressed'), 'true');
      assertSelectionGeometry(await selectionGeometry(page.locator('.tasks-filters'), '[aria-pressed="true"]', '.segment-selection'), 'Cancelled filter');
      await drag(all, active, '.tasks-filters .segment-selection', false);
      assert.equal(await page.locator(active).getAttribute('aria-pressed'), 'true');
      await drag('#tabs [data-tab="tasks"]', '#tabs [data-tab="home"]', '#tabs .tabs__marker', false);
      await page.locator('#view[data-screen="home"]').waitFor();
      assertSelectionGeometry(await selectionGeometry(page.locator('#tabs'), '[aria-current="page"]', '.tabs__marker'), 'Dragged dock');
    } finally { await device.detach(); }
  }

  async function runHoverChecks() {
    const evidence = microProgress = { mode: 'hover', loadedAssets, buttons: [] };
    assert(await page.evaluate(() => matchMedia('(hover:hover)').matches), 'Use a hover-capable desktop context');
    await goTab('profile'); await page.locator('#pEdit').waitFor(); await settleMotion();
    const snapshot = locator => locator.evaluate(node => {
      const style = getComputedStyle(node);
      return { color:style.color, backgroundColor:style.backgroundColor,
        backgroundImage:style.backgroundImage, hover:node.matches(':hover'), text:node.textContent.trim() };
    });
    async function inspect(selector, label, expectedHover) {
      const locator = page.locator(selector);
      await locator.scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const normal = await snapshot(locator), normalImage = path.join(screenshotDir, label + '-normal.png');
      await locator.screenshot({ path:normalImage });
      const box = await locator.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const hover = await snapshot(locator), hoverImage = path.join(screenshotDir, label + '-hover.png');
      await locator.screenshot({ path:hoverImage });
      assert.equal(hover.hover, true, label + ' must really match :hover');
      assert.equal(hover.color, expectedHover || normal.color, label + ' hover must preserve a readable semantic text colour');
      assert.equal(normal.backgroundImage, 'none', label + ' must have no nonselected gradient');
      assert.equal(hover.backgroundImage, 'none', label + ' hover must have no nonselected gradient');
      evidence.buttons.push({ selector, name:label, normal, hover, normalImage, hoverImage });
    }
    await inspect('[data-section-go="shop"]', 'secondary-shop');
    await inspect('#pEdit', 'primary-edit');
    await page.locator('#pEdit').click(); await page.locator('#pCancel').waitFor(); await settleMotion();
    await inspect('#pCancel', 'ghost-cancel'); await inspect('#pSave', 'primary-save');
    await page.locator('#pCancel').click(); await page.locator('#pEditPhoto').click();
    await page.locator('#pAvatarDrop').click(); await page.locator('#confirmYes').waitFor();
    await inspect('#confirmYes', 'danger-confirm', 'rgb(255, 170, 167)'); await page.locator('#confirmNo').click();
    evidence.selection = await checkSelectionMaterials(false);
    await inspect('[data-task-filter="all"]','selected-task-filter');
    assert.equal(requests.filter(request => request.method === 'DELETE').length, 0, 'Hover must not delete the avatar');
    fs.writeFileSync(path.join(output, 'hover-evidence.json'), JSON.stringify(evidence, null, 2));
    return evidence;
  }

  async function checkPeriodSlider() {
    const evidence = microProgress = { mode: options.mode };
    await openAccountAction(page, 'management');
    const group = page.locator('#view[data-screen="analytics"] .period-selector__kinds[data-glass-segments]');
    await group.locator('.segment-selection').waitFor();
    await settleMotion();
    const currentPeriod = '[aria-pressed="true"]';
    evidence.initial = await selectionGeometry(group, currentPeriod, '.segment-selection');
    assertSelectionGeometry(evidence.initial, 'Initial analytics period');
    await observeSurfaceMotion(page);

    async function choosePeriod(kind) {
      await page.evaluate(() => { window.fixtureSurfaceMotions.length = 0; });
      const marker = await group.locator('.segment-selection').elementHandle();
      const button = group.locator(`[data-an-kind="${kind}"]`);
      await button.focus();
      try {
        const [response] = await Promise.all([
          page.waitForResponse(response => {
            const url = new URL(response.url());
            return url.pathname === '/api/analytics/regions' && url.searchParams.get('period') === kind;
          }),
          page.keyboard.press('Enter'),
        ]);
        assert(response.ok(), 'Period must fetch analytics for the chosen selection');
        await group.locator(`[data-an-kind="${kind}"]${currentPeriod}`).waitFor();
        await settleMotion();
        assert.equal(await group.locator(currentPeriod).count(), 1);
        assert(await marker.evaluate(node => node === document.querySelector('#view .period-selector__kinds > .segment-selection')),
          'Analytics refresh must retain the marker so it can glide from its prior selection');
        const state = await selectionGeometry(group, currentPeriod, '.segment-selection');
        const starts = await page.evaluate(() => window.fixtureSurfaceMotions
          .filter(({target}) => target === 'metrics').map(({initialX}) => Math.sign(initialX)));
        assert.deepEqual(starts, options.reducedMotion === 'reduce' ? [] : [kind === 'month' ? -1 : 1],
          'Analytics results must enter once from the selected side without moving the filter bar');
        assertSelectionGeometry(state, `Analytics period ${kind}`);
        assert(state.focused, 'Selecting an analytics period must preserve keyboard focus');
        return state;
      } finally {
        await marker.dispose();
      }
    }

    evidence.year = await choosePeriod('year');
    evidence.travel = await page.evaluate(() => window.fixtureSurfaceMotions.find(({target}) => target === 'segment') || null);
    if (options.reducedMotion === 'reduce') assert.equal(evidence.travel, null, 'Reduced motion must snap the analytics marker to the selected period');
    else assertLensMotion(evidence.travel, 'Analytics period lens');

    if (options.reducedTransparency) {
      assert.equal(evidence.year.face[3], 255, 'Reduced transparency needs opaque analytics selection');
      assert.equal(evidence.year.image, 'none');
      const dock = await selectionGeometry(page.locator('#tabs'), '[aria-current="page"]', '.tabs__marker');
      assertSelectionGeometry(dock, 'Reduced-transparency dock');
      assert.equal(dock.face[3], 255, 'Reduced transparency needs an opaque dock selection');
      assert.equal(dock.image, 'none');
    }

    await page.setViewportSize({width:320, height:940});
    await page.evaluate(() => {document.documentElement.style.fontSize = '125%';});
    await settleMotion();
    evidence.narrow = await choosePeriod('all');
    evidence.reverse = await choosePeriod('month');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'An analytics lens crossing a wrapped row must not create horizontal overflow');

    await page.setViewportSize({width:1440, height:940});
    await page.evaluate(() => {document.documentElement.style.removeProperty('font-size');});
    await settleMotion();
    evidence.desktopPeriod = await selectionGeometry(group, currentPeriod, '.segment-selection');
    evidence.desktopDock = await selectionGeometry(page.locator('#tabs'), '[aria-current="page"]', '.tabs__marker');
    assertSelectionGeometry(evidence.desktopPeriod, 'Analytics period after resizing to desktop');
    assertSelectionGeometry(evidence.desktopDock, 'Vertical dock after resizing to desktop');
    return evidence;
  }

  async function checkAcademyLoading() {
    const root = page.locator('#view');
    const books = root.locator('.academy-book');
    const terms = root.locator('.academy-term');
    const select = section => root.locator('[data-academy-section="' + section + '"]');
    const home = async () => {
      await goTab('home');
      await root.locator('#feedRecent').waitFor();
    };
    const mePath = '/api/me';
    const booksPath = '/api/academy/books';
    const termsPath = '/api/academy/vocabulary';
    const reply = (path, timeout = 5000) => page.waitForResponse(response => new URL(response.url()).pathname === path, {timeout});
    if (options.academyLoading === 'measure') {
      const meDelay = 500;
      const materialsDelay = 450;
      academyReplies.set(mePath, {delay:meDelay});
      academyReplies.set(booksPath, {delay:materialsDelay});
      academyReplies.set(termsPath, {delay:materialsDelay});
      const samples = [];
      for (let index = 0; index < 7; index++) {
        let started = performance.now();
        await goTab('character');
        await books.first().waitFor();
        const libraryMs = Math.round(performance.now() - started);
        started = performance.now();
        await select('vocabulary').click();
        await terms.first().waitFor();
        samples.push({libraryMs, vocabularyMs:Math.round(performance.now() - started)});
        await select('library').click();
        await books.first().waitFor();
        await home();
      }
      return {mode:options.mode, meDelay, materialsDelay, samples};
    }

    function defer(path, status) {
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      academyReplies.set(path, {gate, status});
      return () => { academyReplies.delete(path); release(); };
    }
    const evidence = microProgress = {mode:options.mode};
    const catalogueReads = () => requests.filter(request => [booksPath, termsPath, '/api/ball/course'].includes(request.path));
    assert.deepEqual(catalogueReads(), [], 'Catalogue reads begin when the user opens Academy');
    let release = defer(mePath);
    try {
      const [catalogue] = await Promise.all([reply(booksPath, 1500), goTab('character')]);
      assert.equal(catalogue.status(), 200);
      assert.deepEqual(catalogueReads().map(request => request.path), [booksPath]);
      assert.equal(await books.count(), 0, 'Catalogue rows must wait for the fresh account context');
      // The selected tab must open without waiting for account data. Never
      // put stale private records into the destination's loading shell.
      assert.equal(await root.getAttribute('aria-busy'), 'true');
      assert.equal(await root.getAttribute('data-screen'), 'character');
      assert.equal(await root.locator('#feedRecent').count(), 0);
      assert.equal(await root.locator('.section-skeleton[role="status"]').count(), 1);
    } finally { release(); }
    await books.first().waitFor();
    evidence.contextGatesCatalogue = true;

    const query = root.locator('#academySearch');
    await query.fill('историю');
    academyReplies.set(termsPath, {status:403});
    await select('vocabulary').click();
    await root.getByText('Материал недоступен.', {exact:true}).waitFor();
    assert.equal(await terms.count(), 0);
    academyReplies.delete(termsPath);
    await root.locator('#academyRetry').click();
    await terms.first().waitFor();
    await select('library').click();
    await books.first().waitFor();
    assert.equal(await query.inputValue(), 'историю');
    evidence.materialDenialCanRetry = true;

    release = defer(termsPath);
    try {
      await Promise.all([page.waitForRequest(request => new URL(request.url()).pathname === termsPath), select('vocabulary').click()]);
      await home();
      const pending = reply(termsPath);
      release();
      await pending;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await terms.count(), 0);
      assert.equal(await root.locator('#feedRecent').count(), 1);
    } finally { release(); }
    evidence.lateCatalogueIgnored = true;

    release = defer(mePath, 401);
    try {
      const [catalogue] = await Promise.all([reply(termsPath, 1500), goTab('character')]);
      assert.equal(catalogue.status(), 200);
      assert.equal(await terms.count(), 0);
    } finally { release(); }
    await root.getByText('Не удалось загрузить раздел', {exact:true}).waitFor();
    assert.equal(await terms.count(), 0, 'An expired account must not display a completed catalogue response');
    evidence.expiredContextHidesCatalogue = true;
    return evidence;
  }

  async function runMicroInteractions() {
    if (options.mode === 'section-speed') return require('./check_section_speed.cjs')({page, settleMotion});
    if (options.mode === 'preflight') return require('./check_preflight_ui.cjs')({page, context, settleMotion, goTab, origin});
    if (options.mode === 'navigation-gestures') {
      return require('./check_navigation_gestures.cjs')({page, context, settleMotion, goTab, observeSurfaceMotion, assertPageSlides, screenshotDir, academyReplies});
    }
    if (options.mode === 'navigation-browser') {
      await settleMotion();
      await observeSurfaceMotion(page);
      // Skip a slow destination to the right of Tasks. It must not become
      // the starting point for the slide from the still-visible feed.
      let releaseProfile;
      profileLoadGate = new Promise(resolve => { releaseProfile = resolve; });
      try {
        const pending = page.waitForRequest(request => new URL(request.url()).pathname === '/api/profile/me');
        await page.locator('.home-profile').click();
        await pending;
        await goTab('tasks');
        await page.locator('#taskList').waitFor();
      } finally { releaseProfile(); }
      await settleMotion();
      await openAccountAction(page, 'management');
      const region = page.locator('#view .analytics-region');
      await region.click();
      await page.locator('#view[data-screen="dashboard"]:not([aria-busy]) #backToManagement').waitFor();
      await page.waitForFunction(() => history.state?.academistDetail);
      await page.evaluate(() => history.back());
      await region.waitFor();
      await goTab('character');
      await page.locator('#academySearch').waitFor();
      await settleMotion();
      await goTab('reports');
      await page.locator('#reportBack').waitFor();
      await settleMotion();
      await page.locator('#reportBack').click();
      await page.locator('#academySearch').waitFor();
      await settleMotion();
      await goTab('analytics');
      await region.waitFor();
      await settleMotion();
      assertPageSlides(await page.evaluate(() => window.fixtureSurfaceMotions), [
        ['home','tasks','right'],
        // No layer may be carried between cabinets. Reports is a detail
        // of its actual origin even if it is listed above it in «Разделы».
        ['analytics','character','right'], ['character','reports','right'],
        ['reports','character','left'], ['character','analytics','left'],
      ]);
      return {mode:options.mode, skippedPending:true, regionBack:true, reportBack:true};
    }
    if (options.themeSync) {
      const readGlass = () => page.evaluate(() => {
        const material = selector => {
          const element = document.querySelector(selector);
          const css = getComputedStyle(element, element.matches('#tabs,.glass-segments--ready') ? '::before' : null);
          return { color: css.backgroundColor, filter: css.backdropFilter || css.webkitBackdropFilter || 'none' };
        };
        return {
          wallpaper: getComputedStyle(document.body, '::before').backgroundImage,
          crest: getComputedStyle(document.body, '::after').backgroundImage,
          panel: material('.post'), dock: material('#tabs'), control: material('#feedSearchToggle'),
          filters: material('.feed-filters'), shortcut: material('.work-queue__item'),
          webkitBackdrop: CSS.supports('-webkit-backdrop-filter','blur(1px)'),
          supportsBlur: CSS.supports('backdrop-filter','blur(1px)') || CSS.supports('-webkit-backdrop-filter','blur(1px)'),
        };
      });
      function expectGlass(glass, maxAlpha) {
        assert(glass.wallpaper.includes('graphite-folds-') && glass.crest.includes('emblem-transparent.png'));
        if (!glass.supportsBlur) return;
        for (const surface of [glass.panel, glass.dock, glass.control, glass.filters, glass.shortcut]) {
          const {color, filter} = surface;
          const [red, green, blue, alpha] = color.match(/[\d.]+/g).map(Number);
          assert(red === green && green === blue && alpha > 0, 'Expected neutral glass: ' + color);
          if (surface === glass.dock && glass.webkitBackdrop) {
            // Some WebKit compositors retain the filter string but paint no blur.
            // Limit how much of a line of text can show through the navigation.
            assert(alpha >= .8 && alpha <= .9, 'Expected translucent, readable WebKit dock: ' + color);
          } else {
            assert(alpha <= maxAlpha, 'Expected clear glass: ' + color);
          }
          assert(filter.includes('blur('), 'The outer glass surface should blur its backdrop');
        }
      }
      async function expectTheme(theme) {
        const colors = await page.evaluate(() => {
          const app = window.Telegram.WebApp;
          return [document.documentElement.dataset.theme, document.querySelector('meta[name="theme-color"]').content,
            app.header, app.background, app.bottom];
        });
        const color = theme === 'dark' ? '#181818' : '#f2f2f2';
        assert.deepEqual(colors, [theme, color, color, color, color]);
      }
      const hostTheme = theme => page.evaluate(value => {
        const host = window.Telegram.WebApp;
        host.colorScheme = value;
        host.themeChanged();
      }, theme);
      await expectTheme('dark');
      const glass = await readGlass();
      expectGlass(glass, .32);
      await page.locator('.home-profile').tap();
      await page.locator('#profileAppearance .segment-selection').waitFor();
      await hostTheme('light');
      await expectTheme('dark');
      await page.locator('[data-appearance="system"]').tap();
      await expectTheme('light');
      await hostTheme('dark');
      await expectTheme('dark');
      await page.locator('[data-appearance="light"]').tap();
      await expectTheme('light');
      await page.reload({waitUntil:'domcontentloaded'});
      await page.locator('#feedRecent').waitFor();
      await expectTheme('light');
      const lightGlass = await readGlass();
      expectGlass(lightGlass, .45);
      return {mode:options.mode, matchesHost:true, preservesExplicitChoice:true, glass, lightGlass};
    }
    if (options.academyLoading) return checkAcademyLoading();
    if (options.periodSlider) return checkPeriodSlider();
    if (options.browserAccountSwitch) {
      const evidence = microProgress = {mode:options.mode, navigationFailures:[]};
      page.on('requestfailed', request => {
        if (request.isNavigationRequest()) evidence.navigationFailures.push(request.failure()?.errorText || 'Unknown failure');
      });
      const currentView = page.locator('#view');
      const dialog = page.getByRole('dialog');
      const byPath = pathname => request => new URL(request.url()).pathname === pathname;
      const forPath = pathname => response => byPath(pathname)(response.request());
      const statusPath = '/api/tasks/1/status';
      const visitPath = '/api/tasks/visit';
      await goTab('profile');
      await currentView.getByText('Тестовый университет', {exact:true}).waitFor();
      assert(browserAccountRequests.some(request => request.path === '/api/profile/me' && request.actor === '1' && request.sessionActor === 1));
      let releaseVisit, releaseMismatch, releaseReload;
      taskVisitGate = new Promise(resolve => { releaseVisit = resolve; });
      browserMismatchGate = new Promise(resolve => { releaseMismatch = resolve; });
      cabinetReloadGate = new Promise(resolve => { releaseReload = resolve; });
      try {
        const [queuedVisit] = await Promise.all([page.waitForRequest(byPath(visitPath)), goTab('tasks')]);
        assert.equal(queuedVisit.postDataJSON().items.length, 400);
        await currentView.locator('[data-task="1"]').click();
        await page.waitForFunction(() => Boolean(history.state?.academistDetail));
        await Promise.all([page.waitForResponse(forPath('/api/me')), dialog.getByRole('button', {name:'Взять в работу'}).click()]);
        await dialog.getByText('Задача в работе', {exact:true}).waitFor();
        assert.equal(statusChanges, 1);
        assert(browserAccountRequests.some(request => request.path === statusPath && request.actor === '1' && request.sessionActor === 1));

        await setBrowserAccount(2);
        await dialog.getByRole('button', {name:'Сдать задачу'}).click();
        const submit = dialog.getByRole('button', {name:'Отправить на проверку'});
        const [staleWrite] = await Promise.all([page.waitForRequest(byPath(statusPath)), submit.click()]);
        assert.equal(await staleWrite.headerValue('x-cabinet-actor'), '1');
        await dialog.getByText('Сохраняем статус…', {exact:true}).waitFor();
        assert(await submit.isDisabled());
        const rejectedWrite = page.waitForResponse(forPath(statusPath));
        const reload = page.waitForRequest(request => request.isNavigationRequest() && byPath('/')(request));
        releaseMismatch();
        const [conflict] = await Promise.all([rejectedWrite, reload]);
        assert.equal(conflict.status(), 409);
        evidence.staleWriteRejected = true;
        assert.deepEqual(browserAccountRequests.filter(request => request.path === statusPath).map(request => [request.actor, request.sessionActor]),
          [['1', 1], ['1', 2]]);
        assert.equal(statusChanges, 1, 'Only the write under the original account may reach the task handler');
        releaseVisit();
        // WebKit can cancel the old document's requests as soon as reload starts.
        const receipt = await queuedVisit.response();
        evidence.pendingVisitOutcome = receipt ? receipt.status() : 'cancelled';
        assert([200, 'cancelled'].includes(evidence.pendingVisitOutcome));
      } finally {
        releaseVisit();
        releaseMismatch();
        releaseReload();
      }
      await page.locator('#feedRecent').waitFor({timeout:15000});
      assert.equal(await page.evaluate(() => Boolean(history.state?.academistDetail)), false);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('fixture_previous_cabinet_cleared')), 'true',
        'Previous account content must be cleared before the new document loads');
      evidence.oldViewClearedBeforeReload = true;
      assert.deepEqual(browserAccountRequests.filter(request => request.path === visitPath).map(request => [request.actor, request.sessionActor]),
        [['1', 1]], 'The pending acknowledgement must not send another old-account batch after the conflict');
      evidence.queuedWriteStopped = true;
      await goTab('profile');
      await currentView.getByText('Второй учебный университет', {exact:true}).waitFor();
      assert.equal(await currentView.getByText('Тестовый университет', {exact:true}).count(), 0);
      assert(browserAccountRequests.some(request => request.path === '/api/profile/me' && request.actor === '2' && request.sessionActor === 2));
      assert.deepEqual(browserAccountRequests.filter(request => request.sessionActor === 2 && request.method === 'POST' && !request.actor),
        [], 'The old tab must not send unbound writes after the account changes');
      assert.deepEqual(evidence.navigationFailures, []);
      evidence.newAccountLoaded = true;
      return evidence;
    }
    if (options.privateLoading) {
      const currentView = page.locator('#view');
      const detail = 'Тестовый университет';
      await goTab('profile');
      await currentView.getByText(detail, {exact:true}).waitFor();
      await goTab('tasks');
      await page.locator('#taskList').waitFor();
      let resolveProfile;
      profileLoadGate = new Promise(resolve => { resolveProfile = resolve; });
      try {
        await goTab('profile');
        await page.locator('#view[aria-busy="true"]').waitFor();
        assert.equal(await currentView.getByText(detail, {exact:true}).count(), 0,
          'A return to Profile must wait for fresh private data');
        assert(await currentView.locator('#taskList').isVisible(), 'A same-cabinet request should keep the last rendered page in place');
        assert(await currentView.evaluate(node => node.inert), 'Controls from the previous page must not act on the pending destination');
        assert.equal(await page.locator('.page-ghost, .page-cover').count(), 0,
          'A delayed destination must not start a screen transition');
      } finally { resolveProfile(); }
      await currentView.getByText('Не удалось загрузить раздел', {exact:true}).waitFor();
      assert.equal(await currentView.getByText(detail, {exact:true}).count(), 0);
      return {mode:options.mode, privateDataAbsentWhileLoading:true, accessFailureShown:true};
    }
    if (options.cabinetLoading) {
      await goTab('profile');
      const currentView = page.locator('#view');
      await currentView.getByText('Тестовый университет', {exact:true}).waitFor();
      let releaseDashboard;
      dashboardLoadGate = new Promise(resolve => { releaseDashboard = resolve; });
      try {
        const request = page.waitForRequest(item => new URL(item.url()).pathname === '/api/dashboard');
        await openAccountAction(page, 'management');
        await request;
        await currentView.locator('.section-skeleton').waitFor();
        assert.equal(await currentView.getByText('Тестовый университет', {exact:true}).count(), 0);
        assert.equal(await page.locator('.page-ghost, .page-cover').count(), 0,
          'Switching cabinets must not preserve the previous private page as a visual layer');
      } finally { releaseDashboard(); }
      await page.locator('#view[data-screen="dashboard"]:not([aria-busy="true"])').waitFor();
      return {mode:options.mode, previousCabinetCleared:true};
    }
    if (options.taskDetail) {
      await goTab('tasks');
      const input = page.locator('#taskSearch');
      await input.fill('конспект');
      const row = page.locator('[data-task="1"]');
      await row.click();
      const listReads = taskBoxRequests.length;
      const dialog = page.getByRole('dialog');
      const badge = dialog.locator('[data-task-card-status]');
      const take = dialog.getByRole('button',{name:'Взять в работу'});
      const submit = dialog.getByRole('button',{name:'Сдать задачу'});
      const back = () => page.evaluate(() => window.Telegram.WebApp.BackButton.callback());
      let releaseStatus;
      taskStatusGate = new Promise(resolve => { releaseStatus = resolve; });
      await take.click();
      await dialog.getByText('Сохраняем статус…',{exact:true}).waitFor();
      assert(await submit.isDisabled());
      await back();
      await dialog.waitFor({state:'hidden'});
      if (options.taskDetailLate) {
        await input.fill('вопроса');
        await page.locator('[data-task="20"]').click();
        releaseStatus();
        await row.locator('.badge').filter({hasText:'В работе'}).waitFor();
        assert.equal(await dialog.locator('#modalTitle').textContent(), 'Учебная задача 1');
        assert.equal(await dialog.locator('[data-task-card-status]').textContent(), 'Новая');
        assert.equal(await dialog.locator('[data-task-status-feedback]').textContent(), '');
        await back();
        await dialog.waitFor({state:'hidden'});
        assert.equal(statusChanges, 1);
        return {mode:options.mode, unaffectedDialog:true, listRefreshed:true};
      }
      await row.click();
      assert(await take.isDisabled());
      assert(await submit.isDisabled());
      releaseStatus();
      await dialog.getByText('Задача в работе',{exact:true}).waitFor();
      assert.equal(await badge.textContent(), 'В работе');
      assert.equal(await row.locator('.badge').textContent(), 'В работе');
      assert.equal(await take.count(), 0);
      assert.equal(statusChanges, 1);
      failTaskStatus = true;
      await submit.click();
      await dialog.getByRole('button',{name:'Отправить на проверку'}).click();
      await dialog.getByRole('alert').getByText('Не удалось сохранить статус. Повторите попытку.').waitFor();
      assert.equal(await badge.textContent(), 'В работе');
      await dialog.getByRole('button',{name:'Повторить отправку'}).click();
      await dialog.getByText('Задача отправлена на проверку',{exact:true}).waitFor();
      assert.equal(await badge.textContent(), 'На проверке');
      assert.equal(await row.locator('.badge').textContent(), 'На проверке');
      assert.equal(await dialog.getByRole('alert').count(), 0);
      await back();
      await dialog.waitFor({state:'hidden'});
      assert.equal(await input.inputValue(), 'конспект');
      assert(await row.evaluate(node => document.activeElement === node));
      assert.equal(taskBoxRequests.length, listReads, 'Status actions must not reload the filtered task list');
      assert.equal(statusChanges, 3);
      return {mode:options.mode, statusChanges, reopenedWhilePending:true, retry:true, restoredFocus:true};
    }
    if (options.taskSearch) {
      await goTab('tasks');
      await page.locator('[data-task="90"]').waitFor();
      const input = page.locator('#taskSearch');
      const active = page.locator('[data-task-filter="active"]');
      const older = page.locator('#taskOlder');
      const feedback = page.locator('#taskSearchFeedback');
      failOlderTaskPage = true;
      await input.fill('архив');
      await feedback.filter({hasText:'Ищем в предыдущих задачах'}).waitFor();
      await feedback.filter({hasText:'Не удалось загрузить предыдущие задачи'}).waitFor();
      assert.equal(await page.getByText('Ничего не найдено',{exact:true}).count(), 0);
      await page.getByRole('button',{name:'Повторить поиск'}).click();
      await page.locator('[data-task="40"]').waitFor();
      assert.equal(await active.getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('[data-task="70"]').count(), 0);
      assert.deepEqual(taskSearchCursors, [['80','0'],['80','0'],['50','0']]);
      await page.locator('[data-task-filter="all"]').click();
      await page.locator('[data-task="70"]').waitFor();
      await active.click();
      await input.fill('');
      await goTab('home');
      await page.locator('#feedRecent').waitFor();
      await goTab('tasks');
      await page.locator('[data-task="90"]').waitFor();

      let releasePage;
      olderTaskPageGate = new Promise(resolve => { releasePage = resolve; });
      const nextPageRequest = cursor => page.waitForRequest(request => new URL(request.url()).searchParams.get('before_task') === cursor);
      const requested80 = nextPageRequest('80');
      await input.fill('архив');
      await requested80;
      await input.fill('конспект');
      await page.locator('[data-task="90"]').waitFor();
      releasePage();
      await page.locator('[data-task="60"]').waitFor();
      assert.equal(await input.inputValue(), 'конспект');

      olderTaskPageGate = new Promise(resolve => { releasePage = resolve; });
      const requested50 = nextPageRequest('50');
      await older.click();
      await requested50;
      const firstTask = page.locator('[data-task="90"]');
      await firstTask.click();
      await page.getByRole('heading', {name:'Подготовить конспект для общей встречи'}).waitFor();
      releasePage();
      await page.locator('[data-task="40"]').waitFor();
      await page.evaluate(() => window.Telegram.WebApp.BackButton.callback());
      await page.locator('#modal').waitFor({state:'hidden'});
      assert(await firstTask.evaluate(node => document.activeElement === node));
      await input.fill('без совпадений');
      await page.getByText('Ничего не найдено',{exact:true}).waitFor();
      await input.fill('');
      assert.equal(await page.locator('[data-task="60"]').count(), 0);
      await older.click();
      await page.locator('[data-task="60"]').waitFor();
      assert.equal(taskSearchCursors.length, 5);
      return {mode:options.mode, taskSearchCursors, retry:true, keptFilter:true, backFocus:true};
    }
    if (options.searchBack) {
      const browserBack = options.searchBack === 'browser';
      const hasBack = () => page.evaluate(web => web ? Boolean(history.state?.academistDetail) : window.Telegram.WebApp.BackButton.isVisible, browserBack);
      async function back() {
        assert(await hasBack(), 'Open search needs its own Back action');
        await page.evaluate(web => web ? history.back() : window.Telegram.WebApp.BackButton.callback(), browserBack);
      }
      await page.locator('#feedSearchToggle').click();
      await page.locator('#feedQuery').fill('читать');
      const result = page.locator('#feedArchive [data-read-article="102"]');
      await result.waitFor();
      assert(await hasBack(), 'Open search needs its own Back action');
      await result.click();
      await page.locator('.article-title').waitFor();
      assert.equal(await page.locator('#articleBack').innerText(), 'К результатам');
      await back();
      await page.locator('.article-overlay').waitFor({state:'detached'});
      assert.equal(await page.locator('#feedQuery').inputValue(), 'читать');
      await goTab('tasks'); await page.locator('#taskSearch').waitFor();
      await goTab('home'); await result.waitFor();
      assert.equal(await page.locator('#feedQuery').inputValue(), 'читать');
      await back();
      await page.locator('#feedSearchBox').waitFor({state:'hidden',timeout:4500});
      assert.equal(await page.locator('#view').getAttribute('data-screen'),'home');
      return {mode:options.mode, querySurvivedArticleAndTab:true, backReturnedToFeed:true};
    }
    if (options.hoverCheck) return runHoverChecks();
    if (options.touchCheck) {
      assert(await page.evaluate(() => matchMedia('(hover: none) and (pointer: coarse)').matches),
        'Touch case requires mobile pointer media queries');
      await page.evaluate(() => {
        document.addEventListener('pointerdown', event => {
          document.documentElement.dataset.fixturePointerType = event.isTrusted ? event.pointerType : '';
        }, {capture:true, once:true});
      });
      const selection = await checkSelectionMaterials(true);
      assert.equal(await page.locator('html').getAttribute('data-fixture-pointer-type'), 'touch',
        'The first tap must dispatch a trusted touch pointer event');
      await audit('touch-tasks');
      if (browserEngine === 'chromium') await checkSliderDrags();
      return {mode:'touch',selection};
    }
    const motion = microProgress = { mode: options.mode };
    motion.skipLink = await page.locator('.skip-link').evaluate(link => {
      const style = document.documentElement.style;
      const name = '--tg-content-safe-area-inset-top';
      const previousInset = style.getPropertyValue(name);
      style.setProperty(name, '90px');
      const focus = document.activeElement;
      const hidden = getComputedStyle(link).clipPath !== 'none';
      link.focus({ preventScroll:true });
      const visible = getComputedStyle(link).clipPath === 'none' && link.getBoundingClientRect().top >= 90;
      link.blur();
      focus?.focus({ preventScroll:true });
      if (previousInset) style.setProperty(name, previousInset);
      else style.removeProperty(name);
      return { hidden, visible };
    });
    assert.deepEqual(motion.skipLink, { hidden:true, visible:true }, 'Show the skip link on keyboard focus even with large Telegram insets');
    const newsAnchor = () => page.locator('#feedRecent').evaluate(feed => {
      const top = window.visualViewport?.offsetTop || 0;
      const card = Array.from(feed.querySelectorAll('[data-post]')).find(node => {
        const bounds = node.getBoundingClientRect();
        return bounds.bottom > top && bounds.top < window.innerHeight;
      });
      return card && {id:card.dataset.post, top:card.getBoundingClientRect().top};
    });
    await page.evaluate(() => document.fonts.ready);
    await settleMotion();
    await page.evaluate(() => scrollTo(0, 650));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    motion.newsScroll = await page.evaluate(() => scrollY);
    motion.newsAnchor = await newsAnchor();
    assert(motion.newsAnchor, 'The fixture needs a visible publication before leaving the feed');
    motion.newsFirstImage = await page.locator('.album img').first().evaluate(node => ({complete:node.complete,naturalWidth:node.naturalWidth,naturalHeight:node.naturalHeight,height:node.getBoundingClientRect().height}));
    assert(motion.newsScroll > 400, 'Long fixture must make news scrollable');
    motion.chrome = await page.locator('#tabs').evaluate(node => { const style = getComputedStyle(node, '::before'); return { backdrop: style.backdropFilter || style.webkitBackdropFilter, background: style.backgroundColor, image: style.backgroundImage }; });
    await page.screenshot({ path: path.join(screenshotDir, name + '-scroll-news.png') });
    await observeSurfaceMotion(page);
    const counterRefresh = page.waitForResponse(response => new URL(response.url()).pathname === '/api/me');
    const taskTab = page.locator('#tabs [data-tab="tasks"]');
    const pointerTarget = await taskTab.locator('svg').elementHandle();
    await taskTab.focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-task="1"]').waitFor();
    if (options.reducedMotion === 'no-preference') {
      await page.waitForFunction(() => window.fixtureSurfaceMotions.some(animation => animation.target === 'page'));
    }
    await settleMotion();
    motion.taskEntryAnimations = await page.evaluate(() => window.fixtureSurfaceMotions
      .filter(({target}) => target === 'page' || target === 'cover').length);
    await counterRefresh;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await pointerTarget.evaluate(icon => icon === document.querySelector('#tabs [data-tab="tasks"] svg')), true,
      'A counter refresh must keep the actual touch target mounted');
    await pointerTarget.dispose();
    motion.keyboardNavigationFocus = await page.evaluate(() => document.activeElement?.dataset.tab);
    assert.equal(motion.keyboardNavigationFocus, 'tasks', 'Keyboard navigation and counter refresh must retain focus on the task tab');
    motion.dockSelection = await selectionGeometry(page.locator('#tabs'), '[aria-current="page"]', '.tabs__marker');
    assertSelectionGeometry(motion.dockSelection, 'Dock after keyboard navigation and counter refresh');
    await page.evaluate(() => scrollTo(0, 350));
    motion.tasksScroll = await page.evaluate(() => scrollY);
    assert(motion.tasksScroll > 200, 'Long fixture must make tasks scrollable');
    await goTab('home');
    await page.locator('#feedRecent').waitFor();
    await settleMotion();
    motion.restoredNewsScroll = await page.evaluate(() => scrollY);
    motion.restoredNewsAnchor = await newsAnchor();
    motion.restoredFirstImage = await page.locator('.album img').first().evaluate(node => ({complete:node.complete,naturalWidth:node.naturalWidth,naturalHeight:node.naturalHeight,height:node.getBoundingClientRect().height}));
    // Visiting Tasks clears its queue card above the feed. Keep the same publication in place as the page gets shorter.
    assert(motion.restoredNewsAnchor?.id === motion.newsAnchor.id && Math.abs(motion.restoredNewsAnchor.top - motion.newsAnchor.top) <= 3,
      'The same news publication must stay at the same viewport offset: ' + JSON.stringify({expected:motion.newsAnchor,actual:motion.restoredNewsAnchor}));
    await goTab('tasks');
    await page.locator('[data-task="1"]').waitFor();
    await settleMotion();
    motion.restoredTasksScroll = await page.evaluate(() => scrollY);
    assert(Math.abs(motion.restoredTasksScroll - motion.tasksScroll) <= 3, 'Tasks scroll position must survive a tab round trip: ' + JSON.stringify({expected:motion.tasksScroll,actual:motion.restoredTasksScroll}));
    await page.locator('[data-task="1"]').click();
    await page.locator('#modal [data-task-status-actions]').waitFor({state:'attached'});
    motion.backgroundInertDuringModal = await page.locator('#view').evaluate(node => node.inert);
    assert(motion.backgroundInertDuringModal, 'Modal must isolate the background');
    await page.keyboard.press('Escape');
    motion.backgroundInteractiveAfterClose = await page.locator('#view').evaluate(node => !node.inert);
    assert(motion.backgroundInteractiveAfterClose, 'Closing motion must restore background interaction immediately');
    await page.waitForFunction(() => !document.querySelector('.modal-backdrop'));
    const surfaceMotions = await page.evaluate(() => window.fixtureSurfaceMotions);
    if (options.reducedMotion === 'reduce') {
      assert.deepEqual(surfaceMotions, [], 'Reduced motion must skip the dock, page and sheet animations');
    } else {
      const [incoming] = assertPageSlides(surfaceMotions, [
        ['home','tasks','right'], ['tasks','home','left'], ['home','tasks','right'],
      ]);
      const cover = surfaceMotions.find(({target}) => target === 'cover');
      motion.navigationLens = surfaceMotions.find(({target}) => target === 'dock');
      assertLensMotion(motion.navigationLens, 'Dock lens');
      const [opening, closing] = surfaceMotions.filter(({target}) => target === 'sheet');
      motion.navigationCover = {incoming, cover};
      assert(opening && closing && opening.duration >= 420 && closing.duration >= 250 && closing.duration < opening.duration,
        'The sheet must settle slowly and release faster than it opens');
      assert(width >= 768 ? opening.initialY === 0 : opening.initialY > 0,
        'The dialog must grow from its center on desktop and rise on mobile');
    }
    if (options.reducedMotion !== 'reduce' && width < 768) {
      await page.locator('[data-task="1"]').click();
      await page.locator('.modal__header').waitFor();
      const header = await page.locator('.modal__header').boundingBox();
      const x = header.x + header.width / 2, y = header.y + 10;
      await page.mouse.move(x, y); await page.mouse.down();
      await page.mouse.move(x, y + 45, {steps:6}); await page.mouse.up();
      await page.waitForFunction(() => !document.querySelector('.modal')?.getAnimations().some(animation => animation.playState === 'running'));
      motion.shortDragKeptModal = await page.locator('.modal-backdrop:not(.modal-backdrop--closing)').count() === 1;
      assert(motion.shortDragKeptModal, 'Short sheet drag must snap back');
      const second = await page.locator('.modal__header').boundingBox();
      await page.mouse.move(second.x + second.width / 2, second.y + 10); await page.mouse.down();
      await page.mouse.move(second.x + second.width / 2, second.y + 140, {steps:10}); await page.mouse.up();
      await page.waitForFunction(() => !document.querySelector('.modal-backdrop'));
      motion.longDragClosedModal = true;
    }
    await goTab('home');
    await page.locator('#feedRecent').waitFor();
    taskResponseDelay = 220;
    const lateTasks = page.waitForResponse(response => new URL(response.url()).pathname === '/api/tasks');
    const lateTaskRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/api/tasks');
    await goTab('tasks');
    await lateTaskRequest;
    await goTab('character');
    await page.locator('.academy-layout').waitFor();
    await lateTasks;
    await settleMotion();
    assert.equal(await page.locator('#view').getAttribute('data-screen'), 'character', 'Late task response must not overwrite the newly selected Academy');
    motion.rapidNavigationKeptLatest = true;
    taskResponseDelay = 0;
    if (options.pendingDialog) {
      await goTab('tasks');
      await page.locator('[data-task="1"]').click();
      await page.locator('[data-status="in_progress"]').waitFor();
      statusResponseDelay = 600;
      const requestSent = page.waitForRequest(request => new URL(request.url()).pathname === '/api/tasks/1/status');
      const pendingStatus = page.waitForResponse(response => new URL(response.url()).pathname === '/api/tasks/1/status');
      await page.locator('[data-status="in_progress"]').click();
      await requestSent;
      await page.locator('#modalCloseX').click();
      await page.locator('[data-task="20"]').click();
      await page.locator('.modal-backdrop:not(.modal-backdrop--closing) .modal__title').filter({hasText:'Учебная задача 1'}).waitFor();
      await pendingStatus;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator('.modal-backdrop:not(.modal-backdrop--closing)').count(), 1, 'A completed request from a closed task must not close the newly opened task');
      assert.equal(await page.locator('.modal-backdrop:not(.modal-backdrop--closing) .modal__title').textContent(), 'Учебная задача 1');
      motion.pendingPreviousDialogIsolated = true;
      statusResponseDelay = 0;
      await page.locator('#modalCloseX').click();
      await page.waitForFunction(() => !document.querySelector('.modal-backdrop'));
      await page.locator('[data-task="1"] .badge').filter({hasText:'В работе'}).waitFor({timeout:4000});
    }
    await goTab('profile');
    await page.locator('#pEdit').waitFor();
    await settleMotion();
    // Slow frame sampling on software-rendered Chromium can enable the
    // performance fallback. Verify it, then measure the full glass mode.
    if (glassChecks && !options.reducedTransparency && await page.locator('html.lightweight-glass').count()) {
      const simple = page.locator('[data-display-setting="simple"]');
      assert.equal(await simple.getAttribute('aria-checked'),'true');
      assert.equal(await page.locator('#tabs').evaluate(el => {
        const paint = getComputedStyle(el,'::before');
        return paint.backdropFilter || paint.webkitBackdropFilter || 'none';
      }), 'none');
      await simple.click();
      assert.equal(await simple.getAttribute('aria-checked'),'false');
      assert.equal(await page.locator('html.lightweight-glass').count(),0);
      await settleMotion();
      motion.recoveredFullGlass = true;
    }
    await page.keyboard.press('Tab');
    await page.locator('#pEdit').focus();
    motion.focus = await page.locator('#pEdit').evaluate(node => { const s = getComputedStyle(node); return { visible: node.matches(':focus-visible'), outline: s.outlineStyle, width: s.outlineWidth }; });
    assert(motion.focus.visible && motion.focus.outline !== 'none' && parseFloat(motion.focus.width) >= 2, 'Keyboard focus must be visible');
    await page.screenshot({ path: path.join(screenshotDir, name + '-focus.png') });
    motion.theme = await page.locator('html').getAttribute('data-theme');
    if (options.theme) assert.equal(motion.theme, options.theme);
    const box = await page.locator('#pEdit').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await settleMotion();
    const baseline = await page.locator('#pEdit').evaluate(node => { const s = getComputedStyle(node); return { background: s.backgroundImage + s.backgroundColor, transform: s.transform, shadow: s.boxShadow }; });
    await page.mouse.down();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    motion.pressed = await page.locator('#pEdit').evaluate(node => { const s = getComputedStyle(node); return { active: node.matches(':active'), background: s.backgroundImage + s.backgroundColor, transform: s.transform, shadow: s.boxShadow, animations: node.getAnimations().filter(animation => animation.playState === 'running').length }; });
    assert(motion.pressed.active, 'Pointer must produce an active state');
    assert(motion.pressed.background !== baseline.background || motion.pressed.transform !== baseline.transform || motion.pressed.shadow !== baseline.shadow || motion.pressed.animations > 0, 'Pressed state must give visual feedback: ' + JSON.stringify({baseline, pressed:motion.pressed}));
    await page.screenshot({ path: path.join(screenshotDir, name + '-pressed.png') });
    if (options.reducedMotion === 'reduce') {
      assert.equal(motion.pressed.transform, 'none', 'Reduced motion must not scale a pressed control');
      assert.equal(motion.pressed.animations, 0, 'Reduced motion must not animate a pressed control');
    }
    // Disable while held so releasing the pointer cannot navigate away.
    await page.locator('#pEdit').evaluate(node => { node.disabled = true; });
    await page.mouse.up();
    motion.disabled = await page.locator('#pEdit').evaluate(node => { const s = getComputedStyle(node); return { disabled: node.disabled, opacity: Number(s.opacity), cursor: s.cursor }; });
    assert(motion.disabled.disabled && (motion.disabled.opacity < 1 || motion.disabled.cursor === 'not-allowed'), 'Disabled state must be visibly distinct');
    await page.screenshot({ path: path.join(screenshotDir, name + '-disabled.png') });
    await page.locator('#pEdit').evaluate(node => { node.disabled = false; });
    await settleMotion();
    await audit('micro-profile');
    if (options.reducedMotion === 'reduce') assert.equal(motion.taskEntryAnimations, 0, 'Reduced motion must suppress entry animations');
    if (options.reducedTransparency) {
      assert(await page.evaluate(() => matchMedia('(prefers-reduced-transparency: reduce)').matches), 'Reduced-transparency emulation must actually apply');
      const blurred = await page.locator('.bottom-nav').evaluate(node => getComputedStyle(node, '::before').backdropFilter);
      assert.equal(blurred, 'none', 'Reduced transparency must remove backdrop filters');
      assert(audits.at(-1).glassControls.every(control => !control.ownBlur && !control.glassParent), 'Reduced transparency must remove blur from all profile controls and parents');
    }
    if (options.moreSearch || options.authoring) {
      await openAccountAction(page, 'management');
      await page.waitForFunction(() => document.querySelector('#view')?.getAttribute('aria-busy') !== 'true');
    }
    if (options.moreSearch) {
      await goTab('news');
      await page.locator('#feedRecent').waitFor();
      await settleMotion();
      const moreCount = await page.locator('.post__more[data-more]').count();
      assert(moreCount > 0, 'Long post fixture must exercise the shared data-more name');
      await page.locator('#tabWork').click();
      await page.locator('#sectionSearch').fill('отч');
      assert.equal(await page.locator('.more-list [data-more="reports"]:visible').count(), 1);
      assert.equal(await page.locator('.post__more[data-more][hidden]').count(), 0, 'Searching navigation must not hide post controls');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('.modal-backdrop'));
      await page.locator('.post__more[data-more]').first().click();
      assert.equal(await page.locator('#view').getAttribute('data-screen'), 'news', 'Expanding a post must not navigate to a phantom section');
      motion.navigationSearchScoped = true;
    }
    if (options.authoring) {
      await goTab('tasks');
      await page.locator('#addTask').click();
      await page.locator('#tSave').click();
      await page.locator('#tTitleError').waitFor();
      assert.equal(await page.locator('#tTitle').getAttribute('aria-invalid'), 'true');
      await audit('task-title-error');
      const titleErrorColor = await page.locator('#tTitle').evaluate(node => getComputedStyle(node).borderTopColor);
      assert.notEqual(titleErrorColor, 'rgba(0, 0, 0, 0)', 'Validation error must keep a visible error ring');
      assert.equal(createdTasks.length, 0, 'Invalid task must not be sent');
      await page.locator('#tTitle').fill('Новое учебное поручение');
      assert.equal(await page.locator('#tTitle').getAttribute('aria-invalid'), null);
      await page.locator('#tText').fill('Подготовить план обсуждения.');
      await page.locator('#tDeadline').fill('29.02.2028');
      assert.equal(await page.locator('#tDeadlineCalendar').inputValue(), '2028-02-29', 'Leap day must remain valid in a leap year');
      await page.locator('#tDeadline').fill('29.02.2026');
      await page.locator('#tSave').click();
      await page.locator('#tDeadlineError').waitFor();
      assert.equal(await page.locator('#tDeadline').getAttribute('aria-invalid'), 'true');
      await page.locator('#tDeadline').fill('31.02.2026');
      await page.locator('#tSave').click();
      await page.locator('#tDeadlineError').waitFor();
      await audit('task-date-error');
      await page.screenshot({path:path.join(screenshotDir,name+'-date-error.png')});
      const errorLayout = await page.evaluate(() => {
        const input = document.getElementById('tDeadline').getBoundingClientRect();
        const error = document.getElementById('tDeadlineError').getBoundingClientRect();
        return {inputBottom:input.bottom,errorTop:error.top,inputWidth:input.width};
      });
      assert(errorLayout.errorTop >= errorLayout.inputBottom - 1, 'Date error must appear beneath the date field: ' + JSON.stringify(errorLayout));
      assert.deepEqual(invalidDateRequests, [], 'Impossible calendar dates must be rejected before a mutation request');
      await page.locator('#tDeadline').fill('10.12.2026');
      await audit('task-authoring');
      await page.screenshot({path:path.join(screenshotDir,name+'-task-authoring.png')});
      await page.locator('#tSave').click();
      await page.locator('#tSave:disabled').waitFor();
      assert(await page.locator('#tText').isDisabled(), 'A pending submission must not accept edits it cannot send');
      await page.locator('#modalCloseX').click();
      await page.locator('#tSave').waitFor({state:'detached'});
      const taskAborted = page.waitForEvent('requestfailed', req => req.url().includes('/api/tasks?') && req.method() === 'POST');
      releaseTaskRequest();
      await taskAborted;
      await page.locator('#addTask').click();
      await page.locator('#tTitle').waitFor();
      assert.equal(await page.locator('#tTitle').inputValue(), 'Новое учебное поручение', 'Task input was lost after closing during a network failure');
      await page.locator('#taskCheckOutbox').click();
      await page.locator('#taskRecovery [role="status"]').filter({hasText:'совпадений не найдено'}).waitFor();
      const alreadyDelivered = {title:await page.locator('#tTitle').inputValue(), text:await page.locator('#tText').inputValue(),
        deadline:await page.locator('#tDeadlineCalendar').inputValue(), to_user_id:Number(await page.locator('#tAssignee').getAttribute('value'))};
      await page.route('**/api/tasks?box=outbox&cabinet=management', r => r.fulfill({json:{items:[alreadyDelivered]}}), {times:1});
      await page.locator('#taskCheckOutbox').click();
      await page.locator('#taskRecovery [role="status"]').filter({hasText:'задача уже есть'}).waitFor();
      await page.locator('#tCancel').click();
      await page.locator('[data-draft-keep]').click();
      assert.equal(await page.locator('#tTitle').inputValue(), 'Новое учебное поручение');
      assert.equal(await page.locator('#tText').inputValue(), 'Подготовить план обсуждения.');
      assert.equal(await page.locator('#tDeadline').inputValue(), '10.12.2026');
      await page.locator('#tSave').evaluate(button => { button.click(); button.click(); });
      await page.locator('[data-task="42"]').waitFor();
      assert.equal(createdTasks.length, 1);
      assert.equal(taskSubmissionKeys.length, 2);
      assert(taskSubmissionKeys[0] && taskSubmissionKeys[0] === taskSubmissionKeys[1], 'Retrying the same task draft must reuse its submission key');
      assert.equal(await page.locator('[data-box="outbox"]').getAttribute('aria-pressed'), 'true');
      await page.locator('[data-task="42"]').click();
      await page.locator('[data-status="delete"]').click();
      await page.locator('#confirmNo').waitFor();
      await audit('task-delete-confirmation');
      await page.locator('#confirmNo').click();
      assert.equal(deletedTaskRequests, 0, 'Cancelling removal must not send a DELETE');
      assert.equal(createdTasks.length, 1);
      motion.taskAuthoringAndCancelDeletion = true;
      await goTab('news');
      await page.locator('#addNews').click();
      await page.locator('#newPost').click();
      const title = 'Открытая учебная встреча', text = 'Возьмите с собой конспекты и подготовьте вопросы.';
      await page.locator('#newsTitle').fill(title);
      await page.locator('#newsText').fill(text);
      await page.locator('#newsSave').click();
      await page.waitForFunction(() => document.getElementById('newsSave')?.disabled === false);
      await page.locator('#newsCancel').click();
      await page.locator('[data-draft-keep]').click();
      assert.equal(await page.locator('#newsTitle').inputValue(), title);
      assert.equal(await page.locator('#newsText').inputValue(), text);
      await page.locator('#newsSave').click();
      await page.waitForFunction(() => !document.getElementById('newsSave'));
      assert.equal(newsSubmissionKeys.length, 2);
      assert(newsSubmissionKeys[0] && newsSubmissionKeys[0] === newsSubmissionKeys[1], 'Retrying the same news draft must reuse its submission key');
      motion.newsDraftRetried = true;
    }
    await page.screenshot({ path: path.join(screenshotDir, name + '-micro-profile.png') });
    return motion;
  }

  async function goTab(tab) {
    await openSection(page,tab);
  }

  try {
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    if (options.homeShortcut) {
      const shortcut = page.locator('[data-work-queue="myEvents"]');
      await shortcut.waitFor();
      const initial = await shortcut.elementHandle();
      const profile = await page.locator('.home-profile').elementHandle();
      await shortcut.focus();
      const position = await shortcut.boundingBox();
      releaseHomeNews();
      await page.locator('#retrySection').waitFor();
      assert(await initial.evaluate(node =>
        node === document.querySelector('[data-work-queue="myEvents"]') && document.activeElement === node),
      'Loading and retry states must keep the actual focused event shortcut mounted');
      assert(Math.abs((await shortcut.boundingBox()).y - position.y) <= 1,
        'The home shortcut must stay in the same position while news loads');
      assert(await profile.evaluate(node => node === document.querySelector('.home-profile')),
        'The first press on the home profile button must survive the news response');
      await profile.dispose();
      await initial.dispose();
      assert.deepEqual(errors, [], name + ' JS errors');
      return { name, role, membership, width, variant, passed: true, errors, audits, loadedAssets };
    }
    if (feedError) {
      await page.locator('#retrySection').waitFor();
      await page.waitForFunction(() => !document.getElementById('intro') || document.getElementById('intro').classList.contains('intro--hidden'));
      await audit('feed-error');
      feedError = false;
      await page.locator('#retrySection').click();
    }
    await page.locator(empty ? '.feed-empty' : '#feedRecent').waitFor();
    await page.waitForFunction(() => !document.getElementById('intro') || document.getElementById('intro').classList.contains('intro--hidden'));
    assert.equal(await page.locator('#view [data-ball-materials], #view [data-dance-materials]').count(), 0);
    const destinations = await page.locator('#tabs button:visible').evaluateAll(buttons => buttons.map(button => button.dataset.tab || button.id));
    assert.deepEqual(destinations, ['home', ...(options.mode === 'section-speed' ? ['messenger'] : []),
      'tasks', 'myEvents', 'character', 'tabMore'], 'Keep the personal routes and Sections visible');
    if (options.micro) {
      const micro = await runMicroInteractions();
      assert.deepEqual(errors, [], name + ' JS errors');
      assert.deepEqual(externalRequests, [], name + ' external network dependency');
      return { name, role, membership, width, variant, passed: true, errors, audits, micro, loadedAssets };
    }
    if (role === 'participant' && membership === 'activist' && width === 390 && variant === 'content') {
      await page.emulateMedia({reducedMotion:'no-preference'});
      try {
        await checkPressedGlass('#tabs');
        await checkPressedGlass('.feed-filters');
      } finally { await page.emulateMedia({reducedMotion:'reduce'}); }
    }
    await audit('feed');
    await page.screenshot({ path: path.join(screenshotDir, name + '-feed-viewport.png') });
    await page.screenshot({ path: path.join(screenshotDir, name + '-feed.png'), fullPage: true });
    if (!empty) {
      await page.locator('[data-read-article="102"]').click();
      await page.locator('.article-title').waitFor();
      await audit('article');
      await page.locator('#articleBack').click();
      assert.equal(await page.locator('.article-overlay').count(), 0);
      await page.locator('[data-like="101"]').click();
      await page.waitForFunction(() => document.querySelector('[data-like="101"]')?.classList.contains('act--on'));
      await page.locator('[data-like="101"]').click();
      await page.waitForFunction(() => !document.querySelector('[data-like="101"]')?.classList.contains('act--on'));
      await audit('feed-after-reaction');
    }

    await goTab('tasks');
    await page.locator(empty ? '#view .empty' : '[data-task="1"]').waitFor();
    await audit('tasks');
    await page.screenshot({ path: path.join(screenshotDir, name + '-tasks.png'), fullPage: true });
    if (!empty) {
      await page.locator('[data-task="1"]').focus();
      await page.keyboard.press('Enter');
      await page.locator('#modal [data-task-status-actions]').waitFor({state:'attached'});
      await audit('task-modal');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.modal-backdrop').count(), 0);
      await page.locator('[data-task="1"]').click();
      await page.locator('#modal [data-task-status-actions]').waitFor({state:'attached'});
      await page.locator('[data-status="in_progress"]').click();
      await page.locator('[data-task="1"] .badge').filter({ hasText: 'В работе' }).waitFor();
      assert.equal(statusChanges, 1);
      assert.equal(taskUnread, false);
      if (await page.getByText('Задача в работе',{exact:true}).isVisible()) {
        await page.locator('#modalCloseX').click();
        await page.locator('#modal').waitFor({state:'hidden'});
      }
    }

    await goTab('character');
    await page.locator('.academy-layout').waitFor();
    const academyBall = page.locator('[data-academy-section="ball"]');
    assert(await academyBall.isVisible(), 'The ball course is available without an invitation');
    assert.equal(await page.locator('[data-academy-section="preparation"]').count(), 0);
    assert(!requests.some(r => r.path.startsWith('/api/academy/preparation') || r.path.startsWith('/api/ball/course')),
      'Opening the library should not load mentorship or the dance course');
    await audit('academy-books');
    await page.screenshot({ path: path.join(screenshotDir, name + '-academy.png'), fullPage: true });
    if (!empty) {
      if (await page.locator('#academySearch').count()) {
        await page.locator('#academySearch').fill('историю');
        await page.locator('.academy-book__title[data-academy-book="1"]').waitFor();
        assert.equal(await page.locator('[data-academy-book="2"]:visible').count(), 0);
        await page.getByRole('button', {name:'Очистить поиск', exact:true}).click();
        assert.equal(await page.locator('#academySearch').inputValue(), '');
        await page.locator('.academy-book__title[data-academy-book="2"]').waitFor();
        assert.equal(await page.locator('#academySearch').evaluate(input => input === document.activeElement), true);
      }
      await page.locator('.academy-book__title[data-academy-book="1"]').click();
      await page.locator('#fileDownload').waitFor();
      await audit('book-download');
      await page.locator('#fileClose').click();
    }
    await page.locator('[data-academy-section="vocabulary"]').click();
    await page.locator(empty ? '.academy-empty' : '.academy-term').first().waitFor();
    await audit('academy-vocabulary');

    await goTab('profile');
    await page.locator('#pEdit').waitFor();
    await audit('profile');
    await page.locator('#pEdit').click();
    await page.locator('#pCancel').waitFor();
    await audit('profile-edit');
    await page.locator('#pCancel').click();
    await page.locator('#pEdit').waitFor();
    await page.locator('#view [data-section-go="shop"]').click();
    await page.getByRole('button', {name:'Вернуться в профиль', exact:true}).waitFor();
    await audit('shop');
    await page.getByRole('button', {name:'Вернуться в профиль', exact:true}).click();
    await page.locator('#pEdit').waitFor();
    if (manager) {
      await openAccountAction(page, 'management');
      await page.waitForFunction(() => document.querySelector('#view')?.getAttribute('aria-busy') !== 'true');
      await audit('management');
      await page.locator('#tabMore').click();
      const chooser = page.getByRole('dialog',{name:'Разделы',exact:true});
      await chooser.waitFor();
      assert.deepEqual(await chooser.locator('.more-list__label').allTextContents(),
        ['Личный кабинет','Кабинет управления','Профиль']);
      await audit('account-destinations');
      await page.locator('.modal__close').click();
      await page.locator('#tabWork').click();
      await page.getByRole('group', {name:'Разделы и действия'}).waitFor();
      await audit('management-more');
      await page.locator('.modal__close').click();
      await goTab('tasks');
      await page.locator('[data-box="outbox"]').waitFor();
      if (await page.locator('[data-box="inbox"]').count()) {
        await page.locator('[data-box="inbox"]').click();
        await page.locator('[data-box="inbox"].chip--active').waitFor();
        assert.equal(taskBoxRequests.at(-1), 'inbox', 'Management inbox selection must not reset to outbox');
      }
      if (role === 'superuser' && width === 390) {
        await goTab('funding');
        await page.locator('[data-funding-plan]').click();
        await page.locator('#fundingPlanAmount').fill('1700');
        await page.locator('#fundingPlanNote').fill('Моя корректировка');
        await page.locator('#fundingPlanSave').click();
        await page.locator('#fundingCompare').click();
        await page.locator('#fundingFormError').filter({hasText: 'Правка коллеги'}).waitFor();
        assert.equal(await page.locator('#fundingPlanAmount').inputValue(), '1700');
        assert.equal(await page.locator('#fundingPlanNote').inputValue(), 'Моя корректировка');
        assert.equal(planWrites.length, 1);
        await audit('funding-plan-conflict');
        await page.getByRole('button', {name:'Сохранить мои изменения'}).click();
        await page.locator('.funding-account .funding-note').filter({hasText:'Моя корректировка'}).waitFor();
        assert.deepEqual(planWrites.map(write => [write.revision, write.amount]), [[1,170000],[2,170000]]);
      }
    }
    assert.deepEqual(errors, [], name + ' JS errors');
    assert.deepEqual(externalRequests, [], name + ' external network dependency');
    return { name, role, membership, width, variant, passed: true, errors, audits, loadedAssets };
  } catch (error) {
    await page.screenshot({ path: path.join(screenshotDir, name + '-failure.png'), fullPage: true }).catch(() => {});
    fs.writeFileSync(path.join(output, name + '-failure.json'), JSON.stringify({ name, errors, audits, loadedAssets, micro:microProgress, requests: requests.slice(-20), message: error.message }, null, 2));
    throw error;
  } finally { releaseHomeNews?.(); await context.close(); }
}

(async () => {
  const browser = await launchBrowser(browserEngine);
  const results = [];
  try {
    if (microChecks) {
      for (const options of [
        ...(process.env.PRODUCT_MICRO_MODE === 'section-speed' ? [{mode:'section-speed',width:390,searchBack:'telegram',reducedMotion:'no-preference'}] : []),
        ...(browserEngine === 'chromium' ? [{mode:'navigation-gestures', width:390, searchBack:'telegram', reducedMotion:'no-preference'}] : []),
        { mode:'navigation-browser', role:'superuser', width:320, searchBack:'browser', reducedMotion:'no-preference' },
        { mode:'preflight', width:390, searchBack:'telegram' },
        { mode:'home-shortcut', width:320, homeShortcut:true },
        { mode:'theme-telegram', width:390, searchBack:'telegram', themeSync:true },
        { mode:'private-loading', width:390, privateLoading:true },
        { mode:'cabinet-loading', role:'leader', width:390, cabinetLoading:true, reducedMotion:'no-preference' },
        { mode:'academy-loading-browser', width:390, searchBack:'browser', academyLoading:'verify' },
        { mode:'academy-loading-telegram', width:390, searchBack:'telegram', academyLoading:'verify' },
        { mode:'academy-timing', width:390, searchBack:'telegram', academyLoading:'measure' },
        { mode:'browser-account-switch', width:390, searchBack:'browser', browserAccountSwitch:true, reducedMotion:'no-preference' },
        { mode:'task-detail', width:390, searchBack:'telegram', taskDetail:true },
        { mode:'task-detail-late', width:390, searchBack:'telegram', taskDetail:true, taskDetailLate:true },
        { mode:'task-search-older', width:390, searchBack:'telegram', taskSearch:true },
        { mode:'search-back-telegram', width:320, searchBack:'telegram' },
        { mode:'search-back-browser', width:390, searchBack:'browser' },
        { mode: 'motion', reducedMotion: 'no-preference' },
        { mode: 'motion-desktop', width:1440, reducedMotion: 'no-preference' },
        { mode: 'reduced-motion', reducedMotion: 'reduce', theme: 'dark' },
        { mode: 'reduced-motion-light', reducedMotion: 'reduce', theme: 'light' },
        { mode: 'reduced-transparency', reducedMotion: 'reduce', reducedTransparency: true },
        { mode: 'period-slider', role: 'superuser', periodSlider: true, reducedMotion: 'no-preference' },
        { mode: 'period-slider-reduced-motion', role: 'superuser', periodSlider: true, reducedMotion: 'reduce' },
        { mode: 'period-slider-opaque', role: 'superuser', periodSlider: true, reducedMotion: 'reduce', reducedTransparency: true },
        { mode: 'management-search', role: 'superuser', reducedMotion: 'no-preference', moreSearch: true },
        { mode: 'pending-dialog', reducedMotion: 'no-preference', pendingDialog: true },
        { mode: 'task-authoring', role: 'superuser', reducedMotion: 'no-preference', authoring: true },
        { mode: 'task-authoring-desktop', role: 'superuser', width:1440, reducedMotion: 'no-preference', authoring: true },
        { mode: 'hover', reducedMotion: 'reduce', hoverCheck: true },
        { mode: 'touch', reducedMotion: 'reduce', touchCheck: true },
      ]) {
        if ((options.hoverCheck || options.academyLoading === 'measure') && process.env.PRODUCT_MICRO_MODE !== options.mode) continue;
        if (process.env.PRODUCT_MICRO_MODE && options.mode !== process.env.PRODUCT_MICRO_MODE) continue;
        if (browserEngine === 'webkit' && options.reducedTransparency) continue;
        const membership = options.mode === 'section-speed' ? 'member' : 'activist';
        results.push(await scenario(browser, options.role || 'participant', membership, options.width || 390, 'content', { ...options, micro: true, longContent: true }));
      }
    } else {
    const actors = [['participant', 'activist'], ['participant', 'member'], ['leader', 'member'], ['coordinator', 'member'], ['superuser', 'member']];
    for (const [role, membership] of actors) {
      if (process.argv[3] && role !== process.argv[3]) continue;
      for (const width of [320, 390, 768, 1440]) {
        if (process.argv[4] && width !== Number(process.argv[4])) continue;
        results.push(await scenario(browser, role, membership, width));
        fs.writeFileSync(path.join(output, 'product-in-progress.json'), JSON.stringify(results, null, 2));
      }
    }
    if (!process.argv[3]) {
      results.push(await scenario(browser, 'participant', 'activist', 390, 'empty'));
      results.push(await scenario(browser, 'participant', 'activist', 390, 'error'));
      if (browserEngine === 'chromium') {
        for (const mode of ['preflight','navigation-gestures']) {
          results.push(await scenario(browser, 'participant', 'activist', 390, 'content', {
            mode, micro:true, longContent:true, searchBack:'telegram',
            reducedMotion:mode === 'preflight' ? 'reduce' : 'no-preference',
          }));
        }
      }
    }
    }
    const issues = results.flatMap(result => result.audits.flatMap(audit => [...audit.unnamed.map(target => ({ scenario: result.name, stage: audit.stage, type: 'unnamed', target })), ...audit.smallTargets.map(target => ({ scenario: result.name, stage: audit.stage, type: 'touch', ...target }))]));
    const glassIssues = results.flatMap(result => result.audits.filter(audit => audit.blurSupported && !audit.reducedTransparency).flatMap(audit => audit.floatingNavigation.filter(surface => surface.opaque || !surface.ownBlur).map(surface => ({scenario:result.name, stage:audit.stage, ...surface}))));
    const borderIssues = results.flatMap(result => result.audits.flatMap(audit => [...audit.framedControls.map(target => ({scenario:result.name,stage:audit.stage,target,type:'control-frame'})), ...audit.framedPanels.map(target => ({scenario:result.name,stage:audit.stage,target,type:'panel-frame'})), ...audit.gradientsOnSecondary.map(target => ({scenario:result.name,stage:audit.stage,target,type:'secondary-gradient'}))]));
    fs.writeFileSync(path.join(output, microChecks ? 'micro-checks.json' : 'product-checks.json'), JSON.stringify({ results, issues, glassIssues, borderIssues }, null, 2));
    const axeViolations = results.flatMap(result => result.audits).reduce((total, audit) => total + (audit.accessibility?.violations.length || 0), 0);
    console.log(JSON.stringify({ engine: browserEngine, cases: results.length, passed: issues.length === 0 && axeViolations === 0 && (!glassChecks || glassIssues.length === 0) && (!borderlessChecks || borderIssues.length === 0), unnamedControls: issues.filter(i => i.type === 'unnamed').length, smallTargets: issues.filter(i => i.type === 'touch').length,
      axeChecks: results.flatMap(result => result.audits).filter(audit => audit.accessibility).length,
      axeViolations, glassIssues: glassIssues.length, borderIssues:borderIssues.length }));
    assert.equal(issues.length, 0, 'Visible controls need accessible names and at least 44px targets');
    assert.equal(axeViolations, 0, 'Accessibility violations remain');
    if (glassChecks) assert.equal(glassIssues.length, 0, 'Floating navigation needs translucent materials and its own blur in supported glass mode');
    if (borderlessChecks) assert.equal(borderIssues.length, 0, 'Borderless surfaces and quiet secondary controls are required');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });

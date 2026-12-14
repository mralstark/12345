import {
  enterMessenger, messengerOwner, renderTab, renderTabs, state, tabIcon,
  view, wireWorkQueue,
  workQueueHtml
} from "../app.js";
import {
  api
} from "../core/http.js";
import {
  bindSearchClear, compactAction, esc, fail, meHasRole,
  toast
} from "../ui/format.js";
import {
  STALE_RENDER, getViewportTopInset, loadScreenModule, on, registerFeedCleanup, requestNavigation, screenScopeKey, setView,
  startRender,
  viewGen
} from "../core/navigation.js";
import {
  closeModal, confirmAction, isUiCheckpointCurrent, modal, pendingUiCheckpoint, pushBackLayer,
  syncTelegramBack
} from "../ui/dialogs.js";
import {
  ensureWorkspace
} from "../core/navigation.js";
import { photoViewer } from "../ui/photo-viewer.js";

const newsDrafts = new Map();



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
    modal('Публикация', '<div id="linkedPost">' + newsPostHtml(item, data.reaction_set || []) + '</div>', root => {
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
    state.me = await api('/me'); renderTabs();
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
  const personal = state.cabinetMode === 'personal';
  const emptyFeed = personal
    ? '<section class="card feed-empty"><span class="feed-empty__icon">' + tabIcon('news') + '</span>' +
      '<h2 class="card__title">Новостей пока нет</h2>' +
      '<button class="btn" data-section-go="character">Академия</button></section>'
    : '<div class="empty">Новостей пока нет</div>';
  const createPost = !personal && data.can_post ? (data.items.length
    ? '<button type="button" class="btn-icon btn-icon--accent" id="addNews" aria-label="Создать публикацию" title="Создать публикацию">' + tabIcon('plus') + '</button>'
    : '<button type="button" class="btn" id="addNews">Создать публикацию</button>') : '';

  setView(
    (personal ? '' : workQueueHtml()) + (data.items.length ? '<div class="feed-toolbar">' +
    ('<div class="chips feed-filters" data-glass-segments="feed-kind" role="group" aria-label="Вид публикаций"><button class="chip" data-feed-filter="all">Все</button><button class="chip" data-feed-filter="articles">Статьи</button></div>') +
    '<div class="feed-toolbar__actions">' +
    (data.items.length ? '<button type="button" class="btn-icon" id="feedSearchToggle" aria-label="Поиск по ленте" title="Поиск по ленте" aria-controls="feedSearchBox">' + tabIcon('search') + '</button>' : '') +
    createPost + '</div></div>' : '') +
    (data.items.length ? '<div id="feedSearchBox" hidden><div class="field">' + tabIcon('search') + '<label class="sr-only" for="feedQuery">Поиск по ленте</label>' +
      '<input type="search" id="feedQuery" maxlength="128" placeholder="Поиск по ленте" autocomplete="off" enterkeyhint="search"' +
      ' aria-describedby="feedSearchScope"></div>' +
      '<p class="sr-only" id="feedSearchScope">По всем новостям и статьям</p>' +
      '</div><p id="feedMatchCount" class="row__sub" role="status"></p><div class="feed" id="feedRecent">' + posts + '</div>' +
      '<button type="button" class="btn btn--ghost" id="olderNews" title="Более ранние публикации" hidden>' +
      compactAction('Более ранние публикации', tabIcon('news'), 'Ранние публикации') +
      '</button><p class="row__sub" id="olderNewsStatus" role="status" hidden></p>' +
      '<div class="feed" id="feedArchive" aria-label="Найденные публикации" hidden></div>' +
      '<div id="feedSearchActions" class="btn-row" hidden><button type="button" class="btn btn--ghost" id="feedSearchMore" hidden>Показать ещё</button>' +
      '<button type="button" class="btn btn--ghost" id="feedSearchRetry" hidden>Повторить поиск</button></div>' +
      '<div class="card feed-empty" id="feedSearchEmpty" hidden><h2 class="card__title" role="status" id="feedEmptyTitle"></h2>' +
      '<button type="button" class="btn btn--small btn--ghost" id="feedSearchReset">Очистить запрос</button></div>' : emptyFeed + createPost)
  , gen);

  if (!personal) wireWorkQueue();
  if (!personal && data.can_post) document.getElementById('addNews').onclick = () => modal('Создать',
    '<div class="more-list"><button class="more-list__item" id="newPost">' + tabIcon('news') +
    '<span>' + (newsDrafts.get(scope)?.error ? 'Продолжить черновик новости' : 'Новость') + '</span></button>' +
    '<button class="more-list__item" id="newArticle">' + tabIcon('book') + '<span>Статья</span></button>' +
    '<button class="more-list__item" id="articleDrafts">' + tabIcon('documents') + '<span>Черновики</span></button></div>', () => {
      on('#newPost', 'click', async () => {
        closeModal(true);
        try {
          const {newsForm} = await loadScreenModule(() => import('./publication.js'));
          if (gen === viewGen) await newsForm();
        } catch (error) { if (gen === viewGen) fail(error); }
      });
      on('#newArticle', 'click', () => { closeModal(true); return articleUI.create(); });
      on('#articleDrafts', 'click', () => { closeModal(true); return articleUI.drafts(); });
    });
  const root = view();
  const nodes = Array.from(root.querySelectorAll('.post[data-post]'));
  let stopViews = wireFeed(data, nodes);
  let timer = null, controller = null, sequence = 0;
  let rememberArchive = () => {};
  registerFeedCleanup(() => {
    rememberArchive();
    clearTimeout(timer);
    sequence++;
    if (controller) controller.abort();
    stopViews();
  });
  const toggle = root.querySelector('#feedSearchToggle');
  if (!toggle) return;
  const filters = Array.from(root.querySelectorAll('[data-feed-filter]'));
  const field = root.querySelector('#feedQuery'), box = root.querySelector('#feedSearchBox');
  const syncSearchClear = bindSearchClear(field, tabIcon('close'));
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
      const top = getViewportTopInset();
      const anchor = nodes.find(node => node.getBoundingClientRect().bottom > top);
      if (anchor) prefs.recentBookmark = {id:anchor.dataset.post, offset:anchor.getBoundingClientRect().top,
        through:Math.min(nodes.length, nodes.indexOf(anchor) + 10)};
    }
    if (!archiveMode() || !loadedThrough || restoring) return;
    const inset = getViewportTopInset();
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
      fragment.innerHTML = fresh.map(item => newsPostHtml(item, results.reaction_set, results.query)).join('');
      const newNodes = Array.from(fragment.content.children);
      archive.append(fragment.content);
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
        const reset = root.querySelector('#feedSearchReset');
        reset.hidden = !prefs.query.trim();
        reset.textContent = prefs.filter === 'articles' ? 'Искать во всех' : 'Очистить запрос';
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
    const articlesOnly = prefs.filter === 'articles';
    root.querySelector('#feedSearchScope').textContent = articlesOnly ? 'По всем статьям' : 'По всем новостям и статьям';
    field.placeholder = articlesOnly ? 'Поиск по статьям' : 'Поиск по ленте';
    toggle.title = prefs.searching ? 'Закрыть поиск' : articlesOnly ? 'Поиск по статьям' : 'Поиск по всем публикациям';
    toggle.setAttribute('aria-label', toggle.title);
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
    toggle.innerHTML = tabIcon(open ? 'close' : 'search');
    if (!open) prefs.query = '';
    field.value = prefs.query;
    syncSearchClear();
    filterFeed(true, returning);
  }
  toggle.onclick = () => {
    showSearch(!prefs.searching);
    if (prefs.searching) field.focus(); else toggle.focus({preventScroll:true});
  };
  field.oninput = event => {
    prefs.query = field.value;
    if (!event.isComposing) filterFeed(false);
  };
  field.oncompositionend = () => { prefs.query = field.value; filterFeed(false); };
  field.onkeydown = event => {
    if (event.key === 'Escape') { event.preventDefault(); showSearch(false); toggle.focus({preventScroll:true}); }
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      if (archiveMode()) searchArchive(false);
      field.blur();
    }
  };
  root.querySelector('#feedSearchReset').onclick = () => {
    if (prefs.filter === 'articles') {
      prefs.filter = 'all';
      filterFeed(true);
      field.focus({preventScroll:true});
      return;
    }
    field.value = ''; prefs.query = ''; syncSearchClear(); filterFeed(true); field.focus();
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

function highlightedExcerpt(value, query) {
  // Match plain text only. Escape both the match and the surrounding text.
  const normalize = s => s.toLowerCase().replaceAll('ё', 'е');
  const terms = normalize(query).split(/\s+/).filter(Boolean);
  const source = normalize(value);
  let html = '', start = 0;
  for (let i = 0; i < source.length;) {
    const term = terms.find(t => source.startsWith(t, i));
    if (!term) { i++; continue; }
    html += esc(value.slice(start, i)) + '<mark>' + esc(value.slice(i, i + term.length)) + '</mark>';
    i += term.length;
    start = i;
  }
  return html + esc(value.slice(start));
}

function newsPostHtml(item, reactionSet, query = '') {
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
    (state.cabinetMode !== 'personal' && item.can_delete
      ? '<button type="button" class="post__menu" data-del-news="' + item.id + '" aria-label="Удалить публикацию" title="Удалить публикацию">' + tabIcon('trash') + '</button>'
      : '') +
    '</div>';

  // Комментарии убраны: лента — объявления движения, а не обсуждение.
  // Отклик остался один, безымянный, — сердце. Оно говорит «прочитал и
  // согласен», не втягивая в разговор.
  const actions = '<div class="post__actions">' +
    '<button type="button" class="act' + (liked ? ' act--on' : '') + '" data-like="' + item.id + '" aria-label="Поддержать публикацию" aria-pressed="' + Boolean(liked) + '">' +
    iconLike(Boolean(liked)) + '<span class="sr-only">Поддержать публикацию</span><span>' + (likeCount || '') + '</span></button>' +
    (messengerOwner && item.id ? '<button type="button" class="act" data-announcement-chat aria-label="Открыть чат объявления" title="Чат объявления">' + tabIcon('messenger') + '</button>' : '') +
    '<span class="act act--views">' + iconEye() + '<span class="sr-only">Просмотры </span><span>' + (item.views || 0) + '</span></span>' +
    '</div>';

  const isArticle = item.content_kind === 'article';
  const articleCover = (item.photos || []).find((p) => p.id === item.cover_photo_id);
  const excerpt = item.search_excerpt ? highlightedExcerpt(item.search_excerpt, query) : '';
  const articleCard = '<button type="button" class="article-teaser" data-read-article="' + item.id + '">' +
    (articleCover ? '<img class="article-teaser__cover" src="' + esc(articleCover.url) + '" alt="" loading="lazy">' : '') +
    '<span class="article-teaser__body"><span class="article-teaser__title">' + esc(item.article_title || item.text) + '</span>' +
    (item.article_summary ? '<span class="article-teaser__summary">' + esc(item.article_summary) + '</span>' : '') +
    '<span class="article-teaser__read">Читать статью' + tabIcon('arrowRight') + '</span></span></button>' +
    (excerpt ? '<button type="button" class="post__search-excerpt post__excerpt-link" data-read-excerpt="' + item.id + '"><span class="sr-only">Открыть найденный фрагмент. </span>' + excerpt + '</button>' : '');
  return '<div class="post' + (isArticle ? ' post--article' : '') + '" data-post="' + item.id + '">' +
    head +
    (isArticle ? articleCard : (excerpt ? '<div class="post__body post__search-excerpt">' + excerpt + '</div>' : '') +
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
  return '<svg aria-hidden="true" viewBox="0 0 24 24" fill="' + (filled ? 'currentColor' : 'none') +
    '" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">' +
    '<path d="M12 20.5C9.4 18.4 2.4 13.9 2.4 8.6A5.2 5.2 0 0 1 12 5.8a5.2 5.2 0 0 1 9.6 2.8c0 5.3-7 9.8-9.6 11.9Z"/></svg>';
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

  on('[data-like]', 'click', () => sendReaction(postId, '❤️'), node);
  on('[data-announcement-chat]', 'click', () => {if(node.closest('#linkedPost'))closeModal(true);enterMessenger({kind:'announcements',context_id:Number(postId)});},node);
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

export {
  acknowledgeSection, articleUI, avatarHtml, backFromPerson, newsPostHtml, newsDrafts, openLinkedPost,
  refreshMedia, rememberNewsPhotoSize, renderHome, renderNews, renewVisibleMedia,
  timeRu
};

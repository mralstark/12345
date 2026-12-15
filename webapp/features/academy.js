import {
  goSection, refreshMe, renderTabs, state, tabIcon,
  view
} from "../app.js";
import {
  api,
  download
} from "../core/http.js";
import {
  bindSearchClear, esc, fail, toast
} from "../ui/format.js";
import {
  STALE_RENDER, ensureWorkspace, on, registerViewCleanup, screenScopeKey, setView, startRender,
  viewGen
} from "../core/navigation.js";
import {
  confirmAction, modal
} from "../ui/dialogs.js";


// --- Академия: утверждённые материалы ----------------------------------------
let loadedBallUI;
async function getBallUI() {
  await ensureWorkspace('ball', () => Boolean(window.BratstvoBall));
  if (!loadedBallUI) loadedBallUI = window.BratstvoBall.create({
    api, esc, setView, on, modal, toast, fail, confirmAction,
    refreshMe,
  });
  return loadedBallUI;
}
const ballUI = {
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

const recentlyOpenedBooks = new Map();
const materialPaths = {library:'/academy/books', vocabulary:'/academy/vocabulary'};
const accessFailure = error => [401,403,404].includes(error.status);

function loadAcademyMaterials(endpoint) {
  return api(endpoint).then(data => {
    if (!data || !Array.isArray(data.items)) throw new Error('Материалы не загрузились');
    return data;
  }).catch(error => ({items:[], error:
    accessFailure(error) ? 'Материал недоступен.' : 'Проверьте соединение и попробуйте ещё раз.'}));
}

async function renderAcademy(gen) {
  const openingScope = screenScopeKey();
  if (state.academySection === 'preparation') state.academySection = 'ball';
  let section = ['vocabulary','ball'].includes(state.academySection) ? state.academySection : 'library';
  const meRequest = api('/me');
  const selectedPath = materialPaths[section];
  // The chosen catalogue checks access independently. Display it after the fresh account context.
  const selectedMaterials = state.me && selectedPath ? loadAcademyMaterials(selectedPath) : null;
  const me = await meRequest;
  if (gen !== viewGen || screenScopeKey() !== openingScope) throw STALE_RENDER;
  state.me = me;
  renderTabs();
  const scope = screenScopeKey();
  const isCurrent = () => gen === viewGen && scope === screenScopeKey();
  if (section === 'ball' && !me.ball?.can_view_course) {
    state.academySection = section = 'library';
  }
  const focusedSection = document.activeElement && document.activeElement.dataset.academySection;
  const sections = [['library','Библиотека','book'],['vocabulary','Словарь','vocabulary']];
  if (me.ball?.can_view_course) sections.push(['ball','Подготовка к балу','ball']);
  const restoreTop = setView('<div class="academy-layout">' +
    '<div class="chips academy-sections" data-glass-segments="academy" role="group" aria-label="Разделы Академии">' +
    sections.map(sectionButton).join('') + '</div>' +
    (state.cabinetMode !== 'personal' && me.ball && me.ball.can_manage
      ? '<div class="academy-ball-manage"><button class="btn btn--small btn--ghost" data-section-go="ballManage">' + tabIcon('people') + '<span>Участники бала</span></button></div>' : '') +
    '<div id="academyContent" aria-busy="true"><div class="screen-loading" role="status">Загрузка…</div></div></div>', gen);
  const panel = view().querySelector('#academyContent');
  const sectionBar = view().querySelector('.academy-sections');
  sectionBar.addEventListener('click', event => {
    const button = event.target.closest('[data-academy-section]');
    if (!button || state.tab !== 'character' || scope !== screenScopeKey() || button.dataset.academySection === (state.academySection || 'library')) return;
    state.academySection = button.dataset.academySection;
    startRender(renderAcademy);
  });
  if (focusedSection) sectionBar.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
  const materialPath = materialPaths[section];
  const reuseMaterials = selectedMaterials && materialPath === selectedPath && scope === openingScope;
  const materials = materialPath ? await (reuseMaterials ? selectedMaterials : loadAcademyMaterials(materialPath)) : {items:[]};
  if (!isCurrent()) throw STALE_RENDER;
  const empty = section === 'library'
    ? '<div class="academy-empty">' + tabIcon('book') + '<h2>Книг пока нет</h2></div>'
    : '<div class="academy-empty">' + tabIcon('documents') + '<h2>Словарь пока пуст</h2></div>';
  function bookRow(book) {
    const size = book.size_bytes < 1024 * 1024
      ? Math.max(1, Math.ceil(book.size_bytes / 1024)) + ' КБ'
      : (book.size_bytes / (1024 * 1024)).toLocaleString('ru-RU', {maximumFractionDigits:1}) + ' МБ';
    const titleId = 'academyBookTitle-' + book.id;
    return '<article class="academy-book">' +
      '<h2 aria-labelledby="' + titleId + '"><button class="academy-book__title" type="button" data-academy-book="' + book.id + '" aria-haspopup="dialog">' +
      '<span class="academy-book__icon" aria-hidden="true">' + tabIcon('book') + '</span>' +
      '<span class="academy-book__main"><span id="' + titleId + '">' + esc(book.title) + '</span>' +
      '<span class="row__sub">Скачать PDF · ' + esc(size) + '<span data-book-recent="' + book.id + '"' +
      (book.id === recentlyOpenedBooks.get(scope) ? '' : ' hidden') + '> · Запрошено скачивание</span></span></span>' +
      '<span class="academy-book__download" aria-hidden="true">' + tabIcon('download') + '</span></button></h2></article>';
  }
  function termRow(item) {
    return '<div class="academy-term"><dt>' + esc(item.term) + '</dt><dd>' + esc(item.definition) + '</dd></div>';
  }
  let ballMaterials = '', course, courseModule;
  if (section === 'ball') {
    try {
      [course, courseModule] = await Promise.all([api('/ball/course'), import('./ball-course.js')]);
      ballMaterials = '<section class="ball-course" aria-label="Подготовка к балу"></section>';
    }
    catch (error) {
      if (!isCurrent()) throw STALE_RENDER;
      if (accessFailure(error)) {
        state.academySection = 'library';
        return renderAcademy(gen);
      }
      ballMaterials = '<div class="card academy-empty" role="status"><h2>Материалы не загрузились</h2><button class="btn" id="academyRetry">Повторить</button></div>';
    }
  }
  const canSearch = ['library','vocabulary'].includes(section) && materials.items.length > 0;
  state.academyQueries = state.academyQueries || {};
  const queries = state.academyQueries[scope] || (state.academyQueries[scope] = {});
  const search = canSearch ? '<div class="academy-search">' + tabIcon('search') +
    '<input id="academySearch" type="search" autocomplete="off" maxlength="128" aria-label="' + (section === 'library' ? 'Поиск по книгам' : 'Поиск по словарю') +
    '" placeholder="' + (section === 'library' ? 'Название книги' : 'Термин или значение') + '" value="' + esc(queries[section] || '') + '"></div>' : '';
  const materialError = materials.error ? '<div class="academy-empty" role="status"><h2>Материалы не загрузились</h2><p>' + esc(materials.error) +
    '</p><button class="btn btn--ghost" id="academyRetry">Повторить</button></div>' : '';
  const content = section === 'ball' ? ballMaterials :
    search + '<section class="card academy-materials" aria-label="' + (section === 'vocabulary' ? 'Вокабуляр Академиста' : 'Библиотека') + '">' +
    (materialError || (canSearch
      ? '<div class="academy-results"></div><button id="academyMore" type="button" class="btn btn--ghost" hidden>Показать ещё</button>'
      : empty)) +
    '<div id="academySearchEmpty" class="academy-empty academy-result-empty" role="status" hidden><p>Ничего не найдено</p>' +
    '<button type="button" class="btn btn--ghost btn--small" id="academyResetSearch">Сбросить поиск</button></div></section>';
  function sectionButton([id,label,icon]) {
    return '<button type="button" class="chip' + (section === id ? ' chip--active' : '') + '" data-academy-section="' + id +
      '" aria-controls="academyContent" aria-pressed="' + (section === id) + '" aria-label="' + esc(label) +
      '" title="' + esc(label) + '"><span class="academy-section-icon">' + tabIcon(icon) + '</span></button>';
  }
  if (!isCurrent() || !panel.isConnected) throw STALE_RENDER;
  panel.innerHTML = content;
  panel.removeAttribute('aria-busy');
  on('#academyRetry', 'click', () => startRender(renderAcademy));
  const searchInput = panel.querySelector('#academySearch');
  if (searchInput) {
    const syncSearchClear = bindSearchClear(searchInput, tabIcon('close'));
    const normalize = value => value.toLocaleLowerCase('ru').replace(/ё/g,'е').trim();
    const results = panel.querySelector('.academy-results');
    const more = panel.querySelector('#academyMore');
    const pageSize = 20;
    const library = section === 'library';
    const index = materials.items.map(item => normalize(library ? item.title : item.term + ' ' + item.definition));
    const limits = (state.academyLimits ??= {});
    const key = scope + ':' + section;
    // Measure real line wrapping before skipping offscreen layout. A guessed
    // intrinsic height moves the reader's scroll anchor on a delayed return.
    const sizes = window.ResizeObserver && CSS.supports('content-visibility', 'auto')
      ? new ResizeObserver(entries => {
        for (const {target, contentRect} of entries) {
          if (!target.isConnected || !contentRect.height) continue;
          target.style.containIntrinsicBlockSize = 'auto ' + contentRect.height + 'px';
          target.style.contentVisibility = 'auto';
        }
      }) : null;
    let matches, shown;
    function appendPage(focus = false) {
      if (!isCurrent() || !panel.isConnected || shown >= matches.length) return;
      const batch = matches.slice(shown, shown + pageSize);
      const group = document.createElement(library ? 'div' : 'dl');
      group.className = library ? 'academy-books' : 'academy-vocabulary';
      group.dataset.transitionBlock = '';
      group.innerHTML = batch.map(library ? bookRow : termRow).join('');
      results.append(group);
      sizes?.observe(group);
      shown += batch.length;
      limits[key] = shown;
      more.hidden = shown >= matches.length;
      if (library) on('[data-academy-book]', 'click', event => {
        const id = Number(event.currentTarget.dataset.academyBook);
        download('/academy/books/' + id + '/download', 'book.pdf', () => {
          if (!isCurrent()) return;
          recentlyOpenedBooks.set(scope, id);
          panel.querySelectorAll('[data-book-recent]').forEach(label => {label.hidden = Number(label.dataset.bookRecent) !== id;});
        }).catch(fail);
      }, group);
      if (focus) {
        const first = group.querySelector('button,dt');
        if (!library) first.tabIndex = -1;
        first.focus({preventScroll:true});
      }
    }
    function filterMaterials(limit = pageSize) {
      queries[section] = searchInput.value;
      const query = normalize(searchInput.value);
      matches = query ? materials.items.filter((_, i) => index[i].includes(query)) : materials.items;
      sizes?.disconnect();
      results.replaceChildren();
      shown = 0;
      more.hidden = true;
      panel.querySelector('#academySearchEmpty').hidden = matches.length > 0;
      for (let i = 0; i < Math.min(limit, matches.length); i += pageSize) appendPage();
    }
    searchInput.addEventListener('input', () => filterMaterials());
    on('#academyResetSearch', 'click', () => {
      searchInput.value = '';
      syncSearchClear();
      filterMaterials();
      searchInput.focus();
    });
    // Search always covers the complete response. Render only what a reader reaches.
    filterMaterials(restoreTop > 0 ? limits[key] : pageSize);
    if (restoreTop > 0 && !window.scrollY) window.scrollTo({top:restoreTop,behavior:'instant'});
    more.onclick = () => appendPage(true);
    const observer = window.IntersectionObserver && new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting) && document.activeElement !== more) appendPage();
    }, {rootMargin:'0px 0px 400px'});
    observer?.observe(more);
    registerViewCleanup(() => { observer?.disconnect(); sizes?.disconnect(); });
  }
  if (section === 'ball' && course && courseModule) {
    courseModule.openCourse(panel.querySelector('.ball-course'), course, isCurrent, () => {
      if (!isCurrent()) return;
      state.academySection = 'library';
      startRender(renderAcademy);
    });
  }
}

export { renderAcademy, renderBallManagement };

import {
  goSection, refreshMe, renderTab, renderTabs, state, tabIcon,
  view
} from "../app.js";
import {
  api,
  download
} from "../core/http.js";
import {
  bindSearchClear, compactAction, dateRu, esc, fail, fieldError,
  toast
} from "../ui/format.js";
import {
  STALE_RENDER, ensureWorkspace, on, requestNavigation, screenScopeKey, setView, startRender,
  viewGen
} from "../core/navigation.js";
import {
  closeModal, confirmAction,
  modal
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

const preparationVisibility = new Map();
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
  let section = ['vocabulary','preparation','ball'].includes(state.academySection) ? state.academySection : 'library';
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
  if (section === 'ball' && !(state.me.ball && state.me.ball.invited)) {
    state.academySection = section = 'library';
  }
  const focusedSection = document.activeElement && document.activeElement.dataset.academySection;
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
    '<div class="chips academy-sections" data-glass-segments="academy" role="group" aria-label="Разделы Академии">' +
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
  const materialPath = materialPaths[section];
  const reuseMaterials = selectedMaterials && materialPath === selectedPath && scope === openingScope;
  const materials = materialPath ? await (reuseMaterials ? selectedMaterials : loadAcademyMaterials(materialPath)) : {items:[]};
  const books = section === 'library' ? materials.items : [];
  const vocabulary = section === 'vocabulary' ? materials.items : [];
  if (!isCurrent()) throw STALE_RENDER;
  const empty = section === 'library'
    ? '<div class="academy-empty">' + tabIcon('book') + '<h2>Книг пока нет</h2></div>'
    : '<div class="academy-empty">' + tabIcon('documents') + '<h2>Словарь пока пуст</h2></div>';
  const bookRows = books.map(book => {
    const size = book.size_bytes < 1024 * 1024
      ? Math.max(1, Math.ceil(book.size_bytes / 1024)) + ' КБ'
      : (book.size_bytes / (1024 * 1024)).toLocaleString('ru-RU', {maximumFractionDigits:1}) + ' МБ';
    const titleId = 'academyBookTitle-' + book.id;
    return '<article class="academy-book" data-academy-search-text="' + esc(book.title) + '">' +
      '<h2 aria-labelledby="' + titleId + '"><button class="academy-book__title" type="button" data-academy-book="' + book.id + '" aria-haspopup="dialog">' +
      '<span class="academy-book__icon" aria-hidden="true">' + tabIcon('book') + '</span>' +
      '<span class="academy-book__main"><span id="' + titleId + '">' + esc(book.title) + '</span>' +
      '<span class="row__sub">Скачать PDF · ' + esc(size) + '<span data-book-recent="' + book.id + '"' +
      (book.id === recentlyOpenedBooks.get(scope) ? '' : ' hidden') + '> · Запрошено скачивание</span></span></span>' +
      '<span class="academy-book__download" aria-hidden="true">' + tabIcon('download') + '</span></button></h2></article>';
  }).join('');
  const terms = vocabulary.map((item) => '<div class="academy-term" data-academy-search-text="' + esc(item.term + ' ' + item.definition) + '"><dt>' + esc(item.term) +
    '</dt><dd>' + esc(item.definition) + '</dd></div>').join('');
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
  const content = section === 'ball' ? ballMaterials : section === 'preparation' && hasPreparation ? '<div id="prepContent" class="stack"></div>' :
    search + '<section class="card academy-materials" aria-label="' + (section === 'vocabulary' ? 'Вокабуляр Академиста' : 'Библиотека') + '">' +
    (materialError || (section === 'vocabulary' ? (terms ? '<dl class="academy-vocabulary">' + terms + '</dl>' : empty) : (bookRows || empty))) +
    '<div id="academySearchEmpty" class="academy-empty academy-result-empty" role="status" hidden><p>Ничего не найдено</p>' +
    '<button type="button" class="btn btn--ghost btn--small" id="academyResetSearch">Сбросить поиск</button></div></section>';
  function sectionButton([id,label,icon]) {
    const short = id === 'ball' ? 'Бал' : label;
    return '<button type="button" class="chip' + (section === id ? ' chip--active' : '') + '" data-academy-section="' + id +
      '" aria-controls="academyContent" aria-pressed="' + (section === id) + '" aria-label="' + esc(label) + '">' +
      '<span class="academy-section-icon">' + tabIcon(icon) + '</span><span>' + esc(short) + '</span></button>';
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
    const syncSearchClear = bindSearchClear(searchInput, tabIcon('close'));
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
      syncSearchClear();
      filterMaterials();
      searchInput.focus();
    });
    filterMaterials();
  }
  if (section === 'ball' && course && courseModule) {
    courseModule.openCourse(panel.querySelector('.ball-course'), course, isCurrent, () => {
      if (!isCurrent()) return;
      state.academySection = 'library';
      startRender(renderAcademy);
    });
  }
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
    '<button class="btn" data-prep-action="recommend" title="Рекомендовать к менторству">' +
    compactAction('Рекомендовать к менторству', tabIcon('academy')) +
    '</button><button class="btn btn--ghost" data-prep-action="waitlist">Ожидание места</button>';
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

export {
  prepInvite, renderAcademy,
  renderBallManagement
};

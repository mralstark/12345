import {
  goSection, needRegion, refreshMe, state, tabIcon, wireWorkQueue, workQueueHtml,
  view
} from "../app.js";
import {
  api,
  universityNameProblem
} from "../core/http.js";
import { memberOptions } from '../core/member-options.js';
import {
  applyDateMask, applyPhoneMask, validContactPhone, bindSearchClear, canEdit, compactAction, dateNum, dateRu, esc, fail, fieldError, isoToRuDate, managementMetrics, money,
  ruDateToIso,
  toast
} from "../ui/format.js";
import {
  STALE_RENDER, on, screenScopeKey, setView, startRender,
  viewGen
} from "../core/navigation.js";
import {
  closeModal, confirmAction, isCurrentDialog, isUiCheckpointCurrent, modal,
  pendingUiCheckpoint,
  protectDraft
} from "../ui/dialogs.js";
import {
  eventCard
} from "./events.js";
import {
  taskForm
} from "./tasks.js";
import {
  buildRadarSvg,
  groupQuestsByBranch
} from "./rewards.js";
import {
  avatarHtml,
  timeRu
} from "./feed.js";


// --- Сводка ---------------------------------------------------------------

async function renderDashboard(gen) {
  if (needRegion(gen)) return;
  const data = await api('/dashboard?region_id=' + state.regionId);

  const statuses = data.members.by_status.map(row => {
    const body = '<span class="row__main"><span class="row__title">' + esc(row.label) + '</span></span>' +
      '<span class="row__side">' + row.count + '</span>';
    return row.status && row.count
      ? '<button type="button" class="row dashboard-event" data-summary-status="' + esc(row.status) + '">' +
        body + tabIcon('chevron') + '</button>'
      : '<div class="row">' + body + '</div>';
  }).join('');

  const events = data.upcoming_events.map(event =>
    '<button type="button" class="row dashboard-event" data-upcoming="' + event.id + '">' +
    '<span class="row__main"><span class="row__title">' + esc(event.title) + '</span>' +
    '<span class="row__sub">' + dateRu(event.date) + (event.time ? ', ' + esc(event.time) : '') +
    (event.location ? ' · ' + esc(event.location) : '') + '</span></span>' + tabIcon('chevron') + '</button>').join('');

  const years = new Intl.PluralRules('ru');
  const birthdays = data.birthdays.length
    ? data.birthdays.map((person) =>
      '<div class="row"><div class="row__main"><div class="row__title">' + esc(person.full_name) + '</div>' +
      '<div class="row__sub">' + dateRu(person.date) + ' · ' + person.turns + '&nbsp;' +
      ({one:'год', few:'года'}[years.select(person.turns)] || 'лет') + '</div></div></div>').join('')
    : '';

  setView(workQueueHtml() + '<div class="dashboard-columns"><div class="dashboard-column">' +
    (events ? '<section class="card card--rows management-summary-list"><h2 class="card__title">Ближайшие события</h2>' + events + '</section>' : '') +
    (birthdays ? '<section class="card card--rows management-summary-list dashboard-birthdays"><h2 class="card__title">Дни рождения</h2>' + birthdays + '</section>' : '') +
    '</div><div class="dashboard-column">' +
    managementMetrics([
      ['Состав', data.members.total], ['Новых в этом месяце', data.members.new_this_month || 0],
      ['Доходы' + (data.finance.period_label ? ' · ' + data.finance.period_label : ''),
        money(data.finance.period_income), data.finance.period_income == null ? '' : 'income'],
      ['Расходы' + (data.finance.period_label ? ' · ' + data.finance.period_label : ''),
        money(data.finance.period_expense), data.finance.period_expense == null ? '' : 'expense'],
      [state.me.cell ? 'Баланс ячейки' : 'Баланс региона', money(data.finance.balance)],
    ]) +
    '<section class="card card--rows management-summary-list"><h2 class="card__title">Состав по статусам</h2>' + statuses + '</section>' +
    '</div></div>'
  , gen);
  if (gen !== viewGen) return;
  wireWorkQueue();
  on('[data-upcoming]', 'click', e => eventCard(Number(e.currentTarget.dataset.upcoming)).catch(fail), view());
  on('[data-summary-status]', 'click', event => {
    state.membersFilters[screenScopeKey()] = {q:'', status:event.currentTarget.dataset.summaryStatus, fromSummary:true};
    goSection('members');
  }, view());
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

const rosterPageSize = 50;

function clearStaleRoster(error, gen) {
  if (![401,403,404,409].includes(error.status)) return false;
  if (gen !== viewGen || state.tab !== 'members') return true;
  clearTimeout(state.membersSearchTimer);
  delete state.membersFilters[screenScopeKey()];
  const reason = error.status === 401 ? 'Обновите вход в кабинет.' :
    error.status === 403 ? 'Нет доступа к составу региона.' : 'Состав изменился. Обновите список.';
  setView('<section class="card" role="alert">' + reason +
    '<button type="button" class="btn" id="rosterReload">Обновить</button></section>', gen, {failed:true});
  document.getElementById('rosterReload').onclick = () => startRender(renderMembers);
  return true;
}

async function renderMembers(gen) {
  if (needRegion(gen)) return;
  const scope = screenScopeKey();
  const filter = state.membersFilters[scope] || (state.membersFilters[scope] = {q:'', status:''});
  const previousSearch = view().querySelector('#memberSearch[data-scope="' + scope + '"]');
  const requestedQuery = filter.q;
  const params = new URLSearchParams({ region_id: state.regionId, view:'summary' });
  if (filter.q) params.set('q', filter.q);
  if (filter.status) params.set('status', filter.status);
  const current = () => gen === viewGen && state.tab === 'members' && scope === screenScopeKey() &&
    state.membersFilters[scope] === filter;
  // Keep the number of loaded rows, not their data. Re-check the whole
  // visible range before restoring focus and scroll after an edit or Back.
  const wanted = Math.max(rosterPageSize, filter.visible || 0);
  const records = new Map();
  let cursor = null, data;
  async function fetchPage(size, currentSearch = null) {
    params.set('limit',String(size));
    if (cursor) params.set('after',cursor);
    const page = await api('/members?' + params);
    if (!current()) throw STALE_RENDER;
    // The filter changes immediately, before the next debounced request.
    // Do not advance this cursor or append old rows in that interval.
    if (currentSearch && currentSearch.value.trim() !== requestedQuery) return [];
    if (cursor && cursor === page.next_after) throw new Error('Обновите список участников');
    cursor = page.next_after;
    const added = [];
    for (const member of page.items) {
      if (records.has(member.id)) continue;
      records.set(member.id,member);
      added.push(member);
    }
    if (!data) data = page;
    return added;
  }
  try {
    do {
      await fetchPage(Math.min(250, wanted - records.size));
    } while (cursor && records.size < wanted);
  } catch (error) {
    if (current() && clearStaleRoster(error,gen)) return;
    throw error;
  }
  filter.visible = records.size;
  const searchValue = previousSearch && previousSearch.isConnected ? previousSearch.value : requestedQuery;
  const restoreSearchFocus = previousSearch && document.activeElement === previousSearch;
  const activeControl = previousSearch && view().contains(document.activeElement) ? document.activeElement : null;
  const focusedMember = activeControl?.dataset.member;
  const focusedStatus = activeControl?.dataset.status;
  const restoreFilterFocus = activeControl?.closest('.member-filter__compact');
  const restoreAddFocus = activeControl?.id === 'addMember';
  const selection = restoreSearchFocus
    ? [previousSearch.selectionStart, previousSearch.selectionEnd, previousSearch.selectionDirection] : null;
  clearTimeout(state.membersSearchTimer);

  const options = [{status:'', label:'Все', count:data.total}, ...data.counts];
  const selected = options.find(row => row.status === filter.status) || options[0];
  const optionText = row => esc(row.label) + ' · ' + row.count;
  const chips = '<div class="member-filter">' +
    '<div class="chips management-status-filters" data-glass-segments="member-status" role="group" aria-label="Статус участника">' +
    options.map(row => '<button type="button" class="chip' + (row === selected ? ' chip--active' : '') +
      '" aria-pressed="' + (row === selected) + '" data-status="' + esc(row.status) + '">' + optionText(row) + '</button>').join('') +
    '</div><div class="member-filter__compact">' +
    '<button type="button" id="memberFilter" class="btn btn--ghost" aria-haspopup="dialog"><span class="sr-only">Статус участника. </span>' +
    optionText(selected) + tabIcon('chevron') + '</button>' +
    (filter.status ? '<button type="button" class="btn-icon" id="memberFilterClear" aria-label="Сбросить статус" title="Сбросить статус">' + tabIcon('close') + '</button>' : '') +
    '</div></div>';

  const rowHtml = member =>
    '<button type="button" class="row row--clickable management-member-row" data-member="' + member.id + '">' +
    '<span class="row__main"><span class="row__title">' + esc(member.full_name) +
    (member.has_unseen_purchases ? ' <span class="dot dot--alert"></span>' : '') + '</span>' +
    '<span class="row__sub member-details"><span>' + esc(member.status_label) + '</span>' +
    (member.phone ? '<span>' + esc(member.phone) + '</span>' : '') +
    (member.birth_date ? '<time datetime="' + esc(member.birth_date) + '"><span class="sr-only">Дата рождения </span>' +
      dateNum(member.birth_date) + '</time>' : '') + '</span>' +
    (memberEducationLine(member) ? '<span class="row__sub">' + memberEducationLine(member) + '</span>' : '') +
    '</span>' + tabIcon('chevron') + '</button>';
  const rows = records.size ? [...records.values()].map(rowHtml).join('') : (requestedQuery || filter.status
      ? '<div class="empty" role="status">Никого не найдено</div><button type="button" class="btn btn--ghost btn--block" id="membersReset">Показать весь состав</button>'
      : '<div class="empty">В составе пока нет участников</div>');

  const editable = canEdit() && !state.me.impersonated_by;
  setView(
    '<div class="members-toolbar">' +
    '<div class="field management-search"><label for="memberSearch" class="sr-only">Поиск по ФИО</label>' + tabIcon('search') +
    '<input id="memberSearch" data-scope="' + esc(scope) + '" type="search" maxlength="128" placeholder="Поиск по ФИО" value="' + esc(searchValue) + '" /></div>' +
    (editable ? '<button type="button" class="btn-icon btn-icon--accent" id="addMember" aria-label="Добавить участника" title="Добавить участника">' +
      tabIcon('plus') + '</button>' : '') + '</div>' +
    (data.new_purchases ? '<button type="button" class="btn btn--ghost" id="membersNewPurchases">Новые покупки · ' + data.new_purchases + '</button>' : '') +
    chips +
    '<div class="card card--rows management-member-list">' + rows + '</div>' +
    '<button type="button" id="membersMore" class="btn btn--ghost btn--block"' +
    (cursor ? '' : ' hidden') + '>Показать ещё</button>'
  , gen);

  const failure = error => {
    if (current() && !clearStaleRoster(error,gen)) fail(error);
  };
  if (editable) document.getElementById('addMember').onclick = () => memberForm(null).catch(failure);
  const purchases = document.getElementById('membersNewPurchases');
  if (purchases) purchases.onclick = () => newMemberPurchases().catch(failure);

  const search = document.getElementById('memberSearch');
  bindSearchClear(search, tabIcon('close'));
  const queueSearch = () => {
    clearTimeout(state.membersSearchTimer);
    state.membersSearchTimer = setTimeout(() => {
      if (!search.isConnected || gen !== viewGen || state.tab !== 'members' || search.closest('.page-ghost')) return;
      filter.q = search.value.trim();
      filter.visible = 0;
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
  function chooseStatus(status) {
    clearTimeout(state.membersSearchTimer);
    filter.q = search.value.trim();
    filter.status = status;
    filter.visible = 0;
    startRender(renderMembers);
  }
  on('[data-status]', 'click', event => chooseStatus(event.currentTarget.dataset.status), view());
  const picker = document.getElementById('memberFilter');
  if (filter.fromSummary) {
    delete filter.fromSummary;
    // A summary link starts a new result set, independent of the last list's scroll position.
    requestAnimationFrame(() => {
      if (gen === viewGen && search.isConnected) window.scrollTo({top:0, behavior:'instant'});
    });
  }
  on('#memberFilterClear', 'click', () => chooseStatus(''), view());
  picker.onclick = () => {
    clearTimeout(state.membersSearchTimer);
    modal('Статус участника', '<div class="more-list">' +
      options.map((row, index) => '<button type="button" class="more-list__item" data-member-filter="' + index +
        '" aria-pressed="' + (selected === row) + '">' + optionText(row) + (selected === row ? tabIcon('check') : '') + '</button>').join('') +
      '</div>', root => on('[data-member-filter]', 'click', event => {
        const row = options[Number(event.currentTarget.dataset.memberFilter)];
        closeModal(true);
        picker.focus({preventScroll:true});
        chooseStatus(row.status);
      }, root), () => {
        closeModal();
        if (search.value.trim() !== requestedQuery) queueSearch();
      });
  };
  const reset = view().querySelector('#membersReset');
  if (reset) reset.onclick = () => {
    clearTimeout(state.membersSearchTimer);
    filter.q = search.value = '';
    filter.status = '';
    filter.visible = 0;
    startRender(renderMembers);
  };
  const list = view().querySelector('.management-member-list');
  list.onclick = event => {
    const button = event.target.closest('[data-member]');
    if (button && current() && records.has(Number(button.dataset.member))) {
      memberForm(Number(button.dataset.member)).catch(failure);
    }
  };
  const more = document.getElementById('membersMore');
  more.onclick = async () => {
    if (!current() || !cursor || more.disabled || search.value.trim() !== requestedQuery) return;
    const returnFocus = document.activeElement === more;
    more.disabled = true;
    more.textContent = 'Загрузка…';
    try {
      const added = await fetchPage(rosterPageSize, search);
      if (!current()) return;
      list.insertAdjacentHTML('beforeend',added.map(rowHtml).join(''));
      filter.visible = records.size;
      more.hidden = !cursor;
      if (returnFocus && added.length) {
        list.querySelector('[data-member="' + added[0].id + '"]').focus({preventScroll:true});
      }
    } catch (error) { failure(error); }
    finally {
      if (current()) { more.disabled = false; more.textContent = 'Показать ещё'; }
    }
  };
  if (focusedMember) {
    const target = view().querySelector('[data-member="' + focusedMember + '"]') ||
      view().querySelector('[data-member], #membersReset');
    target?.focus({preventScroll:true});
  } else if (restoreAddFocus) document.getElementById('addMember')?.focus({preventScroll:true});
  else if (restoreFilterFocus || focusedStatus !== undefined) {
    const target = picker.getClientRects().length ? picker : view().querySelector('[data-status][aria-pressed="true"]');
    target?.focus({preventScroll:true});
  }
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

async function memberForm(memberId) {
  const checkpoint = pendingUiCheckpoint();
  const regionId = state.regionId;
  const region = state.me.regions.find(row => row.id === regionId);
  if (!region) {
    toast('Откройте состав нужного региона заново.');
    return;
  }
  let cellData, member;
  try {
    [cellData,member] = await Promise.all([
      api('/cells/options?region_id=' + regionId),
      memberId ? api('/members/' + memberId + '?region_id=' + regionId) : null,
    ]);
  } catch (error) {
    if (!isUiCheckpointCurrent(checkpoint) || state.regionId !== regionId) return;
    throw error;
  }
  if (!isUiCheckpointCurrent(checkpoint) || state.regionId !== regionId ||
      !view().querySelector('.management-member-list')) return;
  if (memberId && (member.id !== memberId || member.region_id !== regionId)) {
    throw Object.assign(new Error('Карточка недоступна.'), {status:409});
  }
  const statuses = state.me.dictionaries.member_statuses;
  const editable = canEdit() && !state.me.impersonated_by;
  const fixedCell = state.me.cell;
  const cellId = fixedCell?.id ?? member?.cell_id;
  const unavailable = cellId != null && !cellData.items.some(row => row.id === cellId);
  modal(member ? member.full_name : 'Новый человек',
    '<p class="management-region">' + esc(region.name) + '</p>' +
    '<div class="field"><label>ФИО</label><input id="mName" maxlength="128" value="' + esc(member ? member.full_name : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
    '<div class="field"><label>Статус</label><select id="mStatus" ' + (editable ? '' : 'disabled') + '>' +
    statuses.map((s) => '<option value="' + s.value + '"' + (member && member.status === s.value ? ' selected' : '') + '>' + esc(s.label) + '</option>').join('') +
    '</select></div>' +
    '<div class="field"><label>Телефон</label><input id="mPhone" maxlength="32" value="' + esc(member ? member.phone || '' : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
    '<div class="field"><label>Telegram</label><input id="mTelegram" placeholder="@qwerty" value="' + esc(member ? member.telegram_username || '' : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
    '<div class="field"><label>Дата рождения</label><input id="mBirth" placeholder="20.02.2000" inputmode="numeric" value="' + esc(member ? isoToRuDate(member.birth_date) : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
    '<div class="field" id="mActivistJoinedField"><label>Вступление в Академисты</label><input id="mActivistJoined" placeholder="20.02.2000" inputmode="numeric" value="' + esc(member ? isoToRuDate(member.activist_joined_at) : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
    '<div class="field" id="mMemberInductedField" hidden><label>Посвящение в Братство</label><input id="mMemberInducted" placeholder="20.02.2000" inputmode="numeric" value="' + esc(member ? isoToRuDate(member.member_inducted_at) : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
    '<div class="field" id="mAlumniGraduatedField" hidden><label>Выпуск из студенческого Братства</label><input id="mAlumniGraduated" placeholder="20.02.2000" inputmode="numeric" value="' + esc(member ? isoToRuDate(member.alumni_graduated_at) : '') + '" ' + (editable ? '' : 'disabled') + ' /></div>' +
    '<div class="field"><label>Ячейка Братства</label><select id="mCell" ' + (editable && !fixedCell ? '' : 'disabled') + '>' +
    (unavailable ? '<option value="' + esc(cellId) + '" selected disabled>Прежняя ячейка недоступна</option>' : '') +
    (fixedCell ? '' : '<option value="">Региональное отделение</option>') +
    cellData.items.map(c => '<option value="' + c.id + '"' + (cellId === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>').join('') +
    '</select><div class="row__sub">Принадлежность к ячейке не зависит от места учёбы.</div></div>' +
    // ВУЗ — глобальный каталог: человек может учиться в другом городе.
    '<div class="field"><label>ВУЗ</label><input id="mUniversityInput" placeholder="Начните вводить название" autocomplete="off" value="' +
      esc(member && member.university_name ? member.university_name : '') + '" ' + (editable && !fixedCell ? '' : 'disabled') + ' />' +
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
      if (member && !state.me.impersonated_by) {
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
        const name = document.getElementById('mName').value.trim().replace(/\s+/g,' ');
        const phone = document.getElementById('mPhone').value.trim();
        if ((!member || name !== member.full_name) && (Array.from(name).length < 2 || !/\p{L}/u.test(name))) {
          return fieldError('mName', 'Укажите ФИО буквами');
        }
        if (phone && phone !== member?.phone && !validContactPhone(phone)) {
          return fieldError('mPhone', 'Введите действующий номер телефона');
        }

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
              method: 'POST', body: { name: uniName, region_id: regionId },
            });
            universityId = created.id;
          } catch (error) { saving(false); fail(error, saveMember); return; }
          if (!isCurrentDialog(memberDialog)) return;
        }
        const payload = {
          full_name: name,
          status: status,
          phone: phone || null,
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
          else await api('/members', { method: 'POST', body: Object.assign({ region_id: regionId }, payload) });
          if (!isCurrentDialog(memberDialog)) return;
          closeModal();
          toast('Сохранено');
          startRender(renderMembers);
        } catch (error) {
          if (!isCurrentDialog(memberDialog)) return;
          if ([401,403,404].includes(error.status)) {
            closeModal(true);
            clearStaleRoster(error,checkpoint.generation);
          } else fail(error, saveMember);
        }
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
  const data = await memberOptions(state.regionId, () => isUiCheckpointCurrent(checkpoint), true);
  if (!isUiCheckpointCurrent(checkpoint)) return;
  const returnToMembers = () => { closeModal(); startRender(renderMembers); };
  if (!data.items.length) { returnToMembers(); return; }
  modal('Новые покупки · ' + data.new_purchases,
    '<div class="card card--rows">' + data.items.map(member =>
      '<button type="button" class="row row--clickable" data-purchases-member="' + member.id + '"><span class="row__main">' +
      esc(member.full_name) + '</span>' + tabIcon('chevron') + '</button>').join('') + '</div>',
    root => on('[data-purchases-member]', 'click', e => {
      const member = data.items.find(item => item.id === Number(e.currentTarget.dataset.purchasesMember));
      memberPurchasesModal({...member,has_unseen_purchases:true}, canEdit()).catch(fail);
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

export {
  renderAcademyManage, renderDashboard, renderMembers,
  renderUniversities
};

import {
  state, switchCabinet, tabIcon, wireWorkQueue,
  workQueueHtml
} from "../app.js";
import {
  api,
  wireDownloadLink
} from "../core/http.js";
import {
  dateRu, esc, managementMetrics, money,
  toast
} from "../ui/format.js";
import {
  getViewportTopInset, motionPreference, on, screenScopeKey, setView, startRender,
  viewGen
} from "../core/navigation.js";
import { backFromReport, reportDestination, reportViews } from '../core/report-navigation.js';
import {
  bindPeriod,
  periodControls
} from "./finance.js";
import {
  todayIsoLocal
} from "./events.js";


// --- Аналитика ------------------------------------------------------------

async function renderAnalytics(gen) {
  const period = state.analyticsPeriod;
  const data = await api('/analytics/regions?period=' + period.kind + '&offset=' + period.offset);
  const previousFocus = document.activeElement;
  const netTitle = {month:'Итог месяца', semester:'Итог семестра', year:'Итог года'}[period.kind];
  const headings = ['Состав сейчас', 'Новых за период', 'Доходы', 'Расходы',
    ...(netTitle ? [netTitle] : []), 'Баланс за всё время', 'Мероприятия'];
  const head = '<tr><th scope="col">Регион</th>' + headings.map(label =>
    '<th scope="col" class="num">' + label +
    (label === 'Мероприятия' ? '<br><small>проведено / всего</small>' : '') + '</th>').join('') + '</tr>';
  const body = data.items.map(row => {
    const values = [row.members_total, row.new_members, money(row.income), money(row.expense),
      ...(netTitle ? [money(row.income - row.expense)] : []), money(row.balance)];
    return '<tr data-region="' + esc(row.region_id) + '"><th scope="row"><button type="button" class="analytics-region"><span>' +
      esc(row.region) + '</span>' + tabIcon('chevron') + '</button>' +
      (row.leader ? '<div class="row__sub">' + esc(row.leader) + '</div>' : '') + '</th>' +
      values.map((value, index) => '<td class="num"><span class="comparison-label" aria-hidden="true">' +
        headings[index] + '</span>' + esc(value) + '</td>').join('') +
      '<td class="num comparison-events"><span class="comparison-label" aria-hidden="true">Мероприятия</span>' +
      '<span class="comparison-events__full">Проведено ' + row.events_done + ' из ' + row.events_total + '</span>' +
      '<span class="comparison-events__short">' + row.events_done + ' / ' + row.events_total + '</span></td></tr>';
  }).join('');

  setView(workQueueHtml() +
    periodControls(period, 'an', data.period_label) +
    managementMetrics([
      ['Регионов', data.items.length], ['Состав сейчас', data.totals.members || 0],
      ['Новых за период', data.totals.new_members || 0], ['Мероприятий', data.totals.events || 0],
      ...(netTitle ? [[netTitle, money((data.totals.income || 0) - (data.totals.expense || 0))]] : []),
      ['Баланс за всё время', money(data.totals.balance || 0)],
    ]) +
    '<section class="card analytics-comparison"><h2 class="card__title">Сравнение регионов</h2>' +
    (body ? '<div class="table-scroll" role="region" aria-label="Сравнение регионов" tabindex="0">' +
      '<table><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>' :
      '<p class="empty">Нет доступных регионов</p>') + '</section>'
  , gen);

  bindPeriod(period, 'an', () => startRender(renderAnalytics), previousFocus);
  if (gen !== viewGen) return;
  wireWorkQueue();
  on('tr[data-region]', 'click', (event) => {
    switchCabinet('region:' + event.currentTarget.dataset.region, 'dashboard', true);
  });
}

// --- Отчёты ---------------------------------------------------------------

let reportExpiryTimer = 0;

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
    analytics:'К аналитике', dashboard:'К сводке', regions:'К регионам', members:'К составу', events:'К событиям',
    tasks:'К задачам', documents:'К документам', news:'К новостям', messenger:'К чатам'})[destination.tab] || 'Назад';
  setView('<header class="screen-heading report-heading">' +
    '<button type="button" class="btn-icon" id="reportBack" aria-label="' + esc(returnLabel) + '" title="' + esc(returnLabel) + '">' +
    tabIcon('arrowLeft') + '</button><h1>' + (cellOnly ? 'Отчёт по операциям' : 'Отчёты') + '</h1></header>' +
    '<section class="card report-form"><div class="report-form__fields"><div class="field"><label for="rpKind">Что скачать</label><select id="rpKind" aria-describedby="rpHelp">' +
    kinds.map(option).join('') + '</select></div>' +
    '<div class="field" id="rpModeField" hidden><label for="rpMode">Содержание отчёта</label><select id="rpMode">' +
    [['list','Список ячеек'],['members','Численность и состав'],['finance','Финансы'],['all','Всё вместе']].map(option).join('') + '</select></div>' +
    '<div class="field"><label for="rpRegion">Регион</label><select id="rpRegion">' + regions.map(r => option([r.id,r.name])).join('') +
    (!cellOnly ? '<option value="all">Все доступные регионы</option>' : '') + '</select></div>' +
    '<div class="field" id="rpCellField" hidden><label for="rpCell">Ячейка</label><select id="rpCell"></select><div id="rpCellStatus" role="status"></div></div>' +
    '<div class="field" id="rpPeriodField"><label for="rpPeriod">Период</label><select id="rpPeriod">' +
    [['month','Текущий месяц'],['semester','Текущий семестр'],['year','Текущий год'],['all','За всё время']].map(option).join('') + '</select></div>' +
    '<div class="field" id="rpMonthField" hidden><label for="rpMonth">Месяц плана</label><input type="month" id="rpMonth" min="2000-01" max="2100-12" /></div></div>' +
    '<p id="rpHelp" class="row__sub"></p><div class="field report-form__formats"><div class="btn-row management-actions" role="group" aria-label="Скачать отчёт">' +
    '<button type="button" class="btn" id="rpXlsx">Скачать Excel</button>' +
    '<button type="button" class="btn" id="rpPdf">Скачать PDF</button></div></div><div id="rpResult" aria-live="polite"></div></section>', gen);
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
  let prepared = null;
  function clearPrepared() {
    clearTimeout(reportExpiryTimer);
    if (!prepared) return;
    prepared.link.replaceWith(prepared.button);
    prepared.other.classList.remove('btn--ghost');
    prepared = null;
  }
  function update(event) {
    clearPrepared();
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
    buildButton.textContent = k === 'finance' ? 'Скачать CSV' : 'Скачать Excel';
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
    clearPrepared();
    const label = format === 'pdf' ? 'PDF' : c.kind === 'finance' ? 'CSV' : 'Excel';
    const selectedButton = format === 'pdf' ? pdf : buildButton;
    busy = true; availability();
    selectedButton.setAttribute('aria-busy','true');
    selectedButton.textContent = 'Готовим ' + label + '…';
    result.innerHTML = '<span class="sr-only" role="status">Готовим ' + label + '…</span>';
    try {
      let file;
      if (c.kind === 'region') file = await api('/reports/region/file?region_id=' + rid + '&format=' + format + '&period=' + c.period + '&offset=' + c.offset, {method:'POST'});
      else if (c.kind === 'funding') file = await api('/funding/export?month=' + c.month + (rid ? '&region_id=' + rid : ''), {method:'POST'});
      else if (c.kind === 'finance') file = await api('/downloads/prepare', {method:'POST',body:{kind:c.kind,region_id:rid,period:c.period,offset:c.offset}});
      else file = await api('/downloads/prepare', {method:'POST',body:{kind:'cells',mode:c.mode,region_id:rid,cell_id:rid && c.cell ? Number(c.cell) : null}});
      if (!current()) return;
      const selectedText = control => control.selectedOptions[0]?.textContent || '';
      const description = [selectedText(kind), selectedText(region), c.kind === 'funding' ? c.month : c.kind === 'cells'
        ? [selectedText(mode), c.region === 'all' ? '' : selectedText(cell), dateRu(todayIsoLocal())].filter(Boolean).join(' · ')
        : c.periodLabel || selectedText(period)].filter(Boolean).join(' · ');
      const link = document.createElement('a');
      link.className = 'btn';
      link.id = 'rpDownload';
      link.href = new URL(file.url,location.origin).href;
      link.download = file.filename;
      link.innerHTML = tabIcon('download') + 'Скачать ' + label;
      link.setAttribute('aria-describedby', 'rpResult');
      const lifetime = Number(file.expires_in ?? 600) * 1000;
      const expiry = Date.now() + Math.max(0, lifetime - Math.min(5000, lifetime / 10));
      wireDownloadLink(link, file, expiry);
      // Keep one action per format. The prepared file replaces its own button.
      prepared = {link, button:selectedButton, other:selectedButton === pdf ? buildButton : pdf};
      prepared.other.classList.add('btn--ghost');
      selectedButton.replaceWith(link);
      result.innerHTML = '<p class="row__sub"><strong>Файл ' + label + ' готов</strong> · ' + esc(description) + '</p>';
      function expire() {
        if (!current() || prepared?.link !== link) return;
        const restoreFocus = document.activeElement === link;
        clearPrepared();
        result.textContent = 'Срок скачивания истёк. Выберите формат ещё раз.';
        if (restoreFocus) selectedButton.focus({preventScroll:true});
      }
      reportExpiryTimer = setTimeout(expire, Math.max(0, expiry - Date.now()));
      link.addEventListener('click', event => {
        if (Date.now() >= expiry) { event.preventDefault(); event.stopImmediatePropagation(); expire(); }
      }, true);
      if ([document.body,buildButton,pdf].includes(document.activeElement)) {
        link.focus({preventScroll:true});
        const bounds = link.getBoundingClientRect();
        const viewport = window.visualViewport, visibleTop = viewport?.offsetTop || 0;
        const dock = field('tabs');
        let visibleBottom = viewport ? visibleTop + viewport.height : window.innerHeight;
        if (dock?.getClientRects().length && getComputedStyle(dock).getPropertyValue('--rail').trim() !== '1') {
          visibleBottom = Math.min(visibleBottom, dock.getBoundingClientRect().top);
        }
        if (bounds.bottom > visibleBottom - 8 || bounds.top < Math.max(getViewportTopInset(), visibleTop) + 8) {
          link.scrollIntoView({block:'center', behavior:motionPreference.matches ? 'instant' : 'smooth'});
        }
      }
    } catch (error) { if (current()) result.textContent = 'Не удалось подготовить файл. ' + error.message; }
    finally {
      busy = false;
      if (current()) {
        selectedButton.removeAttribute('aria-busy');
        selectedButton.textContent = 'Скачать ' + label;
        availability();
      }
    }
  }
  buildButton.onclick = () => build('xlsx'); pdf.onclick = () => build('pdf');
}

export { renderAnalytics, renderReports };

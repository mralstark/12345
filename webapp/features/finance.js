import {
  needRegion, renderTab, renderTabs, state,
  tabIcon
} from "../app.js";
import {
  api, idempotencyKey,
  wireDownloadLink
} from "../core/http.js";
import {
  canEdit, compactAction, dateNum, dateRu, dateShort, esc, fail, fieldError, managementMetrics, money, parseRubles,
  toast
} from "../ui/format.js";
import {
  ensureWorkspace, on, requestNavigation, screenScopeKey, setView, startRender,
  viewGen
} from "../core/navigation.js";
import {
  closeModal, confirmAction, isCurrentDialog, isUiCheckpointCurrent, modal,
  pendingUiCheckpoint, protectDraft,
  submitOnce
} from "../ui/dialogs.js";
import {
  todayIsoLocal
} from "./events.js";
import {
  clearReportJournal, openContextReport,
  returnToJournal
} from "../core/report-navigation.js";
import {
  timeRu
} from "./feed.js";


// --- Финансы --------------------------------------------------------------

function periodControls(period, prefix, label = '') {
  const kinds = [['month', 'Месяц'], ['semester', 'Семестр'], ['year', 'Год'], ['all', 'Всё время']];
  const labelId = prefix + 'PeriodLabel';
  const shift = (step, name) => '<button type="button" class="btn-icon period-selector__arrow" data-' +
    prefix + '-shift="' + step + '" aria-label="' + name + '" aria-describedby="' + labelId + '">' +
    tabIcon('chevron') + '</button>';
  const all = period.kind === 'all';
  const caption = '<span class="' + (all ? 'sr-only' : 'period-selector__label') + '" id="' + labelId + '" role="status">' +
    esc(label || (all ? 'Всё время' : 'Загрузка периода…')) + '</span>';
  return '<div class="period-selector"><div class="chips period-selector__kinds" data-glass-segments="' + prefix + '-period" data-period-offset="' + Number(period.offset || 0) + '" role="group" aria-label="Период">' +
    kinds.map(([kind, title]) => '<button type="button" class="chip' + (period.kind === kind ? ' chip--active' : '') +
      '" data-' + prefix + '-kind="' + kind + '" aria-pressed="' + (period.kind === kind) +
      '" aria-describedby="' + labelId + '">' + title + '</button>').join('') +
    '</div>' + (all ? caption : '<div class="period-selector__stepper" role="group" aria-label="Выбранный период">' +
      shift(-1, 'Предыдущий период') + caption + shift(1, 'Следующий период') + '</div>') + '</div>';
}

function bindPeriod(period, prefix, rerender, previousFocus) {
  const kindAttribute = 'data-' + prefix + '-kind', shiftAttribute = 'data-' + prefix + '-shift';
  const root = document.getElementById('view');
  const controls = [...root.querySelectorAll('[' + kindAttribute + '],[' + shiftAttribute + ']')];
  controls.forEach(button => {
    button.onclick = () => {
      const kind = button.getAttribute(kindAttribute);
      if (kind) {
        period.kind = kind;
        period.offset = 0;
      } else period.offset += Number(button.getAttribute(shiftAttribute));
      rerender();
    };
  });
  if (!previousFocus || previousFocus.isConnected || document.activeElement !== document.body) return;
  const kind = previousFocus.getAttribute(kindAttribute), shift = previousFocus.getAttribute(shiftAttribute);
  if (kind === null && shift === null) return;
  const replacement = controls.find(button => kind !== null
    ? button.getAttribute(kindAttribute) === kind : button.getAttribute(shiftAttribute) === shift);
  replacement?.focus({preventScroll:true});
}

async function renderFunding(gen) {
  try { await ensureWorkspace('funding', () => Boolean(window.CabinetFunding)); }
  catch (error) {
    if (gen !== viewGen) return;
    setView('<section class="card" role="status">' +
      '<p>Не удалось открыть планы и выдачи. Проверьте соединение и повторите попытку.</p>' +
      '<button class="btn" id="fundingModuleRetry" type="button">Повторить</button></section>', gen);
    document.getElementById('fundingModuleRetry').onclick = () => startRender(renderFunding);
    return;
  }
  if (gen !== viewGen) return;
  return window.CabinetFunding.render({api, state, gen, setView, esc, money, modal, closeModal,
    submitOnce, on, fail, toast, dateRu, todayIsoLocal, wireDownloadLink, managementMetrics,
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
  const editable = canEdit() && !state.me.impersonated_by, withFunding = state.me.funding_enabled && !state.me.cell;
  const current = () => gen === viewGen && state.tab === 'finance';
  const previousFocus = document.activeElement;
  setView('<div class="btn-row management-actions finance-actions">' + (editable ? '<button type="button" class="btn" id="addTx">' +
      compactAction('Записать операцию', tabIcon('plus'), 'Записать') + '</button>' +
      (!state.me.cell ? '<button type="button" class="btn btn--ghost" id="manageCats">Категории</button>' : '') : '') +
    '<button type="button" class="btn btn--ghost" id="exportCsv">' + tabIcon('download') + 'Скачать отчёт</button></div>' +
    periodControls(period, 'fin') + '<div id="financeOverview" aria-live="polite"></div>' +
    '<section class="card"><h2 class="card__title" id="journalTitle">Операции</h2><div id="financeRows"></div><div id="financeMore" aria-live="polite"></div></section>' +
    (withFunding ? '<section class="card funding-region-summary"><h2 class="card__title" id="financePlanTitle">Планы и выдачи</h2><div id="financePlan" aria-live="polite"></div>' +
      '<button class="btn btn--ghost" id="openRegionFunding" title="Открыть финансирование">' +
      compactAction('Открыть финансирование', tabIcon('funding'), 'Финансирование') + '</button></section>' : '') +
    '<div id="financeBreakdown"></div>', gen);
  const summary = document.getElementById('financeOverview'), breakdown = document.getElementById('financeBreakdown');
  const rows = document.getElementById('financeRows'), more = document.getElementById('financeMore');
  const plan = document.getElementById('financePlan'), entries = new Map();
  const periodCaption = document.getElementById('finPeriodLabel');
  let skip = 0, loadingRows = false, month = '', periodLabel = '';
  const restoreJournal = returnToJournal?.scope === screenScopeKey() ? returnToJournal : null;
  clearReportJournal();
  function retry(box, message, action) {
    box.innerHTML = '<p class="row__sub">' + message + '</p><button class="btn btn--ghost" type="button">Повторить</button>';
    box.querySelector('button').onclick = action;
  }
  function showPeriod(label) {
    if (!label) return;
    periodLabel = label;
    periodCaption.textContent = label;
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
      showPeriod(overview.period.label);
      month = period.kind === 'month' ? overview.period.start.slice(0, 7) : '';
      if (plan && month) document.getElementById('financePlanTitle').textContent = 'Планы и выдачи · ' + periodLabel;
      summary.innerHTML = managementMetrics([
        ['Баланс за всё время', money(overview.balance)],
        ['Доходы', money(overview.income), 'income'], ['Расходы', money(overview.expense), 'expense'],
        ['Итог периода', money(overview.net)],
      ]);
      breakdown.innerHTML = '<section class="card"><h2 class="card__title">Расходы по категориям</h2>' +
        (overview.expense_by_category.map(row => {
          const share = overview.expense ? Math.round(row.amount / overview.expense * 100) : 0;
          return '<div class="row"><div class="row__main"><div class="row__title">' + esc((row.emoji ? row.emoji + ' ' : '') + row.name) +
            '</div><div class="progress"><div class="progress__bar" style="width:' + share + '%"></div></div></div>' +
            '<div class="row__side row__side--tight">' + money(row.amount) + '<div class="row__sub">' + share + '%</div></div></div>';
        }).join('') || '<div class="empty">Расходов за период нет</div>') + '</section>';
      void loadPlan();
    } catch (error) {
      if (current()) {
        if (!periodLabel && period.kind !== 'all') periodCaption.textContent = 'Период не загрузился';
        retry(summary, 'Не удалось загрузить итоги периода.', loadOverview);
      }
    }
  }
  async function loadRows() {
    if (loadingRows || !current()) return;
    loadingRows = true;
    more.textContent = 'Загрузка операций…';
    try {
      const page = await api('/finance/transactions?' + query + '&limit=60&skip=' + skip);
      if (!current()) return;
      showPeriod(page.period_label);
      skip += page.items.length;
      let html = '';
      for (const tx of page.items) {
        if (entries.has(tx.id)) continue;
        entries.set(tx.id, tx);
        const category = tx.category_name || 'Без категории', date = dateNum(tx.date);
        const editLabel = 'Исправить ' + (tx.type === 'income' ? 'доход' : 'расход') + ' ' + money(tx.amount) + ' · ' + category + ' · ' + date;
        const details = [tx.event_title, tx.comment].filter(Boolean).join(' · ');
        html += '<div class="row"><div class="row__main"><div class="row__title">' + esc(category) + '</div>' +
          (details ? '<div class="row__sub">' + esc(details) + '</div>' : '') +
          '<div class="row__sub transaction-details"><time datetime="' + esc(tx.date) + '">' + date + '</time>' +
          (tx.author_name ? '<span>' + esc(tx.author_name) + '</span>' : '') + '</div></div>' +
          '<div class="row__side amount amount--' + (tx.type === 'income' ? 'income' : 'expense') + '">' + (tx.type === 'income' ? '+' : '−') + money(tx.amount) + '</div>' +
          (editable ? '<button class="btn-icon" data-tx="' + tx.id + '" aria-label="' + esc(editLabel) + '">' + tabIcon('edit') + '</button>' : '') + '</div>';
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
  bindPeriod(state.financePeriod, 'fin', () => startRender(renderFinance), previousFocus);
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
  // Keep the period transition pending until the figures and the journal
  // replace both loading messages, even when the requests finish separately.
  const journal = rows.closest('section');
  summary.setAttribute('aria-busy', 'true');
  journal.setAttribute('aria-busy', 'true');
  try {
    await Promise.all([loadOverview(), loadRows()]);
  } finally {
    summary.removeAttribute('aria-busy');
    journal.removeAttribute('aria-busy');
  }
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
  const regionId = state.regionId, scope = screenScopeKey();
  const region = state.me.regions.find(item => item.id === regionId);
  if (!region || !canEdit() || state.me.impersonated_by || (tx?.region_id != null && tx.region_id !== regionId)) {
    toast('Проверьте выбранное отделение и права на запись.');
    return;
  }
  const account = [region.name, state.me.cell?.name].filter(Boolean).join(' · ');
  const [categories, events] = await Promise.all([
    api('/finance/categories?region_id=' + regionId),
    api('/events?region_id=' + regionId + '&scope=all'),
  ]);
  if (!isUiCheckpointCurrent(checkpoint) || screenScopeKey() !== scope) return;

  modal(tx ? 'Исправить операцию' : 'Новая операция',
    '<div class="field"><label for="txType">Тип</label><select id="txType">' +
    '<option value="expense">Расход</option><option value="income">Доход</option></select></div>' +
    '<div class="field"><label for="txAmount">Сумма, ₽ <span class="management-region" id="txRegion">· ' + esc(account) + '</span></label>' +
    '<input id="txAmount" inputmode="decimal" maxlength="32" aria-describedby="txAmountError" /><p id="txAmountError" class="field-error" role="alert" hidden></p></div>' +
    '<div class="field"><label for="txCategory">Категория</label><select id="txCategory">' + categoryOptionsHtml(categories.items, 'expense') + '</select></div>' +
    '<div class="field"><label for="txEvent">Мероприятие (необязательно)</label><select id="txEvent"><option value="">—</option>' +
    events.items.map((e) => '<option value="' + e.id + '">' + esc(e.title) + ' · ' + dateShort(e.date) + '</option>').join('') +
    '</select></div>' +
    '<div class="field"><label for="txDate">Дата</label><input id="txDate" type="date" value="' + todayIsoLocal() + '" /></div>' +
    '<div class="field"><label for="txComment">Комментарий</label><input id="txComment" maxlength="255" /></div>' +
    '<div class="btn-row transaction-actions"><button class="btn" id="txSave" aria-describedby="txRegion">Записать расход</button>' +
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
      function updateAction() {
        const action = (tx ? 'Сохранить ' : 'Записать ') + (typeSelect.value === 'income' ? 'доход' : 'расход');
        let total = '';
        try { total = ' · ' + money(parseRubles(amountField.value, false)); }
        catch { /* Report incomplete or invalid amounts only on submission. */ }
        saveButton.textContent = action + total;
      }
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
          body:[account,tx.type === 'income' ? 'Доход' : 'Расход',money(tx.amount),dateRu(tx.date),tx.category_name || 'Без категории'].join(' · '),confirmLabel:'Удалить операцию'}, async () => {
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
      updateAction();
      amountField.oninput = () => { amountField.removeAttribute('aria-invalid'); amountError.hidden = true; updateAction(); };
      typeSelect.onchange = () => {
        categorySelect.innerHTML = categoryOptionsHtml(categories.items, typeSelect.value);
        updateAction();
      };
      submitOnce(saveButton, 'Сохраняю…', async () => {
        if (scope !== screenScopeKey() || state.regionId !== regionId || !canEdit() || state.me.impersonated_by) {
          toast('Кабинет изменился. Откройте операцию заново.');
          return;
        }
        let amount;
        try { amount = parseRubles(amountField.value, false); }
        catch (error) { amountError.textContent = error.message; amountError.hidden = false; amountField.setAttribute('aria-invalid', 'true'); amountField.focus(); return; }
        try {
          const payload = {
            region_id: regionId, amount, type: typeSelect.value,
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
              conflict.innerHTML = '<p role="alert">Операцию уже исправили. Ваши изменения не записаны.</p><button class="btn btn--ghost" type="button" title="Вернуться к актуальному журналу">' +
                compactAction('Вернуться к актуальному журналу', tabIcon('arrowLeft'), 'К журналу') + '</button>';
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

export {
  bindPeriod, periodControls, renderFinance, renderFunding,
  transactionForm
};

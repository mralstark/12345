/* Monthly funding shares one ledger between regional and coordinating cabinets. */
(function () {
  'use strict';

  const MONTH = /^(20\d{2}|2100)-(0[1-9]|1[0-2])$/;
  const pendingIssues = new Map();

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

  function rubles(amount) {
    return Math.trunc(amount / 100) + (amount % 100 ? ',' + String(amount % 100).padStart(2, '0') : '');
  }

  function requestId() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  function monthEnd(month) {
    const [year, number] = month.split('-').map(Number);
    return new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
  }

  function summary(row, ctx) {
    const { esc, money } = ctx;
    const over = row.remaining !== null && row.remaining < 0;
    return '<dl class="funding-numbers">' +
      '<div><dt>План</dt><dd>' + (row.plan ? money(row.plan.amount) : '<span class="funding-unset">Нет плана</span>') + '</dd></div>' +
      '<div><dt>Выдано</dt><dd>' + money(row.issued) + '</dd></div>' +
      '<div' + (over ? ' class="funding-overrun"' : '') + '><dt>' + (over ? 'Сверх плана' : 'Осталось выдать') + '</dt><dd>' +
      (row.remaining === null ? 'Нет плана' : money(Math.abs(row.remaining))) + '</dd></div></dl>' +
      (row.plan && row.plan.note ? '<p class="funding-note">' + esc(row.plan.note) + '</p>' : '');
  }

  async function render(ctx) {
    const { api, state, gen, setView, esc, money, modal, closeModal, submitOnce, on, fail, toast, dateRu, todayIsoLocal } = ctx;
    const own = state.cabinetMode === 'own';
    let selected = own ? (state.fundingFilter || 'all') : String(ctx.regionId);
    const allowed = state.me.regions || [];
    if (selected !== 'all' && !allowed.some(r => String(r.id) === selected)) selected = own ? 'all' : String(ctx.regionId);
    const scope = selected === 'all' ? '' : '&region_id=' + encodeURIComponent(selected);
    const requestedMonth = state.fundingMonth && MONTH.test(state.fundingMonth) ? state.fundingMonth : '';
    let month = requestedMonth;
    const query = [requestedMonth && 'month=' + requestedMonth, scope.slice(1)].filter(Boolean).join('&');
    const scopeKey = (own ? 'own:' : 'region:') + selected;
    if (state.fundingScopeKey !== scopeKey) { state.fundingScopeKey = scopeKey; state.fundingSkip = 0; }
    const skip = Number.isInteger(state.fundingSkip) && state.fundingSkip >= 0 ? state.fundingSkip : 0;
    let historyRequest = 0;
    const byId = new Map();
    const refresh = control => {
      if (control ? (!control.isConnected || state.tab !== 'funding') : !ctx.isCurrentView()) return;
      const view = document.getElementById('fundingMonth').closest('#view');
      view.setAttribute('aria-busy', 'true');
      document.getElementById('fundingPending').hidden = false;
      view.querySelectorAll('.management-metrics,.funding-accounts,.funding-ledger,#fundingWithoutPlans,#fundingExportResult')
        .forEach(node => { node.hidden = true; });
      document.getElementById('fundingExport').disabled = true;
      return control ? ctx.refreshFromControl(control) : ctx.refresh();
    };
    const ensureCurrentView = () => {
      if (ctx.isCurrentView()) return true;
      if (state.tab === 'funding') toast('Данные обновляются. Дождитесь загрузки.');
      return false;
    };
    const renderAccount = (row, index) => {
      const actions = (row.can_manage && !state.me.impersonated_by ? '<button class="btn btn--ghost btn--small" data-funding-plan="' + index + '">' + (row.plan ? 'Изменить план' : 'Задать план') + '</button>' +
        (row.plan ? '<button class="btn btn--small" data-funding-issue="' + index + '"' + (month > todayIsoLocal().slice(0, 7) ? ' disabled' : '') + '>Записать выдачу</button>' : '') : '') +
        (row.plan ? '<button class="btn btn--ghost btn--small" data-funding-history="' + row.plan.id + '">История плана</button>' : '');
      return '<article class="card funding-account' + (row.region_id === null ? ' funding-account--department' : '') + '">' +
        '<div class="funding-account__heading"><h2>' + esc(row.name) + '</h2>' + (row.region_id === null ? '<span class="badge">Общий бюджет отдела</span>' : '') + '</div>' +
        summary(row, ctx) + (actions ? '<div class="btn-row funding-actions">' + actions + '</div>' : '') + '</article>';
    };
    const renderEntry = entry => '<article class="funding-entry' + (entry.kind === 'cancel' || entry.cancelled ? ' funding-entry--cancelled' : '') + '">' +
      '<div class="funding-entry__top"><div><div class="row__title">' + esc(entry.region_name) + '</div>' +
      '<div class="row__sub">' + dateRu(entry.date) + ' · № ' + entry.id + '</div></div>' +
      '<div class="funding-entry__amount">' + (entry.kind === 'cancel' ? '−' : '') + money(entry.amount) + '</div></div>' +
      '<p class="funding-entry__comment">' + esc(entry.comment) + '</p>' +
      '<div class="funding-entry__bottom"><span class="row__sub">' + esc(entry.actor) + '</span>' +
      (entry.kind === 'cancel' ? '<span class="badge">Отмена записи № ' + entry.cancels_id + '</span>' : entry.cancelled ? '<span class="badge">Отменена</span>' : '') +
      (entry.can_cancel && !state.me.impersonated_by ? '<button class="btn btn--ghost btn--small" data-funding-cancel="' + entry.id + '">Отменить запись</button>' : '') + '</div></article>';
    const allBudgets = state.me.funding_department_enabled ? 'Все бюджеты' : 'Все регионы';
    setView('<div class="funding-intro"><p>Выдачи не входят в доходы и расходы региона.</p></div>' +
      '<div class="card funding-toolbar"><div class="field"><label for="fundingMonth">Месяц плана</label><input type="month" id="fundingMonth" min="2000-01" max="2100-12" value="' + esc(month) + '" /></div>' +
      (own ? '<div class="field"><label for="fundingScope">Бюджет</label><div class="report-choice">' +
        '<select id="fundingScope"><option value="all">' + allBudgets + '</option>' +
        allowed.map(r => '<option value="' + r.id + '"' + (selected === String(r.id) ? ' selected' : '') + '>' + esc(r.name) + '</option>').join('') +
        '</select><span class="report-choice__value" aria-hidden="true"></span></div></div>' : '') +
      '<button class="btn btn--ghost" id="fundingExport">Скачать отчёт</button></div>' +
      '<div class="empty" id="fundingPending" role="status" hidden>Обновляем данные…</div>' +
      '<div id="fundingPlanData" aria-live="polite"></div>' +
      '<section class="card funding-ledger"><div class="card__title">Журнал выдач</div><p class="row__sub">Выдачи относятся к выбранному месяцу плана. Отмена сохраняет исходную запись и причину исправления.</p>' +
      '<div id="fundingLedgerData" aria-live="polite"></div></section>', gen);

    document.getElementById('fundingMonth').onchange = event => {
      if (!MONTH.test(event.currentTarget.value)) { toast('Выберите месяц от января 2000 до декабря 2100'); return; }
      state.fundingMonth = event.currentTarget.value; state.fundingSkip = 0; refresh(event.currentTarget);
    };
    const filter = document.getElementById('fundingScope');
    if (filter) {
      const showBudget = () => { filter.nextElementSibling.textContent = filter.selectedOptions[0].textContent; };
      showBudget();
      filter.onchange = () => { showBudget(); state.fundingFilter = filter.value; state.fundingSkip = 0; refresh(filter); };
    }
    document.getElementById('fundingExport').onclick = () => {
      if (ensureCurrentView()) ctx.openReport(month, selected);
    };
    const planBox = document.getElementById('fundingPlanData'), exportButton = document.getElementById('fundingExport');
    exportButton.disabled = !month;
    function showMonth(value) {
      if (!MONTH.test(value || '')) return;
      state.fundingMonth = month = value;
      document.getElementById('fundingMonth').value = value;
      exportButton.disabled = false;
    }
    async function loadPlans(fixedMonth) {
      planBox.textContent = 'Загрузка планов…';
      try {
        const data = await api('/funding?' + (fixedMonth ? 'month=' + fixedMonth + scope : query));
        if (!ctx.isCurrentView()) return;
        showMonth(data.month);
        data.items.forEach(row => {if (row.plan) byId.set(String(row.plan.id),row);});
        const empty = data.totals.without_plan === data.items.length;
        planBox.innerHTML = ctx.managementMetrics([
          ['Запланировано', empty ? 'Нет плана' : money(data.totals.planned)],
          ['Выдано', money(data.totals.issued)],
          [data.totals.remaining < 0 ? 'Сверх плана' : 'Осталось выдать', empty ? 'Нет плана' : money(Math.abs(data.totals.remaining))],
        ]) +
          (data.totals.without_plan ? '<p class="row__sub" id="fundingWithoutPlans">Бюджетов без плана: ' + data.totals.without_plan + '. Они не включены в плановую сумму.</p>' : '') +
          '<div class="funding-accounts">' + data.items.map(renderAccount).join('') + '</div>';
        on('[data-funding-plan]', 'click', event => planForm(data.items[Number(event.currentTarget.dataset.fundingPlan)]), planBox);
        on('[data-funding-issue]', 'click', event => issueForm(data.items[Number(event.currentTarget.dataset.fundingIssue)]), planBox);
        on('[data-funding-history]', 'click', event => history(Number(event.currentTarget.dataset.fundingHistory), 0), planBox);
        return data;
      } catch (error) {
        if (!ctx.isCurrentView()) return;
        planBox.innerHTML = '<p>Не удалось загрузить планы.</p><button class="btn btn--ghost" type="button">Повторить</button>';
        planBox.querySelector('button').onclick = () => loadPlans(fixedMonth);
      }
    }

    const ledgerBox = document.getElementById('fundingLedgerData');
    let ledgerRequest = 0;
    async function loadLedger(offset) {
      const request = ++ledgerRequest;
      state.fundingSkip = offset;
      ledgerBox.textContent = 'Загрузка выдач…';
      try {
        const ledger = await api('/funding/entries?' + query + '&limit=30&skip=' + offset);
        if (!ctx.isCurrentView() || request !== ledgerRequest) return;
        if (!month) showMonth(ledger.month);
        ledgerBox.innerHTML = (ledger.items.map(renderEntry).join('') || '<div class="empty">Выдач за этот месяц пока нет</div>') +
          (offset || ledger.has_more ? '<div class="btn-row funding-pagination"><button class="btn btn--ghost" id="fundingPrev"' + (offset ? '' : ' disabled') + '>Предыдущие</button><span class="row__sub">Страница ' + (Math.floor(offset / 30) + 1) + '</span><button class="btn btn--ghost" id="fundingNext"' + (ledger.has_more ? '' : ' disabled') + '>Следующие</button></div>' : '');
        const prev = ledgerBox.querySelector('#fundingPrev'), next = ledgerBox.querySelector('#fundingNext');
        if (prev) prev.onclick = () => loadLedger(Math.max(0, offset - 30));
        if (next) next.onclick = () => loadLedger(offset + 30);
        on('[data-funding-cancel]', 'click', event => cancelForm(ledger.items.find(e => e.id === Number(event.currentTarget.dataset.fundingCancel))), ledgerBox);
      } catch (error) {
        if (!ctx.isCurrentView() || request !== ledgerRequest) return;
        ledgerBox.innerHTML = '<p>Не удалось загрузить журнал выдач.</p><button class="btn btn--ghost" type="button">Повторить</button>';
        ledgerBox.querySelector('button').onclick = () => loadLedger(offset);
      }
    }
    await Promise.all([loadPlans(), loadLedger(skip)]);

    function confirmed(dialog, label, region) {
      if (ctx.isCurrentDialog(dialog)) closeModal();
      toast(label);
      ctx.refreshAffected(month, region);
    }

    function formError(message, dialog) {
      if (!ctx.isCurrentDialog(dialog)) { toast(message); return; }
      const node = dialog.querySelector('#fundingFormError');
      if (node) node.textContent = message;
    }

    function planForm(row) {
      if (!ensureCurrentView()) return;
      const planMonth = month;
      let revision = row.plan?.revision || 0;
      modal((row.plan ? 'Изменить план' : 'План финансирования') + ': ' + row.name,
        '<p class="row__sub">' + esc(month) + '. Нулевой план означает, что финансирование не предусмотрено.</p>' +
        '<div class="field"><label for="fundingPlanAmount">Плановая сумма, ₽</label><input id="fundingPlanAmount" inputmode="decimal" maxlength="20" value="' + (row.plan ? esc(rubles(row.plan.amount)) : '') + '" /></div>' +
        '<div class="field"><label for="fundingPlanNote">Основание или комментарий</label><textarea id="fundingPlanNote" maxlength="1000" rows="3">' + esc(row.plan ? row.plan.note : '') + '</textarea></div>' +
        '<p class="funding-form-error" id="fundingFormError" role="status" aria-live="polite"></p>' +
        '<div class="btn-row"><button class="btn" id="fundingPlanSave">Сохранить план</button><button class="btn" id="fundingCompare" hidden>Посмотреть текущий план</button><button class="btn btn--ghost" id="fundingFormClose">Отмена</button></div>', root => {
          const originDialog = root.querySelector('.modal');
          const save = originDialog.querySelector('#fundingPlanSave');
          const compare = originDialog.querySelector('#fundingCompare');
          document.getElementById('fundingFormClose').onclick = closeModal;
          submitOnce(compare, 'Загружаем…', async () => {
            if (!ctx.isCurrentView() || !ctx.isCurrentDialog(originDialog)) return;
            const data = await loadPlans(planMonth);
            if (!ctx.isCurrentView() || !ctx.isCurrentDialog(originDialog)) return;
            if (!data) { formError('Не удалось загрузить текущий план. Повторите попытку.', originDialog); return; }
            const current = data.items.find(item => item.region_id === row.region_id);
            if (!current?.can_manage) {
              compare.hidden = true;
              formError('У вас больше нет доступа к изменению этого плана.', originDialog); return;
            }
            revision = current.plan?.revision || 0;
            const persisted = current.plan ? money(current.plan.amount) + (current.plan.note ? ' · ' + current.plan.note : '') : 'пока не задан';
            formError('Текущий план: ' + persisted + '. Ваш ввод сохранён. Проверьте его перед записью.', originDialog);
            compare.hidden = true; save.hidden = false; save.textContent = 'Сохранить мои изменения';
            save.focus();
          });
          submitOnce(save, 'Сохраняю…', async () => {
            if (!ensureCurrentView() || !ctx.isCurrentDialog(originDialog)) return;
            try {
              const amount = parseRubles(document.getElementById('fundingPlanAmount').value, true);
              await api('/funding/plan', { method: 'PUT', body: { month: planMonth, region_id: row.region_id, amount, note: document.getElementById('fundingPlanNote').value.trim(), revision } });
              confirmed(originDialog, 'План сохранён', row.region_id);
            } catch (error) {
              if (error.status === 409 && ctx.isCurrentView() && ctx.isCurrentDialog(originDialog)) {
                save.hidden = true; compare.hidden = false; compare.focus();
                formError('План изменился после открытия формы. Сверьте его с вашими правками.', originDialog);
              } else { formError(error.message, originDialog); }
            }
          });
        });
    }

    function issueForm(row) {
      if (!ensureCurrentView()) return;
      const owner = [state.me.id,row.plan.id,month].join(':');
      const previous = pendingIssues.get(owner);
      if (previous?.sending) { toast('Выдача отправляется. Дождитесь подтверждения.'); return; }
      const today = todayIsoLocal(), last = monthEnd(month), maximum = today < last ? today : last;
      modal('Записать выдачу: ' + row.name,
        '<p>План: ' + money(row.plan.amount) + '. Осталось выдать: ' + money(Math.max(0, row.remaining)) + '.</p>' +
        '<div class="field"><label for="fundingIssueAmount">Выданная сумма, ₽</label><input id="fundingIssueAmount" inputmode="decimal" maxlength="20" placeholder="1000" /></div>' +
        '<div class="field"><label for="fundingIssueDate">Дата фактической выдачи</label><input id="fundingIssueDate" type="date" min="' + month + '-01" max="' + maximum + '" value="' + (today.startsWith(month) ? today : month + '-01') + '" /></div>' +
        '<div class="field"><label for="fundingIssueComment">Назначение выдачи</label><textarea id="fundingIssueComment" minlength="3" maxlength="1000" rows="3" placeholder="Например, организация мероприятия"></textarea></div>' +
        '<div id="fundingOverPlan" class="funding-warning" hidden><p>Эта выдача превысит план. Убедитесь, что деньги действительно выданы.</p><label class="funding-checkbox"><input type="checkbox" id="fundingAllowOver" /><span>Записать выдачу сверх плана</span></label></div>' +
        '<p class="row__sub">Запись фиксирует выдачу денег. Перевод денег и доход в балансе региона автоматически не создаются.</p>' +
        '<p class="funding-form-error" id="fundingFormError" role="status" aria-live="polite"></p>' +
        '<div class="btn-row"><button class="btn" id="fundingIssueSave">Записать выдачу</button><button class="btn btn--ghost" id="fundingFormClose">Отмена</button></div>', root => {
          const originDialog = root.querySelector('.modal');
          document.getElementById('fundingFormClose').onclick = closeModal;
          const warning = document.getElementById('fundingOverPlan');
          if (previous) {
            originDialog.querySelector('#fundingIssueAmount').value = rubles(previous.body.amount);
            originDialog.querySelector('#fundingIssueDate').value = previous.body.date;
            originDialog.querySelector('#fundingIssueComment').value = previous.body.comment;
            originDialog.querySelector('#fundingAllowOver').checked = previous.body.allow_over_plan;
            warning.hidden = previous.body.amount <= row.remaining;
            formError('Ответ на предыдущую отправку не получен. Повторите запись для проверки результата.', originDialog);
          }
          document.getElementById('fundingIssueAmount').oninput = event => {
            try { warning.hidden = parseRubles(event.currentTarget.value, false) <= row.remaining; }
            catch (_) { warning.hidden = true; }
          };
          submitOnce(document.getElementById('fundingIssueSave'), 'Записываю…', async () => {
            if (!ensureCurrentView() || !ctx.isCurrentDialog(originDialog)) return;
            let attempt;
            try {
              const amount = parseRubles(document.getElementById('fundingIssueAmount').value, false);
              const comment = document.getElementById('fundingIssueComment').value.trim();
              const date = document.getElementById('fundingIssueDate').value;
              const allow = document.getElementById('fundingAllowOver').checked;
              if (comment.length < 3) throw new Error('Укажите назначение выдачи — не короче трёх символов');
              if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !date.startsWith(month + '-') || date > maximum) throw new Error('Выберите прошедшую или сегодняшнюю дату в месяце плана');
              if (amount > row.remaining && !allow) { warning.hidden = false; throw new Error('Подтвердите запись сверх плана'); }
              const prior = pendingIssues.get(owner);
              if (prior && (prior.body.amount !== amount || prior.body.date !== date || prior.body.comment !== comment)) {
                throw new Error('Возможная выдача уже отправлена. Закройте форму и повторите исходную запись для проверки.');
              }
              attempt = prior || {body:{plan_id:row.plan.id,amount,date,comment,request_id:requestId()}};
              attempt.body.allow_over_plan = allow;
              attempt.sending = true;
              pendingIssues.set(owner,attempt);
              await api('/funding/entries', {method:'POST',body:attempt.body});
              pendingIssues.delete(owner);
              confirmed(originDialog, 'Выдача записана', row.region_id);
            } catch (error) {
              if (attempt) {
                attempt.sending = false;
                if (error.status >= 400 && error.status < 500 && error.status !== 408) pendingIssues.delete(owner);
              }
              if (/превысит|сверх плана/.test(error.message)) warning.hidden = false;
              formError(error.message, originDialog);
            }
          });
        });
    }

    function cancelForm(entry) {
      if (!entry) return;
      if (!ensureCurrentView()) return;
      const key = requestId();
      modal('Отменить запись о выдаче', '<p>' + esc(entry.region_name) + ' · ' + money(entry.amount) + ' · ' + dateRu(entry.date) + '</p>' +
        '<p>Исходная запись останется в истории, а сумма будет исключена из «Выдано». Это исправление реестра, а не возврат денег.</p>' +
        '<div class="field"><label for="fundingCancelReason">Причина отмены</label><textarea id="fundingCancelReason" minlength="5" maxlength="1000" rows="3" placeholder="Например, сумма внесена ошибочно"></textarea></div>' +
        '<p class="funding-form-error" id="fundingFormError" role="status" aria-live="polite"></p>' +
        '<div class="btn-row"><button class="btn btn--danger" id="fundingCancelSave">Отменить запись</button><button class="btn btn--ghost" id="fundingFormClose">Закрыть</button></div>', root => {
          const originDialog = root.querySelector('.modal');
          document.getElementById('fundingFormClose').onclick = closeModal;
          submitOnce(document.getElementById('fundingCancelSave'), 'Сохраняю…', async () => {
            if (!ensureCurrentView() || !ctx.isCurrentDialog(originDialog)) return;
            try {
              const reason = document.getElementById('fundingCancelReason').value.trim();
              if (reason.length < 5) throw new Error('Опишите причину отмены — не короче пяти символов');
              await api('/funding/entries/' + entry.id + '/cancel', { method: 'POST', body: { reason, request_id: key } });
              confirmed(originDialog, 'Отмена сохранена в истории', entry.region_id);
            } catch (error) { formError(error.message, originDialog); }
          });
        });
    }

    async function history(planId, offset) {
      if (!ensureCurrentView()) return;
      const checkpoint = ctx.pendingUiCheckpoint();
      const request = ++historyRequest;
      try {
        const changes = await api('/funding/plans/' + planId + '/history?skip=' + offset);
        if (request !== historyRequest || !ctx.isUiCheckpointCurrent(checkpoint)) return;
        const row = byId.get(String(planId));
        modal('История плана' + (row ? ': ' + row.name : ''),
          '<div class="funding-history">' + changes.items.map(item => '<article><div class="funding-entry__top"><strong>Версия ' + item.revision + '</strong><span class="row__sub">' + dateRu(item.at) + '</span></div>' +
            '<p>' + (item.before ? money(item.before.amount) : 'План не задан') + ' → ' + money(item.after.amount) + '</p>' +
            (item.after.note ? '<p class="funding-note">' + esc(item.after.note) + '</p>' : '') + '<span class="row__sub">' + esc(item.actor) + '</span></article>').join('') + '</div>' +
          '<div class="btn-row"><button class="btn btn--ghost" id="fundingHistoryPrev"' + (offset ? '' : ' disabled') + '>Предыдущие</button><button class="btn btn--ghost" id="fundingHistoryNext"' + (changes.has_more ? '' : ' disabled') + '>Следующие</button></div>', () => {
            document.getElementById('fundingHistoryPrev').onclick = () => history(planId, Math.max(0, offset - 50));
            document.getElementById('fundingHistoryNext').onclick = () => history(planId, offset + 50);
          });
      } catch (error) {
        if (request === historyRequest && ctx.isUiCheckpointCurrent(checkpoint)) fail(error);
      }
    }
  }

  window.CabinetFunding = { render, summary, parseRubles };
})();

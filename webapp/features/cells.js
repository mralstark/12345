import {
  enterMessenger, messengerOwner, needRegion, state,
  tabIcon
} from "../app.js";
import {
  api
} from "../core/http.js";
import {
  canEdit, dateRu, esc, fail,
  toast
} from "../ui/format.js";
import {
  on, screenScopeKey, setView,
  startRender
} from "../core/navigation.js";
import {
  closeModal, confirmAction, isUiCheckpointCurrent, modal, pendingUiCheckpoint,
  submitOnce
} from "../ui/dialogs.js";
import {
  clearReportCell, openContextReport,
  returnToCell
} from "../core/report-navigation.js";
import {
  iconLeader
} from "./regions.js";


// --- Вузовские ячейки -------------------------------------------------------

async function renderCells(gen) {
  if (needRegion(gen)) return;
  const data = await api('/cells?region_id=' + state.regionId);

  const rows = data.items.length ? data.items.map((cell) =>
    '<button type="button" class="card cell" data-cell="' + cell.id + '">' +
    '<span class="cell__head"><span class="cell__name">' + esc(cell.name) + '</span>' +
    tabIcon('chevron') + '</span>' +
    '<span class="cell__line row__sub"><span>' + declChelovek(cell.members_total) + ' в составе</span>' +
    (cell.leader_name ? '' : '<span class="cell__vacancy">Без руководителя</span>') + '</span>' +
    '</button>').join('') : '';

  setView('<div class="btn-row management-actions"><button type="button" class="btn btn--ghost" id="cellsReport">' +
    tabIcon('download') + 'Скачать отчёт</button></div>' + (rows ? '<div class="management-cell-list">' + rows + '</div>' :
    '<div class="empty">Вузовских ячеек в этом отделении нет</div>'), gen);
  document.getElementById('cellsReport').onclick = () => openContextReport({kind:'cells', region:String(state.regionId), cell:'', mode:'list'});

  on('[data-cell]', 'click', (event) => {
    cellDetail(Number(event.currentTarget.dataset.cell)).catch(fail);
  });
  if (returnToCell && returnToCell.scope === screenScopeKey()) {
    const target = returnToCell;
    clearReportCell();
    if (data.items.some(item => item.id === target.id)) await cellDetail(target.id, target.tab);
  }
}

const cellStatuses = {registered:'Зарегистрированная ячейка', administration_support:'Поддержка администрации', forming:'В процессе формирования'};
function cellStatusLabel(value) { return cellStatuses[value] || 'Статус не указан'; }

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
  const editable = canEdit() && !state.me.impersonated_by && state.me.role !== 'cell_leader';
  // Назначение руководителя ячейки — только настоящему руководителю
  // отделения (и superuser), не руководителю самой ячейки, даже если тому
  // формально можно править название (см. api/routers/cells.py).
  const canAssignCellLeader = editable && (state.me.role === 'leader' || state.me.role === 'superuser');
  let tab = initialTab;
  let editing = false;
  let linkDraft = '';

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
    '<div class="chips cell__tabs" data-glass-segments="cell" role="group" aria-label="Разделы ячейки">' +
    [['members', 'Состав'], ['events', 'События'], ['links', 'Соцсети']]
      .map(([id, label]) =>
        '<button type="button" class="chip' + (tab === id ? ' chip--active' : '') + '" aria-pressed="' + (tab === id) + '" data-ctab="' + id + '">' +
        esc(label) + (id === 'members' ? '<span class="cell-count"> · ' + cell.members_total + '</span>' : '') + '</button>').join('') +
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
        (cell.vk_url ? 'Изменить' : 'Добавить ссылку') + '</button>'
      : '') +
    '</div></div></div>';

  const vkForm = () =>
    '<div class="field"><label for="cellVk">Страница ВКонтакте</label>' +
    '<input id="cellVk" inputmode="url" autocapitalize="off" spellcheck="false" placeholder="https://vk.com/…" value="' + esc(linkDraft) + '" /></div>' +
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
      (editable ? '<select id="cellFormationStatus"><option value="">Не указан</option>' + Object.entries(cellStatuses).map(([id,label]) => '<option value="' + id + '"' + (cell.formation_status === id ? ' selected' : '') + '>' + esc(label) + '</option>').join('') + '</select>' : '<p>' + esc(cellStatusLabel(cell.formation_status)) + '</p>') + '</div>' +
      (cell.next_event ? '<p class="row__sub">Ближайшее мероприятие · ' + esc(cell.next_event.title) + ' · ' + dateRu(cell.next_event.date) + '</p>' : '') + tabsHtml() +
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
    on('[data-ctab]', 'click', event => {
      const next = event.currentTarget.dataset.ctab;
      if (next === tab || document.getElementById('cellSave')?.disabled) return;
      if (editing && tab === 'links') linkDraft = document.getElementById('cellVk').value;
      tab = next;
      draw();
      document.querySelector('#cellBody [data-ctab][aria-pressed="true"]')?.focus({preventScroll:true});
    });

    const statusInput = document.getElementById('cellFormationStatus');
    if (statusInput) statusInput.onchange = async () => {
      const before = cell.formation_status; statusInput.disabled = true;
      try { await api('/cells/' + cellId, {method:'PATCH',body:{formation_status:statusInput.value || null}}); cell.formation_status = statusInput.value || null; toast('Статус сохранён'); }
      catch(error) { statusInput.value = before || ''; fail(error); }
      finally { statusInput.disabled = false; }
    };
    const editLink = document.getElementById('cellVkEdit');
    if (editLink) editLink.onclick = () => {
      linkDraft = cell.vk_url || '';
      editing = true;
      draw();
      document.getElementById('cellVk').focus();
    };

    const back = document.getElementById('cellEditBack');
    if (back) back.onclick = () => {
      editing = false;
      draw();
      document.getElementById('cellVkEdit')?.focus({preventScroll:true});
    };

    // Без раннего выхода: шапка с должностью рисуется и в режиме правки,
    // и её кнопкам тоже нужны обработчики.
    const save = document.getElementById('cellSave');
    if (save) submitOnce(save, 'Сохраняю…', async () => {
      const url = document.getElementById('cellVk').value.trim() || null;
      try {
        const updated = await api('/cells/' + cellId, { method: 'PATCH', body: { vk_url: url } });
        cell.vk_url = updated.vk_url;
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
    tabIcon('download') + 'Скачать отчёт</button>' +
    (messengerOwner ? '<button type="button" class="btn btn--ghost" id="cellChat">Чат ячейки</button>' : '') + '</div>', root => {
      draw(root); const cellChat=root.querySelector('#cellChat');
      if(cellChat)cellChat.onclick=()=>{closeModal(true);enterMessenger({kind:'cell',context_id:Number(cell.id)});};
    });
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

export { renderCells };

import {
  refreshMe, regionQueries, state, switchCabinet, tabIcon,
  view
} from "../app.js";
import {
  api
} from "../core/http.js";
import {
  applyDateMask, applyPhoneMask, validContactPhone, bindSearchClear, compactAction, dateRu, esc, fail, fieldError, isoToRuDate, ruDateToIso,
  toast
} from "../ui/format.js";
import {
  on, screenScopeKey, setView, startRender,
  viewGen
} from "../core/navigation.js";
import {
  closeModal, confirmAction, isCurrentDialog, modal,
  submitOnce
} from "../ui/dialogs.js";
import {
  avatarHtml
} from "./feed.js";


// --- Регионы (создание, назначение руководителя/координатора) -------------
// Видна federal/coordinator/superuser — замена бывших кнопок бота
// (handlers/create_account.py, удалён), см. api/routers/regions.py.
// Назначение руководителя вузовской ячейки — не здесь, а во вкладке
// «Вузовские ячейки» (см. cellDetail ниже) — так руководитель региона
// работает с этим прямо там, где смотрит свои ячейки.

function personPicker(regionId, onPick) {
  // picked — защита от двойного клика/тапа: без неё onPick мог уйти дважды
  // до того, как первый запрос успевал закрыть модалку (два одинаковых
  // уведомления при назначении на должность).
  let picked = false;
  modal('Выберите человека из состава',
    '<div class="field"><input id="apSearch" placeholder="Начните вводить ФИО" autocomplete="off" /></div>' +
    '<div id="apResults" class="card"></div>' +
    '<div class="btn-row"><button class="btn btn--ghost" id="apClose">Отмена</button></div>',
    () => {
      document.getElementById('apClose').onclick = closeModal;
      const input = document.getElementById('apSearch');
      const results = document.getElementById('apResults');
      let timer;
      input.addEventListener('input', () => {
        clearTimeout(timer);
        const q = input.value.trim();
        if (q.length < 2) { results.innerHTML = ''; return; }
        timer = setTimeout(async () => {
          try {
            const params = new URLSearchParams({ q: q });
            if (regionId) params.set('region_id', regionId);
            const data = await api('/members/search?' + params.toString());
            results.innerHTML = data.items.length
              ? data.items.map((m) =>
                  '<div class="row row--clickable" data-pick="' + m.id + '"><div class="row__main"><div class="row__title">' +
                  esc(m.full_name) + '</div>' +
                  '</div></div>'
                ).join('')
              : '<div class="empty">Совпадений нет</div>';
            on('[data-pick]', 'click', (event) => {
              if (picked) return;
              picked = true;
              onPick(Number(event.currentTarget.dataset.pick));
            }, results);
          } catch (error) { /* автодополнение необязательно */ }
        }, 300);
      });
    });
}

function regionsCreateForm() {
  // Без родительного падежа — подпись «Академисты | Название» строится
  // из одного и того же названия везде (utils/roles.py::region_display_name),
  // отдельно склонять регион при создании больше не нужно.
  modal('Новый регион',
    '<div class="field"><label>Название</label><input id="arName" placeholder="Новосибирск" /></div>' +
    '<div class="btn-row"><button class="btn" id="arSave">Создать</button><button class="btn btn--ghost" id="arClose">Отмена</button></div>',
    () => {
      document.getElementById('arClose').onclick = closeModal;
      document.getElementById('arSave').onclick = async () => {
        const name = document.getElementById('arName').value.trim();
        if (name.length < 2) { toast('Введите название'); return; }
        try {
          await api('/regions', { method: 'POST', body: { name: name } });
          closeModal();
          toast('Регион создан');
          startRender(renderRegionsTab);
        } catch (error) { fail(error); }
      };
    });
}

// Два шага вместо одного. Прежний порядок был обратный: сначала галочки
// отделений, потом поиск человека — и щелчок по фамилии сразу всё применял.
// Не отметил отделения — узнавал об этом уже после нажатия, а шага
// «проверьте и подтвердите» не было вовсе.
function coordinatorForm(regions, preselectRegionId) {
  let person = null;
  let picked = preselectRegionId ? [preselectRegionId] : [];

  const draw = () => {
    const body = document.getElementById('coordBody');
    if (!body) return;
    body.innerHTML = person ? stepRegions() : stepPerson();
    wire();
  };

  const stepPerson = () =>
    '<div class="field"><input id="coordSearch" placeholder="ФИО человека из состава" autocomplete="off" /></div>' +
    '<div id="coordResults"></div>';

  const stepRegions = () => {
    const chosen = regions.filter((r) => picked.includes(r.id));
    const taken = chosen.filter((r) => r.coordinator_user_id);
    return '<div class="card duty">' +
      avatarHtml(null, person.full_name) +
      '<span class="duty__body" style="margin-left:var(--space-8)">' +
      '<span class="duty__label">Куратор</span>' +
      '<span class="duty__name">' + esc(person.full_name) + '</span></span>' +
      '<span class="duty__acts"><button type="button" class="duty__act" id="coordBack">Другой</button></span></div>' +

      '<div class="section-title">Какие отделения ведёт</div>' +
      // Видимая галочка, а не спрятанная: раньше здесь стоял .row--switch,
      // который гасит сам чекбокс и рисует вместо него тумблер, — а тумблера
      // не было, и выбранное от невыбранного не отличалось ничем.
      '<div class="card card--rows">' +
      regions.map((r) =>
        '<label class="row row--pick' + (picked.includes(r.id) ? ' row--pick-on' : '') + '">' +
        '<input type="checkbox" class="check" value="' + r.id + '"' + (picked.includes(r.id) ? ' checked' : '') + ' />' +
        '<span class="pick__box">' + iconTick() + '</span>' +
        '<span class="row__main">' +
        '<span class="row__title">' + esc(r.name) + '</span>' +
        '<span class="row__sub">' +
        (r.coordinator_name ? 'сейчас ведёт ' + esc(r.coordinator_name) : 'куратора нет') +
        '</span></span>' +
        '</label>').join('') +
      '</div>' +

      // Итог словами до нажатия, а не после.
      '<div class="notice' + (picked.length ? '' : ' notice--warn') + '" id="coordSummary">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.01"></path></svg>' +
      '<div>' + esc(
        !picked.length
          ? 'Отметьте хотя бы одно отделение — без этого назначать нечего.'
          : 'Возьмёт ' + declOtdelenie(picked.length) + ': ' + chosen.map((r) => r.name).join(', ') + '.' +
            (taken.length
              ? ' У ' + taken.map((r) => r.name).join(', ') + ' сменится куратор — ' +
                taken.map((r) => r.coordinator_name).join(', ') + ' его потеряет.'
              : '')
      ) + '</div></div>' +

      '<div class="btn-row">' +
      '<button class="btn" id="coordSave"' + (picked.length ? '' : ' disabled') + '>Назначить</button>' +
      '<button class="btn btn--ghost" id="coordCancel">Отмена</button></div>';
  };

  const wire = () => {
    const search = document.getElementById('coordSearch');
    if (search) {
      const results = document.getElementById('coordResults');
      let timer;
      search.addEventListener('input', () => {
        clearTimeout(timer);
        const q = search.value.trim();
        if (q.length < 2) { results.innerHTML = ''; return; }
        timer = setTimeout(async () => {
          try {
            const found = await api('/members/search?q=' + encodeURIComponent(q));
            // Человека без личного кабинета назначить нельзя — сервер
            // откажет (services/admin_actions.py). Раньше об этом узнавали
            // только после нажатия: строка выглядела обычной.
            results.innerHTML = found.items.length
              ? '<div class="card card--rows">' + found.items.map((m) =>
                  '<div class="row' + (m.has_account ? ' row--clickable' : ' row--muted') + '"' +
                  (m.has_account ? ' data-pick="' + m.id + '"' : '') + '>' +
                  '<div class="row__main"><div class="row__title">' + esc(m.full_name) + '</div>' +
                  (m.has_account ? '' : '<div class="row__sub">нет личного кабинета — сначала регистрация</div>') +
                  '</div></div>').join('') +
                '</div>'
              : '<div class="empty">Совпадений нет</div>';
            on('[data-pick]', 'click', (event) => {
              const row = found.items.find((m) => String(m.id) === event.currentTarget.dataset.pick);
              person = row;
              draw();
            }, results);
          } catch (error) { /* автодополнение необязательно */ }
        }, 300);
      });
      search.focus();
      return;
    }

    document.getElementById('coordBack').onclick = () => { person = null; draw(); };
    document.getElementById('coordCancel').onclick = closeModal;
    on('.check', 'change', (event) => {
      const id = Number(event.currentTarget.value);
      picked = event.currentTarget.checked ? picked.concat([id]) : picked.filter((x) => x !== id);
      draw();
    });
    submitOnce(document.getElementById('coordSave'), 'Назначаю…', async () => {
      try {
        await api('/regions/coordinators', {
          method: 'POST',
          body: { member_id: person.id, region_ids: picked },
        });
        closeModal();
        toast('Куратор назначен');
        startRender(renderRegionsTab);
      } catch (error) { fail(error); }
    });
  };

  modal('Назначить куратора', '<div id="coordBody" class="stack"></div>', draw);
}

function iconTick() {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"></path></svg>';
}

function declOtdelenie(n) {
  const tail = n % 100 >= 11 && n % 100 <= 14 ? 0 : n % 10;
  return n + (tail === 1 ? ' отделение' : (tail >= 2 && tail <= 4 ? ' отделения' : ' отделений'));
}

function regionEditForm(region) {
  modal('Управление регионом · ' + region.name,
    '<div class="field"><label>Название</label><input id="reName" value="' + esc(region.name) + '" /></div>' +
    '<div class="btn-row"><button class="btn" id="reSave">Сохранить</button>' +
    '<button class="btn btn--ghost" id="reClose">Закрыть</button></div>' +
    '<div class="btn-row" style="margin-top:var(--space-16)"><button class="btn btn--danger" id="reDelete">Архивировать регион</button></div>',
    () => {
      document.getElementById('reClose').onclick = closeModal;
      document.getElementById('reSave').onclick = async () => {
        const name = document.getElementById('reName').value.trim();
        if (name.length < 2) { fieldError('reName', 'Введите название'); return; }
        try {
          await api('/regions/' + region.id, { method: 'PATCH', body: { name: name } });
          closeModal();
          toast('Сохранено');
          startRender(renderRegionsTab);
        } catch (error) { fail(error); }
      };
      document.getElementById('reDelete').onclick = () => confirmAction(
        {title:'Архивировать регион?', body:region.name, note:'Регистрация закроется. Регион можно будет восстановить из архива.', confirmLabel:'Архивировать регион'},
        async () => {
          try {
            await api('/regions/' + region.id, { method: 'DELETE' });
            closeModal();
            toast('Регион архивирован');
            startRender(renderRegionsTab);
          } catch (error) { fail(error); }
        });
    });
}

async function renderRegionsTab(gen) {
  const data = await api('/regions');

  // Должность — своей строкой со своим действием. Раньше руководителя можно
  // было только сменить, а просто снять — нет; у координатора всё наоборот:
  // снять из строки можно, а назначить — только отдельной кнопкой внизу
  // экрана, оторванной от того региона, о котором речь.
  const post = (icon, label, name, sub, actions) =>
    '<div class="duty">' +
    '<span class="duty__icon">' + icon + '</span>' +
    '<span class="duty__body">' +
    '<span class="duty__label">' + esc(label) + '</span>' +
    '<span class="duty__name' + (name ? '' : ' duty__name--empty') + '">' + esc(name || 'не назначен') + '</span>' +
    (sub ? '<span class="row__sub">' + esc(sub) + '</span>' : '') +
    '</span>' +
    '<span class="duty__acts">' + actions + '</span></div>';

  const act = (attr, id, label, kind) =>
    '<button type="button" class="duty__act' + (kind === 'drop' ? ' duty__act--drop' : ' duty__act--go') +
    '" ' + attr + '="' + id + '">' + esc(label) + '</button>';

  const activeRegions = data.items.filter((r) => r.is_active !== false);
  const archivedRegions = data.items.filter((r) => r.is_active === false);
  const accessible = new Set((state.me.regions || []).map(region => region.id));
  const rows = activeRegions.map((r) =>
    '<div class="card region" data-region-text="' + esc([r.name,r.leader_name,r.coordinator_name].filter(Boolean).join(' ').toLocaleLowerCase('ru').replace(/ё/g,'е')) + '">' +
    '<div class="region__head">' + (accessible.has(r.id)
      ? '<button type="button" class="region__name region-open" data-open-region="' + r.id + '" aria-label="' + esc('Открыть отделение «' + r.name + '»') + '">' + esc(r.name) + tabIcon('chevron') + '</button>'
      : '<span class="region__name">' + esc(r.name) + '</span>') +
    '</div>' +
    '<div class="region__summary row__sub">' + esc(r.leader_name || 'Руководитель не назначен') +
    (r.coordinator_name ? '<br>Куратор · ' + esc(r.coordinator_name) : '<br>Куратор не назначен') + '</div>' +
    '<details class="region-management"><summary>Управление регионом' + tabIcon('chevron') + '</summary>' +
    post(iconLeader(), 'Руководитель', r.leader_name, null,
      (r.can_assign_leader
        ? (r.leader_name
            ? act('data-drop-leader', r.id, 'Снять', 'drop')
            : act('data-assign-leader', r.id, 'Назначить', 'go'))
        : '')) +

    post(iconCurator(), 'Куратор', r.coordinator_name,
      // Остальные его отделения: снятие затрагивает их все.
      (r.coordinator_other_regions || []).length
        ? 'ведёт ещё: ' + r.coordinator_other_regions.join(', ')
        : null,
      (data.can_assign_coordinator
        ? (r.coordinator_user_id
            ? act('data-drop-coord', r.coordinator_user_id, 'Снять', 'drop')
            : act('data-assign-coord', r.id, 'Назначить', 'go'))
        : '')) +
    (data.can_create_region
      ? '<button type="button" class="duty__act" data-edit-region="' + r.id + '" title="Переименовать или архивировать">' +
        compactAction('Переименовать или архивировать', tabIcon('edit')) + '</button>'
      : '') + '</details></div>').join('');

  const archivedRows = archivedRegions.length
    ? '<div class="section-title">Архив</div>' + archivedRegions.map((r) =>
        '<div class="card region"><div class="region__head">' +
        '<span class="region__name">' + esc(r.name) + '</span>' +
        '<button type="button" class="duty__act duty__act--go" data-restore-region="' + r.id + '">Восстановить</button>' +
        '</div><div class="row__sub">Регистрация закрыта, данные сохранены</div></div>'
      ).join('')
    : '';

  setView(
    (data.can_create_region
      ? '<div class="btn-row management-actions"><button type="button" class="btn" id="regionsCreate">' +
        compactAction('Создать отделение', tabIcon('plus'), 'Создать') + '</button></div>'
      : '') +
    (activeRegions.length > 5 ? '<div class="field management-search">' + tabIcon('search') +
      '<label class="sr-only" for="regionSearch">Найти регион или руководителя</label><input id="regionSearch" type="search" autocomplete="off" placeholder="Регион или имя" /></div>' : '') +
    (rows || '<div class="empty">Активных отделений нет</div>') +
    '<p class="empty" id="regionSearchEmpty" role="status" hidden>Регионы не найдены</p>' + archivedRows
  , gen);

  if (data.can_create_region) document.getElementById('regionsCreate').onclick = () => regionsCreateForm();
  const regionSearch = document.getElementById('regionSearch');
  if (regionSearch) {
    const scope = screenScopeKey();
    regionSearch.value = regionQueries.get(scope) || '';
    bindSearchClear(regionSearch, tabIcon('close'));
    regionSearch.oninput = () => {
      regionQueries.set(scope, regionSearch.value);
      const words = regionSearch.value.toLocaleLowerCase('ru').replace(/ё/g,'е').trim().split(/\s+/).filter(Boolean);
      let found = 0;
      view().querySelectorAll('[data-region-text]').forEach(row => {
        row.hidden = !words.every(word => row.dataset.regionText.includes(word));
        if (!row.hidden) found++;
      });
      document.getElementById('regionSearchEmpty').hidden = Boolean(found);
    };
    regionSearch.oninput();
  }

  on('[data-open-region]', 'click', event => switchCabinet('region:' + event.currentTarget.dataset.openRegion, 'dashboard', true), view());
  on('[data-restore-region]', 'click', (event) => {
    const region = data.items.find((r) => r.id === Number(event.currentTarget.dataset.restoreRegion));
    if (!region) return;
    confirmAction({
      title: 'Восстановить регион?',
      body: 'Отделение «' + region.name + '» снова появится в рабочих списках. Для него будет создана новая ссылка регистрации.',
      confirmLabel: 'Восстановить',
    }, async () => {
      try {
        await api('/regions/' + region.id + '/restore', { method: 'POST' });
        toast('Регион восстановлен');
        startRender(renderRegionsTab);
      } catch (error) { fail(error); }
    });
  });

  on('[data-drop-leader]', 'click', (event) => {
    const region = data.items.find((r) => String(r.id) === event.currentTarget.dataset.dropLeader);
    if (!region) return;
    confirmAction({
      title: 'Снять руководителя?',
      body: region.leader_name + ' — отделение «' + region.name + '» останется без руководителя.',
      confirmLabel: 'Снять',
    }, async () => {
      try {
        await api('/regions/' + region.id + '/leader', { method: 'DELETE' });
        toast('Руководитель снят');
        startRender(renderRegionsTab);
      } catch (error) { fail(error); }
    });
  });

  on('[data-drop-coord]', 'click', (event) => {
    const id = Number(event.currentTarget.dataset.dropCoord);
    const region = data.items.find((r) => r.coordinator_user_id === id);
    if (!region) return;
    const all = [region.name].concat(region.coordinator_other_regions || []);
    confirmAction({
      title: 'Снять куратора?',
      body: region.coordinator_name + ' перестанет вести ' +
        (all.length > 1 ? all.length + ' отделения: ' + all.join(', ') : '«' + region.name + '»') + '.',
      confirmLabel: 'Снять',
    }, async () => {
      try {
        await api('/regions/coordinators/' + id, { method: 'DELETE' });
        toast('Куратор снят');
        startRender(renderRegionsTab);
      } catch (error) { fail(error); }
    });
  });

  on('[data-assign-leader]', 'click', (event) => {
    const regionId = Number(event.currentTarget.dataset.assignLeader);
    personPicker(regionId, async (memberId) => {
      try {
        await api('/regions/' + regionId + '/leader', { method: 'POST', body: { member_id: memberId } });
        toast('Руководитель назначен');
        closeModal();
        startRender(renderRegionsTab);
      } catch (error) { fail(error); }
    });
  });

  on('[data-assign-coord]', 'click', (event) => {
    const regionId = Number(event.currentTarget.dataset.assignCoord);
    coordinatorForm(data.items, regionId);
  });

  on('[data-edit-region]', 'click', (event) => {
    const region = data.items.find((r) => r.id === Number(event.currentTarget.dataset.editRegion));
    if (region) regionEditForm(region);
  });
}

function iconLeader() {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="12" cy="8" r="3.2"></circle><path d="M4.5 20a7.5 7.5 0 0 1 15 0"></path></svg>';
}

function iconCurator() {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M12 3l7 3v6c0 4.4-3 7.8-7 9-4-1.2-7-4.6-7-9V6z"></path></svg>';
}

// --- Заявки -----------------------------------------------------------------

// The reviewer may also edit the same application through Telegram.
// Never post an unchanged value from a potentially older form.
async function renderApplicationsTab(gen) {
  const data = await api('/applications/pending');

  const records = new Map(data.items.map(item => [item.id,item]));
  const card = a => {
    const eduLine = a.graduated_university
      ? 'Окончил ВУЗ'
      : 'Курс ' + (a.course != null ? a.course : '—') + (a.education_level_label ? ' · ' + esc(a.education_level_label) : '');
    return '<article class="card management-application" data-application="' + a.id + '">' +
      '<h2 class="card__title">' + esc(a.full_name) + '</h2>' +
      '<div class="row__sub">' + esc(a.region_name || '—') + ' · ' + esc(a.status_label) + '</div>' +
      '<div class="row__sub">' + esc(a.phone || '—') + ' · ' + dateRu(a.birth_date) + '</div>' +
      (a.contact_note ? '<div class="row__sub">' + esc(a.contact_note) + '</div>' : '') +
      '<div class="row__sub">' + esc(a.university_name || 'ВУЗ не указан') + (a.faculty ? ' · ' + esc(a.faculty) : '') + '</div>' +
      '<div class="row__sub">' + esc(eduLine) + '</div>' +
      (a.workplace ? '<div class="row__sub">' + esc(a.workplace) + '</div>' : '') +
      '<div class="btn-row management-actions">' +
      '<button type="button" class="btn" data-approve="' + a.id + '">' + tabIcon('check') + 'Подтвердить</button>' +
      '<button type="button" class="btn btn--ghost" data-edit-application="' + a.id + '">' + tabIcon('edit') + '<span>Исправить</span></button>' +
      '<button type="button" class="btn btn--danger" data-reject="' + a.id + '">' + tabIcon('close') + '<span>Отклонить</span></button>' +
      '</div></article>';
  };
  setView('<div class="management-application-list" id="pendingApplications">' + data.items.map(card).join('') + '</div>' +
    '<p class="row__sub" id="pendingCount" role="status"></p><button type="button" class="btn btn--ghost" id="pendingMore">Показать ещё</button>', gen);
  const list = document.getElementById('pendingApplications'), more = document.getElementById('pendingMore');
  let offset = data.items.length, cursor = data.next_after, hasMore = data.has_more ?? offset === 50;
  const current = () => gen === viewGen && list.isConnected && state.tab === 'applications';
  const count = document.getElementById('pendingCount');
  function updateCount() {
    count.textContent = records.size || hasMore ? 'Загружено анкет: ' + records.size : 'Анкет на подтверждении нет';
    count.classList.toggle('empty', !records.size && !hasMore);
    count.classList.toggle('sr-only', Boolean(records.size) && !hasMore);
    more.hidden = !hasMore;
  }
  updateCount();
  submitOnce(more, 'Загрузка…', async () => {
    try {
      const page = await api('/applications/pending?limit=50&offset=' + offset + (cursor ? '&after=' + cursor : ''));
      if (!current()) return;
      const fresh = page.items.filter(a => !records.has(a.id));
      fresh.forEach(a => records.set(a.id,a));
      list.insertAdjacentHTML('beforeend',fresh.map(card).join(''));
      offset += page.items.length; cursor = page.next_after;
      hasMore = page.has_more ?? page.items.length === 50;
      updateCount();
    } catch (error) { if (current()) fail(error); }
  });
  list.onclick = event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    const row = button.closest('[data-application]'), id = Number(row.dataset.application);
    if (button.hasAttribute('data-edit-application')) {
      applicationEditForm(records.get(id), updated => {
        if (!current()) return;
        records.set(id,updated); row.outerHTML = card(updated);
      });
      return;
    }
    const approve = button.hasAttribute('data-approve');
    async function review() {
      row.querySelectorAll('button').forEach(el => {el.disabled = true;});
      try {
        await api('/applications/' + id + (approve ? '/approve' : '/reject'), {method:'POST'});
        if (current()) {records.delete(id); row.remove(); offset = Math.max(0,offset - 1); updateCount();}
        toast(approve ? 'Подтверждено' : 'Отклонено');
        await refreshMe();
      } catch (error) { fail(error); }
      finally { row.querySelectorAll('button').forEach(el => {el.disabled = false;}); }
    }
    if (approve) void review();
    else confirmAction({title:'Отклонить анкету?',body:records.get(id).full_name,confirmLabel:'Отклонить анкету'}, review);
  };
}

// Те же поля, что у «Исправить» в боте (handlers/apply.py::_EDIT_FIELDS) —
// ФИО, телефон, дата рождения, факультет, место работы.
function applicationEditForm(application, onSaved) {
  modal('Исправить анкету',
    '<div class="field"><label>ФИО</label><input id="aeName" maxlength="128" value="' + esc(application.full_name) + '" /></div>' +
    '<div class="field"><label>Телефон</label><input id="aePhone" maxlength="32" autocomplete="off" value="' + esc(application.phone || '') + '" /></div>' +
    '<div class="field"><label>Дата рождения</label><input id="aeBirth" placeholder="20.02.2000" inputmode="numeric" value="' + esc(isoToRuDate(application.birth_date)) + '" /></div>' +
    '<div class="field"><label>Факультет</label><input id="aeFaculty" maxlength="255" value="' + esc(application.faculty || '') + '" /></div>' +
    '<div class="field"><label>Место работы</label><input id="aeWorkplace" maxlength="255" value="' + esc(application.workplace || '') + '" /></div>' +
    '<div class="btn-row"><button class="btn" id="aeSave">Сохранить</button>' +
    '<button class="btn btn--ghost" id="aeClose">Отмена</button></div>',
    () => {
      applyPhoneMask(document.getElementById('aePhone'));
      applyDateMask(document.getElementById('aeBirth'));
      document.getElementById('aeClose').onclick = closeModal;
      const originDialog = document.getElementById('modal');
      const save = document.getElementById('aeSave');
      const fields = {full_name:'aeName', phone:'aePhone', birth_date:'aeBirth', faculty:'aeFaculty', workplace:'aeWorkplace'};
      const read = () => Object.fromEntries(Object.entries(fields).map(([field,id]) =>
        [field, originDialog.querySelector('#' + id).value.trim()]));
      const initial = read();
      submitOnce(save, 'Сохраняем…', async () => {
        const values = read();
        const changes = {};
        for (const [field, value] of Object.entries(values)) {
          if (value === initial[field]) continue;
          if (field === 'full_name' && (value.length < 2 || !/\p{L}/u.test(value))) {
            return fieldError('aeName', 'Укажите ФИО буквами');
          }
          if (field === 'phone' && value && !validContactPhone(value)) {
            return fieldError('aePhone', 'Введите действующий номер телефона');
          }
          if (field === 'birth_date' && value && !ruDateToIso(value)) {
            return fieldError('aeBirth', 'Проверьте дату рождения — ДД.ММ.ГГГГ');
          }
          changes[field] = field === 'birth_date' ? ruDateToIso(value) : (value || null);
        }
        if (!Object.keys(changes).length) { closeModal(); return; }
        try {
          const updated = await api('/applications/' + application.id, {
            method: 'PATCH', body: changes,
          });
          if (isCurrentDialog(originDialog)) { closeModal(); toast('Сохранено'); }
          onSaved(updated);
        } catch (error) { if (isCurrentDialog(originDialog)) fail(error, save); }
      });
    });
}

export {
  iconLeader, iconTick, personPicker, renderApplicationsTab,
  renderRegionsTab
};

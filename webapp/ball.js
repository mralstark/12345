(function () {
  'use strict';

  function create({ api, esc, setView, on, modal, toast, fail, confirmAction, refreshMe, openLink }) {
    const filters = { status: 'invited', query: '', region: '', offset: 0 };
    let scope = null;
    let lastGeneration;
    let lastRegion;
    let renderSequence = 0;

    function dateLabel(value) {
      return value ? new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) : '';
    }

    async function materials() {
      const data = await api('/ball/preparation');
      const url = new URL(data.url);
      if (url.origin !== 'https://disk.yandex.ru' || !url.pathname.startsWith('/d/')) {
        throw new Error('Не удалось открыть материалы. Обратитесь к организатору.');
      }
      return '<section class="ball-preparation" aria-label="Подготовка к балу">' +
        '<a class="card ball-materials" href="' + esc(url.href) + '" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" data-ball-materials>' +
        '<div class="ball-materials__body"><h2>Танцы к балу</h2><p>Повторите шаги и фигуры перед репетицией. Видеозаписи собраны в одной папке.</p>' +
        '<span class="ball-materials__action"><span aria-hidden="true">▶</span> Смотреть на Яндекс Диске</span></div>' +
        '<img src="/static/intro-bg-ball.jpg" alt="" width="120" height="160" class="ball-materials__image"></a></section>';
    }

    function wireMaterials() {
      const link = document.querySelector('[data-ball-materials]');
      if (!link || !openLink) return;
      link.onclick = event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        try { openLink(link.href); event.preventDefault(); } catch (error) { /* Native anchor is the fallback. */ }
      };
    }

    async function change(person, invited) {
      try {
        await api('/ball/admin/participants/' + person.user_id, { method: 'PUT', body: { invited, revision: person.revision } });
        toast(invited ? 'Приглашение оформлено. Подготовка открыта участнику' : 'Приглашение отозвано. Доступ к разделу закрыт');
        await refreshMe();
        await renderManagement(lastGeneration, lastRegion);
      } catch (error) {
        fail(error);
        if (error.status === 409) await renderManagement(lastGeneration, lastRegion);
      }
    }

    function confirmInvitation(person) {
      const invited = !person.invited;
      confirmAction({
        title: invited ? 'Пригласить на бал?' : 'Отозвать приглашение?',
        body: person.full_name + ' · ' + person.region_name,
        note: invited ? 'В Академии участника появится закрытая подготовка к балу.' : 'Подготовка к балу будет скрыта из кабинета участника.',
        confirmLabel: invited ? 'Пригласить' : 'Отозвать приглашение',
      }, () => change(person, invited));
    }

    async function showHistory(person, offset = 0) {
      const data = await api('/ball/admin/participants/' + person.user_id + '/history?offset=' + offset);
      modal('История приглашений', '<p>' + esc(person.full_name) + '</p><div class="ball-history">' +
        (data.items.map(item => '<article><p>' + (item.action === 'invited' ? 'Приглашение оформлено' : 'Приглашение отозвано') +
          '</p><p class="row__sub">' + esc(item.actor) + '</p><time>' + esc(dateLabel(item.at)) + '</time></article>').join('') || '<p class="row__sub">История пока пуста</p>') +
        '</div><div class="btn-row">' + (offset ? '<button class="btn btn--ghost" id="ballHistoryPrev">Новее</button>' : '') +
        (data.has_more ? '<button class="btn btn--ghost" id="ballHistoryNext">Ранее</button>' : '') + '</div>', () => {
          on('#ballHistoryPrev', 'click', () => showHistory(person, Math.max(0, offset - 50)));
          on('#ballHistoryNext', 'click', () => showHistory(person, offset + 50));
        });
    }

    async function renderManagement(generation, regionId) {
      const sequence = ++renderSequence;
      const key = regionId || 'all';
      if (key !== scope) {
        scope = key;
        Object.assign(filters, { region: regionId ? String(regionId) : '', query: '', offset: 0, status: 'invited' });
      }
      lastGeneration = generation;
      lastRegion = regionId;
      const params = new URLSearchParams({ status: filters.status, q: filters.query, offset: String(filters.offset) });
      if (filters.region) params.set('region_id', filters.region);
      const data = await api('/ball/admin?' + params);
      if (sequence !== renderSequence) return;
      if (filters.offset && !data.items.length) {
        filters.offset = Math.max(0, Math.floor(Math.max(0, data.total - 1) / 50) * 50);
        return renderManagement(generation, regionId);
      }
      const people = new Map(data.items.map(person => [String(person.user_id), person]));
      const regionFilter = !regionId && data.regions.length > 1
        ? '<div class="field ball-filters__region"><label for="ballRegion">Регион</label><select id="ballRegion"><option value="">Все доступные регионы</option>' +
          data.regions.map(region => '<option value="' + region.id + '"' + (String(region.id) === filters.region ? ' selected' : '') + '>' + esc(region.name) + '</option>').join('') + '</select></div>' : '';
      const rows = data.items.map(person => '<article class="ball-person"><div class="ball-person__identity"><h2>' + esc(person.full_name) + '</h2>' +
        '<p class="row__sub">' + esc(person.region_name) + ' · ' + esc(person.status_label) + '</p>' +
        (person.invited ? '<p class="ball-person__state">Приглашён' + (person.invited_at ? ' ' + esc(dateLabel(person.invited_at)) : '') + '</p>' : '') + '</div>' +
        '<div class="ball-person__actions"><button class="btn btn--small' + (person.invited ? ' btn--ghost' : '') + '" data-ball-change="' + person.user_id + '">' +
        (person.invited ? 'Отозвать приглашение' : 'Пригласить') + '</button>' +
        (person.revision ? '<button class="btn btn--small btn--ghost" data-ball-history="' + person.user_id + '">История</button>' : '') + '</div></article>').join('');
      let empty;
      if (filters.query) empty = '<div class="ball-empty"><h2>Никого не нашли</h2><p>Попробуйте другое имя или выберите другой регион.</p></div>';
      else if (filters.status === 'invited') empty = '<div class="ball-empty"><h2>Приглашённых пока нет</h2><p>Выберите участника, чтобы открыть ему подготовку к балу.</p><button class="btn" id="ballFirstInvite">Пригласить участников</button></div>';
      else empty = '<div class="ball-empty"><h2>Список пуст</h2><p>Здесь отображаются действующие участники доступных регионов с личными кабинетами.</p></div>';
      setView('<div class="ball-management"><p class="ball-management__intro">Приглашение открывает материалы в Академии участника. Отзыв закрывает доступ к разделу.</p>' +
        '<form class="ball-filters" id="ballSearchForm">' + regionFilter + '<div class="field"><label for="ballSearch">Поиск по имени</label>' +
        '<input id="ballSearch" type="search" maxlength="128" value="' + esc(filters.query) + '" placeholder="Имя или фамилия" autocomplete="off"></div><button class="btn btn--ghost" type="submit">Найти</button></form>' +
        '<div class="chips ball-filters__tabs"><button class="chip' + (filters.status === 'invited' ? ' chip--active' : '') + '" data-ball-filter="invited" aria-pressed="' + (filters.status === 'invited') + '">Приглашённые (' + data.counts.invited + ')</button>' +
        '<button class="chip' + (filters.status === 'available' ? ' chip--active' : '') + '" data-ball-filter="available" aria-pressed="' + (filters.status === 'available') + '">Пригласить (' + data.counts.available + ')</button></div>' +
        '<section class="card ball-roster" aria-label="Список участников">' + (rows || empty) + '</section>' +
        '<div class="btn-row">' + (filters.offset ? '<button class="btn btn--ghost" id="ballPrev">Назад</button>' : '') +
        (data.has_more ? '<button class="btn btn--ghost" id="ballNext">Далее</button>' : '') + '</div></div>', generation);
      on('[data-ball-filter]', 'click', event => { filters.status = event.currentTarget.dataset.ballFilter; filters.offset = 0; return renderManagement(generation, regionId); });
      on('#ballFirstInvite', 'click', () => { filters.status = 'available'; filters.offset = 0; return renderManagement(generation, regionId); });
      document.getElementById('ballSearchForm').onsubmit = event => {
        event.preventDefault(); filters.query = document.getElementById('ballSearch').value.trim(); filters.offset = 0;
        renderManagement(generation, regionId).catch(fail);
      };
      on('#ballRegion', 'change', event => { filters.region = event.currentTarget.value; filters.offset = 0; return renderManagement(generation, regionId); });
      on('#ballPrev', 'click', () => { filters.offset = Math.max(0, filters.offset - 50); return renderManagement(generation, regionId); });
      on('#ballNext', 'click', () => { filters.offset += 50; return renderManagement(generation, regionId); });
      on('[data-ball-change]', 'click', event => confirmInvitation(people.get(event.currentTarget.dataset.ballChange)));
      on('[data-ball-history]', 'click', event => showHistory(people.get(event.currentTarget.dataset.ballHistory)));
    }

    return { materials, wireMaterials, renderManagement };
  }

  window.BratstvoBall = { create };
})();

import {
  enterMessenger, messengerOwner, renderTab, renderTabs, state,
  tabIcon
} from "../app.js";
import {
  api
} from "../core/http.js";
import {
  esc, fail,
  toast
} from "../ui/format.js";
import {
  motionPreference, on, requestNavigation, setView,
  startRender
} from "../core/navigation.js";
import {
  closeModal, confirmAction, isUiCheckpointCurrent, modal, pendingUiCheckpoint,
  pushBackLayer
} from "../ui/dialogs.js";
import {
  iconTick,
  personPicker
} from "./regions.js";
import {
  profileHeadHtml, rowsHtml,
  section
} from "./profile.js";
import {
  avatarHtml,
  backFromPerson
} from "./feed.js";


// --- Федеральное бюро ------------------------------------------------------
// Один экран на всех: смотрят все, кроме корпорантов, а правят федеральный
// координатор и админ — им же на этом экране показываются кнопки. Заводить
// ради правки отдельный экран незачем.

async function renderBureau(gen) {
  const data = await api('/bureau');
  const items = data.items || [];

  const rows = items.length
    ? items.map((item) =>
        '<div class="row">' +
        avatarHtml(item.avatar, item.name) +
        '<div class="row__main" style="margin-left:var(--space-12)">' +
        '<span class="bureau__name">' + esc(item.name) + '</span>' +
        '<div class="row__sub">' + esc(item.title) +
        (item.regions && item.regions.length ? ' · ' + esc(item.regions.join(', ')) : ' · федеральные проекты') + '</div></div>' +
        (data.can_edit
          ? '<span class="bureau__acts">' +
            '<button type="button" class="bureau__act" data-edit="' + item.id + '">Должность</button>' +
            '<button type="button" class="bureau__act bureau__actions-trigger" aria-label="Другие действия: ' + esc(item.name) + '" data-bureau-actions="' + item.id + '">⋯</button></span>'
          : '') +
        '</div>').join('')
    : '<div class="empty">В бюро пока никого нет</div>';

  setView(
    '<div class="card" style="padding:0 var(--space-12)">' + rows + '</div>' +
    (data.can_edit
      ? '<div class="btn-row"><button class="btn btn--block" id="bureauAdd">Добавить человека</button></div>'
      : '')
  , gen);

  const add = document.getElementById('bureauAdd');
  if (add) add.onclick = () => personPicker(null, (memberId) => {
    closeModal();
    bureauTitleForm(null, '', memberId, [], data.regions || []);
  }, false);

  on('[data-edit]', 'click', (event) => {
    const item = items.find((i) => String(i.id) === event.currentTarget.dataset.edit);
    if (item) bureauTitleForm(item.id, item.title, null, item.region_ids || [], data.regions || []);
  });

  on('[data-bureau-actions]', 'click', event => {
    const item = items.find(i => String(i.id) === event.currentTarget.dataset.bureauActions);
    if (!item) return;
    modal(item.name, '<button type="button" class="btn btn--ghost btn--block" data-bureau-remove>Убрать из бюро</button>', root => {
      root.querySelector('[data-bureau-remove]').onclick = () => confirmAction({title:'Убрать из бюро?', body:item.name, confirmLabel:'Убрать'}, async () => {
        const checkpoint = pendingUiCheckpoint();
        try {
          await api('/bureau/' + item.id, { method: 'DELETE' });
          toast('Убран из бюро');
          if (isUiCheckpointCurrent(checkpoint)) startRender(renderBureau);
        } catch (error) { fail(error); }
      });
    });
  });
}

// Одна форма и на добавление, и на смену должности: поля те же, отличается
// только куда отправить.
function bureauTitleForm(rowId, title, memberId, selectedRegionIds, regions) {
  const selected = new Set(selectedRegionIds || []);
  modal(rowId ? 'Должность в бюро' : 'Новый человек в бюро',
    '<div class="field"><label>Должность</label>' +
    '<input id="bTitle" value="' + esc(title || '') + '" placeholder="Координатор федеральных проектов" /></div>' +
    '<div class="field"><label>Регионы в ведении</label>' +
    '<div class="row__sub">Можно выбрать несколько. Без выбора человек ведёт федеральные проекты.</div>' +
    '<div class="card card--rows">' + regions.map((r) =>
      '<label class="row row--pick' + (selected.has(r.id) ? ' row--pick-on' : '') + '">' +
      '<input type="checkbox" class="check" value="' + r.id + '"' + (selected.has(r.id) ? ' checked' : '') + ' />' +
      '<span class="pick__box">' + iconTick() + '</span><span class="row__main"><span class="row__title">' + esc(r.name) + '</span></span></label>'
    ).join('') + '</div></div>' +
    '<div class="btn-row"><button class="btn" id="bSave">Сохранить</button>' +
    '<button class="btn btn--ghost" id="bCancel">Отмена</button></div>',
    () => {
      document.getElementById('bCancel').onclick = closeModal;
      document.getElementById('bSave').onclick = async () => {
        const value = document.getElementById('bTitle').value.trim();
        if (value.length < 2) { toast('Укажите должность'); return; }
        const regionIds = Array.from(document.querySelectorAll('#modal .check:checked')).map((x) => Number(x.value));
        try {
          if (rowId) {
            await api('/bureau/' + rowId, { method: 'PATCH', body: { title: value, region_ids: regionIds } });
          } else {
            await api('/bureau', { method: 'POST', body: { member_id: memberId, title: value, region_ids: regionIds } });
          }
          closeModal();
          toast('Сохранено');
          startRender(renderBureau);
        } catch (error) { fail(error); }
      };
    });
}

async function renderPersonPage(gen) {
  const data = await api('/profile/' + state.personId);

  // Написать можно всем и всегда — кнопка ни от какой настройки не зависит.
  // Единственное, что ей нужно, — ник, по которому открыть переписку. У тех,
  // кого руководитель завёл через «Состав», ника может не быть: тогда кнопка
  // не притворяется рабочей, а честно говорит почему.
  const write = data.telegram
    ? '<a class="btn btn--block" href="https://t.me/' +
      encodeURIComponent(String(data.telegram).replace(/^@/, '')) +
      '" target="_blank" rel="noopener">' + iconSend() + 'Написать в Телеграм</a>'
    : '<div class="btn btn--block btn--off">' + iconSend() + 'Телеграм не указан</div>';

  setView(
    '<button type="button" class="back-link" id="personBack">' +
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"></path></svg>' +
    '<span>Назад</span></button>' +
    profileHeadHtml(data, data.name) +
    (data.is_me
      ? '<div class="btn-row"><button class="btn btn--block" id="personEdit">Редактировать</button></div>'
      : '<div class="btn-row">' + (messengerOwner ? '<button class="btn" type="button" id="personMessage">Написать в кабинете</button>' : '') + write + '</div>') +
    '<div id="profileTabBody" class="ptab-body"></div>'
  , gen);

  document.getElementById('profileTabBody').innerHTML = personAboutHtml(data);

  document.getElementById('personBack').onclick = backFromPerson;
  const message = document.getElementById('personMessage');
  if (message) message.onclick = () => enterMessenger({kind:'direct',user_id:state.personId});
  const edit = document.getElementById('personEdit');
  if (edit) edit.onclick = () => {
    requestNavigation(() => {
    state.profileEdit = true;
    state.tab = 'profile';
    state.personId = null;
    renderTabs();
    renderTab();
    });
  };
}

function personAboutHtml(data) {
  // Скрытого телефона тут нет вовсе: не строка «скрыто», а её отсутствие —
  // скрытое не должно себя выдавать.
  const contacts =
    (data.telegram
      ? '<div class="row"><div class="row__main"><div class="row__title">Телеграм</div></div>' +
        '<div class="row__side">' + esc(data.telegram) + '</div></div>'
      : '') +
    (data.phone
      ? '<div class="row"><div class="row__main"><div class="row__title">Телефон</div></div>' +
        '<div class="row__side">' + esc(data.phone) + '</div></div>'
      : '');

  const html =
    (data.education && data.education.length
      ? section('Учёба', '<div class="card card--rows">' + rowsHtml(data.education) + '</div>')
      : '') +
    (contacts ? section('Контакты', '<div class="card card--rows">' + contacts + '</div>') : '');

  return html || '<div class="empty">Человек о себе пока ничего не рассказал</div>';
}

function iconSend() {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="btn__icon"><path d="M21 4L3 11l6 2 2 6z"></path><path d="M21 4l-10 9"></path></svg>';
}

// Полноэкранный просмотр с листанием: свайп пальцем, стрелки с клавиатуры и
// Escape на закрытие. Лента — один ряд с translateX, как в Telegram, чтобы
// соседний кадр «выезжал» вместе с пальцем, а не появлялся рывком.
function photoViewer(photos, startIndex, opener = document.activeElement) {
  if (!photos || !photos.length || document.querySelector('.viewer')) return;
  let index = Math.min(Math.max(startIndex || 0, 0), photos.length - 1);

  const root = document.createElement('dialog');
  root.className = 'viewer';
  root.setAttribute('aria-label', 'Фотографии');
  root.setAttribute('aria-modal', 'true');
  root.innerHTML =
    '<div class="viewer__bar">' +
    '<div class="viewer__pages">' +
    (photos.length > 1 ? '<button type="button" class="btn-icon viewer__prev" aria-label="Предыдущее фото">' + tabIcon('chevron') + '</button>' : '') +
    '<span class="viewer__counter" role="status" aria-atomic="true"></span>' +
    (photos.length > 1 ? '<button type="button" class="btn-icon viewer__next" aria-label="Следующее фото">' + tabIcon('chevron') + '</button>' : '') + '</div>' +
    '<button type="button" class="viewer__close" aria-label="Закрыть">' + tabIcon('close') + '</button></div>' +
    '<div class="viewer__track">' +
    photos.map((photo, i) => '<div class="viewer__slide"><img src="' + esc(photo.url) + '" alt="' + esc(photo.description || ('Фото ' + (i + 1) + ' из ' + photos.length)) + '"></div>').join('') +
    '</div><p class="viewer__description" aria-hidden="true" hidden></p>';
  document.body.appendChild(root);
  document.body.classList.add('viewer-open');

  const track = root.querySelector('.viewer__track');
  const counter = root.querySelector('.viewer__counter');
  const previous = root.querySelector('.viewer__prev'), next = root.querySelector('.viewer__next');
  const dismiss = root.querySelector('.viewer__close');
  const fallbackBackground = [];
  if (typeof root.showModal === 'function') root.showModal();
  else {
    root.setAttribute('open', '');
    root.setAttribute('role', 'dialog');
    for (const node of document.querySelectorAll('#impersonationBanner, #view, #tabs, #modalRoot, .article-overlay')) {
      fallbackBackground.push([node,node.inert]);
      node.inert = true;
    }
  }
  const releaseBack = pushBackLayer(close);
  dismiss.focus({preventScroll:true});
  let displayedIndex = -1;

  function draw(offset, animate) {
    track.style.transition = animate && !motionPreference.matches ? 'transform var(--motion-slide) var(--system-ease)' : 'none';
    track.style.transform = 'translateX(calc(' + (-index * 100) + '% + ' + (offset || 0) + 'px))';
    if (displayedIndex === index) return;
    if (displayedIndex < 0) Array.from(track.children).forEach(slide => slide.setAttribute('aria-hidden','true'));
    else track.children[displayedIndex].setAttribute('aria-hidden','true');
    displayedIndex = index;
    track.children[index].removeAttribute('aria-hidden');
    counter.textContent = (index + 1) + ' / ' + photos.length;
    const description = root.querySelector('.viewer__description');
    description.textContent = photos[index].description || ''; description.hidden = !description.textContent;
    if (previous) previous.setAttribute('aria-disabled', String(index === 0));
    if (next) next.setAttribute('aria-disabled', String(index === photos.length - 1));
  }
  function go(step) {
    index = Math.min(Math.max(index + step, 0), photos.length - 1);
    draw(0, true);
  }
  function close() {
    if (!root.isConnected) return;
    if (typeof root.close === 'function' && root.open) root.close();
    document.body.classList.remove('viewer-open');
    root.remove();
    for (const [node, inert] of fallbackBackground) if (node.isConnected) node.inert = inert;
    releaseBack();
    if (opener && opener.isConnected && !opener.closest('[inert]')) opener.focus({preventScroll:true});
  }
  function onKey(event) {
    if (event.key === 'Tab') {
      const first = previous || dismiss;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); dismiss.focus(); }
      else if (!event.shiftKey && document.activeElement === dismiss) { event.preventDefault(); first.focus(); }
      return;
    }
    if (!['Escape','ArrowRight','ArrowLeft'].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === 'Escape') close(); else go(event.key === 'ArrowRight' ? 1 : -1);
  }

  let startX = null;
  track.addEventListener('touchstart', (event) => {
    startX = event.touches.length === 1 && (!window.visualViewport || window.visualViewport.scale <= 1.01)
      ? event.touches[0].clientX : null;
    if (startX === null) draw(0, false);
  }, { passive: true });
  track.addEventListener('touchmove', (event) => {
    if (startX === null) return;
    draw(event.touches[0].clientX - startX, false);
  }, { passive: true });
  track.addEventListener('touchend', (event) => {
    if (startX === null) return;
    const delta = event.changedTouches[0].clientX - startX;
    startX = null;
    // Порог примерно в четверть экрана — иначе случайное касание листает.
    if (Math.abs(delta) > root.clientWidth / 4) go(delta < 0 ? 1 : -1);
    else draw(0, true);
  });

  track.addEventListener('touchcancel', () => { startX = null; draw(0, true); }, {passive:true});
  if (previous) previous.onclick = () => go(-1);
  if (next) next.onclick = () => go(1);
  dismiss.onclick = close;
  root.addEventListener('cancel', event => { event.preventDefault(); close(); });
  root.addEventListener('click', (event) => { if (event.target === root) close(); });
  root.addEventListener('keydown', onKey);
  draw(0, false);
}

const newsDrafts = new Map();

export {
  newsDrafts, photoViewer, renderBureau,
  renderPersonPage
};

import {
  THEME_KEY, applyTheme, setThemeChoice,
  themeChoice
} from "../platform/bridge.js";
import { feedback, preferenceRows, wirePreferences } from "../platform/experience.js";
import { openReminders } from './notifications.js';
import {
  hasManagement, isCorporant, loginSettings, logoutBrowser, state, tabIcon, usesBrowserSession
} from "../app.js";
import {
  api,
  universityNameProblem
} from "../core/http.js";
import {
  applyDateMask, applyPhoneMask, birthDateProblem, esc, fail, fieldError, isoToRuDate,
  ruDateToIso,
  toast
} from "../ui/format.js";
import {
  STALE_RENDER, on, setView, startRender,
  viewGen
} from "../core/navigation.js";
import {
  confirmAction,
  modal
} from "../ui/dialogs.js";


// --- Личный кабинет ---------------------------------------------------------

// Профиль — экран просмотра: правка открывается кнопкой, а не висит
// формой всё время. Герб рядом с именем носит только член Братства —
// это знак посвящения; руководство обозначается отдельной строкой.
function memberBadgeHtml(isMember) {
  if (!isMember) return '';
  return '<img class="badge-member" src="/static/badge-member.webp" alt="Член Братства" title="Член Братства">';
}

function roleLineHtml(roleTitle) {
  if (!roleTitle) return '';
  return '<div class="role-line">' +
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 4.4-3 7.8-7 9-4-1.2-7-4.6-7-9V6z"></path></svg>' +
    '<span>' + esc(roleTitle) + '</span></div>';
}

// Бюро — отдельной строкой, а не вместо должности: человек бывает и
// руководителем отделения, и куратором в бюро одновременно. Значок другой,
// чтобы два золотых ряда не сливались в один.
function bureauLineHtml(title) {
  if (!title) return '';
  return '<div class="role-line">' +
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6L7.1 18.2l.9-5.5-4-3.9L9.6 8z"></path></svg>' +
    '<span>Федеральное бюро · ' + esc(title) + '</span></div>';
}

function shortName(fullName) {
  const parts = (fullName || '').trim().split(/\s+/);
  return parts.slice(0, 2).join(' ');
}

function profileAvatar(url, name, large = false) {
  const classes = large ? 'avatar avatar--lg' : 'avatar';
  if (url) return '<img class="' + classes + '" src="' + esc(url) + '" alt="">';
  const initials = shortName(name).split(' ').map(part => Array.from(part)[0]).join('').toLocaleUpperCase('ru');
  return '<span class="' + classes + ' avatar--letter">' + esc(initials || '?') + '</span>';
}

function profileHeadHtml(data, name, editablePhoto = false) {
  const avatar = profileAvatar(data.avatar, name, true);
  return '<div class="profile-top">' +
    (editablePhoto ? '<button type="button" class="profile-avatar" id="pEditPhoto" aria-haspopup="dialog"><span class="sr-only">Изменить фото профиля </span>' +
      '<span id="pPhotoPreview">' + avatar + '</span><span class="profile-avatar__edit">' + tabIcon('edit') + '</span></button>' : avatar) +
    '<div class="profile-top__main">' +
    '<div class="profile-top__name"><h1 class="pf-name">' + esc(name) + '</h1>' +
    memberBadgeHtml(data.is_member) + '</div>' +
    roleLineHtml(data.role_title) +
    bureauLineHtml(data.bureau_title) +
    '<div class="row__sub">' + esc(data.region_name || data.region || '') +
    (data.cell_name || data.cell ? ' · ' + esc(data.cell_name || data.cell) : '') + '</div>' +
    '</div></div>';
}

async function renderProfile(gen) {
  const linked = state.me.has_personal_cabinet !== false;
  if (linked && state.profileEdit) return renderProfileForm(gen);
  const profile = linked ? await api('/profile/me') : {full_name:state.me.full_name, region_name:state.me.role_label};
  if (gen !== viewGen) throw STALE_RENDER;
  // The personal header has the same layout for all members. Keep professional
  // details in the information section and leave public profiles unchanged.
  const head = isCorporant() ? profile : {...profile, role_title:null, bureau_title:null};

  setView(
    '<div class="profile-identity">' + profileHeadHtml(head, shortName(profile.full_name), linked) +
      (linked ? '<div class="profile-actions">' +
      '<button class="btn" id="pEdit" type="button" aria-label="Изменить профиль">' + tabIcon('edit') + 'Изменить</button>' +
      (state.me?.can_set_reminders
        ? '<button class="btn btn--ghost" id="profileReminders" type="button" aria-haspopup="dialog">' +
          tabIcon('bell') + 'Напоминания</button>' : '') +
      '</div>' : '') + '</div>' +
    '<div id="profileTabBody" class="ptab-body profile-details">' + myAboutHtml(profile, linked) + '</div>'
  , gen);

  if (linked) document.getElementById('pEditPhoto').onclick = () => openProfilePhoto(profile, gen);
  const loginSettingsButton = document.getElementById('profileLoginSettings');
  if (loginSettingsButton) loginSettingsButton.onclick = () => loginSettings().catch(fail);
  const logout = document.getElementById('profileLogout');
  if (logout) logout.onclick = logoutBrowser;

  function edit(fieldId) {
    state.profileEdit = true;
    startRender(generation => renderProfileForm(generation, fieldId));
  }
  if (linked) document.getElementById('pEdit').onclick = () => edit();
  const body = document.getElementById('profileTabBody');
  wirePreferences(body);
  const reminders = document.getElementById('profileReminders');
  if (reminders) reminders.onclick = openReminders;
  body.querySelectorAll('[data-edit-contact]').forEach(button => {
    button.onclick = () => edit(button.dataset.editContact);
  });
  const themes = body.querySelectorAll('[data-appearance]');
  themes.forEach(button => {
    button.onclick = () => {
      setThemeChoice(button.dataset.appearance);
      try { localStorage.setItem(THEME_KEY, themeChoice); } catch (_) {}
      applyTheme();
      for (const option of themes) {
        const selected = option === button;
        option.classList.toggle('chip--active', selected);
        option.setAttribute('aria-pressed', String(selected));
      }
    };
  });
}

function contactRow(label, field, value) {
  const id = field === 'pTelegram' && !value ? ' id="pAskTelegram"' : '';
  return '<button type="button" class="profile-setting"' + id + ' data-edit-contact="' + field + '">' +
    '<span class="profile-contact">' + label +
    (value ? '<span>' + esc(value) + '</span>' : '<span class="profile-contact__add">Добавить</span>') +
    '</span>' + tabIcon('chevron') + '</button>';
}

function myAboutHtml(profile, linked) {
  const appearance = [['light', 'Светлая'], ['dark', 'Тёмная'], ['system', 'Авто']].map(([value, name]) =>
    '<button type="button" class="chip' + (themeChoice === value ? ' chip--active' : '') +
    '" data-appearance="' + value + '" aria-pressed="' + (themeChoice === value) + '">' + name +
    (value === 'system' ? '<span class="sr-only">, как в системе</span>' : '') + '</button>').join('');
  const affiliations = isCorporant() ? '' : roleLineHtml(profile.role_title) + bureauLineHtml(profile.bureau_title);
  return (linked ? section('Контакты', '<div class="card card--rows">' +
    contactRow('Telegram', 'pTelegram', profile.telegram_username) +
    contactRow('Телефон', 'pPhone', profile.phone) +
    '</div><div class="card__note">' + (profile.show_phone
      ? 'В карточке участникам видны Telegram и номер.'
      : 'Участникам виден Telegram. Номер доступен руководству.') + '</div>') : '') +
    (affiliations ? section('В Братстве', '<div class="card profile-affiliations">' + affiliations + '</div>') : '') +
    (profile.education?.length ? section('Учёба', '<div class="card card--rows">' + rowsHtml(profile.education) + '</div>') : '') +
    section('Оформление', '<div class="chips profile-theme" id="profileAppearance" data-glass-segments="appearance" ' +
      'role="group" aria-label="Тема оформления">' + appearance + '</div>' + preferenceRows()) +
    (linked ? '<button type="button" class="profile-setting profile-login" data-section-go="shop">' +
      tabIcon('shop') + '<span>Магазин</span>' + tabIcon('chevron') + '</button>' : '') +
    (state.authOptions?.vk || state.authOptions?.vk_mini
      ? '<button type="button" class="profile-setting profile-login" id="profileLoginSettings" aria-haspopup="dialog">' +
        tabIcon('key') + '<span>Способы входа</span>' + tabIcon('chevron') + '</button>' : '') +
    (usesBrowserSession() && hasManagement()
      ? '<button type="button" class="profile-setting profile-login" id="profileLogout">' +
        tabIcon('logout') + '<span>Выйти</span>' + tabIcon('chevron') + '</button>' : '');
}

function section(title, html) {
  return '<section class="psection"><h2 class="section-title">' + esc(title) + '</h2>' + html + '</section>';
}

function rowsHtml(rows) {
  return rows.map((row) =>
    '<div class="row"><div class="row__main"><div class="row__title">' + esc(row.label) + '</div></div>' +
    '<div class="row__side">' + esc(row.value) + '</div></div>').join('');
}

function openProfilePhoto(profile, gen) {
  modal('Фото профиля',
    '<div class="avatar-edit">' +
    '<span id="pAvatarPreview">' + profileAvatar(profile.avatar, profile.full_name) + '</span>' +
    '<div class="btn-row">' +
    '<button class="btn btn--small" id="pAvatarPick">Сменить фото</button>' +
    '<button class="btn btn--small btn--ghost" id="pAvatarDrop"' + (profile.avatar ? '' : ' hidden') + '>Убрать</button>' +
    '</div>' +
    '<input type="file" id="pAvatarFile" accept="image/*" hidden />' +
    '</div>' +
    '<div role="status" id="pAvatarStatus" class="field-hint"></div>' +
    '<button class="btn btn--ghost btn--small" id="pAvatarRetry" hidden>Повторить</button>',
    () => wireProfilePhoto(profile, gen));
}

let profileDraft = null;
const profileDraftKey = 'academist.profile.tab';
function rememberProfileDraft(draft) {
  try {
    if (!draft || !Object.keys(draft.values).length) sessionStorage.removeItem(profileDraftKey);
    else sessionStorage.setItem(profileDraftKey, JSON.stringify({
      owner:draft.owner, memberId:draft.memberId, values:draft.values, expected:draft.expected,
      university:draft.university, until:Date.now()+30*60*1000,
    }));
  } catch (_) { /* The in-memory draft also works when storage is disabled. */ }
}
const profileColumns = {
  pPhone:['phone','show_phone'], pShowPhone:['phone','show_phone'], pTelegram:['telegram_username'], pBirth:['birth_date'],
  pUniversityInput:['university_id','region_id'], pFaculty:['faculty'],
  pCourse:['course','graduated_university','education_level'], pEducationLevel:['education_level','graduated_university'],
  pWorkplace:['workplace'],
};
const profileFields = Object.keys(profileColumns);
async function renderProfileForm(gen, focusField) {
  const profile = await api('/profile/me');
  const owner = state.me.id;
  if (gen !== viewGen) throw STALE_RENDER;
  if (!profileDraft || profileDraft.owner !== owner || profileDraft.memberId !== profile.id) {
    profileDraft = {owner, memberId:profile.id, values:{}, expected:{}, university:profile.university_id, saving:false};
    try {
      const saved = JSON.parse(sessionStorage.getItem(profileDraftKey));
      if (saved?.owner === owner && (saved.memberId === undefined || saved.memberId === profile.id) && saved.until > Date.now() && saved.values) {
        for (const id of profileFields) if (typeof saved.values[id] === 'string') {
          profileDraft.values[id] = saved.values[id];
          if (saved.expected?.[id]) profileDraft.expected[id] = saved.expected[id];
        }
        profileDraft.university = Number.isSafeInteger(saved.university) ? saved.university : null;
      } else if (saved) rememberProfileDraft(null);
    } catch (_) {}
  }
  const draft = profileDraft;
  setView(
    '<div class="card profile-form">' +
    '<header class="screen-heading btn-row profile-edit-tools">' +
      '<button class="btn btn--ghost" type="button" id="pCancel" aria-label="Отмена" title="Отмена">' + tabIcon('close') + '</button>' +
      '<h1>Профиль</h1>' +
      '<button class="btn" type="button" id="pSave" aria-label="Сохранить" title="Сохранить">' + tabIcon('check') + '</button>' +
    '</header>' +
    '<div class="field"><label>Телефон</label><input id="pPhone" type="tel" autocomplete="tel" value="' + esc(profile.phone || '') + '" /></div>' +
    '<div class="field"><label for="pShowPhone">Кому виден номер</label>' +
      '<select id="pShowPhone"><option value="private">Руководству</option>' +
      '<option value="shared"' + (profile.show_phone ? ' selected' : '') + '>Также участникам</option></select></div>' +
    '<div class="field"><label for="pTelegram">Telegram</label><input id="pTelegram" aria-describedby="pTelegramHelp" autocapitalize="none" spellcheck="false" placeholder="@username" value="' + esc(profile.telegram_username || '') + '" />' +
      '<span id="pTelegramHelp" class="field-hint">Имя пользователя видно в карточке участника.</span></div>' +
    // Ручной ввод, а не календарь: нативное поле с датой рисуется системным
    // шрифтом, со своей кнопкой и своей минимальной шириной — на телефоне оно
    // вылезало за край карточки. Во всём остальном приложении дату вводят
    // так же (см. applyDateMask).
    '<div class="field"><label>Дата рождения</label><input id="pBirth" placeholder="20.02.2000" inputmode="numeric" value="' + esc(isoToRuDate(profile.birth_date)) + '" /></div>' +
    '<div class="field"><label>Вуз</label><input id="pUniversityInput" placeholder="Начните вводить название" autocomplete="off" value="' +
      esc(profile.university_name || '') + '" />' +
      '<div id="pUniversitySuggestions" class="chips" style="margin-top:var(--space-8)"></div></div>' +
    '<div class="field"><label>Факультет</label><input id="pFaculty" value="' + esc(profile.faculty || '') + '" /></div>' +
    '<div class="field"><label>Курс</label><select id="pCourse">' +
    '<option value="">—</option>' +
    [1, 2, 3, 4, 5, 6].map((n) => '<option value="' + n + '"' + (profile.course === n ? ' selected' : '') + '>' + n + '</option>').join('') +
    '<option value="graduated"' + (profile.graduated_university ? ' selected' : '') + '>Окончил</option>' +
    '</select></div>' +
    '<div class="field" id="pEducationLevelField"' + (profile.graduated_university ? ' hidden' : '') + '><label>Уровень обучения</label><select id="pEducationLevel">' +
    '<option value="">—</option>' +
    ['bachelor:Бакалавриат', 'master:Магистратура', 'postgraduate:Аспирантура', 'residency:Ординатура'].map((pair) => {
      const [value, label] = pair.split(':');
      return '<option value="' + value + '"' + (profile.education_level === value ? ' selected' : '') + '>' + label + '</option>';
    }).join('') +
    '</select></div>' +
    '<div class="field"><label>Место работы</label><input id="pWorkplace" value="' + esc(profile.workplace || '') + '" /></div>' +
    '</div>'
  , gen);
  applyPhoneMask(document.getElementById('pPhone'));
  applyDateMask(document.getElementById('pBirth'));
  const initial = {};
  for (const id of profileFields) {
    const field = document.getElementById(id);
    initial[id] = field.value;
    if (id in draft.values) field.value = draft.values[id];
  }
  if (!('pUniversityInput' in draft.values)) draft.university = profile.university_id;
  wireProfileFields(profile, gen, draft, initial);
  if (focusField && !draft.saving && !draft.error && !document.querySelector('#view [data-profile-conflict]')) {
    document.getElementById(focusField).focus();
  }
}

function wireProfilePhoto(profile, gen) {
  const avatarFile = document.getElementById('pAvatarFile');
  const avatarPick = document.getElementById('pAvatarPick');
  const avatarDrop = document.getElementById('pAvatarDrop');
  const avatarRetry = document.getElementById('pAvatarRetry');
  const avatarStatus = document.getElementById('pAvatarStatus');
  const preview = document.getElementById('pAvatarPreview');
  avatarPick.onclick = () => avatarFile.click();
  async function saveAvatar(file) {
    avatarPick.disabled = avatarDrop.disabled = true;
    avatarRetry.hidden = true;
    avatarStatus.textContent = file ? 'Загружаем фото…' : 'Убираем фото…';
    try {
      const form = new FormData();
      if (file) form.append('file', file);
      const result = await api('/profile/me/avatar', file ? {method:'POST', body:form} : {method:'DELETE'});
      const url = file && result.avatar ? result.avatar + (result.avatar.includes('?') ? '&' : '?') + 'v=' + Date.now() : result.avatar;
      profile.avatar = url;
      if (gen === viewGen) {
        const headPhoto = document.getElementById('pPhotoPreview');
        if (headPhoto) headPhoto.innerHTML = profileAvatar(url, profile.full_name, true);
      }
      if (!preview.isConnected) return;
      preview.innerHTML = profileAvatar(url, profile.full_name);
      avatarDrop.hidden = !result.avatar;
      avatarStatus.textContent = file ? 'Фото обновлено' : 'Фото убрано';
      avatarRetry.onclick = null;
    } catch (error) {
      if (!avatarStatus.isConnected) { fail(error); return; }
      avatarStatus.textContent = error.message || 'Не удалось сохранить фото';
      avatarRetry.hidden = false;
      avatarRetry.onclick = () => saveAvatar(file);
    } finally {
      avatarPick.disabled = avatarDrop.disabled = false;
    }
  }
  avatarFile.onchange = () => {
    const file = avatarFile.files[0];
    avatarFile.value = '';
    if (file) saveAvatar(file);
  };
  avatarDrop.onclick = () => confirmAction({title:'Убрать фото?', body:'В профиле останутся инициалы.', confirmLabel:'Убрать фото'}, () => saveAvatar(null));
}

function wireProfileFields(profile, gen, draft, initial) {
  function baseline(id) {
    return Object.fromEntries(profileColumns[id].map(key => [key, profile[key] ?? (key === 'graduated_university' ? false : null)]));
  }
  function comparedColumns(id) {
    if (id === 'pCourse' && document.getElementById(id).value !== 'graduated') return ['course','graduated_university'];
    return profileColumns[id];
  }
  function changed(id) {
    return document.getElementById(id).value !== initial[id] ||
      (id === 'pUniversityInput' && (draft.university ?? null) !== (profile.university_id ?? null));
  }
  function remember(id) {
    if (changed(id)) {
      if (!(id in draft.values)) draft.expected[id] = baseline(id);
      draft.values[id] = document.getElementById(id).value;
    } else {
      delete draft.values[id];
      delete draft.expected[id];
    }
    rememberProfileDraft(draft);
    showConflicts();
  }
  function leaveForm() {
    if (draft !== profileDraft || gen !== viewGen) return;
    profileDraft = null;
    rememberProfileDraft(null);
    state.profileEdit = false;
    startRender(renderProfile);
  }
  document.getElementById('pCancel').onclick = () => {
    if (draft.saving) return;
    if (!profileFields.some(changed)) { leaveForm(); return; }
    confirmAction({
      title:'Удалить черновик профиля?', body:'Введённые изменения будут потеряны.',
      confirmLabel:'Удалить черновик', cancelLabel:'Продолжить редактирование',
      cancelIcon:tabIcon('edit'), cancelShortLabel:'Продолжить',
    }, leaveForm);
  };
  const pCourseSelect = document.getElementById('pCourse');
  const pEducationLevelField = document.getElementById('pEducationLevelField');
  pEducationLevelField.hidden = pCourseSelect.value === 'graduated';
  pCourseSelect.addEventListener('change', () => {
    pEducationLevelField.hidden = pCourseSelect.value === 'graduated';
  });

  // Поиск вуза — тот же паттерн, что в форме «Состав» (memberForm): два
  // независимых места используют одинаковый виджет, не выносил в общую
  // функцию ради двух вызовов — см. правило проекта против преждевременных
  // абстракций.
  const uniInput = document.getElementById('pUniversityInput');
  const uniSuggestions = document.getElementById('pUniversitySuggestions');
  let uniTimer;
  uniInput.addEventListener('input', () => {
    draft.university = null;
    clearTimeout(uniTimer);
    const q = uniInput.value.trim();
    if (!q) { uniSuggestions.innerHTML = ''; return; }
    uniTimer = setTimeout(async () => {
      try {
        const data = await api('/universities?region_id=' + profile.region_id + '&q=' + encodeURIComponent(q));
        if (gen !== viewGen || uniInput.value.trim() !== q) return;
        uniSuggestions.innerHTML = data.items.map((u) =>
          '<button type="button" class="chip" data-uni="' + u.id + '" data-name="' + esc(u.name) + '">' + esc(u.name) + '</button>'
        ).join('');
        on('[data-uni]', 'click', (event) => {
          draft.university = Number(event.currentTarget.dataset.uni);
          uniInput.value = event.currentTarget.dataset.name;
          remember('pUniversityInput');
          uniSuggestions.innerHTML = '';
        }, uniSuggestions);
      } catch (error) { /* автодополнение необязательно — молча пропускаем сбой */ }
    }, 300);
  });

  const save = document.getElementById('pSave');
  function showConflicts() {
    const card = save.closest('.card');
    card.querySelectorAll('[data-profile-conflict]').forEach(node => node.remove());
    let blocked = false;
    for (const id of profileFields) {
      if (!(id in draft.values) || !changed(id)) continue;
      const latest = baseline(id);
      if (comparedColumns(id).every(key => draft.expected[id]?.[key] === latest[key])) continue;
      blocked = true;
      const field = document.getElementById(id);
      const note = document.createElement('div');
      note.dataset.profileConflict = id;
      let saved = initial[id];
      if (field.tagName === 'SELECT') saved = Array.from(field.options).find(option=>option.value===saved)?.textContent || '—';
      if (id === 'pPhone') saved = (saved || 'не указан') + ' · ' + (profile.show_phone ? 'виден участникам' : 'только руководству');
      if (id === 'pShowPhone') saved += ' · ' + (profile.phone || 'номер не указан');
      if (id === 'pCourse' && field.value === 'graduated' && profile.education_level_label) saved += ' · ' + profile.education_level_label;
      if (id === 'pEducationLevel' && profile.graduated_university) saved = 'Вуз окончен';
      if (id === 'pUniversityInput' && profile.region_name) saved = (saved || '—') + ' · ' + profile.region_name;
      note.innerHTML = '<p class="field-hint" role="status">' + esc(field.labels[0].textContent) + ' в сохранённом профиле: ' + esc(saved || 'не указано') + '.</p>' +
        '<div class="btn-row draft-confirm-actions"><button type="button" class="btn btn--ghost" data-use-saved>Взять сохранённое</button>' +
        '<button type="button" class="btn" data-use-draft>Оставить мой вариант</button></div>';
      field.closest('.field').after(note);
      note.querySelector('[data-use-saved]').onclick = () => {
        field.value = initial[id];
        if (id === 'pUniversityInput') draft.university = profile.university_id;
        if (id === 'pCourse') pEducationLevelField.hidden = field.value === 'graduated';
        remember(id);
        field.focus();
      };
      note.querySelector('[data-use-draft]').onclick = () => {
        draft.expected[id] = latest;
        rememberProfileDraft(draft);
        showConflicts();
        field.focus();
      };
    }
    save.disabled = blocked || draft.saving;
  }
  const lock = busy => {
    for (const id of [...profileFields,'pSave','pCancel']) document.getElementById(id).disabled = busy;
    save.setAttribute('aria-busy', String(busy));
    save.setAttribute('aria-label', busy ? 'Сохраняем…' : 'Сохранить');
    save.innerHTML = busy ? '<span class="screen-loading__spinner" aria-hidden="true"></span>' : tabIcon('check');
  };
  lock(draft.saving);
  showConflicts();
  const firstConflict = save.closest('.card').querySelector('[data-profile-conflict]');
  if (firstConflict) requestAnimationFrame(() => {
    if (firstConflict.isConnected && gen === viewGen) {
      firstConflict.tabIndex = -1;
      firstConflict.focus({preventScroll:true});
      firstConflict.scrollIntoView({block:'center', behavior:'instant'});
    }
  });
  function showSaveError(error) {
    fail(error, save);
    // The edit controls stay in view when the user has scrolled down.
    // The corresponding error belongs at the top of this form too.
    const alert = save.closest('.card').querySelector('.action-error');
    requestAnimationFrame(() => {
      if (alert?.isConnected && gen === viewGen && !firstConflict?.isConnected) {
        alert.scrollIntoView({block:'start', behavior:'instant'});
      }
    });
  }
  if (draft.error) showSaveError(draft.error);
  for (const id of profileFields) {
    const field = document.getElementById(id);
    field.addEventListener('input', () => remember(id));
    field.addEventListener('change', () => remember(id));
  }
  save.onclick = async () => {
    if (draft.saving) return;
    const edited = profileFields.filter(changed);
    if (!edited.length) { leaveForm(); return; }
    for (const id of edited) if (!(id in draft.values)) remember(id); // Browser autofill.
    if (save.disabled) return;
    const birthRaw = document.getElementById('pBirth').value.trim();
    const dateError = edited.includes('pBirth') && birthRaw && birthDateProblem(birthRaw, '1900-01-01', new Date().toLocaleDateString('sv-SE', {timeZone:'Europe/Moscow'}));
    if (dateError) return fieldError('pBirth', dateError);

    const courseRaw = document.getElementById('pCourse').value;
    const graduatedUniversity = courseRaw === 'graduated';
    const workplace = document.getElementById('pWorkplace').value.trim() || null;
    if ((edited.includes('pCourse') || edited.includes('pWorkplace')) && graduatedUniversity && !workplace) return fieldError('pWorkplace', 'Укажите место работы');

    const uniName = uniInput.value.trim();
    if (edited.includes('pUniversityInput')) {
      const uniProblem = universityNameProblem(uniName);
      if (uniProblem) return fieldError('pUniversityInput', uniProblem);
      if (uniName && !draft.university) return fieldError('pUniversityInput', 'Такого вуза нет в списке региона. Попросите руководителя добавить его.');
    }
    const patches = {
      pPhone: {phone: document.getElementById('pPhone').value.trim() || null},
      pShowPhone: {show_phone: document.getElementById('pShowPhone').value === 'shared'},
      pTelegram: {telegram_username: document.getElementById('pTelegram').value.trim() || null},
      pBirth: {birth_date: ruDateToIso(birthRaw)},
      pUniversityInput: {university_id: uniName ? draft.university : null},
      pFaculty: {faculty: document.getElementById('pFaculty').value.trim() || null},
      pCourse: {course: graduatedUniversity || !courseRaw ? null : Number(courseRaw), graduated_university: graduatedUniversity},
      pEducationLevel: {education_level: graduatedUniversity ? null : (document.getElementById('pEducationLevel').value || null)},
      pWorkplace: {workplace},
    };
    const payload = Object.assign({}, ...edited.map(id => patches[id]));
    payload.expected = {id:profile.id};
    for (const id of edited) for (const key of comparedColumns(id)) payload.expected[key] = draft.expected[id][key];
    draft.error = null;
    save.closest('.card').querySelector('.action-error')?.remove();
    draft.saving = true; lock(true);
    const viewingProfile = () => state.me?.id === draft.owner && state.tab === 'profile' && state.cabinetMode === 'personal';
    try {
      await api('/profile/me', { method: 'PATCH', body: payload });
      if (profileDraft === draft && state.me?.id === draft.owner) {
        profileDraft = null;
        rememberProfileDraft(null);
        state.profileEdit = false;
        if (viewingProfile()) {
          feedback('success');
          toast('Профиль сохранён');
          startRender(renderProfile);
        }
      }
    } catch (error) {
      draft.saving = false;
      draft.error = error;
      if (profileDraft !== draft || !viewingProfile() || !state.profileEdit) return;
      if (error.status === 409) startRender(renderProfile);
      else if (gen === viewGen && save.isConnected) {
        lock(false);
        showSaveError(error);
      } else startRender(renderProfile);
    }
  };
}

export {
  profileAvatar, profileDraftKey, profileHeadHtml, rememberProfileDraft, renderProfile, rowsHtml,
  section
};

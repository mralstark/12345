import {
  tg,
  vkMini
} from "../platform/host.js";
import {
  api,
  universityNameProblem
} from "../core/http.js";
import {
  applyDateMask, applyPhoneMask, validContactPhone, birthDateProblem, compactAction, esc, fail, fieldError,
  toast
} from "../ui/format.js";
import {
  STALE_RENDER, on, setView, startRender,
  viewGen
} from "../core/navigation.js";
import {
  beginVkLogin, boot, renderBrowserLogin, tabIcon,
  wireMiniPairEntry
} from "../app.js";


// --- Регистрация (?view=register) ------------------------------------------
// Отдельный самодостаточный экран без топбара/вкладок — для человека, у
// которого ещё нет аккаунта в системе (см. api/routers/register.py,
// handlers/start.py). prefillRegionId — переход по APPLY_-ссылке региона,
// пропускает шаг выбора отделения.

async function renderRegisterView(gen, prefillRegionId) {
  const data = await api('/register/context');
  if (gen !== viewGen) throw STALE_RENDER;
  const draftKey = 'academist.registration.tab';
  const forgetDraft = () => { try { sessionStorage.removeItem(draftKey); } catch (_) {} };
  let restored = null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(draftKey));
    if (saved && data.draft_scope && saved.scope === data.draft_scope && Date.now() < saved.until) restored = saved;
    else if (saved) forgetDraft();
  } catch (_) { forgetDraft(); }
  if (data.already_registered) {
    forgetDraft();
    setView('<div class="empty">Личный кабинет уже создан — открываю…</div>', gen);
    if (vkMini) { await boot(); return; }
    if (!tg?.initData) {
      const status = await api('/auth/browser/status');
      if (gen !== viewGen) return;
      if (!status.authenticated) {
        renderBrowserLogin();
        document.getElementById('browserLoginStatus').textContent = 'Кабинет создан. Подтвердите вход ещё раз.';
        return;
      }
    }
    const next = new URL('/',location.origin);
    if (!tg || !tg.initData) next.searchParams.set('web','1');
    const article = Number(new URLSearchParams(location.search).get('article'));
    if (Number.isSafeInteger(article) && article > 0) next.searchParams.set('article',article);
    if (tg?.initData) next.hash = location.hash;
    location.replace(next.href);
    return;
  }

  const vkRegistration = data.provider === 'vk' || data.provider === 'vk_mini';
  const vkLabel = vkMini ? 'ВКонтакте' : 'VK ID';
  const existingCabinet = (variant = '') =>
    '<button type="button" class="btn btn--block' + variant + '" id="miniExistingCabinet" title="У меня уже есть кабинет в Telegram">' +
    compactAction('У меня уже есть кабинет в Telegram', tabIcon('link'), 'Telegram') + '</button>';
  if (data.application && data.application.state === 'pending') {
    forgetDraft();
    setView('<div class="card register-card"><div class="card__title">Заявка на рассмотрении</div><p>Руководитель отделения проверит анкету. После одобрения здесь откроется ваш кабинет.</p><div class="btn-row"><button type="button" class="btn" id="registerRefresh">Проверить статус</button>' + (vkRegistration && !vkMini ? '<button type="button" class="btn btn--ghost" id="registerLogout">Выйти</button>' : '') + '</div>' + (vkMini ? existingCabinet(' btn--ghost') : '') + '</div>', gen);
    wireMiniPairEntry();
    document.getElementById('registerRefresh').onclick = () => startRender((next) => renderRegisterView(next, prefillRegionId));
    const logout = document.getElementById('registerLogout');
    if (logout) logout.onclick = async () => { logout.disabled = true; try { await api('/auth/browser/logout',{method:'POST'}); location.href='/'; } catch (error) { fail(error); logout.disabled = false; } };
    return;
  }
  if (vkRegistration && data.existing_account) {
    if (vkMini) {
      setView('<div class="card register-card"><div class="card__title">У вас уже есть кабинет</div><p>Подключите ВКонтакте к существующему кабинету Telegram. Повторная регистрация не требуется.</p>' + existingCabinet() + '<p class="row__sub">Роли и история сохранятся. Если Telegram недоступен, обратитесь к руководителю отделения.</p></div>', gen);
      wireMiniPairEntry();
      return;
    }
    setView('<div class="card register-card"><div class="card__title">У вас уже есть кабинет</div><p>Войдите через Telegram, откройте меню кабинетов → «Способы входа» и подключите VK ID. Так сохранятся ваши роли и история.</p><p class="row__sub">Если Telegram недоступен, обратитесь к руководителю отделения. По одному совпадению телефона доступ не выдаётся.</p><button type="button" class="btn" id="registerChooseOther" title="Выбрать другой способ входа">' +
      compactAction('Выбрать другой способ входа', tabIcon('key'), 'Другой способ') + '</button></div>', gen);
    document.getElementById('registerChooseOther').onclick = async (event) => { const button = event.currentTarget; button.disabled = true; try { await api('/auth/browser/logout',{method:'POST'}); location.href='/'; } catch (error) { fail(error); button.disabled = false; } };
    return;
  }
  const regions = data.regions || [];
  setView(
    '<div class="card register-card"><h1 class="card__title">Создание личного кабинета</h1>' +
    '<p class="register-lead">Руководитель отделения проверит вашу анкету.</p>' +
    (vkMini ? existingCabinet(' btn--ghost') + '<p class="row__sub">Подключите его один раз и входите через VK без повторной регистрации.</p>' : '') +
    (data.application && data.application.state === 'rejected' ? '<div class="notice notice--warn">Предыдущая заявка отклонена. ' + esc(data.application.reason || 'Уточните данные у руководителя перед повторной подачей.') + '</div>' : '') +
    '<div class="field"><label for="rPhone">' + (vkMini ? 'Контактный телефон' : 'Телефон') + '</label><div class="phone-verify"><input id="rPhone" maxlength="32" autocomplete="tel" aria-describedby="rPhoneStatus" />' +
    '<button type="button" class="btn btn--ghost" id="rVerifyPhone">Подтвердить через Telegram</button></div>' +
    '<div class="field-hint" id="rPhoneStatus" role="status">Номер ещё не подтверждён</div>' +
    '<div id="rPhoneChat" class="btn-row" hidden><a class="btn btn--ghost" id="rPhoneBot" href="https://t.me/academist_lk_bot" target="_blank" rel="noopener noreferrer">Открыть чат с ботом</a><button type="button" class="btn btn--ghost" id="rPhoneCheck">Проверить номер</button></div></div>' +
    '<button class="btn" type="button" id="rPhoneNext" hidden>Продолжить</button>' +
    '<div id="rDetails" hidden><div class="field"><label>ФИО</label><input id="rName" maxlength="128" autocomplete="name" placeholder="Иванов Иван Иванович" /></div>' +
    '<div class="field"><label for="rBirth">Дата рождения</label><input id="rBirth" placeholder="20.02.2000" inputmode="numeric" maxlength="10" autocomplete="bday" aria-describedby="rBirthStatus" /><div class="field-hint" id="rBirthStatus" aria-live="polite">ДД.ММ.ГГГГ</div></div>' +
    '<div class="field"><label>Ник в Telegram <span class="label-optional">необязательно</span></label>' +
    '<input id="rTelegram" placeholder="@qwerty, если есть" /></div>' +
    '<div class="field"><label>Регион участия</label><select id="rRegion"><option value="">Выберите регион</option>' +
    regions.map((r) => '<option value="' + r.id + '">' + esc(r.label) + '</option>').join('') +
    '</select></div>' +
    '<div class="field"><label for="rCell">Ячейка Братства</label><select id="rCell" disabled><option value="">Сначала выберите регион</option></select>' +
    '<div class="row__sub" style="margin-top:var(--space-4)">Выбирается отдельно от места учёбы. Если нужной ячейки нет, оставьте «Региональное отделение».</div></div>' +
    '<div class="field"><label id="rUniversityLabel">Вуз</label><input id="rUniversityInput" autocomplete="off" placeholder="Название вуза" />' +
    '<div class="row__sub" style="margin-top:var(--space-4)">Если вуза нет в списке, напишите его полное название — он будет добавлен вместе с заявкой.</div>' +
    '<div id="rUniversitySuggestions" class="chips" style="margin-top:var(--space-8)"></div></div>' +
    '<div class="field"><label id="rFacultyLabel">Факультет</label><input id="rFaculty" maxlength="255" /></div>' +
    '<div class="field"><label>Курс</label><select id="rCourse">' +
    '<option value="">Выберите курс</option>' +
    [1, 2, 3, 4, 5, 6].map((n) => '<option value="' + n + '">' + n + '</option>').join('') +
    '<option value="graduated">Окончил</option>' +
    '</select></div>' +
    '<div class="field" id="rWorkplaceField" hidden><label>Место работы</label><input id="rWorkplace" maxlength="255" /></div>' +
    '<div class="field" id="rEducationLevelField"><label>Уровень обучения</label><select id="rEducationLevel">' +
    '<option value="">Выберите уровень</option>' +
    '<option value="bachelor">Бакалавриат</option>' +
    '<option value="master">Магистратура</option>' +
    '<option value="postgraduate">Аспирантура</option>' +
    '<option value="residency">Ординатура</option>' +
    '</select></div>' +
    '<div class="field"><label>Статус</label><select id="rStatus">' +
    '<option value="">Выберите статус</option>' +
    '<option value="activist">Корпорант</option>' +
    '<option value="member">Член Братства</option>' +
    '<option value="alumni">Выпускник</option>' +
    '</select></div>' +
    '<button class="btn btn--block" id="rSubmit">Отправить анкету</button></div>' +
    '</div>'
  , gen);

  wireMiniPairEntry();
  const phoneInput = document.getElementById('rPhone');
  const phoneStatus = document.getElementById('rPhoneStatus');
  const phoneButton = document.getElementById('rVerifyPhone');
  const submitButton = document.getElementById('rSubmit');
  const updateRequiredFields = () => {
    const graduated = document.getElementById('rCourse').value === 'graduated';
    for (const id of ['rName','rBirth','rPhone','rRegion','rUniversityInput','rFaculty','rCourse','rStatus','rWorkplace','rEducationLevel']) {
      const input = document.getElementById(id);
      input.required = id === 'rWorkplace' ? graduated : id === 'rEducationLevel' ? !graduated : true;
      const label = input.closest('.field').querySelector('label');
      label.htmlFor = id;
      if (input.required && !label.querySelector('.required-mark')) {
        label.insertAdjacentHTML('beforeend', ' <span class="required-mark" aria-hidden="true">*</span>');
      } else if (!input.required) label.querySelector('.required-mark')?.remove();
    }
  };
  updateRequiredFields();
  const inTelegram = Boolean(tg && tg.initData);
  const canRequestContact = Boolean(inTelegram && typeof tg.requestContact === 'function' && (!tg.isVersionAtLeast || tg.isVersionAtLeast('6.9')));
  const manualContactAllowed = Boolean(vkMini && data.manual_contact_allowed);
  let phoneVerified = Boolean(data.verified_phone);
  let submitting = false;

  if (manualContactAllowed) { phoneInput.type = 'tel'; phoneInput.inputMode = 'tel'; phoneInput.placeholder = '+7 900 000-00-00'; }
  else applyPhoneMask(phoneInput);
  if (vkRegistration) document.getElementById('rName').value = data.full_name || '';
  const details = document.getElementById('rDetails');
  const next = document.getElementById('rPhoneNext');
  const phoneChat = document.getElementById('rPhoneChat');
  const phoneBot = document.getElementById('rPhoneBot');
  if (typeof tg?.openTelegramLink === 'function') phoneBot.onclick = event => {
    event.preventDefault(); tg.openTelegramLink(phoneBot.href);
  };
  document.getElementById('rPhoneCheck').onclick = async function () {
    this.disabled = true;
    try {
      const status = await api('/register/phone');
      if (gen !== viewGen || !phoneInput.isConnected) return;
      if (status.verified) showPhoneState(status.phone);
      else phoneStatus.textContent = 'Отправьте /phone в чат с ботом, поделитесь номером и вернитесь сюда.';
    } catch (error) {phoneStatus.textContent = error.message;}
    finally {this.disabled = false;}
  };
  const canTypePhone = manualContactAllowed || (!inTelegram && !vkRegistration);
  function revealDetails(focus) {
    next.hidden = true; details.hidden = false;
    if (focus) document.getElementById('rName').focus();
  }
  next.onclick = () => {
    const number = phoneInput.value.trim();
    if (!validContactPhone(number)) return fieldError('rPhone','Введите действующий номер телефона');
    revealDetails(true);
  };
  function showPhoneState(phone) {
    phoneVerified = Boolean(phone);
    if (phone) phoneInput.value = phone;
    phoneInput.readOnly = phoneVerified || inTelegram || (vkRegistration && !manualContactAllowed);
    phoneStatus.textContent = phoneVerified
      ? '✓ Номер подтверждён ' + (vkRegistration ? vkLabel : 'Telegram')
      : (manualContactAllowed ? 'Введите номер для связи. Его проверит руководитель. Получение из VK — по желанию.' : vkRegistration ? 'Разрешите ' + vkLabel + ' передать номер телефона.' : canRequestContact
        ? 'Нажмите кнопку — Telegram покажет системное подтверждение'
        : (inTelegram ? 'Отправьте команду /phone в чат с ботом и снова откройте форму' : 'Введите номер телефона'));
    phoneStatus.classList.toggle('field-hint--success', phoneVerified);
    const phoneLabel = vkMini ? 'Получить из VK' : vkRegistration ? 'Подтвердить через ' + vkLabel : 'Подтвердить через Telegram';
    phoneButton.title = phoneLabel;
    phoneButton.innerHTML = compactAction(phoneLabel, tabIcon('key'), vkMini ? 'VK' : vkRegistration ? vkLabel : 'Telegram');
    phoneButton.hidden = phoneVerified || (!vkRegistration && !canRequestContact);
    phoneButton.disabled = false;
    phoneChat.hidden = phoneVerified || !inTelegram || canRequestContact;
    if (phoneVerified) revealDetails(false);
    else next.hidden = !canTypePhone || !details.hidden;
    submitButton.disabled = submitting;
    if (phoneVerified) phoneInput.dispatchEvent(new Event('change'));
  }
  showPhoneState(data.verified_phone);

  async function waitForVerifiedPhone() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const status = await api('/register/phone');
      if (gen !== viewGen || !phoneInput.isConnected) return;
      if (status.verified && status.phone) {
        showPhoneState(status.phone);
        toast('Номер подтверждён');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    phoneStatus.textContent = 'Не получили номер. Вернитесь в чат с ботом и попробуйте ещё раз.';
    phoneChat.hidden = false;
    phoneButton.disabled = false;
  }

  phoneButton.onclick = async () => {
    if (vkMini) {
      phoneButton.disabled = true;
      phoneStatus.textContent = 'Ожидаю разрешение во ВКонтакте…';
      try {
        const proof = await vkMini.requestPhone();
        if (!proof.sign && manualContactAllowed) {
          if (gen !== viewGen) return;
          phoneInput.value = proof.phone_number;
          phoneStatus.textContent = 'Номер получен из VK как контактный. Его проверит руководитель; при необходимости исправьте его.';
          phoneButton.disabled = false;
          return;
        }
        const result = await api('/auth/vk-mini/phone', {method:'POST', body:proof});
        const current = await api('/register/context');
        if (gen !== viewGen) return;
        if (current.existing_account) { await renderRegisterView(gen, prefillRegionId); return; }
        showPhoneState(result.phone);
      } catch (error) {
        if (gen !== viewGen) return;
        phoneStatus.textContent = error.message + (manualContactAllowed && !/вручную/.test(error.message) ? ' Можно продолжить с номером, указанным вручную.' : '');
        phoneButton.disabled = false;
      }
      return;
    }
    if (vkRegistration) { phoneButton.disabled = true; try { await beginVkLogin(false); } catch(e) { toast(e.message); phoneButton.disabled = false; } return; }
    phoneButton.disabled = true;
    phoneStatus.textContent = 'Ожидаю подтверждение в Telegram…';
    try {
      tg.requestContact((granted) => {
        if (!granted) {
          phoneStatus.textContent = 'Можно подтвердить номер в чате с ботом командой /phone.';
          phoneChat.hidden = false;
          phoneButton.disabled = false;
          return;
        }
        waitForVerifiedPhone().catch((error) => {
          phoneButton.disabled = false;
          fail(error);
        });
      });
    } catch (error) {
      phoneButton.disabled = false;
      fail(error);
    }
  };
  const birthInput = document.getElementById('rBirth');
  applyDateMask(birthInput);
  const birthMin = data.birth_date_min || '1900-01-01';
  const birthMax = data.birth_date_max || new Date().toISOString().slice(0, 10);
  const checkBirth = () => {
    const problem = birthDateProblem(birthInput.value.trim(), birthMin, birthMax);
    birthInput.setAttribute('aria-invalid', problem ? 'true' : 'false');
    birthInput.setCustomValidity(problem);
    document.getElementById('rBirthStatus').textContent = problem || 'Дата указана верно';
    return problem;
  };
  birthInput.addEventListener('blur', checkBirth);
  birthInput.addEventListener('input', () => { if (birthInput.value.length === 10 || birthInput.getAttribute('aria-invalid') === 'true') checkBirth(); });

  const courseSelect = document.getElementById('rCourse');
  const workplaceField = document.getElementById('rWorkplaceField');
  const educationLevelField = document.getElementById('rEducationLevelField');
  const uniLabel = document.getElementById('rUniversityLabel');
  const facultyLabel = document.getElementById('rFacultyLabel');
  courseSelect.addEventListener('change', () => {
    const graduated = courseSelect.value === 'graduated';
    workplaceField.hidden = !graduated;
    // Окончил — уровень обучения больше не актуален, поле убираем совсем.
    educationLevelField.hidden = graduated;
    if (graduated) document.getElementById('rEducationLevel').value = '';
    // Вуз и факультет спрашиваем и у выпускника, но в прошедшем времени:
    // иначе «ВУЗ» рядом с «Окончил» читается как вопрос про сейчас, и
    // человек не понимает, что писать.
    uniLabel.textContent = graduated ? 'Где учились' : 'ВУЗ';
    facultyLabel.textContent = graduated ? 'Какой факультет окончили' : 'Факультет';
    updateRequiredFields();
  });

  const regionSelect = document.getElementById('rRegion');
  const cellSelect = document.getElementById('rCell');
  const uniInput = document.getElementById('rUniversityInput');
  const uniSuggestions = document.getElementById('rUniversitySuggestions');
  let selectedUniversityId = null;
  let uniTimer;

  let cellLoad = 0;
  async function loadCells(savedCell = '') {
    const request = ++cellLoad;
    const regionId = regionSelect.value;
    cellSelect.disabled = true;
    cellSelect.replaceChildren(new Option(regionId ? 'Загрузка…' : 'Сначала выберите регион', savedCell));
    if (!regionId) return;
    let cells = [];
    try {
      const data = await api('/register/cells?region_id=' + regionId);
      cells = data.items || [];
    } catch (error) {
      if (gen === viewGen && request === cellLoad) toast('Ячейки не загрузились. Выберите отделение заново для повтора.');
    }
    if (gen !== viewGen || request !== cellLoad || regionSelect.value !== regionId) return;
    cellSelect.replaceChildren(new Option('Региональное отделение',''), ...cells.map(c => new Option(c.name,String(c.id))));
    cellSelect.disabled = false;
    if (savedCell) {
      cellSelect.value = savedCell;
      if (!cellSelect.value) {
        // Never silently replace a saved cell with a different affiliation.
        cellSelect.add(new Option('Выберите ячейку или отделение', 'unavailable'), 0);
        cellSelect.value = 'unavailable';
      }
    }
  }

  if (prefillRegionId && regions.some((r) => r.id === prefillRegionId)) {
    regionSelect.value = String(prefillRegionId);
  }
  const draftFields = ['rName','rBirth','rTelegram','rRegion','rCell','rUniversityInput','rFaculty','rCourse','rWorkplace','rEducationLevel','rStatus'];
  if (canTypePhone && !phoneVerified) draftFields.push('rPhone');
  if (restored) {
    for (const id of draftFields) {
      if (id !== 'rCell' && typeof restored.fields?.[id] === 'string') document.getElementById(id).value = restored.fields[id];
    }
    selectedUniversityId = Number.isSafeInteger(restored.university) ? restored.university : null;
    courseSelect.dispatchEvent(new Event('change'));
    if (canTypePhone && restored.details && validContactPhone(phoneInput.value.trim())) revealDetails(false);
  }
  loadCells(restored?.fields?.rCell);
  const remember = () => {
    if (!data.draft_scope || gen !== viewGen || !details.isConnected) return;
    const fields = Object.fromEntries(draftFields.map(id => [id, document.getElementById(id).value]));
    try { sessionStorage.setItem(draftKey, JSON.stringify({scope:data.draft_scope, until:Date.now()+30*60*1000, fields, university:selectedUniversityId, details:!details.hidden})); } catch (_) {}
  };
  details.closest('.register-card').addEventListener('input', remember);
  details.closest('.register-card').addEventListener('change', remember);
  regionSelect.addEventListener('change', () => loadCells());

  uniInput.addEventListener('input', () => {
    selectedUniversityId = null;
    clearTimeout(uniTimer);
    const q = uniInput.value.trim();
    if (!q) { uniSuggestions.innerHTML = ''; return; }
    uniTimer = setTimeout(async () => {
      try {
        const res = await api('/register/universities?q=' + encodeURIComponent(q));
        if (gen !== viewGen || uniInput.value.trim() !== q) return;
        uniSuggestions.innerHTML = res.items.map((u) =>
          '<button type="button" class="chip" data-uni="' + u.id + '" data-name="' + esc(u.name) + '">' + esc(u.name) + '</button>'
        ).join('');
        on('[data-uni]', 'click', (event) => {
          selectedUniversityId = Number(event.currentTarget.dataset.uni);
          uniInput.value = event.currentTarget.dataset.name;
          uniSuggestions.innerHTML = '';
          remember();
        }, uniSuggestions);
      } catch (error) { /* автодополнение необязательно — молча пропускаем сбой */ }
    }, 300);
  });

  document.getElementById('rSubmit').onclick = async () => {
    if (submitting) return;
    // Все поля обязательны — эта анкета уже упрощённая версия отбора на
    // сайте, сокращать её дальше не нужно.
    const regionId = regionSelect.value ? Number(regionSelect.value) : null;
    const fullName = document.getElementById('rName').value.trim().replace(/\s+/g,' ');
    if (Array.from(fullName).length < 2 || !/\p{L}/u.test(fullName)) return fieldError('rName', 'Укажите ФИО буквами');
    const birthRaw = document.getElementById('rBirth').value.trim();
    const birthProblem = checkBirth();
    if (birthProblem) {
      birthInput.focus({preventScroll:true});
      birthInput.closest('.field').scrollIntoView({block:'center'});
      return;
    }
    const phone = document.getElementById('rPhone').value.trim();
    if ((inTelegram || vkRegistration) && !phoneVerified && !manualContactAllowed) return fieldError('rPhone', 'Подтвердите номер телефона');
    if (!phone) return fieldError('rPhone', 'Введите телефон');
    if (!validContactPhone(phone)) return fieldError('rPhone', 'Введите действующий номер телефона');
    let telegramUsername = document.getElementById('rTelegram').value.trim();
    if (telegramUsername && !telegramUsername.startsWith('@')) telegramUsername = '@' + telegramUsername;
    if (telegramUsername && !/^@[A-Za-z][A-Za-z0-9_]{2,31}$/.test(telegramUsername)) {
      return fieldError('rTelegram', 'Введите ник латиницей, например @qwerty');
    }
    if (!regionId) return fieldError('rRegion', 'Выберите отделение');
    if (cellSelect.disabled) return fieldError('rRegion', 'Дождитесь загрузки ячеек');
    if (cellSelect.value === 'unavailable') return fieldError('rCell', 'Выберите ячейку или отделение');
    const uniName = uniInput.value.trim();
    if (!uniName) return fieldError('rUniversityInput', 'Введите название вуза');
    const uniProblem = universityNameProblem(uniName);
    if (uniProblem) return fieldError('rUniversityInput', uniProblem);
    const faculty = document.getElementById('rFaculty').value.trim();
    if (!/\p{L}/u.test(faculty)) return fieldError('rFaculty', 'Укажите название факультета');
    const courseRaw = document.getElementById('rCourse').value;
    if (!courseRaw) return fieldError('rCourse', 'Выберите курс');
    const graduatedUniversity = courseRaw === 'graduated';
    const workplace = document.getElementById('rWorkplace').value.trim();
    if (graduatedUniversity && !workplace) return fieldError('rWorkplace', 'Укажите место работы');
    const educationLevel = document.getElementById('rEducationLevel').value;
    if (!graduatedUniversity && !educationLevel) return fieldError('rEducationLevel', 'Выберите уровень обучения');
    const status = document.getElementById('rStatus').value;
    if (!status) return fieldError('rStatus', 'Выберите статус');

    const universityId = selectedUniversityId;
    submitting = true; submitButton.disabled = true;
    try {
      await api('/register/submit', {
        method: 'POST',
        body: {
          full_name: fullName,
          birth_date: birthRaw,
          phone: phone,
          telegram_username: telegramUsername,
          region_id: regionId,
          cell_id: cellSelect.value ? Number(cellSelect.value) : null,
          university_id: universityId,
          university_name: uniName,
          faculty: faculty,
          course: graduatedUniversity ? null : Number(courseRaw),
          graduated_university: graduatedUniversity,
          workplace: graduatedUniversity ? workplace : null,
          education_level: graduatedUniversity ? null : educationLevel,
          status: status,
        },
      });
      forgetDraft();
      if (vkRegistration) { startRender((next) => renderRegisterView(next, prefillRegionId)); return; }
      setView('<div class="empty">✅ Анкета отправлена — ждите подтверждения. Можно закрыть это окно.</div>', gen);
    } catch (error) { if (gen === viewGen) fail(error); }
    finally { submitting = false; if (gen === viewGen) showPhoneState(phoneVerified ? data.verified_phone || phoneInput.value : null); }
  };
}

export {
  renderRegisterView
};

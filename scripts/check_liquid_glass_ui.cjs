// The disposable loopback API passes its cookie fixtures over stdin.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const usage = 'python -m scripts.qa_cabinet_roles --out DIR --liquid-glass [--course-media DIR] [--desktop]';
const chatText = 'Учебная реплика для проверки контраста';
const participant = { role: 'participant', name: 'Анна Тестова' };
const leader = { role: 'leader', name: 'Иванов Иван Иванович' };
const mobileViewports = [{ width: 320, height: 720 }, { width: 390, height: 844 }];

async function afterPaint(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function ready(page, selector) {
  await page.locator(selector).first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  await afterPaint(page);
}

async function goTo(page, tab, selector) {
  if (tab === 'profile') {
    const { openAccountAction } = require('./ui_test_runtime.cjs');
    await openAccountAction(page, 'profile');
  } else {
    const button = page.locator('#tabs [data-tab="' + tab + '"]');
    if (await button.isVisible()) await button.click();
    else {
      await page.locator('#tabMore').click();
      await page.locator('[data-more="' + tab + '"]').click();
    }
  }
  await ready(page, selector);
}

async function setTheme(page, theme) {
  await page.emulateMedia({ colorScheme: theme });
  await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme);
  await afterPaint(page);
}

async function geometry(page, scene, modal = false) {
  await afterPaint(page);
  const result = await page.evaluate(({ modal }) => {
    const problems = [];
    const viewport = document.documentElement.clientWidth;
    const visible = element => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility === 'visible';
    };
    const close = (actual, expected, tolerance = 1.5) => Math.abs(actual - expected) <= tolerance;
    const centerX = rect => (rect.left + rect.right) / 2;
    const centerY = rect => (rect.top + rect.bottom) / 2;
    let actionCount = 0;
    let dialogActions = 0;
    let iconActions = 0;

    function textFragments(button) {
      const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
      const rects = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.textContent.trim()) continue;
        let hidden = false;
        for (let parent = node.parentElement; parent !== button; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          if (!visible(parent) || parent.matches('svg,.sr-only,.more-list__tail,[aria-hidden="true"]:not(.compact-action__short)') ||
              style.clipPath !== 'none' || (style.position === 'absolute' && parent.offsetWidth <= 1)) {
            hidden = true;
            break;
          }
        }
        if (hidden) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          if (rect.width > 0.1 && rect.height > 0.1) rects.push(rect);
        }
      }
      return rects;
    }

    if (document.documentElement.scrollWidth > viewport + 1) problems.push('Экран шире окна');
    if (document.querySelector('.topbar')) problems.push('Верхняя панель осталась в приложении');
    const surfaces = ['.bottom-nav', '.tabs__marker', '.glass-segments', '.segment-selection', '.glass-lens',
      '.period-selector__stepper', '.card', '.modal', '.post', '.chat-list', '.chat-details', '.chat-bubble',
      '.chat-composer', '.chat-send', '.btn', '.btn-icon', '.management-shortcut', '.work-queue__item'];
    function checkSurface(node, pseudo) {
      const style = getComputedStyle(node, pseudo);
      if (pseudo && style.content === 'none') return;
      const solidEdge = ['Top', 'Right', 'Bottom', 'Left'].some(side =>
        parseFloat(style['border' + side + 'Width']) > 0 &&
        !['transparent', 'rgba(0, 0, 0, 0)'].includes(style['border' + side + 'Color']));
      if (solidEdge || style.boxShadow.includes('inset')) {
        problems.push('Контур панели или ползунка: ' + node.className + (pseudo || ''));
      }
    }
    if (!matchMedia('(forced-colors: active)').matches) {
      for (const node of document.querySelectorAll(surfaces.join(','))) {
        if (!visible(node) || node.closest('[inert]')) continue;
        checkSurface(node, null);
        if (node.matches('#tabs, .glass-segments--ready, .tabs__marker, .segment-selection, .glass-lens')) checkSurface(node, '::before');
      }
    }
    const actions = ':is(#view, #modalRoot) :is(button.btn, button.chip, a.btn, a.chip, button.management-shortcut, button.duty__act)';
    const sectionActions = '#modalRoot .more-list--sections button.more-list__item';
    for (const button of document.querySelectorAll(actions + ', ' + sectionActions)) {
      if (button.closest('[inert]') || !visible(button)) continue;
      const bounds = button.getBoundingClientRect();
      const rects = textFragments(button);
      const name = (button.getAttribute('aria-label') || button.textContent.trim()).slice(0, 100);
      const lines = [];
      for (const rect of rects) {
        const y = centerY(rect);
        if (!lines.some(line => close(line, y, 4))) lines.push(y);
      }
      actionCount += 1;
      if (button.closest('#modalRoot')) dialogActions += 1;
      if (lines.length > 1) problems.push('Текст в несколько строк: ' + name);
      if (button.matches(sectionActions)) {
        const label = button.querySelector('.more-list__label');
        const icon = button.querySelector('svg:is(.tab__icon,.cabinet__icon)');
        const tail = button.querySelector('.more-list__tail');
        if (!label || !icon || !tail || lines.length !== 1) {
          problems.push('Нужны значок, одна строка подписи и правый слот: ' + name);
          continue;
        }
        const labelBounds = label.getBoundingClientRect();
        const style = getComputedStyle(label);
        const first = Math.min(...rects.map(rect => rect.left));
        const last = Math.max(...rects.map(rect => rect.right));
        const clipped = first < labelBounds.left - 1 || last > labelBounds.right + 1;
        if (!close(centerX(labelBounds), centerX(bounds), 2) ||
            icon.getBoundingClientRect().right > labelBounds.left + 1 ||
            tail.getBoundingClientRect().left < labelBounds.right - 1) {
          problems.push('Подпись не центрирована между слотами: ' + name);
        }
        const fullName = label.textContent.trim();
        if (style.textAlign !== 'center' || style.whiteSpace !== 'nowrap' ||
            (!clipped && !close((first + last) / 2, centerX(bounds), 2))) {
          problems.push('Подпись не центрирована в одну строку: ' + name);
        }
        if (clipped && (style.textOverflow !== 'ellipsis' || !['hidden', 'clip'].includes(style.overflowX) ||
            ![label.title, button.title, button.getAttribute('aria-label')].includes(fullName))) {
          problems.push('Обрезанной подписи нужны многоточие и полное название: ' + name);
        }
      } else if (rects.some(rect => rect.left < bounds.left - 1 || rect.right > bounds.right + 1)) {
        problems.push('Текст выходит за границы кнопки: ' + name);
      }
      if (bounds.height < 43.5) problems.push('Высота действия меньше 44px: ' + name);
      if (bounds.left < -1 || bounds.right > viewport + 1) problems.push('Кнопка выходит за окно: ' + name);
    }

    for (const button of document.querySelectorAll('#view .calendar__nav button, #modalRoot .modal__close')) {
      if (!visible(button) || button.closest('[inert]')) continue;
      const rect = button.getBoundingClientRect();
      const icon = button.querySelector('svg.tab__icon')?.getBoundingClientRect();
      const name = button.getAttribute('aria-label');
      iconActions += 1;
      if (!name || !icon || rect.width < 43.5 || rect.height < 43.5 ||
          !close(centerX(rect), centerX(icon)) || !close(centerY(rect), centerY(icon))) {
        problems.push('Значок или область нажатия смещены: ' + name);
      }
    }

    function checkSelectedMarker(group, button, markerClass, label) {
      const markers = [...group.children].filter(element => element.classList.contains(markerClass));
      const [marker] = markers;
      if (markers.length !== 1 || !visible(marker) || marker.getAttribute('aria-hidden') !== 'true' ||
          getComputedStyle(marker).pointerEvents !== 'none') {
        problems.push('Нет единственной декоративной подложки: ' + label);
        return;
      }
      const surface = marker.querySelector(':scope > .glass-lens').getBoundingClientRect();
      const target = button.getBoundingClientRect();
      const rail = group.getBoundingClientRect();
      const radius = parseFloat(getComputedStyle(group).borderTopLeftRadius);
      const lensRadius = parseFloat(getComputedStyle(marker).borderTopLeftRadius);
      // Wrapped groups have rounded row ends, a vertical dock has rounded column ends.
      if (radius < Math.min(rail.width, rail.height, target.height) / 2 - 1 ||
          lensRadius < Math.min(surface.width, surface.height) / 2 - 1) {
        problems.push('Скругление панели не совпадает с формой ползунка в группе «' + label + '»');
      }
      if (!close(centerX(surface), centerX(target), 2) || !close(centerY(surface), centerY(target), 2) ||
          surface.width > target.width + 1 || surface.height > target.height + 1) {
        problems.push('Подложка смещена от выбранного раздела: ' + label);
      }
    }

    const activeRoot = document.getElementById(modal ? 'modalRoot' : 'view');
    for (const group of activeRoot.querySelectorAll('[data-glass-segments]')) {
      if (!visible(group) || group.closest('[inert]')) continue;
      const active = [...group.children].filter(element => element.matches('button[aria-pressed="true"]') && visible(element));
      if (active.length === 1) checkSelectedMarker(group, active[0], 'segment-selection', group.dataset.glassSegments);
      else if (active.length > 1) problems.push('В группе выбран более чем один раздел: ' + group.dataset.glassSegments);
    }

    if (modal) {
      if (!dialogActions) problems.push('В открытом диалоге не найдены действия');
      return { viewport, actionCount, dialogActions, iconActions, problems };
    }

    const nav = document.getElementById('tabs');
    const buttons = [...nav.querySelectorAll('button.tab')].filter(visible);
    if (buttons.length < 3) problems.push('В панели навигации меньше трёх направлений');
    const active = buttons.filter(button => button.getAttribute('aria-current') === 'page');
    if (active.length !== 1) problems.push('Должен быть один текущий раздел в навигации');
    if (!buttons.some(button => button.id === 'tabMore')) problems.push('Меню разделов недоступно');
    if (active.length === 1) checkSelectedMarker(nav, active[0], 'tabs__marker', 'Нижняя навигация');
    const navBounds = nav.getBoundingClientRect();
    for (const button of buttons) {
      const name = button.getAttribute('aria-label') || '(без имени)';
      if (!button.getAttribute('aria-label')) problems.push('У иконки нет доступного названия');
      const rect = button.getBoundingClientRect();
      if (rect.width < 43.5 || rect.height < 43.5) problems.push('Область нажатия меньше 44px: ' + name);
      if (rect.left < navBounds.left - 1 || rect.right > navBounds.right + 1) problems.push('Кнопка вне панели: ' + name);
      if (textFragments(button).length) problems.push('Подпись видна рядом с иконкой: ' + name);
      const icon = button.querySelector('svg.tab__icon');
      if (!icon || !visible(icon)) {
        problems.push('В панели нет видимой иконки: ' + name);
        continue;
      }
      const iconRect = icon.getBoundingClientRect();
      const caption = button.querySelector('.tab__caption');
      const labelRect = caption && visible(caption) ? caption.getBoundingClientRect() : null;
      const contentY = labelRect ? (iconRect.top + labelRect.bottom) / 2 : centerY(iconRect);
      if (labelRect && (!close(centerX(labelRect), centerX(rect)) || caption.scrollWidth > caption.clientWidth + 1)) {
        problems.push('Подпись вкладки обрезана или смещена: ' + name);
      }
      if (!close(centerX(iconRect), centerX(rect)) || !close(contentY, centerY(rect))) {
        problems.push('Иконка смещена от центра кнопки: ' + name);
      }
    }
    return { viewport, actionCount, iconActions, dockCount: buttons.length, problems };
  }, { modal });
  assert.deepEqual(result.problems, [], scene);
  return { scene, ...result };
}

// Check the extremes of the background visible through a translucent button.
async function surface(page, selector, foregroundSelector = selector) {
  return page.evaluate(async ({ selector, foregroundSelector }) => {
    const element = document.querySelector(selector);
    const foreground = document.querySelector(foregroundSelector);
    if (!element || !foreground) throw new Error('Нет поверхности: ' + selector);
    // Flush style before collecting transitions from the theme change.
    const paint = () => {
      const style = getComputedStyle(element, element.matches('#tabs,.glass-segments--ready') ? '::before' : null);
      return {
        color: getComputedStyle(foreground).color,
        background: style.backgroundColor,
        backgroundImage: style.backgroundImage,
        backdrop: style.backdropFilter || style.webkitBackdropFilter || 'none',
      };
    };
    const initial = paint();
    const animations = new Set([...element.getAnimations(), ...foreground.getAnimations()]);
    const transitions = [...animations].filter(animation => 'transitionProperty' in animation);
    await Promise.allSettled(transitions.map(animation => animation.finished));
    const appearance = transitions.length ? paint() : initial;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ink = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = color => {
      ink.clearRect(0, 0, 1, 1);
      ink.fillStyle = color;
      ink.fillRect(0, 0, 1, 1);
      return [...ink.getImageData(0, 0, 1, 1).data];
    };
    const over = (front, back) => front.slice(0, 3).map((value, i) => value * front[3] / 255 + back[i] * (1 - front[3] / 255));
    const luminance = (pixel) => pixel.slice(0, 3).map(value => value / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
      .reduce((total, value, i) => total + value * [0.2126, 0.7152, 0.0722][i], 0);
    const solid = rgba(appearance.background);
    const stops = appearance.backgroundImage.match(/rgba?\([^)]*\)/g) || [];
    const flatOverlay = stops.length === 2 && stops[0] === stops[1] && appearance.backgroundImage.startsWith('linear-gradient(');
    const text = rgba(appearance.color);
    const contrastAt = base => {
      const behind = over(solid, [base,base,base]);
      const bg = flatOverlay ? over(rgba(stops[0]), behind) : behind;
      const foreground = luminance(over(text, bg)), backdrop = luminance(bg);
      return {delta: foreground - backdrop, ratio: (Math.max(foreground, backdrop) + .05) / (Math.min(foreground, backdrop) + .05)};
    };
    const black = contrastAt(0), white = contrastAt(255);
    const contrast = black.delta * white.delta <= 0 ? 1 : Math.min(black.ratio, white.ratio);
    return {
      theme: document.documentElement.dataset.theme,
      ...appearance,
      alpha: solid[3],
      flatOverlay,
      contrast: Number(contrast.toFixed(2)),
    };
  }, { selector, foregroundSelector });
}

async function readable(page, selector, foreground, glassButton = false) {
  const styles = await surface(page, selector, foreground);
  if (glassButton) assert(styles.alpha > 0 && styles.alpha <= 205, selector + ' — сквозь кнопку должен быть виден фон');
  else assert.equal(styles.alpha, 255, selector + ' — непрозрачная основа');
  assert.equal(styles.backgroundImage, 'none', selector);
  assert(styles.contrast >= 4.5, selector + ' — контраст ' + styles.contrast);
  return styles;
}

async function opaque(page, selectors) {
  const checks = {};
  for (const fallback of ['opaque', 'lightweight', 'contrast']) {
    const previous = await page.evaluate(value => {
      const state = {
        opaque: document.body.getAttribute('data-glass-opaque'),
        lightweight: document.documentElement.classList.contains('lightweight-glass'),
      };
      if (value === 'opaque') document.body.dataset.glassOpaque = 'true';
      if (value === 'lightweight') document.documentElement.classList.add('lightweight-glass');
      return state;
    }, fallback);
    if (fallback === 'contrast') await page.emulateMedia({ contrast: 'more' });
    try {
      // Read the applied fallback after the browser has painted the new state.
      await afterPaint(page);
      checks[fallback] = [];
      for (const selector of selectors) {
        const styles = await surface(page, selector);
        assert.equal(styles.backdrop, 'none', selector + ' — размытие в режиме ' + fallback);
        assert.equal(styles.alpha, 255, selector + ' — прозрачность в режиме ' + fallback);
        checks[fallback].push({ selector, background: styles.background, backdrop: styles.backdrop });
      }
    } finally {
      if (fallback === 'contrast') await page.emulateMedia({ contrast: null });
      await page.evaluate(state => {
        if (state.opaque === null) delete document.body.dataset.glassOpaque;
        else document.body.dataset.glassOpaque = state.opaque;
        document.documentElement.classList.toggle('lightweight-glass', state.lightweight);
      }, previous);
    }
  }
  return checks;
}

async function themes(page, measure) {
  const result = {};
  for (const theme of ['dark', 'light']) {
    await setTheme(page, theme);
    result[theme] = await measure();
  }
  await setTheme(page, 'dark');
  return result;
}

async function actionColors(page, selector, material = selector) {
  const result = await themes(page, async () => {
    const action = await surface(page, selector);
    const face = material === selector ? action : await surface(page, material, selector);
    if (material !== selector) {
      const body = page.locator('body');
      const previous = await body.getAttribute('data-glass-opaque');
      await body.evaluate(node => node.setAttribute('data-glass-opaque', 'true'));
      try {
        await readable(page, material, selector);
      } finally {
        await body.evaluate((node, value) => {
          if (value === null) node.removeAttribute('data-glass-opaque');
          else node.setAttribute('data-glass-opaque', value);
        }, previous);
      }
    }
    return { text: action.color, background: face.background, highlight: face.backgroundImage };
  });
  assert.notEqual(result.dark.text, result.light.text, selector + ' — тема меняет цвет надписи');
  assert.notEqual(result.dark.background, result.light.background, selector + ' — тема меняет фон действия');
  return result;
}

async function openTaskChat(page, output, width) {
  await goTo(page, 'tasks', '.tasks-search');
  await page.getByText('Подготовить вопросы к встрече', { exact: true }).click();
  await ready(page, '#modalRoot #taskDiscuss');
  const modal = await geometry(page, 'participant-task-dialog', true);
  await page.screenshot({ path: path.join(output, 'participant-task-dialog-' + width + '.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Обсудить задачу', exact: true }).click();
  await ready(page, '.chat-composer textarea');
  return modal;
}

async function checkChat(page, output, width) {
  const modal = await openTaskChat(page, output, width);
  const field = page.getByLabel('Текст сообщения', { exact: true });
  const send = page.getByRole('button', { name: 'Отправить сообщение', exact: true });
  const message = page.locator('li.chat-message--own[data-id]').filter({
    has: page.getByText(chatText, { exact: true }),
  }).first();
  if (!(await message.count())) {
    await field.fill(chatText);
    await send.click();
  }
  await message.waitFor();
  const ownBubble = 'li.chat-message--own[data-id="' + await message.getAttribute('data-id') + '"] .chat-bubble';
  await field.fill('Черновик для проверки кнопки');
  // The committed message can render before its receipt has unlocked sending.
  await page.locator('.chat-composer .chat-send:enabled').waitFor();
  assert.equal(await field.inputValue(), 'Черновик для проверки кнопки');
  const result = await themes(page, async () => ({
    message: await readable(page, ownBubble, ownBubble + ' .chat-body'),
    composer: await readable(page, '.chat-composer textarea'),
    send: await readable(page, '.chat-composer .chat-send:enabled', undefined, true),
  }));
  await field.clear();
  assert.notEqual(result.dark.message.color, result.light.message.color, 'Тема меняет цвет реплики');
  assert.notEqual(result.dark.composer.background, result.light.composer.background, 'Тема меняет фон поля');
  const composer = page.locator('.chat-composer');
  const narrow = width < 850;
  assert.equal(await page.locator('#tabs').isVisible(), !narrow, 'В узком окне открытый чат занимает рабочую область');
  const originalFont = await page.evaluate(() => document.documentElement.style.fontSize);
  if (width === 320) {
    await page.evaluate(() => { document.documentElement.style.fontSize = '125%'; });
    await afterPaint(page);
  }
  const controlGeometry = () => composer.evaluate(composer => {
    const bounds = composer.getBoundingClientRect();
    const text = composer.querySelector('textarea').getBoundingClientRect();
    const buttons = Array.from(composer.querySelectorAll('.chat-compose-action button:not([hidden])'));
    const action = buttons[0].getBoundingClientRect();
    const attach = composer.querySelector('.chat-attach').getBoundingClientRect();
    return {
      composerFits: bounds.left >= -1 && bounds.right <= document.documentElement.clientWidth + 1 &&
        bounds.bottom <= window.innerHeight + 1,
      controlsFit: attach.left >= bounds.left - 1 && attach.right <= text.left &&
        text.right <= action.left && action.right <= bounds.right + 1,
      verticalOffset: Math.abs((text.top + text.bottom - action.top - action.bottom) / 2),
      activeActions: buttons.length,
      action: buttons[0].getAttribute('aria-label'),
      actionBounds: {x:action.x, y:action.y, width:action.width, height:action.height},
      attachmentsHitTarget: Math.min(attach.width, attach.height),
    };
  });
  const microphone = await controlGeometry();
  await field.fill('Проверка');
  const sent = await controlGeometry();
  await field.clear();
  if (width === 320) await page.evaluate(value => { document.documentElement.style.fontSize = value; }, originalFont);
  for (const state of [microphone, sent]) {
    assert(state.composerFits && state.controlsFit, 'Поле, вложения и действие целиком видны в окне');
    assert.equal(state.activeActions, 1);
    assert(state.verticalOffset <= 2, 'Поле и действие центрированы по одной оси');
    assert(state.actionBounds.width >= 44 && state.actionBounds.height >= 44 && state.attachmentsHitTarget >= 44);
  }
  assert.equal(microphone.action, 'Голосовое сообщение');
  assert.equal(sent.action, 'Отправить сообщение');
  assert(Math.abs(microphone.actionBounds.x - sent.actionBounds.x) <= 1, 'Запись и отправка занимают общее место');
  const fallbacks = await opaque(page, ['.chat-composer', '.chat-room-header']);
  await page.screenshot({ path: path.join(output, 'participant-chat-' + width + '.png'), animations: 'disabled' });
  if (narrow) {
    const viewport = page.viewportSize();
    try {
      await page.setViewportSize({width, height:420});
      await field.focus();
      await afterPaint(page);
      const bounds = await composer.boundingBox();
      assert(bounds.y + bounds.height <= 421, 'Поле остаётся видимым при снижении высоты окна');
    } finally { await page.setViewportSize(viewport); }
    await page.getByRole('button', {name:'Назад к задаче', exact:true}).click();
    await ready(page, '#modalRoot #taskDiscuss');
    assert(await page.locator('#tabs').isVisible(), 'Панель возвращается после выхода из переписки');
  }
  return [modal, { scene: 'participant-chat', viewport: width, themes: result, limits: {microphone, send:sent}, fallbacks }];
}

async function checkBall(page, output, width) {
  await goTo(page, 'character', '.academy-layout');
  await page.locator('[data-academy-section="ball"]').click();
  const dance = page.locator('.ball-course [data-course-action="dance"]').first();
  await dance.click();
  await page.locator('.ball-course [data-course-action="chapter"]').first().click();
  await ready(page, '.course-cover .course-play');
  const result = await themes(page, () => readable(page, '.course-cover .course-play', undefined, true));
  assert.notEqual(result.dark.color, result.light.color, 'Тема меняет цвет действия в видеокурсе');
  const fits = await page.locator('.course-cover .course-play').first().evaluate(button => {
    const bounds = button.getBoundingClientRect();
    const parent = button.closest('.course-cover').getBoundingClientRect();
    return bounds.height >= 43.5 && bounds.left >= parent.left - 1 && bounds.right <= parent.right + 1;
  });
  assert(fits, 'Кнопка видеокурса целиком помещается в обложке');
  const fallbacks = await opaque(page, ['.course-cover', '.course-cover .course-play']);
  await page.screenshot({ path: path.join(output, 'participant-ball-' + width + '.png'), animations: 'disabled' });
  return { scene: 'participant-ball', viewport: width, themes: result, fallbacks };
}

async function participantScreens(page, output, result, ball) {
  const width = page.viewportSize().width;
  await goTo(page, 'home', '#feedSearchToggle');
  assert.deepEqual(await page.locator('#tabs button:visible').evaluateAll(buttons => buttons.map(button => button.dataset.tab || button.id)),
    ['home', 'messenger', 'tasks', 'myEvents', 'tabMore']);
  if (width === 320 || width === 390) {
    await page.screenshot({ path: path.join(output, 'participant-news-' + width + '.png'), animations: 'disabled' });
  }
  result.push({ ...await geometry(page, 'participant-news'), fallbacks: await opaque(page,
    ['#tabs', '#tabs .tabs__marker > .glass-lens', '.post', '.feed-filters', '.feed-filters .segment-selection > .glass-lens']) });
  await goTo(page, 'tasks', '.tasks-search');
  result.push(await geometry(page, 'participant-tasks'));
  await goTo(page, 'character', '.academy-layout');
  result.push({
    ...await geometry(page, 'participant-academy'),
    colors: await actionColors(page, '.academy-sections .chip--active', '.academy-sections .segment-selection > .glass-lens'),
  });
  assert(result.at(-1).actionCount > 0, 'Есть действия разделов Академии');
  await goTo(page, 'profile', '#pEdit');
  result.push({ ...await geometry(page, 'participant-profile'),
    colors: await themes(page, () => readable(page, '#pEdit', undefined, true)),
    fallbacks: await opaque(page, ['#pEdit']) });
  await goTo(page, 'myEvents', '#calRootMine .calendar__grid');
  result.push(await geometry(page, 'participant-events'));
  if (ball) result.push(await checkBall(page, output, width));
  result.push(...await checkChat(page, output, width));
}

async function checkMoreSheet(page, output, result) {
  const width = page.viewportSize().width;
  if (width !== 320 && width !== 390) return;
  const fontScale = width === 320 ? 125 : 100;
  const originalFont = await page.evaluate(scale => {
    const root = document.documentElement;
    const original = root.style.fontSize;
    if (scale === 125) root.style.fontSize = '125%';
    return original;
  }, fontScale);
  try {
    await page.locator('#tabMore').click();
    const sheet = page.getByRole('dialog', { name: 'Разделы', exact: true });
    const finance = sheet.getByRole('button', { name: /^Финансы(?:\s|$)/ });
    await finance.waitFor();
    assert(await sheet.locator('[data-account-action="ball"]').isVisible(), 'Репетиции доступны из кабинета руководителя');
    assert.equal(await sheet.getByText(/менторств/i).count(), 0);
    await afterPaint(page);
    const fontSize = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
    if (fontScale === 125) assert(fontSize >= 19.9, 'Для 320px включено увеличение текста');
    result.push({ ...await geometry(page, 'leader-sections', true), fontScale, fontSize });
    await page.screenshot({ path: path.join(output, 'leader-sections-' + width + '.png'), animations: 'disabled' });

    const search = sheet.getByLabel('Найти раздел или действие', { exact: true });
    await search.fill('оплатить');
    await sheet.getByRole('button', { name: 'Записать расход', exact: true }).waitFor();
    result.push({ ...await geometry(page, 'leader-section-action-search', true), fontScale });
    await search.fill('расходы');
    await finance.waitFor();

    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
  } finally {
    await page.evaluate(value => { document.documentElement.style.fontSize = value; }, originalFont);
  }
}

async function leaderScreens(page, output, result) {
  const { openAccountAction } = require('./ui_test_runtime.cjs');
  const width = page.viewportSize().width;
  const originalFont = await page.evaluate(() => document.documentElement.style.fontSize);
  if (width === 320) await page.evaluate(() => { document.documentElement.style.fontSize = '125%'; });
  await openAccountAction(page, 'switch');
  await ready(page, '#modal .more-list--cabinets .cabinet-row');
  result.push(await geometry(page, 'leader-cabinet-switch', true));
  if (width === 320) {
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Кабинеты', exact: true }).waitFor({ state: 'hidden' });
    assert(await page.locator('#tabMore').evaluate(button => document.activeElement === button),
      'Закрытие вложенного меню возвращает фокус в нижнюю панель');
    await openAccountAction(page, 'switch');
  }
  await page.getByRole('dialog').getByRole('button', { name: /^Москва(?:\s|$)/ }).click();
  if (width === 320) await page.evaluate(value => { document.documentElement.style.fontSize = value; }, originalFont);
  await page.getByText('Состав по статусам', { exact: true }).waitFor();
  result.push(await geometry(page, 'leader-dashboard'));
  await checkMoreSheet(page, output, result);
  await goTo(page, 'documents', '#uploadDoc');
  result.push(await geometry(page, 'leader-documents'));
  await goTo(page, 'events', '#calRoot .calendar__grid');
  result.push(await geometry(page, 'leader-events'));
  await goTo(page, 'finance', '#journalTitle');
  result.push({ ...await geometry(page, 'leader-finance'), colors: await actionColors(page, '#addTx') });
  await goTo(page, 'reports', '#rpKind');
  result.push({ ...await geometry(page, 'leader-reports'), colors: await actionColors(page, '#rpXlsx') });
  assert(result.at(-1).actionCount > 0, 'Есть действия на экране отчётов');
  await page.screenshot({ path: path.join(output, 'leader-reports-' + width + '.png'), animations: 'disabled' });
}

async function visit(browser, origin, role, account, viewport, output, result, options) {
  const context = await browser.newContext({
    viewport, isMobile: viewport.width <= 768, hasTouch: viewport.width <= 768,
    deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: 'dark', locale: 'ru-RU', serviceWorkers: 'block',
  });
  try {
    const fixture = await context.request.get(origin + '/audit/components', { maxRedirects: 0 });
    assert.equal(fixture.status(), 200, 'Нужен локальный учебный стенд qa_cabinet_roles');
    assert((await fixture.text()).includes('<title>Компоненты кабинета · Учебный стенд</title>'),
      'Служебная страница не принадлежит учебному стенду');
    try {
      await context.addCookies([{
        name: account.name, value: account.value, url: origin, httpOnly: true, sameSite: 'Strict',
      }]);
    } catch {
      throw new Error('Не удалось установить учебную сессию');
    }
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort('blockedbyclient'));
    await context.addInitScript(() => localStorage.setItem('bratstvo_theme', 'system'));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const [identity] = await Promise.all([
      page.waitForResponse(response => response.url() === origin + '/api/me'),
      page.goto(origin, { waitUntil: 'domcontentloaded' }),
    ]);
    assert.equal(identity.status(), 200, 'Вход на синтетический стенд');
    const me = await identity.json();
    assert.equal(me.id, account.id, 'Открыт ожидаемый учебный аккаунт');
    assert.equal(me.role, role.role, 'Открыта ожидаемая учебная роль');
    assert.equal(me.full_name, role.name, 'Сценарий работает только на синтетических аккаунтах audit_preview.py');
    await page.locator('#intro').waitFor({ state: 'hidden' });
    await ready(page, 'body[data-liquid-glass] #tabs button.tab');
    if (role === participant) {
      assert(me.messenger_enabled, 'Чаты должны быть включены на локальном стенде');
      await participantScreens(page, output, result, options.ball);
    } else {
      await leaderScreens(page, output, result);
    }
    assert.deepEqual(errors, [], role.role + ' — ошибки JavaScript');
  } finally {
    await context.close();
  }
}

function fixtureOrigin() {
  const raw = process.env.CABINET_QA_ORIGIN;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Нужен адрес локального учебного стенда');
  }
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && url.origin === raw,
    'Учебный стенд должен слушать локальный порт 127.0.0.1');
  return url.origin;
}

async function fixtureAccounts() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let accounts;
  try {
    accounts = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Учебные сессии должны поступать от qa_cabinet_roles');
  }
  for (const { role } of [participant, leader]) {
    const account = accounts?.[role];
    const valid = account && account.role === role && Number.isInteger(account.id) &&
      typeof account.name === 'string' && account.name && typeof account.value === 'string' && account.value;
    assert(valid, 'Неполная учебная сессия для ' + role);
  }
  return accounts;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return;
  }
  const options = { ball: args.includes('--ball'), desktop: args.includes('--desktop') };
  const positional = args.filter(arg => arg !== '--ball' && arg !== '--desktop');
  if (positional.length !== 1 || positional[0].startsWith('--')) throw new Error(usage);
  const origin = fixtureOrigin();
  const accounts = await fixtureAccounts();
  const started = new Date().toISOString();
  const output = path.resolve(positional[0]);
  const viewports = options.desktop
    ? [...mobileViewports, { width: 768, height: 1024 }, { width: 1440, height: 900 }]
    : mobileViewports;
  const engine = process.env.PRODUCT_BROWSER || 'chromium';
  const result = { started, revision: process.env.CABINET_QA_REVISION, engine, ball: options.ball ? 'enabled' : 'skipped', checks: [] };
  await fs.mkdir(output, { recursive: true });
  let browser;
  try {
    const { launchBrowser } = require('./ui_test_runtime.cjs');
    browser = await launchBrowser(engine);
    for (const viewport of viewports) {
      console.log('Liquid Glass: ' + viewport.width + 'px');
      for (const role of [participant, leader]) {
        await visit(browser, origin, role, accounts[role.role], viewport, output, result.checks, options);
      }
    }
  } catch (error) {
    result.error = error.message;
    throw error;
  } finally {
    if (browser) await browser.close();
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  }
  console.log(output);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

import {
  tg
} from "./host.js";
import {
  getViewportTopInset, motionPreference
} from "../core/navigation.js";
import { pushBackLayer } from "../ui/dialogs.js";


// The shared release bootstrap offers the update after a live session resumes.
// Широкую вёрстку (styles.css .layout-desktop) включаем по ширине окна, а
// не по кнопке в боте: спрашивать человека, с чего он сидит, было незачем —
// окно и так это говорит. ?layout=desktop оставлен ради старых ссылок,
// которые уже разосланы.
const DESKTOP_MIN_WIDTH = 700;
const forceDesktopLayout = new URLSearchParams(location.search).get('layout') === 'desktop';

function applyLayoutWidth() {
  // Разворот на весь экран сам меняет ширину окна, поэтому решаем не один
  // раз при загрузке, а каждый раз заново.
  document.documentElement.classList.toggle(
    'layout-desktop', forceDesktopLayout || window.innerWidth >= DESKTOP_MIN_WIDTH
  );
}
applyLayoutWidth();
window.addEventListener('resize', applyLayoutWidth);

const THEME_KEY = 'bratstvo_theme';
const systemLight = window.matchMedia('(prefers-color-scheme: light)');
let themeChoice = 'dark';
try {
  const saved = localStorage.getItem(THEME_KEY);
  if (['system','dark','light'].includes(saved)) themeChoice = saved;
} catch (_) { /* Private WebViews can disable storage. */ }
function setThemeChoice(value) { themeChoice = value; }
function applyTheme() {
  const system = tg && tg.initData && ['dark','light'].includes(tg.colorScheme) ? tg.colorScheme : (systemLight.matches ? 'light' : 'dark');
  const theme = themeChoice === 'system' ? system : themeChoice;
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  const scene = theme === 'light' ? '#f2f2f2' : '#181818';
  if (meta) meta.content = scene;
  // Match the native areas above and below the WebView, including on overscroll.
  if (tg?.initData && tg.isVersionAtLeast) {
    try {
      if (tg.isVersionAtLeast('6.1')) tg.setBackgroundColor?.(scene);
      if (tg.isVersionAtLeast('6.9')) tg.setHeaderColor?.(scene);
      if (tg.isVersionAtLeast('7.10')) tg.setBottomBarColor?.(scene);
    } catch (_) { /* A host that lacks a colour API still gets the CSS theme. */ }
  }
}
applyTheme();
systemLight.addEventListener?.('change', applyTheme);
tg?.onEvent?.('themeChanged', applyTheme);

// Text fields match :focus-visible even on a tap. Preserve their keyboard
// focus ring without drawing a second rim around a touch-activated search box.
document.addEventListener('pointerdown', event => {
  document.documentElement.toggleAttribute('data-touch-input', event.pointerType === 'touch');
}, {capture: true, passive: true});
document.addEventListener('keydown', event => {
  if (event.key === 'Tab' || event.key === 'F6') document.documentElement.removeAttribute('data-touch-input');
}, true);

// Decode the preloaded face during authentication. The greeting chooses its
// typeface once, before the dialog paints, and never waits on the network.
const GREETING_FACE = '400 24px "Trajan Pro 3"';
document.fonts?.load?.(GREETING_FACE, 'Добрый вечер').catch(() => {});
const INTRO_MAX_MS = 2600;
const INTRO_REPEAT_MS = 60000;
const INTRO_LAST_SHOWN = 'academist.intro.shownAt';
const INTRO_BACKGROUNDS = [
  { src: '/static/intro-bg-ball.jpg', quote: '«Кругом блеск, шум, говор, И прекрасные черты...»', author: 'Весенний Бал Академистов' },
  { src: '/static/intro-bg-hangout.jpg', quote: '«Дружба да братство дороже всякого богатства»', author: 'Имперские салоны' },
  { src: '/static/intro-bg-brat.jpg', quote: '«Единство духа в союзе мира»', author: 'Братский день' },
  { src: '/static/intro-bg-sjezd.jpg', quote: '«Сердце разумного ищет знания»', author: 'Съезд Академистов Сибири' },
];

function greetingWord() {
  const hour = new Date().getHours();
  if (hour < 6) return 'Доброй ночи';
  if (hour < 12) return 'Доброе утро';
  if (hour < 18) return 'Добрый день';
  return 'Добрый вечер';
}

function firstName(fullName) {
  // ФИО хранится «Фамилия Имя Отчество» — как и first_and_patronymic на
  // сервере (utils/parser.py), только тут берём одно имя, без отчества.
  const parts = (fullName || '').trim().split(/\s+/);
  return parts.length >= 2 ? parts[1] : (parts[0] || '');
}

function finishStartup(failed = false) {
  const progress = document.getElementById('startupStatus');
  if (progress && !progress.hidden) progress.hidden = true;
  const intro = document.getElementById('intro');
  if (!intro || (intro.hidden && intro.classList.contains('intro--hidden'))) return;
  // A loading skeleton is not the first usable screen. Errors, on the other
  // hand, must be actionable immediately, without a greeting on top.
  if (intro.open && !failed && !intro.classList.contains('intro--hidden')) return;
  if (intro.open) intro.close();
  intro.hidden = true;
  intro.classList.add('intro--hidden');
}

function showIntroGreeting(fullName) {
  const intro = document.getElementById('intro');
  if (!intro?.showModal || intro.open || intro.classList.contains('intro--hidden') ||
      motionPreference.matches || document.hidden) return;
  const now = Date.now();
  try {
    const last = sessionStorage.getItem(INTRO_LAST_SHOWN);
    if (last && now >= Number(last) && now - Number(last) < INTRO_REPEAT_MS) return;
  } catch (_) { /* A WebView without storage can still show the greeting. */ }

  const bg = document.getElementById('introBg');
  const greeting = document.getElementById('introGreetingWrap');
  const text = document.getElementById('introGreeting');
  const caption = document.getElementById('introCaptionWrap');
  const quote = document.getElementById('introQuote');
  const author = document.getElementById('introAuthor');
  if (!bg || !greeting || !text || !caption || !quote || !author) return;

  const pic = INTRO_BACKGROUNDS[Math.floor(Math.random() * INTRO_BACKGROUNDS.length)];
  bg.style.backgroundImage = "url('" + pic.src + "')";
  const name = firstName(fullName);
  text.textContent = greetingWord() + (name ? ', ' + name : '');
  text.toggleAttribute('data-trajan', document.fonts?.check?.(GREETING_FACE, text.textContent) === true);
  quote.textContent = pic.quote;
  // Подпись под цитатой не у всех кадров есть (см. INTRO_BACKGROUNDS) —
  // просто прячем строку, если для этого кадра её не задали.
  author.textContent = pic.author || '';
  author.style.display = pic.author ? '' : 'none';

  bg.classList.add('intro__bg--visible');
  greeting.classList.add('intro__greeting--visible');
  caption.classList.add('intro__caption--visible');
  intro.hidden = false;
  try { intro.showModal(); }
  catch (_) {
    // A WebView in the process of suspending can no longer present a dialog.
    intro.hidden = true;
    text.textContent = '';
    return;
  }
  if (document.activeElement !== greeting) greeting.focus({preventScroll: true});
  finishStartup();
  try { sessionStorage.setItem(INTRO_LAST_SHOWN, String(now)); } catch (_) {}

  function dismiss() {
    if (intro.open) intro.close();
  }
  // A transient welcome should not add an entry to browser history.
  const releaseBack = tg?.initData ? pushBackLayer(dismiss) : null;
  const timer = setTimeout(fadeOut, INTRO_MAX_MS);
  function fadeOut() {
    clearTimeout(timer);
    window.removeEventListener('cabinet:view-ready', fadeOut);
    if (!intro.open) return;
    const fade = intro.animate?.([{opacity: 1}, {opacity: 0}], {duration: 200, fill: 'forwards'});
    if (fade?.finished) fade.finished.then(dismiss, dismiss);
    else dismiss();
  }
  window.addEventListener('cabinet:view-ready', fadeOut);
  intro.addEventListener('click', dismiss);
  document.addEventListener('visibilitychange', dismiss);
  motionPreference.addEventListener?.('change', dismiss);
  intro.addEventListener('close', () => {
    clearTimeout(timer);
    window.removeEventListener('cabinet:view-ready', fadeOut);
    intro.removeEventListener('click', dismiss);
    document.removeEventListener('visibilitychange', dismiss);
    motionPreference.removeEventListener?.('change', dismiss);
    releaseBack?.();
    text.textContent = '';
    bg.style.backgroundImage = '';
    finishStartup();
  }, {once: true});
}

if (tg && tg.initData) {
  tg.ready();
  tg.expand();
  // expand() тянется только до высоты контента и на Telegram Desktop почти
  // не помогает — там Mini App может открыться совсем маленьким окном.
  // requestFullscreen() (Bot API 8.0+) разворачивает по-настоящему, и теперь
  // просим его везде. --top-inset учитывает нативную панель Telegram,
  // чтобы она не перекрывала содержимое Mini App.
  try {
    if (
      typeof tg.requestFullscreen === 'function' &&
      (!tg.isVersionAtLeast || tg.isVersionAtLeast('8.0'))
    ) {
      tg.requestFullscreen();
    }
  } catch (error) { /* клиент не поддерживает — остаёмся в обычном режиме */ }
  // Разворот меняет ширину окна не мгновенно — пересчитываем вёрстку, когда
  // Telegram сообщит новый размер.
  if (typeof tg.onEvent === 'function') {
    tg.onEvent('viewportChanged', applyLayoutWidth);
    tg.onEvent('viewportChanged', () => revealFocusedField(false));
    tg.onEvent('fullscreenChanged', applyLayoutWidth);
  }
}

// Экранная клавиатура занимает нижнюю половину экрана, а «О себе» стоит в
// конце длинной формы — набирать приходилось вслепую, не видя, что пишешь.
// Подтягиваем поле дважды: сразу после фокуса (с задержкой на выезд
// клавиатуры) и ещё раз, когда высота окна действительно убавилась. Один
// источник ненадёжен: про изменение высоты разные клиенты сообщают
// по-разному, а иногда не сообщают вовсе.
let focusedField = null;
let fieldRevealTimer = 0;
const KEYBOARD_DELAY_MS = 320;

function isTextField(node) {
  return !!node && (node.tagName === 'TEXTAREA'
    || (node.tagName === 'INPUT' && !['checkbox', 'radio', 'file', 'button'].includes(node.type)));
}

function revealFocusedField(animate = true) {
  if (!focusedField || !focusedField.isConnected || document.activeElement !== focusedField) return;
  const viewport = window.visualViewport;
  if (viewport && Math.abs(viewport.scale - 1) >= .01) return;
  const viewportTop = viewport ? viewport.offsetTop : 0;
  let top = Math.max(viewportTop, getViewportTopInset()) + 12;
  let bottom = viewportTop + (viewport ? viewport.height : window.innerHeight) - 12;
  const scroller = focusedField.closest('.modal, .article-scroll');
  if (scroller) {
    const bounds = scroller.getBoundingClientRect();
    top = Math.max(top, bounds.top + 12); bottom = Math.min(bottom, bounds.bottom - 12);
  }
  const header = scroller?.querySelector('.modal__header');
  if (header && ['sticky','fixed'].includes(getComputedStyle(header).position)) top = Math.max(top, header.getBoundingClientRect().bottom + 12);
  const dock = !scroller && document.getElementById('tabs');
  if (dock && dock.getClientRects().length && getComputedStyle(dock).getPropertyValue('--rail').trim() !== '1') bottom = Math.min(bottom, dock.getBoundingClientRect().top - 12);
  const accountNotice = scroller ? null : document.getElementById('impersonationBanner');
  if (accountNotice?.getClientRects().length) bottom = Math.min(bottom, accountNotice.getBoundingClientRect().top - 12);
  const fieldBounds = focusedField.getBoundingClientRect();
  if (fieldBounds.top >= top && fieldBounds.bottom <= bottom) return;
  focusedField.scrollIntoView({ block: 'center', behavior: animate !== false && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' });
}

document.addEventListener('focusin', (event) => {
  focusedField = isTextField(event.target) ? event.target : null;
  // Клавиатура выезжает не мгновенно: подтянуть поле сразу — значит
  // подтянуть его туда, где через полсекунды будет клавиатура. Ждём.
  clearTimeout(fieldRevealTimer);
  if (focusedField) fieldRevealTimer = setTimeout(revealFocusedField, KEYBOARD_DELAY_MS);
});
document.addEventListener('focusout', () => { focusedField = null; clearTimeout(fieldRevealTimer); });

// И ещё раз — когда место под полем действительно убавилось. Клиенты
// сообщают об этом по-разному: visualViewport есть в браузере, а Telegram
// шлёт свой viewportChanged (подписка ниже, где создаётся tg).
if (window.visualViewport) {
  const syncVisibleViewport = () => {
    const viewport = window.visualViewport;
    // Pinch zoom must remain browser-controlled; never resize a dialog to a magnified viewport.
    const normalScale = Math.abs(viewport.scale - 1) < .01;
    document.documentElement.style.setProperty('--visible-height', normalScale ? viewport.height + 'px' : '100dvh');
    document.documentElement.style.setProperty('--visible-top', normalScale ? viewport.offsetTop + 'px' : '0px');
  };
  window.visualViewport.addEventListener('resize', () => { syncVisibleViewport(); revealFocusedField(false); });
  window.visualViewport.addEventListener('scroll', syncVisibleViewport);
  syncVisibleViewport();
}
window.addEventListener('resize', () => revealFocusedField(false));

export {
  THEME_KEY, applyTheme, finishStartup, setThemeChoice, showIntroGreeting,
  themeChoice
};

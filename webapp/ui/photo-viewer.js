import { tabIcon } from '../app.js';
import { motionPreference } from '../core/navigation.js';
import { esc } from './format.js';
import { pushBackLayer } from './dialogs.js';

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

export { photoViewer };

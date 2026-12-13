import { MOTION, animateSurface, motionPreference } from '../core/navigation.js';

// Host back, the conversation's reply swipe, the gallery and the glass
// controls own their own gestures. Only free space can start a page drag.
const controls = [
  'button', 'a', 'input', 'textarea', 'select', 'summary', 'form', '[contenteditable]',
  'audio', 'video', 'iframe', '[role="button"]', '[role="slider"]', '[role="tab"]',
  '[data-glass-segments]', '.glass-segments', '.chat-message', '.chat-composer',
  '.viewer', '.album', '.table-scroll', '.modal-backdrop', '[inert]', '[aria-busy="true"]',
].join(',');

function scrollsHorizontally(target) {
  for (let node = target; node && node !== document.body; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
  }
  return false;
}

function clearDrag(surface) {
  surface.removeAttribute('data-back-swipe');
  surface.style.removeProperty('--back-swipe-x');
}

// Consume the offset before capturing the outgoing page. The new page
// continues from the finger's position even if the request took a while.
export function takeBackOffset(surface) {
  const offset = Number(surface.dataset.backSwipe) || 0;
  if (surface.hasAttribute('data-back-swipe')) clearDrag(surface);
  return offset;
}

export function installBackSwipe(resolve) {
  let cancelPrevious;
  document.addEventListener('touchstart', start => {
    cancelPrevious?.();
    const origin = start.touches[0];
    if (start.touches.length !== 1 || innerWidth >= 768 || origin.clientX < 28 ||
        origin.clientX > Math.min(152, innerWidth * .4) || (window.visualViewport?.scale || 1) > 1 ||
        start.target.closest(controls) || document.activeElement?.matches('input,textarea,select,[contenteditable]') ||
        document.getSelection()?.toString() || scrollsHorizontally(start.target)) return;
    const target = resolve(start.target);
    if (!target) return;
    const {surface, current, back} = target;
    const controller = new AbortController();
    const {signal} = controller;
    const width = innerWidth;
    let dragging = false, offset = 0;
    const stop = () => {
      controller.abort();
      cancelPrevious = null;
    };
    const cancel = () => {
      stop();
      if (!dragging || !surface.hasAttribute('data-back-swipe')) return;
      clearDrag(surface);
      if (current() && offset && !document.hidden) {
        animateSurface(surface, [{transform:'translate3d(' + offset + 'px,0,0)'}, {transform:'translate3d(0,0,0)'}],
          {duration: MOTION.control});
      }
    };
    cancelPrevious = cancel;
    const move = event => {
      const touch = event.touches[0];
      if (!event.cancelable || event.touches.length !== 1 || touch.identifier !== origin.identifier ||
          !current() || document.getSelection()?.toString()) return cancel();
      const dx = touch.clientX - origin.clientX;
      const dy = Math.abs(touch.clientY - origin.clientY);
      if (!dragging) {
        if (Math.max(Math.abs(dx), dy) < 9) return;
        if (dx <= dy * 1.4) return cancel();
        dragging = true;
      }
      event.preventDefault();
      offset = Math.max(0, Math.min(dx, width * .88));
      if (motionPreference.matches) return;
      surface.dataset.backSwipe = '';
      surface.style.setProperty('--back-swipe-x', offset + 'px');
    };
    const finish = event => {
      if (!dragging || !current() || event.changedTouches[0]?.identifier !== origin.identifier) return cancel();
      if (event.cancelable) event.preventDefault();
      if (offset < Math.max(76, width * .31)) return cancel();
      stop();
      if (surface.id === 'view' && !motionPreference.matches) {
        surface.dataset.backSwipe = String(offset);
        back();
        // renderTab starts its request in a microtask. Only a genuine pending
        // navigation should keep the old page offset until setView takes over.
        queueMicrotask(() => {
          if (!surface.inert || surface.getAttribute('aria-busy') !== 'true') clearDrag(surface);
        });
        return;
      }
      clearDrag(surface);
      const animation = animateSurface(surface, [
        {transform:'translate3d(' + offset + 'px,0,0)'}, {transform:'translate3d(' + width + 'px,0,0)'}
      ], {duration:Math.max(120, MOTION.dismiss * (1 - offset / width))});
      if (animation) animation.finished.then(() => { if (current()) back(); }, () => {});
      else back();
    };
    document.addEventListener('touchmove', move, {capture:true, passive:false, signal});
    document.addEventListener('touchend', finish, {capture:true, passive:false, signal});
    document.addEventListener('touchcancel', cancel, {signal});
    document.addEventListener('visibilitychange', cancel, {signal});
    window.addEventListener('resize', cancel, {signal});
    window.addEventListener('blur', cancel, {signal});
    window.addEventListener('pagehide', cancel, {signal});
  }, {passive:true});
}

import { MOTION, animateSurface, motionPreference, stopMotion } from '../core/navigation.js';
import { moveGlassSlider } from './glass-slider.js';

// Host back, the conversation's reply swipe, the gallery and the glass
// controls own their own gestures. A horizontal drag may also start on a
// list row, where a tap or long press is handled by the row itself.
const controls = [
  'button:not([data-task],[data-my-event],[data-agenda-event],.chat-row,.row--clickable)',
  'a', 'input', 'textarea', 'select', 'summary', 'form', '[contenteditable]',
  'audio', 'video', 'iframe', '[role="button"]', '[role="slider"]', '[role="tab"]',
  '[data-glass-segments]', '.glass-segments', '.chat-message', '.chat-composer',
  '.viewer', '.album', '.table-scroll', '.modal-backdrop', '[inert]', '[aria-busy="true"]',
  '[data-course-player]', '.course-stage', '.chat-row-actions', '#tabs',
].join(',');

function scrollsHorizontally(target) {
  for (let node = target; node && node !== document.body; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
  }
  return false;
}

function clearDrag(surface) {
  surface.removeAttribute('data-back-swipe');
  surface.removeAttribute('data-tab-swipe');
  surface.style.removeProperty('--back-swipe-x');
}

// Consume the offset before capturing the outgoing page. The new page
// continues from the finger's position even if the request took a while.
export function takeBackOffset(surface) {
  const offset = Number(surface.dataset.backSwipe) || 0;
  if (surface.hasAttribute('data-back-swipe')) clearDrag(surface);
  return offset;
}

// Preview only the neighbour's name. Touching a list should never start a
// request, mark data as read, or change the selected tab before release.
function previewTab(active, destination, direction, width) {
  const marker = active.parentElement.querySelector('.tabs__marker');
  const preview = document.createElement('div');
  preview.setAttribute('aria-hidden', 'true');
  preview.className = 'tab-swipe-preview';
  preview.textContent = destination.title;
  document.body.append(preview);
  const delta = destination.offsetLeft - active.offsetLeft + (destination.offsetWidth - active.offsetWidth) / 2;
  const x = active.offsetLeft - marker.offsetLeft + 2;
  const y = active.offsetTop - marker.offsetTop + 2;
  stopMotion(marker);
  marker.dataset.lift = 'drag';
  return {
    move(offset) {
      preview.style.transform = 'translate3d(' + (offset + direction * width) + 'px,0,0)';
      const progress = Math.abs(offset) / width;
      marker.style.transform = 'translate(' + (x + delta * progress) + 'px,' + y + 'px)';
    },
    finish(commit) {
      preview.remove();
      delete marker.dataset.lift;
      marker.dataset.target = '';
      if (!commit && marker.isConnected) {
        const selected = marker.parentElement.querySelector('.tab--active');
        moveGlassSlider(marker, selected, selected?.dataset.tab || selected?.id);
      }
    },
  };
}

export function installNavigationSwipe(resolve) {
  let cancelPrevious;
  document.addEventListener('touchstart', start => {
    cancelPrevious?.();
    const origin = start.touches[0];
    if (start.touches.length !== 1 || innerWidth >= 768 || origin.clientX < 28 ||
        origin.clientX > innerWidth - 28 || (window.visualViewport?.scale || 1) > 1 ||
        start.target.closest(controls) ||
        document.getSelection()?.toString() || scrollsHorizontally(start.target)) return;
    const editing = document.activeElement?.matches('input,textarea,select,[contenteditable]');
    const target = resolve(start.target);
    if (!target) return;
    const {surface, current, back, tab} = target;
    const canBack = back && origin.clientX <= Math.min(152, innerWidth * .4) &&
      !start.target.closest('button');
    if (!tab && !canBack) return;
    const controller = new AbortController();
    const {signal} = controller;
    const width = innerWidth;
    let dragging = false, offset = 0;
    let extreme = 0, reversing = false;
    let destination, preview, direction, velocity = 0, lastTime = start.timeStamp;
    const stop = () => {
      controller.abort();
      cancelPrevious = null;
    };
    const cancel = () => {
      stop();
      preview?.finish(false);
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
        if (Math.max(Math.abs(dx), dy) < 10) return;
        if (Math.abs(dx) <= dy * 1.5) return cancel();
        // A swipe on the page behind the keyboard must not trigger browser
        // Back. Controls, horizontal scrollers and screen edges opt out above.
        if (editing) {
          event.preventDefault();
          return cancel();
        }
        direction = dx < 0 ? 1 : -1;
        if (!(canBack && dx > 0)) {
          if (!tab || !tab.matches('.tab--active')) return cancel();
          const tabs = [...tab.parentElement.querySelectorAll('button[data-tab]')]
            .filter(button => !button.disabled && button.getClientRects().length);
          const index = tabs.indexOf(tab);
          destination = tabs[index + direction];
          if (index < 0 || !destination) {
            // A horizontal stroke in the middle of the first/last tab is
            // not browser Back. The reserved outer edges still belong to it.
            event.preventDefault();
            return cancel();
          }
          if (!motionPreference.matches) preview = previewTab(tab, destination, direction, width);
        }
        stopMotion(surface);
        dragging = true;
      }
      event.preventDefault();
      const travel = -direction * Math.max(0, Math.min(-direction * dx, width * .94));
      velocity = -direction * (travel - offset) / Math.max(1, event.timeStamp - lastTime);
      lastTime = event.timeStamp;
      offset = travel;
      if (destination) {
        // A deliberate pull back cancels even a long swipe. Let the user
        // resume it in the same gesture, ignoring jitter near each turn.
        const distance = Math.abs(travel);
        const turned = reversing ? distance - extreme : extreme - distance;
        if (turned >= 24) reversing = !reversing;
        extreme = reversing ? Math.min(extreme, distance) : Math.max(extreme, distance);
      }
      if (motionPreference.matches) return;
      preview?.move(offset);
      surface.dataset.backSwipe = '';
      if (destination) surface.dataset.tabSwipe = '';
      surface.style.setProperty('--back-swipe-x', offset + 'px');
    };
    const finish = event => {
      if (!dragging || !current() || event.changedTouches[0]?.identifier !== origin.identifier) return cancel();
      if (event.cancelable) event.preventDefault();
      if (destination) {
        const fast = velocity >= .5 && event.timeStamp - lastTime < 90;
        if (reversing || !tab.matches('.tab--active') || !destination.isConnected ||
            Math.abs(offset) < (fast ? 48 : width * .25)) return cancel();
        stop();
        preview?.finish(true);
        if (!motionPreference.matches) surface.dataset.backSwipe = String(offset);
        destination.click();
        queueMicrotask(() => { if (surface.hasAttribute('data-tab-swipe')) clearDrag(surface); });
        return;
      }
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

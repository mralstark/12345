import { modal, closeModal } from './dialogs.js';
import { esc, fail, toast } from './format.js';
import { feedback } from '../platform/experience.js';

// Only direct user actions copy a link. Do not copy launch data or other
// query parameters from Telegram and VK into the clipboard.
export function copyCardLink(key, id) {
  const url = new URL('/', location.origin);
  url.searchParams.set(key, String(id));
  return navigator.clipboard.writeText(url.href).then(() => toast('Ссылка скопирована'));
}

export function bindCardActions(list, selector, describe) {
  let hold;
  const rowOf = target => target.closest?.(selector);
  function reset() {
    clearTimeout(hold?.timer);
    hold = null;
  }
  function show(row) {
    if (!row?.isConnected || !list.contains(row) || row.closest('[inert], .page-ghost') ||
        document.hidden || document.body.classList.contains('has-modal')) return;
    const card = describe(row);
    if (!card) return;
    feedback('hold');
    row.focus({preventScroll:true});
    const options = [['Открыть', () => row.click()], ...card.actions];
    modal(card.title, '<div class="card-action-list">' + options.map(([name],index) =>
      '<button class="profile-setting" type="button" data-card-action="' + index + '">' + esc(name) + '</button>'
    ).join('') + '</div>', root => {
      root.querySelectorAll('[data-card-action]').forEach(button => {
        button.onclick = async () => {
          closeModal(true);
          if (!row.isConnected || !list.contains(row)) return;
          try { await options[Number(button.dataset.cardAction)][1](); }
          catch (error) { fail(error); }
        };
      });
    });
  }
  list.addEventListener('contextmenu', event => {
    const row = rowOf(event.target);
    if (!row) return;
    event.preventDefault();
    // Touch is handled by the timer below, including platforms without contextmenu.
    if (hold || event.pointerType === 'touch') return;
    show(row);
  });
  list.addEventListener('keydown', event => {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
    const row = rowOf(event.target);
    if (row) { event.preventDefault(); show(row); }
  });
  list.addEventListener('pointerdown', event => {
    reset();
    const row = rowOf(event.target);
    if (!row || event.pointerType !== 'touch' || !event.isPrimary) return;
    const {pointerId:id, clientX:x, clientY:y} = event;
    hold = {id, x, y, timer:setTimeout(() => {
      reset();
      // The WebView can send the release click to an action in the new sheet.
      const guard = new AbortController();
      const options = {capture:true, signal:guard.signal};
      document.addEventListener('pointerdown', () => guard.abort(), options);
      document.addEventListener('click', click => {
        if (!click.isTrusted || !click.detail) return;
        guard.abort();
        if (click.pointerId === id || Math.hypot(click.clientX - x, click.clientY - y) < 14) {
          click.preventDefault();
          click.stopImmediatePropagation();
        }
      }, options);
      setTimeout(() => guard.abort(), 2000);
      show(row);
    }, 480)};
  }, {passive:true});
  list.addEventListener('pointermove', event => {
    if (hold?.id === event.pointerId && Math.hypot(hold.x - event.clientX, hold.y - event.clientY) > 9) reset();
  }, {passive:true});
  for (const type of ['pointerup','pointercancel','lostpointercapture']) list.addEventListener(type, reset);
}

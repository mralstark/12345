import { state } from '../app.js';
import { api } from '../core/http.js';
import { feedback } from '../platform/experience.js';
import { isCurrentDialog, modal } from '../ui/dialogs.js';

const categories = [
  ['events', 'Напомнить о встрече'],
  ['tasks', 'Сроки и просрочки задач'],
  ['birthdays', 'Дни рождения'],
];

export function openReminders() {
  if (!state.me?.can_set_reminders) return;
  const actor = state.me.id;
  modal('Напоминания в Telegram',
    '<div class="card card--rows display-preferences" hidden></div>' +
    '<div class="hint" role="status">Загружаем настройки…</div>' +
    '<p class="card__note" data-reminder-note hidden>Подтверждения записи продолжат приходить.</p>' +
    '<button type="button" class="btn" hidden>Обновить</button>', root => {
      const dialog = root.querySelector('#modal');
      const rows = dialog.querySelector('.display-preferences');
      const status = dialog.querySelector('[role="status"]');
      const retry = dialog.querySelector('.btn');
      const note = dialog.querySelector('[data-reminder-note]');
      const current = () => isCurrentDialog(dialog) && state.me?.id === actor;
      let busy = false;

      async function sync(button) {
        if (busy || !current()) return;
        busy = true;
        retry.hidden = true;
        rows.setAttribute('aria-busy', 'true');
        for (const row of rows.children) row.setAttribute('aria-disabled', 'true');
        const category = button?.dataset.reminder;
        const enabled = button?.getAttribute('aria-checked') !== 'true';
        status.classList.toggle('sr-only', Boolean(button));
        status.textContent = button ? 'Сохраняем…' : 'Загружаем настройки…';
        try {
          const settings = await api('/me/notifications', button
            ? {method:'PATCH', body:{category, enabled}} : {});
          if (!current()) return;
          const available = categories.filter(([key]) => typeof settings?.[key] === 'boolean');
          if (!available.length || (button && settings[category] !== enabled)) throw new Error();
          // Keep the focused switch mounted while its value changes.
          if (!button) rows.innerHTML = available.map(([key, label]) =>
            '<button type="button" class="profile-setting" role="switch" data-reminder="' + key + '">' +
            '<span>' + label + '</span><span class="display-toggle" aria-hidden="true"></span></button>'
          ).join('');
          for (const row of rows.children) {
            const value = settings[row.dataset.reminder];
            row.hidden = typeof value !== 'boolean';
            row.setAttribute('aria-checked', String(value === true));
            row.removeAttribute('aria-disabled');
            row.onclick = () => sync(row);
          }
          status.textContent = '';
          note.hidden = settings.events !== false;
          rows.hidden = false;
          if (button) feedback();
        } catch (_) {
          if (!current()) return;
          // A lost response can mean a saved change. Reload before allowing another toggle.
          rows.hidden = true;
          note.hidden = true;
          status.classList.remove('sr-only');
          status.textContent = button ? 'Не удалось подтвердить изменение.' : 'Настройки недоступны.';
          retry.hidden = false;
        } finally {
          busy = false;
          rows.removeAttribute('aria-busy');
        }
      }
      retry.onclick = () => sync();
      sync();
    });
}

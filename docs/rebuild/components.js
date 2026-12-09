'use strict';

const byId = id => document.getElementById(id);
const theme = byId('theme');
const scheme = matchMedia('(prefers-color-scheme: dark)');

function applyTheme() {
  const preferred = scheme.matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme.value === 'system' ? preferred : theme.value;
}
theme.addEventListener('change', applyTheme);
scheme.addEventListener('change', applyTheme);
applyTheme();

const tabs = Array.from(document.querySelectorAll('[role=tab]'));
function selectTab(selected) {
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    tab.classList.toggle('chip--active', active);
    byId(tab.getAttribute('aria-controls')).hidden = !active;
  }
}
tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    const targets = {ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0, End: tabs.length - 1};
    if (!Object.hasOwn(targets, event.key)) return;
    event.preventDefault();
    const next = tabs[targets[event.key]];
    selectTab(next);
    next.focus();
  });
});

const choices = document.querySelectorAll('[data-choice]');
const rows = Array.from(document.querySelectorAll('[data-owner]'));
const listState = byId('list-state');
const unfinished = byId('unfinished');
let owner = 'mine';
let retryTimer;

function renderTasks() {
  const loading = listState.value === 'loading';
  const failed = listState.value === 'error';
  let count = 0;
  for (const row of rows) {
    row.hidden = row.dataset.owner !== owner || (unfinished.checked && row.hasAttribute('data-done'));
    if (!row.hidden) count++;
  }
  byId('task-list').setAttribute('aria-busy', String(loading));
  byId('task-list').querySelector('table').hidden = loading || failed || !count;
  byId('retry-list').hidden = !failed;
  const status = byId('list-status');
  status.classList.toggle('gallery-error', failed);
  if (loading) status.textContent = 'Загружаем поручения…';
  else if (failed) status.textContent = 'Связь прервалась. Попробуйте загрузить поручения ещё раз.';
  else status.textContent = count ? 'Показано поручений: ' + count : 'Нет поручений с выбранными фильтрами.';
}
for (const choice of choices) {
  choice.addEventListener('click', () => {
    owner = choice.dataset.choice;
    for (const button of choices) {
      button.setAttribute('aria-pressed', String(button === choice));
      button.classList.toggle('chip--active', button === choice);
    }
    renderTasks();
  });
}
unfinished.addEventListener('change', renderTasks);
listState.addEventListener('change', () => {
  clearTimeout(retryTimer);
  renderTasks();
});
byId('retry-list').addEventListener('click', () => {
  listState.value = 'loading';
  listState.focus();
  renderTasks();
  retryTimer = setTimeout(() => {
    listState.value = 'ready';
    renderTasks();
  }, 450);
});
renderTasks();

byId('meeting-date').addEventListener('input', event => {
  const value = event.target.value;
  const date = event.target.valueAsDate ?? new Date(value + 'T00:00:00Z');
  if (Number.isNaN(date.getTime())) {
    byId('agenda').textContent = 'Выберите дату встречи.';
    return;
  }
  const label = date.toLocaleDateString('ru-RU', {day: 'numeric', month: 'long', timeZone: 'UTC'});
  const schedule = value === '2026-12-05' ? 'в 12:00 · Обсуждение программы' : '· Встреч нет';
  byId('agenda').textContent = label + ' ' + schedule;
});

const reason = byId('reason');
reason.addEventListener('input', () => {
  reason.removeAttribute('aria-invalid');
  byId('reason-error').textContent = '';
  byId('review-status').textContent = '';
});
byId('review').addEventListener('submit', event => {
  event.preventDefault();
  if (!reason.value.trim()) {
    reason.setAttribute('aria-invalid', 'true');
    byId('reason-error').textContent = 'Укажите, что исполнителю нужно исправить.';
    reason.focus();
    return;
  }
  reason.value = '';
  byId('review-status').textContent = 'Учебная задача возвращена на доработку.';
});

const menu = byId('chat-menu');
menu.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.open) {
    menu.open = false;
    menu.querySelector('summary').focus();
  }
});
byId('mark-read').addEventListener('click', () => {
  byId('unread').textContent = 'Прочитано';
  byId('thread-status').textContent = 'Разговор отмечен прочитанным.';
  byId('mark-read').disabled = true;
  menu.open = false;
  menu.querySelector('summary').focus();
});

const editor = byId('message');
const dialog = byId('dialog');
const attachment = byId('attachment');
const fileInput = byId('file');
let attachmentName = '';
function updateDraft() {
  const empty = !editor.value.trim() && !attachmentName;
  byId('send').disabled = empty;
  byId('discard').hidden = empty;
  byId('send-hint').textContent = empty ? 'Введите текст или добавьте файл.' : 'Сообщение появится в этом учебном разговоре.';
  byId('file-name').textContent = attachmentName ? 'Прикреплено: ' + attachmentName : '';
}
function clearDraft() {
  editor.value = '';
  attachmentName = '';
  updateDraft();
  editor.focus();
}
editor.addEventListener('input', updateDraft);
byId('discard').addEventListener('click', () => {
  clearDraft();
  byId('thread-status').textContent = 'Черновик очищен.';
});
attachment.addEventListener('click', () => {
  fileInput.value = '';
  byId('add-file').disabled = true;
  dialog.returnValue = 'cancel';
  dialog.showModal();
});
fileInput.addEventListener('change', () => { byId('add-file').disabled = !fileInput.files.length; });
dialog.addEventListener('close', () => {
  if (dialog.returnValue === 'attach' && fileInput.files.length) {
    attachmentName = fileInput.files[0].name;
    updateDraft();
  }
  attachment.focus({preventScroll:true});
});
byId('composer').addEventListener('submit', event => {
  event.preventDefault();
  if (!editor.value.trim() && !attachmentName) return;
  const item = document.createElement('li');
  item.className = 'chat-message chat-message--own';
  const bubble = document.createElement('div');
  bubble.className = 'chat-bubble';
  const author = document.createElement('strong');
  author.className = 'chat-author';
  author.textContent = 'Вы';
  const body = document.createElement('p');
  body.className = 'chat-body';
  body.textContent = [editor.value.trim(), attachmentName && 'Вложение: ' + attachmentName].filter(Boolean).join('\n');
  bubble.append(author, body);
  item.append(bubble);
  const transcript = document.querySelector('.gallery-transcript');
  transcript.append(item);
  transcript.scrollTop = transcript.scrollHeight;
  clearDraft();
  byId('thread-status').textContent = 'Сообщение добавлено в учебный разговор.';
});

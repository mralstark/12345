import {
  needRegion, state,
  tabIcon
} from "../app.js";
import {
  api,
  download,
  idempotencyKey
} from "../core/http.js";
import {
  canEdit, compactAction, dateShort, esc, fail, fieldError,
  toast
} from "../ui/format.js";
import {
  on, setView, startRender,
  viewGen
} from "../core/navigation.js";
import {
  closeModal, confirmAction, isCurrentDialog, isUiCheckpointCurrent, modal,
  pendingUiCheckpoint,
  submitOnce
} from "../ui/dialogs.js";


// --- Документы ------------------------------------------------------------

const documentFormats = ['PDF','DOCX','XLSX','PPTX','TXT','CSV'];
const documentExtensions = documentFormats.map(format => '.' + format.toLowerCase());

function documentRows(items, editable) {
  return items.map((doc) =>
    '<div class="row"><div class="row__main"><div class="row__title">' + esc(doc.title) + '</div>' +
    '<div class="row__sub">' + esc(doc.doc_type || 'Без типа') + ' · ' + Math.max(1, Math.round(doc.size_bytes / 1024)) + ' КБ' +
    (doc.event_title ? ' · ' + esc(doc.event_title) : '') +
    (doc.author_name ? ' · ' + esc(doc.author_name) : '') + '</div></div>' +
    '<div class="row__side"><button class="btn-icon" aria-label="Скачать документ" data-doc-download="' + doc.id + '" data-name="' + esc(doc.original_name) + '"><svg class="btn__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M5 16v4h14v-4"/></svg></button>' +
    (editable ? '<button class="btn-icon" aria-label="Удалить документ «' + esc(doc.title) + '»" data-doc-delete="' + doc.id + '">' + tabIcon('trash') + '</button>' : '') +
    '</div></div>').join('');
}

async function renderDocuments(gen) {
  if (needRegion(gen)) return;
  const regionId = state.regionId;
  const query = new URLSearchParams({region_id:regionId, limit:50});
  const data = await api('/documents?' + query);
  if (gen !== viewGen || state.regionId !== regionId) return;
  const editable = canEdit();
  let nextCursor = data.next_cursor;

  setView(
    (editable ? '<button class="btn btn--block" id="uploadDoc">' + tabIcon('upload') + '<span>Загрузить документ</span></button>' : '') +
    '<div class="card" id="documentRows"></div>' +
    '<button type="button" class="btn btn--ghost btn--block" id="documentsMore" aria-controls="documentRows" hidden>Показать ещё</button>'
  , gen);
  const rows = document.getElementById('documentRows');
  const more = document.getElementById('documentsMore');
  const current = () => gen === viewGen && state.regionId === regionId && rows.isConnected;
  const showEmpty = () => { rows.innerHTML = '<div class="empty">Документов нет</div>'; };

  function appendRows(items) {
    const template = document.createElement('template');
    template.innerHTML = documentRows(items, editable);
    const fragment = template.content;
    const firstDownload = fragment.querySelector('[data-doc-download]');
    on('[data-doc-download]', 'click', (event) => {
      const button = event.currentTarget;
      return download('/documents/' + button.dataset.docDownload + '/download', button.dataset.name);
    }, fragment);
    on('[data-doc-delete]', 'click', (event) => {
      const button = event.currentTarget;
      confirmAction({title:'Удалить документ?', body:'Документ будет удалён из раздела.', confirmLabel:'Удалить документ'}, async () => {
        const checkpoint = pendingUiCheckpoint();
        try {
          await api('/documents/' + button.dataset.docDelete, {method:'DELETE'});
          if (!current() || !isUiCheckpointCurrent(checkpoint)) return;
          const row = button.closest('.row');
          const restoreFocus = document.activeElement === button;
          row.remove();
          if (!rows.firstElementChild && !nextCursor) showEmpty();
          if (restoreFocus) {
            const nextControl = rows.querySelector('[data-doc-download]') || (more.hidden ? document.getElementById('uploadDoc') : more);
            nextControl?.focus({preventScroll:true});
          }
        } catch (error) { if (current()) fail(error); }
      });
    }, fragment);
    rows.append(fragment);
    return firstDownload;
  }

  appendRows(data.items);
  if (!data.items.length) showEmpty();
  more.hidden = !nextCursor;
  if (editable) document.getElementById('uploadDoc').onclick = () => uploadModal().catch(fail);
  more.onclick = async () => {
    if (!current() || !nextCursor || more.hasAttribute('aria-disabled')) return;
    more.setAttribute('aria-disabled', 'true');
    try {
      query.set('cursor', nextCursor);
      const page = await api('/documents?' + query);
      if (!current()) return;
      const firstDownload = appendRows(page.items);
      nextCursor = page.next_cursor;
      if (document.activeElement === more) {
        const nextControl = firstDownload || (nextCursor ? null : rows.querySelector('[data-doc-download]') || document.getElementById('uploadDoc'));
        nextControl?.focus({preventScroll:true});
      }
      more.hidden = !nextCursor;
      if (!rows.firstElementChild && !nextCursor) showEmpty();
    } catch (error) { if (current()) fail(error); }
    finally { more.removeAttribute('aria-disabled'); }
  };
}

async function uploadModal() {
  const regionId = state.regionId;
  modal('Загрузка документа',
    '<div class="field"><label for="docTitle">Название (необязательно)</label><input id="docTitle" maxlength="255"></div>' +
    '<div class="field"><label>Тип</label><select id="docType">' +
    state.me.dictionaries.document_types.map((t) => '<option>' + esc(t) + '</option>').join('') + '</select></div>' +
    '<div class="field"><label for="docEvent">Мероприятие (необязательно)</label>' +
    '<select id="docEvent" disabled><option value="">—</option></select><div id="docEventStatus" class="row__sub" role="status"></div>' +
    '<button type="button" class="btn btn--ghost btn--small" id="docEventsRetry" title="Повторить загрузку мероприятий" hidden>' +
    compactAction('Повторить загрузку мероприятий', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6v5h-5m5 0a8 8 0 1 0-2 7"/></svg>') + '</button></div>' +
    '<div class="field"><label for="docFile">Файл</label><input id="docFile" class="document-upload-file" type="file" accept="' +
    documentExtensions.join(',') + '" aria-describedby="docFileFormats"><span id="docFileFormats" class="row__sub">' +
    documentFormats.join(', ') + '</span></div>' +
    '<div class="btn-row"><button class="btn" id="docSave">Загрузить</button>' +
    '<button class="btn btn--ghost" id="docClose">Отмена</button></div>',
    () => {
      const formDialog = document.getElementById('modal'), formGeneration = viewGen;
      const current = () => isCurrentDialog(formDialog) && formGeneration === viewGen && state.regionId === regionId;
      document.getElementById('docClose').onclick = closeModal;
      const save = formDialog.querySelector('#docSave');
      const fileInput = formDialog.querySelector('#docFile');
      const eventSelect = formDialog.querySelector('#docEvent');
      const eventStatus = formDialog.querySelector('#docEventStatus');
      const eventRetry = formDialog.querySelector('#docEventsRetry');
      async function loadEvents() {
        const restoreFocus = document.activeElement === eventRetry;
        eventRetry.hidden = true;
        eventStatus.textContent = 'Загружаем мероприятия…';
        try {
          const events = await api('/events?region_id=' + regionId + '&scope=all');
          if (!current()) return;
          eventSelect.insertAdjacentHTML('beforeend', events.items.map(event =>
            '<option value="' + event.id + '">' + esc(event.title) + ' · ' + dateShort(event.date) + '</option>').join(''));
          eventSelect.disabled = false;
          eventStatus.replaceChildren();
          if (restoreFocus && document.activeElement === document.body) eventSelect.focus({preventScroll:true});
        } catch {
          if (!current()) return;
          eventStatus.textContent = 'Список мероприятий не загрузился.';
          eventRetry.hidden = false;
          if (restoreFocus && document.activeElement === document.body) eventRetry.focus({preventScroll:true});
        }
      }
      eventRetry.onclick = loadEvents;
      loadEvents();
      const clearUploadError = () => formDialog.querySelector('.action-error')?.remove();
      fileInput.addEventListener('change', clearUploadError);
      let uploadAttempt = null;
      submitOnce(save, 'Загружаю…', async () => {
        if (!current()) return;
        clearUploadError();
        const file = fileInput.files[0];
        if (!file) { fieldError('docFile','Выберите файл'); return; }
        if (!documentExtensions.some(extension => file.name.toLowerCase().endsWith(extension))) {
          fieldError('docFile','Выберите файл одного из указанных форматов.');
          return;
        }
        const title = formDialog.querySelector('#docTitle').value.trim() || file.name;
        const docType = formDialog.querySelector('#docType').value;
        const eventId = eventSelect.value;
        if (!uploadAttempt || uploadAttempt.file !== file || uploadAttempt.title !== title ||
            uploadAttempt.docType !== docType || uploadAttempt.eventId !== eventId) {
          uploadAttempt = {file, title, docType, eventId, key:idempotencyKey()};
        }
        const form = new FormData();
        form.append('region_id', regionId);
        form.append('title', title);
        form.append('doc_type', docType);
        if (eventId) form.append('event_id', eventId);
        form.append('file', file);
        try {
          await api('/documents', {
            method: 'POST', body: form, headers: {'Idempotency-Key':uploadAttempt.key},
          });
          toast('Загружено');
          if (!isCurrentDialog(formDialog)) return;
          closeModal();
          if (formGeneration === viewGen && state.tab === 'documents') startRender(renderDocuments);
        } catch (error) {
          if (!isCurrentDialog(formDialog)) return;
          if (error.status === 410) uploadAttempt = null;
          fail(error, save);
        }
      });
    });
}

export {
  renderDocuments
};

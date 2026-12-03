import {
  needRegion, state,
  tabIcon
} from "../app.js";
import {
  api,
  download
} from "../core/http.js";
import {
  canEdit, dateShort, esc, fail, fieldError,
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

async function renderDocuments(gen) {
  if (needRegion(gen)) return;
  const data = await api('/documents?region_id=' + state.regionId);

  const rows = data.items.length ? data.items.map((doc) =>
    '<div class="row"><div class="row__main"><div class="row__title">' + esc(doc.title) + '</div>' +
    '<div class="row__sub">' + esc(doc.doc_type || 'Без типа') + ' · ' + Math.max(1, Math.round(doc.size_bytes / 1024)) + ' КБ' +
    (doc.event_title ? ' · ' + esc(doc.event_title) : '') +
    (doc.author_name ? ' · ' + esc(doc.author_name) : '') + '</div></div>' +
    '<div class="row__side"><button class="btn-icon" aria-label="Скачать документ" data-doc-download="' + doc.id + '" data-name="' + esc(doc.original_name) + '"><svg class="btn__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M5 16v4h14v-4"/></svg></button>' +
    (canEdit() ? '<button class="btn-icon" aria-label="Удалить документ «' + esc(doc.title) + '»" data-doc-delete="' + doc.id + '">' + tabIcon('trash') + '</button>' : '') +
    '</div></div>').join('') : '<div class="empty">Документов нет</div>';

  setView(
    (canEdit() ? '<button class="btn btn--block" id="uploadDoc">' + tabIcon('upload') + '<span>Загрузить документ</span></button>' : '') +
    '<div class="card">' + rows + '</div>'
  , gen);

  on('[data-doc-download]', 'click', (event) => {
    const id = event.currentTarget.dataset.docDownload;
    download('/documents/' + id + '/download', event.currentTarget.dataset.name).catch(fail);
  });
  if (canEdit()) {
    document.getElementById('uploadDoc').onclick = () => uploadModal().catch(fail);
    on('[data-doc-delete]', 'click', (event) => {
      const id = event.currentTarget.dataset.docDelete;
      confirmAction({title:'Удалить документ?', body:'Документ будет удалён из раздела.', confirmLabel:'Удалить документ'}, async () => {
        const checkpoint = pendingUiCheckpoint();
        try {
          await api('/documents/' + id, { method: 'DELETE' });
          if (isUiCheckpointCurrent(checkpoint)) startRender(renderDocuments);
        } catch (error) { fail(error); }
      });
    });
  }
}

async function uploadModal() {
  const checkpoint = pendingUiCheckpoint();
  const events = await api('/events?region_id=' + state.regionId + '&scope=all');
  if (!isUiCheckpointCurrent(checkpoint)) return;
  modal('Загрузка документа',
    '<div class="field"><label>Название</label><input id="docTitle" /></div>' +
    '<div class="field"><label>Тип</label><select id="docType">' +
    state.me.dictionaries.document_types.map((t) => '<option>' + esc(t) + '</option>').join('') + '</select></div>' +
    '<div class="field"><label>Мероприятие (необязательно)</label><select id="docEvent"><option value="">—</option>' +
    events.items.map((e) => '<option value="' + e.id + '">' + esc(e.title) + ' · ' + dateShort(e.date) + '</option>').join('') +
    '</select></div>' +
    '<div class="field"><label>Файл</label><input id="docFile" type="file" /></div>' +
    '<div class="btn-row"><button class="btn" id="docSave">Загрузить</button>' +
    '<button class="btn btn--ghost" id="docClose">Отмена</button></div>',
    () => {
      const formDialog = document.getElementById('modal'), formGeneration = viewGen;
      document.getElementById('docClose').onclick = closeModal;
      submitOnce(document.getElementById('docSave'), 'Загружаю…', async () => {
        const fileInput = document.getElementById('docFile');
        if (!fileInput.files.length) { fieldError('docFile','Выберите файл'); return; }
        const form = new FormData();
        form.append('region_id', state.regionId);
        form.append('title', document.getElementById('docTitle').value.trim() || fileInput.files[0].name);
        form.append('doc_type', document.getElementById('docType').value);
        const eventId = document.getElementById('docEvent').value;
        if (eventId) form.append('event_id', eventId);
        form.append('file', fileInput.files[0]);
        try {
          await api('/documents', { method: 'POST', body: form });
          toast('Загружено');
          if (!isCurrentDialog(formDialog)) return;
          closeModal();
          if (formGeneration === viewGen && state.tab === 'documents') startRender(renderDocuments);
        } catch (error) { fail(error); }
      });
    });
}

export {
  renderDocuments
};

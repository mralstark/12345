import {
  state
} from "../app.js";
import {
  api,
  idempotencyKey
} from "../core/http.js";
import {
  esc, fieldError, meHasRole,
  toast
} from "../ui/format.js";
import {
  on, screenScopeKey, startRender,
  viewGen
} from "../core/navigation.js";
import {
  closeModal, isCurrentDialog, isUiCheckpointCurrent, modal, onModalClose, pendingUiCheckpoint,
  protectDraft,
  submitOnce
} from "../ui/dialogs.js";
import {
  avatarHtml, newsPostHtml,
  renderNews
} from "./feed.js";
import {
  newsDrafts
} from "./people.js";

async function newsForm() {
  const checkpoint = pendingUiCheckpoint();
  const scope = screenScopeKey();
  let draft = newsDrafts.get(scope);
  if (draft?.sending) { toast('Публикация отправляется'); return; }
  // Подпись всегда официальная: в ленте говорит ячейка, отделение или
  // Братство. Личных записей в ней больше нет, поэтому и выбирать не из
  // чего — прежняя развилка «из личного кабинета от себя, из управления от
  // отделения» исчезла вместе с личными постами.
  const choices = [{key:'false', official:false}];
  if (meHasRole('superuser') || meHasRole('federal')) choices.unshift({key:'true', official:true});
  if (state.me.cell) choices.unshift({key:'true', official:true});
  else (state.me.regions || []).forEach((r) => choices.push({key:'region:' + r.id, official:true, regionId:r.id}));
  const identities = await Promise.all(choices.map((c) => api('/news/byline?official=' + c.official + (c.regionId ? '&region_id=' + c.regionId : ''))));
  if (!isUiCheckpointCurrent(checkpoint)) return;
  if (!draft) draft = {text:'',title:'',choice:choices[0].key,files:[],descriptions:new Map()};
  if (!choices.some(c => c.key === draft.choice)) draft.choice = choices[0].key;
  let info = identities[choices.findIndex(c => c.key === draft.choice)];
  const limit = info.photo_limit || 10;

  // Свой набор файлов вместо того, что держит поле выбора: из него нельзя
  // убрать одну лишнюю картинку — список файлов у поля только для чтения,
  // и раньше передумавшему приходилось выбирать всё заново.
  const chosen = draft.files;
  const previews = new Map(chosen.map(file => [file,URL.createObjectURL(file)]));
  const changed = () => newsDrafts.set(scope,draft);

  modal('Новость',
    // Подпись показываем так, как она будет выглядеть в ленте, — с аватаром.
    // И сразу говорим, кого потревожит уведомление: раньше об этом узнавали
    // уже после публикации.
    '<div class="field"><label>Опубликовать от лица</label><select id="newsIdentity">' +
    choices.map((c,i) => '<option value="' + c.key + '"' + (c.key === draft.choice ? ' selected' : '') + '>' + esc(identities[i].byline) + '</option>').join('') + '</select></div>' +
    '<div class="compose-as" id="newsIdentityPreview">' + avatarHtml(info.avatar, info.byline) +
    '<span class="compose-as__text"><span class="compose-as__name">' + esc(info.byline) + '</span>' +
    (info.audience ? '<span class="row__sub">' + esc(info.audience) + '</span>' : '') +
    '</span></div>' +
    '<div class="field"><label for="newsTitle">Заголовок <small>необязательно</small></label><input id="newsTitle" maxlength="256" value="' + esc(draft.title) + '"></div>' +
    '<textarea id="newsText" class="compose-text" maxlength="4000" aria-label="Текст новости" placeholder="Что нового?">' + esc(draft.text) + '</textarea>' +
    '<div class="compose-sep"></div>' +
    '<input type="file" id="newsPhotos" accept="image/jpeg,image/png,image/gif,image/webp" multiple hidden />' +
    '<div id="newsAlbum"></div><p id="newsFileErrors" class="row__sub" role="status" hidden></p><button type="button" class="btn btn--ghost" id="newsPreviewToggle" aria-expanded="false" aria-controls="newsPreview">Предпросмотр</button><div id="newsPreview" hidden></div>' +
    '<div id="newsPublishRecovery"' + (draft.error ? '' : ' hidden') + '><p id="newsPublishError" class="field-error" role="alert">' +
    esc(draft.error || '') + '</p><button type="button" class="btn btn--ghost" id="newsCheckFeed">К ленте с черновиком</button></div>' +
    '<div class="btn-row compose-actions">' +
    '<button class="btn" id="newsSave">Опубликовать</button>' +
    '<button class="btn btn--ghost" id="newsCancel">Отмена</button></div>',
    () => {
      const formDialog = document.getElementById('modal'), formGeneration = viewGen;
      const picker = document.getElementById('newsPhotos');
      const album = document.getElementById('newsAlbum');
      const publishError = formDialog.querySelector('#newsPublishError');
      const recovery = formDialog.querySelector('#newsPublishRecovery');
      formDialog.querySelector('#newsCheckFeed').onclick = () => {
        closeModal();
        startRender(renderNews);
      };
      const preview = formDialog.querySelector('#newsPreview'), toggle = formDialog.querySelector('#newsPreviewToggle');
      const hidePreview = () => { preview.hidden = true; toggle.setAttribute('aria-expanded','false'); };
      toggle.onclick = () => {
        if (!preview.hidden) {hidePreview(); return;}
        const sample = {id:0,text:draft.text,article_title:draft.title,byline:info.byline,avatar:info.avatar,created_at:new Date().toISOString(),
          photos:chosen.map(f=>({url:previews.get(f),description:draft.descriptions.get(f)||''})),reactions:[],views:0};
        preview.innerHTML = newsPostHtml(sample,[]);
        preview.querySelector('.post__more')?.remove(); preview.querySelector('.post__text')?.classList.remove('post__text--clamped');
        preview.querySelectorAll('button').forEach(b=>b.disabled=true);
        preview.hidden = false; toggle.setAttribute('aria-expanded','true');
      };
      formDialog.addEventListener('input', () => {draft.text=formDialog.querySelector('#newsText').value;draft.title=formDialog.querySelector('#newsTitle').value;changed();hidePreview();});
      document.getElementById('newsIdentity').addEventListener('change', (event) => {
        draft.choice = event.currentTarget.value; changed(); hidePreview();
        info = identities[choices.findIndex((c) => c.key === event.currentTarget.value)];
        document.getElementById('newsIdentityPreview').innerHTML = avatarHtml(info.avatar, info.byline) +
          '<span class="compose-as__text"><span class="compose-as__name">' + esc(info.byline) + '</span>' +
          (info.audience ? '<span class="row__sub">' + esc(info.audience) + '</span>' : '') + '</span>';
      });

      const drawAlbum = () => {
        if (!chosen.length) {
          album.innerHTML =
            '<button type="button" class="attach" id="attachEmpty">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="attach__icon"><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M3 16l4.5-4.5 3.5 3.5 3-3L21 17"></path><circle cx="8.5" cy="9.5" r="1.3"></circle></svg>' +
            '<span class="attach__title">Добавить фотографии</span>' +
            '<span class="attach__hint">Можно несколько сразу</span></button>';
        } else {
          album.innerHTML =
            '<div class="thumbs">' +
            chosen.map((file, index) =>
              '<span class="thumb"><img src="' + previews.get(file) + '" alt="">' +
              '<button type="button" class="thumb__drop" data-drop-photo="' + index + '" aria-label="Убрать фото ' + (index + 1) + '">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"></path></svg>' +
              '</button></span>').join('') +
            (chosen.length < limit
              ? '<button type="button" class="thumb thumb--add" id="attachMore" aria-label="Добавить ещё">' +
                '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg></button>'
              : '') +
            '</div>' +
            '<div class="row__sub compose-count">' + photoCount(chosen.length) +
            (chosen.length >= limit ? ' · это предел' : '') + '</div>' +
            chosen.map((file,i)=>'<div class="field"><label for="newsAlt' + i + '">Описание фото ' + (i+1) + '</label><input id="newsAlt' + i + '" data-photo-description="' + i + '" maxlength="500" placeholder="Что важно узнать по этому изображению?" value="' + esc(draft.descriptions.get(file)||'') + '"></div>').join('');
        }
        on('[data-photo-description]', 'input', event => {draft.descriptions.set(chosen[Number(event.currentTarget.dataset.photoDescription)],event.currentTarget.value);},album);
        on('#attachEmpty, #attachMore', 'click', () => picker.click(), album);
        on('[data-drop-photo]', 'click', (event) => {
          const index = Number(event.currentTarget.dataset.dropPhoto);
          const [gone] = chosen.splice(index, 1);
          draft.descriptions.delete(gone); changed(); hidePreview();
          URL.revokeObjectURL(previews.get(gone));
          previews.delete(gone);
          drawAlbum();
        }, album);
      };

      picker.onchange = () => {
        const errors = [], maxBytes = info.photo_max_bytes || 25 * 1024 * 1024;
        for (const file of picker.files) {
          if (chosen.length >= limit) { toast('Больше ' + limit + ' фотографий за раз нельзя'); break; }
          const supported = file.type ? /^image\/(?:jpeg|png|gif|webp)$/i.test(file.type) : /\.(?:jpe?g|png|gif|webp)$/i.test(file.name);
          if (!supported || !file.size || file.size > maxBytes) {
            const reason = !supported ? 'поддерживаются JPEG, PNG, GIF и WebP' : !file.size ? 'пустой файл' : 'файл больше ' + Math.floor(maxBytes/1048576) + ' МБ';
            errors.push(file.name + ' — ' + reason); continue;
          }
          chosen.push(file);
          previews.set(file, URL.createObjectURL(file));
        }
        const fileErrors = formDialog.querySelector('#newsFileErrors');
        fileErrors.textContent = errors.join('. '); fileErrors.hidden = !errors.length;
        // Обнуляем поле: иначе повторный выбор того же файла не вызовет
        // событие, и человек решит, что кнопка не работает.
        picker.value = ''; changed(); hidePreview();
        drawAlbum();
      };
      drawAlbum();

      onModalClose(() => previews.forEach((url) => URL.revokeObjectURL(url)));
      protectDraft(formDialog, formDialog.querySelector('#newsCancel'), () => !draft.sending &&
        (chosen.length > 0 || draft.title.trim() || draft.text.trim()), 'Закрыть черновик новости?', () => newsDrafts.delete(scope));

      submitOnce(document.getElementById('newsSave'), 'Публикую…', async () => {
        const text = document.getElementById('newsText').value.trim();
        if (!text) { fieldError('newsText','Введите текст новости'); return; }
        // multipart — текст и файлы одним запросом (api/routers/news.py::publish)
        const form = new FormData();
        form.append('text', text); form.append('title', draft.title.trim());
        const identity = choices.find((c) => c.key === document.getElementById('newsIdentity').value);
        form.append('official', String(identity.official));
        if (identity.regionId) form.append('region_id', String(identity.regionId));
        // Кабинет передаём и здесь: сервер отказывает личному, а не только
        // приложение прячет кнопку.
        form.append('personal', state.cabinetMode === 'personal' ? 'true' : 'false');
        const descriptions = chosen.map(file => draft.descriptions.get(file) || '');
        chosen.forEach((file, index) => {
          form.append('files', file);
          form.append('descriptions', descriptions[index]);
        });
        // A rejected file or an undone edit leaves the actual upload unchanged.
        const content = JSON.stringify([text, draft.title.trim(), identity.key, descriptions]);
        const attempt = draft.attempt;
        if (!attempt || attempt.content !== content || chosen.some((file, index) => file !== attempt.files[index])) {
          draft.attempt = {content, files:chosen.slice(), key:idempotencyKey()};
        }
        draft.error = '';
        recovery.hidden = true;
        draft.sending = true; newsDrafts.set(scope,draft);
        const locked = Array.from(formDialog.querySelectorAll('#newsIdentity,#newsTitle,#newsText,#newsPhotos,[data-photo-description],[data-drop-photo],#attachMore,#attachEmpty'));
        locked.forEach(el=>{el.disabled=true;});
        try {
          await api('/news', { method: 'POST', body: form, headers:{'Idempotency-Key':draft.attempt.key} });
          newsDrafts.delete(scope);
          if (isCurrentDialog(formDialog)) closeModal();
          if (formGeneration === viewGen && scope === screenScopeKey() && ['home','news'].includes(state.tab)) {
            toast('Опубликовано');
            startRender(renderNews);
          }
        } catch (error) {
          draft.error = error.message || 'Не удалось опубликовать новость. Попробуйте ещё раз.';
          if (isCurrentDialog(formDialog)) {
            publishError.textContent = draft.error;
            recovery.hidden = false;
            recovery.scrollIntoView({block:'nearest'});
          } else if (formGeneration === viewGen && scope === screenScopeKey()) {
            toast('Не удалось опубликовать. Введённые данные остались в черновике новости.');
          }
        }
        finally { draft.sending = false; locked.forEach(el=>{el.disabled=false;}); }
      });
    });
}

function photoCount(n) {
  const tail = n % 100 >= 11 && n % 100 <= 14 ? 0 : n % 10;
  const word = tail === 1 ? 'фотография' : (tail >= 2 && tail <= 4 ? 'фотографии' : 'фотографий');
  return n + ' ' + word;
}

export {
  newsForm
};

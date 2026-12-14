import { tabIcon } from '../app.js';
import { api } from '../core/http.js';
import { slideContent } from '../core/navigation.js';
import { esc } from '../ui/format.js';
import { closeModal, syncTelegramBack } from '../ui/dialogs.js';
import { bindMedia, player, still } from './ball-course-media.js';
import { courseCover, courseSteps, createTraining, progressBar } from './ball-training.js';
import { bindBeat, metronome } from './ball-beat.js';

function time(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0');
}
function button(action, label, value = '', cls = 'btn btn--ghost') {
  return '<button class="' + cls + '" type="button" data-course-action="' + action + '" data-value="' +
    esc(value) + '">' + esc(label) + '</button>';
}
const bookmark = '<svg aria-hidden="true" class="course-bookmark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">' +
  '<path d="M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4z"/></svg>';
const practiceMarks = {
  practiced: {icon:'<span class="course-tick" aria-hidden="true">' + tabIcon('check') + '</span>',
    labels:['Пройдено','Пройдено'], titles:['Отметить фрагмент как пройденный','Снять отметку о прохождении']},
  review: {icon:bookmark, labels:['На повтор','В списке'],
    titles:['Добавить в список «Хочу повторить»','Убрать из списка «Хочу повторить»']},
};
function practiceButton(action) {
  const {icon, labels} = practiceMarks[action];
  return '<button class="btn btn--ghost" type="button" data-course-action="' + action + '">' +
    icon + '<span class="course-mark-label">' + labels[0] + '</span></button>';
}
function row(action, id, label, hint, image = '') {
  return '<button type="button" class="course-row" data-course-action="' + action + '" data-value="' + esc(id) + '">' +
    (image ? '<span class="course-thumb">' + still(image, '') + '</span>' : '') +
    '<span class="course-row-copy"><strong>' + esc(label) + '</strong>' +
    (hint ? '<small>' + esc(hint) + '</small>' : '') +
    (action === 'chapter' ? '<span class="course-mark"></span>' : '') + '</span>' + tabIcon('chevron') + '</button>';
}
function back(label) {
  return '<button type="button" class="course-back" data-course-action="back" data-course-back title="' + esc(label) + '">' +
    tabIcon('arrowLeft') + '<span>' + esc(label) + '</span></button>';
}
function heading(kicker, title, summary) {
  return '<header class="course-heading">' + (kicker ? '<p>' + esc(kicker) + '</p>' : '') +
    '<h2 tabindex="-1">' + esc(title) + '</h2>' + (summary ? '<p class="course-summary">' + esc(summary) + '</p>' : '') + '</header>';
}

export function openCourse(root, course, isCurrent, leaveCourse) {
  let progress = course.progress;
  let screen = 'catalog', dance = null, chapter = null, question = null, chosen = null;
  let chapterPosition = null;
  let chapterReturn = null;
  let previousQuiz = null, pending = Promise.resolve(), clearMedia = () => {}, disposed = false;
  let generation = 0, checking = null;
  let refreshedAt = Date.now(), rehearsalIndex = 0;
  const markSaves = new Map();
  const markKey = (danceId, chapterId) => danceId + '/' + chapterId;
  const pair = course.dances.slice(0,2).map(item => item.id);
  const view = root.closest('#view');
  const live = () => !disposed && root.isConnected && isCurrent();
  const matches = (list, danceId, itemId) => progress[list].some(entry =>
    entry.dance_id === danceId && entry.item_id === itemId);
  const entries = courseSteps(course.dances);
  const training = createTraining(entries, matches);
  const tempo = new Map();
  let returnToCatalogue = null, planScroll = 0;
  const danceById = id => course.dances.find(item => item.id === id);
  const persistedChapter = item => progress.resume?.dance_id === item.id &&
    item.chapters.find(step => step.id === progress.resume.chapter_id);

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearMedia();
    observer.disconnect();
    document.removeEventListener('visibilitychange', checkOnReturn);
    window.removeEventListener('pageshow', checkOnReturn);
    syncTelegramBack();
  }
  function revoke() {
    if (!live()) return;
    if (document.querySelector('.modal .course-zoomed')) closeModal();
    dispose();
    root.replaceChildren();
    leaveCourse();
  }
  function acceptProgress(next) {
    if (next.revision <= progress.revision) return;
    progress = next;
    if (live()) showProgress();
  }
  function renew(force) {
    if (!live() || (!force && Date.now() - refreshedAt < 8 * 60 * 1000)) return null;
    if (checking) return checking;
    checking = api('/ball/course').then(fresh => {
      refreshedAt = Date.now();
      if (live()) acceptProgress(fresh.progress);
    }).finally(() => { checking = null; });
    return checking;
  }
  function checkOnReturn() {
    if (!live() || document.visibilityState === 'hidden') return;
    renew(true)?.catch(error => { if ([401,403,404].includes(error.status)) revoke(); });
  }
  const observer = new MutationObserver(() => { if (!live()) dispose(); });
  observer.observe(view, {childList:true});
  document.addEventListener('visibilitychange', checkOnReturn);
  window.addEventListener('pageshow', checkOnReturn);

  // Only accept the server's receipt. Concurrent changes on another device are merged by re-reading once.
  function save(action, danceId, itemId, value = true) {
    const change = () => api('/ball/course/progress', {method:'PUT', body:{
      action, dance_id:danceId, item_id:itemId, value, revision:progress.revision,
    }});
    const task = pending.then(async () => {
      if (!live()) return;
      // Check after earlier saves settle, including a fast next / previous pair.
      if (action === 'resume' && progress.resume?.dance_id === danceId && progress.resume?.chapter_id === itemId) return;
      try { acceptProgress(await change()); }
      catch (error) {
        if (error.status !== 409 || !live()) throw error;
        acceptProgress((await api('/ball/course')).progress);
        if (live()) acceptProgress(await change());
      }
    });
    pending = task.catch(() => {});
    return task;
  }
  function reportSaveError(error, retry, screenGeneration, target = '.course-save-status') {
    if (!live()) return;
    if ([401,403,404].includes(error.status)) { checkOnReturn(); }
    if (screenGeneration !== generation) return;
    const status = root.querySelector(target);
    status.innerHTML = '<p>Не удалось сохранить отметку.</p>' + button('retry-save','Повторить сохранение');
    status.querySelector('button').onclick = event => {
      event.stopPropagation();
      const hadFocus = document.activeElement === event.currentTarget;
      status.replaceChildren();
      retry(hadFocus);
    };
  }
  function remember(danceId, chapterId) {
    const seq = generation;
    const attempt = () => save('resume',danceId,chapterId).catch(error => reportSaveError(error,attempt,seq));
    attempt();
  }
  function rememberCatalogEntry(opener) {
    const scrollTop = window.scrollY;
    const action = opener?.dataset.courseAction;
    const value = opener?.dataset.value;
    const selector = action && '[data-course-action="' + action + '"]';
    const index = selector ? [...root.querySelectorAll(selector)].indexOf(opener) : -1;
    return (direction = '') => {
      screen = 'catalog';
      render(direction, false);
      window.scrollTo({top:scrollTop, left:0, behavior:'instant'});
      if (selector) {
        const entries = [...root.querySelectorAll(selector)];
        const entry = entries.find(button => button.dataset.value === value) || entries[Math.min(index, entries.length - 1)];
        (entry || root.querySelector('h2')).focus({preventScroll:true});
      }
    };
  }
  function showProgress() {
    if (screen === 'plan-done') {
      const focused = document.activeElement?.dataset.courseAction === 'remaining';
      root.querySelector('.dance-result').outerHTML = training.finish();
      if (focused) (root.querySelector('[data-course-action="remaining"]') ||
        root.querySelector('[data-course-action="start-plan"]')).focus({preventScroll:true});
      return;
    }
    if (screen !== 'catalog') { updateMarks(); return; }
    const active = document.activeElement;
    const opener = root.contains(active) && active.matches('[data-course-action]') ? active : null;
    rememberCatalogEntry(opener)();
  }
  function openDance(id) {
    dance = danceById(id);
    if (!dance) return;
    chapterReturn = null;
    const saved = persistedChapter(dance);

    const direction = screen === 'chapter' ? 'left' : 'right';
    chapter = null; screen = 'dance'; render(direction);
    if (!saved) remember(dance.id,null);
  }
  function openChapter(id, position = null, direction = 'right') {
    chapter = dance.chapters.find(item => item.id === id);
    if (!chapter) return;
    chapterPosition = position;
    screen = 'chapter'; render(direction);
    remember(dance.id,chapter.id);
  }
  function chapterVideoPosition() {
    const video = root.querySelector('.course-media video');
    if (!video) return chapterPosition;
    if (video.ended) return null;
    const start = chapter.clip ? 0 : chapter.start;
    const end = chapter.clip ? video.duration : Math.min(chapter.end, video.duration);
    return video.currentTime > start && video.currentTime < end ? video.currentTime : null;
  }
  function openQuestion(id, fromChapter = false) {
    const retry = screen === 'quiz' && question?.id === id;
    question = dance.questions.find(item => item.id === id);
    if (!question) return;
    if (screen !== 'quiz') previousQuiz = fromChapter ? {id:chapter.id, position:chapterVideoPosition()} : null;
    chosen = null; screen = 'quiz'; render(retry ? '' : 'right');
  }
  function catalogueHome() {
    training.reset();
    chapterReturn = previousQuiz = null;
    const restore = returnToCatalogue;
    returnToCatalogue = null;
    if (restore) restore('left');
    else { screen = 'catalog'; render('left'); }
  }
  function showPlan() {
    screen = 'plan';
    render('left', false);
    window.scrollTo({top:planScroll,left:0,behavior:'instant'});
    root.querySelector('[data-course-action="start-plan"]').focus({preventScroll:true});
  }
  function playEntry(entry, direction = 'right') {
    if (!entry) return;
    dance = entry.item;
    previousQuiz = null;
    openChapter(entry.step.id, null, direction);
  }
  function returnUp() {
    if (screen === 'plan' || screen === 'dance' || screen === 'mini') { catalogueHome(); return; }
    if (screen === 'plan-done' || (screen === 'chapter' && training.active)) { showPlan(); return; }
    if (screen === 'mini-stage') {
      if (rehearsalIndex === 0) screen = 'mini';
      else rehearsalIndex = 0;
      render('left'); return;
    }
    if (screen === 'mini-done') { screen = 'mini-stage'; render('left'); return; }
    if (screen === 'quiz' && previousQuiz) {
      const {id, position} = previousQuiz;
      previousQuiz = null;
      openChapter(id, position, 'left');
      return;
    }
    if (screen === 'chapter' && chapterReturn) {
      const restore = chapterReturn;
      chapterReturn = null;
      restore('left');
      return;
    }
    chapterReturn = null;
    screen = ['chapter','quiz','finish'].includes(screen) ? 'dance' : 'catalog';
    render('left');
  }

  function catalog() {
    const saved = progress.review.map(entry => {
      const item = danceById(entry.dance_id), step = item?.chapters.find(c => c.id === entry.item_id);
      return step ? row('saved',item.id + '/' + step.id,step.title,item.title) : '';
    }).join('');
    const dances = course.dances.map((item, index) => {
      const total = item.chapters.length;
      const count = item.chapters.filter(step => matches('practiced',item.id,step.id)).length;
      const thumb = '<span class="course-thumb">' +
        '<span aria-hidden="true">' + String(index + 1).padStart(2,'0') + '</span>' + still(item.poster, '') + '</span>';
      return '<button type="button" class="course-row dance-entry" data-course-action="dance" data-value="' +
        esc(item.id) + '">' + thumb + '<span class="course-row-copy"><strong>' + esc(item.title) + '</strong>' +
        '<small>' + time(item.duration) + (total ? ' · Пройдено ' + count + ' из ' + total : ' · Полный показ') + '</small>' +
        progressBar(count,total,'Пройдено фрагментов') + '</span>' + tabIcon(count && count === total ? 'check' : 'chevron') + '</button>';
    }).join('');
    const actions = (entries.length ? '<button class="btn btn--ghost" type="button" data-course-action="plan">' +
      tabIcon('practice') + 'Тренировка</button>' : '') +
      (pair.length === 2 ? '<button class="btn btn--ghost" type="button" data-course-action="mini" aria-label="Парная репетиция">' +
      tabIcon('people') + 'В паре</button>' : '');
    return '<div class="dance-catalog"><div class="dance-home">' + courseCover(entries,progress.resume,matches) +
      (actions ? '<div class="dance-actions">' + actions + '</div>' : '') + '</div>' +
      '<div class="dance-program"><h3>Программа</h3><div class="course-list">' + dances + '</div></div>' +
      (saved ? '<div class="dance-saved"><h3>' + bookmark + 'Хочу повторить</h3><div class="course-list">' +
        saved + '</div></div>' : '') + '</div>';
  }
  function trainingView() {
    if (screen === 'plan') return back('Все танцы') + heading('', 'Моя тренировка', '') + training.setup();
    return back('К подборке') + training.finish() + '<div class="course-next">' +
      button('start-plan','Повторить всё') + button('catalog','Все танцы') + '</div>';
  }
  function rehearsal() {
    if (screen === 'mini') {
      const field = (slot,label) => '<label class="field"><span>' + label + '</span><select ' +
        (slot === 0 ? 'data-mini-first' : 'data-mini-second') + '>' + course.dances.map(item =>
          '<option value="' + esc(item.id) + '"' + (item.id === pair[slot] ? ' selected' : '') + '>' +
          esc(item.title) + '</option>').join('') + '</select></label>';
      return back('Все танцы') + heading('','Парная репетиция','') +
        '<div class="course-pair">' + field(0,'Сначала') +
        '<button type="button" class="btn-icon" data-course-action="swap" aria-label="Поменять танцы местами">' +
        tabIcon('funding') + '</button>' + field(1,'Затем') + '</div>' +
        '<p class="course-setup-error" role="status"></p><div class="course-next">' + button('mini-start','Начать репетицию','','btn') + '</div>';
    }
    if (screen === 'mini-done') {
      return back('Ко второму танцу') + heading('','Репетиция завершена','') +
        '<div class="course-list">' + pair.map(id => row('dance',id,danceById(id).title,'')).join('') + '</div>' +
        '<div class="course-next">' + button('catalog','Все танцы','','btn') + '</div>';
    }
    const item = danceById(pair[rehearsalIndex]), first = item.chapters[0];
    return back(rehearsalIndex ? 'К первому танцу' : 'К выбору танцев') +
      progressBar(rehearsalIndex + 1, pair.length, 'Танец в паре') + heading('Танец ' + (rehearsalIndex + 1) + ' из 2',item.title,
        rehearsalIndex ? 'Договоритесь о вступлении и пройдите танец вместе.' :
        'Встаньте в исходную позицию. Если вы одни, оставьте место для партнёра.') +
      (first ? player({asset:first.clip || item.video,poster:first.still || item.poster,alt:first.still_alt,
        label:'Вспомнить начало',start:first.clip ? 0 : first.start,end:first.clip ? 0 : first.end,fragment:true}) : '') +
      (item.audio ? player({asset:item.audio,label:'Включить музыку',audio:true}) : '') + metronome() +
      '<div class="course-next">' + (rehearsalIndex ? button('mini-end','Завершить репетицию','','btn') :
        button('mini-next','Ко второму танцу','','btn')) + '</div>';
  }
  function danceOverview() {
    const steps = dance.chapters.map(item => row('chapter',item.id,item.title,
      time(item.start) + ' – ' + time(item.end), item.still)).join('');
    const passed = dance.questions.filter(item => matches('completed',dance.id,item.id)).length;
    const quiz = dance.questions.length ? '<h3>Самопроверка</h3><div class="course-list">' +
      row('start-quiz','',passed === dance.questions.length ? 'Повторить карточки' : 'Проверить движения',
          'Разобрано ' + passed + ' из ' + dance.questions.length) + '</div>' : '';
    return back('Все танцы') + heading('',dance.title,dance.summary) +
      '<div class="dance-layout"><div class="course-stage">' +
      player({asset:dance.video,poster:dance.poster,label:'Смотреть танец целиком'}) +
      (dance.audio ? player({asset:dance.audio,label:'Танцевать под музыку',audio:true}) : '') + metronome() +
      '</div><div class="dance-lessons">' + (steps ? '<h3>Разобрать по частям</h3><div class="course-list">' +
        steps + '</div>' : '') + quiz + '</div></div>';
  }
  function chapterView() {
    const i = dance.chapters.indexOf(chapter);
    const related = dance.questions.find(item => item.chapter_id === chapter.id);
    const index = training.active ? training.position : i;
    const length = training.active ? training.length : dance.chapters.length;
    const next = training.active
      ? (index + 1 < length ? button('plan-next','Дальше','','btn') : button('plan-finish','Завершить','','btn'))
      : i + 1 < length ? button('chapter','Следующий фрагмент',dance.chapters[i+1].id,'btn')
        : dance.questions.length ? button('start-quiz','К самопроверке','','btn') : button('dance','К танцу',dance.id,'btn');
    const previous = index > 0
      ? '<button type="button" data-course-action="previous" class="btn-icon" aria-label="Предыдущий фрагмент">' +
        tabIcon('arrowLeft') + '</button>' : '';
    const backLabel = training.active ? 'К подборке' : chapterReturn ? 'Все танцы' : dance.title;
    const kicker = (training.active ? dance.title + ' · ' : '') + 'Фрагмент ' + (index + 1) + ' из ' + length;
    return back(backLabel) + heading(kicker,chapter.title,'') +
      progressBar(index + 1, length, 'Положение в занятии') +
      '<div class="dance-layout"><div class="course-stage">' +
      player({asset:chapter.clip || dance.video,poster:chapter.still || dance.poster,alt:chapter.still_alt,
        label:chapterPosition === null ? 'Смотреть фрагмент' : 'Продолжить просмотр',
        start:chapter.clip ? 0 : chapter.start,end:chapter.clip ? 0 : chapter.end,resumeAt:chapterPosition,fragment:true}) +
      '</div><div class="course-practice" role="group" aria-label="Действия с фрагментом">' +
      '<div class="course-marks">' + practiceButton('review') + practiceButton('practiced') + '</div>' +
      '<div class="course-mark-status" role="status"></div>' +
      '<div class="course-instruction"><p>' + esc(chapter.tip) + '</p><h3>На репетиции</h3><p>' + esc(chapter.practice) + '</p></div>' +
      (related ? button('related','Проверить себя',related.id,'btn btn--ghost course-check') : '') +
      '<div class="course-next">' + previous + next + '</div></div></div>';
  }
  function updateMarks() {
    if (!live()) return;
    if (screen === 'plan') { training.sync(root); return; }
    if (screen === 'dance') {
      // The save may finish after the participant has returned to the dance list.
      root.querySelectorAll('[data-course-action="chapter"]').forEach(control => {
        const id = control.dataset.value;
        const practiced = matches('practiced', dance.id, id);
        const review = matches('review', dance.id, id);
        control.querySelector('.course-mark').innerHTML =
          (practiced ? '<span>Пройдено</span>' : '') +
          (review ? bookmark + '<span class="sr-only">В списке «Хочу повторить»</span>' : '');
      });
      return;
    }
    if (screen !== 'chapter') return;
    for (const [action,{labels,titles}] of Object.entries(practiceMarks)) {
      const control = root.querySelector('[data-course-action="' + action + '"]');
      if (!control) continue;
      const pressed = matches(action,dance.id,chapter.id);
      control.setAttribute('aria-pressed',String(pressed));
      const index = Number(pressed);
      control.querySelector('.course-mark-label').textContent = labels[index];
      control.title = titles[index];
    }
  }
  function showMarkStatus() {
    if (screen !== 'chapter') return;
    const mark = markSaves.get(markKey(dance.id, chapter.id));
    const status = root.querySelector('.course-mark-status');
    root.querySelectorAll('.course-practice button')
      .forEach(button => { button.disabled = Boolean(mark?.saving); });
    if (mark?.saving) status.textContent = 'Сохраняем отметку…';
    else if (mark?.error) {
      reportSaveError(mark.error, focus => saveMark(mark, focus), generation, '.course-mark-status');
    } else status.replaceChildren();
  }
  async function saveMark(mark, restoreFocus) {
    const key = markKey(mark.danceId, mark.chapterId);
    if (!live() || markSaves.get(key)?.saving) return;
    const panel = root.querySelector('.course-practice');
    mark.saving = true;
    markSaves.set(key, mark);
    showMarkStatus();
    try {
      await save(mark.action, mark.danceId, mark.chapterId, mark.value);
      markSaves.delete(key);
    } catch (error) {
      mark.saving = false;
      mark.error = error;
    }
    if (!live() || screen !== 'chapter' || markKey(dance.id, chapter.id) !== key) return;
    showMarkStatus();
    if (restoreFocus && panel === root.querySelector('.course-practice') && document.activeElement === document.body) {
      (panel.querySelector('.course-mark-status button') || panel.querySelector('[data-course-action="' + mark.action + '"]'))
        .focus({preventScroll:true});
    }
  }
  function quiz() {
    const index = dance.questions.indexOf(question);
    const options = question.options.map((option,i) => '<div class="course-option">' +
      still(option.image,option.alt || option.label,true) +
      button('answer',option.label,i,'course-choice') + '</div>').join('');
    return back(previousQuiz ? 'К фрагменту' : dance.title) +
      heading('Карточка ' + (index + 1) + ' из ' + dance.questions.length,question.prompt,'') +
      (question.clip ? player({asset:question.clip,label:'Посмотреть движение',fragment:true}) +
        (question.clip_label ? '<p class="course-caption">' + esc(question.clip_label) + '</p>' : '') : '') +
      '<div class="course-options">' + options + '</div><div class="course-answer" aria-live="polite"></div>';
  }
  function choose(index) {
    if (chosen !== null) return;
    chosen = index;
    const correct = index === question.answer;
    root.querySelectorAll('[data-course-action="answer"]').forEach((el,i) => {
      el.disabled = true;
      if (i === question.answer || i === chosen) {
        el.classList.add(i === question.answer ? 'is-correct' : 'is-chosen');
        el.insertAdjacentHTML('beforeend','<small>' + (i === question.answer ? 'Верный ответ' : 'Ваш ответ') + '</small>');
      }
    });
    const panel = root.querySelector('.course-answer');
    const i = dance.questions.indexOf(question);
    const next = dance.questions[i+1];
    panel.innerHTML = '<h3 tabindex="-1">' + (correct ? 'Верно' : 'Посмотрите ещё раз') + '</h3><p>' + esc(question.feedback) +
      '</p><h4>Попробуйте в движении</h4><p>' + esc(question.practice) + '</p><div class="course-next">' +
      (previousQuiz ? button('back','К фрагменту','','btn') : next ? button('question','Следующая карточка',next.id,'btn') :
        button('finish','К итогам','','btn')) + button('retry','Попробовать снова') + '</div>';
    panel.querySelector('h3').focus();
    if (correct && !matches('completed',dance.id,question.id)) {
      const seq = generation, danceId = dance.id, id = question.id;
      const attempt = () => save('completed',danceId,id).catch(error => reportSaveError(error,attempt,seq));
      attempt();
    }
  }
  function finish() {
    const remaining = dance.questions.filter(item => !matches('completed',dance.id,item.id));
    return back(dance.title) + heading(dance.title,'Самопроверка','Разобрано ' +
      (dance.questions.length - remaining.length) + ' из ' + dance.questions.length) +
      (remaining.length ? '<h3>Вернуться к движению</h3><div class="course-list">' +
        remaining.map(item => row('question',item.id,item.prompt,'')).join('') + '</div>' : '<p>Теперь попробуйте пройти танец по памяти вместе с партнёром.</p>') +
      '<div class="course-next">' + button('back','К танцу','','btn') + '</div>';
  }
  function render(direction = 'right', focus = true) {
    generation++;
    clearMedia();
    root.dataset.courseScreen = screen;
    const body = screen.startsWith('plan') ? trainingView() : screen.startsWith('mini') ? rehearsal() : screen === 'catalog' ? catalog() : screen === 'dance' ? danceOverview() :
      screen === 'chapter' ? chapterView() : screen === 'quiz' ? quiz() : finish();
    root.innerHTML = body + '<div class="course-save-status" role="status"></div>';
    const releaseMedia = bindMedia(root, live, error => { if (error.status === 404) checkOnReturn(); else revoke(); }, renew);
    const stopBeat = bindBeat(root, screen === 'mini-stage' ? danceById(pair[rehearsalIndex]) : dance, tempo, live);
    clearMedia = () => { stopBeat(); releaseMedia(); };
    updateMarks(); showMarkStatus(); syncTelegramBack();
    if (focus) {
      root.querySelector('h2').focus({preventScroll:true});
      root.scrollIntoView({block:'start'});
    }
    // Academy already slides in the catalog. Progress updates stay in place.
    if (direction) slideContent(root, direction, {detail:true});
  }
  root.onchange = event => {
    if (screen !== 'mini' || !event.target.matches('[data-mini-first],[data-mini-second]')) return;
    pair[event.target.hasAttribute('data-mini-first') ? 0 : 1] = event.target.value;
    const same = pair[0] === pair[1];
    root.querySelector('.course-setup-error').textContent = same ? 'Выберите два разных танца.' : '';
    root.querySelector('[data-course-action="mini-start"]').disabled = same;
  };
  root.onclick = async event => {
    const control = event.target.closest('[data-course-action]');
    if (!live() || !control || control.disabled) return;
    const action = control.dataset.courseAction, id = control.dataset.value;
    if (screen === 'catalog') returnToCatalogue = rememberCatalogEntry(control);
    switch (action) {
      case 'back': returnUp(); break;
      case 'catalog': catalogueHome(); break;
      case 'continue': {
        const entry = entries[Number(id)];
        chapterReturn = returnToCatalogue;
        playEntry(entry);
        break;
      }
      case 'plan': screen = 'plan'; render(); break;
      case 'preset': case 'pick': case 'pick-dance': case 'clear-plan':
        training.edit(root, action, id);
        break;
      case 'remaining': playEntry(training.start(true)); break;
      case 'start-plan':
        if (screen === 'plan') planScroll = window.scrollY;
        chapterReturn = null;
        playEntry(training.start());
        break;
      case 'plan-next': playEntry(training.move(1)); break;
      case 'plan-finish':
        await pending;
        if (live() && control.isConnected) { screen = 'plan-done'; render(); }
        break;
      case 'previous':
        if (training.active) playEntry(training.move(-1), 'left');
        else openChapter(dance.chapters[dance.chapters.indexOf(chapter)-1].id, null, 'left');
        break;
      case 'swap':
        pair.reverse();
        root.querySelector('[data-mini-first]').value = pair[0];
        root.querySelector('[data-mini-second]').value = pair[1];
        break;
      case 'mini': screen = 'mini'; render(); break;
      case 'mini-start': if (pair[0] !== pair[1]) { screen = 'mini-stage'; rehearsalIndex = 0; render(); } break;
      case 'mini-next': rehearsalIndex = 1; render(); break;
      case 'mini-end': screen = 'mini-done'; render(); break;
      case 'dance': openDance(id); break;
      case 'saved': {
        const [danceId,chapterId] = id.split('/');
        chapterReturn = rememberCatalogEntry(control);
        dance = danceById(danceId); openChapter(chapterId); break;
      }
      case 'chapter': openChapter(id); break;
      case 'related': case 'question': openQuestion(id,action === 'related'); break;
      case 'start-quiz': {
        const start = dance.questions.find(item => !matches('completed',dance.id,item.id)) || dance.questions[0];
        if (start) openQuestion(start.id);
        break;
      }
      case 'answer': choose(Number(id)); break;
      case 'retry': openQuestion(question.id); break;
      case 'finish':
        await pending;
        if (live() && control.isConnected) { previousQuiz = null; screen = 'finish'; render(); }
        break;
      case 'review': case 'practiced':
        await saveMark({action,danceId:dance.id,chapterId:chapter.id,value:!matches(action,dance.id,chapter.id)},
          document.activeElement === control);
        break;
    }
  };
  render('', false);
}

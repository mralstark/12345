import { tabIcon } from '../app.js';
import { esc } from '../ui/format.js';

const duration = entries => {
  const seconds = Math.round(entries.reduce((sum, {step}) => sum + Math.max(0, step.end - step.start), 0));
  return Math.floor(seconds/60) + ':' + String(seconds % 60).padStart(2, '0');
};

export function courseSteps(dances) {
  return dances.flatMap(item => item.chapters.map(step => ({item, step})));
}

export function progressBar(value, total, label) {
  return total ? '<progress class="dance-progress" aria-label="' + esc(label) + '" value="' +
    value + '" max="' + total + '">' + value + ' / ' + total + '</progress>' : '';
}

export function courseCover(entries, resume, matches) {
  const todo = entries.filter(({item,step}) => !matches('practiced', item.id, step.id));
  const pending = entries.find(({item,step}) => item.id === resume?.dance_id && step.id === resume?.chapter_id);
  const started = resume || todo.length < entries.length;
  const goal = pending && todo.includes(pending) ? pending :
    todo.find(({item}) => item.id === resume?.dance_id) || todo[0] || pending || entries[0];
  const count = entries.length - todo.length;
  const label = !started ? 'Начать' : todo.length ? 'Продолжить' : 'Повторить';
  const portion = entries.length ? Math.round(count * 100 / entries.length) : 0;
  return '<header class="dance-hero course-heading">' +
    '<div class="dance-hero-head"><h2 tabindex="-1">Танцы к балу</h2>' +
    (entries.length ? '<div class="dance-ring" role="progressbar" aria-label="Пройдено фрагментов" aria-valuemin="0" aria-valuemax="' +
      entries.length + '" aria-valuenow="' + count + '">' +
      '<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="29"/>' +
      '<circle cx="32" cy="32" r="29" pathLength="100" stroke-dasharray="' + portion + ' 100"/></svg>' +
      '<span>' + count + '<small>/' + entries.length + '</small></span></div>' : '') + '</div>' +
    (goal ? '<button type="button" class="dance-continue" data-course-action="continue" data-value="' +
      entries.indexOf(goal) + '"><span><small>' + label + ' · ' + esc(goal.item.title) + '</small><strong>' +
      esc(goal.step.title) + '</strong></span><span class="dance-go">' + tabIcon('arrowRight') + '</span></button>' : '') + '</header>';
}

// A rehearsal is a local selection of chapters, not another copy of progress.
// It only exists while this invited course is mounted. Its order is frozen
// on start, even if a bookmark is removed or another device updates a mark.
export function createTraining(entries, matches) {
  const presets = [
    ['review', 'На повтор', ({item, step}) => matches('review', item.id, step.id)],
    ['pending', 'Осталось', ({item, step}) => !matches('practiced', item.id, step.id)],
    ['all', 'Все', () => true],
  ];
  let selected = null, preset = '', queue = [], index = 0;
  function applyPreset(id) {
    const rule = presets.find(([key]) => key === id);
    if (rule) {
      preset = id;
      selected = new Set(entries.filter(rule[2]));
    }
  }
  function setup() {
    if (!selected) applyPreset(presets.find(([, , test]) => entries.some(test))[0]);
    const choices = presets.filter(([, , test]) => entries.some(test)).map(([key,title]) =>
      '<button class="chip" type="button" data-course-action="preset" data-value="' +
        key + '" aria-pressed="false">' + title + '</button>').join('');
    let previous;
    const steps = entries.map(({item,step}, i) => {
      const title = previous === item ? '' : '<h3>' + esc(item.title) + '</h3>';
      previous = item;
      return title + '<button type="button" class="dance-pick" data-course-action="pick" data-value="' + i +
        '" aria-pressed="false"><span class="dance-pick-mark">' + tabIcon('check') + '</span><span>' +
        esc(step.title) + '</span><small>' + duration([entries[i]]) + '</small></button>';
    }).join('');
    return '<div class="dance-presets chips" data-glass-segments="training" role="group" aria-label="Выбрать фрагменты">' +
      choices + '</div><div class="dance-plan-controls"><span role="status"></span>' +
      '<button type="button" data-course-action="start-plan" class="btn">Начать</button></div>' +
      '<div class="dance-picker">' + steps + '</div>';
  }
  function sync(root) {
    for (const control of root.querySelectorAll('[data-course-action="pick"]')) {
      control.setAttribute('aria-pressed',String(selected.has(entries[Number(control.dataset.value)])));
    }
    const activeSets = presets.filter(([, , test]) => entries.every(entry => selected.has(entry) === test(entry)));
    const match = activeSets.find(([key]) => key === preset) || activeSets[0];
    for (const control of root.querySelectorAll('[data-course-action="preset"]')) {
      const active = control.dataset.value === match?.[0];
      control.classList.toggle('chip--active', active);
      control.setAttribute('aria-pressed',String(active));
    }
    const controls = root.querySelector('.dance-plan-controls');
    controls.querySelector('[role=status]').textContent = selected.size
      ? 'Выбрано ' + selected.size + ' · ' + duration([...selected]) : 'Выберите фрагменты';
    controls.querySelector('button').disabled = !selected.size;
  }
  function edit(root, action, id) {
    if (action === 'preset') applyPreset(id);
    else {
      const entry = entries[Number(id)];
      if (!entry) return;
      if (selected.has(entry)) selected.delete(entry);
      else selected.add(entry);
    }
    sync(root);
  }
  function start() {
    queue = entries.filter(entry => selected.has(entry));
    index = 0;
    return queue[0];
  }
  function move(delta) {
    if (!queue[index + delta]) return null;
    index += delta;
    return queue[index];
  }
  function finish() {
    const count = queue.filter(({item,step}) => matches('practiced',item.id,step.id)).length;
    return '<div class="dance-result"><span aria-hidden="true">' + tabIcon('ball') + '</span>' +
      '<h2 tabindex="-1">Тренировка завершена</h2>' +
      '<p>Пройдено фрагментов ' + count + ' из ' + queue.length + '</p>' +
      progressBar(count,queue.length,'Пройдено в подборке') + '</div>';
  }
  return {setup, sync, edit, start, move, finish,
    reset: () => { selected = null; queue = []; },
    get active() { return queue.length > 0; },
    get position() { return index; },
    get length() { return queue.length; },
  };
}

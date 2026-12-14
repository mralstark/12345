// The pulse is generated on the device. Tempo is a practice preference,
// never inferred from playback speed or written into course progress.
export function metronome() {
  return '<div class="practice-beat" role="group" aria-label="Метроном">' +
    '<div class="beat-head"><button type="button" class="btn btn--ghost" data-beat-toggle aria-pressed="false">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M5 20 9 4h6l4 16ZM12 16l7-12M10 16h4"/></svg><span>Под счёт</span></button>' +
      '<span class="beat-dots" aria-hidden="true"></span>' +
      '<select aria-label="Долей в такте"><option value="2">2 доли</option><option value="3">3 доли</option><option value="4">4 доли</option></select></div>' +
    '<label><input type="range" min="50" max="180" step="1" aria-label="Темп в ударах в минуту"><span></span></label>' +
    '<p role="status"></p></div>';
}

export function bindBeat(root, item, settings, live) {
  const box = root.querySelector('.practice-beat');
  if (!box || !item) return () => {};
  const button = box.querySelector('button');
  const label = button.querySelector('span');
  const meter = box.querySelector('select');
  const dots = box.querySelector('.beat-dots');
  const slider = box.querySelector('input');
  const value = box.querySelector('label span');
  const status = box.querySelector('[role=status]');
  const state = settings.get(item.id) || {bpm:90, beats:/вальс/i.test(item.title) ? 3 : /польк/i.test(item.title) ? 2 : 4};
  settings.set(item.id, state);
  let audio = null, timer = null, beat = 0, next = 0;
  let running = false;
  function showMeter() {
    beat = 0;
    dots.replaceChildren(...Array.from({length:state.beats}, () => document.createElement('i')));
  }
  function showTempo() {
    value.textContent = state.bpm + ' уд/мин';
    const form = state.bpm % 100;
    const unit = form >= 11 && form <= 14 ? 'ударов' :
      form % 10 === 1 ? 'удар' : [2,3,4].includes(form % 10) ? 'удара' : 'ударов';
    slider.setAttribute('aria-valuetext',state.bpm + ' ' + unit + ' в минуту');
    slider.style.setProperty('--played', (100 * (state.bpm - slider.min) / (slider.max - slider.min)) + '%');
  }
  function stop() {
    clearTimeout(timer);
    running = false;
    button.setAttribute('aria-pressed','false');
    button.setAttribute('aria-label','Включить метроном');
    label.textContent = 'Под счёт';
    if (audio) {
      audio.close().catch(() => {});
      audio = null;
    }
    status.textContent = '';
    showMeter();
  }
  function quiet() { status.textContent = 'Звук недоступен. Следите за точками.'; }
  function pulse() {
    if (!running || !live() || document.hidden || !box.isConnected) { stop(); return; }
    for (let i=0; i<state.beats; i++) dots.children[i].classList.toggle('on', i === beat);
    if (audio?.state === 'running') {
      const t = audio.currentTime;
      const note = audio.createOscillator(), gain = audio.createGain();
      note.frequency.value = beat === 0 ? 1100 : 760;
      gain.gain.setValueAtTime(.0001,t);
      gain.gain.exponentialRampToValueAtTime(beat === 0 ? .12 : .075,t + .004);
      gain.gain.exponentialRampToValueAtTime(.0001,t + .065);
      note.connect(gain); gain.connect(audio.destination);
      note.start(t); note.stop(t + .07);
    }
    beat = (beat+1) % state.beats;
    // Keep an absolute deadline. Skip missed beats instead of playing a burst.
    const period = 60000 / state.bpm, now = performance.now();
    next += period;
    if (next < now + period / 2) next = now + period;
    timer = setTimeout(pulse, next - now);
  }
  meter.value = String(state.beats);
  slider.value = String(state.bpm);
  showTempo(); showMeter();
  slider.oninput = () => { state.bpm = Number(slider.value); showTempo(); };
  meter.onchange = () => { state.beats = Number(meter.value); showMeter(); };
  button.setAttribute('aria-label','Включить метроном');
  button.onclick = () => {
    if (running) { stop(); return; }
    if (!live() || document.hidden) return;
    root.querySelectorAll('audio,video').forEach(player => player.pause());
    button.setAttribute('aria-pressed','true');
    button.setAttribute('aria-label','Выключить метроном');
    label.textContent = 'Пауза';
    running = true;
    try {
      const Audio = window.AudioContext || window.webkitAudioContext;
      const context = audio = new Audio();
      if (context.state !== 'running') {
        context.resume().catch(() => { if (running && context === audio) quiet(); });
      }
    } catch { quiet(); }
    next = performance.now();
    pulse();
  };
  const pause = () => { if (running) stop(); };
  const onHide = () => { if (document.hidden) pause(); };
  document.addEventListener('visibilitychange',onHide);
  root.addEventListener('play',pause,true);
  return () => {
    document.removeEventListener('visibilitychange',onHide);
    root.removeEventListener('play',pause,true);
    pause();
  };
}

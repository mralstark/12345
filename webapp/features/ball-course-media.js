import { api } from '../core/http.js';
import { compactAction, esc } from '../ui/format.js';
import { modal, pushBackLayer } from '../ui/dialogs.js';
import { tg } from '../platform/host.js';

function usesApplePlayer() {
  const ua = navigator.userAgent;
  return tg?.platform === 'ios' || /iPhone|iPad|iPod/.test(ua) ||
    (/AppleWebKit.*Safari/.test(ua) && !/Chrome|Chromium|Android|Edg\//.test(ua));
}

export function still(asset, alt, zoom = false) {
  if (!asset) return '';
  const image = '<img data-course-image="' + esc(asset) + '" alt="' + esc(alt) + '" decoding="async">';
  return zoom ? '<button type="button" class="course-zoom" data-course-zoom aria-label="Увеличить кадр. ' +
    esc(alt) + '">' + image + '<span aria-hidden="true">⤢</span></button>' : image;
}

export function player({asset, poster, alt = '', label, audio = false, start = 0, end = 0, resumeAt = null, fragment = false}) {
  if (!asset) return !audio && poster ? still(poster, alt, true) : '';
  const shortLabel = audio ? 'Танцевать' : resumeAt === null ? 'Смотреть' : 'Продолжить';
  return '<div class="course-media" data-course-player="' + esc(asset) + '" data-start="' + Number(start) +
    '" data-end="' + Number(end) + '" data-resume-at="' + Number(resumeAt ?? start) + '" data-audio="' + audio + '" data-fragment="' + fragment + '">' +
    '<div class="course-cover">' + (poster ? still(poster, alt) : '') +
    '<button type="button" class="course-play" data-play title="' + esc(label) + '">' +
    compactAction(label, '▶', shortLabel) + '</button></div>' +
    '<p class="course-media-status" role="status"></p></div>';
}

const clock = seconds => Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
const point = seconds => {
  const tenths = Math.round(seconds * 10);
  return clock(tenths / 10) + (tenths % 10 ? ',' + tenths % 10 : '');
};
const symbol = paths => '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + paths + '</svg>';
let practiceSequence = 0;

// Keep native playback and the ticket flow. All practice coordinates are
// absolute media times internally, but the learner sees 0:00 at the first step.
function bindPractice(media, start, end, live) {
  const tools = document.createElement('div');
  tools.className = 'course-playback';
  tools.innerHTML =
    '<div class="practice-time"><span aria-hidden="true">0:00</span>' +
    '<input type="range" min="0" step="0.1" max="0" value="0" disabled aria-label="Позиция во фрагменте">' +
    '<span aria-hidden="true">–:––</span><button type="button" data-practice="expand" aria-expanded="false">' +
      symbol('<path d="M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5"/>') +
      symbol('<path d="M9 4v5H4m11-5v5h5M9 20v-5H4m11 5v-5h5"/>') + '</button></div>' +
    '<div class="practice-controls" role="group" aria-label="Разбор движения">' +
    '<button type="button" data-practice="play">' +
      symbol('<path fill="currentColor" d="M7 4 20 12 7 20Z"/>') +
      symbol('<path stroke-width="4" d="M8 5v14M16 5v14"/>') + '</button>' +
    '<button type="button" data-practice="rewind" aria-label="На 5 секунд назад">' +
      symbol('<path d="M3 9a9.5 9.5 0 1 1 0 6M3 4v5h5"/><path d="M15 8h-5l-.5 4H12a2.5 2.5 0 1 1-2.2 4"/>') + '</button>' +
    '<button type="button" data-practice="speed"></button>' +
    '<button type="button" data-practice="loop" aria-label="По кругу" aria-pressed="false">' +
      symbol('<path d="m15 2 4 4-4 4M19 6H7a4 4 0 0 0-4 4v2m6 10-4-4 4-4m-4 4h12a4 4 0 0 0 4-4v-2"/>') + '</button>' +
    '<button type="button" data-practice="segment"></button>' +
    '<button type="button" data-practice="mirror" aria-label="Зеркало" aria-pressed="false">' +
      symbol('<path d="M12 2v3m0 4v6m0 4v3M8 5 2 18h6ZM16 5l6 13h-6Z"/>') + '</button></div>' +
    '<p class="practice-hint" role="status"></p>';
  media.after(tools);
  const timeline = tools.querySelector('input');
  const [toggle, rewind, speed, repeat, segment, mirror] = tools.querySelectorAll('.practice-controls button');
  const expand = tools.querySelector('[data-practice="expand"]');
  const hint = tools.querySelector('.practice-hint');
  hint.id = 'practiceSegmentHint-' + (++practiceSequence);
  segment.setAttribute('aria-describedby', hint.id);
  let stop = 0, loop = false, a = null, b = null, frame = null;
  const enabled = () => live() && !media.error && stop > start;
  const label = (button, text) => {
    button.title = text;
    button.setAttribute('aria-label', text);
  };
  const seek = time => {
    if (!enabled()) return;
    media.currentTime = Math.max(start, Math.min(time, stop));
    updatePosition();
  };
  function updatePosition() {
    if (!enabled()) return;
    const position = Math.max(0, Math.min(media.currentTime, stop) - start);
    const elapsed = clock(position), duration = clock(stop - start);
    timeline.value = position;
    if (timeline.previousElementSibling.textContent !== elapsed || timeline.nextElementSibling.textContent !== duration) {
      timeline.previousElementSibling.textContent = elapsed;
      timeline.nextElementSibling.textContent = duration;
      timeline.setAttribute('aria-valuetext', elapsed + ' из ' + duration);
    }
    timeline.style.setProperty('--played', (100 * position / (stop - start)) + '%');
  }
  function updateSegment() {
    repeat.setAttribute('aria-pressed', String(loop));
    segment.setAttribute('aria-pressed', String(a !== null));
    segment.textContent = a !== null && b === null ? 'B' : 'A–B';
    label(segment, a === null ? 'Отметить начало отрезка' : b === null ? 'Отметить конец отрезка' : 'Сбросить отрезок');
    hint.textContent = a === null ? '' : b === null ? 'A ' + point(a - start) + ' · В конце нажмите B' :
      'A ' + point(a - start) + '  ·  B ' + point(b - start);
    timeline.classList.toggle('has-segment', a !== null);
    timeline.style.setProperty('--from', (a === null ? 0 : (a - start) * 100 / (stop - start)) + '%');
    timeline.style.setProperty('--to', (b === null ? 100 : (b - start) * 100 / (stop - start)) + '%');
  }
  function clearSegment() {
    a = b = null;
    loop = false;
    updateSegment();
  }
  function play() {
    if (!live()) return;
    if (media.ended || media.currentTime >= (b ?? stop)) seek(b === null ? start : a);
    media.play().catch(() => {});
  }
  function enforceBounds() {
    if (!enabled() || media.seeking) return;
    const left = b === null ? start : a, right = b ?? stop;
    // A native seek may be rounded to the closest frame.
    if (media.currentTime < left - .02) seek(left);
    else if (media.currentTime >= right && !media.paused) {
      if (!loop) media.pause();
      // While setting B, let the learner use the very last frame.
      seek(a !== null && b === null ? stop : left);
    } else if (media.currentTime > right + .02) seek(right);
  }
  function nextFrame() {
    if (frame !== null || !live() || media.paused || (!end && b === null) || !media.requestVideoFrameCallback) return;
    frame = media.requestVideoFrameCallback(() => {
      frame = null;
      enforceBounds();
      nextFrame();
    });
  }
  function cancelFrame() {
    if (frame !== null) media.cancelVideoFrameCallback?.(frame);
    frame = null;
  }
  function transport() {
    toggle.classList.toggle('is-playing', !media.paused);
    label(toggle, media.paused ? 'Воспроизвести' : 'Пауза');
    if (media.paused) cancelFrame(); else nextFrame();
  }
  function rate() {
    speed.textContent = String(media.playbackRate).replace('.', ',') + '×';
    label(speed, 'Скорость ' + speed.textContent + '. Изменить скорость');
  }
  function updateDuration() {
    if (!live()) return;
    stop = Math.min(end || media.duration, media.duration);
    if (!Number.isFinite(stop) || stop <= start) {
      stop = 0;
      timeline.disabled = rewind.disabled = segment.disabled = true;
      return;
    }
    if (a !== null && (a >= stop || b > stop)) clearSegment();
    timeline.max = stop - start;
    timeline.disabled = rewind.disabled = segment.disabled = false;
    updatePosition();
    updateSegment();
    transport();
  }
  media.addEventListener('loadedmetadata', updateDuration);
  media.addEventListener('durationchange', updateDuration);
  media.addEventListener('timeupdate', () => { enforceBounds(); updatePosition(); });
  media.addEventListener('seeked', enforceBounds);
  media.addEventListener('play', () => { enforceBounds(); transport(); });
  media.addEventListener('pause', transport);
  media.addEventListener('ended', () => {
    if (enabled() && loop) { seek(b === null ? start : a); play(); }
  });
  media.addEventListener('ratechange', rate);
  toggle.onclick = () => media.paused ? play() : media.pause();
  rewind.onclick = () => seek(Math.max(b === null ? start : a, media.currentTime - 5));
  speed.onclick = () => {
    const value = media.playbackRate === 1 ? .75 : media.playbackRate === .75 ? .5 : 1;
    media.defaultPlaybackRate = media.playbackRate = value;
    rate();
  };
  repeat.onclick = () => {
    if (loop) clearSegment();
    else {
      a = b = null;
      loop = true;
      updateSegment();
      if (media.ended) play();
    }
  };
  // Don't race the user's drag with playback. End the gesture even when the
  // pointer leaves the track, and never restart a video on a discarded screen.
  let drag = null;
  timeline.onpointerdown = event => {
    if (!enabled() || !event.isPrimary || event.button !== 0 || drag || media.paused) return;
    media.pause();
    const gesture = drag = new AbortController();
    const finish = up => {
      if (up.pointerId !== event.pointerId) return;
      gesture.abort();
      drag = null;
      if (enabled() && !document.hidden && up.type === 'pointerup') play();
    };
    const options = {capture:true, signal:gesture.signal};
    document.addEventListener('pointerup', finish, options);
    document.addEventListener('pointercancel', finish, options);
  };
  timeline.oninput = () => {
    const time = start + Number(timeline.value);
    // Keep an active loop while scrubbing near its edges. A–B resets it.
    seek(b === null ? time : Math.max(a, Math.min(time, b)));
  };
  segment.onclick = () => {
    if (!enabled()) return;
    if (b !== null) { clearSegment(); return; }
    const time = Math.min(stop, Math.max(media.currentTime, start));
    if (a === null) {
      if (stop - time < .5) { hint.textContent = 'Для начала отрезка перемотайте назад'; return; }
      loop = false;
      a = time;
    } else if (time - a < .5) {
      clearSegment();
      return;
    } else {
      b = time;
      loop = true;
      seek(a);
      play();
      nextFrame();
    }
    updateSegment();
  };
  // Keep the native element in place: moving it into a modal can restart
  // a protected stream and discard the user's loop, speed and position.
  const box = media.closest('.course-media');
  let releaseBack = null, scrollTop = 0;
  const background = [];
  function onEscape(event) {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    collapse();
  }
  function collapse(restore = true) {
    if (!releaseBack) return;
    releaseBack();
    releaseBack = null;
    document.removeEventListener('keydown', onEscape);
    box.classList.remove('practice-focus');
    for (const element of background.splice(0)) element.inert = false;
    media.controls = !media.classList.contains('practice-mirror');
    label(expand, 'Развернуть плеер');
    expand.setAttribute('aria-expanded', 'false');
    if (restore && live()) {
      window.scrollTo({top:scrollTop, behavior:'instant'});
      expand.focus({preventScroll:true});
    }
  }
  label(expand, 'Развернуть плеер');
  expand.onclick = () => {
    if (releaseBack) return collapse();
    if (!live() || !box.closest('#view')) return;
    scrollTop = window.scrollY;
    for (let node = box; node && node.id !== 'view'; node = node.parentElement) {
      for (const sibling of node.parentElement.children) {
        if (sibling === node || sibling.inert) continue;
        background.push(sibling);
        sibling.inert = true;
      }
    }
    releaseBack = pushBackLayer(collapse);
    document.addEventListener('keydown', onEscape);
    box.classList.add('practice-focus');
    media.controls = false;
    label(expand, 'Свернуть плеер');
    expand.setAttribute('aria-expanded', 'true');
    expand.focus({preventScroll:true});
  };
  mirror.onclick = () => {
    // Mirroring the native controls would reverse their glyphs and timeline.
    const reflected = media.classList.toggle('practice-mirror');
    media.controls = !reflected && !releaseBack;
    mirror.setAttribute('aria-pressed', String(reflected));
  };
  media.addEventListener('click', () => { if (!media.controls) toggle.click(); });
  rewind.disabled = segment.disabled = true;
  mirror.title = 'Зеркало'; rewind.title = 'На 5 секунд назад'; repeat.title = 'По кругу';
  transport();
  updateSegment();
  rate();
  return () => { drag?.abort(); collapse(false); cancelFrame(); tools.remove(); };
}

const mediaPath = asset => '/api/ball/course/media/' + encodeURIComponent(asset);

// Keep grants in this course instance only. One pending or ready grant may
// travel from a visible catalogue row to the selected dance, never to storage.
function playbackGrant(tickets, asset) {
  let grant = tickets.get(asset);
  if (!grant) {
    grant = {controller:new AbortController(), url:null, expiresAt:0, pending:null};
    tickets.set(asset, grant);
  }
  // Use an already issued ticket on tap, leaving 30 s for startup and the
  // first range requests. Count network time against the server's lifetime.
  const requestedAt = Date.now();
  if (!grant.pending && (!grant.url || requestedAt + 30_000 >= grant.expiresAt)) {
    grant.url = null;
    grant.pending = api('/ball/course/playback/' + encodeURIComponent(asset), {
      cache:'no-store', signal:grant.controller.signal,
    }).then(lease => {
      const url = new URL(lease.url, location.origin);
      if (url.origin !== location.origin || url.pathname !== mediaPath(asset) || url.username || url.password ||
          url.hash || [...url.searchParams.keys()].join() !== 'ticket' || !url.searchParams.get('ticket') ||
          !Number.isFinite(lease.expires_in) || lease.expires_in <= 0) {
        throw new Error('Не удалось получить запись.');
      }
      grant.expiresAt = requestedAt + lease.expires_in * 1000;
      grant.url = url.pathname + url.search;
      return grant.url;
    }).finally(() => { grant.pending = null; });
  }
  return grant;
}

// Each screen owns its downloads and object URLs. Nothing is written to browser storage.
export function bindMedia(root, current, onDenied, renew, tickets, playNow) {
  const controller = new AbortController();
  const files = new Map(), urls = new Set();
  const live = () => current() && !controller.signal.aborted;
  const ticketFirst = usesApplePlayer();
  function prepare(asset) {
    if (!live() || document.hidden) return;
    playbackGrant(tickets, asset).pending?.catch(error => {
      if (live() && [401,403,404].includes(error.status)) onDenied(error);
    });
  }
  // On Apple WebViews a fetch between the tap and play() can lose activation.
  // Warm only the small grants, never the recordings themselves.
  const previews = ticketFirst ? root.querySelectorAll('[data-course-preview]') : [];
  let observer = null;
  if (previews.length) {
    const visible = new Set();
    const warm = row => prepare(row.dataset.coursePreview);
    if (window.IntersectionObserver) {
      observer = new IntersectionObserver(entries => {
        for (const {target, isIntersecting} of entries) {
          if (isIntersecting) { visible.add(target); warm(target); }
          else visible.delete(target);
        }
      });
    }
    for (const row of previews) {
      if (observer) observer.observe(row);
      else { visible.add(row); warm(row); }
      row.addEventListener('pointerdown', () => warm(row), {signal:controller.signal, passive:true});
      row.addEventListener('focus', () => warm(row), {signal:controller.signal});
    }
    document.addEventListener('visibilitychange', () => visible.forEach(warm), {signal:controller.signal});
  }
  function getAsset(id) {
    if (!files.has(id)) {
      const request = api('/ball/course/media/' + encodeURIComponent(id), {
        responseType:'blob', signal:controller.signal, cache:'no-store',
      }).then(blob => {
        if (!live()) throw new Error('Экран закрыт');
        const url = URL.createObjectURL(blob);
        urls.add(url);
        return url;
      }).catch(error => {
        files.delete(id);
        if (live() && [401,403,404].includes(error.status)) onDenied(error);
        throw error;
      });
      files.set(id, request);
    }
    return files.get(id);
  }
  root.querySelectorAll('[data-course-image]').forEach(image => {
    const zoom = image.closest('[data-course-zoom]');
    if (zoom) zoom.disabled = true;
    async function load() {
      try {
        const url = await getAsset(image.dataset.courseImage);
        if (!live() || !image.isConnected) return;
        image.src = url;
        if (zoom) {
          zoom.disabled = false;
          zoom.onclick = () => modal('Кадр из показа', '<img class="course-zoomed" src="' +
            esc(url) + '" alt="' + esc(image.alt) + '">');
        }
      } catch (_) {
        if (!live() || !image.isConnected) return;
        if (image.closest('.course-thumb')) { image.hidden = true; return; }
        const retry = document.createElement('button');
        retry.type = 'button'; retry.className = 'course-retry-frame';
        retry.textContent = 'Загрузить кадр ещё раз';
        const holder = zoom || image;
        holder.after(retry);
        retry.onclick = () => { retry.remove(); load(); };
      }
    }
    load();
  });
  // Native controls can resume the video while the separate music track
  // is playing. Keep only the most recently selected source audible.
  let selectedPlayer = null;
  const suspend = () => {
    // Cancel pending autoplay too. Returning must never restart the music.
    selectedPlayer = null;
    root.querySelectorAll('audio,video').forEach(node => node.pause());
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspend();
  }, {signal:controller.signal});
  window.addEventListener('pagehide', suspend, {signal:controller.signal});
  if (tg?.onEvent && tg.offEvent) {
    tg.onEvent('deactivated', suspend);
    controller.signal.addEventListener('abort', () => tg.offEvent('deactivated', suspend), {once:true});
  }
  root.addEventListener('play', event => {
    if (!event.target.matches('audio,video') || event.target.paused) return;
    if (document.hidden || tg?.isActive === false) { suspend(); return; }
    selectedPlayer = event.target;
    root.querySelectorAll('audio,video').forEach(other => {
      if (other !== selectedPlayer) other.pause();
    });
  }, {capture:true, signal:controller.signal});
  root.querySelectorAll('[data-course-player]').forEach(container => {
    const trigger = container.querySelector('[data-play]');
    const status = container.querySelector('[role=status]');
    const cover = container.querySelector('.course-cover');
    const asset = container.dataset.coursePlayer;
    const start = Number(container.dataset.start), end = Number(container.dataset.end);
    const audio = container.dataset.audio === 'true';
    let activePlayer = null;
    let lastPosition = Number(container.dataset.resumeAt) || start;
    if (ticketFirst && asset !== playNow) prepare(asset);
    function playRecording() {
      const returnFocus = document.activeElement === trigger;
      trigger.disabled = true;
      status.textContent = 'Загружаем запись…';
      root.querySelectorAll('video,audio').forEach(other => other.pause());
      const media = document.createElement(audio ? 'audio' : 'video');
      selectedPlayer = activePlayer = media;
      media.controls = true; media.playsInline = true; media.preload = 'auto';
      media.setAttribute('aria-label', trigger.title);
      const connected = () => live() && container.isConnected && activePlayer === media;
      media.onloadedmetadata = () => {
        if (!connected()) return;
        if (Number.isFinite(media.duration) && start >= media.duration) { failed(); return; }
        if (lastPosition > 0 && lastPosition < media.duration) media.currentTime = lastPosition;
      };
      cover.hidden = true;
      cover.after(media);
      const clearTools = !audio && container.dataset.fragment === 'true' ? bindPractice(media, start, end, connected) : null;
      if (clearTools) controller.signal.addEventListener('abort', clearTools, {once:true});
      if (returnFocus) (container.querySelector('[data-practice="play"]') || media).focus({preventScroll:true});
      media.addEventListener('timeupdate', () => {
        if (connected() && !media.error && media.readyState >= 1) lastPosition = Math.max(start, media.currentTime);
      });
      let triedTicket = false, triedBlob = false, recovering = false, needsTap = false;
      const requestPlay = () => {
        if (!connected() || document.hidden) return;
        media.play().catch(error => {
          if (connected() && error.name === 'NotAllowedError') {
            needsTap = true;
            const manual = document.createElement('button');
            manual.type = 'button';
            manual.className = 'course-play';
            manual.innerHTML = compactAction(trigger.title, '▶', audio ? 'Слушать' : 'Смотреть');
            manual.onclick = () => {
              media.focus({preventScroll:true});
              requestPlay();
            };
            status.replaceChildren(manual);
          }
        });
      };
      const startPlayer = src => {
        if (!connected()) return;
        media.src = src;
        if (selectedPlayer === media) requestPlay();
      };
      const failed = () => {
        const restore = container.contains(document.activeElement);
        activePlayer = null;
        tickets.get(asset)?.controller.abort();
        tickets.delete(asset);
        media.onerror = null; media.pause(); media.remove();
        if (clearTools) {
          controller.signal.removeEventListener('abort', clearTools);
          clearTools();
        }
        cover.hidden = false; trigger.disabled = false;
        status.textContent = 'Запись недоступна. Нажмите, чтобы повторить.';
        if (restore) trigger.focus({preventScroll:true});
      };
      media.onerror = async () => {
        if (!connected() || recovering) return;
        // A failed system WebKit player is discarded; retry creates a fresh native element.
        if (ticketFirst) { failed(); return; }
        recovering = true;
        try {
          if (!triedTicket || (!triedBlob && Date.now() >= tickets.get(asset)?.expiresAt)) {
            triedTicket = true;
            // Some system players use a separate cookie jar. Give only this file a short-lived URL.
            const grant = playbackGrant(tickets, asset);
            startPlayer(grant.url || await grant.pending);
          } else if (!triedBlob) {
            triedBlob = true;
            const blobUrl = await getAsset(asset);
            if (connected()) startPlayer(blobUrl);
          } else failed();
        } catch (error) {
          if (connected()) {
            if ([401,403,404].includes(error.status)) onDenied(error);
            failed();
          }
        } finally { recovering = false; }
      };
      media.addEventListener('loadedmetadata', () => { if (connected() && !needsTap) status.textContent = ''; });
      media.addEventListener('playing', () => { if (connected()) status.textContent = ''; });
      // Assign and play within the tap itself so iOS retains user activation.
      // Renew the ordinary media cookie early when returning to a long-open lesson.
      if (ticketFirst) {
        const grant = playbackGrant(tickets, asset);
        if (grant.url) startPlayer(grant.url);
        else grant.pending.then(startPlayer).catch(error => {
          if (!connected()) return;
          if ([401,403,404].includes(error.status)) onDenied(error);
          failed();
        });
        return;
      }
      const refresh = renew(false);
      if (refresh) refresh.catch(error => {
        if (connected() && [401,403,404].includes(error.status)) onDenied(error);
      });
      startPlayer(mediaPath(asset));
    }
    trigger.onclick = playRecording;
    if (!audio && asset === playNow) playRecording();
  });
  return nextAsset => {
    controller.abort();
    observer?.disconnect();
    for (const [asset, grant] of tickets) {
      if (asset === nextAsset) continue;
      grant.controller.abort();
      tickets.delete(asset);
    }
    root.querySelectorAll('audio,video').forEach(media => {
      media.onerror = null; media.pause(); media.removeAttribute('src'); media.load();
    });
    urls.forEach(url => URL.revokeObjectURL(url));
    urls.clear(); files.clear();
  };
}

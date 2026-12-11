import { api } from '../core/http.js';
import { compactAction, esc } from '../ui/format.js';
import { modal } from '../ui/dialogs.js';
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
  if (!asset) return '';
  const shortLabel = audio ? 'Танцевать' : resumeAt === null ? 'Смотреть' : 'Продолжить';
  return '<div class="course-media" data-course-player="' + esc(asset) + '" data-start="' + Number(start) +
    '" data-end="' + Number(end) + '" data-resume-at="' + Number(resumeAt ?? start) + '" data-audio="' + audio + '" data-fragment="' + fragment + '">' +
    '<div class="course-cover">' + (poster ? still(poster, alt) : '') +
    '<button type="button" class="course-play" data-play title="' + esc(label) + '">' +
    compactAction(label, '▶', shortLabel) + '</button></div>' +
    '<p class="course-media-status" role="status"></p></div>';
}

// Each screen owns its downloads and object URLs. Nothing is written to browser storage.
export function bindMedia(root, current, onDenied, renew) {
  const controller = new AbortController();
  const files = new Map(), urls = new Set();
  const live = () => current() && !controller.signal.aborted;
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
  root.querySelectorAll('[data-course-player]').forEach(container => {
    const trigger = container.querySelector('[data-play]');
    const status = container.querySelector('[role=status]');
    const cover = container.querySelector('.course-cover');
    const asset = container.dataset.coursePlayer;
    const nativeSrc = '/api/ball/course/media/' + encodeURIComponent(asset);
    const ticketFirst = usesApplePlayer();
    const start = Number(container.dataset.start), end = Number(container.dataset.end);
    let activePlayer = null, ticket = null, ticketExpiresAt = 0, pendingTicket = null;
    let lastPosition = Number(container.dataset.resumeAt) || start;
    function requestTicket() {
      if (!pendingTicket) pendingTicket = api('/ball/course/playback/' + encodeURIComponent(asset), {
        cache:'no-store', signal:controller.signal,
      }).then(lease => {
        const url = new URL(lease.url, location.origin);
        if (url.origin !== location.origin || url.pathname !== nativeSrc || url.username || url.password ||
            url.hash || [...url.searchParams.keys()].join() !== 'ticket' || !url.searchParams.get('ticket') ||
            !Number.isFinite(lease.expires_in) || lease.expires_in <= 0) {
          throw new Error('Не удалось получить запись.');
        }
        ticketExpiresAt = Date.now() + lease.expires_in * 1000;
        ticket = url.pathname + url.search;
        return ticket;
      }).finally(() => { pendingTicket = null; });
      return pendingTicket;
    }
    // Load only a small access grant. The native player and video requests start on the user's tap.
    if (ticketFirst) requestTicket().catch(error => {
      if (live() && [401,403,404].includes(error.status)) onDenied(error);
    });
    trigger.onclick = () => {
      trigger.disabled = true;
      status.textContent = 'Загружаем запись…';
      root.querySelectorAll('video,audio').forEach(other => other.pause());
      const audio = container.dataset.audio === 'true';
      const media = document.createElement(audio ? 'audio' : 'video');
      activePlayer = media;
      media.controls = true; media.playsInline = true; media.preload = 'auto';
      media.setAttribute('aria-label', trigger.textContent.trim());
      const replay = () => {
        media.currentTime = start;
        media.play().catch(() => {});
      };
      let loop = false;
      media.onloadedmetadata = () => {
        if (lastPosition > 0 && lastPosition < media.duration) media.currentTime = lastPosition;
      };
      media.addEventListener('timeupdate', () => {
        if (!media.error && media.currentTime > 0) lastPosition = media.currentTime;
        if (!end || media.paused) return;
        if (media.currentTime < start - .1) media.currentTime = start;
        if (media.currentTime >= end) {
          if (loop) replay();
          else { media.pause(); media.currentTime = start; }
        }
      });
      media.addEventListener('ended', () => { if (loop) replay(); });
      cover.hidden = true;
      cover.after(media);
      let tools;
      if (!audio && container.dataset.fragment === 'true') {
        tools = document.createElement('div'); tools.className = 'course-playback';
        tools.innerHTML = '<button type="button" aria-pressed="false">Замедлить до 0,75×</button>' +
          '<button type="button" aria-pressed="false">По кругу</button>';
        const [slower, repeat] = tools.children;
        slower.onclick = () => {
          media.playbackRate = media.playbackRate === 1 ? .75 : 1;
          slower.setAttribute('aria-pressed', String(media.playbackRate !== 1));
        };
        repeat.onclick = () => {
          loop = !loop; repeat.setAttribute('aria-pressed', String(loop));
          if (loop && media.ended) replay();
        };
        media.after(tools);
      }
      let triedTicket = false, triedBlob = false, recovering = false;
      const connected = () => live() && container.isConnected && activePlayer === media;
      const startPlayer = src => {
        if (!connected()) return;
        media.src = src;
        media.play().catch(error => {
          if (connected() && error.name === 'NotAllowedError') {
            status.textContent = 'Для воспроизведения нажмите ▶ в плеере.';
          }
        });
      };
      const failed = () => {
        activePlayer = null; ticket = null; media.onerror = null; media.remove(); tools?.remove();
        cover.hidden = false; trigger.disabled = false;
        status.textContent = 'Запись не загрузилась. Проверьте соединение и нажмите ещё раз.';
      };
      media.onerror = async () => {
        if (!connected() || recovering) return;
        // A failed system WebKit player is discarded; retry creates a fresh native element.
        if (ticketFirst) { failed(); return; }
        recovering = true;
        try {
          if (!triedTicket || (!triedBlob && Date.now() >= ticketExpiresAt)) {
            triedTicket = true;
            // Some system players use a separate cookie jar. Give only this file a short-lived URL.
            startPlayer(await requestTicket());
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
      media.addEventListener('loadedmetadata', () => { status.textContent = ''; });
      media.addEventListener('playing', () => { status.textContent = ''; });
      // Assign and play within the tap itself so iOS retains user activation.
      // Renew the ordinary media cookie early when returning to a long-open lesson.
      if (ticketFirst) {
        if (ticket && Date.now() + 85_000 < ticketExpiresAt) startPlayer(ticket);
        else requestTicket().then(startPlayer).catch(error => {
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
      startPlayer(nativeSrc);
    };
  });
  return () => {
    controller.abort();
    root.querySelectorAll('audio,video').forEach(media => {
      media.onerror = null; media.pause(); media.removeAttribute('src'); media.load();
    });
    urls.forEach(url => URL.revokeObjectURL(url));
    urls.clear(); files.clear();
  };
}

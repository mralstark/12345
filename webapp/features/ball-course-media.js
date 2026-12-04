import { api } from '../core/http.js';
import { esc } from '../ui/format.js';
import { modal } from '../ui/dialogs.js';

export function still(asset, alt, zoom = false) {
  if (!asset) return '';
  const image = '<img data-course-image="' + esc(asset) + '" alt="' + esc(alt) + '" decoding="async">';
  return zoom ? '<button type="button" class="course-zoom" data-course-zoom aria-label="Увеличить кадр. ' +
    esc(alt) + '">' + image + '<span aria-hidden="true">⤢</span></button>' : image;
}

export function player({asset, poster, alt = '', label, audio = false, start = 0, end = 0, fragment = false}) {
  if (!asset) return '';
  return '<div class="course-media" data-course-player="' + esc(asset) + '" data-start="' + Number(start) +
    '" data-end="' + Number(end) + '" data-audio="' + audio + '" data-fragment="' + fragment + '">' +
    '<div class="course-cover">' + (poster ? still(poster, alt) : '') +
    '<button type="button" class="course-play" data-play><span aria-hidden="true">▶</span> ' + esc(label) + '</button></div>' +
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
    let activePlayer = null;
    trigger.onclick = () => {
      trigger.disabled = true;
      status.textContent = 'Загружаем запись…';
      root.querySelectorAll('video,audio').forEach(other => other.pause());
      const audio = container.dataset.audio === 'true';
      const media = document.createElement(audio ? 'audio' : 'video');
      activePlayer = media;
      media.controls = true; media.playsInline = true; media.preload = 'auto';
      media.setAttribute('aria-label', trigger.textContent.trim());
      const start = Number(container.dataset.start), end = Number(container.dataset.end);
      const replay = () => {
        media.currentTime = start;
        media.play().catch(() => {});
      };
      let loop = false;
      media.onloadedmetadata = () => { if (start > 0) media.currentTime = start; };
      media.addEventListener('timeupdate', () => {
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
      const asset = container.dataset.coursePlayer;
      const nativeSrc = '/api/ball/course/media/' + encodeURIComponent(asset);
      let retries = 0, recovering = false;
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
        activePlayer = null; media.onerror = null; media.remove(); tools?.remove();
        cover.hidden = false; trigger.disabled = false;
        status.textContent = 'Запись не загрузилась. Проверьте соединение и нажмите ещё раз.';
      };
      media.onerror = async () => {
        if (!connected() || recovering) return;
        recovering = true;
        try {
          if (retries === 0) {
            retries++;
            // A long-open lesson can outlive the private streaming cookie.
            await renew(true);
            if (connected()) startPlayer(nativeSrc);
          } else if (retries === 1) {
            retries++;
            // Embedded clients which reject cookies may still use the host's Authorization header.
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
      // Renew early for the next Range requests, and retry after renewal on expiry.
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

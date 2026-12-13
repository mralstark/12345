/* Authenticated, same-origin attachments. Object URLs belong to the current room. */
(() => {
  'use strict';
  const fileTypes = 'image/jpeg,image/png,image/webp,image/gif,.pdf,.docx,.xlsx,.pptx,.txt,.csv';
  const audioTypes = 'audio/webm,audio/ogg,audio/mp4,audio/mpeg,audio/wav,.m4a,.mp3';
  function problem(status) {
    if (status === 413) return 'Файл слишком большой. Выберите файл меньшего размера.';
    if (status === 429) return 'Слишком много загрузок. Повторите через минуту.';
    if (status === 401 || status === 403 || status === 404) return 'Доступ к этому файлу закрыт.';
    if (status === 415 || status === 422)
      return 'Сервис не смог прочитать этот формат. Выберите другой файл.';
    return 'Не удалось передать файл. Проверьте соединение и повторите.';
  }
  function size(bytes) {
    return bytes < 1024 * 1024
      ? Math.max(1, Math.round(bytes / 1024)) + ' КБ'
      : (bytes / (1024 * 1024)).toLocaleString('ru-RU', {maximumFractionDigits: 1}) + ' МБ';
  }
  function media(ctx, roomId, signal) {
    const base = '/api/messenger/conversations/' + roomId + '/attachments';
    const urls = new Set();
    let activeRecorder = null,
      stream = null,
      timer = null,
      generation = 0;
    function releaseStreams() {
      clearTimeout(timer);
      if (stream) stream.getTracks().forEach((track) => track.stop());
      stream = null;
    }
    function cancelRecording() {
      generation++;
      if (activeRecorder && activeRecorder.state !== 'inactive') activeRecorder.stop();
      activeRecorder = null;
      releaseStreams();
    }
    function release(url) {
      if (urls.delete(url)) URL.revokeObjectURL(url);
    }
    function objectURL(blob) {
      const url = URL.createObjectURL(blob);
      urls.add(url);
      return url;
    }
    signal.addEventListener(
      'abort',
      () => {
        cancelRecording();
        for (const url of urls) release(url);
      },
      {once: true}
    );
    async function record(maxSeconds, formats, finished, failed) {
      if (!window.MediaRecorder || !navigator.mediaDevices?.getUserMedia)
        throw new Error('В этом браузере можно прикрепить готовую аудиозапись.');
      cancelRecording();
      const request = generation;
      const device = await navigator.mediaDevices.getUserMedia({audio: true}).catch(() => {
        throw new Error('Нет доступа к микрофону. Разрешите запись в настройках или прикрепите аудиофайл.');
      });
      if (signal.aborted || generation !== request) {
        device.getTracks().forEach((track) => track.stop());
        return false;
      }
      stream = device;
      const mime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((t) =>
        MediaRecorder.isTypeSupported(t)
      );
      if (!mime) {
        releaseStreams();
        throw new Error('Формат микрофона не поддерживается. Прикрепите готовый аудиофайл.');
      }
      let rec;
      try {
        rec = new MediaRecorder(stream, {mimeType: mime, audioBitsPerSecond: 64000});
      } catch (_) {
        releaseStreams();
        throw new Error('Не удалось начать запись. Прикрепите готовый аудиофайл.');
      }
      const chunks = [];
      activeRecorder = rec;
      rec.ondataavailable = (event) => {
        if (event.data.size && request === generation) chunks.push(event.data);
      };
      rec.onstop = async () => {
        if (request !== generation || signal.aborted) return;
        releaseStreams();
        activeRecorder = null;
        if (!chunks.length) {
          failed('Запись пуста. Попробуйте ещё раз.');
          return;
        }
        const type = mime.split(';')[0],
          blob = new Blob(chunks, {type});
        if (formats.includes(type)) {
          const ext = mime.startsWith('audio/mp4') ? '.m4a' : mime.startsWith('audio/ogg') ? '.ogg' : '.webm';
          finished(new File([blob], 'Голосовое сообщение' + ext, {type}));
          return;
        }
        try {
          const file = await toWav(blob, maxSeconds);
          if (request === generation && !signal.aborted) finished(file);
        } catch (_) {
          if (request === generation && !signal.aborted)
            failed('Не удалось подготовить запись. Прикрепите готовый WAV-файл.');
        }
      };
      rec.onerror = () => {
        cancelRecording();
        if (!signal.aborted) failed('Запись прервалась. Можно записать ещё раз или прикрепить файл.');
      };
      try {
        rec.start(500);
      } catch (_) {
        cancelRecording();
        throw new Error('Микрофон недоступен. Прикрепите аудиофайл.');
      }
      timer = setTimeout(() => {
        if (rec.state === 'recording') rec.stop();
      }, maxSeconds * 1000);
      return true;
    }
    function stop() {
      // The WebView can suspend queued onstop callbacks while backgrounded.
      // Release the physical microphone synchronously, keeping the recorded chunks.
      try {
        if (activeRecorder?.state === 'recording') activeRecorder.stop();
      } finally {
        releaseStreams();
      }
    }
    function upload(file, kind, progress, extraSignal) {
      return new Promise((resolve, reject) => {
        if (signal.aborted || extraSignal?.aborted || !ctx.current()) {
          reject(new Error('Загрузка отменена.'));
          return;
        }
        const xhr = new XMLHttpRequest();
        const abort = () => xhr.abort();
        const cleanup = () => {
          signal.removeEventListener('abort', abort);
          extraSignal?.removeEventListener('abort', abort);
        };
        xhr.open('POST', base + '?kind=' + encodeURIComponent(kind));
        Object.entries(ctx.headers()).forEach(([key, value]) => xhr.setRequestHeader(key, value));
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
        xhr.setRequestHeader('X-Upload-Name', encodeURIComponent(file.name));
        xhr.timeout = 120000;
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) progress(Math.round((100 * event.loaded) / event.total));
        };
        xhr.onload = () => {
          cleanup();
          let data;
          try {
            data = JSON.parse(xhr.responseText);
          } catch (_) {}
          if (xhr.status >= 200 && xhr.status < 300 && data?.id) {
            resolve(data);
            return;
          }
          const error = new Error(typeof data?.detail === 'string' ? data.detail : problem(xhr.status));
          error.status = xhr.status;
          reject(error);
        };
        xhr.onabort = () => {
          cleanup();
          reject(new Error('Загрузка отменена.'));
        };
        xhr.onerror = xhr.ontimeout = () => {
          cleanup();
          reject(new Error(problem(0)));
        };
        signal.addEventListener('abort', abort, {once: true});
        extraSignal?.addEventListener('abort', abort, {once: true});
        xhr.send(file);
      });
    }
    async function get(file) {
      if (!ctx.current() || signal.aborted) throw new Error('Откройте разговор ещё раз.');
      const response = await fetch(base + '/' + encodeURIComponent(String(file.id)), {
        signal,
        headers: ctx.headers(),
        credentials: 'same-origin',
        cache: 'no-store'
      });
      if (!response.ok) {
        const error = new Error(problem(response.status));
        error.status = response.status;
        throw error;
      }
      const blob = await response.blob();
      if (signal.aborted || !ctx.current()) throw new Error('Разговор закрыт.');
      return objectURL(blob);
    }
    return {get, upload, record, stop, cancelRecording, objectURL, release};
  }
  async function toWav(blob, seconds) {
    // Narrow, bounded mono PCM fallback for installations without a compressed-audio decoder.
    const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Offline) throw new Error('wav');
    const rate = 16000,
      decoder = new Offline(1, 1, rate);
    const decoded = await decoder.decodeAudioData(await blob.arrayBuffer());
    const frames = Math.min(decoded.length, Math.ceil(rate * seconds)),
      bytes = new ArrayBuffer(44 + frames * 2),
      view = new DataView(bytes);
    const word = (pos, value) => {
      for (let i = 0; i < value.length; i++) view.setUint8(pos + i, value.charCodeAt(i));
    };
    word(0, 'RIFF');
    view.setUint32(4, 36 + frames * 2, true);
    word(8, 'WAVE');
    word(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    word(36, 'data');
    view.setUint32(40, frames * 2, true);
    const samples = decoded.getChannelData(0);
    for (let i = 0; i < frames; i++) {
      const n = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(44 + i * 2, n < 0 ? n * 32768 : n * 32767, true);
    }
    return new File([bytes], 'Голосовое сообщение.wav', {type: 'audio/wav'});
  }
  window.CabinetMessengerMedia = {create: media, size, fileTypes, audioTypes};
})();

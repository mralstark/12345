import {
  renderCabinetSwitch, renderTabs,
  state
} from "../app.js";
import {
  api
} from "../core/http.js";
import {
  esc, fail,
  toast
} from "../ui/format.js";
import {
  on, setView,
  startRender
} from "../core/navigation.js";
import {
  closeModal,
  modal
} from "../ui/dialogs.js";


// --- Прежние достижения и награды: данные сохранены ---------------------------
// Персонаж — не собирается из частей, а выбирается из готовых образов
// (картинки отдаёт бэкенд, см. api/routers/character.py::OUTFITS).

const TIER_LABELS = { bronze: 'Бронза', silver: 'Серебро', gold: 'Золото' };
// Образы с видео вместо статичной картинки — файлы {id}_wave.mp4 (жест,
// играет один раз при входе) и {id}_idle.mp4 (дальше зацикленный кадр)
// в webapp/avatars/. У остальных образов таких файлов нет.
const VIDEO_OUTFITS = ['polo', 'ataman'];

// Радар «к чему тяготеет» — N осей (ролей) по кругу, значения 0-100.
function buildRadarSvg(points) {
  const n = points.length;
  if (!n) return '';
  const width = 280, height = 240, cx = width / 2, cy = height / 2, r = 60;
  const angleFor = (i) => -Math.PI / 2 + (i * 2 * Math.PI) / n;
  const ringPoints = (frac) => points.map((_, i) => {
    const a = angleFor(i);
    return (cx + Math.cos(a) * r * frac).toFixed(1) + ',' + (cy + Math.sin(a) * r * frac).toFixed(1);
  }).join(' ');
  const grid = [0.33, 0.66, 1].map((f) =>
    '<polygon points="' + ringPoints(f) + '" fill="none" stroke="var(--border)" stroke-width="1"/>').join('');
  const axes = points.map((_, i) => {
    const a = angleFor(i);
    const x = (cx + Math.cos(a) * r).toFixed(1), y = (cy + Math.sin(a) * r).toFixed(1);
    return '<line x1="' + cx + '" y1="' + cy + '" x2="' + x + '" y2="' + y + '" stroke="var(--border)" stroke-width="1"/>';
  }).join('');
  const dataPoly = points.map((p, i) => {
    const a = angleFor(i);
    const frac = Math.max(0, Math.min(100, p.value)) / 100;
    return (cx + Math.cos(a) * r * frac).toFixed(1) + ',' + (cy + Math.sin(a) * r * frac).toFixed(1);
  }).join(' ');
  const labels = points.map((p, i) => {
    const a = angleFor(i);
    const cosA = Math.cos(a);
    const lx = (cx + cosA * (r + 28)).toFixed(1), ly = (cy + Math.sin(a) * (r + 28)).toFixed(1);
    return '<text x="' + lx + '" y="' + ly + '" text-anchor="middle" dominant-baseline="middle" font-size="12" fill="var(--hint)">' +
      esc(p.label) + '</text>';
  }).join('');
  return '<svg class="radar-svg" role="img" aria-label="Прогресс по направлениям Академии" viewBox="0 0 ' + width + ' ' + height + '">' +
    grid + axes +
    '<polygon points="' + dataPoly + '" fill="var(--button)" fill-opacity="0.16" stroke="var(--button)" stroke-width="2"/>' +
    labels + '</svg>';
}

// Группировка плоского списка заданий по роли — порядок ролей как при
// первом упоминании внутри списка (бэкенд уже отдаёт их стабильно).
function groupQuestsByBranch(quests) {
  const groups = [];
  const byLabel = {};
  quests.forEach((q) => {
    const label = q.branch_label || 'Другое';
    if (!byLabel[label]) {
      byLabel[label] = { label, quests: [] };
      groups.push(byLabel[label]);
    }
    byLabel[label].quests.push(q);
  });
  return groups;
}

function outfitPickerModal(data) {
  const cards = data.outfits.map((o) => {
    const locked = !o.unlocked;
    return (
      '<div class="outfit-card' + (locked ? ' outfit-card--locked' : '') +
      (o.id === data.active_outfit ? ' outfit-card--active' : '') + '"' +
      (locked ? '' : ' data-outfit="' + o.id + '"') + '>' +
      '<img src="' + o.image + '" alt="' + esc(o.label) + '">' +
      '<div class="outfit-card__label">' + esc(o.label) + '</div>' +
      (locked ? '<div class="outfit-card__hint">🔒 ' + esc(o.hint || '') + '</div>' : '') +
      '</div>'
    );
  }).join('');

  modal('Выбор образа',
    '<div class="outfit-grid">' + cards + '</div>' +
    '<div class="btn-row"><button class="btn btn--ghost" id="outfitClose">Закрыть</button></div>',
    () => {
      document.getElementById('outfitClose').onclick = closeModal;
      on('[data-outfit]', 'click', async (event) => {
        const outfit = event.currentTarget.dataset.outfit;
        try {
          await api('/character/me/avatar', { method: 'PATCH', body: { outfit } });
          closeModal();
          toast('Образ выбран');
          startRender(renderCharacter);
        } catch (error) { fail(error); }
      });
    });
}

function renderAvatarMeta(data, active) {
  const questsCompleted = data.quests.filter((q) => q.completed).length;
  return esc(active.label) +
    (data.tier ? ' · Уровень: ' + TIER_LABELS[data.tier] : '') +
    '<br>⭐ ' + data.stars;
}

function renderQuestsCard(data) {
  const branchTabs = data.branches.map((b) =>
    '<button type="button" class="chip' + (b.id === state.lobbyBranch ? ' chip--active' : '') +
    '" data-lobby-branch="' + b.id + '">' + esc(b.label) +
    (data.quests.some((q) => q.branch_id === b.id && q.is_unread) ? ' <span class="dot dot--alert"></span>' : '') + '</button>'
  ).join('');

  const branchQuests = data.academy_enabled ? data.quests.filter((q) => q.branch_id === state.lobbyBranch) : data.quests.filter((q) => q.claimable_stars > 0);
  const questsHtml = branchQuests.map((q) => {
    const pct = q.next_target ? Math.max(0, Math.min(100, Math.round((q.count / q.next_target) * 100))) : 100;
    return '<div class="row quest quest--personal" data-personal-quest="' + q.id + '" data-notice-token="' + (q.notice_token || '') + '"><div class="row__main"><div class="row__title">' + (q.is_unread ? '<span class="dot dot--alert" aria-label="Новое"></span> ' : '') + esc(q.title) + '</div>' +
      (q.description ? '<div class="row__sub quest-description">' + esc(q.description) + '</div>' : '') +
      '<div class="quest-bar"><div class="quest-bar__fill" style="width:' + pct + '%"></div></div>' +
      '<div class="row__sub">' + esc(q.progress_label) + '</div>' +
      (q.pending_count ? '<div class="quest-review">⏳ Выполнение отправлено на проверку</div>' : '') +
      (q.assigned && data.academy_enabled ? '<div class="quest-assigned">Задание выдано руководителем' +
        (q.assignment_note ? '<br>' + esc(q.assignment_note) : '') + '</div>' : '') +
      '</div>' +
      '<div class="row__side">' +
      (q.claimable_stars > 0
        ? '<button class="btn btn--small btn--claim" data-claim-quest="' + q.id + '">Получить <span class="reward-badge">' + q.claimable_stars + ' ⭐</span></button>'
        : q.next_target !== null && data.academy_enabled
          ? (q.pending_count
            ? '<span class="reward-badge reward-badge--pending">Проверяется</span>'
            : '<button class="btn btn--small btn--ghost" data-submit-quest="' + q.id + '">Сдать</button>')
          : '') +
      (q.reward_outfit ? '<div class="reward-skin"><img src="' + q.reward_outfit.image + '" alt="' + esc(q.reward_outfit.label) + '"><span>' + esc(q.reward_outfit.label) + '</span></div>' : '') +
      '</div></div>';
  }).join('');

  const legacy = (data.legacy_quests || []).map((q) => '<div class="row quest" data-personal-quest="' + q.id + '" data-notice-token="' + (q.notice_token || '') + '"><div class="row__main">' + (q.is_unread ? '<span class="dot dot--alert" aria-label="Новое"></span> ' : '') + esc(q.title) + '<div class="row__sub">Награда за прежнее задание</div></div><button class="btn btn--small" data-claim-quest="' + q.id + '">Получить ' + q.claimable_stars + ' ⭐</button></div>').join('');
  return (data.academy_enabled ? '<div class="chips" style="margin-bottom:var(--space-12)">' + branchTabs + '</div>' : '<p>Сохранились ваши образы, баланс и заработанные награды.</p>') +
    (questsHtml || '<div class="empty">' + (data.academy_enabled ? 'Заданий пока нет' : 'Все награды получены') + '</div>') + (legacy ? '<h3>Прежние награды</h3>' + legacy : '');
}

function wireQuestsCard(data) {
  // Only acknowledge entries actually rendered in this branch, never later arrivals.
  const shown = new Set(Array.from(document.querySelectorAll('[data-personal-quest]')).map((el) => Number(el.dataset.personalQuest)));
  const unread = data.quests.concat(data.legacy_quests || []).filter((q) => shown.has(q.id) && q.is_unread && q.notice_token);
  if (unread.length) api('/character/me/seen', {method:'POST', body:{items:unread.map((q) => ({quest_id:q.id, token:q.notice_token}))}}).then(async () => {
    unread.forEach((q) => { q.is_unread = false; });
    document.querySelectorAll('[data-personal-quest]').forEach((el) => {
      if (unread.some((q) => q.id === Number(el.dataset.personalQuest) && q.notice_token === el.dataset.noticeToken)) {
        const dot = el.querySelector('.dot--alert'); if (dot) dot.remove();
      }
    });
    document.querySelectorAll('[data-lobby-branch]').forEach((el) => {
      if (!data.quests.some((q) => q.branch_id === el.dataset.lobbyBranch && q.is_unread)) {
        const dot = el.querySelector('.dot--alert'); if (dot) dot.remove();
      }
    });
    const freshMe = await api('/me');
    state.me = freshMe; renderTabs(); renderCabinetSwitch();
  }).catch(() => {});
  on('[data-lobby-branch]', 'click', async (event) => {
    const branchId = event.currentTarget.dataset.lobbyBranch;
    state.lobbyBranch = branchId;
    document.getElementById('questsCard').innerHTML = renderQuestsCard(data);
    wireQuestsCard(data);
  });
  on('[data-claim-quest]', 'click', async (event) => {
    const questId = Number(event.currentTarget.dataset.claimQuest);
    try {
      await api('/character/me/quests/' + questId + '/claim', { method: 'POST' });
      toast('Звёзды получены');
      const fresh = await api('/character/me');
      const active = fresh.outfits.find((o) => o.id === fresh.active_outfit) || fresh.outfits[0];
      document.getElementById('avatarMeta').innerHTML = renderAvatarMeta(fresh, active);
      document.getElementById('questsCard').innerHTML = renderQuestsCard(fresh);
      wireQuestsCard(fresh);
    } catch (error) { fail(error); }
  });
  on('[data-submit-quest]', 'click', (event) => {
    const questId = Number(event.currentTarget.dataset.submitQuest);
    const quest = data.quests.find((q) => q.id === questId);
    modal('Сдать задание',
      '<p>' + esc(quest.title) + '</p><div class="field"><label>Короткий комментарий</label>' +
      '<textarea id="questSubmitNote" placeholder="Что сделано, где и когда"></textarea></div>' +
      '<div class="btn-row"><button class="btn" id="questSubmitSave">Отправить</button>' +
      '<button class="btn btn--ghost" id="questSubmitCancel">Отмена</button></div>', () => {
        document.getElementById('questSubmitCancel').onclick = closeModal;
        document.getElementById('questSubmitSave').onclick = async () => {
          try {
            await api('/character/me/quests/' + questId + '/submit', { method: 'POST', body: {
              note: document.getElementById('questSubmitNote').value.trim() || null,
            }});
            closeModal(); toast('Отправлено на проверку'); startRender(renderCharacter);
          } catch (error) { fail(error); }
        };
      });
  });
}

async function renderCharacter(gen) {
  let data = await api('/character/me');

  if (!state.lobbyBranch || !data.branches.some((b) => b.id === state.lobbyBranch)) {
    const withClaimable = data.branches.find((b) => b.claimable_stars > 0);
    state.lobbyBranch = (withClaimable || data.branches[0] || {}).id || null;
  }
  const active = data.outfits.find((o) => o.id === data.active_outfit) || data.outfits[0];

  // Жест приветствия пока сделан только для части образов (см.
  // VIDEO_OUTFITS) — играет при каждом входе во вкладку «Академия», затем
  // плавно сменяется idle-циклом. У остальных образов такого кадра нет,
  // просто картинка. Видео живёт в #avatarHolder, который переключение
  // вкладок ролей ниже не трогает — иначе оно бы перезапускалось при
  // каждом клике.
  const showWave = VIDEO_OUTFITS.indexOf(active.id) !== -1 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  setView(
    '<div class="card character-portrait">' +
    '<div id="avatarHolder" class="character-portrait__frame">' +
    (showWave
      ? '<video src="/static/avatars/' + active.id + '_wave.mp4" poster="' + esc(active.image) + '" id="avatarWaveVideo" autoplay muted playsinline style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:1;transition:opacity var(--motion-media-fade) var(--system-ease)"></video>' +
        '<video src="/static/avatars/' + active.id + '_idle.mp4" poster="' + esc(active.image) + '" id="avatarIdleVideo" muted playsinline loop style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity var(--motion-media-fade) var(--system-ease)"></video>'
      : '<img src="' + active.image + '" alt="' + esc(active.label) + '" class="avatar-idle" style="width:100%;height:100%;object-fit:cover;display:block">') +
    '</div>' +
    '<div class="row__sub" id="avatarMeta">' + renderAvatarMeta(data, active) + '</div>' +
    '<button class="btn" id="avatarEdit">Сменить образ</button>' +
    '</div>' +
    (data.academy_enabled ? '<div class="card academy-progress"><div class="card__title">Мой прогресс</div>' +
    '<div class="row__sub">Диаграмма показывает развитие твоих навыков при выполнении заданий</div>' + buildRadarSvg(data.radar) + '</div>' : '') +
    '<div class="card character-quests"><div class="card__title">' + (data.academy_enabled ? 'Задания' : 'Награды') + '</div><div id="questsCard">' + renderQuestsCard(data) + '</div></div>'
  , gen);

  if (showWave) {
    const waveVideo = document.getElementById('avatarWaveVideo');
    const idleVideo = document.getElementById('avatarIdleVideo');
    waveVideo.addEventListener('ended', () => {
      waveVideo.style.opacity = '0';
      idleVideo.style.opacity = '1';
      idleVideo.play().catch(() => {});
    });
  }

  document.getElementById('avatarEdit').onclick = () => outfitPickerModal(data);
  wireQuestsCard(data);
}

export {
  buildRadarSvg,
  groupQuestsByBranch
};

// leaderboard.js - display separate single-player and multiplayer leaderboards

const LEADERBOARD_MODES = {
  SINGLE_PLAYER: 'singleplayer',
  MULTIPLAYER: 'multiplayer'
};

let currentLeaderboardMode = LEADERBOARD_MODES.SINGLE_PLAYER;
// Drop late answers from an older tab so a slow request cannot overwrite the
// list of the tab that is open now.
let refreshSeq = 0;

// Player names are plain text. Escape them before they go into HTML so a name
// like <img onerror=...> is shown as text and never runs as code.
function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

// Never render an email address as a player name, even from old rows.
function publicLeaderboardName(value) {
  if (window.LRPublicNames && typeof window.LRPublicNames.displayName === 'function') {
    return window.LRPublicNames.displayName(value, 'Player');
  }
  const text = typeof value === 'string' ? value.trim() : '';
  return text && !/[@＠]/.test(text)
    ? text.replace(/[^A-Za-z0-9_. -]/g, '').replace(/\s+/g, ' ').slice(0, 20).trim() || 'Player'
    : 'Player';
}

const TIER_CLASSES = {
  bronze: 'bronze',
  silver: 'silver',
  gold: 'gold',
  platinum: 'platinum',
  diamond: 'diamond',
  master: 'master',
  grandmaster: 'grandmaster',
};

function medalFor(index) {
  return ['🥇', '🥈', '🥉'][index] || String(index + 1);
}

// Highlight your own row. Accounts use uid; the name is only a fallback for
// rows that have no uid.
function isCurrentUser(row) {
  const me = window.currentUser;
  if (!me || !row) return false;
  if (row.uid) return row.uid === me.uid;
  return Boolean(row.username && me.username && row.username === me.username);
}

document.addEventListener('DOMContentLoaded', () => {
  const openBtn = document.getElementById('leaderboard-btn');
  const modal = document.getElementById('leaderboard');
  const closeBtn = document.getElementById('lb-close');
  const listEl = document.getElementById('lb-list');
  const tabButtons = document.querySelectorAll('.lb-tab-btn');
  const multiplayerTab = document.querySelector('.lb-tab-btn[data-mode="multiplayer"]');

  if (!window.CONFIG?.ENABLE_MULTIPLAYER && multiplayerTab) {
    multiplayerTab.classList.add('hidden');
  }

  if (!window.CONFIG?.ENABLE_LEADERBOARDS) {
    openBtn?.classList.add('hidden');
    return;
  }

  function syncTabs() {
    tabButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === currentLeaderboardMode);
    });
  }

  async function refreshSinglePlayer(seq) {
    console.log('[LEADERBOARD] refreshing single-player');
    listEl.innerHTML = '<li class="lb-loading">Loading single-player scores...</li>';
    try {
      const rows = await window.fbFetchTopScores(10);
      if (seq !== refreshSeq) return;
      console.log('[LEADERBOARD] loaded single-player scores', { count: rows.length });
      if (!rows.length) {
        listEl.innerHTML = '<li class="lb-empty">No scores yet - be the first!</li>';
        return;
      }
      listEl.innerHTML = '';
      rows.forEach((r, i) => {
        const li = document.createElement('li');
        li.className = 'lb-row' + (i < 3 ? ' lb-top' : '');
        const isMe = isCurrentUser(r);
        const you = isMe ? ' <span class="lb-you">You</span>' : '';
        li.innerHTML = `
          <span class="lb-rank">${medalFor(i)}</span>
          <span class="lb-name${isMe ? ' lb-me' : ''}">${escapeHtml(publicLeaderboardName(r.username))}${you}</span>
          <span class="lb-score">${escapeHtml(r.score)}m</span>
        `;
        listEl.appendChild(li);
      });
    } catch (err) {
      if (seq !== refreshSeq) return;
      listEl.innerHTML = '<li class="lb-empty">Could not load scores</li>';
      console.error(err);
    }
  }

  async function refreshMultiplayer(seq) {
    console.log('[LEADERBOARD] refreshing multiplayer');
    listEl.innerHTML = '<li class="lb-loading">Loading top ranked players...</li>';
    try {
      const rows = await window.fbFetchMultiplayerLeaderboard(10);
      if (seq !== refreshSeq) return;
      console.log('[LEADERBOARD] loaded multiplayer leaderboard', { count: rows.length });
      if (!rows.length) {
        listEl.innerHTML = '<li class="lb-empty">No ranked players yet</li>';
        return;
      }
      listEl.innerHTML = '';
      rows.forEach((r, i) => {
        const li = document.createElement('li');
        li.className = 'lb-row lb-mp' + (i < 3 ? ' lb-top' : '');
        const isMe = isCurrentUser(r);
        const wins = Number(r.rankedWins) || 0;
        const losses = Number(r.rankedLosses) || 0;
        const games = Number(r.rankedGames) || (wins + losses);
        const winRate = games ? Math.round((wins / games) * 100) : 0;
        const elo = Number.isFinite(Number(r.elo)) ? Number(r.elo) : 1000;
        const tierName = String(r.rank || 'Bronze').trim() || 'Bronze';
        const tierClass = TIER_CLASSES[tierName.toLowerCase()];
        const tier = `<span class="lb-tier${tierClass ? ' lb-tier-' + tierClass : ''}">${escapeHtml(tierName)}</span>`;
        const you = isMe ? ' <span class="lb-you">You</span>' : '';
        li.innerHTML = `
          <span class="lb-rank">${medalFor(i)}</span>
          <span class="lb-mp-main">
            <span class="lb-name${isMe ? ' lb-me' : ''}">${escapeHtml(publicLeaderboardName(r.username))}${you}</span>
            <span class="lb-mp-sub">${tier}<span>${wins}W ${losses}L</span><span>${winRate}% win rate</span></span>
          </span>
          <span class="lb-mp-right">
            <span class="lb-elo">${escapeHtml(elo)}<span class="lb-elo-unit"> ELO</span></span>
            <span class="lb-games">${games} game${games === 1 ? '' : 's'}</span>
          </span>
        `;
        listEl.appendChild(li);
      });
    } catch (err) {
      if (seq !== refreshSeq) return;
      listEl.innerHTML = '<li class="lb-empty">Could not load leaderboard</li>';
      console.error(err);
    }
  }

  async function refresh() {
    const seq = ++refreshSeq;
    let mode = currentLeaderboardMode;
    if (mode === LEADERBOARD_MODES.MULTIPLAYER && !window.CONFIG?.ENABLE_MULTIPLAYER) {
      currentLeaderboardMode = LEADERBOARD_MODES.SINGLE_PLAYER;
      syncTabs();
      mode = LEADERBOARD_MODES.SINGLE_PLAYER;
    }
    if (mode === LEADERBOARD_MODES.MULTIPLAYER) await refreshMultiplayer(seq);
    else await refreshSinglePlayer(seq);
  }

  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      currentLeaderboardMode = btn.dataset.mode;
      syncTabs();
      refresh();
    });
  });

  openBtn?.addEventListener('click', async () => {
    modal.classList.remove('hidden');
    await refresh();
  });

  closeBtn?.addEventListener('click', () => modal.classList.add('hidden'));
});

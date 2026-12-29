// leaderboard.js - display separate single-player and multiplayer leaderboards

const LEADERBOARD_MODES = {
  SINGLE_PLAYER: 'singleplayer',
  MULTIPLAYER: 'multiplayer'
};

let currentLeaderboardMode = LEADERBOARD_MODES.SINGLE_PLAYER;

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

  async function refreshSinglePlayer() {
    console.log('[LEADERBOARD] refreshing single-player');
    listEl.innerHTML = '<li class="lb-loading">Loading single-player scores...</li>';
    try {
      const rows = await window.fbFetchTopScores(10);
      console.log('[LEADERBOARD] loaded single-player scores', { count: rows.length });
      if (!rows.length) {
        listEl.innerHTML = '<li class="lb-empty">No scores yet - be the first!</li>';
        return;
      }
      listEl.innerHTML = '';
      const medals = ['🥇', '🥈', '🥉'];
      rows.forEach((r, i) => {
        const li = document.createElement('li');
        li.className = 'lb-row' + (i < 3 ? ' lb-top' : '');
        const isMe = window.currentUser && r.username === window.currentUser.username;
        li.innerHTML = `
          <span class="lb-rank">${medals[i] || (i + 1)}</span>
          <span class="lb-name${isMe ? ' lb-me' : ''}">${escapeHtml(r.username)}</span>
          <span class="lb-score">${escapeHtml(r.score)}m</span>
        `;
        listEl.appendChild(li);
      });
    } catch (err) {
      listEl.innerHTML = '<li class="lb-empty">Could not load scores</li>';
      console.error(err);
    }
  }

  async function refreshMultiplayer() {
    console.log('[LEADERBOARD] refreshing multiplayer');
    listEl.innerHTML = '<li class="lb-loading">Loading top ranked players...</li>';
    try {
      const rows = await window.fbFetchMultiplayerLeaderboard(10);
      console.log('[LEADERBOARD] loaded multiplayer leaderboard', { count: rows.length });
      if (!rows.length) {
        listEl.innerHTML = '<li class="lb-empty">No ranked players yet</li>';
        return;
      }
      listEl.innerHTML = '';
      const medals = ['🥇', '🥈', '🥉'];
      rows.forEach((r, i) => {
        const li = document.createElement('li');
        li.className = 'lb-row lb-mp' + (i < 3 ? ' lb-top' : '');
        const isMe = window.currentUser && r.username === window.currentUser.username;
        const wins = Number(r.rankedWins || 0);
        const games = Number(r.rankedGames || 0);
        const winRate = games ? (wins / games) * 100 : 0;
        li.innerHTML = `
          <span class="lb-rank">${medals[i] || (i + 1)}</span>
          <span class="lb-name${isMe ? ' lb-me' : ''}">${escapeHtml(r.username)}</span>
          <span class="lb-stat">${escapeHtml(r.elo)} ELO</span>
          <span class="lb-stat">${escapeHtml(r.rank || 'Bronze')}</span>
          <span class="lb-stat">${wins}W</span>
          <span class="lb-stat">${games}G</span>
          <span class="lb-stat">${winRate.toFixed(0)}%</span>
        `;
        listEl.appendChild(li);
      });
    } catch (err) {
      listEl.innerHTML = '<li class="lb-empty">Could not load leaderboard</li>';
      console.error(err);
    }
  }

  async function refresh() {
    if (currentLeaderboardMode === LEADERBOARD_MODES.MULTIPLAYER) {
      if (!window.CONFIG?.ENABLE_MULTIPLAYER) {
        currentLeaderboardMode = LEADERBOARD_MODES.SINGLE_PLAYER;
      } else {
        await refreshMultiplayer();
        return;
      }
    }
    await refreshSinglePlayer();
  }

  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      tabButtons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentLeaderboardMode = btn.dataset.mode;
      refresh();
    });
  });

  openBtn?.addEventListener('click', async () => {
    modal.classList.remove('hidden');
    await refresh();
  });

  closeBtn?.addEventListener('click', () => modal.classList.add('hidden'));
});
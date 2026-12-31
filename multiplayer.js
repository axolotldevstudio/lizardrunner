const mpStatus = document.getElementById('mp-status');
const mpConnectBtn = document.getElementById('mp-connect-btn');
const mpFindBtn = document.getElementById('mp-find-btn');
const mpCancelBtn = document.getElementById('mp-cancel-btn');
const mpBackBtn = document.getElementById('mp-back-btn');
const mpServerInput = document.getElementById('mp-server');
const mpLogList = document.getElementById('mp-log-list');
const mpRankedBtn = document.getElementById('mp-ranked-btn');
const mpCasualBtn = document.getElementById('mp-casual-btn');
const mpRankedProfile = document.getElementById('mp-ranked-profile');
const mpRoomPanel = document.getElementById('mp-room-panel');
const mpSocialRow = document.getElementById('mp-social-row');
const mpRoomCodeEl = document.getElementById('mp-room-code');
const mpRoomPlayersEl = document.getElementById('mp-room-players');
const mpRoomHintEl = document.getElementById('mp-room-hint');
const mpRoomStartBtn = document.getElementById('mp-room-start-btn');
const mpRoomCopyBtn = document.getElementById('mp-room-copy-btn');
const mpRoomLeaveBtn = document.getElementById('mp-room-leave-btn');
const mpCreateRoomBtn = document.getElementById('mp-create-room-btn');
const mpJoinRoomBtn = document.getElementById('mp-join-room-btn');
const mpRoomCodeInput = document.getElementById('mp-room-code-input');
const mpFriendInput = document.getElementById('mp-friend-input');
const mpFriendAddBtn = document.getElementById('mp-friend-add-btn');
const mpFriendsList = document.getElementById('mp-friends-list');
const mpHistoryList = document.getElementById('mp-history-list');

const FRIENDS_KEY = 'lizardrun_friends';
const HISTORY_KEY = 'lizardrun_mp_history';
const LIVE_MATCH_KEY = 'lizardrun_mp_live';
const RESUME_TOKEN_KEY = 'lizardrun_mp_resume_token';
const FRIENDS_MAX = 20;
const HISTORY_MAX = 8;

let socket = null;
let connected = false;
let matchId = null;
let waiting = false;
let selectedMode = 'casual';
let connectingPromise = null;
let leftScreenWhileConnecting = false;
let spectating = false;
let lobbyState = null;
let pendingRoomCode = null;
let pendingWatchId = null;
let liveResumeTimer = null;
let friendsOnline = [];

// Guests (including players on Newgrounds) get a friendly temporary name so
// matches do not show every guest as "Player".
function getGuestName() {
  try {
    let name = localStorage.getItem('lizardrun_guest_name');
    if (!name) {
      name = 'Lizard' + String(Math.floor(1000 + Math.random() * 9000));
      localStorage.setItem('lizardrun_guest_name', name);
    }
    return name;
  } catch (e) {
    return '';
  }
}

function readJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const value = JSON.parse(raw);
    return value == null ? fallback : value;
  } catch (e) {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {}
}

// ── Local match history ───────────────────────────────────────────
function loadHistory() {
  const list = readJsonStorage(HISTORY_KEY, []);
  return Array.isArray(list) ? list.slice(0, HISTORY_MAX) : [];
}

function renderHistory() {
  if (!mpHistoryList) return;
  mpHistoryList.textContent = '';
  const list = loadHistory();
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'mp-hint';
    li.textContent = 'No online matches yet.';
    mpHistoryList.appendChild(li);
    return;
  }
  list.forEach((entry) => {
    const li = document.createElement('li');
    const left = document.createElement('span');
    const rivals = Array.isArray(entry.rivals) && entry.rivals.length ? entry.rivals.join(', ') : 'Bot';
    const outcome = entry.won ? 'Win' : 'Loss';
    left.textContent = `${outcome} vs ${rivals} · ${Math.floor(Number(entry.score) || 0)}m`;
    const right = document.createElement('span');
    right.className = 'mp-hint';
    const when = new Date(Number(entry.at) || Date.now());
    right.textContent = `${entry.mode === 'ranked' ? 'Ranked' : 'Casual'} · ${when.getMonth() + 1}/${when.getDate()}`;
    li.appendChild(left);
    li.appendChild(right);
    mpHistoryList.appendChild(li);
  });
}

function recordMatchHistory(result) {
  try {
    if (!result || spectating) return;
    const myId = window.multiplayer?.playerId || null;
    const players = Array.isArray(result.players) ? result.players : [];
    const me = players.find((p) => p.id === myId);
    if (!me) return;
    const rivals = players
      .filter((p) => p.id !== myId)
      .map((p) => String(p.username || 'Player').slice(0, 20));
    const entry = {
      at: Date.now(),
      mode: result.mode === 'ranked' ? 'ranked' : 'casual',
      won: Array.isArray(result.winnerIds) && result.winnerIds.includes(myId),
      reason: result.reason || '',
      score: Math.floor(Number(me.score) || 0),
      rivals: rivals.slice(0, 3),
      players: players.length,
    };
    writeJsonStorage(HISTORY_KEY, [entry, ...loadHistory()].slice(0, HISTORY_MAX));
    renderHistory();
  } catch (e) {}
}

// ── Friends list (saved on this device; presence comes from the server) ──
function sanitizeFriendName(value) {
  return String(value || '').trim().replace(/[^A-Za-z0-9_. -]/g, '').replace(/\s+/g, ' ').slice(0, 20).trim();
}

function loadFriends() {
  const list = readJsonStorage(FRIENDS_KEY, []);
  if (!Array.isArray(list)) return [];
  return list.map(sanitizeFriendName).filter(Boolean).slice(0, FRIENDS_MAX);
}

function renderFriends() {
  if (!mpFriendsList) return;
  mpFriendsList.textContent = '';
  const friends = loadFriends();
  if (!friends.length) {
    const li = document.createElement('li');
    li.className = 'mp-hint';
    li.textContent = 'Add friends by player name. A green label shows who is online now.';
    mpFriendsList.appendChild(li);
    return;
  }
  const onlineSet = new Set(friendsOnline.map((name) => name.toLowerCase()));
  friends.forEach((name) => {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = name;
    const right = document.createElement('span');
    const isOnline = onlineSet.has(name.toLowerCase());
    const dot = document.createElement('span');
    dot.className = isOnline ? 'mp-friend-online' : 'mp-friend-offline';
    dot.textContent = isOnline ? 'Online' : 'Offline';
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'mp-mini-btn';
    removeBtn.textContent = '✕';
    removeBtn.dataset.removeFriend = name;
    removeBtn.setAttribute('aria-label', `Remove ${name}`);
    right.appendChild(dot);
    right.appendChild(removeBtn);
    li.appendChild(label);
    li.appendChild(right);
    mpFriendsList.appendChild(li);
  });
}

function refreshFriendsStatus() {
  const names = loadFriends();
  if (socket && socket.connected && names.length) {
    socket.emit('check_friends', { names });
  } else {
    friendsOnline = [];
  }
  renderFriends();
}

function addFriendFromInput() {
  const name = sanitizeFriendName(mpFriendInput?.value);
  if (!name) {
    setStatus('Type a player name first.', 'error');
    return;
  }
  const friends = loadFriends();
  if (friends.some((f) => f.toLowerCase() === name.toLowerCase())) {
    setStatus(`${name} is already in your friends list.`, 'info');
    return;
  }
  if (friends.length >= FRIENDS_MAX) {
    setStatus(`Your friends list is full (${FRIENDS_MAX}).`, 'error');
    return;
  }
  writeJsonStorage(FRIENDS_KEY, [...friends, name]);
  if (mpFriendInput) mpFriendInput.value = '';
  refreshFriendsStatus();
}

function removeFriend(name) {
  const friends = loadFriends().filter((f) => f.toLowerCase() !== String(name).toLowerCase());
  writeJsonStorage(FRIENDS_KEY, friends);
  friendsOnline = friendsOnline.filter((f) => f.toLowerCase() !== String(name).toLowerCase());
  refreshFriendsStatus();
}

// ── Live match marker (used to resume after a page refresh) ───────
function storeLiveMatch(id) {
  try {
    sessionStorage.setItem(LIVE_MATCH_KEY, JSON.stringify({ matchId: id, at: Date.now() }));
  } catch (e) {}
}

function clearLiveMatch() {
  try {
    sessionStorage.removeItem(LIVE_MATCH_KEY);
  } catch (e) {}
}

function readLiveMatch() {
  try {
    const raw = sessionStorage.getItem(LIVE_MATCH_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || !data.matchId) return null;
    if (Date.now() - (Number(data.at) || 0) > 15 * 60 * 1000) {
      sessionStorage.removeItem(LIVE_MATCH_KEY);
      return null;
    }
    return data;
  } catch (e) {
    return null;
  }
}

// ── Server info (online count and region) ─────────────────────────
function applyServerInfo(info) {
  if (!info || typeof info !== 'object') return;
  const el = document.getElementById('mp-online');
  if (!el) return;
  const online = Number(info.online);
  const region = info.region ? String(info.region) : '';
  if (Number.isFinite(online)) {
    el.textContent = `Online: ${online}${region ? ' · ' + region : ''}`;
  }
}

// If an input is present to override server selection, keep its value
if (mpServerInput) {
  mpServerInput.placeholder = mpServerInput.placeholder || 'Leave blank to auto-select';
}

function getSelectedServerUrl() {
  // If user entered a server URL manually, honor it
  if (mpServerInput && mpServerInput.value && mpServerInput.value.trim()) return mpServerInput.value.trim();
  // otherwise the serverManager will pick the best server
  return null;
}

function logMultiplayer(message) {
  if (!mpLogList) return;
  const item = document.createElement('div');
  item.textContent = message;
  mpLogList.appendChild(item);
  item.scrollIntoView({ block: 'end' });
}

function setStatus(text, type = 'info') {
  if (!mpStatus) return;
  mpStatus.textContent = text;
  mpStatus.dataset.state = type;
}

function setMode(mode) {
  selectedMode = mode === 'ranked' ? 'ranked' : 'casual';
  mpRankedBtn?.classList.toggle('active', selectedMode === 'ranked');
  mpCasualBtn?.classList.toggle('active', selectedMode === 'casual');
  if (mpRankedProfile) {
    mpRankedProfile.classList.toggle('hidden', !(selectedMode === 'ranked' && window.currentUser));
  }
}

// ── Friend room UI ────────────────────────────────────────────────
function normalizeRoomCode(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

function renderRoomPanel() {
  if (!mpRoomPanel || !mpSocialRow) return;
  const lobby = lobbyState;
  const inRoom = Boolean(lobby && lobby.isPrivate && lobby.roomCode && !spectating && lobby.status !== 'started');
  mpRoomPanel.classList.toggle('hidden', !inRoom);
  mpSocialRow.classList.toggle('hidden', inRoom);

  // Connected state gates every room button.
  [mpCreateRoomBtn, mpJoinRoomBtn, mpRoomStartBtn, mpRoomCopyBtn, mpRoomLeaveBtn].forEach((btn) => {
    if (btn) btn.disabled = !connected;
  });
  if (!inRoom) return;

  const myId = window.multiplayer?.playerId || null;
  const isHost = Boolean(lobby.hostId && lobby.hostId === myId);
  if (mpRoomCodeEl) mpRoomCodeEl.textContent = lobby.roomCode;
  if (mpRoomPlayersEl) {
    mpRoomPlayersEl.textContent = '';
    (lobby.players || []).forEach((p) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      const tags = [];
      if (p.id === myId) tags.push('you');
      if (p.isBot) tags.push('bot');
      if (p.id === lobby.hostId) tags.push('host');
      name.textContent = `${p.username || 'Player'}${tags.length ? ' (' + tags.join(', ') + ')' : ''}`;
      li.appendChild(name);
      mpRoomPlayersEl.appendChild(li);
    });
  }
  if (mpRoomStartBtn) {
    mpRoomStartBtn.classList.toggle('hidden', !isHost);
    mpRoomStartBtn.disabled = !connected || !isHost || String(lobby.status) !== 'waiting';
  }
  if (mpRoomHintEl) {
    mpRoomHintEl.textContent = isHost
      ? `Share the code or link. Up to ${Number(lobby.maxPlayers) || 4} players. Start when ready: a lone host gets a bot.`
      : 'Waiting for the host to start. Once the match is live, the room code works as a watch link.';
  }
}

function syncConnectedUi(s) {
  connected = Boolean(s?.connected);
  mpFindBtn.disabled = !connected;
  mpCancelBtn.disabled = !connected || !waiting;
  if (connected) {
    mpConnectBtn.classList.add('hidden');
    mpCancelBtn.classList.add('hidden');
    setStatus('Connected', 'success');
    logMultiplayer(`Connected to server (${s?.id || 'socket'})`);
  } else {
    mpConnectBtn.classList.remove('hidden');
  }
  renderRoomPanel();
}

function resetMultiplayerUi() {
  mpCancelBtn.classList.add('hidden');
  mpConnectBtn.classList.remove('hidden');
  setMode(selectedMode);
  renderRoomPanel();
  if (!window.CONFIG?.ENABLE_MULTIPLAYER) {
    setStatus('Multiplayer disabled', 'error');
    mpConnectBtn.disabled = true;
    mpFindBtn.disabled = true;
    mpCancelBtn.disabled = true;
    return;
  }

  setStatus('Not connected');
  mpConnectBtn.disabled = false;
  mpFindBtn.disabled = true;
  mpCancelBtn.disabled = true;
}

async function connectMultiplayer() {
  if (connectingPromise) return connectingPromise;
  connectingPromise = doConnectMultiplayer().finally(() => { connectingPromise = null; });
  return connectingPromise;
}

async function doConnectMultiplayer() {
  if (!window.CONFIG?.ENABLE_MULTIPLAYER) {
    setStatus('Multiplayer disabled', 'error');
    return;
  }
  leftScreenWhileConnecting = false;
  // If user provided a manual URL, use it; otherwise use serverManager to pick best
  const manual = getSelectedServerUrl();

  if (socket) {
    try { socket.disconnect(); } catch (e) {}
    socket = null;
  }

  // Wait for Firebase to restore a saved login before asking for the id token,
  // so a refreshed page reconnects as the same account (needed for match resume).
  if (window.fbAuthReady && typeof window.fbAuthReady.then === 'function') {
    try {
      await Promise.race([window.fbAuthReady, new Promise((resolve) => setTimeout(resolve, 2500))]);
    } catch (e) {}
  }

  const authPayload = {};
  const preferredServerUrl = window.multiplayer?.serverUrl || getSelectedServerUrl();
  if (window.fbGetIdToken) {
    const idToken = await window.fbGetIdToken();
    if (idToken) authPayload.idToken = idToken;
  }
  if (!authPayload.idToken) {
    // No account: play as a guest with a local random name. The resume token
    // lets a refreshed page keep the same guest identity and live match.
    const guestName = getGuestName();
    if (guestName) authPayload.guestName = guestName;
    try {
      const resumeToken = sessionStorage.getItem(RESUME_TOKEN_KEY);
      if (resumeToken) authPayload.resumeToken = resumeToken;
    } catch (e) {}
  }

  let connectResult = null;
  try {
    if (manual) {
      setStatus('Connecting to ' + manual + '...');
      connectResult = await (async () => {
        // basic manual connect
        return new Promise((resolve, reject) => {
          const s = io(manual, buildSocketOptions(authPayload));
          s.once('connect', () => resolve({ socket: s, region: 'manual' }));
          s.once('connect_error', (err) => { try { s.disconnect(); } catch(e){}; reject(err); });
          setTimeout(() => reject(new Error('connect_timeout')), 8000);
        });
      })();
    } else if (window.serverManager && typeof window.serverManager.connectToBestServer === 'function') {
      setStatus('Selecting best multiplayer server...');
      try {
        connectResult = await window.serverManager.connectToBestServer(authPayload, preferredServerUrl);
      } catch (err) {
        setStatus('No multiplayer servers available', 'error');
        logMultiplayer('No available multiplayer servers');
        return;
      }
      if (!connectResult?.socket) {
        setStatus('No multiplayer servers available', 'error');
        logMultiplayer('No available multiplayer servers');
        return;
      }
    } else {
      setStatus('Multiplayer config missing', 'error');
      return;
    }
  } catch (err) {
    setStatus(`Connect failed: ${err.message || err}`, 'error');
    logMultiplayer('Connect failed: ' + String(err && err.message ? err.message : err));
    return;
  }

  socket = connectResult.socket;
  if (window.multiplayer) {
    window.multiplayer.socket = socket;
    window.multiplayer.serverUrl = connectResult.url || preferredServerUrl || null;
  }
  if (leftScreenWhileConnecting) {
    // The player left the Multiplayer screen while the connection was opening.
    leftScreenWhileConnecting = false;
    try { socket.removeAllListeners(); socket.disconnect(); } catch (e) {}
    socket = null;
    if (window.multiplayer) window.multiplayer.socket = null;
    resetMultiplayerUi();
    return;
  }
  if (window.__lrAttachSocketPerfTracking) {
    window.__lrAttachSocketPerfTracking(socket);
  }

  // common handler setup
  function attachHandlers(s) {
    s.on('connect', () => {
      syncConnectedUi(s);
    });

    s.on('connect_error', (error) => {
      connected = false;
      waiting = false;
      setStatus(`Connect failed: ${error.message}`, 'error');
      mpConnectBtn.classList.remove('hidden');
      mpFindBtn.disabled = true;
      mpCancelBtn.disabled = true;
      mpCancelBtn.classList.add('hidden');
      logMultiplayer(`Connect error: ${error.message}`);
      renderRoomPanel();
    });

    s.on('connected', (payload) => {
      if (payload?.playerId) {
        window.multiplayer.playerId = payload.playerId;
      }
      if (payload?.resumeToken) {
        try { sessionStorage.setItem(RESUME_TOKEN_KEY, payload.resumeToken); } catch (e) {}
      }
      applyServerInfo(payload);
      // Ranked play needs an account. Guest builds (Newgrounds) skip this.
      if (typeof window.fbGetIdToken === 'function' || window.currentUser) {
        s.emit('get_ranked_profile');
      }
      refreshFriendsStatus();
      renderRoomPanel();
      if (window.onMultiplayerConnected) window.onMultiplayerConnected(payload);
      runPendingAfterConnect();
    });

    s.on('disconnect', async (reason) => {
      connected = false;
      logMultiplayer('Disconnected from server: ' + reason);
      // attempt failover
      try {
        setStatus('Attempting failover...', 'info');
        const res = await window.serverManager.attemptFailover(s, authPayload);
        const newSocket = res.socket;
        socket = newSocket;
        if (window.multiplayer) window.multiplayer.socket = socket;
        attachHandlers(socket);
        setStatus('Reconnected to another server', 'success');
      } catch (err) {
        setStatus('Disconnected — no servers available', 'error');
        resetMultiplayerUi();
      }
    });
  }

  attachHandlers(socket);
  syncConnectedUi(socket);

  // Runs after the server sends the `connected` payload: follow a ?watch link,
  // join a ?room link, or ask the server to resume a live match.
  function runPendingAfterConnect() {
    if (!socket || !socket.connected) return;
    if (pendingWatchId) {
      const id = pendingWatchId;
      pendingWatchId = null;
      socket.emit('spectate', { matchId: id });
      return;
    }
    if (pendingRoomCode) {
      const code = pendingRoomCode;
      pendingRoomCode = null;
      socket.emit('join_room', { code });
      return;
    }
    const live = readLiveMatch();
    if (live && live.matchId && !matchId && !spectating) {
      setStatus('Reconnecting to your live match...', 'waiting');
      if (liveResumeTimer) clearTimeout(liveResumeTimer);
      liveResumeTimer = setTimeout(() => {
        liveResumeTimer = null;
        if (!matchId && !spectating) {
          clearLiveMatch();
          setStatus('Connected', 'success');
        }
      }, 1800);
    }
    socket.emit('get_server_info');
  }

  socket.on('ranked_profile', (payload) => {
    if (!payload?.available) return;
    if (mpRankedProfile) {
      mpRankedProfile.textContent = `ELO: ${payload.elo || 1000} • Rank: ${payload.rank || 'Bronze'} • W/L: ${payload.rankedWins || 0}/${payload.rankedLosses || 0}`;
      if (selectedMode === 'ranked' && window.currentUser) mpRankedProfile.classList.remove('hidden');
    }
  });

  // The server only allows ranked for signed-in players. It tells us when a
  // guest asked for ranked, and puts them in the casual queue instead.
  socket.on('ranked_requires_login', () => {
    setMode('casual');
    setStatus('Ranked needs an account. Searching casual instead.', 'error');
    logMultiplayer('Ranked needs an account — searching casual instead');
  });

  socket.on('server_info', (info) => {
    applyServerInfo(info);
  });

  socket.on('friends_status', (payload) => {
    friendsOnline = Array.isArray(payload?.online)
      ? payload.online.map(sanitizeFriendName).filter(Boolean)
      : [];
    renderFriends();
  });

  socket.on('lobby_update', (payload) => {
    if (!payload) return;
    lobbyState = payload;
    const count = Number(payload.count) || 0;
    const maxPlayers = Number(payload.maxPlayers) || 2;
    const status = String(payload.status || 'idle').toLowerCase();
    const countdownMs = Number(payload.countdownMs) || 0;
    const pc = document.getElementById('mp-player-count');
    if (pc) pc.textContent = `Players: ${count} / ${maxPlayers}`;
    renderRoomPanel();
    logMultiplayer(`Lobby update: ${status}, ${count}/${maxPlayers}${payload.roomCode ? ' · room ' + payload.roomCode : ''}`);
    // An idle empty lobby on connect needs no status line; keep "Connected".
    if (status === 'idle' && count === 0) return;
    if (status === 'starting' && countdownMs > 0) {
      setStatus(`Match starts in ${Math.ceil(countdownMs / 1000)}s`, 'waiting');
    } else if (status === 'waiting') {
      if (payload.isPrivate) {
        setStatus(count >= 2 ? 'Players in room. Waiting for the host to start.' : `Room ${payload.roomCode}: waiting for friends...`, 'waiting');
      } else {
        setStatus(count >= 2 ? 'Opponent found. Getting ready...' : 'Waiting for opponent...', 'waiting');
      }
    } else if (status === 'started') {
      setStatus('Match starting...', 'success');
    } else {
      setStatus(`Players: ${count} / ${maxPlayers}`, 'info');
    }
  });

  socket.on('room_created', (payload) => {
    if (payload?.code) {
      pendingRoomCode = null;
      logMultiplayer(`Friend room created: ${payload.code}`);
    }
  });

  socket.on('room_error', (payload) => {
    const message = payload?.message || 'Room error';
    setStatus(message, 'error');
    logMultiplayer('Room error: ' + message);
  });

  socket.on('room_left', () => {
    lobbyState = null;
    renderRoomPanel();
  });

  function enterMatch(payload, opts = {}) {
    if (!payload) return;
    matchId = payload.matchId || null;
    spectating = Boolean(opts.spectating || payload.spectating || !payload.myPlayerId);
    waiting = false;
    leftScreenWhileConnecting = false;
    if (liveResumeTimer) {
      clearTimeout(liveResumeTimer);
      liveResumeTimer = null;
    }
    mpFindBtn.disabled = true;
    mpCancelBtn.disabled = true;
    mpCancelBtn.classList.add('hidden');
    lobbyState = null;
    pendingRoomCode = null;
    pendingWatchId = null;
    renderRoomPanel();
    if (spectating) {
      clearLiveMatch();
      setStatus('Spectating live match', 'success');
      logMultiplayer('Spectating a live match.');
    } else {
      storeLiveMatch(matchId);
      setStatus(`Match ready: ${matchId}`, 'success');
      logMultiplayer(opts.resumed ? 'Reconnected to your live match.' : 'Match started. Use the game to play.');
    }
    if (window.onMultiplayerMatchStart) {
      window.onMultiplayerMatchStart({ ...payload, spectating });
    }
  }

  socket.on('match_start', (payload) => {
    enterMatch(payload, { spectating: false });
  });

  // The server sends this when a reconnecting socket already has a live match
  // (for example after a page refresh).
  socket.on('match_resume', (payload) => {
    if (matchId && spectating === false) return; // already playing this match
    enterMatch(payload, { resumed: true, spectating: false });
  });

  socket.on('spectate_start', (payload) => {
    enterMatch(payload, { spectating: true });
  });

  socket.on('spectate_error', (payload) => {
    const message = payload?.message || 'Cannot watch this match.';
    setStatus(message, 'error');
    logMultiplayer('Spectate error: ' + message);
  });

  socket.on('quick_chat', (data) => {
    if (window.onMultiplayerQuickChat) window.onMultiplayerQuickChat(data);
  });

  socket.on('rematch_update', (data) => {
    if (window.onMultiplayerRematchUpdate) window.onMultiplayerRematchUpdate(data);
  });

  socket.on('rematch_unavailable', (data) => {
    if (window.onMultiplayerRematchUnavailable) window.onMultiplayerRematchUnavailable(data);
  });

  socket.on('state', (state) => {
    if (window.onMultiplayerState) {
      window.onMultiplayerState(state);
    }
  });

  socket.on('match_end', (result) => {
    if (result?.winnerIds) {
      logMultiplayer(`Match ended. Winners: ${result.winnerIds.join(', ')}`);
    } else {
      logMultiplayer('Match ended.');
    }
    if (result?.mode === 'ranked' && result?.matchId) {
      const label = result.winnerIds?.includes(window.multiplayer?.playerId) ? 'Victory' : 'Defeat';
      logMultiplayer(`${label} — ranked result stored by the server.`);
    }
    recordMatchHistory(result || {});
    clearLiveMatch();
    // Keep the socket open on the result screen so the player can rematch.
    // It closes when the player leaves the result screen or reconnects.
    if (window.onMultiplayerMatchEnd) {
      window.onMultiplayerMatchEnd(result);
    }
  });

  // Server-side ranked ELO updates after match completion
  socket.on('ranked_result', (payload) => {
    if (!payload) return;
    logMultiplayer('Received ranked result from server');
    // Update ranked profile if included
    if (payload.profile && payload.profile.uid === window.multiplayer?.playerId) {
      mpRankedProfile.textContent = `ELO: ${payload.profile.elo || 1000} • Rank: ${payload.profile.rank || 'Bronze'} • W/L: ${payload.profile.rankedWins || 0}/${payload.profile.rankedLosses || 0}`;
    }
    if (window.onRankedResult) {
      window.onRankedResult(payload);
    } else {
      // store for later consumers
      window._lastRankedResult = payload;
    }
  });

  socket.on('predator_incoming', (data) => {
    if (!data || !window.multiplayer) return;
    if (data.targetId !== window.multiplayer.playerId) return;
    if (window.onMultiplayerPredatorIncoming) {
      window.onMultiplayerPredatorIncoming(data);
    }
  });

  socket.on('frenzy_start', (data) => {
    if (window.onMultiplayerFrenzyStart) {
      window.onMultiplayerFrenzyStart(data || {});
    }
  });
}

function findMatch() {
  if (!socket || (!connected && !socket.connected)) {
    setStatus('Not connected', 'error');
    mpConnectBtn.classList.remove('hidden');
    return;
  }
  if (selectedMode === 'ranked' && !window.currentUser) {
    setMode('casual');
    setStatus('Sign in to play ranked. Searching casual instead.', 'error');
    logMultiplayer('Ranked needs an account — switched to casual');
  }
  socket.emit('find_match', { mode: selectedMode });
  window.fbTrack?.('multiplayer_queue_join', { mode: selectedMode });
}

function cancelFind() {
  if (!socket || (!connected && !socket.connected)) return;
  socket.emit('cancel_find');
  waiting = false;
  mpFindBtn.disabled = false;
  mpCancelBtn.disabled = true;
  mpCancelBtn.classList.add('hidden');
  setStatus('Match search canceled', 'info');
  logMultiplayer('Canceled match search');
}

// ── Rooms, chat, rematch ──────────────────────────────────────────
function requireConnected() {
  if (!socket || (!connected && !socket.connected)) {
    setStatus('Not connected', 'error');
    mpConnectBtn.classList.remove('hidden');
    return false;
  }
  return true;
}

function createRoom() {
  if (!requireConnected()) return;
  socket.emit('create_room');
}

function joinRoom(rawCode) {
  const code = normalizeRoomCode(rawCode ?? mpRoomCodeInput?.value);
  if (!code) {
    setStatus('Enter a room code first.', 'error');
    return;
  }
  if (!requireConnected()) return;
  socket.emit('join_room', { code });
}

function leaveRoom() {
  if (!socket || !socket.connected) return;
  socket.emit('leave_room');
  lobbyState = null;
  renderRoomPanel();
  setStatus('Left the friend room', 'info');
}

function startRoom() {
  if (!requireConnected()) return;
  socket.emit('room_start');
}

function copyRoomInviteLink() {
  const code = lobbyState && lobbyState.isPrivate ? lobbyState.roomCode : null;
  const hint = mpRoomHintEl;
  if (!code) return;
  let url = '';
  try {
    const u = new URL(window.location.href);
    u.search = '';
    u.hash = '';
    u.searchParams.set('room', code);
    url = u.toString();
  } catch (e) {
    url = `${window.location.origin}${window.location.pathname}?room=${code}`;
  }
  const done = () => {
    if (hint) hint.textContent = 'Invite link copied. Friends who open it join the room, or watch if the match is live.';
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(done).catch(() => {
      if (hint) hint.textContent = `Invite link: ${url}`;
    });
  } else if (hint) {
    hint.textContent = `Invite link: ${url}`;
  }
}

function sendChat(index) {
  if (!socket || !socket.connected) return;
  socket.emit('quick_chat', { index: Number(index) });
}

function requestRematch() {
  if (!socket || !socket.connected) {
    if (window.onMultiplayerRematchUnavailable) {
      window.onMultiplayerRematchUnavailable({ reason: 'Connection lost. Press New Match to play again.' });
    }
    return;
  }
  socket.emit('rematch_request');
}

function spectate(targetMatchId) {
  const id = String(targetMatchId || '').trim().slice(0, 64);
  if (!id) return;
  if (socket && socket.connected) {
    socket.emit('spectate', { matchId: id });
  } else {
    pendingWatchId = id;
    showMultiplayerScreen();
  }
}

// Close the online session on purpose. Removing the handlers first stops the
// automatic failover from reconnecting.
function disconnectMultiplayer() {
  if (window.onMultiplayerPingStop) window.onMultiplayerPingStop();
  if (liveResumeTimer) {
    clearTimeout(liveResumeTimer);
    liveResumeTimer = null;
  }
  waiting = false;
  matchId = null;
  connected = false;
  spectating = false;
  lobbyState = null;
  clearLiveMatch();
  const oldSocket = socket;
  socket = null;
  if (window.multiplayer) window.multiplayer.socket = null;
  if (oldSocket) {
    try {
      oldSocket.removeAllListeners();
      oldSocket.disconnect();
    } catch (e) {}
    logMultiplayer('Disconnected from server');
  }
  renderRoomPanel();
  resetMultiplayerUi();
  if (window.CONFIG?.ENABLE_MULTIPLAYER) mpConnectBtn.disabled = false;
}

function showMultiplayerScreen() {
  if (!window.CONFIG?.ENABLE_MULTIPLAYER) {
    setStatus('Multiplayer is disabled in this build', 'error');
    return;
  }
  // A finished match keeps its socket open on the result screen so a rematch
  // can start. Opening this screen must close it cleanly instead of leaving a
  // live socket and its failover listener behind.
  if (socket) disconnectMultiplayer();
  document.getElementById('start-screen').classList.add('hidden');
  document.getElementById('gameover-screen').classList.add('hidden');
  document.getElementById('multiplayer-screen').classList.remove('hidden');
  // Refresh buttons and mode details from the current login state every time.
  resetMultiplayerUi();
  renderHistory();
  renderFriends();
  const wantsAutoConnect =
    window.CONFIG?.NG_BUILD ||
    Boolean(pendingRoomCode) ||
    Boolean(pendingWatchId) ||
    Boolean(readLiveMatch());
  if (wantsAutoConnect && (!socket || !socket.connected)) {
    connectMultiplayer();
  }
}

function hideMultiplayerScreen() {
  document.getElementById('multiplayer-screen').classList.add('hidden');
  document.getElementById('start-screen').classList.remove('hidden');
  leftScreenWhileConnecting = true;
  pendingRoomCode = null;
  pendingWatchId = null;
  // Leaving the screen ends online play: cancel any search, leave any room and
  // close the socket.
  if (socket) {
    try {
      if (waiting) socket.emit('cancel_find');
      if (lobbyState && lobbyState.isPrivate) socket.emit('leave_room');
    } catch (e) {}
    disconnectMultiplayer();
  }
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('room');
    url.searchParams.delete('watch');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  } catch (e) {}
}

mpConnectBtn.addEventListener('click', connectMultiplayer);
mpFindBtn.addEventListener('click', findMatch);
mpCancelBtn.addEventListener('click', cancelFind);
mpBackBtn.addEventListener('click', hideMultiplayerScreen);
mpRankedBtn?.addEventListener('click', () => setMode('ranked'));
mpCasualBtn?.addEventListener('click', () => setMode('casual'));
mpCreateRoomBtn?.addEventListener('click', createRoom);
mpJoinRoomBtn?.addEventListener('click', () => joinRoom());
mpRoomCodeInput?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    joinRoom();
  }
});
mpRoomInputFilter();
function mpRoomInputFilter() {
  if (!mpRoomCodeInput) return;
  mpRoomCodeInput.addEventListener('input', () => {
    mpRoomCodeInput.value = normalizeRoomCode(mpRoomCodeInput.value).slice(0, 4);
  });
}
mpRoomStartBtn?.addEventListener('click', startRoom);
mpRoomLeaveBtn?.addEventListener('click', leaveRoom);
mpRoomCopyBtn?.addEventListener('click', copyRoomInviteLink);
mpFriendAddBtn?.addEventListener('click', addFriendFromInput);
mpFriendInput?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    addFriendFromInput();
  }
});
mpFriendsList?.addEventListener('click', (ev) => {
  const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-remove-friend]') : null;
  if (btn) removeFriend(btn.dataset.removeFriend);
});

document.getElementById('multiplayer-btn')?.addEventListener('click', showMultiplayerScreen);

function initMultiplayerUi() {
  resetMultiplayerUi();
  renderFriends();
  renderHistory();
  mpBackBtn.disabled = false;
}

// ── URL actions: ?room=CODE (friend room / watch), ?watch=MATCH_ID ──
function initUrlActions() {
  const params = new URLSearchParams(window.location.search || '');
  const room = normalizeRoomCode(params.get('room'));
  const watch = String(params.get('watch') || '').trim().slice(0, 64);
  if (room && !pendingRoomCode) pendingRoomCode = room;
  if (watch && !pendingWatchId) pendingWatchId = watch;
  if (pendingRoomCode || pendingWatchId || readLiveMatch()) {
    if (window.CONFIG?.ENABLE_MULTIPLAYER) showMultiplayerScreen();
  }
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  if (typeof document !== 'undefined' && document.readyState === 'complete') {
    setTimeout(initUrlActions, 0);
  } else {
    window.addEventListener('load', initUrlActions);
  }
}

window.multiplayer = {
  socket,
  playerId: null,
  isConnected: () => connected,
  getMatchId: () => matchId,
  isSpectating: () => spectating,
  connect: connectMultiplayer,
  disconnect: disconnectMultiplayer,
  findMatch,
  cancelFind,
  show: showMultiplayerScreen,
  hide: hideMultiplayerScreen,
  createRoom,
  joinRoom,
  leaveRoom,
  startRoom,
  sendChat,
  requestRematch,
  spectate,
  refreshServerInfo: () => {
    if (socket && socket.connected) socket.emit('get_server_info');
  },
};

initMultiplayerUi();

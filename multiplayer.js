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

let socket = null;
let connected = false;
let matchId = null;
let waiting = false;
let selectedMode = 'casual';
let connectingPromise = null;
let disconnectTimer = null;
let leftScreenWhileConnecting = false;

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
  const item = document.createElement('div');
  item.textContent = message;
  mpLogList.appendChild(item);
  item.scrollIntoView({ block: 'end' });
}

function setStatus(text, type = 'info') {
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
}

function resetMultiplayerUi() {
  mpCancelBtn.classList.add('hidden');
  mpConnectBtn.classList.remove('hidden');
  setMode(selectedMode);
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
  if (disconnectTimer) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  leftScreenWhileConnecting = false;
  // If user provided a manual URL, use it; otherwise use serverManager to pick best
  const manual = getSelectedServerUrl();

  if (socket) {
    try { socket.disconnect(); } catch (e) {}
    socket = null;
  }

  const authPayload = {};
  const preferredServerUrl = window.multiplayer?.serverUrl || getSelectedServerUrl();
  if (window.fbGetIdToken) {
    const idToken = await window.fbGetIdToken();
    if (idToken) authPayload.idToken = idToken;
  }
  if (!authPayload.idToken) {
    // No account: play as a guest with a local random name.
    const guestName = getGuestName();
    if (guestName) authPayload.guestName = guestName;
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
    });

    s.on('connected', (payload) => {
      if (payload?.playerId) {
        window.multiplayer.playerId = payload.playerId;
      }
      // Ranked play needs an account. Guest builds (Newgrounds) skip this.
      if (typeof window.fbGetIdToken === 'function' || window.currentUser) {
        s.emit('get_ranked_profile');
      }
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

  socket.on('lobby_update', (payload) => {
    if (!payload) return;
    const count = Number(payload.count) || 0;
    const maxPlayers = Number(payload.maxPlayers) || 2;
    const status = String(payload.status || 'idle').toLowerCase();
    const countdownMs = Number(payload.countdownMs) || 0;
    const pc = document.getElementById('mp-player-count');
    if (pc) pc.textContent = `Players: ${count} / ${maxPlayers}`;
    logMultiplayer(`Lobby update: ${status}, ${count}/${maxPlayers}`);
    // An idle empty lobby on connect needs no status line; keep "Connected".
    if (status === 'idle' && count === 0) return;
    if (status === 'starting' && countdownMs > 0) {
      setStatus(`Match starts in ${Math.ceil(countdownMs / 1000)}s`, 'waiting');
    } else if (status === 'waiting') {
      setStatus(count >= 2 ? 'Opponent found. Getting ready...' : 'Waiting for opponent...', 'waiting');
    } else if (status === 'started') {
      setStatus('Match starting...', 'success');
    } else {
      setStatus(`Players: ${count} / ${maxPlayers}`, 'info');
    }
  });

  socket.on('disconnect', () => {
    connected = false;
    waiting = false;
    matchId = null;
    if (window.multiplayer) {
      window.multiplayer.socket = null;
    }
    if (window.onMultiplayerDisconnect) {
      window.onMultiplayerDisconnect();
    }
    resetMultiplayerUi();
    logMultiplayer('Disconnected from server');
  });

  socket.on('waiting', () => {
    waiting = true;
    mpFindBtn.disabled = true;
    mpCancelBtn.disabled = false;
    mpCancelBtn.classList.remove('hidden');
    setStatus('Waiting for opponent...', 'waiting');
    logMultiplayer('Searching for a match');
  });

  socket.on('match_start', (payload) => {
    matchId = payload.matchId;
    waiting = false;
    mpFindBtn.disabled = true;
    mpCancelBtn.disabled = true;
    mpCancelBtn.classList.add('hidden');
    setStatus(`Match ready: ${matchId}`, 'success');
    logMultiplayer('Match started. Use the game to play.');
    if (window.onMultiplayerMatchStart) {
      window.onMultiplayerMatchStart(payload);
    }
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
    if (window.onMultiplayerMatchEnd) {
      window.onMultiplayerMatchEnd(result);
    }
    // The match is over, so the game needs no server connection. Close it
    // (ranked players get a short window first to receive their ELO update).
    if (disconnectTimer) clearTimeout(disconnectTimer);
    const delay = result?.mode === 'ranked' ? 8000 : 400;
    disconnectTimer = setTimeout(() => {
      disconnectTimer = null;
      if (!waiting) disconnectMultiplayer();
    }, delay);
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

// Close the online session on purpose. Removing the handlers first stops the
// automatic failover from reconnecting.
function disconnectMultiplayer() {
  if (disconnectTimer) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  waiting = false;
  matchId = null;
  connected = false;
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
  resetMultiplayerUi();
  if (window.CONFIG?.ENABLE_MULTIPLAYER) mpConnectBtn.disabled = false;
}

function showMultiplayerScreen() {
  if (!window.CONFIG?.ENABLE_MULTIPLAYER) {
    setStatus('Multiplayer is disabled in this build', 'error');
    return;
  }
  // A finished match keeps its socket for a short moment (longer for ranked,
  // so the ELO message can arrive). Opening this screen must close it cleanly
  // instead of leaving a live socket and its failover listener behind.
  if (socket || disconnectTimer) disconnectMultiplayer();
  document.getElementById('start-screen').classList.add('hidden');
  document.getElementById('gameover-screen').classList.add('hidden');
  document.getElementById('multiplayer-screen').classList.remove('hidden');
  // Refresh buttons and mode details from the current login state every time.
  resetMultiplayerUi();
  if (window.CONFIG?.NG_BUILD) {
    // No accounts on Newgrounds: always casual, and connect on open so a
    // player can go straight to "Find match".
    setMode('casual');
    if (!socket || !socket.connected) {
      connectMultiplayer();
    }
  }
}

function hideMultiplayerScreen() {
  document.getElementById('multiplayer-screen').classList.add('hidden');
  document.getElementById('start-screen').classList.remove('hidden');
  leftScreenWhileConnecting = true;
  // Leaving the screen ends online play: cancel any search and close the socket.
  if (socket) {
    if (waiting) {
      try { socket.emit('cancel_find'); } catch (e) {}
    }
    disconnectMultiplayer();
  }
}

mpConnectBtn.addEventListener('click', connectMultiplayer);
mpFindBtn.addEventListener('click', findMatch);
mpCancelBtn.addEventListener('click', cancelFind);
mpBackBtn.addEventListener('click', hideMultiplayerScreen);
mpRankedBtn?.addEventListener('click', () => setMode('ranked'));
mpCasualBtn?.addEventListener('click', () => setMode('casual'));

document.getElementById('multiplayer-btn')?.addEventListener('click', showMultiplayerScreen);

function initMultiplayerUi() {
  resetMultiplayerUi();
  mpBackBtn.disabled = false;
}

window.multiplayer = {
  socket,
  playerId: null,
  isConnected: () => connected,
  getMatchId: () => matchId,
  connect: connectMultiplayer,
  disconnect: disconnectMultiplayer,
  findMatch,
  cancelFind,
  show: showMultiplayerScreen,
  hide: hideMultiplayerScreen,
};

initMultiplayerUi();

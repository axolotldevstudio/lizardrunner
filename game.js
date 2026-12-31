// game.js — Lizard Runner · p5.js game logic

const BASE_W = 800;
const BASE_H = 400;

// Multiplayer track geometry, matching lizardserver/constants.js: hazards and
// thermal zones scroll 720 base px in 60 server ticks. The client converts
// ticks to milliseconds with the tickRate sent in match_start, so 80 ms and
// 50 ms servers both draw zones at the right speed.
const MP_TRACK_PLAYER_X = 100;
const MP_OBSTACLE_SPAWN_X = 820;
const MP_OBSTACLE_EXIT_PROGRESS = 1.2;
const MP_TRACK_SCROLL_TICKS = 60;
const MP_TRACK_SCROLL_PX_PER_TICK = (MP_OBSTACLE_SPAWN_X - MP_TRACK_PLAYER_X) / MP_TRACK_SCROLL_TICKS;

// Player names shown in the game must be usernames, never email addresses.
function publicPlayerName(value, fallback = 'Player') {
  const rules = window.LRPublicNames;
  if (rules && typeof rules.displayName === 'function') return rules.displayName(value, fallback);
  const safeFallback = typeof fallback === 'string' && fallback.trim() && !/[@＠]/.test(fallback)
    ? fallback.trim().replace(/[^A-Za-z0-9_. -]/g, '').replace(/\s+/g, ' ').slice(0, 20).trim() || 'Player'
    : 'Player';
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || /[@＠]/.test(text)) return safeFallback;
  return text.replace(/[^A-Za-z0-9_. -]/g, '').replace(/\s+/g, ' ').slice(0, 20).trim() || safeFallback;
}

const TEMP_MIN     = 8;
const TEMP_MAX     = 32;
const TEMP_SAFE_LO = 13;
const TEMP_SAFE_HI = 19;
const TEMP_START   = 15;
const BURROW_CHILL_FLOOR = TEMP_SAFE_LO; // Burrowing stops cooling at the green zone floor
const LANE_COUNT   = 4;
const ENERGY_MAX   = 100;
const ENERGY_START = 100;
const ENERGY_REGEN_RATE = 0.6;
const SPRINT_ENERGY_DRAIN = 1.2;
const SPRINT_SPEED_MULT = 1.7;

// Touch device detection. Add ?touch=1 to the URL to force touch controls on,
// or ?touch=0 to force them off (useful for testing on a desktop browser).
const HAS_COARSE_POINTER = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
const IS_TOUCH_DEVICE = (() => {
  const param = new URLSearchParams(window.location.search).get('touch');
  if (param === '1') return true;
  if (param === '0') return false;
  return HAS_COARSE_POINTER || (('ontouchstart' in window) && navigator.maxTouchPoints > 0);
})();
if (IS_TOUCH_DEVICE) document.body.classList.add('touch-device');

// ── Daily challenge + daily missions helpers ─────────────────────────
const DAILY_KEY = 'lizardrun_daily';
const MISSIONS_KEY = 'lizardrun_missions';

function getLocalDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getYesterdayKey() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return getLocalDateKey(d);
}

// UTC date is used for the daily seed so players in every time zone get the
// same seed on the same UTC day.
function getUtcDateKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

// Small seeded random generator. The daily challenge uses it so every player
// gets the same zones and hazards on the same day.
function seededRandom(seedText) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedText.length; i++) {
    h ^= seedText.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let state = h || 1;
  return function () {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

// ── Daily online board (UTC day) ────────────────────────────────────
// Scores are sent to the multiplayer server, which stores the best score per
// account or guest id and serves the top rows. Every call fails soft: the
// game works the same when the board is offline.
let dailyBoardFetchedAt = 0;

function getDailyBoardBaseUrl() {
  return (window.SERVER_CONFIG?.global || window.SERVER_CONFIG?.GLOBAL || window.CONFIG?.BACKEND_URL || '').replace(/\/$/, '');
}

function getDailyGuestId() {
  let id = '';
  try { id = localStorage.getItem('lizardrun_daily_guest_id') || ''; } catch (e) {}
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    try { localStorage.setItem('lizardrun_daily_guest_id', id); } catch (e) {}
  }
  return id;
}

async function submitDailyScore(scoreValue) {
  const base = getDailyBoardBaseUrl();
  if (!base) return null;
  const body = { score: Math.floor(Number(scoreValue) || 0) };
  let name = 'Guest';
  if (window.currentUser && typeof window.fbGetIdToken === 'function') {
    const idToken = await window.fbGetIdToken();
    if (idToken) {
      body.idToken = idToken;
      name = publicPlayerName(window.currentUser.username, 'Player');
    }
  }
  if (!body.idToken) {
    body.guestId = getDailyGuestId();
    try {
      const stored = localStorage.getItem('lizardrun_guest_name');
      if (stored) name = publicPlayerName(stored, 'Guest');
    } catch (e) {}
  }
  body.name = name;
  try {
    const res = await fetch(`${base}/daily/score`, {
      method: 'POST',
      mode: 'cors',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function fetchDailyBoard(limit = 5) {
  const base = getDailyBoardBaseUrl();
  if (!base) return null;
  try {
    const res = await fetch(`${base}/daily/board?limit=${encodeURIComponent(limit)}`, { mode: 'cors' });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function refreshDailyBoardLine(force = false) {
  if (window.CONFIG?.NG_BUILD) return;
  if (!force && Date.now() - dailyBoardFetchedAt < 60000) return;
  dailyBoardFetchedAt = Date.now();
  const el = document.getElementById('daily-board-info');
  if (!el) return;
  const board = await fetchDailyBoard(3);
  if (!board || !board.available || !Array.isArray(board.rows) || !board.rows.length) {
    el.textContent = '';
    return;
  }
  el.textContent = 'Daily online top: ' + board.rows.map((r, i) => `${i + 1}. ${publicPlayerName(r.name, 'Player')} ${r.score}m`).join(' · ');
}

function readStored(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

function writeStored(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
}

// Control hint preference. Players who know the keys can hide the in-run hints
// and first-run tips. Touch buttons are never hidden by this setting.
const HIDE_HINTS_KEY = 'lizardrun_hide_hints';
let hideControlHints = false;
try { hideControlHints = localStorage.getItem(HIDE_HINTS_KEY) === '1'; } catch (e) {}

function syncHideControlHintsUI() {
  document.querySelectorAll('.hide-hints-toggle').forEach((el) => {
    el.checked = hideControlHints;
  });
}

function setHideControlHints(value) {
  hideControlHints = !!value;
  try { localStorage.setItem(HIDE_HINTS_KEY, hideControlHints ? '1' : '0'); } catch (e) {}
  syncHideControlHintsUI();
}

function initHideControlHintsUI() {
  document.querySelectorAll('.hide-hints-toggle').forEach((el) => {
    el.checked = hideControlHints;
    el.addEventListener('change', () => setHideControlHints(el.checked));
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initHideControlHintsUI);
} else {
  initHideControlHintsUI();
}

const DAILY_MISSIONS = [
  { id: 'distance', label: 'Run 300m', target: 300, reward: 15, unit: 'm' },
  { id: 'dodges', label: 'Dodge 15 hazards', target: 15, reward: 20, unit: '' },
  { id: 'green', label: 'Stay in green zone 30s', target: 30, reward: 25, unit: 's' },
];

function loadMissionState() {
  const today = getLocalDateKey();
  const saved = readStored(MISSIONS_KEY, null);
  if (!saved || saved.date !== today) {
    return { date: today, distance: 0, dodges: 0, green: 0, rewarded: [] };
  }
  return {
    date: today,
    distance: Number(saved.distance) || 0,
    dodges: Number(saved.dodges) || 0,
    green: Number(saved.green) || 0,
    rewarded: Array.isArray(saved.rewarded) ? saved.rewarded : [],
  };
}

function refreshDailyUI() {
  const dailyEl = document.getElementById('daily-info');
  const missionEl = document.getElementById('mission-info');
  const today = getLocalDateKey();
  const daily = readStored(DAILY_KEY, null);
  if (dailyEl) {
    if (daily && daily.date === today) {
      dailyEl.textContent = `Today's daily best: ${Number(daily.best) || 0}m \u00b7 ${Number(daily.streak) || 0}-day streak`;
    } else {
      dailyEl.textContent = "Daily challenge ready \u2014 set today's best.";
    }
  }
  const recordEl = document.getElementById('start-record-text');
  if (recordEl) {
    const best = Math.max(Number(window.LR?.best || 0), Number(window.currentUser?.bestScore || 0));
    recordEl.textContent = best > 0 ? `Best ${best}m` : 'Best \u2014';
  }
  if (missionEl) {
    const ms = loadMissionState();
    const parts = DAILY_MISSIONS.map((m) => {
      const value = Math.floor(Math.min(m.target, ms[m.id] || 0));
      const done = ms.rewarded.includes(m.id) || (ms[m.id] || 0) >= m.target;
      const label = m.id === 'distance' ? 'Run' : m.id === 'dodges' ? 'Dodge hazards' : 'Stay in green zone';
      const progress = m.id === 'distance' ? `${value}/${m.target}m` : m.id === 'green' ? `${value}/${m.target}s` : `${value}/${m.target}`;
      return `${label} ${done ? '\u2713' : progress}`;
    });
    missionEl.textContent = 'Missions: ' + parts.join(' \u00b7 ');
  }
  refreshDailyBoardLine();
}

let gameRunning = false;
let multiplayerMode = false;
let multiplayerRunning = false;
let paused = false;
let mpServerState = null;
let mpPlayers = {};
let mpMyId = null;
let mpMatchId = null;
let mpPredatorAlert = '';
let mpObstacles = [];
let mpLatency = 0;
let mpServerTickRate = 12.5;
let mpSpectator = false;
let mpLocalDead = false;
let mpChatBubbles = {};
let mpRenderPlayers = {};
let mpPlayerStateHistory = {};
let mpPingTimer = null;
let mpPingSamples = [];
let mpPingAverage = 0;
let mpPingHighest = 0;
let mpPingStatus = 'disconnected';
let mpPingDebugEnabled = false;
let mpObstacleHistory = {};
let mpObstacleKeySeq = 0;
// Extra smoothing state shared by the socket handlers and the p5 draw loop.
let mpLastFrame = -1;
let mpClockOffsetMs = 0;
let mpLastStateAt = 0;
let mpConnectionSlow = false;
let mpZoneDrawCache = [];
let mpInputQueue = [];
let mpInputFlushScheduled = false;
const REDUCED_MOTION = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
  : false;

function perfTrackingActive() {
  return perfDebugVisible || window.CONFIG?.DEBUG === true;
}

// Server clock estimate: serverNow - local clock. Smooth the sample so one
// slow packet does not make the match clock jump.
function updateClockOffset(serverNow) {
  const value = Number(serverNow);
  if (!Number.isFinite(value) || value <= 0) return;
  const sample = value - Date.now();
  mpClockOffsetMs = mpClockOffsetMs ? mpClockOffsetMs * 0.8 + sample * 0.2 : sample;
}

function serverNowEstimate() {
  return Date.now() + (Number.isFinite(mpClockOffsetMs) ? mpClockOffsetMs : 0);
}
let perfDebugVisible = false;
let perfOverlayEl = null;
let perfFrameCount = 0;
let perfLastFpsAt = 0;
let perfFps = 60;
let perfFrameTimeMs = 0;
let perfLastFrameAt = 0;
let perfIncomingMessages = 0;
let perfIncomingBytes = 0;
let perfOutgoingMessages = 0;
let perfOutgoingBytes = 0;
let perfIncomingRate = 0;
let perfOutgoingRate = 0;
let perfIncomingBytesRate = 0;
let perfOutgoingBytesRate = 0;
let perfLastStatsAt = 0;
let perfOverlayLastRefreshAt = 0;
let perfSnapshot = { players: 0, enemies: 0, objects: 0 };

function approximatePayloadBytes(payload) {
  try {
    return new TextEncoder().encode(JSON.stringify(payload)).length;
  } catch (e) {
    return String(payload || '').length;
  }
}

function recordIncomingSocketMessage(eventName, payload) {
  perfIncomingMessages += 1;
  perfIncomingBytes += approximatePayloadBytes(payload);
}

function recordOutgoingSocketMessage(eventName, payload) {
  perfOutgoingMessages += 1;
  perfOutgoingBytes += approximatePayloadBytes(payload);
}

function updatePerfDebugStats(deltaMs) {
  perfFrameCount += 1;
  perfFrameTimeMs = deltaMs;
  const now = performance.now();
  if (now - perfLastStatsAt >= 1000) {
    const elapsed = Math.max(1, now - perfLastStatsAt);
    perfIncomingRate = Math.round(perfIncomingMessages / (elapsed / 1000));
    perfOutgoingRate = Math.round(perfOutgoingMessages / (elapsed / 1000));
    perfIncomingBytesRate = Math.round(perfIncomingBytes / (elapsed / 1000));
    perfOutgoingBytesRate = Math.round(perfOutgoingBytes / (elapsed / 1000));
    perfIncomingMessages = 0;
    perfIncomingBytes = 0;
    perfOutgoingMessages = 0;
    perfOutgoingBytes = 0;
    perfLastStatsAt = now;
  }

  if (now - perfLastFpsAt >= 500) {
    const elapsedFrames = Math.max(1, perfFrameCount);
    perfFps = (elapsedFrames * 1000) / Math.max(1, now - perfLastFpsAt);
    perfFrameCount = 0;
    perfLastFpsAt = now;
  }
}

function refreshPerfDebugOverlay() {
  if (!perfOverlayEl || !perfDebugVisible) return;
  const now = performance.now();
  if (now - perfOverlayLastRefreshAt < 250) return;
  perfOverlayLastRefreshAt = now;
  const playerCount = perfSnapshot.players || Object.keys(mpPlayers || {}).length;
  const renderedObjectCount = perfSnapshot.objects || 0;
  const enemyCount = perfSnapshot.enemies || 0;
  perfOverlayEl.innerHTML = [
    `<div><strong>PERF</strong></div>`,
    `<div>FPS: ${perfFps.toFixed(0)}</div>`,
    `<div>Frame: ${perfFrameTimeMs.toFixed(2)} ms</div>`,
    `<div>Ping: ${mpLatency || mpPingAverage || 0} ms</div>`,
    `<div>In msg/s: ${perfIncomingRate}</div>`,
    `<div>Out msg/s: ${perfOutgoingRate}</div>`,
    `<div>In KB/s: ${(perfIncomingBytesRate / 1024).toFixed(1)}</div>`,
    `<div>Out KB/s: ${(perfOutgoingBytesRate / 1024).toFixed(1)}</div>`,
    `<div>Players: ${playerCount}</div>`,
    `<div>Enemies: ${enemyCount}</div>`,
    `<div>Objects: ${renderedObjectCount}</div>`,
    `<div>Server tick: ${mpServerTickRate || '—'} Hz</div>`
  ].join('');
  perfOverlayEl.style.display = perfDebugVisible ? 'block' : 'none';
}

function togglePerfDebugOverlay() {
  perfDebugVisible = !perfDebugVisible;
  if (perfOverlayEl) {
    perfOverlayEl.style.display = perfDebugVisible ? 'block' : 'none';
  }
}

window.__lrAttachSocketPerfTracking = function(socket) {
  if (!socket || socket.__lrPerfTracked) return;
  socket.__lrPerfTracked = true;
  const originalOn = socket.on.bind(socket);
  const originalEmit = socket.emit.bind(socket);
  socket.on = function(eventName, handler) {
    const wrappedHandler = (...args) => {
      // Measuring serializes every message, so only do it while the
      // performance overlay is visible (or in debug mode).
      if (perfTrackingActive()) recordIncomingSocketMessage(eventName, args[0]);
      return handler(...args);
    };
    return originalOn(eventName, wrappedHandler);
  };
  socket.emit = function(eventName, ...args) {
    if (perfTrackingActive()) recordOutgoingSocketMessage(eventName, args[0]);
    return originalEmit(eventName, ...args);
  };
};

new p5(function(p) {

  let W, H, scaleX, scaleY, sc;
  let LANE_TOP, LANE_H;

  let tuatara, zones, obstacles, particles;
  let score, temp, energy, speed, framesSurvived, earnedThisRun;
  let keys = {};
  let shieldActive = false;
  let startScreen, gameoverScreen;
  let mobileControlsEl = null;
  let rotateOverlayEl = null;
  let gameCanvas = null;
  let pausedByOrientation = false;
  let bonusPoints = 0;
  let dodgesThisRun = 0;
  let greenFrames = 0;
  let dailyMode = false;
  let dailyRng = Math.random;
  let showFirstRunTips = false;

  // ── Multiplayer Frenzy overtime state ────────────────────────────────
  let mpFrenzy = false;
  let mpTimeLeftMs = 0;
  let mpFrenzyLeftMs = 0;
  let mpClockAt = 0;
  let mpClockAtServer = 0;
  let mpMatchDurationMs = 5 * 60 * 1000;
  let mpFrenzyBannerUntil = 0;
  let mpZones = [];
  let mpZoneSyncAt = 0;

  // ── Solo bonus features: dodge combo and golden scales ───────────────
  let comboCount = 0;
  let comboTimer = 0;
  let comboFlash = 0;
  let pickups = [];
  let nextPickupAt = 0;
  let pickupScales = 0;
  let pickupFlash = 0;
  let pickupFlashText = '';
  let pickupSpawnCount = 0;

  // ── Solo run goals: 100m milestones, new-best pace and run stats ─────
  let milestonesDone = 0;
  let milestoneFlash = 0;
  let milestoneFlashText = '';
  let milestoneScales = 0;
  let newBestFlash = 0;
  let bestComboThisRun = 0;
  let runBestTarget = 0;
  let runBestShown = false;

  // What the result screen shows: 'solo', 'daily' or 'multiplayer'.
  let gameOverKind = null;
  let runResultShown = false;

  // Random 0..1. Uses the seeded generator in the daily challenge.
  function rand() {
    return dailyMode ? dailyRng() : p.random();
  }

  function resize() {
    const vw = p.windowWidth;
    const vh = p.windowHeight;
    const prev = { W, sc, laneTop: LANE_TOP, laneH: LANE_H };

    // On a touch device in landscape, the controls sit in left and right
    // thumb rails and the game canvas fills the space between them.
    let leftPad = 0;
    let rightPad = 0;
    if (IS_TOUCH_DEVICE && mobileControlsEl && !mobileControlsEl.classList.contains('hidden')) {
      leftPad  = Math.round(Math.max(84,  Math.min(128, vw * 0.13)));
      rightPad = Math.round(Math.max(124, Math.min(190, vw * 0.19)));
      mobileControlsEl.style.setProperty('--mc-left-w',  leftPad  + 'px');
      mobileControlsEl.style.setProperty('--mc-right-w', rightPad + 'px');
    }

    W = Math.max(200, vw - leftPad - rightPad);
    H = Math.max(120, vh);
    scaleX = W / BASE_W;
    scaleY = H / BASE_H;
    sc     = Math.min(scaleX, scaleY);     // uniform scale for sprites
    LANE_TOP = Math.round(60  * scaleY);
    LANE_H   = Math.round((H - LANE_TOP - Math.round(20 * scaleY)) / LANE_COUNT);
    p.resizeCanvas(W, H);
    if (gameCanvas) {
      gameCanvas.style('left', leftPad + 'px');
      gameCanvas.style('top', '0px');
    }

    // If the viewport changed during a run (fullscreen or phone rotation),
    // move the world to the new lane positions so nothing drifts out of line.
    if (gameRunning && tuatara && prev.laneH > 0 && prev.W > 0) remapWorldToLayout(prev);
  }

  function remapWorldToLayout(prev) {
    const mapY = (y) => LANE_TOP + (y - prev.laneTop) * (LANE_H / prev.laneH);
    const xRatio = W / prev.W;
    const sRatio = sc / prev.sc;
    tuatara.y = mapY(tuatara.y);
    tuatara.targetY = mapY(tuatara.targetY);
    tuatara.x = Math.round(100 * scaleX);
    tuatara.w = Math.round(44 * sc);
    tuatara.h = Math.round(22 * sc);
    if (Array.isArray(zones)) {
      zones.forEach(z => { z.yTop = mapY(z.yTop); z.yBot = mapY(z.yBot); z.x *= xRatio; z.w *= xRatio; });
    }
    if (Array.isArray(obstacles)) {
      obstacles.forEach(o => { o.yTop = mapY(o.yTop); o.yBot = mapY(o.yBot); o.x *= xRatio; o.w = Math.max(8, o.w * sRatio); });
    }
    if (Array.isArray(pickups)) {
      pickups.forEach(pu => { pu.yTop = mapY(pu.yTop); pu.yBot = mapY(pu.yBot); pu.x *= xRatio; pu.w = Math.max(8, pu.w * sRatio); });
    }
    if (Array.isArray(particles)) {
      particles.forEach(pt => { pt.y = mapY(pt.y); pt.x *= xRatio; });
    }
  }

  function getPingQuality(latency) {
    if (!Number.isFinite(latency) || latency <= 0) return { label: '—', icon: '⚪', color: [195, 190, 165] };
    if (latency <= 80) return { label: 'Good', icon: '🟢', color: [95, 215, 110] };
    if (latency <= 150) return { label: 'Moderate', icon: '🟡', color: [235, 215, 95] };
    if (latency <= 250) return { label: 'High', icon: '🟠', color: [235, 150, 70] };
    return { label: 'Very High', icon: '🔴', color: [225, 80, 70] };
  }

  function refreshMultiplayerPingUi() {
    const pingEl = document.getElementById('mp-ping');
    if (!pingEl) return;
    const pingValue = mpPingStatus === 'connected' ? `${mpLatency || mpPingAverage || 0} ms` : (mpPingStatus === 'connecting' ? '--' : 'DISCONNECTED');
    const quality = getPingQuality(mpLatency || mpPingAverage || 0);
    pingEl.textContent = `Ping: ${pingValue} ${quality.icon}`;
    pingEl.style.color = quality.color ? `rgb(${quality.color.join(', ')})` : '';
  }

  function updatePingMeasurement(latency, reason = 'sample') {
    if (!Number.isFinite(latency) || latency < 0) {
      mpLatency = 0;
      mpPingStatus = 'disconnected';
      refreshMultiplayerPingUi();
      return;
    }

    mpLatency = Math.round(latency);
    mpPingSamples.push(mpLatency);
    if (mpPingSamples.length > 8) mpPingSamples.shift();
    const total = mpPingSamples.reduce((sum, value) => sum + value, 0);
    mpPingAverage = Math.round(total / mpPingSamples.length);
    mpPingHighest = Math.max(...mpPingSamples);
    mpPingStatus = 'connected';
    refreshMultiplayerPingUi();

    if (mpPingDebugEnabled && (reason !== 'sample' || mpPingSamples.length % 5 === 0)) {
      console.debug('[PING]', { reason, ping: mpLatency, average: mpPingAverage, highest: mpPingHighest, status: mpPingStatus });
    }
  }

  // The server broadcasts state at ~12.5 Hz but we render at ~60 fps. Keep a
  // small per-obstacle history, keyed by the server's stable obstacle id, and
  // dead-reckon each hazard's progress every frame from its last known speed.

  function obstacleDisplayProgress(entry, now) {
    if (!entry) return null;
    const dt = entry.currAt - entry.prevAt;
    const velocity = dt > 0 ? (entry.currProgress - entry.prevProgress) / dt : 0;
    // Cap how far we'll extrapolate so a dropped/late packet doesn't send the
    // obstacle flying past where the server actually has it.
    const elapsed = Math.min(Math.max(0, now - entry.currAt), 260);
    return Math.max(0, Math.min(MP_OBSTACLE_EXIT_PROGRESS, entry.currProgress + velocity * elapsed));
  }

  function applyMultiplayerState(state) {
    if (!multiplayerRunning || !state) return;
    const now = performance.now();
    // Ignore duplicate or out-of-order snapshots so motion never jumps back.
    if (typeof state.frame === 'number') {
      if (state.frame <= mpLastFrame && mpLastFrame - state.frame < 100000) return;
      mpLastFrame = state.frame;
    }
    mpLastStateAt = now;
    mpConnectionSlow = false;
    if (state.serverNow) updateClockOffset(state.serverNow);
    if (state.tickMs) {
      const tickMs = Number(state.tickMs);
      if (tickMs > 0) mpServerTickRate = 1000 / tickMs;
    }
    const snapshotTime = state.frame ?? now;
    const incomingPlayers = state.players || {};
    mpPlayers = incomingPlayers;
    // Match clock + Frenzy overtime from the server (old servers omit these).
    if (state.frenzy !== undefined || state.timeLeftMs !== undefined) {
      mpClockAt = now;
      mpClockAtServer = Number(state.serverNow) || 0;
      mpTimeLeftMs = Math.max(0, Number(state.timeLeftMs || 0));
      mpFrenzyLeftMs = Math.max(0, Number(state.frenzyLeftMs || 0));
      if (state.frenzy) beginFrenzy();
    }
    if (Array.isArray(state.zones)) {
      mpZones = state.zones;
      mpZoneSyncAt = now;
    }
    // Zones and hazards are sent every other tick (the server slims those
    // frames) and move predictably, so keep the last ones when a state omits
    // them and let dead reckoning fill the gap.
    if (Array.isArray(state.obstacles)) {
      const incomingObstacles = state.obstacles;
      // The server sends a stable id per hazard, so its motion history stays
      // with the same hazard from spawn to the left edge, even when two hazards
      // of the same type share a lane.
      const seenObstacleKeys = new Set();
      incomingObstacles.forEach((o) => {
        if (!o) return;
        o._dispKey = (o.id === undefined || o.id === null) ? `obs_${mpObstacleKeySeq++}` : `obs_${o.id}`;
        const key = o._dispKey;
        seenObstacleKeys.add(key);
        const prevEntry = mpObstacleHistory[key];
        const progress = Number(o.progress ?? 0);
        mpObstacleHistory[key] = {
          prevProgress: prevEntry ? prevEntry.currProgress : progress,
          prevAt: prevEntry ? prevEntry.currAt : now,
          currProgress: progress,
          currAt: now,
        };
      });
      Object.keys(mpObstacleHistory).forEach((key) => {
        if (!seenObstacleKeys.has(key)) delete mpObstacleHistory[key];
      });
      mpObstacles = incomingObstacles;
    }

    Object.entries(incomingPlayers).forEach(([id, pl]) => {
      if (!pl) return;
      const prev = mpPlayerStateHistory[id] || null;
      const incomingLane = Number(pl.lane ?? prev?.serverLane ?? 1);
      const next = {
        lane: incomingLane,
        serverLane: incomingLane,
        y: prev?.y ?? laneY(incomingLane),
        targetLane: incomingLane,
        receivedAt: now,
        frame: snapshotTime,
        alive: pl.alive !== false,
        username: publicPlayerName(pl.username, id)
      };
      if (prev) {
        next.y = prev.y;
        next.targetLane = incomingLane;
      }
      mpPlayerStateHistory[id] = next;
    });

    const ids = Object.keys(mpPlayerStateHistory || {}).filter((id) => !(id in incomingPlayers));
    ids.forEach((id) => {
      delete mpPlayerStateHistory[id];
    });

    if (mpMyId && mpPlayers[mpMyId] && tuatara) {
      const me = mpPlayers[mpMyId];
      // The server keeps a dead player in the room as a watcher until the
      // match ends (important in 3-4 player rooms). Stop local input and tell
      // the player they are out instead of letting them move a dead lizard.
      mpLocalDead = me.alive === false;
      score = Math.floor(me.score || 0);
      temp = Number((me.temp || TEMP_START).toFixed(1));
      const serverLane = Math.max(0, Math.min(LANE_COUNT - 1, Number(me.lane ?? tuatara.lane ?? 1)));
      tuatara.serverLane = serverLane;
      if (tuatara.y == null) tuatara.y = laneY(serverLane);
      // Reconcile local prediction using the server's input ack. While a newer
      // input is still in flight, keep the predicted lane so fast taps do not
      // rubber-band back. Snap only when the server has processed everything,
      // or when prediction is clearly off (rejected move or lost packet).
      const predicted = Number.isFinite(tuatara.predictedLane) ? tuatara.predictedLane : serverLane;
      const ackedSeq = Number(me.lastInputSeq);
      const serverHasLatest = !Number.isFinite(ackedSeq) || ackedSeq >= (tuatara.inputSeq || 0);
      const desync = Math.abs(predicted - serverLane);
      // If an input packet was lost, the ack can stay behind forever. After
      // half a second of waiting, realign to the server instead of drifting.
      if (desync > 0 && !serverHasLatest) {
        if (!tuatara.ackWaitSince) tuatara.ackWaitSince = now;
      } else {
        tuatara.ackWaitSince = 0;
      }
      const ackStuck = tuatara.ackWaitSince > 0 && (now - tuatara.ackWaitSince) > 500;
      if (tuatara.predictedLane == null || (serverHasLatest && desync > 0) || desync > 1 || ackStuck) {
        tuatara.predictedLane = serverLane;
        tuatara.visualLane = serverLane;
        tuatara.lane = serverLane;
        tuatara.targetY = laneY(serverLane);
        tuatara.ackWaitSince = 0;
      } else {
        tuatara.targetY = laneY(predicted);
      }
      tuatara.inBurrow = !!me.inBurrow;
      tuatara.jumpTimer = Math.max(0, Number(me.jumpActive || 0));
      tuatara.shieldHits = Number(me.shieldHits || 0);
      tuatara.energy = Number((me.energy ?? ENERGY_START).toFixed(1));
      tuatara.sprinting = !!me.sprinting;
      tuatara.pushCooldown = Number(me.pushCooldown || 0);
    }
  }


  function beginFrenzy(data) {
    if (mpFrenzy) return;
    mpFrenzy = true;
    mpFrenzyBannerUntil = performance.now() + 3300; // about 3.3 seconds of banner
    const durationMs = Number(data && data.durationMs);
    if (durationMs > 0) {
      mpFrenzyLeftMs = durationMs;
      mpClockAt = performance.now();
      mpClockAtServer = serverNowEstimate();
    }
    window.LRAudio?.play('frenzy');
  }

  // ── Setup ────────────────────────────────────────────────────────
  p.setup = function() {
    const cnv = p.createCanvas(p.windowWidth, p.windowHeight);
    cnv.parent('game-wrapper');
    cnv.style('position', 'absolute');
    cnv.style('top', '0');
    cnv.style('left', '0');
    cnv.style('z-index', '0');
    gameCanvas = cnv;
    p.noSmooth();
    p.frameRate(60);
    // The performance panel is opt-in: add ?debug=1 to the URL or press F3.
    perfDebugVisible = window.CONFIG?.DEBUG === true || new URLSearchParams(window.location.search).get('debug') === '1';
    perfOverlayEl = document.getElementById('perf-debug-overlay');
    if (!perfOverlayEl) {
      perfOverlayEl = document.createElement('div');
      perfOverlayEl.id = 'perf-debug-overlay';
      document.body.appendChild(perfOverlayEl);
    }
    perfOverlayEl.style.display = perfDebugVisible ? 'block' : 'none';
    perfLastStatsAt = performance.now();
    perfLastFpsAt = performance.now();
    perfLastFrameAt = performance.now();
    mobileControlsEl = document.getElementById('mobile-controls');
    rotateOverlayEl = document.getElementById('rotate-overlay');
    updateOrientationUI();

    startScreen    = document.getElementById('start-screen');
    gameoverScreen = document.getElementById('gameover-screen');

    document.getElementById('start-btn').addEventListener('click', () => startGame(false));
    document.getElementById('restart-btn').addEventListener('click', () => restartFromGameOver());
    document.getElementById('go-home-btn').addEventListener('click', () => {
      gameoverScreen.classList.add('hidden');
      startScreen.classList.remove('hidden');
      multiplayerMode = false;
      multiplayerRunning = false;
      gameOverKind = null;
      mpSpectator = false;
      mpLocalDead = false;
      mpChatBubbles = {};
      document.getElementById('mp-chat-bar')?.classList.add('hidden');
      document.getElementById('go-rematch-btn')?.classList.add('hidden');
      document.getElementById('go-rematch-msg')?.classList.add('hidden');
      // Leaving the result screen ends the online session (no rematch socket).
      window.multiplayer?.disconnect?.();
      const rb = document.getElementById('restart-btn');
      if (rb) rb.textContent = 'Play Again';
      refreshDailyUI();
    });
    document.getElementById('go-rematch-btn')?.addEventListener('click', () => {
      const btn = document.getElementById('go-rematch-btn');
      const msgEl = document.getElementById('go-rematch-msg');
      if (!btn || btn.disabled || gameOverKind !== 'multiplayer') return;
      btn.disabled = true;
      btn.textContent = 'Requesting rematch...';
      if (msgEl) { msgEl.textContent = 'Waiting for your rival to accept...'; msgEl.classList.remove('hidden'); }
      window.multiplayer?.requestRematch?.();
    });
    document.querySelectorAll('.mp-chat-btn').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        if (!multiplayerRunning || mpSpectator) return;
        const idx = Number(btn.dataset.index);
        window.multiplayer?.sendChat?.(idx);
        btn.blur();
      });
    });
    const multiplayerBtn = document.getElementById('multiplayer-btn');
    if (multiplayerBtn) {
      if (window.CONFIG?.ENABLE_MULTIPLAYER) {
        multiplayerBtn.addEventListener('click', () => {
          if (window.multiplayer && window.multiplayer.show) {
            window.multiplayer.show();
          }
        });
      } else {
        multiplayerBtn.classList.add('hidden');
      }
    }
    if (!window.CONFIG?.ENABLE_LEADERBOARDS) {
      document.getElementById('leaderboard-btn')?.classList.add('hidden');
    }
    if (!window.CONFIG?.ENABLE_STORE) {
      document.getElementById('store-btn')?.classList.add('hidden');
    }

    // Multiplayer hooks from socket code
    const bindMultiplayerDiagnostics = () => {
      const socket = window.multiplayer?.socket;
      if (!socket) return;
      // Socket listeners are attached once per socket. The timer is (re)started
      // on every call so ping works in the lobby and again after a rematch.
      if (!socket.__lrBoundDiagnostics) {
        socket.__lrBoundDiagnostics = true;
        mpPingDebugEnabled = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || window.CONFIG?.DEBUG === true;
        socket.on('pong', (payload) => {
          if (payload?.clientSentAt) {
            updatePingMeasurement(Math.max(1, Date.now() - payload.clientSentAt), 'pong');
          }
          if (payload?.serverNow) updateClockOffset(payload.serverNow);
        });
        socket.on('connect', () => {
          mpPingStatus = 'connecting';
          mpPingSamples = [];
          mpPingAverage = 0;
          mpPingHighest = 0;
          mpLatency = 0;
          refreshMultiplayerPingUi();
          if (mpPingDebugEnabled) console.debug('[PING] connected');
        });
        socket.on('disconnect', () => {
          mpPingStatus = 'disconnected';
          mpLatency = 0;
          refreshMultiplayerPingUi();
          if (mpPingDebugEnabled) console.debug('[PING] disconnected');
        });
        socket.on('connect_error', () => {
          mpPingStatus = 'disconnected';
          mpLatency = 0;
          refreshMultiplayerPingUi();
          if (mpPingDebugEnabled) console.debug('[PING] connection error');
        });
      }
      if (mpPingTimer) {
        clearInterval(mpPingTimer);
        mpPingTimer = null;
      }
      mpPingTimer = setInterval(() => {
        // Hidden tabs skip pings: no battery/network wake-ups while away.
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (socket.connected) {
          mpPingStatus = 'connecting';
          socket.emit('ping', { clientSentAt: Date.now() });
        } else {
          mpPingStatus = 'disconnected';
          mpLatency = 0;
        }
      }, 1400);
      // One sample right away so the lobby shows a ping without a wait.
      if (socket.connected) socket.emit('ping', { clientSentAt: Date.now() });
    };

    // Stop the ping loop when a match ends or the connection closes, so no
    // background traffic continues while the player is on the menu or solo.
    const stopMultiplayerPing = () => {
      if (mpPingTimer) {
        clearInterval(mpPingTimer);
        mpPingTimer = null;
      }
      mpPingStatus = 'disconnected';
      mpLatency = 0;
      refreshMultiplayerPingUi();
    };

    // Lobby hooks from multiplayer.js: measure ping as soon as the socket is
    // connected (not only after a match starts), and stop on disconnect.
    window.onMultiplayerConnected = () => { bindMultiplayerDiagnostics(); };
    window.onMultiplayerPingStop = () => { stopMultiplayerPing(); };

    window.onMultiplayerMatchStart = (payload) => {
      mpMatchId = payload.matchId;
      mpSpectator = Boolean(payload.spectating || !payload.myPlayerId);
      mpLocalDead = false;
      mpMyId = mpSpectator ? null : (payload.myPlayerId || window.multiplayer?.playerId || window.multiplayer?.socket?.id || null);
      mpPlayers = {};
      mpPlayerStateHistory = {};
      mpChatBubbles = {};
      mpObstacles = [];
      mpObstacleHistory = {};
      mpObstacleKeySeq = 0;
      mpServerTickRate = payload.tickRate || 12.5;
      mpMatchDurationMs = Number(payload.durationMs) || 5 * 60 * 1000;
      mpFrenzy = false;
      mpZones = [];
      mpLastFrame = -1;
      mpLastStateAt = performance.now();
      mpConnectionSlow = false;
      mpZoneDrawCache = [];
      mpInputQueue = [];
      mpInputFlushScheduled = false;
      mpPingStatus = 'connecting';
      mpLatency = 0;
      mpPingSamples = [];
      mpPingAverage = 0;
      mpPingHighest = 0;
      refreshMultiplayerPingUi();
      multiplayerMode = true;
      multiplayerRunning = true;
      bindMultiplayerDiagnostics();
      setTimeout(() => {
        document.getElementById('multiplayer-screen')?.classList.add('hidden');
        startGame(true);
      }, 100);
    };

    window.onMultiplayerState = (state) => {
      if (!multiplayerRunning || !state) return;
      applyMultiplayerState(state);
    };

    window.onMultiplayerMatchEnd = (result) => {
      if (!multiplayerRunning) return;
      multiplayerRunning = false;
      gameRunning = false;
      mpConnectionSlow = false;
      mpInputQueue = [];
      mpInputFlushScheduled = false;
      stopMultiplayerPing();
      const winnerIds = result.winnerIds || [];
      const winnerNames = (result.players || [])
        .filter((pl) => winnerIds.includes(pl.id))
        .map((pl) => publicPlayerName(pl.username, 'Player'));
      const youWon = !mpSpectator && winnerIds.includes(mpMyId);
      let title;
      let reason;
      if (mpSpectator) {
        title = 'Match Over';
        const names = winnerNames.length ? winnerNames.join(' & ') : '';
        if (result.reason === 'frenzyTimeout') {
          reason = names ? `${names} survived the Frenzy overtime!` : 'The Frenzy overtime ended';
        } else {
          reason = names ? `${names} won the match!` : 'The match has ended';
        }
      } else {
        title = youWon ? 'Victory!' : (winnerIds.length ? 'Defeat' : 'Match Over');
        if (result.reason === 'frenzyTimeout') {
          reason = youWon
            ? 'You survived the Frenzy overtime!'
            : (winnerIds.length ? 'Your opponent survived the Frenzy overtime' : 'The Frenzy overtime ended');
        } else {
          reason = youWon
            ? 'You outlasted your opponent'
            : (winnerIds.length ? 'Your opponent lasted longer' : 'The match has ended');
        }
      }
      triggerDeath(title, reason, result);
    };

    window.onMultiplayerQuickChat = (data) => {
      if (!multiplayerRunning || !data) return;
      const id = data.playerId ? String(data.playerId) : '';
      const text = typeof data.text === 'string' ? data.text.slice(0, 24) : '';
      if (!id || !text) return;
      mpChatBubbles[id] = { text, until: performance.now() + 2600 };
    };

    window.onMultiplayerRematchUpdate = (data) => {
      try {
        if (!data || gameOverKind !== 'multiplayer') return;
        const btn = document.getElementById('go-rematch-btn');
        const msg = document.getElementById('go-rematch-msg');
        if (!btn || !msg || btn.classList.contains('hidden')) return;
        if (data.youRequested) {
          btn.disabled = true;
          btn.textContent = 'Rematch requested';
          msg.textContent = data.requestedCount >= data.needed
            ? 'Starting rematch...'
            : 'Waiting for your rival to accept...';
        } else {
          btn.disabled = false;
          btn.textContent = 'Rematch';
          msg.textContent = data.requestedCount > 0 ? 'Your rival wants a rematch!' : '';
        }
        msg.classList.toggle('hidden', !msg.textContent);
      } catch (e) {}
    };

    window.onMultiplayerRematchUnavailable = (data) => {
      try {
        const msgEl = document.getElementById('go-rematch-msg');
        const btn = document.getElementById('go-rematch-btn');
        const goVisible = gameoverScreen && !gameoverScreen.classList.contains('hidden');
        if (!btn || !msgEl || gameOverKind !== 'multiplayer' || !goVisible || btn.classList.contains('hidden')) return;
        btn.disabled = false;
        btn.textContent = 'Rematch';
        msgEl.textContent = data?.reason || 'Rematch is not available. Press New Match to play again.';
        msgEl.classList.remove('hidden');
      } catch (e) {}
    };

    window.onMultiplayerDisconnect = () => {
      mpSpectator = false;
      mpLocalDead = false;
      mpChatBubbles = {};
      document.getElementById('mp-chat-bar')?.classList.add('hidden');
      if (!multiplayerRunning) return;
      multiplayerRunning = false;
      multiplayerMode = false;
      gameRunning = false;
      mpMatchId = null;
      mpMyId = null;
      mpPlayers = {};
      mpObstacles = [];
      mpObstacleHistory = {};
      mpObstacleKeySeq = 0;
      mpPredatorAlert = '';
      stopMultiplayerPing();
      setMobileControlsVisible(false);
      document.getElementById('multiplayer-screen')?.classList.remove('hidden');
      document.getElementById('start-screen')?.classList.remove('hidden');
      document.getElementById('gameover-screen')?.classList.add('hidden');
      alert('Multiplayer connection lost. Returning to the main menu.');
    };

    window.onMultiplayerPredatorIncoming = (data) => {
      if (!multiplayerRunning) return;
      mpPredatorAlert = 'Predator incoming! Dodge now.';
      setTimeout(() => { mpPredatorAlert = ''; }, 2200);
    };

    window.onMultiplayerFrenzyStart = (data) => {
      if (!multiplayerRunning) return;
      beginFrenzy(data);
    };

    // Receive server-ranked ELO payloads and display them on gameover
    window.onRankedResult = (payload) => {
      try {
        window._lastRankedResult = payload;
        const slot = document.getElementById('go-ranked-result');
        if (!slot) return;
        if (!payload || !payload.updates || !mpMyId) {
          slot.classList.add('hidden');
          return;
        }
        const update = (payload.updates || []).find(u => String(u.uid) === String(mpMyId) || String(u.uid) === String(window.multiplayer?.playerId));
        if (!update) {
          slot.classList.add('hidden');
          return;
        }
        const delta = Number(update.eloDelta || 0);
        const before = Number(update.eloBefore || 0);
        const after = Number(update.eloAfter || (before + delta));
        const sign = delta >= 0 ? '+' : '';
        const rank = update.profile?.rank || update.rank || (after ? window.getRankForElo ? window.getRankForElo(after) : '' : '');
        slot.textContent = `ELO: ${sign}${delta} (${before} → ${after}) ${rank ? '• ' + rank : ''}`;
        slot.classList.remove('hidden');
      } catch (e) {
        console.error('Failed to render ranked result', e);
      }
    };

    // Pause UI wiring
    const pauseScreen = document.getElementById('pause-screen');
    const pauseResume = document.getElementById('pause-resume');
    const pauseRestart = document.getElementById('pause-restart');
    const pauseHome = document.getElementById('pause-home');
    if (pauseResume) pauseResume.addEventListener('click', () => { paused = false; pauseScreen.classList.add('hidden'); });
    if (pauseRestart) pauseRestart.addEventListener('click', () => { paused = false; pauseScreen.classList.add('hidden'); startGame(false, { daily: dailyMode }); });
    if (pauseHome) pauseHome.addEventListener('click', () => {
      // Leaving a run must stop it. Otherwise the lizard keeps running (and
      // can die) behind the start screen.
      paused = false;
      pausedByOrientation = false;
      gameRunning = false;
      pauseScreen.classList.add('hidden');
      gameoverScreen.classList.add('hidden');
      startScreen.classList.remove('hidden');
      setMobileControlsVisible(false);
      refreshDailyUI();
    });
    // Clear held keys when the window loses focus so sprint/burst never stick.
    window.addEventListener('blur', () => {
      keys = {};
      resetTouchControls();
      if (multiplayerRunning && !mpSpectator && !mpLocalDead && tuatara?.sprinting) {
        queueMultiplayerInput('sprint', { active: false });
      }
    });
    // Pause a solo run when the tab is hidden, so the player does not come
    // back to a dead lizard after switching tabs or apps. In multiplayer,
    // release held controls and stop sprinting on the server.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        if (multiplayerRunning && !mpSpectator && !mpLocalDead) {
          keys = {};
          resetTouchControls();
          if (tuatara?.sprinting) queueMultiplayerInput('sprint', { active: false });
        }
        if (!gameRunning || multiplayerRunning || paused) return;
        paused = true;
        keys = {};
        if (pauseScreen) pauseScreen.classList.remove('hidden');
      } else if (multiplayerRunning && window.multiplayer?.socket?.connected) {
        // Refresh ping as soon as the player returns to the tab.
        window.multiplayer.socket.emit('ping', { clientSentAt: Date.now() });
      }
    });

    // Toggle pause with Escape or P (single-player only)
    window.addEventListener('keydown', (ev) => {
      // Quick restart from the result screen (not while typing).
      if (!gameRunning && gameoverScreen && !gameoverScreen.classList.contains('hidden') &&
          (gameOverKind === 'solo' || gameOverKind === 'daily') &&
          (ev.key === 'Enter' || ev.key === 'r' || ev.key === 'R') &&
          !(ev.target && /INPUT|TEXTAREA/.test(ev.target.tagName))) {
        ev.preventDefault();
        startGame(false, { daily: gameOverKind === 'daily' });
        return;
      }
      if (ev.key === 'F3') {
        ev.preventDefault();
        togglePerfDebugOverlay();
        return;
      }
      if (ev.key === 'Escape' || ev.key === 'p' || ev.key === 'P') {
        // Only pause a live single-player run (not multiplayer, menus or game over).
        if (multiplayerRunning || !gameRunning) return;
        paused = !paused;
        if (paused) keys = {};
        if (pauseScreen) pauseScreen.classList.toggle('hidden', !paused);
        ev.preventDefault();
      }
    });

    document.getElementById('daily-btn')?.addEventListener('click', () => startGame(false, { daily: true }));
    refreshDailyUI();

    bindMobileControls();
    window.addEventListener('orientationchange', () => {
      updateOrientationUI();
      setTimeout(updateOrientationUI, 150);
    });
  };

  p.windowResized = function() {
    updateOrientationUI();
  };

  // ── Touch controls ───────────────────────────────────────────────
  // One input path for every multiplayer action: adds a sequence number so the
  // server can drop stale packets, and puts quick actions from the same frame
  // into one packet (input_batch) to save WebSocket frames.
  function queueMultiplayerInput(type, extra = {}) {
    if (!multiplayerRunning || mpSpectator || mpLocalDead || !tuatara) return;
    const socket = window.multiplayer?.socket;
    if (!socket || socket.connected === false) return;
    const payload = {
      type,
      ...extra,
      seq: ++tuatara.inputSeq,
      ts: Math.round(performance.now()),
    };
    mpInputQueue.push(payload);
    if (!mpInputFlushScheduled) {
      mpInputFlushScheduled = true;
      Promise.resolve().then(flushMultiplayerInputs);
    }
  }

  function flushMultiplayerInputs() {
    mpInputFlushScheduled = false;
    if (!mpInputQueue.length) return;
    const socket = window.multiplayer?.socket;
    const queue = mpInputQueue;
    mpInputQueue = [];
    if (!socket || socket.connected === false) return;
    if (queue.length === 1) {
      socket.emit('input', queue[0]);
      return;
    }
    for (let i = 0; i < queue.length; i += 8) {
      socket.emit('input_batch', queue.slice(i, i + 8));
    }
  }

  function mpLaneStepTouch(dir) {
    if (!tuatara) return;
    const currentLane = Number.isFinite(tuatara.visualLane)
      ? tuatara.visualLane
      : (Number.isFinite(tuatara.predictedLane) ? tuatara.predictedLane : (Number.isFinite(tuatara.serverLane) ? tuatara.serverLane : (tuatara.lane ?? 1)));
    const targetLane = Math.max(0, Math.min(LANE_COUNT - 1, currentLane + dir));
    tuatara.visualLane = targetLane;
    tuatara.predictedLane = targetLane;
    tuatara.lane = targetLane;
    tuatara.targetY = laneY(targetLane);
    tuatara.y = p.lerp(tuatara.y, tuatara.targetY, 0.75);
    queueMultiplayerInput('lane', { lane: targetLane });
  }

  function emitMultiplayerAction(type, extra = {}) {
    queueMultiplayerInput(type, extra);
  }

  function pressTouchControl(action) {
    if (!gameRunning || paused || !tuatara) return;
    if (mpSpectator || mpLocalDead) return;
    const mp = multiplayerRunning && window.multiplayer?.socket;
    if (action === 'up' || action === 'down') {
      const dir = action === 'up' ? -1 : 1;
      if (mp) { mpLaneStepTouch(dir); return; }
      if (tuatara.inBurrow) return;
      // Apply the lane change right away so a very quick tap is never lost.
      const nextLane = Math.max(0, Math.min(LANE_COUNT - 1, tuatara.lane + dir));
      if (nextLane !== tuatara.lane) {
        tuatara.lane = nextLane;
        tuatara.targetY = laneY(nextLane);
        window.LRAudio?.play('lane');
      }
      return;
    }
    if (action === 'sprint') {
      if (mp) emitMultiplayerAction('sprint', { active: true });
      else keys['Shift'] = true;
      return;
    }
    if (action === 'burst') {
      if (mp) emitMultiplayerAction('burst');
      else keys['ArrowRight'] = true;
      return;
    }
    if (action === 'burrow') {
      if (mp) emitMultiplayerAction('burrow');
      else keys[' '] = true;
      return;
    }
    if (action === 'jump') {
      if (mp) emitMultiplayerAction('jump');
      else keys['j'] = true;
      return;
    }
    if (action === 'push') {
      if (mp) emitMultiplayerAction('push');
      return;
    }
    if (action === 'flick') {
      if (mp) emitMultiplayerAction('flick_predator');
    }
  }

  function releaseTouchControl(action) {
    if (action === 'sprint') {
      if (multiplayerRunning && !mpSpectator && !mpLocalDead && window.multiplayer?.socket) emitMultiplayerAction('sprint', { active: false });
      else if (!mpSpectator && !mpLocalDead) keys['Shift'] = false;
    }
    // Lane buttons act on press, so there is nothing to release here.
  }

  function resetTouchControls() {
    if (!mobileControlsEl) return;
    mobileControlsEl.querySelectorAll('.mc-btn.is-pressed').forEach((btn) => {
      btn.classList.remove('is-pressed');
      releaseTouchControl(btn.dataset.action);
    });
  }

  // Mobile play is landscape only. On a real phone, try to go fullscreen and
  // lock the screen to landscape when Play is tapped. If the browser does not
  // allow it (for example iOS), the rotate overlay below asks the player to
  // turn the phone sideways.
  function requestMobileLandscape() {
    if (!IS_TOUCH_DEVICE || !HAS_COARSE_POINTER) return;
    try {
      const root = document.documentElement;
      if (root.requestFullscreen && !document.fullscreenElement) {
        const req = root.requestFullscreen({ navigationUI: 'hide' });
        if (req && req.catch) req.catch(() => {});
      }
    } catch (e) {}
    try {
      if (screen.orientation && screen.orientation.lock) {
        const lock = screen.orientation.lock('landscape');
        if (lock && lock.catch) lock.catch(() => {});
      }
    } catch (e) {}
  }

  function isPortraitViewport() {
    return p.windowHeight > p.windowWidth;
  }

  function updateOrientationUI() {
    if (!IS_TOUCH_DEVICE) {
      resize();
      return;
    }
    const portrait = isPortraitViewport();
    if (rotateOverlayEl) {
      rotateOverlayEl.classList.toggle('hidden', !portrait);
      rotateOverlayEl.setAttribute('aria-hidden', portrait ? 'false' : 'true');
    }
    // Hold a single-player run while the phone is upright. A multiplayer
    // match keeps going on the server, so it cannot be paused here.
    if (portrait && gameRunning && !multiplayerRunning && !paused) {
      paused = true;
      pausedByOrientation = true;
    } else if (!portrait && pausedByOrientation) {
      paused = false;
      pausedByOrientation = false;
    }
    setMobileControlsVisible(gameRunning);
    resize();
  }

  function setMobileControlsVisible(visible) {
    if (!IS_TOUCH_DEVICE || !mobileControlsEl) return;
    resetTouchControls();
    mobileControlsEl.querySelectorAll('.mc-mp-only').forEach((btn) => {
      btn.classList.toggle('hidden', !multiplayerRunning);
    });
    const show = visible && !isPortraitViewport();
    const wasHidden = mobileControlsEl.classList.contains('hidden');
    mobileControlsEl.classList.toggle('hidden', !show);
    mobileControlsEl.setAttribute('aria-hidden', show ? 'false' : 'true');
    document.body.classList.toggle('mobile-controls-active', show);
    if (wasHidden !== !show) resize();
  }

  function bindMobileControls() {
    if (!IS_TOUCH_DEVICE || !mobileControlsEl) return;
    mobileControlsEl.querySelectorAll('.mc-btn').forEach((btn) => {
      const action = btn.dataset.action;
      btn.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        if (!gameRunning || paused) return;
        btn.classList.add('is-pressed');
        if (btn.setPointerCapture) {
          try { btn.setPointerCapture(ev.pointerId); } catch (e) {}
        }
        pressTouchControl(action);
      });
      const endPress = () => {
        if (!btn.classList.contains('is-pressed')) return;
        btn.classList.remove('is-pressed');
        releaseTouchControl(action);
      };
      btn.addEventListener('pointerup', endPress);
      btn.addEventListener('pointercancel', endPress);
      btn.addEventListener('lostpointercapture', endPress);
      btn.addEventListener('contextmenu', (ev) => ev.preventDefault());
    });
  }

  // ── Start ────────────────────────────────────────────────────────
  function laneY(lane) {
    const th = Math.round(22 * sc);
    return LANE_TOP + lane * LANE_H + LANE_H / 2 - th / 2;
  }

  function startGame(isMultiplayer = false, opts = {}) {
    if (window.CONFIG?.DEBUG) console.log('[GAME] startGame', { equipped: window.LR.equipped, multiplayer: isMultiplayer, daily: !!opts.daily });
    dailyMode = !isMultiplayer && !!opts.daily;
    dailyRng = dailyMode ? seededRandom('lizardrun-daily-' + getUtcDateKey()) : Math.random;
    requestMobileLandscape();
    startScreen.classList.add('hidden');
    gameoverScreen.classList.add('hidden');
    gameOverKind = null;
    runResultShown = false;
    const restartBtnEl = document.getElementById('restart-btn');
    if (restartBtnEl) restartBtnEl.textContent = 'Play Again';
    document.getElementById('go-details')?.classList.add('hidden');

    const powerup = window.LR.equipped.powerup;
    multiplayerMode = isMultiplayer;
    multiplayerRunning = isMultiplayer;
    mpPredatorAlert = '';
    paused = false;
    pausedByOrientation = false;
    keys = {};
    setMobileControlsVisible(true);
    document.getElementById('mp-chat-bar')?.classList.toggle('hidden', !isMultiplayer || mpSpectator);

    tuatara = {
      x: Math.round(100 * scaleX), lane: 1,
      y: laneY(1), targetY: laneY(1),
      w: Math.round(44 * sc), h: Math.round(22 * sc),
      frame: 0, frameTimer: 0,
      burrowCooldown: 0, burstCooldown: 0,
      jumpCooldown: 0, jumpTimer: 0,
      inBurrow: false, burrowTimer: 0,
      shieldHits:  powerup === 'scalemail' ? 1 : (powerup === 'ironskin' ? 2 : 0),
      shieldFlash: 0,
      energy: ENERGY_START,
      sprinting: false,
      pushCooldown: 0,
      predictedLane: 1,
      ackWaitSince: 0,
      visualLane: 1,
      serverLane: 1,
      inputSeq: 0,
      lastInputAt: 0,
      usedSecondWind: false
    };

    zones         = [];
    obstacles     = [];
    particles     = [];
    pickups       = [];
    mpZones       = [];
    mpFrenzy      = false;
    mpFrenzyBannerUntil = 0;
    mpClockAt     = 0;
    mpClockAtServer = 0;
    mpLastFrame = -1;
    mpLastStateAt = performance.now();
    mpConnectionSlow = false;
    mpInputQueue = [];
    mpInputFlushScheduled = false;
    mpTimeLeftMs  = isMultiplayer ? mpMatchDurationMs : 0;
    mpFrenzyLeftMs = 0;
    comboCount    = 0;
    comboTimer    = 0;
    comboFlash    = 0;
    bestComboThisRun = 0;
    pickupScales  = 0;
    pickupFlash   = 0;
    pickupFlashText = '';
    pickupSpawnCount = 0;
    nextPickupAt  = 60 * 14 + Math.floor(rand() * 60 * 10);
    milestonesDone = 0;
    milestoneFlash = 0;
    milestoneFlashText = '';
    milestoneScales = 0;
    newBestFlash  = 0;
    runBestShown  = false;
    runBestTarget = 0;
    if (!isMultiplayer) {
      if (dailyMode) {
        const dailyRec = readStored(DAILY_KEY, null);
        const today = getLocalDateKey();
        runBestTarget = (dailyRec && dailyRec.date === today) ? (Number(dailyRec.best) || 0) : 0;
      } else {
        runBestTarget = Math.max(Number(window.LR?.best || 0), Number(window.currentUser?.bestScore || 0));
      }
    }
    score         = 0;
    earnedThisRun = 0;
    temp          = TEMP_START;
    energy        = ENERGY_START;
    speed         = 2.5 * scaleX;
    framesSurvived = 0;
    bonusPoints    = 0;
    dodgesThisRun  = 0;
    greenFrames    = 0;
    try {
      showFirstRunTips = !isMultiplayer && localStorage.getItem('lizardrun_seen_tips') !== '1';
    } catch (e) {
      showFirstRunTips = false;
    }
    shieldActive   = tuatara.shieldHits > 0;
    gameRunning    = true;
    window.fbTrack?.('run_start', { mode: isMultiplayer ? 'multiplayer' : (dailyMode ? 'daily' : 'solo') });

    // Solo thermal zones are simulated on the client; in multiplayer the
    // server owns temperature and sends its own zones.
    if (!isMultiplayer) {
      for (let i = 0; i < 6; i++) spawnZone(W + i * Math.round(220 * scaleX));
    }
  }

  // The big button on the result screen. It repeats a daily run, starts a
  // fresh solo run, or opens the multiplayer screen after an online match.
  function restartFromGameOver() {
    if (gameOverKind === 'multiplayer') {
      gameoverScreen.classList.add('hidden');
      startScreen.classList.remove('hidden');
      multiplayerMode = false;
      multiplayerRunning = false;
      gameOverKind = null;
      mpSpectator = false;
      mpLocalDead = false;
      mpChatBubbles = {};
      document.getElementById('mp-chat-bar')?.classList.add('hidden');
      document.getElementById('go-rematch-btn')?.classList.add('hidden');
      document.getElementById('go-rematch-msg')?.classList.add('hidden');
      const rb = document.getElementById('restart-btn');
      if (rb) rb.textContent = 'Play Again';
      // Close the finished match's socket before reopening the lobby screen.
      window.multiplayer?.disconnect?.();
      window.multiplayer?.show?.();
      return;
    }
    startGame(false, { daily: gameOverKind === 'daily' });
  }

  function drawMpChatBubble(id, x, y) {
    const bubble = mpChatBubbles[id];
    if (!bubble) return;
    if (performance.now() > bubble.until) {
      delete mpChatBubbles[id];
      return;
    }
    p.push();
    p.noStroke();
    p.textAlign(p.CENTER, p.CENTER);
    p.textSize(Math.max(10, Math.round(11 * sc)));
    const tw = p.textWidth(bubble.text);
    const bw = tw + Math.round(14 * sc);
    const bh = Math.round(18 * sc);
    p.fill(12, 24, 18, 215);
    p.rect(x - bw / 2, y - bh, bw, bh, Math.round(6 * sc));
    p.fill(240, 248, 230);
    p.text(bubble.text, x, y - bh / 2);
    p.pop();
  }

  function drawLocalChatBubble() {
    if (!mpMyId) return;
    const lane = tuatara?.visualLane ?? tuatara?.predictedLane ?? tuatara?.lane ?? 1;
    const localX = Math.round(MP_TRACK_PLAYER_X * scaleX);
    drawMpChatBubble(String(mpMyId), localX, laneY(lane) - 42 * sc);
  }

  function drawMultiplayerPlayers() {
    if (!mpPlayers) return;
    // Local player is already fully rendered (with skin/hat) by drawLizard(),
    // so only draw opponents here to avoid a duplicate "ghost" of yourself.
    const ids = Object.keys(mpPlayers).filter(id => id !== mpMyId).sort();
    const localX = Math.round(100 * scaleX);

    ids.forEach((id, idx) => {
      const pl = mpPlayers[id];
      if (!pl) return;
      const layout = window.getMultiplayerOpponentLayout?.(idx, localX, scaleX) || { x: localX, side: 1, rank: 1, step: Math.round(55 * scaleX) };
      const x = layout.x;
      if (x < -80 * scaleX || x > W + 80 * scaleX) return;
      const state = mpPlayerStateHistory[id] || null;
      const serverLane = Math.max(0, Math.min(LANE_COUNT - 1, Number(pl.lane ?? state?.serverLane ?? 1)));
      const baseLane = Number(state?.lane ?? serverLane);
      // Blend over a little more than one server tick, so opponents move
      // smoothly even when the server sends fewer or more states per second.
      const stateWindowMs = Math.max(70, Math.min(260, (1000 / (Number(mpServerTickRate) || 12.5)) * 1.25));
      const age = Math.max(0, Math.min(1, (performance.now() - (state?.receivedAt || performance.now())) / stateWindowMs));
      const blend = 1 - Math.pow(1 - age, 2);
      const lane = Math.max(0, Math.min(LANE_COUNT - 1, state ? baseLane + (serverLane - baseLane) * blend : serverLane));
      const baseY = laneY(lane);
      const jumpTimer = Math.min(20, Number(pl.jumpActive ?? pl.jumpTimer ?? 0));
      const jumpOffset = jumpTimer > 0 ? -Math.sin((jumpTimer / 20) * Math.PI) * 18 * sc : 0;
      const y = baseY + jumpOffset;

      const alive = pl.alive !== false;
      const alpha = alive ? 220 : 90;

      p.push();
      p.translate(x, y);
      p.noStroke();
      p.fill(alive ? 205 : 120, alive ? 90 : 90, alive ? 90 : 90, alpha);
      p.ellipse(0, 0, 40 * sc, 20 * sc);
      // Show the opponent's body temperature above their name. It tells you
      // when they are close to overheating or freezing.
      const oppTemp = Number(pl.temp);
      let tempCol = [255, 235, 160];
      if (Number.isFinite(oppTemp)) {
        if (oppTemp > TEMP_SAFE_HI) tempCol = [255, 160, 95];
        else if (oppTemp < TEMP_SAFE_LO) tempCol = [140, 195, 255];
        else tempCol = [165, 235, 165];
      }
      p.fill(tempCol[0], tempCol[1], tempCol[2], alpha);
      p.textSize(Math.max(9, 10 * sc));
      p.textAlign(p.CENTER, p.CENTER);
      p.text(Number.isFinite(oppTemp) ? oppTemp.toFixed(0) + '°C' : '', 0, -30 * sc);
      p.fill(255, alpha);
      p.textSize(Math.max(10, 12 * sc));
      const display = publicPlayerName(pl.username, 'Opponent');
      p.text(alive ? display : display + ' 💀', 0, -17 * sc);
      p.pop();
      drawMpChatBubble(String(id), x, y - 42 * sc);
    });

    if (mpPredatorAlert) {
      p.fill(235, 80, 80, 230);
      p.textSize(Math.max(14, 16 * sc));
      p.textAlign(p.CENTER);
      p.text(mpPredatorAlert, W / 2, 30 * scaleY);
    }
  }

  function drawMultiplayerObstacles() {
    if (!mpObstacles || !mpObstacles.length) return;
    const localX = Math.round(MP_TRACK_PLAYER_X * scaleX);
    const s = sc;

    const now = performance.now();
    for (const o of mpObstacles) {
      const lane = Math.max(0, Math.min(LANE_COUNT - 1, o.lane ?? 0));
      const historyEntry = mpObstacleHistory[o._dispKey];
      const progress = historyEntry
        ? obstacleDisplayProgress(historyEntry, now)
        : Math.max(0, Math.min(MP_OBSTACLE_EXIT_PROGRESS, o.progress ?? 0));
      const cy = laneY(lane) + Math.round(11 * sc); // vertical center of lane sprite
      // Progress 0 is the right edge, 1 is the lizard's x, and 1.2 is off the
      // left edge, so hazards run across the whole screen like in solo.
      const cx = p.lerp(MP_OBSTACLE_SPAWN_X * scaleX, localX, progress);
      if (cx < -80 * s || cx > W + 80 * s) continue;
      const bob = Math.sin(p.frameCount * 0.05 + lane * 0.35) * 0.8 * s;

      p.noStroke();
      if (o.type === 'rat') {
        p.fill(125,105,85); p.ellipse(cx, cy+bob, 28*s, 15*s);
        p.fill(110,90,70);  p.ellipse(cx+14*s, cy-2*s+bob, 14*s, 12*s);
        p.fill(155,95,95);  p.ellipse(cx+18*s, cy-9*s+bob, 6*s, 8*s);
        p.fill(255,120,100,200); p.textSize(Math.max(8,8*s)); p.textAlign(p.CENTER);
        p.text('RAT', cx, cy - 18*s + bob);
      } else if (o.type === 'stoat') {
        p.fill(195,170,125); p.ellipse(cx,cy+bob,36*s,13*s);
        p.ellipse(cx+18*s,cy-2*s+bob,12*s,11*s);
        p.fill(75,38,18); p.ellipse(cx+22*s,cy-5*s+bob,5*s,7*s);
        p.fill(255,160,80,200); p.textSize(Math.max(8,8*s)); p.textAlign(p.CENTER);
        p.text('STOAT', cx, cy - 18*s + bob);
      } else {
        p.fill(180,165,145); p.ellipse(cx,cy+bob,32*s,16*s);
        p.ellipse(cx+16*s,cy-2*s+bob,18*s,14*s);
        p.fill(160,145,125);
        p.triangle(cx+12*s,cy-9*s+bob, cx+15*s,cy-18*s+bob, cx+19*s,cy-9*s+bob);
        p.fill(255,220,220,200); p.textSize(Math.max(8,8*s)); p.textAlign(p.CENTER);
        p.text('CAT', cx, cy - 18*s + bob);
      }
    }
  }

  // ── Draw ─────────────────────────────────────────────────────────
  p.draw = function() {
    const now = performance.now();
    const deltaMs = Math.max(1, now - (perfLastFrameAt || now));
    perfLastFrameAt = now;
    updatePerfDebugStats(deltaMs);

    if (!gameRunning) {
      perfSnapshot = {
        players: Object.keys(mpPlayers || {}).length,
        enemies: mpObstacles?.length || 0,
        objects: (obstacles?.length || 0) + (zones?.length || 0) + (particles?.length || 0) + (mpObstacles?.length || 0)
      };
      drawBackground();
      drawGroundLanes();
      refreshPerfDebugOverlay();
      return;
    }

    // Pause handling (single-player only)
    if (paused && !multiplayerRunning) {
      render();
      drawHUD();
      return;
    }

    if (multiplayerRunning) {
      framesSurvived++;
      // The server owns the multiplayer score and sends it with every state.
      // Do not replace it here with a local guess, or the HUD number jumps
      // between two different values.
      speed = (2.5 + framesSurvived / 2200) * scaleX;

      // In multiplayer the server is authoritative for deaths and many gameplay outcomes.
      // Keep the visual path lightweight so the client stays responsive.
      update();
      if (mpLastStateAt > 0 && performance.now() - mpLastStateAt > 2200) {
        mpConnectionSlow = true;
      }
      drawBackground();
      drawGroundLanes();
      drawZones(getMultiplayerZonesForDraw());
      perfSnapshot = {
        players: Object.keys(mpPlayers || {}).length,
        enemies: mpObstacles?.length || 0,
        objects: (obstacles?.length || 0) + (zones?.length || 0) + (particles?.length || 0) + (mpObstacles?.length || 0)
      };
      drawMultiplayerObstacles();
      drawMultiplayerPlayers();
      drawMultiplayerHUD();
      if (!mpSpectator && !mpLocalDead) {
        drawLizard();
        drawLocalChatBubble();
      }
      if (mpLocalDead && !mpSpectator) {
        // Dead players stay in the room as watchers in 3-4 player matches.
        p.push();
        p.noStroke();
        const bandH = Math.round(30 * sc);
        const bandY = LANE_TOP + (LANE_COUNT * LANE_H - bandH) / 2;
        p.fill(10, 16, 12, 190);
        p.rect(0, bandY, W, bandH);
        p.fill(255, 225, 190);
        p.textAlign(p.CENTER, p.CENTER);
        p.textStyle(p.BOLD);
        p.textSize(Math.max(12, Math.round(15 * sc)));
        p.text("You're out! Watching the rest of the match...", W / 2, bandY + bandH / 2);
        p.textStyle(p.NORMAL);
        p.pop();
      }
      refreshPerfDebugOverlay();
      return;
    }

    framesSurvived++;
    score = Math.floor(framesSurvived / 60 * 10) + bonusPoints;

    // 100m milestones pay +2 scales each, with a short popup and sound.
    const milestonesNow = window.LRRewards.milestonesReached(score);
    if (milestonesNow > milestonesDone) {
      const gained = milestonesNow - milestonesDone;
      const perMilestone = window.LRRewards.MILESTONE_SCALES;
      milestonesDone = milestonesNow;
      milestoneScales += gained * perMilestone;
      milestoneFlash = 80;
      milestoneFlashText = `${milestonesNow * 100}m! +${gained * perMilestone} \ud83e\udd8e`;
      window.LRAudio?.play('milestone');
    }
    // Tell the player once when they run past their old best.
    if (!runBestShown && runBestTarget > 0 && score > runBestTarget) {
      runBestShown = true;
      newBestFlash = 120;
      window.LRAudio?.play('best');
    }

    const hoarder = window.LR.equipped.powerup === 'hoarder';
    earnedThisRun = Math.floor(score / 10) * (hoarder ? 2 : 1);

    speed = (3.0 + framesSurvived / 1400) * scaleX;

    perfSnapshot = {
      players: Object.keys(mpPlayers || {}).length,
      enemies: mpObstacles?.length || 0,
      objects: (obstacles?.length || 0) + (zones?.length || 0) + (particles?.length || 0) + (mpObstacles?.length || 0)
    };
    update();
    render();
    checkDeath();
    refreshPerfDebugOverlay();
  };

  // ── Update ───────────────────────────────────────────────────────
  function update() {
    // Perks are single-player only. The server does not apply them, so use a
    // neutral loadout in multiplayer to keep local prediction in step.
    const eq = multiplayerRunning ? { powerup: 'none' } : window.LR.equipped;

    if (!multiplayerRunning && !tuatara.inBurrow) {
      if ((keys['ArrowUp'] || keys['w']) && tuatara.lane > 0) {
        tuatara.lane--;
        tuatara.targetY = laneY(tuatara.lane);
        keys['ArrowUp'] = keys['w'] = false;
        window.LRAudio?.play('lane');
      }
      if ((keys['ArrowDown'] || keys['s']) && tuatara.lane < LANE_COUNT - 1) {
        tuatara.lane++;
        tuatara.targetY = laneY(tuatara.lane);
        keys['ArrowDown'] = keys['s'] = false;
        window.LRAudio?.play('lane');
      }
    }

    if (multiplayerRunning) {
      const desiredLane = tuatara.visualLane ?? tuatara.predictedLane ?? tuatara.serverLane ?? tuatara.lane ?? 1;
      const clampedLane = Math.max(0, Math.min(LANE_COUNT - 1, desiredLane));
      const laneDelta = clampedLane - (tuatara.visualLane ?? tuatara.predictedLane ?? tuatara.lane ?? 1);
      tuatara.visualLane = clampedLane;
      tuatara.predictedLane = clampedLane;
      tuatara.lane = clampedLane;
      if (Math.abs(laneDelta) > 0.001) {
        tuatara.targetY = laneY(clampedLane);
      }
    }

    tuatara.y += (tuatara.targetY - tuatara.y) * (multiplayerRunning ? 0.48 : 0.22);

    if (tuatara.burrowCooldown > 0) tuatara.burrowCooldown--;
    if (keys[' '] && tuatara.burrowCooldown === 0 && !tuatara.inBurrow) {
      if (window.CONFIG?.DEBUG) console.debug('[GAME] burrow start', { powerup: eq.powerup });
      const dur = eq.powerup === 'marathon' ? 180 : 90;
      const cd  = eq.powerup === 'featherlight' ? 100 : 180;
      tuatara.inBurrow       = true;
      tuatara.burrowTimer    = dur;
      tuatara.burrowCooldown = cd;
      keys[' ']              = false;
      window.LRAudio?.play('burrow');
    }
    if (tuatara.inBurrow) {
      tuatara.burrowTimer--;
      // Burrowing cools the lizard, but stops at the green zone floor, so a
      // full burrow cannot freeze it from a normal body temperature.
      if (temp > BURROW_CHILL_FLOOR) temp = Math.max(BURROW_CHILL_FLOOR, temp - 0.08);
      if (tuatara.burrowTimer <= 0) tuatara.inBurrow = false;
    }

    let burst = 0;
    let sprinting = false;
    if (tuatara.burstCooldown > 0) tuatara.burstCooldown--;
    const burstCD = eq.powerup === 'sprinter' ? 40 : 80;
    if (keys['ArrowRight'] && tuatara.burstCooldown === 0) {
      if (window.CONFIG?.DEBUG) console.debug('[GAME] burst start', { powerup: eq.powerup });
      const cometBurst = eq.powerup === 'cometburst';
      burst = (cometBurst ? 4.2 : 2.5) * scaleX;
      tuatara.burstCooldown = burstCD;
      temp += cometBurst ? 1.8 : 1.4;
      keys['ArrowRight'] = false;
      window.LRAudio?.play('burst');
    }

    if (keys['Shift'] && tuatara.energy > 0 && !tuatara.inBurrow) {
      sprinting = true;
    }
    if (sprinting) {
      const drain = eq.powerup === 'adrenaline' ? SPRINT_ENERGY_DRAIN * 0.6 : SPRINT_ENERGY_DRAIN;
      tuatara.energy = Math.max(0, tuatara.energy - drain);
      temp += 0.02;
    } else {
      tuatara.energy = Math.min(ENERGY_MAX, tuatara.energy + ENERGY_REGEN_RATE);
    }
    tuatara.sprinting = sprinting;

    // Local single-player jump handling
    if (tuatara.jumpCooldown > 0) tuatara.jumpCooldown--;
    if (keys['j'] && tuatara.jumpCooldown === 0 && !tuatara.inBurrow) {
      tuatara.jumpTimer = 20; // frames (also dodges ground hazards)
      tuatara.jumpCooldown = 60;
      keys['j'] = false;
      window.LRAudio?.play('jump');
    }
    if (tuatara.jumpTimer > 0) {
      // Create a vertical offset for rendering (handled in drawLizard)
      tuatara.jumpTimer--;
    }

    const scrollSpeed = (speed + burst) * (sprinting ? SPRINT_SPEED_MULT : 1);

    if (!multiplayerRunning) {
      const nextScroll = Math.max(2.2 * scaleX, scrollSpeed * 0.95);
      for (let z of zones)     z.x -= nextScroll;
      for (let o of obstacles) o.x -= nextScroll;
      zones     = zones.filter(z => z.x + z.w > -40);
      obstacles = obstacles.filter(o => o.x + tuatara.w * 1.5 > -40);

      for (let pu of pickups) pu.x -= nextScroll;
      pickups = pickups.filter(pu => pu.x + pu.w > -40);
      if (framesSurvived >= nextPickupAt && pickups.length === 0) {
        spawnPickup();
        nextPickupAt = framesSurvived + 60 * 18 + Math.floor(rand() * 60 * 10);
      }
      if (comboTimer > 0) {
        comboTimer--;
        if (comboTimer === 0) comboCount = 0;
      }

      const lastZ = zones[zones.length - 1];
      if (!lastZ || lastZ.x + lastZ.w < W + 80) spawnZone(W + 60);

      const obsOnScreen = obstacles.filter(o => o.x > W - 20).length;
      let spawnChance = p.map(framesSurvived, 60, 2200, 0.018, 0.05);
      if (eq.powerup === 'luckycharm') spawnChance *= 0.7;
      if (obsOnScreen < 3 && framesSurvived > 60 && rand() < spawnChance) {
        spawnObstacle();
      }
    }

    const heatMult = eq.powerup === 'coolblood' ? 0.75 : (eq.powerup === 'thermalcore' ? 0.85 : 1.0);
    let inZone = false;
    for (let z of zones) {
      const tx = tuatara.x + tuatara.w / 2;
      const ty = tuatara.y + tuatara.h / 2;
      if (tx > z.x && tx < z.x + z.w && ty > z.yTop && ty < z.yBot) {
        inZone = true;
        const rate = z.heatRate > 0 ? z.heatRate * heatMult : z.heatRate;
        temp += rate;
      }
    }
    if (!inZone && !tuatara.inBurrow) {
      const thermal = eq.powerup === 'thermalcore';
      const zen     = eq.powerup === 'zenmode';
      let hotRate = 0.017, coldRate = 0.026, neutralRate = 0.007;
      if (thermal) { hotRate *= 0.65; coldRate *= 0.65; }
      if (zen)     { hotRate *= 1.6;  coldRate *= 1.6; }
      if (temp > TEMP_SAFE_HI)      temp -= hotRate;
      else if (temp < TEMP_SAFE_LO) temp -= coldRate;
      else                           temp += neutralRate;
    }
    temp = p.constrain(temp, TEMP_MIN, TEMP_MAX);

    if (!multiplayerRunning) {
      // Green-zone bonus: +2 points for every second spent in the safe zone.
      if (temp >= TEMP_SAFE_LO && temp <= TEMP_SAFE_HI && !tuatara.inBurrow) {
        greenFrames++;
        if (greenFrames % 60 === 0) bonusPoints += 2;
      }
      const trailItem = window.LR.equipped.trail;
      const trailData = STORE_ITEMS.trails.find(t => t.id === trailItem);
      if (!REDUCED_MOTION && trailData?.col && framesSurvived % 3 === 0 && !tuatara.inBurrow) {
        particles.push({
          x: tuatara.x + p.random(0, 10 * sc),
          y: tuatara.y + tuatara.h / 2 + p.random(-4 * sc, 4 * sc),
          vx: -p.random(0.5, 1.8) * scaleX,
          vy: p.random(-0.5, 0.5),
          life: 35, maxLife: 35,
          col: trailData.col
        });
      }

      for (let pt of particles) {
        pt.x += pt.vx * 0.9;
        pt.y += pt.vy * 0.9;
        pt.life--;
      }
      particles = particles.filter(pt => pt.life > 0);
    }

    if (comboFlash > 0) comboFlash--;
    if (pickupFlash > 0) pickupFlash--;
    if (milestoneFlash > 0) milestoneFlash--;
    if (newBestFlash > 0) newBestFlash--;
    if (tuatara.shieldFlash > 0) tuatara.shieldFlash--;

    if (!multiplayerRunning) {
      // Near-miss bonus: the hazard passed the lizard in the same or next lane
      // (so the lizard dodged it by moving, jumping or burrowing out of the way).
      for (const o of obstacles) {
        if (!o.passed && o.x + o.w < tuatara.x) {
          o.passed = true;
          const oMid = (o.yTop + o.yBot) / 2;
          const lizMid = tuatara.y + tuatara.h / 2;
          if (Math.abs(oMid - lizMid) <= LANE_H * 1.5) {
            dodgesThisRun++;
            // Close passes in a quick chain build a combo: +5, +10, +15, +20, +25.
            comboCount = comboTimer > 0 ? comboCount + 1 : 1;
            comboTimer = 150;
            comboFlash = 45;
            if (comboCount > bestComboThisRun) bestComboThisRun = comboCount;
            bonusPoints += Math.min(25, 5 * comboCount);
            window.LRAudio?.play('bonus');
          }
        }
      }
    }

    if (!tuatara.inBurrow && !multiplayerRunning) {
      for (let i = obstacles.length - 1; i >= 0; i--) {
        const o   = obstacles[i];
        if (tuatara.jumpTimer > 0) continue; // a jump clears ground hazards
        const pad = 4 * sc;
        const hit = tuatara.x + tuatara.w - pad > o.x + pad &&
                    tuatara.x + pad < o.x + o.w - pad &&
                    tuatara.y + tuatara.h - pad > o.yTop &&
                    tuatara.y + pad < o.yBot;
        if (hit) {
          if (tuatara.shieldHits > 0) {
            tuatara.shieldHits--;
            tuatara.shieldFlash = 40;
            shieldActive = tuatara.shieldHits > 0;
            window.LRAudio?.play('hit');
            obstacles.splice(i, 1);
          } else {
            const labels = { rat: 'A rat', stoat: 'A stoat', cat: 'A cat' };
            triggerDeath('Caught!', (labels[o.type] || 'Something') + ' got you');
            return;
          }
        }
      }
    }

    if (!multiplayerRunning) {
      for (let i = pickups.length - 1; i >= 0; i--) {
        const pu = pickups[i];
        const pad = 4 * sc;
        const hit = tuatara.x + tuatara.w - pad > pu.x + pad &&
                    tuatara.x + pad < pu.x + pu.w - pad &&
                    tuatara.y + tuatara.h - pad > pu.yTop &&
                    tuatara.y + pad < pu.yBot;
        if (hit) {
          pickups.splice(i, 1);
          const reward = window.LRRewards.pickupReward(pu.type);
          let label = reward.label;
          if (reward.shieldHits > 0) {
            const before = tuatara.shieldHits || 0;
            tuatara.shieldHits = window.LRRewards.clampShieldHits(before, reward.shieldHits);
            shieldActive = tuatara.shieldHits > 0;
            tuatara.shieldFlash = 45;
            if (tuatara.shieldHits === before) label = 'Shield full';
          }
          pickupScales += reward.scales || 0;
          bonusPoints += reward.points || 0;
          pickupFlash = 45;
          pickupFlashText = label;
          window.LRAudio?.play(reward.sound || 'bonus');
        }
      }
    }

    tuatara.frameTimer++;
    if (tuatara.frameTimer > 8) {
      tuatara.frame = (tuatara.frame + 1) % 2;
      tuatara.frameTimer = 0;
    }
  }

  // ── Spawn ─────────────────────────────────────────────────────────
  function spawnZone(startX) {
    const types = ['shade','shade','sun','dappled','deepshade'];
    const type  = types[Math.floor(rand() * types.length) % types.length];
    const laneA = Math.floor(rand() * LANE_COUNT);
    const laneB = Math.min(laneA + 1 + Math.floor(rand() * 2), LANE_COUNT - 1);
    const rates = { sun: 0.075, dappled: 0.022, shade: -0.028, deepshade: -0.055 };
    zones.push({
      type, x: startX,
      w: (110 + rand() * 150) * scaleX,
      yTop: LANE_TOP + laneA * LANE_H,
      yBot: LANE_TOP + (laneB + 1) * LANE_H,
      heatRate: rates[type]
    });
  }

  function spawnObstacle() {
    const lane  = Math.floor(rand() * LANE_COUNT);
    const typeRoll = rand();
    const type  = typeRoll < 0.667 ? 'rat'
      : typeRoll < 0.833 ? 'stoat'
      : (framesSurvived > 900 ? 'cat' : 'rat');
    const ow    = Math.round(36 * sc);
    obstacles.push({
      type, x: W + 20, w: ow,
      yTop: LANE_TOP + lane * LANE_H + Math.round(4 * sc),
      yBot: LANE_TOP + (lane + 1) * LANE_H - Math.round(4 * sc),
      animFrame: 0
    });
  }

  function spawnPickup() {
    const type = window.LRRewards.pickupTypeForIndex(pickupSpawnCount);
    pickupSpawnCount++;
    const lane = Math.floor(rand() * LANE_COUNT);
    pickups.push({
      type,
      x: W + 20,
      w: Math.round(26 * sc),
      yTop: LANE_TOP + lane * LANE_H + Math.round(6 * sc),
      yBot: LANE_TOP + (lane + 1) * LANE_H - Math.round(6 * sc),
      anim: 0
    });
  }

  // ── Render ────────────────────────────────────────────────────────
  function render() {
    drawBackground();
    drawGroundLanes();
    drawZones();
    drawPickups();
    drawParticles();
    drawObstacles();
    drawLizard();
    drawHUD();
  }

  function drawBackground() {
    p.noStroke();
    p.fill(20, 38, 15);
    p.rect(0, 0, W, LANE_TOP);
    p.fill(255, 255, 200, 40);
    for (let i = 0; i < 8; i++) {
      const sx = ((i * 137 + framesSurvived * 0.14) % W);
      const sy = (i * 53) % (LANE_TOP - 6) + 3;
      p.ellipse(sx, sy, 2, 2);
    }
  }

  function drawGroundLanes() {
    p.noStroke();
    for (let i = 0; i < LANE_COUNT; i++) {
      const y = LANE_TOP + i * LANE_H;
      p.fill(i % 2 === 0 ? p.color(38,58,28) : p.color(44,68,32));
      p.rect(0, y, W, LANE_H);
      p.stroke(30, 50, 22, 60);
      p.strokeWeight(1);
      p.line(0, y + LANE_H, W, y + LANE_H);
    }
    p.noStroke();
    p.fill(18, 30, 12);
    p.rect(0, LANE_TOP + LANE_COUNT * LANE_H, W, H - LANE_TOP - LANE_COUNT * LANE_H);
  }

  // Server thermal zones use 800x400 base coordinates. Convert them to the
  // current canvas and drift them a little between snapshots for smooth motion.
  // One reusable array is updated in place, so drawing allocates nothing.
  function getMultiplayerZonesForDraw() {
    if (mpZoneDrawCache.length !== mpZones.length) mpZoneDrawCache.length = mpZones.length;
    const now = performance.now();
    const dtMs = Math.min(240, Math.max(0, now - mpZoneSyncAt));
    // Same base speed as the server's zones for the current tick rate.
    const pxPerMs = MP_TRACK_SCROLL_PX_PER_TICK * (Number(mpServerTickRate) || 12.5) / 1000;
    const drift = dtMs * pxPerMs;
    for (let i = 0; i < mpZones.length; i++) {
      const z = mpZones[i];
      const laneA = Math.max(0, Math.min(LANE_COUNT - 1, Math.floor((Number(z.yTop) || 0) / 100)));
      const laneB = Math.max(laneA, Math.min(LANE_COUNT - 1, Math.floor(((Number(z.yBot) || 100) - 1) / 100)));
      const out = mpZoneDrawCache[i] || (mpZoneDrawCache[i] = {});
      out.type = z.type;
      out.x = (Number(z.x) - drift) * scaleX;
      out.w = Number(z.w) * scaleX;
      out.yTop = LANE_TOP + laneA * LANE_H;
      out.yBot = LANE_TOP + (laneB + 1) * LANE_H;
    }
    return mpZoneDrawCache;
  }

  function drawZones(zoneList = zones) {
    p.noStroke();
    for (let z of zoneList) {
      let col;
      if (z.type === 'sun') {
        const pulse = p.sin(p.frameCount * 0.05) * 8;
        col = p.color(215 + pulse, 180, 28, 85);
      } else if (z.type === 'dappled') {
        col = p.color(175, 195, 55, 55);
      } else if (z.type === 'shade') {
        col = p.color(20, 75, 38, 60);
      } else {
        col = p.color(10, 38, 22, 85);
      }
      p.fill(col);
      p.rect(z.x, z.yTop, z.w, z.yBot - z.yTop);

      p.fill(255, 255, 255, 55);
      p.noStroke();
      p.textSize(Math.max(9, 9 * sc));
      p.textAlign(p.LEFT);
      const labels = { sun:'☀ sun', dappled:'~ dappled', shade:'● shade', deepshade:'▼ burrow' };
      p.text(labels[z.type], z.x + 4, z.yTop + Math.round(12 * scaleY));
    }
  }

  function drawPickups() {
    for (const pu of pickups) {
      pu.anim = (pu.anim || 0) + 0.15;
      const cx = pu.x + pu.w / 2;
      const cy = (pu.yTop + pu.yBot) / 2;
      const bob = Math.sin(pu.anim) * 2 * sc;
      const r = Math.max(8, 11 * sc);
      p.noStroke();
      if (pu.type === 'shield') {
        // Blue shield pickup: a glowing hexagon with a bright core.
        p.fill(80, 170, 255, 55 + Math.sin(pu.anim * 1.7) * 25);
        p.ellipse(cx, cy + bob, r * 2.7, r * 2.7);
        p.fill(60, 140, 230);
        p.beginShape();
        for (let i = 0; i < 6; i++) {
          const ang = Math.PI / 6 + i * (Math.PI / 3);
          p.vertex(cx + Math.cos(ang) * r, cy + bob + Math.sin(ang) * r);
        }
        p.endShape(p.CLOSE);
        p.fill(190, 235, 255);
        p.ellipse(cx, cy + bob, r * 0.8, r * 0.8);
        p.noFill();
        p.stroke(220, 245, 255, 190);
        p.strokeWeight(Math.max(1, 1.4 * sc));
        p.ellipse(cx, cy + bob, r * 1.55, r * 1.55);
        p.noStroke();
        p.fill(190, 230, 255, 225);
        p.textSize(Math.max(8, 7.5 * sc));
        p.textAlign(p.CENTER);
        p.text('SHIELD', cx, pu.yTop - 3 * sc);
        continue;
      }
      p.fill(255, 215, 70, 55 + Math.sin(pu.anim * 1.7) * 25);
      p.ellipse(cx, cy + bob, r * 2.6, r * 2.6);
      p.fill(255, 205, 45);
      p.beginShape();
      p.vertex(cx, cy - r + bob);
      p.vertex(cx + r * 0.8, cy + bob);
      p.vertex(cx, cy + r + bob);
      p.vertex(cx - r * 0.8, cy + bob);
      p.endShape(p.CLOSE);
      p.fill(255, 245, 180);
      p.ellipse(cx - r * 0.25, cy - r * 0.25 + bob, r * 0.35, r * 0.35);
      p.fill(255, 235, 160, 220);
      p.textSize(Math.max(8, 7.5 * sc));
      p.textAlign(p.CENTER);
      p.text('SCALE', cx, pu.yTop - 3 * sc);
    }
  }

  function drawParticles() {
    for (let pt of particles) {
      const a = p.map(pt.life, 0, pt.maxLife, 0, 180);
      p.noStroke();
      p.fill(pt.col[0], pt.col[1], pt.col[2], a);
      p.ellipse(pt.x, pt.y,
        p.map(pt.life, 0, pt.maxLife, 1, 5 * sc),
        p.map(pt.life, 0, pt.maxLife, 1, 5 * sc));
    }
  }

  function drawObstacles() {
    for (let o of obstacles) {
      o.animFrame = (o.animFrame || 0) + 0.12;
      const cx  = o.x + o.w / 2;
      const cy  = (o.yTop + o.yBot) / 2;
      const bob = Math.sin(o.animFrame) * 1.5 * sc;
      const s   = sc; // sprite scale
      p.noStroke();

      if (o.type === 'rat') {
        p.fill(125,105,85); p.ellipse(cx, cy+bob, 28*s, 15*s);
        p.fill(110,90,70);  p.ellipse(cx+14*s, cy-2*s+bob, 14*s, 12*s);
        p.fill(155,95,95);  p.ellipse(cx+18*s, cy-9*s+bob, 6*s, 8*s);
        p.stroke(95,75,55); p.strokeWeight(2*s); p.noFill();
        p.beginShape();
        p.curveVertex(cx-12*s,cy+bob); p.curveVertex(cx-16*s,cy+2*s+bob);
        p.curveVertex(cx-22*s,cy-4*s+bob); p.curveVertex(cx-26*s,cy+6*s+bob);
        p.endShape();
        p.noStroke(); p.fill(20); p.ellipse(cx+18*s,cy-2*s+bob,3*s,3*s);
        p.fill(255,120,100,200); p.textSize(Math.max(8,8*s)); p.textAlign(p.CENTER);
        p.text('RAT', cx, o.yTop - 3*sc);

      } else if (o.type === 'stoat') {
        p.fill(195,170,125); p.ellipse(cx,cy+bob,36*s,13*s);
        p.ellipse(cx+18*s,cy-2*s+bob,12*s,11*s);
        p.fill(75,38,18); p.ellipse(cx+22*s,cy-5*s+bob,5*s,7*s);
        p.fill(20); p.ellipse(cx+23*s,cy-3*s+bob,2.5*s,2.5*s);
        p.fill(255,160,80,200); p.textSize(Math.max(8,8*s)); p.textAlign(p.CENTER);
        p.text('STOAT', cx, o.yTop - 3*sc);

      } else {
        p.fill(180,165,145); p.ellipse(cx,cy+bob,32*s,16*s);
        p.ellipse(cx+16*s,cy-2*s+bob,18*s,14*s);
        p.fill(160,145,125);
        p.triangle(cx+12*s,cy-9*s+bob, cx+15*s,cy-18*s+bob, cx+19*s,cy-9*s+bob);
        p.triangle(cx+20*s,cy-9*s+bob, cx+23*s,cy-17*s+bob, cx+26*s,cy-9*s+bob);
        p.fill(80,60,40); p.ellipse(cx+18*s,cy-2*s+bob,5*s,5*s);
        p.fill(255,220,220,200); p.textSize(Math.max(8,8*s)); p.textAlign(p.CENTER);
        p.text('CAT', cx, o.yTop - 3*sc);
      }
    }
  }

  function drawLizard() {
    if (!window.LR) return;
    const eq   = window.LR.equipped;
    const skin = STORE_ITEMS.skins.find(s => s.id === eq.skin)  || STORE_ITEMS.skins[0];
    const hat  = STORE_ITEMS.hats.find(h => h.id === eq.hat)    || STORE_ITEMS.hats[0];

    const tx = tuatara.x, ty = tuatara.y;
    const jumpFrames = Math.min(20, tuatara.jumpTimer || 0);
    const jumpOffset = jumpFrames > 0 ? -Math.sin((jumpFrames / 20) * Math.PI) * 18 * sc : 0;
    const tw = tuatara.w, th = tuatara.h;
    const legOff = tuatara.frame === 0 ? 3*sc : -3*sc;
    const s = sc;

    p.push();
    p.translate(tx + tw/2, ty + th/2 + jumpOffset);

    if (tuatara.inBurrow) {
      p.fill(70,50,25,150); p.noStroke();
      p.ellipse(0, th/2+2*s, tw+14*s, 12*s);
      if (p.frameCount % 8 < 4) { p.pop(); return; }
    }

    if (tuatara.shieldFlash > 0 && tuatara.shieldFlash % 6 < 3) {
      p.fill(100,180,255,60); p.noStroke();
      p.ellipse(0, 0, tw + 20*s, th + 20*s);
    }

    const [br,bg,bb] = skin.body;
    const [vr,vg,vb] = skin.belly;

    if (multiplayerRunning) {
      p.noStroke();
      p.fill(br,bg,bb);
      p.ellipse(-3*s, 0, tw - 8*s, th - 4*s);
      p.fill(vr,vg,vb);
      p.ellipse(2*s, 2*s, tw - 16*s, th - 8*s);
      p.fill(Math.min(255, br + 8), Math.min(255, bg + 8), Math.min(255, bb + 8));
      p.ellipse(tw/2 - 4*s, -1*s, 16*s, 14*s);
      p.fill(25,18,8); p.ellipse(tw/2 + 1*s, -2*s, 4*s, 4*s);
      p.fill(255,240,80,200); p.ellipse(tw/2 + 2*s, -3*s, 2*s, 2*s);
      p.fill(br,bg,bb);
      p.beginShape();
      p.vertex(-tw/2 + 2*s, 1*s);
      p.vertex(-tw/2 - 10*s, -2*s);
      p.vertex(-tw/2 - 4*s, 5*s);
      p.endShape(p.CLOSE);
      p.pop();
      return;
    }

    p.noStroke(); p.fill(0,0,0,35);
    p.ellipse(2*s, th/2+2*s, tw-4*s, 6*s);

    // Tail
    p.fill(br,bg,bb); p.noStroke();
    p.beginShape();
    p.vertex(-tw/2, 0); p.vertex(-tw/2-16*s,-2*s);
    p.vertex(-tw/2-22*s,4*s); p.vertex(-tw/2-14*s,7*s); p.vertex(-tw/2,5*s);
    p.endShape(p.CLOSE);

    // Body
    p.fill(br,bg,bb); p.ellipse(0,0,tw-6*s,th);
    p.fill(vr,vg,vb); p.ellipse(2*s,4*s,tw-16*s,th-6*s);

    // Dorsal spines
    p.fill(Math.max(0,br-20),Math.max(0,bg-20),Math.max(0,bb-20));
    for (let i = -2; i <= 3; i++) {
      p.triangle(i*6*s, -th/2, i*6*s-3*s, -th/2-5*s, i*6*s+3*s, -th/2-5*s);
    }

    // Head
    p.fill(Math.min(255,br+10),Math.min(255,bg+10),Math.min(255,bb+10));
    p.ellipse(tw/2-2*s,-1*s,20*s,16*s);

    // Eye
    p.fill(25,18,8); p.ellipse(tw/2+2*s,-3*s,5*s,5*s);
    p.fill(255,240,80,200); p.ellipse(tw/2+3*s,-4*s,2*s,2*s);

    // Legs
    p.stroke(Math.max(0,br-15),Math.max(0,bg-15),Math.max(0,bb-15));
    p.strokeWeight(2.5*s);
    p.line(tw/4,  th/2-2*s, tw/4+6*s,   th/2+legOff+6*s);
    p.line(tw/4,  th/2-2*s, tw/4-2*s,   th/2-legOff+6*s);
    p.line(-tw/4, th/2-2*s, -tw/4+6*s,  th/2-legOff+6*s);
    p.line(-tw/4, th/2-2*s, -tw/4-4*s,  th/2+legOff+6*s);

    if (shieldActive && tuatara.shieldHits > 0) {
      p.noFill();
      p.stroke(100,180,255, 80 + p.sin(p.frameCount*0.1)*40);
      p.strokeWeight(2*s);
      p.ellipse(0,0,tw+16*s,th+16*s);
    }

    drawHatP5(hat.type, tw, th, s);
    p.pop();
  }

  function drawHatP5(type, tw, th, s) {
    if (!type) return;
    const hx = tw/2 - 2*s;
    const hy = -th/2 - 2*s;
    p.noStroke();
    if (type === 'cowboy') {
      p.fill(139,94,60); p.ellipse(hx,hy+6*s,24*s,6*s); p.rect(hx-8*s,hy-10*s,16*s,14*s);
      p.fill(100,60,30); p.rect(hx-8*s,hy+2*s,16*s,3*s);
    } else if (type === 'crown') {
      p.fill(255,215,0); p.rect(hx-10*s,hy-4*s,20*s,12*s);
      p.triangle(hx-10*s,hy-4*s, hx-6*s,hy-14*s, hx-2*s,hy-4*s);
      p.triangle(hx-1*s, hy-4*s, hx+3*s,hy-14*s, hx+7*s,hy-4*s);
      p.triangle(hx+7*s, hy-4*s, hx+11*s,hy-14*s, hx+10*s,hy-4*s);
      p.fill(255,60,60); p.ellipse(hx+1*s,hy-9*s,4*s,4*s);
    } else if (type === 'party') {
      p.fill(255,105,180);
      p.triangle(hx-9*s,hy+4*s, hx+1*s,hy-16*s, hx+9*s,hy+4*s);
      p.fill(255,220,0); p.ellipse(hx+1*s,hy-17*s,5*s,5*s);
    } else if (type === 'bucket') {
      p.fill(74,144,217); p.rect(hx-9*s,hy-8*s,18*s,14*s,2*s);
      p.fill(90,160,230); p.rect(hx-11*s,hy-1*s,22*s,4*s,1*s);
    } else if (type === 'tophat') {
      p.fill(22,22,22); p.rect(hx-8*s,hy-16*s,16*s,18*s,2*s);
      p.rect(hx-12*s,hy+1*s,24*s,4*s,1*s);
      p.fill(200,170,0); p.rect(hx-8*s,hy-2*s,16*s,3*s);
    } else if (type === 'halo') {
      p.noFill();
      p.stroke(255,240,100, 150+p.sin(p.frameCount*0.1)*80);
      p.strokeWeight(3*s); p.ellipse(hx,hy-12*s,22*s,8*s);
    } else if (type === 'wizard') {
      p.fill(85,45,150);
      p.triangle(hx-11*s, hy+3*s, hx+2*s, hy-24*s, hx+9*s, hy+2*s);
      p.fill(255,215,0);
      p.ellipse(hx+1*s, hy-16*s, 3*s, 3*s);
      p.ellipse(hx-4*s, hy-6*s, 2*s, 2*s);
      p.fill(60,30,110); p.ellipse(hx-1*s, hy+3*s, 22*s, 5*s);
    } else if (type === 'ninja') {
      p.fill(20,20,25);
      p.rect(hx-11*s, hy-2*s, 22*s, 6*s, 2*s);
      p.triangle(hx+9*s, hy, hx+18*s, hy-4*s, hx+18*s, hy+3*s);
      p.fill(210,40,40); p.rect(hx-11*s, hy-0.5*s, 22*s, 2*s);
    }
  }

  function drawHudStrip() {
    p.noStroke();
    p.fill(10, 14, 8, 228);
    p.rect(0, 0, W, LANE_TOP - 2);
    p.stroke(150, 200, 120, 38);
    p.strokeWeight(1);
    p.line(0, LANE_TOP - 2, W, LANE_TOP - 2);
    p.noStroke();
  }

  function drawTempBar(bx, by, bw) {
    const sy = scaleY;
    const bh = Math.round(12 * sy);
    const labelSize = Math.max(8, Math.round(9.5 * sy));
    const valueSize = Math.max(8, Math.round(10.5 * sy));
    const labelY = by - Math.round(4 * sy);

    p.noStroke();
    p.fill(28, 30, 20);
    p.rect(bx, by, bw, bh, 5);

    const safeS = p.map(TEMP_SAFE_LO, TEMP_MIN, TEMP_MAX, 0, bw);
    const safeE = p.map(TEMP_SAFE_HI, TEMP_MIN, TEMP_MAX, 0, bw);
    p.fill(40, 80, 160, 95);
    p.rect(bx, by, safeS, bh, 5, 0, 0, 5);
    p.fill(40, 158, 60, 95);
    p.rect(bx + safeS, by, safeE - safeS, bh);
    p.fill(195, 78, 28, 95);
    p.rect(bx + safeE, by, bw - safeE, bh, 0, 5, 5, 0);

    const fillW = p.constrain(p.map(temp, TEMP_MIN, TEMP_MAX, 0, bw), 0, bw);
    let fillCol;
    if (temp < TEMP_SAFE_LO) fillCol = p.color(75, 125, 235);
    else if (temp <= TEMP_SAFE_HI) fillCol = p.color(75, 215, 95);
    else fillCol = p.color(235, p.map(temp, TEMP_SAFE_HI, TEMP_MAX, 175, 55), 38);
    p.fill(fillCol);
    p.rect(bx, by, fillW, bh, 5);

    p.noFill();
    p.stroke(255, 255, 255, 36);
    p.strokeWeight(1);
    p.rect(bx, by, bw, bh, 5);
    p.noStroke();

    p.textAlign(p.LEFT, p.BASELINE);
    p.textSize(labelSize);
    p.fill(170, 180, 160);
    p.text('TEMP', bx, labelY);
    p.textAlign(p.RIGHT, p.BASELINE);
    p.textSize(valueSize);
    p.fill(fillCol);
    p.text(temp.toFixed(1) + '°C', bx + bw, labelY);
  }

  function drawEnergyBar(bx, by, bw, energyValue) {
    const sy = scaleY;
    const bh = Math.round(8 * sy);
    const labelSize = Math.max(8, Math.round(8.5 * sy));
    const labelY = by - Math.round(3 * sy);
    const pct = p.constrain(energyValue / ENERGY_MAX, 0, 1);

    p.noStroke();
    p.fill(28, 30, 20);
    p.rect(bx, by, bw, bh, 4);
    p.fill(95, 175, 235, 195);
    p.rect(bx, by, bw * pct, bh, 4);
    p.noFill();
    p.stroke(255, 255, 255, 30);
    p.strokeWeight(1);
    p.rect(bx, by, bw, bh, 4);
    p.noStroke();

    p.textAlign(p.LEFT, p.BASELINE);
    p.textSize(labelSize);
    p.fill(150, 165, 145);
    p.text('ENERGY', bx, labelY);
    p.textAlign(p.RIGHT, p.BASELINE);
    p.fill(195, 215, 235);
    p.text(Math.max(0, Math.round(energyValue)) + '%', bx + bw, labelY);
  }

  function drawControlPill(x, y, w, h, label, ready, tint) {
    const sy = scaleY;
    p.noStroke();
    if (ready) p.fill(tint[0], tint[1], tint[2], 36);
    else p.fill(255, 255, 255, 9);
    p.rect(x, y, w, h, 6);
    p.fill(ready ? p.color(tint[0], tint[1], tint[2]) : p.color(115, 112, 98));
    p.textAlign(p.CENTER, p.CENTER);
    p.textSize(Math.max(8, Math.round(9 * sy)));
    p.textStyle(p.BOLD);
    p.text(label, x + w / 2, y + h / 2);
    p.textStyle(p.NORMAL);
  }

  function drawHudPill(x, y, w, h, text, color) {
    p.noStroke();
    p.fill(255, 255, 255, 10);
    p.rect(x, y, w, h, 6);
    p.fill(color);
    p.textAlign(p.CENTER, p.CENTER);
    p.textSize(Math.max(8, Math.round(9 * scaleY)));
    p.textStyle(p.BOLD);
    p.text(text, x + w / 2, y + h / 2);
    p.textStyle(p.NORMAL);
  }

  function drawMultiplayerHUD() {
    drawHudStrip();
    const sy = scaleY;
    const padX = Math.round(14 * scaleX);
    const barW = Math.round(220 * scaleX);
    drawTempBar(padX, Math.round(14 * sy), barW);
    drawEnergyBar(padX, Math.round(40 * sy), barW, tuatara?.energy ?? ENERGY_START);

    // Small status line under the bars: active shield, or a simple match label.
    p.textAlign(p.LEFT, p.BASELINE);
    p.textSize(Math.max(8, Math.round(8.5 * sy)));
    if (mpSpectator) {
      p.fill(150, 200, 255);
      p.text('Spectating', padX, Math.round(56 * sy));
    } else if (mpLocalDead) {
      p.fill(255, 160, 140);
      p.text('You are out', padX, Math.round(56 * sy));
    } else if (tuatara && tuatara.shieldHits > 0) {
      p.fill(120, 185, 255);
      p.text('Shield x' + tuatara.shieldHits, padX, Math.round(56 * sy));
    } else if (mpFrenzy) {
      p.fill(255, 120, 95);
      p.text('FRENZY x2 SCORE', padX, Math.round(56 * sy));
    } else {
      p.fill(145, 160, 140);
      p.text('Online match', padX, Math.round(56 * sy));
    }

    // Distance in the center, with the match label or a predator warning below.
    const cx = W / 2;
    p.textAlign(p.CENTER, p.BASELINE);
    p.fill(160, 170, 150);
    p.textSize(Math.max(8, Math.round(9 * sy)));
    p.text(mpSpectator ? 'TOP SCORE' : 'DISTANCE', cx, Math.round(11 * sy));
    p.fill(238, 228, 170);
    p.textSize(Math.max(13, Math.round(19 * sy)));
    p.textStyle(p.BOLD);
    let shownScore = score;
    if (mpSpectator) {
      shownScore = 0;
      for (const id in mpPlayers) {
        const value = Math.floor(Number(mpPlayers[id]?.score) || 0);
        if (value > shownScore) shownScore = value;
      }
    }
    p.text(shownScore + 'm', cx, Math.round(32 * sy));
    p.textStyle(p.NORMAL);
    // Match clock, then the Frenzy overtime clock. Both count down smoothly
    // between server snapshots.
    let clockLabel = 'Match ' + (mpMatchId ? mpMatchId.slice(0, 6) : 'live');
    let clockColor = p.color(150, 190, 150);
    if (mpClockAt > 0) {
      // Prefer the synced server clock (from state.serverNow) so a slow local
      // frame or a throttled timer does not make the match clock drift.
      const elapsedClockMs = mpClockAtServer
        ? Math.max(0, serverNowEstimate() - mpClockAtServer)
        : Math.max(0, performance.now() - mpClockAt);
      if (!mpFrenzy) {
        const remaining = Math.max(0, mpTimeLeftMs - elapsedClockMs);
        const totalSec = Math.ceil(remaining / 1000);
        const mm = Math.floor(totalSec / 60);
        const ss = String(totalSec % 60).padStart(2, '0');
        clockLabel = 'TIME ' + mm + ':' + ss;
        clockColor = remaining <= 30000 ? p.color(255, 190, 90) : p.color(150, 190, 150);
      } else {
        const remaining = Math.max(0, mpFrenzyLeftMs - elapsedClockMs);
        const totalSec = Math.ceil(remaining / 1000);
        const mm = Math.floor(totalSec / 60);
        const ss = String(totalSec % 60).padStart(2, '0');
        clockLabel = 'FRENZY ' + (mm > 0 ? mm + ':' + ss : ss + 's');
        clockColor = p.color(255, 110, 90);
      }
    }
    p.fill(mpPredatorAlert ? p.color(255, 120, 110) : clockColor);
    p.textSize(Math.max(8, Math.round(9 * sy)));
    p.text(mpPredatorAlert ? 'Predator incoming! Dodge now.' : clockLabel, cx, Math.round(49 * sy));
    if (mpConnectionSlow) {
      p.fill(255, 185, 95);
      p.textSize(Math.max(8, Math.round(9 * sy)));
      p.text('Connection slow — waiting for server...', cx, Math.round(64 * sy));
    }

    // Ping and player count on the right.
    const pillW = Math.round(112 * scaleX);
    const pillH = Math.round(20 * sy);
    const pillGap = Math.round(4 * sy);
    const rightClear = IS_TOUCH_DEVICE ? 0 : 42;
    const pillX = W - padX - pillW - rightClear;
    const pillY = Math.round(((LANE_TOP - 2) - (pillH * 2 + pillGap)) / 2);
    const pingValue = Math.round(mpLatency || mpPingAverage || 0);
    drawHudPill(pillX, pillY, pillW, pillH, 'PING ' + pingValue + ' ms', p.color(238, 244, 230));
    // Scores rise at the same rate for both live players, so the useful race
    // information is the rival's temperature: are they close to a death?
    const oppEntry = Object.entries(mpPlayers || {}).find(([id]) => id !== mpMyId);
    const oppTemp = oppEntry ? Number(oppEntry[1]?.temp) : NaN;
    let rivalLabel = mpSpectator ? `PLAYERS ${Object.keys(mpPlayers || {}).length}` : 'WAITING';
    let rivalColor = p.color(190, 205, 185);
    if (!mpSpectator && oppEntry && Number.isFinite(oppTemp)) {
      rivalLabel = 'RIVAL ' + oppTemp.toFixed(0) + (pillW < 96 ? '°' : '°C');
      if (oppTemp > TEMP_SAFE_HI) rivalColor = p.color(255, 170, 110);
      else if (oppTemp < TEMP_SAFE_LO) rivalColor = p.color(140, 195, 255);
      else rivalColor = p.color(180, 230, 175);
    }
    drawHudPill(pillX, pillY + pillH + pillGap, pillW, pillH, rivalLabel, rivalColor);

    // Frenzy overtime visuals: warm tint, pulsing red frame and a big banner.
    if (mpFrenzy) {
      // Reduced-motion players get a steady frame instead of a pulsing one.
      const pulse = REDUCED_MOTION ? 0.35 : 0.5 + 0.5 * Math.sin(p.frameCount * 0.22);
      p.noStroke();
      p.fill(255, 60, 30, 10 + pulse * 16);
      p.rect(0, LANE_TOP, W, H - LANE_TOP);
      p.noFill();
      p.stroke(255, 70, 40, 90 + pulse * 130);
      p.strokeWeight(Math.max(3, 5 * sc));
      p.rect(2, 2, W - 4, H - 4);
      p.noStroke();
    }
    const frenzyBannerLeft = mpFrenzyBannerUntil - performance.now();
    if (mpFrenzy && frenzyBannerLeft > 0) {
      const fade = Math.min(1, frenzyBannerLeft / 750);
      p.textAlign(p.CENTER, p.CENTER);
      p.textStyle(p.BOLD);
      p.fill(255, 80, 50, Math.round(240 * fade));
      p.textSize(Math.max(22, Math.round(46 * sc)));
      p.text('FRENZY!', W / 2, H * 0.40);
      p.textStyle(p.NORMAL);
      p.fill(255, 230, 170, Math.round(235 * fade));
      p.textSize(Math.max(9, Math.round(12 * sy)));
      p.text('TIME IS UP \u00b7 DOUBLE POINTS', W / 2, H * 0.40 + Math.max(24, 32 * sc));
    }
  }

  function drawHUD() {
    drawHudStrip();
    const sy = scaleY;
    const padX = Math.round(14 * scaleX);
    const barW = Math.round(220 * scaleX);
    drawTempBar(padX, Math.round(14 * sy), barW);
    drawEnergyBar(padX, Math.round(40 * sy), barW, tuatara.energy);

    // Small status line under the bars: active shield, or equipped perk name.
    p.textAlign(p.LEFT, p.BASELINE);
    p.textSize(Math.max(8, Math.round(8.5 * sy)));
    if (shieldActive && tuatara.shieldHits > 0) {
      p.fill(120, 185, 255);
      p.text('Shield x' + tuatara.shieldHits, padX, Math.round(56 * sy));
    } else {
      const pu = window.LR.equipped.powerup;
      const pitem = pu && pu !== 'none' ? STORE_ITEMS.powerups.find(x => x.id === pu) : null;
      if (pitem) {
        p.fill(170, 165, 130);
        p.text('Perk: ' + pitem.name, padX, Math.round(56 * sy));
      }
    }

    // Distance in the center.
    const cx = W / 2;
    p.textAlign(p.CENTER, p.BASELINE);
    p.fill(160, 170, 150);
    p.textSize(Math.max(8, Math.round(9 * sy)));
    p.text(dailyMode ? 'DAILY CHALLENGE' : 'DISTANCE', cx, Math.round(11 * sy));
    p.fill(238, 228, 170);
    p.textSize(Math.max(13, Math.round(19 * sy)));
    p.textStyle(p.BOLD);
    p.text(score + 'm', cx, Math.round(32 * sy));
    p.textStyle(p.NORMAL);
    p.fill(150, 205, 150);
    p.textSize(Math.max(8, Math.round(9 * sy)));
    p.text('+' + earnedThisRun + ' scales', cx, Math.round(49 * sy));

    // Compact 2x2 control hints on the right. Players can hide these once they
    // know the keys.
    if (!hideControlHints) {
      const cellW = Math.round(136 * scaleX);
      const cellH = Math.round(20 * sy);
      const rowGap = Math.round(4 * sy);
      const colGap = Math.round(5 * scaleX);
      const gridW = cellW * 2 + colGap;
      // Leave room for the fixed mute button at the top-right of the screen.
      const rightClear = IS_TOUCH_DEVICE ? 0 : 42;
      const gridX = W - padX - gridW - rightClear;
      const gridY = Math.round(((LANE_TOP - 2) - (cellH * 2 + rowGap)) / 2);

      const burrowReady = tuatara.burrowCooldown === 0;
      const burstReady = tuatara.burstCooldown === 0;
      const sprintReady = tuatara.energy > 0;
      const jumpReady = tuatara.jumpCooldown === 0;
      const seconds = (n) => Math.ceil(n / 60) + 's';
      const key = (k) => (IS_TOUCH_DEVICE ? '' : k + '  ');
      const cells = [
        [key('SPACE') + 'Burrow' + (tuatara.inBurrow ? ' ↓' : burrowReady ? '' : ' ' + seconds(tuatara.burrowCooldown)), burrowReady, [107, 214, 111]],
        [key('→') + 'Burst' + (burstReady ? '' : ' ' + seconds(tuatara.burstCooldown)), burstReady, [111, 180, 234]],
        [key('SHIFT') + 'Sprint' + (sprintReady ? '' : ' 0%'), sprintReady, [242, 193, 78]],
        [key('J') + 'Jump' + (jumpReady ? '' : ' ' + seconds(tuatara.jumpCooldown)), jumpReady, [238, 244, 230]],
      ];
      cells.forEach((cell, i) => {
        const col = i % 2;
        const row = Math.floor(i / 2);
        drawControlPill(gridX + col * (cellW + colGap), gridY + row * (cellH + rowGap), cellW, cellH, cell[0], cell[1], cell[2]);
      });
    }

    // Danger flash.
    if (temp >= 29 || temp <= 9.5) {
      const a = p.map(p.sin(p.frameCount * 0.18), -1, 1, 0, 55);
      p.fill(temp >= 29 ? p.color(215, 55, 18, a) : p.color(55, 95, 215, a));
      p.noStroke();
      p.rect(0, LANE_TOP, W, H - LANE_TOP);
    }

    // First-run tips (single-player only, shown once on a new browser).
    if (showFirstRunTips && !multiplayerRunning && !hideControlHints) {
      let tip = '';
      if (framesSurvived < 300) {
        tip = IS_TOUCH_DEVICE
          ? '▲ ▼ change lanes. Stay in the green zone.'
          : '↑ ↓ change lanes. Stay in the green zone.';
      } else if (framesSurvived < 650) {
        tip = IS_TOUCH_DEVICE
          ? 'Use Burrow to hide and Burst for speed.'
          : 'Space burrow · → burst · Shift sprint · J jump';
      } else if (framesSurvived < 950) {
        tip = 'Dodge rats, stoats and cats. Jump over them.';
      } else {
        showFirstRunTips = false;
        try { localStorage.setItem('lizardrun_seen_tips', '1'); } catch (e) {}
      }
      if (tip) {
        const boxW = Math.min(560 * scaleX, W * 0.92);
        const boxH = Math.round(26 * scaleY);
        const boxY = H - boxH - Math.round(10 * scaleY);
        p.noStroke();
        p.fill(10, 14, 8, 205);
        p.rect(W / 2 - boxW / 2, boxY, boxW, boxH, 8);
        p.fill(238, 232, 190);
        p.textAlign(p.CENTER, p.CENTER);
        p.textSize(Math.max(9, Math.round(10.5 * scaleY)));
        p.text(tip, W / 2, boxY + boxH / 2);
      }
    }

    // Solo popups that float above the lizard: dodge combo and golden scale.
    if (tuatara && comboCount >= 2 && comboFlash > 0) {
      const fade = Math.min(1, comboFlash / 20);
      p.textAlign(p.CENTER, p.BASELINE);
      p.textSize(Math.max(9, Math.round(11 * sy)));
      p.textStyle(p.BOLD);
      p.fill(255, 210, 90, Math.round(255 * fade));
      p.text('COMBO x' + comboCount, tuatara.x + tuatara.w / 2, tuatara.y - 12 * sc);
      p.textStyle(p.NORMAL);
    }
    if (tuatara && pickupFlash > 0) {
      const fade = Math.min(1, pickupFlash / 20);
      p.textAlign(p.CENTER, p.BASELINE);
      p.textSize(Math.max(9, Math.round(11 * sy)));
      p.textStyle(p.BOLD);
      if (pickupFlashText === '+1 shield' || pickupFlashText === 'Shield full') {
        p.fill(160, 225, 255, Math.round(255 * fade));
      } else {
        p.fill(255, 236, 140, Math.round(255 * fade));
      }
      p.text(pickupFlashText || '+5 scales', tuatara.x + tuatara.w / 2, tuatara.y - 28 * sc);
      p.textStyle(p.NORMAL);
    }

    // Distance milestones and the new-best moment, both in solo runs.
    if (milestoneFlash > 0 && milestoneFlashText) {
      const fade = Math.min(1, milestoneFlash / 20);
      p.textAlign(p.CENTER, p.BASELINE);
      p.textStyle(p.BOLD);
      p.textSize(Math.max(12, Math.round(18 * sy)));
      p.fill(255, 222, 110, Math.round(255 * fade));
      p.text(milestoneFlashText, cx, LANE_TOP + Math.round(26 * sy));
      p.textStyle(p.NORMAL);
    }
    if (newBestFlash > 0) {
      const fade = Math.min(1, newBestFlash / 30);
      p.textAlign(p.CENTER, p.BASELINE);
      p.textStyle(p.BOLD);
      p.textSize(Math.max(11, Math.round(14 * sy)));
      p.fill(150, 235, 160, Math.round(255 * fade));
      p.text(dailyMode ? 'NEW DAILY BEST!' : 'NEW BEST!', cx, LANE_TOP + Math.round(50 * sy));
      p.textStyle(p.NORMAL);
    }
  }

  // ── Death ─────────────────────────────────────────────────────────
  function checkDeath() {
    if (!gameRunning) return;
    if (temp >= TEMP_MAX || temp <= TEMP_MIN) {
      const eq = window.LR.equipped;
      if (eq.powerup === 'secondwind' && !tuatara.usedSecondWind) {
        tuatara.usedSecondWind = true;
        temp = TEMP_START;
        tuatara.shieldFlash = 40;
        return;
      }
      if (temp >= TEMP_MAX) triggerDeath('Too Hot!',  'You overheated in the sun');
      else                  triggerDeath('Too Cold!', 'Your body temperature crashed');
    }
  }

  async function triggerDeath(title, reason, mpResult = null) {
    // A run must pay out and show its result screen only once.
    if (runResultShown) return;
    runResultShown = true;
    if (window.CONFIG?.DEBUG) console.log('[GAME] triggerDeath', { title, reason, score, earnedThisRun, multiplayerMode });
    gameRunning = false;
    setMobileControlsVisible(false);
    window.LRAudio?.play(String(title || '').includes('Victory') ? 'best' : 'death');
    const restartBtnEl = document.getElementById('restart-btn');
    const rematchBtnEl = document.getElementById('go-rematch-btn');
    const rematchMsgEl = document.getElementById('go-rematch-msg');
    const rivalsEl = document.getElementById('go-rivals');
    if (rematchBtnEl) rematchBtnEl.classList.add('hidden');
    if (rematchMsgEl) rematchMsgEl.classList.add('hidden');
    if (rivalsEl) {
      rivalsEl.textContent = '';
      rivalsEl.classList.add('hidden');
    }
    document.getElementById('mp-chat-bar')?.classList.add('hidden');

    // ── Multiplayer: server is authoritative. Stats/leaderboard were already
    // recorded server-side (stats.js). Never touch single-player scales or
    // submit a client-computed score to the single-player leaderboard here —
    // doing so would both pollute that leaderboard and let a client fake
    // currency by just sitting in a multiplayer match.
    if (multiplayerMode && mpResult) {
      const watching = Boolean(mpSpectator);
      const me = watching ? null : (mpResult.players || []).find(p => p.id === mpMyId);
      // In 3-4 player rooms show the strongest rival in the Best slot.
      const opponent = (mpResult.players || [])
        .filter((pl) => pl.id !== mpMyId)
        .sort((x, y) => (Number(y.score) || 0) - (Number(x.score) || 0))[0];
      const winnerNames = (mpResult.players || [])
        .filter((pl) => (mpResult.winnerIds || []).includes(pl.id))
        .map((pl) => publicPlayerName(pl.username, 'Player'));

      document.getElementById('go-title').textContent  = title;
      document.getElementById('go-reason').textContent = reason;
      window.__lrLastScore = me ? Math.floor(me.score || 0) : 0;
      document.getElementById('go-score').textContent  = me ? Math.floor(me.score || 0) + 'm' : '—';
      document.getElementById('go-earned').textContent = me ? `${(me.kills) || 0} kills` : `${(mpResult.players || []).length} players`;
      document.getElementById('go-best').textContent   = watching
        ? (winnerNames.length ? winnerNames.join(' & ') + ' won' : '—')
        : (opponent ? `${publicPlayerName(opponent.username, 'Opponent')}: ${Math.floor(opponent.score || 0)}m` : '—');
      document.getElementById('go-icon').textContent   = title.includes('Victory') ? '🏆' : (watching ? '👀' : '💀');
      gameOverKind = 'multiplayer';
      if (restartBtnEl) restartBtnEl.textContent = 'New Match';
      if (rematchBtnEl) {
        const canRematch = !watching && mpResult.mode !== 'ranked';
        rematchBtnEl.classList.toggle('hidden', !canRematch);
        rematchBtnEl.disabled = false;
        rematchBtnEl.textContent = 'Rematch';
      }
      if (rematchMsgEl) { rematchMsgEl.textContent = ''; rematchMsgEl.classList.add('hidden'); }
      // Profile buttons for the people you just played (bots have no profile).
      if (rivalsEl) {
        const profileRivals = (mpResult.players || []).filter((pl) => pl && pl.profileId && pl.id !== mpMyId);
        profileRivals.slice(0, 4).forEach((pl) => {
          const btn = document.createElement('button');
          const rivalName = publicPlayerName(pl.username, 'Player');
          btn.type = 'button';
          btn.className = 'mp-mini-btn go-rival-btn';
          btn.textContent = `👤 ${rivalName}`;
          btn.title = `View ${rivalName}'s profile`;
          btn.addEventListener('click', () => window.multiplayer?.openProfile?.(pl.profileId, rivalName));
          rivalsEl.appendChild(btn);
        });
        rivalsEl.classList.toggle('hidden', profileRivals.length === 0);
      }
      window.fbTrack?.('multiplayer_match_end', {
        mode: mpResult.mode || 'casual',
        result: title,
        reason: mpResult.reason || 'unknown',
        score: me ? Math.floor(Number(me.score) || 0) : Math.floor(Number(score) || 0),
        won: title.includes('Victory')
      });

      document.getElementById('go-lb-msg').classList.add('hidden');
      document.getElementById('go-daily-msg')?.classList.add('hidden');
      document.getElementById('go-details')?.classList.add('hidden');
      gameoverScreen.classList.remove('hidden');

      document.getElementById('go-store-btn').onclick = () => {
        window._storeFromGameover = true;
        openStore();
      };
      return;
    }

    // ── Single-player: client-computed score is fine here since there's
    // nothing else to game and the server isn't involved.
    const prevBest = Math.max(window.currentUser?.bestScore || 0, window.LR?.best || 0);

    // Daily challenge record + daily missions (bonus scales).
    let bonusScales = 0;
    const extraLines = [];
    try {
      if (dailyMode) {
        const today = getLocalDateKey();
        const saved = readStored(DAILY_KEY, null);
        const prevDailyBest = (saved && saved.date === today) ? (Number(saved.best) || 0) : 0;
        let streak = 1;
        let best = score;
        if (saved && saved.date === today) {
          streak = Math.max(1, Number(saved.streak) || 1);
          best = Math.max(Number(saved.best) || 0, score);
        } else if (saved && saved.date === getYesterdayKey()) {
          streak = (Number(saved.streak) || 0) + 1;
        }
        writeStored(DAILY_KEY, { date: today, best, streak });
        if (prevDailyBest > 0 && score > prevDailyBest) extraLines.push('🎉 New daily best!');
        extraLines.push(`📅 Daily best: ${best}m · streak ${streak} day(s)`);
      }
      const ms = loadMissionState();
      ms.distance = Math.max(ms.distance, score);
      ms.dodges += dodgesThisRun;
      ms.green += greenFrames / 60;
      DAILY_MISSIONS.forEach((m) => {
        if (!ms.rewarded.includes(m.id) && (ms[m.id] || 0) >= m.target) {
          ms.rewarded.push(m.id);
          bonusScales += m.reward;
          extraLines.push(`✅ Mission done: ${m.label} (+${m.reward} 🦎)`);
        }
      });
      if (pickupScales > 0) {
        extraLines.push(`\u2728 Golden scales: +${pickupScales} \ud83e\udd8e`);
      }
      if (milestoneScales > 0) {
        extraLines.push(`\ud83c\udfc1 Milestones: +${milestoneScales} \ud83e\udd8e`);
      }
      writeStored(MISSIONS_KEY, ms);
    } catch (e) {}

    const totalEarned = earnedThisRun + bonusScales + pickupScales + milestoneScales;
    window.LR.scales += totalEarned;
    if (score > window.LR.best) window.LR.best = score;
    saveData();
    if (score > prevBest) window.LRAudio?.play('best');

    document.getElementById('go-title').textContent  = title;
    document.getElementById('go-reason').textContent = reason;
    window.__lrLastScore = score;
    document.getElementById('go-score').textContent  = score + 'm';
    document.getElementById('go-earned').textContent = '+' + totalEarned + ' 🦎';
    document.getElementById('go-best').textContent   = window.LR.best + 'm';
    document.getElementById('go-icon').textContent   =
      title.includes('Hot') ? '🔥' : title.includes('Cold') ? '🧊' : '🐀';
    gameOverKind = dailyMode ? 'daily' : 'solo';
    if (restartBtnEl) restartBtnEl.textContent = dailyMode ? 'Play Daily Again' : 'Play Again';
    const detailsEl = document.getElementById('go-details');
    if (detailsEl) {
      detailsEl.textContent = `Dodged ${dodgesThisRun} hazard${dodgesThisRun === 1 ? '' : 's'} · Best combo x${bestComboThisRun} · ${Math.floor(greenFrames / 60)}s in green`;
      detailsEl.classList.remove('hidden');
    }
    window.fbTrack?.('run_end', {
      mode: dailyMode ? 'daily' : 'solo',
      score: Math.floor(score),
      cause: title,
      duration_s: Math.round(framesSurvived / 60),
      dodges: dodgesThisRun,
      new_best: score > prevBest
    });

    document.getElementById('start-scales').textContent = window.LR.scales;

    const lbMsg = document.getElementById('go-lb-msg');
    lbMsg.classList.add('hidden');
    if (window.fbSubmitScore && score > 0) {
      try {
        const result = await window.fbSubmitScore(score);
        const serverBest = Number(result?.newBest ?? window.LR?.best ?? score);
        if (window.currentUser) {
          window.currentUser.bestScore = Math.max(window.currentUser.bestScore || 0, serverBest);
        }
        // Only say "saved" when the server really accepted a new best (not for guests).
        if (result && serverBest > prevBest) {
          lbMsg.textContent = '🏆 New leaderboard best saved!';
          lbMsg.classList.remove('hidden');
        }
      } catch(e) {
        console.error('Score submit failed:', e);
      }
    }

    const dailyMsg = document.getElementById('go-daily-msg');
    if (dailyMsg) {
      if (extraLines.length) {
        dailyMsg.textContent = extraLines.join(' \u00b7 ');
        dailyMsg.classList.remove('hidden');
      } else {
        dailyMsg.classList.add('hidden');
      }
    }
    // Daily online board: submit this run and show today's top rows.
    const dailyBoardEl = document.getElementById('go-daily-board');
    if (dailyBoardEl) {
      dailyBoardEl.classList.add('hidden');
      dailyBoardEl.textContent = '';
      if (dailyMode && score > 0 && !window.CONFIG?.NG_BUILD) {
        // Do not hold up the result screen while the board request runs.
        const runScore = Math.floor(score);
        (async () => {
          try {
            await submitDailyScore(runScore);
            const board = await fetchDailyBoard(5);
            if (board && board.available && Array.isArray(board.rows) && board.rows.length) {
              dailyBoardEl.textContent = 'Daily online top: ' + board.rows.map((r, i) => `${i + 1}. ${r.name} ${r.score}m`).join(' \u00b7 ');
              dailyBoardEl.classList.remove('hidden');
            }
          } catch (e) {}
        })();
      }
    }
    if (dailyMode) dailyBoardFetchedAt = 0;
    refreshDailyUI();

    gameoverScreen.classList.remove('hidden');

    document.getElementById('go-store-btn').onclick = () => {
      window._storeFromGameover = true;
      openStore();
    };
  }

  // ── Keys ─────────────────────────────────────────────────────────
  p.keyPressed = function() {
    // Let the pause menu use the keyboard (for example Space on its checkbox).
    if (!gameRunning || paused) return;
    const k = p.keyCode;
    if (window.CONFIG?.DEBUG) console.debug('[GAME] keyPressed', { key: p.key, keyCode: k });
    if (multiplayerRunning && window.multiplayer?.socket) {
      if (mpSpectator || mpLocalDead) return;
      const currentLane = Number.isFinite(tuatara?.visualLane)
        ? tuatara.visualLane
        : (Number.isFinite(tuatara?.predictedLane) ? tuatara.predictedLane : (Number.isFinite(tuatara?.serverLane) ? tuatara.serverLane : (tuatara?.lane ?? 1)));
      if (k === 38) {
        const targetLane = Math.max(0, currentLane - 1);
        tuatara.visualLane = targetLane;
        tuatara.predictedLane = targetLane;
        tuatara.lane = targetLane;
        tuatara.targetY = laneY(targetLane);
        tuatara.y = p.lerp(tuatara.y, tuatara.targetY, 0.75);
        queueMultiplayerInput('lane', { lane: targetLane });
      }
      if (k === 40) {
        const targetLane = Math.min(LANE_COUNT - 1, currentLane + 1);
        tuatara.visualLane = targetLane;
        tuatara.predictedLane = targetLane;
        tuatara.lane = targetLane;
        tuatara.targetY = laneY(targetLane);
        tuatara.y = p.lerp(tuatara.y, tuatara.targetY, 0.75);
        queueMultiplayerInput('lane', { lane: targetLane });
      }
      if (k === 39) queueMultiplayerInput('burst');
      if (k === 32) queueMultiplayerInput('burrow');
      if (k === 16) queueMultiplayerInput('sprint', { active: true });
      if (k === 80) queueMultiplayerInput('push');
      if (k === 65) queueMultiplayerInput('attack');
      if (k === 70) queueMultiplayerInput('flick_predator');
      if (k === 74) queueMultiplayerInput('jump');
      if ([32,38,40,39,65,70,74].includes(k)) return false;
      return;
    }
    // Local single-player jump key
    if (k === 74) keys['j'] = true;

    if (k===38) keys['ArrowUp']    = true;
    if (k===40) keys['ArrowDown']  = true;
    if (k===39) keys['ArrowRight'] = true;
    if (k===32) keys[' ']         = true;
    if (k===16) keys['Shift']     = true;
    if (p.key)  keys[p.key]       = true;
    if ([32,38,40,39,16].includes(k)) return false;
  };

  p.keyReleased = function() {
    const k = p.keyCode;
    if (window.CONFIG?.DEBUG) console.debug('[GAME] keyReleased', { key: p.key, keyCode: k });
    if (k===38) keys['ArrowUp']    = false;
    if (k===40) keys['ArrowDown']  = false;
    if (k===39) keys['ArrowRight'] = false;
    if (k===32) keys[' ']         = false;
    if (k===16) {
      keys['Shift'] = false;
      if (multiplayerRunning && !mpSpectator && !mpLocalDead && window.multiplayer?.socket) {
        queueMultiplayerInput('sprint', { active: false });
      }
    }
    if (p.key)  keys[p.key]       = false;
  };

}); // end p5 instance
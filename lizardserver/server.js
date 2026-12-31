require('dotenv').config({ path: process.env.DOTENV_CONFIG_PATH || '.env' });
const express = require('express');
const fs = require('fs');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const { initFirebase, getAdmin, getRtdb, isFirebaseReady } = require('./firebase');
const Player = require('./player');
const Match = require('./game');
const Matchmaking = require('./matchmaking');
const Lobby = require('./lobby');
const { Bot } = require('./bot');
const {
  PLAYER_RECONNECT_MS, MAX_LOBBY_PLAYERS, LOBBY_COUNTDOWN_MS, MIN_PLAYERS_TO_START,
  MAX_PLAYERS_PER_MATCH, MAX_SINGLEPLAYER_SCORE, ROOM_MAX_PLAYERS, REMATCH_WAIT_MS,
  MAX_SPECTATORS_PER_MATCH, QUICK_CHAT_MESSAGES, QUICK_CHAT_COOLDOWN_MS,
  FRIEND_NAMES_MAX, DAILY_BOARD_MAX_ROWS
} = require('./constants');
const { fetchMultiplayerLeaderboard } = require('./stats');
const { applyRankedMatchResult } = require('./elo');
const { createProfileService, isGuestProfileId, makeGuestProfileId } = require('./profiles');
const { resolvePublicUsername, fallbackUsername } = require('./names');
const os = require('os');
const crypto = require('crypto');
const SERVER_VERSION = require('./package.json').version;

function verboseLogs() {
  return process.env.VERBOSE_LOGS === 'true' || process.env.DEBUG === 'true' || process.env.NODE_ENV === 'development';
}

function withTimeout(promise, ms, label = 'timeout') {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function normalizePublicUsername(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.includes('@')) return null;
  // Keep public names plain text: letters, numbers, spaces and _ - . only.
  // This strips HTML and other markup so names cannot inject into pages.
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9_. -]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20)
    .trim();
  return cleaned || null;
}

function createServerInstance(port = process.env.PORT || 3001) {
  const app = express();
  app.disable('x-powered-by');
  // Request bodies are tiny (inputs, scores, error reports). Cap them so a
  // large body cannot waste server memory.
  app.use(express.json({ limit: '16kb' }));
  // Only trust proxy headers when an operator opts in (for example behind a
  // Cloudflare Tunnel or a local reverse proxy). Default: direct connections.
  if (process.env.TRUST_PROXY) {
    const raw = process.env.TRUST_PROXY;
    app.set('trust proxy', /^\d+$/.test(raw) ? Number(raw) : raw === 'true' ? 1 : raw);
  }
  app.use((req, res, next) => {
    res.header('X-Content-Type-Options', 'nosniff');
    res.header('Referrer-Policy', 'no-referrer');
    next();
  });

  const useHttps = process.env.USE_HTTPS === 'true' || port === 443;
  const tlsKeyPath = process.env.TLS_KEY_PATH || '/etc/letsencrypt/live/ec2-54-144-242-242.compute-1.amazonaws.com/privkey.pem';
  const tlsCertPath = process.env.TLS_CERT_PATH || '/etc/letsencrypt/live/ec2-54-144-242-242.compute-1.amazonaws.com/fullchain.pem';

  let httpServer;
  if (useHttps) {
    console.log('[SERVER] Starting in HTTPS mode on port', port);
    const key = fs.readFileSync(tlsKeyPath, 'utf8');
    const cert = fs.readFileSync(tlsCertPath, 'utf8');
    httpServer = https.createServer({ key, cert }, app);
  } else {
    httpServer = http.createServer(app);
  }
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;
  const allowedOrigins = (
  process.env.ALLOWED_ORIGINS ||
  'https://lizardrunnerdev.pages.dev,https://9d8354d9.lizardrunnerdev.pages.dev,http://127.0.0.1:3000,http://localhost:3000,http://localhost:5500,https://lizardrunner.xyz,https://www.lizardrunner.xyz'
)
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)
    .map((origin) => {
      try {
        return new URL(origin).origin;
      } catch (error) {
        return `https://${origin}`;
      }
    });

  const isAllowedOrigin = (origin) => {
    // No Origin header means a non-browser client; those still have to pass auth.
    if (!origin) {
      return true;
    }

    try {
      const candidateUrl = new URL(origin);
      const candidateHost = candidateUrl.hostname;

      // Only this project's own Cloudflare Pages site and its preview URLs.
      // Other people's *.pages.dev sites must not use this game server.
      if (candidateHost === 'lizardrunnerdev.pages.dev' || candidateHost.endsWith('.lizardrunnerdev.pages.dev')) {
        return true;
      }

      // Newgrounds hosts the game build (uploads.ungrounded.net, in a frame on
      // newgrounds.com). Only secure pages are allowed.
      if (
        candidateUrl.protocol === 'https:' &&
        (candidateHost === 'newgrounds.com' ||
          candidateHost.endsWith('.newgrounds.com') ||
          candidateHost.endsWith('.ungrounded.net'))
      ) {
        return true;
      }

      if (allowedOrigins.includes(origin)) {
        return true;
      }

      return allowedOrigins.some((allowed) => {
        try {
          const allowedUrl = new URL(allowed);
          const sameProtocol = allowedUrl.protocol === candidateUrl.protocol;
          const sameHost = allowedUrl.hostname === candidateHost;
          const localHostMatch =
            ['localhost', '127.0.0.1', '::1'].includes(allowedUrl.hostname) &&
            ['localhost', '127.0.0.1', '::1'].includes(candidateHost);

          return sameProtocol && (sameHost || localHostMatch);
        } catch (error) {
          return false;
        }
      });
    } catch (error) {
      return false;
    }
  };

  const io = new Server(httpServer, {
    // Small JSON state messages compress poorly, so per-message deflate only
    // burns CPU. Disable it and cap frames so one client cannot send huge data.
    serveClient: false,
    perMessageDeflate: false,
    httpCompression: false,
    maxHttpBufferSize: 16 * 1024,
    pingInterval: 20000,
    pingTimeout: 15000,
    cors: {
      origin: (origin, callback) => {
        if (verboseLogs()) console.log('[CORS] Request from:', origin);
        if (isAllowedOrigin(origin)) {
          callback(null, true);
        } else {
          console.error('[CORS] Blocked:', origin);
          callback(new Error(`CORS origin not allowed: ${origin}`));
        }
      },
      methods: ['GET', 'POST']
    }
  });

  app.use((req, res, next) => {
    // Only reflect origins this server already allows. No wildcard.
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(origin)) {
      res.header('Access-Control-Allow-Origin', origin);
      res.header('Vary', 'Origin');
    }
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  // Lightweight health endpoint for load/availability checks
  app.get('/health', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ status: 'ok', ts: Date.now(), uptime: Math.round(process.uptime()), matches: matches.size });
  });

  initFirebase();

  // Log matchmaking config for easier debugging
  console.log('[SERVER] Matchmaking config:', {
    MIN_PLAYERS_TO_START: Number(process.env.MIN_PLAYERS_TO_START) || MIN_PLAYERS_TO_START,
    MAX_PLAYERS_PER_MATCH: Number(process.env.MAX_PLAYERS_PER_MATCH) || MAX_LOBBY_PLAYERS,
    LOBBY_COUNTDOWN_MS: Number(process.env.MATCHMAKING_TIMEOUT_MS) || LOBBY_COUNTDOWN_MS
  });

  const playersByFirebaseUid = new Map();
  // Guest sessions are keyed by a random per-tab token so a refreshed page can
  // resume as the same guest player (accounts resume by Firebase uid instead).
  const playersByResumeToken = new Map();
  const matches = new Map();
  const timers = new Set();

  // ── HTTP micro-cache, ETag and rate limiting helpers ───────────────
  // Board responses are cached for a few seconds. This cuts repeated Firebase
  // reads and database bills when many players open the leaderboard together.
  // Tests run with caching off unless HTTP_CACHE_MS is set.
  const boardCache = new Map();
  function boardTtlMs(baseMs) {
    if (process.env.HTTP_CACHE_MS !== undefined && process.env.HTTP_CACHE_MS !== '') {
      const forced = Number(process.env.HTTP_CACHE_MS);
      if (Number.isFinite(forced)) return Math.max(0, forced);
    }
    return process.env.NODE_ENV === 'test' ? 0 : baseMs;
  }
  function invalidateBoardCache(prefix = '') {
    for (const key of [...boardCache.keys()]) {
      if (!prefix || key.startsWith(prefix)) boardCache.delete(key);
    }
  }
  async function loadCached(key, ttlMs, loader) {
    const existing = boardCache.get(key);
    const now = Date.now();
    if (existing && existing.pending) return existing.pending;
    if (ttlMs > 0 && existing && existing.ok && now - existing.at < ttlMs) return existing;
    const entry = { at: 0, ok: false, etag: '', value: null, pending: null };
    entry.pending = (async () => {
      try {
        const value = await loader();
        entry.value = value;
        entry.ok = true;
        entry.at = Date.now();
        entry.etag = `"${crypto.createHash('sha1').update(JSON.stringify(value)).digest('hex').slice(0, 16)}"`;
        return entry;
      } finally {
        entry.pending = null;
      }
    })();
    boardCache.set(key, entry);
    return entry.pending;
  }
  async function sendBoardJson(req, res, cacheKey, ttlMs, loader) {
    const entry = await loadCached(cacheKey, ttlMs, loader);
    res.set('Cache-Control', ttlMs > 0
      ? `public, max-age=${Math.max(1, Math.floor(ttlMs / 1000))}, stale-while-revalidate=10`
      : 'no-cache');
    if (entry.etag) res.set('ETag', entry.etag);
    if (entry.etag && req.headers['if-none-match'] === entry.etag) {
      res.status(304).end();
      return;
    }
    res.json(entry.value);
  }

  const httpHits = new Map();
  function allowHttp(ip, bucket, limit, windowMs) {
    const key = `${bucket}:${ip || 'unknown'}`;
    const now = Date.now();
    let hit = httpHits.get(key);
    if (!hit || now - hit.start > windowMs) {
      hit = { count: 0, start: now };
      httpHits.set(key, hit);
    }
    hit.count += 1;
    return hit.count <= limit;
  }
  function rateLimited(res, message = 'Too many requests. Wait a moment and try again.') {
    res.set('Retry-After', '30');
    res.status(429).json({ error: message });
  }

  function removePlayerMappings(player) {
    playersByFirebaseUid.delete(player.firebaseUid);
    if (player.resumeToken && playersByResumeToken.get(player.resumeToken) === player) {
      playersByResumeToken.delete(player.resumeToken);
    }
  }

  function trackTimer(timer) {
    timers.add(timer);
    return timer;
  }

  // Public player profiles (accounts and guests) for friend search and
  // profile views. Online players come straight from memory.
  const profiles = createProfileService({
    getRtdb,
    getOnlinePlayers: () => {
      const list = [];
      playersByFirebaseUid.forEach((p) => {
        if (!p || p.isBot || !p.socket || !p.socket.connected) return;
        const id = p.profileId;
        const name = normalizePublicUsername(p.displayName);
        if (!id || !name) return;
        list.push({ id, name, kind: p.isGuest ? 'guest' : 'account', online: true });
      });
      return list;
    }
  });

  async function getPlayer(socket) {
    let auth = socket.handshake.auth || {};
    if (typeof auth === 'string') {
      try {
        auth = JSON.parse(auth);
      } catch (err) {
        auth = {};
      }
    }
    const idToken = typeof auth.idToken === 'string' && auth.idToken.length <= 4096 ? auth.idToken : null;
    let firebaseUid = null;
    let isGuest = false;
    const adminClient = getAdmin();

    if (idToken) {
      if (process.env.NODE_ENV === 'test') {
        try {
          const decoded = JSON.parse(Buffer.from(idToken, 'base64').toString('utf8'));
          firebaseUid = decoded.uid;
        } catch (error) {
          console.warn('Failed to decode test token:', error.message);
        }
      } else if (adminClient) {
        try {
          const decoded = await adminClient.auth().verifyIdToken(idToken);
          firebaseUid = decoded.uid;
        } catch (error) {
          console.warn('Invalid Firebase ID token for socket connection:', error.message);
        }
      }
    }

    let resumedGuest = null;
    if (!firebaseUid && typeof auth.resumeToken === 'string' && auth.resumeToken.length <= 128) {
      const existing = playersByResumeToken.get(auth.resumeToken);
      if (existing && existing.isGuest) resumedGuest = existing;
    }
    if (!firebaseUid) {
      firebaseUid = resumedGuest ? resumedGuest.firebaseUid : socket.id;
      isGuest = true;
    }

    // One resolver path for every account. It reads users/{uid}/username first
    // (one read) and then checks the other name sources in parallel, with a
    // short cache so reconnects do not repeat database reads. The timeout guard
    // stops a slow Firebase from holding the socket connection open.
    let displayName = null;
    try {
      displayName = normalizePublicUsername(await withTimeout(resolvePublicUsername(firebaseUid), 2500, 'username_timeout'));
    } catch (err) {
      console.warn('[SERVER] Username lookup failed:', err && err.message ? err.message : String(err));
    }

    // Guests (no account) may send a temporary local name. It is cleaned the
    // same way as account names so markup can never reach other players.
    if (!displayName && isGuest) {
      displayName = normalizePublicUsername(auth.guestName) || null;
    }

    if (!displayName) displayName = isGuest ? 'Player' : fallbackUsername(firebaseUid);

    let player = playersByFirebaseUid.get(firebaseUid);
    if (!player) {
      player = new Player(firebaseUid, socket, displayName);
      player.resumeToken = crypto.randomBytes(12).toString('hex');
      playersByResumeToken.set(player.resumeToken, player);
      playersByFirebaseUid.set(firebaseUid, player);
    } else {
      player.displayName = displayName || player.displayName || 'Player';
      const oldSocket = player.socket;
      player.attachSocket(socket);
      // Same account opened a new connection (refresh or another tab): close
      // the old socket so it stops receiving state and its resources are freed.
      // The old socket's disconnect handler ignores replaced sockets.
      if (oldSocket && oldSocket !== socket && oldSocket.connected) {
        try {
          if (player.match) oldSocket.leave(player.match.id);
          oldSocket.disconnect(true);
        } catch (err) {}
      }
    }
    player.isGuest = isGuest;

    // Every player has a public profile id. Accounts use their Firebase uid;
    // guests use a random id saved in their browser (or one assigned here).
    // A guest profile is bound to a private browser key: if the key does not
    // match the stored one, the client gets a fresh profile id instead of
    // taking over someone else's profile.
    if (!isGuest) {
      player.profileId = firebaseUid;
    } else {
      const guestKey = typeof auth.profileKey === 'string' ? auth.profileKey : null;
      // A slow database must not hang the socket connection. On timeout the
      // guest still connects with an in-memory profile id.
      const safeRegister = (id) => withTimeout(
        profiles.registerGuest(id, player.displayName, guestKey),
        2500,
        'guest_profile_timeout'
      ).catch(() => false);
      try {
        if (!player.profileId) {
          const fromAuth = typeof auth.profileId === 'string' && isGuestProfileId(auth.profileId) ? auth.profileId : null;
          const claimed = fromAuth ? await safeRegister(fromAuth) : false;
          if (claimed) {
            player.profileId = fromAuth;
          } else {
            const fresh = makeGuestProfileId();
            await safeRegister(fresh);
            player.profileId = fresh;
          }
        } else {
          await safeRegister(player.profileId);
        }
      } catch (err) {
        console.warn('[SERVER] Guest profile save failed:', err && err.message ? err.message : err);
        if (!player.profileId) player.profileId = makeGuestProfileId();
      }
    }

    // Reconnect to a live match: the player object and match are still here, so
    // re-attach the new socket and send the match start payload again.
    if (player.match) {
      socket.join(player.match.id);
      socket.emit('match_resume', player.match.getStartPayload(player.id));
      player.match.sendStateToPlayer(player);
    }

    return player;
  }

  // ── Social multiplayer state ─────────────────────────────────────
  // Private friend rooms (code -> lobby while waiting, code -> match while live)
  const roomsByCode = new Map();
  const activeRoomMatches = new Map();
  const matchRoomCodes = new Map();
  // Finished casual matches waiting for both players to ask for a rematch.
  const rematchEntries = new Map();

  function getServerInfo() {
    let online = 0;
    playersByFirebaseUid.forEach((p) => {
      if (p.socket && p.socket.connected) online += 1;
    });
    return {
      online,
      matches: matches.size,
      rooms: roomsByCode.size,
      region: process.env.SERVER_REGION || process.env.SERVER_ID || 'global'
    };
  }

  function countConnectedPlayers() {
    let online = 0;
    playersByFirebaseUid.forEach((p) => {
      if (p && p.socket && p.socket.connected) online += 1;
    });
    return online;
  }

  function makeRoomCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 50; attempt++) {
      let code = '';
      for (let i = 0; i < 4; i++) {
        code += alphabet[Math.floor(Math.random() * alphabet.length)];
      }
      if (!roomsByCode.has(code) && !activeRoomMatches.has(code)) return code;
    }
    return 'R' + Math.floor(1000 + Math.random() * 9000);
  }

  function getIdleLobbyPayload() {
    return {
      lobbyId: null,
      status: 'idle',
      players: [],
      count: 0,
      maxPlayers: MAX_LOBBY_PLAYERS,
      countdownMs: 0,
      isPrivate: false,
      roomCode: null,
      hostId: null
    };
  }

  function getLobbyPayload(player) {
    const lobby = player.lobby;
    if (!lobby) return getIdleLobbyPayload();
    return lobby.getUpdatePayload();
  }

  // Move a socket into a live match as a read-only spectator. Players in a
  // match cannot watch another one: one socket would receive two state
  // streams and the client would mix both matches.
  function spectateSocket(socket, match, player = null) {
    if (!match || match.finished) {
      socket.emit('spectate_error', { message: 'Match not found or already ended.' });
      return false;
    }
    if (player && player.match) {
      socket.emit('spectate_error', { message: 'Finish your match before watching another one.' });
      return false;
    }
    for (const liveMatch of matches.values()) {
      if (liveMatch !== match && liveMatch.spectators && liveMatch.spectators.has(socket.id)) {
        socket.emit('spectate_error', { message: 'You are already watching another match.' });
        return false;
      }
    }
    if (match.spectators.has(socket.id)) {
      match.sendStateToSocket(socket);
      return true;
    }
    if (match.spectators.size >= MAX_SPECTATORS_PER_MATCH) {
      socket.emit('spectate_error', { message: 'Spectator seats are full.' });
      return false;
    }
    match.spectators.add(socket.id);
    socket.join(match.id);
    socket.emit('spectate_start', match.getStartPayload(null, { spectating: true }));
    match.sendStateToSocket(socket);
    return true;
  }

  function registerRematch(match) {
    // Ranked stays one match only: a rematch would skip the queue and the
    // Elo spread check. Casual matches (including rooms) can rematch.
    if (match.mode === 'ranked') return;
    const humans = match.players.filter((p) => !p.isBot && p.socket && p.socket.connected);
    if (!humans.length) return;
    const entry = { id: match.id, mode: match.mode || 'casual', humans, requested: new Set(), timer: null };
    entry.timer = setTimeout(() => {
      if (rematchEntries.get(entry.id) === entry) destroyRematch(entry, 'Rematch timed out');
    }, REMATCH_WAIT_MS);
    if (entry.timer.unref) entry.timer.unref();
    rematchEntries.set(entry.id, entry);
    humans.forEach((p) => { p.rematchEntry = entry; });
  }

  function destroyRematch(entry, reason, exceptSocket = null) {
    if (!entry || rematchEntries.get(entry.id) !== entry) return;
    rematchEntries.delete(entry.id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.humans.forEach((p) => {
      if (p.rematchEntry === entry) p.rematchEntry = null;
      const sock = p.socket;
      if (sock && sock !== exceptSocket && sock.connected) {
        sock.emit('rematch_unavailable', { reason });
      }
    });
  }

  // A human who queues again, enters a room, joins a new match or disconnects
  // is no longer waiting for a rematch.
  function leaveRematch(player) {
    const entry = player.rematchEntry;
    if (!entry) return;
    destroyRematch(entry, 'Rival left', player.socket);
  }

  function startRematch(entry) {
    rematchEntries.delete(entry.id);
    if (entry.timer) clearTimeout(entry.timer);
    const humans = entry.humans.filter((p) => p.socket && p.socket.connected);
    entry.humans.forEach((p) => { if (p.rematchEntry === entry) p.rematchEntry = null; });
    if (!humans.length) return;
    const players = [...humans];
    while (players.length < MIN_PLAYERS_TO_START) {
      players.push(Bot.create());
    }
    const mode = entry.mode === 'ranked' ? 'casual' : entry.mode;
    const match = new Match(io, players, (finishedMatch) => {
      matches.delete(finishedMatch.id);
      registerRematch(finishedMatch);
    }, { mode });
    matches.set(match.id, match);
    players.forEach((p) => {
      p.match = match;
      p.lobby = null;
    });
    match.start();
  }

  function startMatch(lobby, lobbyPlayers) {
    const mode = lobby.mode || 'casual';
    const roomCode = lobby.roomCode || null;
    const match = new Match(io, lobbyPlayers, (finishedMatch) => {
      matches.delete(finishedMatch.id);
      const code = matchRoomCodes.get(finishedMatch.id);
      if (code) {
        matchRoomCodes.delete(finishedMatch.id);
        if (activeRoomMatches.get(code) === finishedMatch.id) activeRoomMatches.delete(code);
      }
      registerRematch(finishedMatch);
    }, { mode });
    matches.set(match.id, match);
    if (roomCode) {
      roomsByCode.delete(roomCode);
      activeRoomMatches.set(roomCode, match.id);
      matchRoomCodes.set(match.id, roomCode);
    }
    lobbyPlayers.forEach((player) => {
      leaveRematch(player);
      player.match = match;
    });
    match.start();
    return match;
  }

  const matchmaking = new Matchmaking(io, (lobby, lobbyPlayers) => {
    startMatch(lobby, lobbyPlayers);
  });

  app.get('/', (req, res) => {
    res.send('Lizard Runner PvP server is running.');
  });

  app.get('/status', (req, res) => {
    let avgTickWorkMs = 0;
    let tickSamples = 0;
    let spectatorSeats = 0;
    let stateHz = 0;
    matches.forEach((match) => {
      if (!match) return;
      avgTickWorkMs += Number(match.tickWorkMsAvg) || 0;
      tickSamples += 1;
      spectatorSeats += match.spectators ? match.spectators.size : 0;
      const tickRate = Number(match.tickRate) || 12.5;
      const every = Math.max(1, Number(match.broadcastFrequency) || 1);
      stateHz += tickRate / every;
    });
    const health = {
      status: 'ok',
      version: SERVER_VERSION,
      players: countConnectedPlayers(),
      trackedPlayers: playersByFirebaseUid.size,
      matches: matches.size,
      rooms: roomsByCode.size,
      spectators: spectatorSeats,
      queue: matchmaking.getQueueSnapshot(),
      avgTickWorkMs: tickSamples ? Number((avgTickWorkMs / tickSamples).toFixed(2)) : 0,
      stateHz: Number(stateHz.toFixed(2)),
      region: process.env.SERVER_REGION || process.env.SERVER_ID || 'global',
      uptime: `${process.uptime().toFixed(1)}s`,
      memory: process.memoryUsage(),
      cpu: os.platform() === 'win32' ? 'unsupported' : os.loadavg(),
      timestamp: Date.now()
    };
    res.set('Cache-Control', 'no-store');
    res.json(health);
  });

  app.get('/matchmaking/queue', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      serverId: process.env.SERVER_ID || os.hostname(),
      queue: matchmaking.getQueueSnapshot(),
      timestamp: Date.now(),
    });
  });

  // ── Client error reports ─────────────────────────────────────────
  // The browser sends a small report when the page hits an uncaught error,
  // so crashes that only happen for players can be seen on the server.
  const clientErrors = [];
  const clientErrorHits = new Map();
  app.post('/client-error', (req, res) => {
    try {
      const ip = req.ip || 'unknown';
      const now = Date.now();
      // Drop old per-IP counters so the map cannot grow without bound.
      if (clientErrorHits.size > 500) {
        for (const [key, entry] of clientErrorHits) {
          if (now - entry.start > 600000) clientErrorHits.delete(key);
        }
      }
      const hit = clientErrorHits.get(ip) || { count: 0, start: now };
      if (now - hit.start > 60000) { hit.count = 0; hit.start = now; }
      hit.count += 1;
      clientErrorHits.set(ip, hit);
      if (hit.count <= 30) {
        const body = req.body || {};
        const message = String(body.message || '').slice(0, 300);
        if (message) {
          clientErrors.push({
            message,
            source: String(body.source || '').slice(0, 200),
            line: Number(body.line) || 0,
            page: String(body.page || '').slice(0, 200),
            at: now,
          });
          if (clientErrors.length > 100) clientErrors.shift();
          console.warn('[CLIENT-ERROR]', message, body.source || '', body.line || '');
        }
      }
    } catch (err) {
      // never let error logging break anything
    }
    res.sendStatus(204);
  });

  // Read ?limit=N safely: bad values fall back to 10 instead of NaN.
  function parseLeaderboardLimit(raw) {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return 10;
    return Math.max(1, Math.min(parsed, 20));
  }

  async function loadSinglePlayerBoard(limit) {
    const adminClient = getAdmin();
    const rtdb = getRtdb();
    if (!adminClient || !rtdb) {
      const err = new Error('Firebase services unavailable');
      err.statusCode = 503;
      throw err;
    }
    // Read a few extra rows so hidden score-0 entries do not take up slots.
    const snap = await rtdb.ref('leaderboard').orderByChild('score').limitToLast(limit + 5).once('value');
    if (!snap.exists()) return [];
    const rows = Object.entries(snap.val() || {})
      .map(([uid, entry]) => ({
        username: normalizePublicUsername(entry && entry.username) || normalizePublicUsername(entry && entry.displayName) || null,
        score: Number(entry && entry.score) || 0,
        uid: (entry && entry.uid) || uid,
        updatedAt: (entry && entry.updatedAt) || null,
      }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    // Missing names are looked up in parallel so one request waits once.
    await Promise.all(rows.map(async (row) => {
      if (row.username) return;
      row.username = (row.uid && normalizePublicUsername(await resolvePublicUsername(row.uid)))
        || (row.uid ? fallbackUsername(row.uid) : 'Player');
    }));
    return rows;
  }

  app.get('/leaderboard/multiplayer', async (req, res) => {
    try {
      const limit = parseLeaderboardLimit(req.query.limit);
      await sendBoardJson(req, res, `mp:${limit}`, boardTtlMs(10000), () => fetchMultiplayerLeaderboard(limit));
    } catch (err) {
      console.error('[SERVER] Failed to serve multiplayer leaderboard:', err);
      res.status(500).json({ error: 'Failed to load multiplayer leaderboard' });
    }
  });

  app.get('/leaderboard/singleplayer', async (req, res) => {
    try {
      const limit = parseLeaderboardLimit(req.query.limit);
      await sendBoardJson(req, res, `sp:${limit}`, boardTtlMs(8000), () => loadSinglePlayerBoard(limit));
    } catch (err) {
      if (err && err.statusCode === 503) {
        return res.status(503).json({ error: 'Firebase services unavailable' });
      }
      console.error('[SERVER] Failed to serve single-player leaderboard:', err);
      res.status(500).json({ error: 'Failed to load single-player leaderboard' });
    }
  });

  app.post('/score/singleplayer', async (req, res) => {
    try {
      const { score, idToken, uid, username } = req.body || {};
      const rawScore = Number(score);
      const scoreValue = Number.isFinite(rawScore) ? Math.floor(rawScore) : NaN;
      const adminClient = getAdmin();
      const rtdb = getRtdb();

      if (!adminClient || !rtdb) {
        return res.status(503).json({ error: 'Firebase services unavailable' });
      }

      if (!idToken || !uid || !Number.isFinite(scoreValue) || scoreValue <= 0) {
        return res.status(400).json({ error: 'Missing scoring payload' });
      }

      if (scoreValue > MAX_SINGLEPLAYER_SCORE) {
        return res.status(400).json({ error: 'Score is not plausible' });
      }

      const decoded = await adminClient.auth().verifyIdToken(idToken);
      const verifiedUid = decoded.uid;

      if (!verifiedUid || verifiedUid !== uid) {
        return res.status(401).json({ error: 'Unauthorized score submission' });
      }
      // Limit writes per verified account, not per IP: many players can share
      // one IP behind a tunnel or home router.
      if (!allowHttp(`uid:${verifiedUid}`, 'score-sp', 20, 60000)) return rateLimited(res);

      const userSnap = await rtdb.ref(`users/${verifiedUid}/username`).once('value');
      const usernameValue = normalizePublicUsername(userSnap.val())
        || normalizePublicUsername(decoded.name)
        || normalizePublicUsername(await resolvePublicUsername(verifiedUid))
        || 'Player';
      const leaderboardRef = rtdb.ref(`leaderboard/${verifiedUid}`);
      const existingSnap = await leaderboardRef.once('value');
      const existing = existingSnap.val() || {};
      const existingScore = Number(existing.score) || 0;

      if (existingScore >= scoreValue) {
        return res.json({
          updated: false,
          uid: verifiedUid,
          score: existingScore,
          username: existing.username || usernameValue,
        });
      }

      await leaderboardRef.set({
        uid: verifiedUid,
        username: usernameValue,
        score: scoreValue,
        updatedAt: Date.now(),
      });
      invalidateBoardCache('sp:');

      res.json({
        updated: true,
        uid: verifiedUid,
        username: usernameValue,
        score: scoreValue,
      });
    } catch (err) {
      console.error('[SERVER] Failed to save single-player leaderboard entry:', err);
      res.status(401).json({ error: 'Failed to save leaderboard entry' });
    }
  });

  // ── Daily online board (UTC day) ─────────────────────────────────
  // One best score per account (verified idToken) or per guest id. Scores are
  // client-computed like the solo leaderboard, so they are capped at the same
  // plausibility limit and stored under the admin SDK (no client DB writes).
  function getUtcDayKey() {
    return new Date().toISOString().slice(0, 10);
  }

  // Simple per-IP limiter so one client cannot flood the board with writes.
  const DAILY_SUBMIT_LIMIT_PER_MIN = 20;
  const DAILY_BOARD_MAX_ENTRIES = 500;
  const dailySubmitHits = new Map();
  function allowDailySubmit(ip) {
    const now = Date.now();
    if (dailySubmitHits.size > 1000) {
      for (const [key, entry] of dailySubmitHits) {
        if (now - entry.start > 60000) dailySubmitHits.delete(key);
      }
    }
    const hit = dailySubmitHits.get(ip) || { count: 0, start: now };
    if (now - hit.start > 60000) {
      hit.count = 0;
      hit.start = now;
    }
    hit.count += 1;
    dailySubmitHits.set(ip, hit);
    return hit.count <= DAILY_SUBMIT_LIMIT_PER_MIN;
  }

  app.get('/daily/board', async (req, res) => {
    const date = getUtcDayKey();
    try {
      const rtdb = getRtdb();
      if (!rtdb) return res.json({ date, rows: [], available: false });
      const parsed = Number.parseInt(req.query.limit, 10);
      const limit = Number.isFinite(parsed) ? Math.max(1, Math.min(parsed, DAILY_BOARD_MAX_ROWS)) : 10;
      await sendBoardJson(req, res, `daily:${date}:${limit}`, boardTtlMs(5000), async () => {
        const snap = await rtdb.ref(`daily/${date}`).once('value');
        const rows = Object.values(snap.val() || {})
          .map((entry) => ({
            name: normalizePublicUsername(entry && entry.name) || 'Player',
            score: Math.floor(Number(entry && entry.score) || 0),
            updatedAt: (entry && entry.updatedAt) || null,
          }))
          .filter((row) => row.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
        return { date, rows, available: true };
      });
    } catch (err) {
      console.error('[SERVER] Failed to load daily board:', err);
      res.status(500).json({ error: 'Failed to load daily board' });
    }
  });

  app.post('/daily/score', async (req, res) => {
    try {
      const rtdb = getRtdb();
      const adminClient = getAdmin();
      if (!rtdb) return res.status(503).json({ error: 'Daily board unavailable' });
      // Very loose IP guard for floods; the real per-player limit is keyed by
      // the verified account or guest id below, so shared IPs are not throttled.
      if (!allowHttp(req.ip, 'daily-score-ip', 600, 60000)) return rateLimited(res);
      const body = req.body || {};
      let name = normalizePublicUsername(body.name) || 'Guest';
      let key;
      const idToken = typeof body.idToken === 'string' ? body.idToken : null;
      if (idToken) {
        if (!adminClient) return res.status(503).json({ error: 'Daily board unavailable' });
        try {
          const decoded = await adminClient.auth().verifyIdToken(idToken);
          key = `u_${decoded.uid}`;
          // Accounts always appear under their saved username, not a typed name.
          try {
            const userSnap = await rtdb.ref(`users/${decoded.uid}/username`).once('value');
            name = normalizePublicUsername(userSnap.val()) || normalizePublicUsername(decoded.name) || 'Player';
          } catch (e) {
            name = normalizePublicUsername(decoded.name) || 'Player';
          }
        } catch (err) {
          return res.status(401).json({ error: 'Unauthorized score submission' });
        }
      } else {
        const guestId = typeof body.guestId === 'string' ? body.guestId.trim() : '';
        if (!/^[A-Za-z0-9_-]{8,64}$/.test(guestId)) {
          return res.status(400).json({ error: 'Missing player id' });
        }
        key = `g_${guestId}`;
      }
      if (!allowDailySubmit(key)) {
        return res.status(429).json({ error: 'Too many daily board submissions. Try again in a minute.' });
      }
      const scoreValue = Math.floor(Number(body.score));
      if (!Number.isFinite(scoreValue) || scoreValue <= 0 || scoreValue > MAX_SINGLEPLAYER_SCORE) {
        return res.status(400).json({ error: 'Score is not plausible' });
      }
      const date = getUtcDayKey();
      const dayRef = rtdb.ref(`daily/${date}`);
      const daySnap = await dayRef.once('value');
      const dayRows = daySnap.val() || {};
      const existing = dayRows[key] || {};
      const prevBest = Number(existing.score) || 0;
      const isNewKey = !(key in dayRows);
      if (isNewKey && Object.keys(dayRows).length >= DAILY_BOARD_MAX_ENTRIES) {
        return res.status(429).json({ error: 'Daily board is full for today. Try again tomorrow.' });
      }
      let updated = false;
      let savedScore = prevBest;
      if (scoreValue > prevBest) {
        // Atomic best-score update: two fast submissions cannot overwrite a higher score.
        const tx = await rtdb.ref(`daily/${date}/${key}`).transaction((current) => {
          const best = Number(current && current.score) || 0;
          savedScore = Math.max(savedScore, best);
          if (scoreValue <= best) return; // abort: a higher score was saved meanwhile
          return { name, score: scoreValue, updatedAt: Date.now() };
        });
        if (tx && tx.committed !== false) {
          updated = true;
          savedScore = scoreValue;
          invalidateBoardCache('daily:');
        } else if (tx && tx.snapshot && typeof tx.snapshot.val === 'function') {
          const val = tx.snapshot.val() || {};
          savedScore = Math.max(savedScore, Number(val.score) || 0);
        }
      }
      res.json({ updated, date, name, score: savedScore });
    } catch (err) {
      console.error('[SERVER] Failed to save daily score:', err);
      res.status(500).json({ error: 'Failed to save daily score' });
    }
  });

  // Periodic memory sweep and stale-lobby janitor (not started in tests).
  let sweepTimer = null;
  if (process.env.NODE_ENV !== 'test') {
    sweepTimer = setInterval(() => {
      const now = Date.now();
      [httpHits, dailySubmitHits, clientErrorHits].forEach((map) => {
        for (const [key, entry] of map) {
          if (!entry || now - (entry.start || entry.at || 0) > 10 * 60 * 1000) map.delete(key);
        }
      });
      for (const [key, entry] of boardCache) {
        if (!entry || (!entry.pending && now - (entry.at || 0) > 60 * 60 * 1000)) boardCache.delete(key);
      }
      for (const [id, lobby] of matchmaking.lobbies) {
        if (!lobby) { matchmaking.lobbies.delete(id); continue; }
        const humans = (lobby.players || []).filter((p) => p && !p.isBot && (!p.socket || p.socket.connected !== false));
        const stale = humans.length === 0 || (lobby.status === 'waiting' && now - (lobby.createdAt || now) > 15 * 60 * 1000);
        if (stale) {
          lobby.stop?.();
          matchmaking.lobbies.delete(id);
          if (matchmaking.activeLobby === lobby) matchmaking.activeLobby = null;
        }
      }
    }, 60000);
    if (sweepTimer.unref) sweepTimer.unref();
  }

  io.on('connection', async (socket) => {
    const player = await getPlayer(socket);
    if (verboseLogs()) console.log('connected:', player.id, 'firebaseUid=', player.firebaseUid, 'socketId=', player.socketId);

    // Light per-socket limits for event floods (room spam, matchmaking spam).
    const socketLimits = {};
    function allowSocketEvent(bucket, limit, windowMs) {
      const now = Date.now();
      const hit = socketLimits[bucket] || { count: 0, start: now };
      if (now - hit.start > windowMs) {
        hit.count = 0;
        hit.start = now;
      }
      hit.count += 1;
      socketLimits[bucket] = hit;
      return hit.count <= limit;
    }

    socket.emit('connected', {
      playerId: player.id,
      firebaseUid: player.firebaseUid,
      socketId: player.socketId,
      username: player.displayName,
      profileId: player.profileId || null,
      resumeToken: player.resumeToken || null,
      ...getServerInfo()
    });
    socket.emit('lobby_update', getLobbyPayload(player));

    socket.on('find_match', async (payload = {}) => {
      try {
        if (!allowSocketEvent('find_match', 20, 5000)) return;
        leaveRematch(player);
        // Searching public matchmaking leaves a private friend room first.
        if (player.lobby && player.lobby.isPrivate) {
          const oldRoom = player.lobby;
          const oldCode = oldRoom.roomCode;
          matchmaking.leaveQueue(player);
          if (oldCode && oldRoom.players.length === 0) roomsByCode.delete(oldCode);
          socket.emit('lobby_update', getIdleLobbyPayload());
        }
        // Each search gets a token. A cancel (or a newer search) changes the
        // token, so this async search stops instead of queueing afterwards.
        const searchToken = (player.searchToken || 0) + 1;
        player.searchToken = searchToken;
        let mode = payload?.mode === 'ranked' ? 'ranked' : 'casual';
        if (mode === 'ranked') {
          if (player.isGuest) {
            // Ranked needs a real account. Guests get a new id every session,
            // so they would flood the Elo leaderboard with throwaway profiles.
            mode = 'casual';
            socket.emit('ranked_requires_login');
          } else {
            // Load current Elo so ranked matchmaking can check the Elo spread.
            let elo = 1000;
            try {
              const rtdb = getRtdb();
              if (rtdb) {
                const snap = await rtdb.ref(`users/${player.firebaseUid}/elo`).once('value');
                elo = Number(snap.val() || 1000) || 1000;
              }
            } catch (err) {
              console.warn('[SERVER] Failed to load Elo for ranked matchmaking:', err && err.message ? err.message : err);
            }
            // The socket may have closed, the player may have cancelled, or a
            // newer search may have started while we waited.
            if (!socket.connected || player.socket !== socket || player.searchToken !== searchToken) return;
            player.elo = elo;
          }
        }
        if (player.searchToken !== searchToken) return;
        player.preferredMatchMode = mode;
        matchmaking.joinQueue(player, mode);
        if (player.lobby) {
          socket.emit('lobby_update', getLobbyPayload(player));
          if (['waiting', 'starting'].includes(player.lobby.status)) {
            socket.emit('waiting');
          }
        }
      } catch (err) {
        console.warn('[SERVER] find_match failed:', err && err.message ? err.message : err);
      }
    });

    socket.on('ping', (payload) => {
      // Echo the client timestamp and add the server clock for clock sync.
      const sentAt = payload && typeof payload === 'object' ? Number(payload.clientSentAt) : 0;
      socket.emit('pong', { clientSentAt: Number.isFinite(sentAt) ? sentAt : 0, serverNow: Date.now() });
    });

    socket.on('cancel_find', () => {
      if (!allowSocketEvent('cancel_find', 40, 10000)) return;
      // Invalidate any ranked search still waiting on its Elo read.
      player.searchToken = (player.searchToken || 0) + 1;
      matchmaking.leaveQueue(player);
    });

    socket.on('get_server_info', () => {
      if (!allowSocketEvent('get_server_info', 30, 10000)) return;
      socket.emit('server_info', getServerInfo());
    });

    // ── Quick chat (preset lines only) ───────────────────────────────
    socket.on('quick_chat', (payload = {}) => {
      if (!player.match) return;
      const index = Number(payload && payload.index);
      if (!Number.isInteger(index) || index < 0 || index >= QUICK_CHAT_MESSAGES.length) return;
      const now = Date.now();
      if (player.lastQuickChatAt && now - player.lastQuickChatAt < QUICK_CHAT_COOLDOWN_MS) return;
      player.lastQuickChatAt = now;
      player.match.broadcast('quick_chat', {
        playerId: player.id,
        index,
        text: QUICK_CHAT_MESSAGES[index]
      });
    });

    // ── Friends list presence (names are stored on the client) ───────
    socket.on('check_friends', (payload = {}) => {
      const rawNames = Array.isArray(payload && payload.names) ? payload.names.slice(0, FRIEND_NAMES_MAX) : [];
      const wanted = new Set();
      rawNames.forEach((raw) => {
        const name = normalizePublicUsername(typeof raw === 'string' ? raw : '');
        if (name) wanted.add(name.toLowerCase());
      });
      const online = [];
      if (wanted.size) {
        playersByFirebaseUid.forEach((p) => {
          if (p === player || p.isBot || !p.socket || !p.socket.connected) return;
          const name = normalizePublicUsername(p.displayName);
          if (name && wanted.has(name.toLowerCase()) && !online.some((n) => n.toLowerCase() === name.toLowerCase())) {
            online.push(name);
          }
        });
      }
      socket.emit('friends_status', { online });
    });

    // ── Player profiles: search by name and view any profile ─────────
    // Light per-socket limits keep one client from hammering the database.
    function allowSocialRead(bucket, limit, windowMs) {
      const now = Date.now();
      player.socialRead = player.socialRead || {};
      const hit = player.socialRead[bucket] || { count: 0, start: now };
      if (now - hit.start > windowMs) {
        hit.count = 0;
        hit.start = now;
      }
      hit.count += 1;
      player.socialRead[bucket] = hit;
      return hit.count <= limit;
    }

    function readRequestId(body) {
      if (typeof body?.requestId === 'string') return body.requestId.slice(0, 40);
      if (typeof body?.requestId === 'number' && Number.isFinite(body.requestId)) return String(body.requestId).slice(0, 40);
      return null;
    }

    socket.on('search_players', async (payload = {}) => {
      const body = payload && typeof payload === 'object' ? payload : {};
      const requestId = readRequestId(body);
      const query = normalizePublicUsername(body.query) || '';
      if (!allowSocialRead('search', 20, 10000)) {
        socket.emit('player_search_results', { query, requestId, results: [], error: 'Too many searches. Wait a moment and try again.' });
        return;
      }
      if (!query) {
        socket.emit('player_search_results', { query: '', requestId, results: [], error: 'Type a player name to search.' });
        return;
      }
      try {
        const results = await profiles.search(query, player.profileId || player.firebaseUid);
        socket.emit('player_search_results', { query, requestId, results });
      } catch (err) {
        console.warn('[SERVER] Player search failed:', err && err.message ? err.message : err);
        socket.emit('player_search_results', { query, requestId, results: [], error: 'Player search failed. Try again.' });
      }
    });

    socket.on('get_profile', async (payload = {}) => {
      const body = payload && typeof payload === 'object' ? payload : {};
      const requestId = readRequestId(body);
      const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
      if (!allowSocialRead('profile', 60, 10000)) {
        socket.emit('player_profile', { requestId, profile: null, error: 'Too many profile requests. Wait a moment and try again.' });
        return;
      }
      try {
        const profile = await profiles.get(profileId);
        if (!profile) {
          socket.emit('player_profile', { requestId, profile: null, error: 'Player not found.' });
          return;
        }
        socket.emit('player_profile', { requestId, profile });
      } catch (err) {
        console.warn('[SERVER] Profile lookup failed:', err && err.message ? err.message : err);
        socket.emit('player_profile', { requestId, profile: null, error: 'Could not load this profile. Try again.' });
      }
    });

    // ── Private friend rooms (2-4 players, code or link) ─────────────
    socket.on('create_room', () => {
      try {
        if (!allowSocketEvent('create_room', 10, 60000)) return;
        if (player.match) return;
        if (player.lobby && player.lobby.isPrivate) {
          socket.emit('room_created', { code: player.lobby.roomCode });
          socket.emit('lobby_update', getLobbyPayload(player));
          return;
        }
        leaveRematch(player);
        matchmaking.leaveQueue(player);
        const code = makeRoomCode();
        const lobby = new Lobby(io, (readyLobby, lobbyPlayers) => startMatch(readyLobby, lobbyPlayers), 'casual', {
          isPrivate: true,
          maxPlayers: ROOM_MAX_PLAYERS,
          hostId: player.id,
          roomCode: code
        });
        roomsByCode.set(code, lobby);
        lobby.addPlayer(player);
        socket.emit('room_created', { code });
      } catch (err) {
        console.warn('[SERVER] create_room failed:', err && err.message ? err.message : err);
      }
    });

    socket.on('join_room', (payload = {}) => {
      try {
        if (!allowSocketEvent('join_room', 30, 10000)) return;
        const code = String((payload && payload.code) || '').trim().toUpperCase().slice(0, 8);
        if (!code) return;
        const lobby = roomsByCode.get(code);
        if (lobby && lobby.status !== 'started') {
          if (lobby.players.includes(player)) {
            socket.emit('lobby_update', getLobbyPayload(player));
            return;
          }
          if (lobby.status !== 'waiting' || lobby.players.length >= lobby.maxPlayers) {
            socket.emit('room_error', { code, message: 'That room is full or already starting.' });
            return;
          }
          if (player.match) return;
          leaveRematch(player);
          matchmaking.leaveQueue(player);
          lobby.addPlayer(player);
          return;
        }
        // A room code stays valid while its match is live: late friends watch.
        const activeId = activeRoomMatches.get(code);
        const activeMatch = activeId ? matches.get(activeId) : null;
        if (activeMatch) {
          spectateSocket(socket, activeMatch, player);
          return;
        }
        socket.emit('room_error', { code, message: 'Room not found. Check the code and try again.' });
      } catch (err) {
        console.warn('[SERVER] join_room failed:', err && err.message ? err.message : err);
      }
    });

    socket.on('leave_room', () => {
      if (!allowSocketEvent('leave_room', 30, 10000)) return;
      const lobby = player.lobby;
      if (!lobby || !lobby.isPrivate) return;
      const oldCode = lobby.roomCode;
      matchmaking.leaveQueue(player);
      if (oldCode && lobby.players.length === 0) roomsByCode.delete(oldCode);
      socket.emit('lobby_update', getIdleLobbyPayload());
    });

    socket.on('room_start', () => {
      if (!allowSocketEvent('room_start', 15, 10000)) return;
      const lobby = player.lobby;
      if (!lobby || !lobby.isPrivate) return;
      if (lobby.hostId !== player.id) {
        socket.emit('room_error', { code: lobby.roomCode, message: 'Only the room host can start the match.' });
        return;
      }
      lobby.startRoom();
    });

    // ── Spectator links ──────────────────────────────────────────────
    socket.on('spectate', (payload = {}) => {
      if (!allowSocketEvent('spectate', 30, 10000)) return;
      const matchId = String((payload && payload.matchId) || '').trim().slice(0, 64);
      if (!matchId) return;
      const match = matches.get(matchId);
      if (!match) {
        socket.emit('spectate_error', { message: 'Match not found or already ended.' });
        return;
      }
      spectateSocket(socket, match, player);
    });

    // ── Rematch with the same rival ──────────────────────────────────
    socket.on('rematch_request', () => {
      if (!allowSocketEvent('rematch_request', 30, 10000)) return;
      const entry = player.rematchEntry;
      if (!entry || rematchEntries.get(entry.id) !== entry || !entry.humans.includes(player)) {
        socket.emit('rematch_unavailable', { reason: 'Rematch is not available. Press New Match to play again.' });
        return;
      }
      entry.requested.add(player);
      const connectedHumans = entry.humans.filter((p) => p.socket && p.socket.connected);
      if (connectedHumans.length > 1 && connectedHumans.every((p) => entry.requested.has(p))) {
        startRematch(entry);
        return;
      }
      if (connectedHumans.length <= 1) {
        // Alone (bot rival or the other human left): rematch a fresh bot.
        startRematch(entry);
        return;
      }
      entry.humans.forEach((p) => {
        p.socket?.emit('rematch_update', {
          matchId: entry.id,
          requestedCount: entry.requested.size,
          needed: entry.humans.length,
          youRequested: entry.requested.has(p)
        });
      });
    });

    socket.on('get_ranked_profile', async () => {
      try {
        if (!allowSocketEvent('get_ranked_profile', 15, 10000)) return;
        const rtdb = getRtdb();
        if (!rtdb || player.isGuest) {
          // Guests have no ranked profile (their id changes every session).
          socket.emit('ranked_profile', { available: false });
          return;
        }
        const snap = await rtdb.ref(`users/${player.firebaseUid}`).once('value');
        const profile = snap.val() || {};
        socket.emit('ranked_profile', {
          available: true,
          elo: Number(profile.elo || 1000),
          rank: profile.rank || 'Bronze',
          rankedWins: Number(profile.rankedWins || 0),
          rankedLosses: Number(profile.rankedLosses || 0),
          rankedGames: Number(profile.rankedGames || 0),
        });
      } catch (err) {
        console.warn('[SERVER] ranked profile fetch failed', err && err.message ? err.message : err);
        socket.emit('ranked_profile', { available: false });
      }
    });

    // Shared input path: keep only known safe fields, then hand to the match.
    function processInput(payload) {
      if (!payload || typeof payload !== 'object') return;
      if (typeof payload.type !== 'string' || payload.type.length > 24) return;
      if (payload.seq !== undefined && !Number.isInteger(payload.seq)) return;
      if (payload.lane !== undefined && typeof payload.lane !== 'number') return;
      if (payload.active !== undefined && typeof payload.active !== 'boolean') return;
      player.updateLastSeen();
      if (!player.match) return;
      const clean = { type: payload.type };
      if (payload.seq !== undefined) clean.seq = payload.seq;
      if (payload.lane !== undefined) clean.lane = payload.lane;
      if (payload.active !== undefined) clean.active = payload.active;
      player.match.handleInput(player.firebaseUid, clean);
    }

    socket.on('input', (payload) => {
      processInput(payload);
    });

    // Several quick actions (for example lane change + jump) can arrive in one
    // packet, which saves WebSocket frames on mobile and slow links.
    socket.on('input_batch', (payload) => {
      if (!allowSocketEvent('input_batch', 120, 5000)) return;
      const list = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.inputs) ? payload.inputs : null);
      if (!list) return;
      const count = Math.min(list.length, 8);
      for (let i = 0; i < count; i += 1) processInput(list[i]);
    });

    socket.on('disconnect', () => {
      if (verboseLogs()) console.log('disconnected:', player.id, 'socketId=', socket.id);
      // If this player already reconnected (or opened another tab) with a newer
      // socket, ignore the old socket's disconnect. Otherwise we would detach
      // the live socket and later mark a still-connected player as dead.
      if (player.socket && player.socketId !== socket.id) {
        if (verboseLogs()) console.log('[SERVER] Ignoring disconnect from replaced socket', socket.id);
        return;
      }
      if (player.lobby) {
        const oldLobby = player.lobby;
        const oldCode = oldLobby.roomCode;
        matchmaking.leaveQueue(player);
        if (oldLobby.isPrivate && oldCode && oldLobby.players.length === 0) {
          roomsByCode.delete(oldCode);
        }
      }
      // Sitting on the result screen for a rematch counts as still present;
      // closing the page tells the other player the rival left.
      leaveRematch(player);
      matches.forEach((m) => m.spectators?.delete(socket.id));

      player.detachSocket();
      if (player.match) {
        const reconnectTimeoutMs = process.env.NODE_ENV === 'test' ? 500 : PLAYER_RECONNECT_MS;
        player.disconnectTimer = trackTimer(setTimeout(() => {
          if (!player.socket || !player.socket.connected) {
            const currentMatch = player.match;
            if (currentMatch) {
              player.alive = false;
              player.state = 'dead';
              player.deathReason = 'Disconnected';
              currentMatch.broadcastState();
              currentMatch.checkGameEnd();
            }
            if (playersByFirebaseUid.get(player.firebaseUid) === player) removePlayerMappings(player);
          }
          timers.delete(player.disconnectTimer);
        }, reconnectTimeoutMs));
      } else {
        removePlayerMappings(player);
      }
    });
  });

    return {
    app,
    httpServer,
    io,
    playersByFirebaseUid,
    matches,

    close: () => new Promise((resolve) => {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }

      matchmaking.lobbies.forEach((lobby) => lobby.stop?.());
      matchmaking.lobbies.clear();
      // Private room lobbies live in roomsByCode, not the queue list.
      roomsByCode.forEach((lobby) => lobby.stop?.());
      roomsByCode.clear();
      activeRoomMatches.clear();
      matchRoomCodes.clear();
      boardCache.clear();

      rematchEntries.forEach((entry) => {
        if (entry.timer) clearTimeout(entry.timer);
        entry.humans.forEach((p) => { if (p.rematchEntry === entry) p.rematchEntry = null; });
      });
      rematchEntries.clear();

      // Stop matches and detach players first, so disconnect handlers do not
      // schedule fresh reconnect timers while we are shutting down.
      matches.forEach((match) => {
        match.stop?.();
        (match.players || []).forEach((p) => { if (p.match === match) p.match = null; });
      });
      matches.clear();

      io.of('/').disconnectSockets(true);

      // Disconnect handlers may have queued cleanup timers; clear them last.
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();

      io.close(() => {
        httpServer.close(() => resolve());
      });
    }),

    start: () => new Promise((resolve) => {
      httpServer.listen(port, () => {
        resolve(httpServer.address().port);
      });
    })
  };
} // IMPORTANT: closes createServerInstance()

module.exports = createServerInstance;

if (require.main === module) {
  const PORT = Number(process.env.PORT || 3001);
  const USE_HTTPS = process.env.USE_HTTPS === 'true';

  process.env.NODE_ENV = 'production';

  if (USE_HTTPS && PORT !== 443) {
    console.warn('[SERVER] USE_HTTPS=true with non-443 port is allowed, but some clients may treat it as non-standard HTTPS.');
  }

  const server = createServerInstance(PORT);

  // Graceful shutdown: stop every match/lobby timer, close sockets and the
  // HTTP server. pm2 and systemd send SIGTERM on restart.
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[SERVER] ${signal} received, shutting down...`);
    const hardExit = setTimeout(() => process.exit(1), 5000);
    if (hardExit.unref) hardExit.unref();
    Promise.resolve(server.close())
      .then(() => process.exit(0))
      .catch((err) => {
        console.error('[SERVER] Shutdown error:', err && err.message ? err.message : err);
        process.exit(1);
      });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  // Log unexpected async failures instead of losing them silently. Keep the
  // process alive: one bad request or database call must not drop every match.
  process.on('unhandledRejection', (reason) => {
    console.error('[SERVER] Unhandled rejection:', reason && reason.stack ? reason.stack : reason);
  });

  server.start()
    .then((port) => {
      console.log(`🎮 Lizard Runner PvP server running on port ${port} ${USE_HTTPS ? '(HTTPS)' : '(HTTP)'}`);
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}

module.exports.createServerInstance = createServerInstance;
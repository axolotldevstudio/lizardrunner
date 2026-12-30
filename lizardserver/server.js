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
const { PLAYER_RECONNECT_MS, MAX_LOBBY_PLAYERS, LOBBY_COUNTDOWN_MS, MIN_PLAYERS_TO_START, MAX_PLAYERS_PER_MATCH, MAX_SINGLEPLAYER_SCORE } = require('./constants');
const { fetchMultiplayerLeaderboard } = require('./stats');
const { applyRankedMatchResult } = require('./elo');
const os = require('os');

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
    cors: {
      origin: (origin, callback) => {
        console.log('[CORS] Request from:', origin);

        if (isAllowedOrigin(origin)) {
          console.log('[CORS] Allowed:', origin);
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
    res.json({ status: 'ok', ts: Date.now() });
  });

  initFirebase();

  // Log matchmaking config for easier debugging
  console.log('[SERVER] Matchmaking config:', {
    MIN_PLAYERS_TO_START: Number(process.env.MIN_PLAYERS_TO_START) || MIN_PLAYERS_TO_START,
    MAX_PLAYERS_PER_MATCH: Number(process.env.MAX_PLAYERS_PER_MATCH) || MAX_LOBBY_PLAYERS,
    LOBBY_COUNTDOWN_MS: Number(process.env.MATCHMAKING_TIMEOUT_MS) || LOBBY_COUNTDOWN_MS
  });

  const playersByFirebaseUid = new Map();
  const matches = new Map();
  const timers = new Set();

  function removePlayerMappings(player) {
    playersByFirebaseUid.delete(player.firebaseUid);
  }

  function trackTimer(timer) {
    timers.add(timer);
    return timer;
  }

  async function getPlayer(socket) {
    let auth = socket.handshake.auth || {};
    if (typeof auth === 'string') {
      try {
        auth = JSON.parse(auth);
      } catch (err) {
        auth = {};
      }
    }
    const idToken = typeof auth.idToken === 'string' ? auth.idToken : null;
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

    if (!firebaseUid) {
      firebaseUid = socket.id;
      isGuest = true;
    }

    // Resolve a public username for the player from RTDB or a safe auth displayName fallback.
    let displayName = null;
    try {
      const rtdb = getRtdb();
      if (rtdb) {
        const snap = await rtdb.ref(`users/${firebaseUid}/username`).once('value');
        displayName = normalizePublicUsername(snap.val()) || null;
      }
    } catch (err) {
      console.warn('Failed to fetch username from RTDB:', err && err.message ? err.message : String(err));
    }

    if (!displayName && adminClient && adminClient.auth) {
      try {
        const userRecord = await adminClient.auth().getUser(firebaseUid);
        displayName = normalizePublicUsername(userRecord.displayName) || null;
      } catch (err) {
        // ignore
      }
    }

    // Guests (no account) may send a temporary local name. It is cleaned the
    // same way as account names so markup can never reach other players.
    if (!displayName && isGuest) {
      displayName = normalizePublicUsername(auth.guestName) || null;
    }

    if (!displayName) displayName = 'Player';

    let player = playersByFirebaseUid.get(firebaseUid);
    if (!player) {
      player = new Player(firebaseUid, socket, displayName);
      playersByFirebaseUid.set(firebaseUid, player);
    } else {
      player.displayName = displayName || player.displayName || 'Player';
      player.attachSocket(socket);
    }
    player.isGuest = isGuest;

    if (player.match) {
      socket.join(player.match.id);
      player.match.sendStateToPlayer(player);
    }

    return player;
  }

  function getLobbyPayload(player) {
    const lobby = player.lobby;
    return {
      lobbyId: lobby?.id || null,
      status: lobby?.status || 'idle',
      players: lobby?.players.map((p) => ({ id: p.id })) || [],
      count: lobby?.players.length || 0,
      maxPlayers: MAX_LOBBY_PLAYERS,
      countdownMs: lobby?.countdownStart ? Math.max(0, (lobby.countdown || LOBBY_COUNTDOWN_MS) - (Date.now() - lobby.countdownStart)) : 0
    };
  }

  const matchmaking = new Matchmaking(io, (lobby, lobbyPlayers) => {
    const match = new Match(io, lobbyPlayers, (finishedMatch) => {
      matches.delete(finishedMatch.id);
    }, { mode: lobby.mode || 'casual' });
    matches.set(match.id, match);
    lobbyPlayers.forEach((player) => {
      player.match = match;
    });
    match.start();
  });

  app.get('/', (req, res) => {
    res.send('Lizard Runner PvP server is running.');
  });

  app.get('/health', (req, res) => {
    res.json({ status: 'ok', timestamp: Date.now() });
  });

  app.get('/status', (req, res) => {
    const health = {
      players: playersByFirebaseUid.size,
      matches: matches.size,
      uptime: `${process.uptime().toFixed(1)}s`,
      memory: process.memoryUsage(),
      cpu: os.platform() === 'win32' ? 'unsupported' : os.loadavg(),
      timestamp: Date.now()
    };
    res.json(health);
  });

  app.get('/matchmaking/queue', (req, res) => {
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

  app.get('/leaderboard/multiplayer', async (req, res) => {
    try {
      const limit = parseLeaderboardLimit(req.query.limit);
      const rows = await fetchMultiplayerLeaderboard(limit);
      res.json(rows);
    } catch (err) {
      console.error('[SERVER] Failed to serve multiplayer leaderboard:', err);
      res.status(500).json({ error: 'Failed to load multiplayer leaderboard' });
    }
  });

  app.get('/leaderboard/singleplayer', async (req, res) => {
    try {
      const limit = parseLeaderboardLimit(req.query.limit);
      const adminClient = getAdmin();
      const rtdb = getRtdb();

      if (!adminClient || !rtdb) {
        return res.status(503).json({ error: 'Firebase services unavailable' });
      }

      const snap = await rtdb.ref('leaderboard').orderByChild('score').limitToLast(limit).once('value');
      if (!snap.exists()) {
        return res.json([]);
      }

      const rows = Object.values(snap.val())
        .map((entry) => ({
          username: normalizePublicUsername(entry.username) || normalizePublicUsername(entry.displayName) || 'Player',
          score: Number(entry.score) || 0,
          uid: entry.uid || null,
          updatedAt: entry.updatedAt || null,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);

      res.json(rows);
    } catch (err) {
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

      const userSnap = await rtdb.ref(`users/${verifiedUid}/username`).once('value');
      const usernameValue = normalizePublicUsername(userSnap.val()) || normalizePublicUsername(decoded.name) || 'Player';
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

  io.on('connection', async (socket) => {
    const player = await getPlayer(socket);
    console.log('connected:', player.id, 'firebaseUid=', player.firebaseUid, 'socketId=', player.socketId);

    socket.emit('connected', { playerId: player.id, firebaseUid: player.firebaseUid, socketId: player.socketId, username: player.displayName });
    socket.emit('lobby_update', getLobbyPayload(player));

    socket.on('find_match', async (payload = {}) => {
      try {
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
      socket.emit('pong', payload);
    });

    socket.on('cancel_find', () => {
      // Invalidate any ranked search still waiting on its Elo read.
      player.searchToken = (player.searchToken || 0) + 1;
      matchmaking.leaveQueue(player);
    });

    socket.on('get_ranked_profile', async () => {
      try {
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

    socket.on('input', (payload) => {
      // Basic validation and rate limiting happen in Player.applyInput / Match.handleInput
      if (!payload || typeof payload !== 'object') return;
      // Prevent malformed input types
      if (typeof payload.type !== 'string') return;
      player.updateLastSeen();
      if (process.env.DEBUG === 'true' || process.env.NODE_ENV === 'development') {
        console.log(`[INPUT] from ${player.id} (${player.firebaseUid}) payload=`, payload);
      }
      if (player.match) {
        player.match.handleInput(player.firebaseUid, payload);
      }
    });

    socket.on('disconnect', () => {
      console.log('disconnected:', player.id, 'socketId=', socket.id);
      // If this player already reconnected (or opened another tab) with a newer
      // socket, ignore the old socket's disconnect. Otherwise we would detach
      // the live socket and later mark a still-connected player as dead.
      if (player.socket && player.socketId !== socket.id) {
        console.log('[SERVER] Ignoring disconnect from replaced socket', socket.id);
        return;
      }
      if (player.lobby) {
        matchmaking.leaveQueue(player);
      }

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
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();

      matchmaking.lobbies.forEach((lobby) => {
        lobby.cancelCountdown?.();
      });

      matchmaking.lobbies.clear();

      matches.forEach((match) => {
        match.stop?.();
      });

      matches.clear();

      io.of('/').disconnectSockets(true);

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
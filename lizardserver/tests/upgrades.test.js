const http = require('http');
const { io: Client } = require('socket.io-client');
const Match = require('../game');
const Player = require('../player');
const Lobby = require('../lobby');
const { TICK_MS, OBSTACLE_TRAVEL_TICKS } = require('../constants');
const { getRtdb } = require('../firebase');

jest.setTimeout(30000);

function makeIo() {
  const room = {
    emit: jest.fn(),
    volatile: { emit: jest.fn() },
  };
  return {
    room,
    to: jest.fn(() => room),
  };
}

function makeMatch() {
  const io = makeIo();
  const a = new Player('uid-up-a', { id: 'sock-a', join: jest.fn(), emit: jest.fn(), leave: jest.fn() });
  const b = new Player('uid-up-b', { id: 'sock-b', join: jest.fn(), emit: jest.fn(), leave: jest.fn() });
  const match = new Match(io, [a, b], jest.fn());
  match.zones = [];
  match.obstacles = [];
  match.zoneSpawnCooldown = 100000;
  return { io, match, a, b };
}

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
}

function post(port, path, payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

describe('multiplayer performance upgrades', () => {
  test('state is broadcast every tick with server clock and input ack', () => {
    const { io, match, a, b } = makeMatch();
    match.tick();
    expect(match.broadcastFrequency).toBe(1);
    expect(io.room.volatile.emit).toHaveBeenCalledWith('state', expect.any(Object));
    const state = io.room.volatile.emit.mock.calls[0][1];
    expect(typeof state.serverNow).toBe('number');
    expect(state.tickMs).toBe(TICK_MS);
    expect(state.players[a.id].lastInputSeq).toBe(-1);
    expect(state.players[b.id].lastInputSeq).toBe(-1);

    match.handleInput(a.firebaseUid, { type: 'lane', lane: 2, seq: 7 });
    match.tick();
    const state2 = io.room.volatile.emit.mock.calls[1][1];
    expect(state2.players[a.id].lastInputSeq).toBe(7);
    expect(state2.players[a.id].lane).toBe(2);

    // Stale sequence numbers are dropped.
    match.handleInput(a.firebaseUid, { type: 'lane', lane: 0, seq: 5 });
    expect(a.lane).toBe(2);
    match.stop();
  });

  test('drift-corrected scheduler ticks steadily and stops cleanly', () => {
    jest.useFakeTimers();
    try {
      const { match, a, b } = makeMatch();
      match.start();
      expect(match.interval).toBeTruthy();
      jest.advanceTimersByTime(TICK_MS);
      expect(match.frame).toBe(1);
      jest.advanceTimersByTime(TICK_MS * 2);
      expect(match.frame).toBe(3);
      match.stop();
      expect(match.interval).toBeNull();
      jest.advanceTimersByTime(TICK_MS * 5);
      expect(match.frame).toBe(3);
      expect(a.match).toBe(match);
      expect(b.match).toBe(match);
    } finally {
      jest.useRealTimers();
    }
  });

  test('volatile state falls back to normal emit when the adapter has no volatile', () => {
    const emit = jest.fn();
    const match = new Match({ to: () => ({ emit }) }, [new Player('uid-v1'), new Player('uid-v2')]);
    match.broadcastState();
    expect(emit).toHaveBeenCalledWith('state', expect.objectContaining({ frame: 0 }));
  });

  test('input history is off by default and on only with REPLAY_LOG', () => {
    const player = new Player('uid-replay');
    player.applyInput({ type: 'lane', lane: 0, seq: 1 });
    expect(player.replay.length).toBe(0);
    const prev = process.env.REPLAY_LOG;
    process.env.REPLAY_LOG = 'true';
    try {
      player.applyInput({ type: 'lane', lane: 1, seq: 2 });
      expect(player.replay.length).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.REPLAY_LOG;
      else process.env.REPLAY_LOG = prev;
    }
  });

  test('rejects malformed input fields safely', () => {
    const player = new Player('uid-bad-input');
    expect(() => player.applyInput({ type: 'lane', lane: 1, seq: -1 })).not.toThrow();
    expect(player.lane).toBe(1);
    player.applyInput({ type: 'lane', lane: { bad: true }, seq: 1 });
    expect(player.lane).toBe(1);
    player.applyInput({ type: 'lane', lane: 0, seq: 1.5 });
    expect(player.lane).toBe(1);
    player.applyInput({ type: 'lane', lane: 0, seq: 2 });
    expect(player.lane).toBe(0);
  });

  test('bot lane clearance is cached once per frame on the match', () => {
    const { match } = makeMatch();
    match.frame = 50;
    match.obstacles = [
      { id: 1, type: 'rat', lane: 1, spawnTick: 40, travelTicks: OBSTACLE_TRAVEL_TICKS },
      { id: 2, type: 'rat', lane: 1, spawnTick: 10, travelTicks: OBSTACLE_TRAVEL_TICKS },
    ];
    // Nearest hazard is the one spawned at tick 10: 60 - (50 - 10) = 20.
    expect(match.getLaneClearance(1)).toBe(OBSTACLE_TRAVEL_TICKS - 40);
    match.obstacles[0].spawnTick = 0;
    // Same frame: cached value is reused.
    expect(match.getLaneClearance(1)).toBe(OBSTACLE_TRAVEL_TICKS - 40);
    match.frame = 51;
    // Now the hazard moved to spawnTick 0 is nearest: 60 - 51 = 9.
    expect(match.getLaneClearance(1)).toBe(OBSTACLE_TRAVEL_TICKS - 51);
  });

  test('alternate state frames leave out zones and obstacles to save bandwidth', () => {
    const { io, match } = makeMatch();
    match.tick();
    match.tick();
    const first = io.room.volatile.emit.mock.calls[0][1];
    const second = io.room.volatile.emit.mock.calls[1][1];
    expect(Array.isArray(first.zones)).toBe(true);
    expect(Array.isArray(first.obstacles)).toBe(true);
    expect(second.zones).toBeUndefined();
    expect(second.obstacles).toBeUndefined();
    expect(second.players).toBeTruthy();
    match.stop();
  });

  test('lobby stop clears all timers and detaches players', () => {
    const io = makeIo();
    const lobby = new Lobby(io, jest.fn(), 'ranked');
    const p1 = { id: 'p1', elo: 1900, lobby: null, match: null, preferredMatchMode: 'ranked', socket: { emit: jest.fn(), connected: true } };
    const p2 = { id: 'p2', elo: 900, lobby: null, match: null, preferredMatchMode: 'ranked', socket: { emit: jest.fn(), connected: true } };
    lobby.addPlayer(p1);
    lobby.addPlayer(p2);
    expect(lobby.rankedCheckTimer).toBeTruthy();
    lobby.stop();
    expect(lobby.rankedCheckTimer).toBeNull();
    expect(lobby.botFillTimer).toBeNull();
    expect(lobby.countdownTimer).toBeNull();
    expect(lobby.status).toBe('closed');
    expect(p1.lobby).toBeNull();
    expect(p2.lobby).toBeNull();
  });
});

describe('HTTP cache, headers and limits', () => {
  let server;
  let port;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ALLOWED_ORIGINS = 'http://localhost:3000';
    const createServerInstance = require('../server');
    server = createServerInstance(0);
    port = await server.start();
    const rtdb = getRtdb();
    await rtdb.ref('users/lb-cache-one').set({
      username: 'CacheAce',
      elo: 1234,
      rankedGames: 3,
      rankedWins: 2,
      rankedLosses: 1,
      lastRankedResultAt: 100,
    });
  });

  afterAll(async () => {
    if (server) await server.close();
  });

  test('health and status report small, useful metrics', async () => {
    const health = await get(port, '/health');
    expect(health.status).toBe(200);
    const healthJson = JSON.parse(health.body);
    expect(healthJson.status).toBe('ok');
    expect(typeof healthJson.uptime).toBe('number');
    expect(typeof healthJson.matches).toBe('number');

    const status = await get(port, '/status');
    expect(status.status).toBe(200);
    expect(status.headers['x-content-type-options']).toBe('nosniff');
    const json = JSON.parse(status.body);
    expect(json.status).toBe('ok');
    expect(typeof json.players).toBe('number');
    expect(typeof json.queue.totalWaiting).toBe('number');
    expect(typeof json.avgTickWorkMs).toBe('number');
    expect(typeof json.stateHz).toBe('number');
  });

  test('leaderboard supports ETag 304 and a short micro-cache', async () => {
    const first = await get(port, '/leaderboard/multiplayer?limit=10');
    expect(first.status).toBe(200);
    expect(first.headers.etag).toBeTruthy();
    const rows = JSON.parse(first.body);
    expect(rows.some((row) => row.username === 'CacheAce')).toBe(true);

    const second = await get(port, '/leaderboard/multiplayer?limit=10', { 'If-None-Match': first.headers.etag });
    expect(second.status).toBe(304);
    expect(second.body).toBe('');

    process.env.HTTP_CACHE_MS = '5000';
    try {
      const cachedA = await get(port, '/leaderboard/multiplayer?limit=5');
      expect(cachedA.headers['cache-control']).toMatch(/max-age=5/);
      const rtdb = getRtdb();
      await rtdb.ref('users/lb-cache-one/elo').set(9999);
      const cachedB = await get(port, '/leaderboard/multiplayer?limit=5');
      expect(JSON.parse(cachedB.body).find((row) => row.username === 'CacheAce').elo).toBe(1234);
    } finally {
      delete process.env.HTTP_CACHE_MS;
      await getRtdb().ref('users/lb-cache-one/elo').set(1234);
    }
  });

  test('daily score uses an atomic best update and invalidates the board cache', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const guestId = 'guest_atomic_test';
    const low = await post(port, '/daily/score', { guestId, name: 'Tester', score: 50 });
    expect(low.status).toBe(200);
    expect(JSON.parse(low.body).updated).toBe(true);
    const lower = await post(port, '/daily/score', { guestId, name: 'Tester', score: 20 });
    expect(lower.status).toBe(200);
    expect(JSON.parse(lower.body).updated).toBe(false);
    expect(JSON.parse(lower.body).score).toBe(50);
    const high = await post(port, '/daily/score', { guestId, name: 'Tester', score: 90 });
    expect(high.status).toBe(200);
    expect(JSON.parse(high.body).updated).toBe(true);
    expect(JSON.parse(high.body).score).toBe(90);

    const rtdb = getRtdb();
    const saved = (await rtdb.ref(`daily/${today}/g_${guestId}`).once('value')).val();
    expect(saved.score).toBe(90);

    const board = await get(port, '/daily/board?limit=5');
    expect(board.status).toBe(200);
    const boardJson = JSON.parse(board.body);
    expect(boardJson.rows.some((row) => row.name === 'Tester' && row.score === 90)).toBe(true);
  });

  test('malformed score requests are rejected without poisoning the IP', async () => {
    const res = await post(port, '/score/singleplayer', { score: 0 });
    expect([400, 503]).toContain(res.status);
  });

  test('shared proxy IP is not throttled on board reads or per-player writes', async () => {
    const reads = [];
    for (let i = 0; i < 125; i += 1) reads.push(get(port, '/leaderboard/multiplayer?limit=1'));
    const results = await Promise.all(reads);
    expect(results.every((res) => res.status === 200)).toBe(true);

    for (let i = 0; i < 22; i += 1) {
      const guestId = `guest_shared_${String(i).padStart(2, '0')}`;
      const res = await post(port, '/daily/score', { guestId, name: `Shared${i}`, score: 10 + i });
      expect(res.status).toBe(200);
    }
  });

  test('socket input_batch applies inputs in order and acks the last sequence', async () => {
    const makeToken = (uid) => Buffer.from(JSON.stringify({ uid })).toString('base64');
    const open = (uid) => Client(`http://localhost:${port}`, {
      transports: ['websocket'],
      auth: { idToken: makeToken(uid) },
      reconnection: false,
      forceNew: true,
    });
    const waitEvent = (client, event, ms) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${event} timeout`)), ms);
      client.once(event, (payload) => { clearTimeout(timer); resolve(payload); });
    });
    const a = open('upg-batch-a');
    const b = open('upg-batch-b');
    try {
      await Promise.all([waitEvent(a, 'connected', 5000), waitEvent(b, 'connected', 5000)]);
      const starts = [waitEvent(a, 'match_start', 9000), waitEvent(b, 'match_start', 9000)];
      a.emit('find_match', { mode: 'casual' });
      b.emit('find_match', { mode: 'casual' });
      const [startA] = await Promise.all(starts);
      const myId = startA.myPlayerId;
      const ackPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ack timeout')), 4000);
        const handler = (st) => {
          const me = st.players && st.players[myId];
          if (me && me.lastInputSeq === 2 && me.lane === 1) {
            clearTimeout(timer);
            a.removeListener('state', handler);
            resolve({ seq: me.lastInputSeq, lane: me.lane });
          }
        };
        a.on('state', handler);
      });
      a.emit('input_batch', [{ type: 'lane', lane: 0, seq: 1 }, { type: 'lane', lane: 1, seq: 2 }]);
      const ack = await ackPromise;
      expect(ack.seq).toBe(2);
      expect(ack.lane).toBe(1);
    } finally {
      a.close();
      b.close();
    }
  });
});

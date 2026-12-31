// Social multiplayer features: friend rooms (up to 4), rematch, quick chat,
// spectator links, reconnect, presence and the daily board endpoint.
process.env.NODE_ENV = 'test';
process.env.ALLOWED_ORIGINS = 'http://localhost:3000';
process.env.MATCH_MAX_DURATION_MS = '1000';
process.env.FRENZY_MAX_DURATION_MS = '500';
process.env.REMATCH_WAIT_MS = '4000';

const { io: Client } = require('socket.io-client');
const createServerInstance = require('../server');

jest.setTimeout(60000);

const prevEnv = {
  SERVER_REGION: process.env.SERVER_REGION,
  MATCH_MAX_DURATION_MS: process.env.MATCH_MAX_DURATION_MS,
  FRENZY_MAX_DURATION_MS: process.env.FRENZY_MAX_DURATION_MS,
  REMATCH_WAIT_MS: process.env.REMATCH_WAIT_MS,
};
process.env.SERVER_REGION = 'test-region';

function makeIdToken(uid) {
  return Buffer.from(JSON.stringify({ uid, role: 'test' })).toString('base64');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function raceWithTimeout(promise, ms, message) {
  let handle;
  const timeout = new Promise((_, reject) => {
    handle = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(handle));
}

function waitFor(client, event, predicate = () => true, ms = 9000) {
  return raceWithTimeout(
    new Promise((resolve) => {
      const handler = (data) => {
        if (!predicate(data)) return;
        client.off(event, handler);
        resolve(data);
      };
      client.on(event, handler);
    }),
    ms,
    `Timed out waiting for ${event}`
  );
}

function openClient(port, auth) {
  return Client(`http://localhost:${port}`, {
    transports: ['websocket'],
    auth,
    reconnection: false,
    forceNew: true,
  });
}

async function connectClient(port, uid) {
  const client = openClient(port, { idToken: makeIdToken(uid) });
  const payload = await waitFor(client, 'connected', () => true, 10000);
  return { client, payload };
}

async function connectGuest(port, guestName) {
  const client = openClient(port, { guestName });
  const payload = await waitFor(client, 'connected', () => true, 10000);
  return { client, payload };
}

// Create a private room with one client per uid, then let the host start.
async function setupRoomMatch(port, uids) {
  const clients = [];
  for (const uid of uids) {
    clients.push(await connectClient(port, uid));
  }
  clients[0].client.emit('create_room');
  const created = await waitFor(clients[0].client, 'room_created');
  const fullLobby = waitFor(
    clients[0].client,
    'lobby_update',
    (p) => p.roomCode === created.code && p.count === uids.length
  );
  for (let i = 1; i < clients.length; i++) {
    clients[i].client.emit('join_room', { code: created.code });
  }
  const lobby = await fullLobby;
  const startPromises = clients.map((c) => waitFor(c.client, 'match_start'));
  clients[0].client.emit('room_start');
  const starts = await Promise.all(startPromises);
  return { code: created.code, clients, starts, lobby };
}

describe('social multiplayer', () => {
  let server;
  let port;

  beforeAll(async () => {
    server = createServerInstance(0);
    port = await server.start();
  });

  afterAll(async () => {
    if (server) {
      server.io.of('/').disconnectSockets(true);
      try {
        await server.close();
      } catch (err) {
        console.error('Error closing server:', err);
      }
    }
    ['SERVER_REGION', 'MATCH_MAX_DURATION_MS', 'FRENZY_MAX_DURATION_MS', 'REMATCH_WAIT_MS'].forEach((key) => {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    });
  });

  test('friend rooms hold up to 4 players, share a code, and only the host starts', async () => {
    const uids = ['room-1', 'room-2', 'room-3', 'room-4'];
    const clients = [];
    for (const uid of uids) clients.push(await connectClient(port, uid));

    clients[0].client.emit('create_room');
    const created = await waitFor(clients[0].client, 'room_created');
    expect(created.code).toMatch(/^[A-Z0-9]{4}$/);

    const fullLobby = waitFor(
      clients[0].client,
      'lobby_update',
      (p) => p.roomCode === created.code && p.count === 4
    );
    for (let i = 1; i < clients.length; i++) {
      clients[i].client.emit('join_room', { code: created.code.toLowerCase() });
    }
    const lobby = await fullLobby;
    expect(lobby.isPrivate).toBe(true);
    expect(lobby.maxPlayers).toBe(4);
    expect(lobby.hostId).toBe(clients[0].payload.playerId);
    expect(lobby.players.every((p) => p.username && !p.isBot)).toBe(true);

    // A fifth player cannot join a 4-player room that is already full.
    const fifth = await connectClient(port, 'room-5');
    const fullError = waitFor(fifth.client, 'room_error');
    fifth.client.emit('join_room', { code: created.code });
    expect((await fullError).message).toMatch(/full|starting/i);

    // A non-host cannot start the room.
    const hostError = waitFor(clients[1].client, 'room_error');
    clients[1].client.emit('room_start');
    const err = await hostError;
    expect(err.code).toBe(created.code);

    const starts = clients.map((c) => waitFor(c.client, 'match_start'));
    clients[0].client.emit('room_start');
    const payloads = await Promise.all(starts);
    for (const payload of payloads) {
      expect(payload.players).toHaveLength(4);
      expect(payload.players.some((p) => p.id === clients[0].payload.playerId)).toBe(true);
    }

    // A wrong code gives a clear error instead of silence.
    const extra = await connectClient(port, 'room-lost');
    const missing = waitFor(extra.client, 'room_error');
    extra.client.emit('join_room', { code: 'ZZZZ' });
    expect((await missing).message).toMatch(/not found/i);

    [...clients, extra, fifth].forEach((c) => c.client.close());
    await sleep(150);
  });

  test('a lone host starts a room with one bot', async () => {
    const a = await connectClient(port, 'solo-host');
    a.client.emit('create_room');
    const created = await waitFor(a.client, 'room_created');
    const startPromise = waitFor(a.client, 'match_start');
    a.client.emit('room_start');
    const start = await startPromise;
    expect(start.matchId).toMatch(/^match_/);
    expect(created.code).toMatch(/^[A-Z0-9]{4}$/);
    expect(start.players).toHaveLength(2);
    a.client.close();
    await sleep(100);
  });

  test('live room codes become spectator links, and ?watch can follow a match', async () => {
    const { code, clients, starts } = await setupRoomMatch(port, ['spec-1', 'spec-2']);
    const matchId = starts[0].matchId;

    // Joining the room code while the match runs puts the late friend in as a
    // spectator instead of a player.
    const lateFriend = await connectClient(port, 'spec-late');
    const spectateStart = waitFor(lateFriend.client, 'spectate_start');
    const firstState = waitFor(lateFriend.client, 'state');
    lateFriend.client.emit('join_room', { code });
    const spectate = await spectateStart;
    expect(spectate.spectating).toBe(true);
    expect(spectate.myPlayerId).toBeNull();
    expect(spectate.matchId).toBe(matchId);
    expect(spectate.players).toHaveLength(2);
    expect((await firstState).players).toBeTruthy();

    // Direct watch id works too.
    const watcher = await connectClient(port, 'spec-direct');
    const watchStart = waitFor(watcher.client, 'spectate_start');
    watcher.client.emit('spectate', { matchId });
    expect((await watchStart).matchId).toBe(matchId);

    const unknown = await connectClient(port, 'spec-none');
    const spectateErr = waitFor(unknown.client, 'spectate_error');
    unknown.client.emit('spectate', { matchId: 'match_missing' });
    expect((await spectateErr).message).toMatch(/not found|ended/i);

    // Spectators receive the end of the match.
    const endForWatcher = waitFor(watcher.client, 'match_end');
    const end = await endForWatcher;
    expect(end.matchId).toBe(matchId);

    [lateFriend, watcher, unknown, ...clients].forEach((c) => c.client.close());
    await sleep(150);
  });

  test('a player in a live match cannot spectate another match', async () => {
    const { clients, starts } = await setupRoomMatch(port, ['guard-a', 'guard-b']);
    const [a] = clients;
    const match1 = starts[0].matchId;

    // A second live match (one human host vs bot) to try to watch.
    const other = await connectClient(port, 'guard-host');
    other.client.emit('create_room');
    const created = await waitFor(other.client, 'room_created');
    const otherStart = waitFor(other.client, 'match_start');
    other.client.emit('room_start');
    const match2 = (await otherStart).matchId;
    expect(match2).not.toBe(match1);

    const watched = [];
    a.client.on('spectate_start', (payload) => watched.push(payload));
    const err1 = waitFor(a.client, 'spectate_error');
    a.client.emit('spectate', { matchId: match2 });
    expect((await err1).message).toMatch(/finish your match/i);

    // The same guard applies when a late friend opens the other room's code.
    const err2 = waitFor(a.client, 'spectate_error');
    a.client.emit('join_room', { code: created.code });
    expect((await err2).message).toMatch(/finish your match/i);

    await sleep(120);
    expect(watched).toHaveLength(0);

    [a, clients[1], other].forEach((c) => c.client.close());
    await sleep(150);
  });

  test('quick chat sends preset lines only, with a cooldown', async () => {
    const { clients } = await setupRoomMatch(port, ['chat-a', 'chat-b']);
    const [a, b] = clients;
    const received = waitFor(b.client, 'quick_chat');
    a.client.emit('quick_chat', { index: 1 });
    const msg = await received;
    expect(msg.text).toBe('Nice!');
    expect(msg.playerId).toBe(a.payload.playerId);

    // A second line right away is dropped by the cooldown.
    const extra = [];
    const listener = (data) => extra.push(data);
    b.client.on('quick_chat', listener);

    // Unknown indexes and free text are ignored.
    a.client.emit('quick_chat', { index: 2 });
    a.client.emit('quick_chat', { index: 99 });
    a.client.emit('quick_chat', { text: '<script>alert(1)</script>' });
    await sleep(200);
    b.client.off('quick_chat', listener);
    expect(extra).toHaveLength(0);

    [...clients].forEach((c) => c.client.close());
    await sleep(100);
  });

  test('both players can rematch the same rival; a rival leaving cancels it', async () => {
    const { clients, starts } = await setupRoomMatch(port, ['rematch-a', 'rematch-b']);
    const [a, b] = clients;
    const firstMatchId = starts[0].matchId;

    const endA = waitFor(a.client, 'match_end');
    const endB = waitFor(b.client, 'match_end');
    const [end1] = await Promise.all([endA, endB]);
    expect(end1.matchId).toBe(firstMatchId);

    // First request waits for the rival.
    const updateA = waitFor(a.client, 'rematch_update');
    a.client.emit('rematch_request');
    const waiting = await updateA;
    expect(waiting.requestedCount).toBe(1);
    expect(waiting.needed).toBe(2);
    expect(waiting.youRequested).toBe(true);

    // When the rival also asks, both get a fresh match.
    const nextStartA = waitFor(a.client, 'match_start');
    const nextStartB = waitFor(b.client, 'match_start');
    b.client.emit('rematch_request');
    const [startA, startB] = await Promise.all([nextStartA, nextStartB]);
    expect(startA.matchId).not.toBe(firstMatchId);
    expect(startA.matchId).toBe(startB.matchId);
    expect(startA.players).toHaveLength(2);
    expect(startA.myPlayerId).toBe(a.payload.playerId);
    expect(startB.myPlayerId).toBe(b.payload.playerId);

    // Second match: A asks, then B closes the page -> A is told the rival left.
    await Promise.all([waitFor(a.client, 'match_end'), waitFor(b.client, 'match_end')]);
    const unavailable = waitFor(a.client, 'rematch_unavailable');
    a.client.emit('rematch_request');
    await sleep(100);
    b.client.close();
    expect((await unavailable).reason).toMatch(/left/i);

    a.client.close();
    await sleep(100);
  });

  test('a player who beat a bot can rematch at once for a fresh bot match', async () => {
    const a = await connectClient(port, 'rematch-bot');
    a.client.emit('create_room');
    const created = await waitFor(a.client, 'room_created');
    const firstStart = waitFor(a.client, 'match_start');
    a.client.emit('room_start');
    const start1 = await firstStart;
    expect(start1.players).toHaveLength(2);
    await waitFor(a.client, 'match_end');

    const nextStart = waitFor(a.client, 'match_start');
    a.client.emit('rematch_request');
    const start2 = await nextStart;
    expect(start2.matchId).not.toBe(start1.matchId);
    expect(start2.myPlayerId).toBe(a.payload.playerId);
    expect(start2.players).toHaveLength(2);
    a.client.close();
    await sleep(100);
  });

  test('a dropped player resumes the live match with the same player id', async () => {
    const { clients, starts } = await setupRoomMatch(port, ['resume-a', 'resume-b']);
    const [a, b] = clients;
    const matchId = starts[0].matchId;
    const playerId = a.payload.playerId;

    a.client.close();
    await sleep(120);

    const again = openClient(port, { idToken: makeIdToken('resume-a') });
    const resumePromise = waitFor(again, 'match_resume');
    const statePromise = waitFor(again, 'state');
    const resume = await resumePromise;
    expect(resume.matchId).toBe(matchId);
    expect(resume.myPlayerId).toBe(playerId);
    expect(resume.players).toHaveLength(2);
    const state = await statePromise;
    expect(Object.keys(state.players)).toEqual(expect.arrayContaining([playerId]));

    again.close();
    b.client.close();
    await sleep(150);
  });

  test('a guest with a resume token also rejoins the live match', async () => {
    const host = await connectGuest(port, 'GuestOne');
    const guest = await connectGuest(port, 'GuestTwo');
    expect(guest.payload.resumeToken).toBeTruthy();
    host.client.emit('create_room');
    const created = await waitFor(host.client, 'room_created');
    const joined = waitFor(host.client, 'lobby_update', (p) => p.count === 2);
    guest.client.emit('join_room', { code: created.code });
    await joined;
    const starts = [waitFor(host.client, 'match_start'), waitFor(guest.client, 'match_start')];
    host.client.emit('room_start');
    const [startHost, startGuest] = await Promise.all(starts);
    expect(startHost.matchId).toBe(startGuest.matchId);

    const guestPlayerId = guest.payload.playerId;
    guest.client.close();
    await sleep(120);

    const again = openClient(port, {
      guestName: 'GuestTwo',
      resumeToken: guest.payload.resumeToken,
    });
    const resume = await waitFor(again, 'match_resume');
    expect(resume.matchId).toBe(startGuest.matchId);
    expect(resume.myPlayerId).toBe(guestPlayerId);
    expect(resume.players).toHaveLength(2);

    again.close();
    host.client.close();
    await sleep(150);
  });

  test('presence reports online count, region and friends status', async () => {
    const alice = await connectGuest(port, 'Alice');
    const bob = await connectGuest(port, 'Bob');
    expect(alice.payload.online).toBeGreaterThanOrEqual(1);
    expect(alice.payload.region).toBe('test-region');

    const infoPromise = waitFor(alice.client, 'server_info');
    alice.client.emit('get_server_info');
    const info = await infoPromise;
    expect(info.online).toBeGreaterThanOrEqual(2);
    expect(typeof info.matches).toBe('number');
    expect(typeof info.rooms).toBe('number');
    expect(info.region).toBe('test-region');

    const statusPromise = waitFor(alice.client, 'friends_status');
    alice.client.emit('check_friends', { names: ['Alice', 'Bob', 'Nobody'] });
    expect((await statusPromise).online).toEqual(['Bob']);

    bob.client.close();
    await sleep(150);
    const after = waitFor(alice.client, 'friends_status');
    alice.client.emit('check_friends', { names: ['Bob'] });
    expect((await after).online).toEqual([]);

    alice.client.close();
    await sleep(100);
  });

  test('daily board keeps each player best score and lists the top rows', async () => {
    const base = `http://localhost:${port}`;
    const post = (body) => fetch(`${base}/daily/score`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    // The test Firebase stub acts as an in-memory RTDB.
    const empty = await (await fetch(`${base}/daily/board`)).json();
    expect(empty.available).toBe(true);
    expect(empty.rows).toEqual([]);
    expect(empty.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const first = await post({ score: 120, guestId: 'guest_aaaa11', name: '<b>Speedy</b>' });
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.updated).toBe(true);
    expect(firstBody.name).toBe('bSpeedyb'); // markup characters are stripped by the name cleaner

    // A lower score from the same guest keeps the old best.
    const lower = await (await post({ score: 40, guestId: 'guest_aaaa11', name: 'Speedy' })).json();
    expect(lower.updated).toBe(false);
    expect(lower.score).toBe(120);

    // The test Firebase stub has no admin auth app, so an account token is
    // refused cleanly (signed-in scores need the admin SDK in production).
    const account = await post({ score: 300, idToken: 'test-token', name: 'Runner' });
    expect(account.status).toBe(503);

    // Bad input is rejected.
    expect((await post({ score: -5, guestId: 'guest_aaaa11' })).status).toBe(400);
    expect((await post({ score: 99999999, guestId: 'guest_aaaa11' })).status).toBe(400);
    expect((await post({ score: 10, guestId: 'x' })).status).toBe(400);

    // A second guest gives the board two ordered rows.
    const second = await (await post({ score: 300, guestId: 'guest_bbbb22', name: 'Runner' })).json();
    expect(second.updated).toBe(true);

    const board = await (await fetch(`${base}/daily/board?limit=5`)).json();
    expect(board.rows.length).toBeGreaterThanOrEqual(2);
    expect(board.rows[0]).toMatchObject({ name: 'Runner', score: 300 });
    expect(board.rows.some((r) => r.name === 'bSpeedyb' && r.score === 120)).toBe(true);
    expect(board.rows.every((r, i, arr) => i === 0 || arr[i - 1].score >= r.score)).toBe(true);

    // One client cannot flood the board: submissions are rate limited per IP.
    let lastStatus = 0;
    for (let i = 0; i < 25; i++) {
      lastStatus = (await post({ score: -1, guestId: 'guest_aaaa11' })).status;
    }
    expect(lastStatus).toBe(429);
  });
});

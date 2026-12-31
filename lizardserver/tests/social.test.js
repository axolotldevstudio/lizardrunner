// Social multiplayer features: friend rooms (up to 4), rematch, quick chat,
// spectator links, reconnect, presence and the daily board endpoint.
process.env.NODE_ENV = 'test';
process.env.ALLOWED_ORIGINS = 'http://localhost:3000';
process.env.MATCH_MAX_DURATION_MS = '1000';
process.env.FRENZY_MAX_DURATION_MS = '500';
process.env.REMATCH_WAIT_MS = '4000';

const { io: Client } = require('socket.io-client');
const createServerInstance = require('../server');
const { getRtdb } = require('../firebase');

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

async function connectGuest(port, guestName, extra = {}) {
  const client = openClient(port, { guestName, ...extra });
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
    const bot = start.players.find((p) => String(p.id).startsWith('bot_'));
    expect(bot.profileId).toBeNull();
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

  test('player profiles can be found by name and opened for accounts and guests', async () => {
    const rtdb = getRtdb();
    await rtdb.ref('users/profile-alice').set({
      username: 'Alice',
      elo: 1240,
      rank: 'Platinum',
      rankedGames: 3,
      rankedWins: 2,
      rankedLosses: 1,
      lastRankedResultAt: 1700000000000,
    });
    await rtdb.ref('multiplayer/stats/profile-alice').set({
      username: 'Alice',
      matches: 5,
      wins: 4,
      losses: 1,
      totalKills: 7,
      top3Finishes: 5,
      bestPlacement: 1,
      bestScore: 410,
      lastMatch: 1700000000000,
    });

    const alice = await connectClient(port, 'profile-alice');
    expect(alice.payload.profileId).toBe('profile-alice');
    const guest = await connectGuest(port, 'GuestBuddy');
    expect(guest.payload.profileId).toMatch(/^g_[a-z0-9]{8,24}$/);

    // Search from the guest for the account by a partial name.
    const search = waitFor(guest.client, 'player_search_results');
    guest.client.emit('search_players', { query: 'ali', requestId: 's1' });
    const found = await search;
    expect(found.requestId).toBe('s1');
    expect(found.results).toContainEqual(expect.objectContaining({ id: 'profile-alice', name: 'Alice', kind: 'account', online: true }));
    // You never find yourself in search results.
    expect(found.results.some((r) => r.id === guest.payload.profileId)).toBe(false);

    // Open the account profile.
    const profilePromise = waitFor(guest.client, 'player_profile');
    guest.client.emit('get_profile', { profileId: 'profile-alice', requestId: 'p1' });
    const aliceProfile = await profilePromise;
    expect(aliceProfile.requestId).toBe('p1');
    expect(aliceProfile.profile).toMatchObject({
      id: 'profile-alice',
      name: 'Alice',
      kind: 'account',
      online: true,
      ranked: { elo: 1240, rank: 'Platinum', wins: 2, losses: 1, games: 3 },
      stats: { matches: 5, wins: 4, losses: 1, kills: 7, bestScore: 410, bestPlacement: 1 },
    });

    // Search from the account for the guest (online, guest profile).
    const guestSearch = waitFor(alice.client, 'player_search_results');
    alice.client.emit('search_players', { query: 'buddy' });
    const guestResults = await guestSearch;
    expect(guestResults.results).toContainEqual(expect.objectContaining({
      id: guest.payload.profileId,
      name: 'GuestBuddy',
      kind: 'guest',
      online: true,
    }));

    const guestProfilePromise = waitFor(alice.client, 'player_profile');
    alice.client.emit('get_profile', { profileId: guest.payload.profileId });
    const guestProfile = await guestProfilePromise;
    expect(guestProfile.profile).toMatchObject({
      id: guest.payload.profileId,
      name: 'GuestBuddy',
      kind: 'guest',
      online: true,
      ranked: null,
    });
    expect(guestProfile.profile.stats.matches).toBe(0);

    // A guest profile is remembered after the guest leaves.
    guest.client.close();
    await sleep(150);
    const offlineLookup = waitFor(alice.client, 'player_profile');
    alice.client.emit('get_profile', { profileId: guest.payload.profileId });
    const offlineGuest = await offlineLookup;
    expect(offlineGuest.profile).toMatchObject({
      id: guest.payload.profileId,
      name: 'GuestBuddy',
      kind: 'guest',
      online: false,
    });

    // Bad ids and unknown players fail cleanly.
    const bad = waitFor(alice.client, 'player_profile');
    alice.client.emit('get_profile', { profileId: '../../users/profile-alice' });
    expect((await bad).profile).toBeNull();
    const missing = waitFor(alice.client, 'player_profile');
    alice.client.emit('get_profile', { profileId: 'uid-nobody' });
    const missingRes = await missing;
    expect(missingRes.profile).toBeNull();
    expect(missingRes.error).toMatch(/not found/i);

    // Markup-only search returns no results and a hint.
    const badSearch = waitFor(alice.client, 'player_search_results');
    alice.client.emit('search_players', { query: '<>' });
    const badSearchRes = await badSearch;
    expect(badSearchRes.results).toEqual([]);
    expect(badSearchRes.error).toMatch(/name/i);

    // Search is rate limited so one client cannot flood the server.
    let lastSearch = null;
    for (let i = 0; i < 25; i++) {
      const res = waitFor(alice.client, 'player_search_results');
      alice.client.emit('search_players', { query: 'Alice', requestId: 'flood' + i });
      lastSearch = await res;
    }
    expect(lastSearch.error).toMatch(/too many/i);

    alice.client.close();
    await sleep(100);
  });

  test('guest profiles keep match stats that stay viewable after the match', async () => {
    const g1 = await connectGuest(port, 'Gina', { profileId: 'g_ginatest0001' });
    const g2 = await connectGuest(port, 'Gabe', { profileId: 'g_gabetest0002' });
    expect(g1.payload.profileId).toBe('g_ginatest0001');
    expect(g2.payload.profileId).toBe('g_gabetest0002');

    g1.client.emit('create_room');
    const created = await waitFor(g1.client, 'room_created');
    const full = waitFor(g1.client, 'lobby_update', (p) => p.count === 2);
    g2.client.emit('join_room', { code: created.code });
    await full;
    const starts = [waitFor(g1.client, 'match_start'), waitFor(g2.client, 'match_start')];
    g1.client.emit('room_start');
    const [start1, start2] = await Promise.all(starts);
    expect(start1.players.find((p) => p.id === g1.payload.playerId).profileId).toBe('g_ginatest0001');
    expect(start2.players.find((p) => p.id === g2.payload.playerId).profileId).toBe('g_gabetest0002');

    const [end1] = await Promise.all([waitFor(g1.client, 'match_end'), waitFor(g2.client, 'match_end')]);
    // Both humans appear in the result with their profile ids so the client
    // can offer profile buttons after the match.
    expect(end1.players.find((p) => p.id === g1.payload.playerId).profileId).toBe('g_ginatest0001');
    expect(end1.players.find((p) => p.id === g2.payload.playerId).profileId).toBe('g_gabetest0002');

    // Stats are written just after match_end; poll briefly until both show up.
    const viewer = await connectGuest(port, 'Viewer', { profileId: 'g_viewer000003' });
    let p1 = null;
    let p2 = null;
    for (let i = 0; i < 30 && (!p1 || !p2); i++) {
      await sleep(100);
      const r1 = waitFor(viewer.client, 'player_profile');
      viewer.client.emit('get_profile', { profileId: 'g_ginatest0001' });
      p1 = (await r1).profile;
      const r2 = waitFor(viewer.client, 'player_profile');
      viewer.client.emit('get_profile', { profileId: 'g_gabetest0002' });
      p2 = (await r2).profile;
      if (p1 && p2 && (p1.stats.matches < 1 || p2.stats.matches < 1)) {
        p1 = null;
        p2 = null;
      }
    }
    expect(p1).toBeTruthy();
    expect(p2).toBeTruthy();
    expect(p1.stats.matches).toBeGreaterThanOrEqual(1);
    expect(p2.stats.matches).toBeGreaterThanOrEqual(1);
    expect(p1.stats.wins + p1.stats.losses).toBeGreaterThanOrEqual(1);
    expect(p1.stats.bestScore).toBeGreaterThan(0);
    expect(p2.stats.bestScore).toBeGreaterThan(0);
    expect(p1.ranked).toBeNull();

    // After Gabe leaves, the profile is still there and marked offline.
    g2.client.close();
    await sleep(200);
    const offline = waitFor(viewer.client, 'player_profile');
    viewer.client.emit('get_profile', { profileId: 'g_gabetest0002' });
    const gabeOffline = await offline;
    expect(gabeOffline.profile).toMatchObject({ id: 'g_gabetest0002', name: 'Gabe', kind: 'guest', online: false });
    expect(gabeOffline.profile.stats.matches).toBeGreaterThanOrEqual(1);

    // And a later search by name finds the guest who already left.
    const search = waitFor(viewer.client, 'player_search_results');
    viewer.client.emit('search_players', { query: 'gab' });
    const found = await search;
    expect(found.results).toContainEqual(expect.objectContaining({
      id: 'g_gabetest0002',
      name: 'Gabe',
      kind: 'guest',
      online: false,
    }));

    [g1, g2, viewer].forEach((c) => c.client.close());
    await sleep(150);
  });

  test('account profiles show ranked data and real match stats after a game', async () => {
    const rtdb = getRtdb();
    await rtdb.ref('users/prof-acc-a').set({ username: 'AccAlice' });
    await rtdb.ref('users/prof-acc-b').set({ username: 'AccBob' });

    const { clients, starts } = await setupRoomMatch(port, ['prof-acc-a', 'prof-acc-b']);
    const [alice, bob] = clients;
    expect(starts[0].players.find((p) => p.id === alice.payload.playerId).profileId).toBe('prof-acc-a');
    await Promise.all([waitFor(alice.client, 'match_end'), waitFor(bob.client, 'match_end')]);

    // Stats are written just after match_end; poll briefly for both accounts.
    let pa = null;
    let pb = null;
    for (let i = 0; i < 30 && (!pa || !pb); i++) {
      await sleep(100);
      const r1 = waitFor(alice.client, 'player_profile');
      alice.client.emit('get_profile', { profileId: 'prof-acc-a' });
      pa = (await r1).profile;
      const r2 = waitFor(bob.client, 'player_profile');
      bob.client.emit('get_profile', { profileId: 'prof-acc-b' });
      pb = (await r2).profile;
      if (pa && pb && (pa.stats.matches < 1 || pb.stats.matches < 1)) {
        pa = null;
        pb = null;
      }
    }
    expect(pa).toBeTruthy();
    expect(pb).toBeTruthy();
    expect(pa).toMatchObject({ name: 'AccAlice', kind: 'account', online: true });
    expect(pb).toMatchObject({ name: 'AccBob', kind: 'account', online: true });
    expect(pa.ranked).toMatchObject({ elo: 1000, wins: 0, losses: 0, games: 0 });
    expect(pa.stats.matches).toBeGreaterThanOrEqual(1);
    expect(pb.stats.matches).toBeGreaterThanOrEqual(1);
    expect(pa.stats.bestScore).toBeGreaterThan(0);
    expect(pb.stats.bestScore).toBeGreaterThan(0);
    expect(pa.stats.wins + pa.stats.losses).toBeGreaterThanOrEqual(1);

    [alice, bob].forEach((c) => c.client.close());
    await sleep(150);
  });

  test('a guest profile cannot be renamed or claimed by another client', async () => {
    const victimKey = 'a'.repeat(48);
    const attackerKey = 'b'.repeat(48);
    const victim = await connectGuest(port, 'Victim', { profileId: 'g_victim000001', profileKey: victimKey });
    expect(victim.payload.profileId).toBe('g_victim000001');
    victim.client.close();
    await sleep(120);

    // The same browser reconnects with the same id and key: same profile.
    const again = await connectGuest(port, 'Victim', { profileId: 'g_victim000001', profileKey: victimKey });
    expect(again.payload.profileId).toBe('g_victim000001');

    // Another client presents the public id with a different key and name.
    const attacker = await connectGuest(port, 'Hacker', { profileId: 'g_victim000001', profileKey: attackerKey });
    expect(attacker.payload.profileId).not.toBe('g_victim000001');
    expect(attacker.payload.profileId).toMatch(/^g_[a-z0-9]{8,24}$/);

    const lookup = waitFor(again.client, 'player_profile');
    again.client.emit('get_profile', { profileId: 'g_victim000001' });
    const profile = (await lookup).profile;
    expect(profile.name).toBe('Victim');
    const serialized = JSON.stringify(profile);
    expect(serialized).not.toContain(victimKey);
    expect(serialized).not.toContain('keyHash');

    // Without the private key, a bound profile is not handed over either.
    const keyless = await connectGuest(port, 'NoKey', { profileId: 'g_victim000001' });
    expect(keyless.payload.profileId).not.toBe('g_victim000001');

    [again, attacker, keyless].forEach((c) => c.client.close());
    await sleep(150);
  });

  test('leaderboard and profiles show real names for old accounts', async () => {
    const rtdb = getRtdb();
    // Old ranked account: no username in users/{uid}, name only on its old
    // single-player leaderboard entry.
    await rtdb.ref('users/lb-legacy').set({ elo: 1100, rankedGames: 2, rankedWins: 2, rankedLosses: 0, lastRankedResultAt: 3 });
    await rtdb.ref('leaderboard/lb-legacy').set({ username: 'Legacy.Star', score: 321, uid: 'lb-legacy' });
    // Old match stats saved the generated placeholder as the username.
    await rtdb.ref('multiplayer/stats/lb-legacy').set({ username: 'Player_lb-leg', matches: 2 });
    // Another account name lives only in the username index.
    await rtdb.ref('usernames/indexchamp').set('lb-indexed');
    await rtdb.ref('users/lb-indexed').set({ elo: 1200, rankedGames: 3, rankedWins: 3, rankedLosses: 0, lastRankedResultAt: 2 });
    await rtdb.ref('users/lb-named').set({ username: 'NamedAce', elo: 1050, rankedGames: 1, rankedWins: 1, rankedLosses: 0, lastRankedResultAt: 1 });
    // Old records can hold an email where a username belongs. Use the valid
    // name from another field, and never show the email.
    await rtdb.ref('users/lb-email-name').set({ username: 'private@example.com', elo: 1150, rankedGames: 1, rankedWins: 1, rankedLosses: 0, lastRankedResultAt: 5 });
    await rtdb.ref('leaderboard/lb-email-name').set({ username: 'private@example.com', displayName: 'EmailTester', score: 222, uid: 'lb-email-name' });
    // An account whose only saved name is an email is left off the board.
    await rtdb.ref('users/lb-email-only').set({ username: 'private2@example.com', elo: 1400, rankedGames: 1, rankedWins: 1, rankedLosses: 0, lastRankedResultAt: 6 });
    // A leftover account with no name anywhere must not fill a board row with a
    // generated Player_xxxxxx placeholder.
    await rtdb.ref('users/lb-ghost').set({ elo: 1300, rankedGames: 5, rankedWins: 5, rankedLosses: 0, lastRankedResultAt: 4 });

    const res = await fetch(`http://localhost:${port}/leaderboard/multiplayer?limit=10`);
    expect(res.status).toBe(200);
    const rows = await res.json();
    expect(rows.find((r) => r.uid === 'lb-named')).toMatchObject({ username: 'NamedAce', elo: 1050 });
    expect(rows.find((r) => r.uid === 'lb-legacy')).toMatchObject({ username: 'Legacy.Star', elo: 1100 });
    expect(rows.find((r) => r.uid === 'lb-indexed')).toMatchObject({ username: 'indexchamp', elo: 1200 });
    expect(rows.find((r) => r.uid === 'lb-email-name')).toMatchObject({ username: 'EmailTester', elo: 1150 });
    expect(rows.some((r) => r.uid === 'lb-email-only')).toBe(false);
    expect(JSON.stringify(rows)).not.toContain('@');
    expect(rows.some((r) => r.uid === 'lb-ghost')).toBe(false);
    expect(rows.every((r) => !('needsName' in r))).toBe(true);
    expect(rows.every((r, i, arr) => i === 0 || arr[i - 1].elo >= r.elo)).toBe(true);

    // The same old account opens with its real name and can be found by it.
    const viewer = await connectGuest(port, 'NameViewer');
    const lookup = waitFor(viewer.client, 'player_profile');
    viewer.client.emit('get_profile', { profileId: 'lb-legacy' });
    const profile = (await lookup).profile;
    expect(profile).toMatchObject({ id: 'lb-legacy', name: 'Legacy.Star', kind: 'account' });

    const search = waitFor(viewer.client, 'player_search_results');
    viewer.client.emit('search_players', { query: 'legacy' });
    const found = await search;
    expect(found.results).toContainEqual(expect.objectContaining({ id: 'lb-legacy', name: 'Legacy.Star', kind: 'account' }));

    viewer.client.close();
    await sleep(120);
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

    // A guest cannot put an email address on the daily board.
    const emailGuest = await post({ score: 80, guestId: 'guest_email99', name: 'person@example.com' });
    expect(emailGuest.status).toBe(200);
    const emailBody = await emailGuest.json();
    expect(emailBody.name).toBe('Guest');
    const dailyBoard = await (await fetch(`${base}/daily/board?limit=5`)).json();
    expect(JSON.stringify(dailyBoard)).not.toContain('@');
    expect(dailyBoard.rows.some((r) => r.name === 'Guest' && r.score === 80)).toBe(true);

    // One client cannot flood the board: submissions are rate limited per IP.
    let lastStatus = 0;
    for (let i = 0; i < 25; i++) {
      lastStatus = (await post({ score: -1, guestId: 'guest_aaaa11' })).status;
    }
    expect(lastStatus).toBe(429);
  });
});

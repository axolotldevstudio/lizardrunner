// Guest play and Newgrounds access.
// The Newgrounds build has no account login, so players join as guests
// (casual only) from Newgrounds pages.
const { io: Client } = require('socket.io-client');
const http = require('http');
const createServerInstance = require('../server');

jest.setTimeout(60000);

function raceWithTimeout(promise, ms, message) {
  let timeoutHandle;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeoutHandle));
}

function connectGuest(port, auth = {}) {
  const client = Client(`http://localhost:${port}`, {
    transports: ['websocket'],
    auth,
    reconnection: false,
    forceNew: true,
  });
  const connected = raceWithTimeout(
    new Promise((resolve) => client.once('connected', resolve)),
    10000,
    'Guest connect timeout'
  );
  return { client, connected };
}

function getWithOrigin(port, requestPath, origin) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: requestPath, headers: origin ? { Origin: origin } : {} },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res));
      }
    );
    req.on('error', reject);
  });
}

describe('guest and Newgrounds access', () => {
  let server;
  let port;

  beforeAll(async () => {
    process.env.ALLOWED_ORIGINS = 'http://localhost:3000';
    process.env.NODE_ENV = 'test';
    server = createServerInstance(0);
    port = await server.start();
  });

  afterAll(async () => {
    if (server) {
      server.io.of('/').disconnectSockets(true);
      try {
        await server.close();
      } catch (e) {
        console.error('Error closing server:', e);
      }
    }
  });

  test('a guest gets a clean temporary name and no ranked profile', async () => {
    const { client, connected } = connectGuest(port, { guestName: 'Lizard<b>42</b>' });
    const payload = await connected;

    expect(payload.playerId).toBeTruthy();
    expect(payload.playerId).toBe(payload.firebaseUid); // guest id is the socket id
    expect(payload.username).toBe('Lizardb42b');

    const profile = raceWithTimeout(
      new Promise((resolve) => client.once('ranked_profile', resolve)),
      5000,
      'ranked_profile timeout'
    );
    client.emit('get_ranked_profile');
    expect((await profile).available).toBe(false);

    client.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  test('a guest asking for ranked is moved to the casual queue', async () => {
    const { client, connected } = connectGuest(port, { guestName: 'Lizard1234' });
    await connected;

    const rankedRedirect = raceWithTimeout(
      new Promise((resolve) => client.once('ranked_requires_login', () => resolve(true))),
      5000,
      'ranked_requires_login timeout'
    );
    const waiting = raceWithTimeout(
      new Promise((resolve) => client.once('waiting', () => resolve(true))),
      5000,
      'waiting timeout'
    );

    client.emit('find_match', { mode: 'ranked' });

    expect(await rankedRedirect).toBe(true);
    expect(await waiting).toBe(true);

    client.emit('cancel_find');
    client.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });

  test('a lone guest gets a casual match with a bot', async () => {
    const { client, connected } = connectGuest(port, { guestName: 'Lizard5678' });
    await connected;

    const matchStart = raceWithTimeout(
      new Promise((resolve) => client.once('match_start', resolve)),
      10000,
      'match_start timeout'
    );

    client.emit('find_match', { mode: 'casual' });
    const start = await matchStart;

    expect(start.matchId).toBeTruthy();
    expect(Array.isArray(start.players)).toBe(true);
    expect(start.players.length).toBeGreaterThanOrEqual(2);

    client.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });

  test('CORS allows Newgrounds pages and blocks other sites', async () => {
    for (const origin of ['https://uploads.ungrounded.net', 'https://www.newgrounds.com']) {
      const res = await getWithOrigin(port, '/health', origin);
      expect(res.statusCode).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBe(origin);
    }

    for (const origin of ['https://evil.example', 'http://uploads.ungrounded.net', 'https://newgrounds.com.evil.example']) {
      const res = await getWithOrigin(port, '/health', origin);
      expect(res.statusCode).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
  });
});

process.env.NODE_ENV = 'test';

// Minimal in-memory RTDB + admin stub so name resolution can be tested without
// Firebase credentials.
const mockState = {};
let mockAdmin = null;

function mockResolvePath(path) {
  const parts = String(path || '').split('/').filter(Boolean);
  let cursor = mockState;
  for (const part of parts) {
    if (cursor == null || typeof cursor !== 'object' || !(part in cursor)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

function mockSetPath(path, value) {
  const parts = String(path || '').split('/').filter(Boolean);
  let cursor = mockState;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cursor[parts[i]] || typeof cursor[parts[i]] !== 'object') cursor[parts[i]] = {};
    cursor = cursor[parts[i]];
  }
  cursor[parts[parts.length - 1]] = value;
}

function mockSnapshot(value) {
  return {
    val: () => (value === undefined ? null : value),
    exists: () => value !== undefined && value !== null,
    forEach: (action) => {
      if (!value || typeof value !== 'object' || typeof action !== 'function') return false;
      for (const key of Object.keys(value)) {
        const child = mockSnapshot(value[key]);
        child.key = key;
        if (action(child) === true) return true;
      }
      return false;
    },
  };
}

const mockRtdb = {
  ref(path) {
    const normalized = String(path || '');
    const api = {
      async once() {
        return mockSnapshot(mockResolvePath(normalized));
      },
      async set(value) {
        mockSetPath(normalized, value);
        return mockSnapshot(value);
      },
      async transaction(updateFn) {
        const current = mockResolvePath(normalized);
        const next = updateFn(current);
        if (next !== undefined) {
          mockSetPath(normalized, next);
          return { committed: true, snapshot: mockSnapshot(next) };
        }
        return { committed: false, snapshot: mockSnapshot(current) };
      },
      orderByChild() {
        return api;
      },
      limitToLast() {
        return api;
      },
    };
    return api;
  },
};

jest.mock('../firebase', () => ({
  getRtdb: () => mockRtdb,
  getAdmin: () => mockAdmin,
  getDb: () => null,
  initFirebase: () => {},
  isFirebaseReady: () => true,
  admin: {},
}));

const names = require('../names');
const Player = require('../player');
const Match = require('../game');
const Lobby = require('../lobby');
const stats = require('../stats');
const { createProfileService } = require('../profiles');
const clientNames = require('../../publicNames');

function resetState() {
  Object.keys(mockState).forEach((key) => delete mockState[key]);
  mockAdmin = null;
  names.clearNameCache();
}

describe('public username safety', () => {
  beforeEach(resetState);

  test('client name rules reject emails and keep normal names', () => {
    expect(clientNames.cleanAccountUsername('user@example.com')).toBeNull();
    expect(clientNames.cleanAccountUsername('mail@example.com ')).toBeNull();
    expect(clientNames.cleanAccountUsername('Lizard_7')).toBe('Lizard_7');
    expect(clientNames.cleanAccountUsername('A')).toBeNull();
    expect(clientNames.sanitizePublicName('user@example.com')).toBeNull();
    expect(clientNames.sanitizePublicName('Legacy.Star')).toBe('Legacy.Star');
    expect(clientNames.sanitizePublicName('<b>Lizard</b>')).toBe('bLizardb');
    expect(clientNames.displayName('user@example.com')).toBe('Player');
    expect(clientNames.displayName('', 'Guest')).toBe('Guest');
    expect(clientNames.containsEmail('person@example.com')).toBe(true);
    expect(clientNames.containsEmail('Runner')).toBe(false);
  });

  test('server sanitizer rejects emails and plain fallback names are safe', () => {
    expect(names.sanitizeUsername('me@example.com')).toBeNull();
    expect(names.sanitizeUsername('me ＠ example.com')).toBeNull();
    expect(names.sanitizeUsername('Legacy.Star')).toBe('Legacy.Star');
    expect(names.fallbackUsername('a@b.com')).toBe('Player_abcom');
    expect(names.fallbackUsername('lb-legacy')).toBe('Player_lb-leg');
    expect(names.fallbackUsername('a@b.com')).not.toContain('@');
  });

  test('resolver skips email fields and uses a real username or display name', async () => {
    mockState.users = {
      'u-1': { username: 'alice@example.com', displayName: 'alice@example.com' },
      'u-2': { username: 'bob@example.com' },
    };
    mockState.multiplayer = {
      stats: {
        'u-1': { username: 'RealAce' },
      },
    };
    expect(await names.resolvePublicUsername('u-1')).toBe('RealAce');

    mockState.leaderboard = {
      'u-2': { username: 'bob@example.com', displayName: 'BobDisplay' },
    };
    expect(await names.resolvePublicUsername('u-2')).toBe('BobDisplay');
  });

  test('resolver ignores Auth displayName emails and rejects email fallbacks', async () => {
    mockAdmin = {
      auth: () => ({
        getUser: async () => ({ displayName: 'carol@example.com' }),
      }),
    };
    mockState.users = { 'u-3': { username: 'carol@example.com' } };
    expect(await names.resolvePublicUsername('u-3')).toBeNull();
    expect(await names.resolvePublicUsername('u-3', 'also@example.com')).toBeNull();
    expect(await names.resolvePublicUsername('u-3', 'SafeCaller')).toBe('SafeCaller');
  });

  test('player state, match state and lobby payload never show an email', () => {
    const player = new Player('acct-1', { id: 'sock-1', join() {}, emit() {}, leave() {} }, 'runner@example.com');
    expect(player.displayName).toBeNull();
    expect(player.getPublicState().username).toBe(player.fallbackUsername);
    expect(player.getPublicState().username).not.toContain('@');

    const io = { to: () => ({ emit() {}, volatile: { emit() {} } }) };
    const match = new Match(io, [player], () => {});
    expect(match.buildState().players[player.id].username).toBe(player.fallbackUsername);
    match.stop?.();

    const lobby = new Lobby({}, () => {});
    lobby.players = [player];
    const payload = lobby.getUpdatePayload();
    expect(payload.players[0].username).toBe('Player');
    expect(JSON.stringify(payload)).not.toContain('@');
    lobby.stop?.();
  });

  test('stats update replaces an old email username and ignores email inputs', async () => {
    mockState.multiplayer = {
      stats: {
        'uid-old': { username: 'old@example.com', matches: 1, wins: 0, losses: 1 },
      },
    };
    await stats.updatePlayerStats('uid-old', 1, true, 2, 'FreshName', 20);
    expect(mockState.multiplayer.stats['uid-old'].username).toBe('FreshName');
    expect(mockState.multiplayer.stats['uid-old'].matches).toBe(2);

    await stats.updatePlayerStats('uid-new', 2, false, 0, 'bad@example.com', 5);
    const saved = mockState.multiplayer.stats['uid-new'].username;
    expect(saved).toMatch(/^Player_/);
    expect(saved).not.toContain('@');
  });

  test('profiles pick a valid legacy display name and refuse emails', async () => {
    mockState.users = {
      'prof-mail': { username: 'hidden@example.com', username2: 'x' },
    };
    mockState.leaderboard = {
      'prof-mail': { username: 'hidden@example.com', displayName: 'LegacyDisplay' },
    };
    const profiles = createProfileService({ getRtdb: () => mockRtdb, getOnlinePlayers: () => [] });
    const results = await profiles.search('LegacyDisplay');
    const match = results.find((r) => r.id === 'prof-mail');
    expect(match).toMatchObject({ id: 'prof-mail', name: 'LegacyDisplay', kind: 'account' });
    expect(JSON.stringify(results)).not.toContain('@');
    const profile = await profiles.get('prof-mail');
    expect(profile.name).toBe('LegacyDisplay');
    expect(JSON.stringify(profile)).not.toContain('@');
  });

  test('guest profiles with an email name fall back to Player', async () => {
    const profiles = createProfileService({ getRtdb: () => null, getOnlinePlayers: () => [] });
    await profiles.registerGuest('g_12345678', 'guest@example.com');
    const profile = await profiles.get('g_12345678');
    expect(profile.name).toBe('Player');
    expect(JSON.stringify(profile)).not.toContain('@');
  });

  test('single-player score and leaderboard routes never return an email', async () => {
    mockAdmin = { auth: () => ({ verifyIdToken: async () => ({ uid: 'sp-user' }) }) };
    mockState.users = { 'sp-user': { username: 'signed@example.com' } };
    mockState.leaderboard = {
      'sp-user': { username: 'old@example.com', score: 500, uid: 'sp-user' },
      'sp-email-name': { username: 'secret@example.com', displayName: 'LegacyAce', score: 456, uid: 'sp-email-name' },
      'sp-email-only': { username: 'secret2@example.com', score: 401, uid: 'sp-email-only' },
    };
    const createServerInstance = require('../server');
    const server = createServerInstance(0);
    const port = await server.start();
    try {
      const base = `http://127.0.0.1:${port}`;
      const lower = await fetch(`${base}/score/singleplayer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ score: 50, idToken: 'token', uid: 'sp-user', username: 'typed@example.com' }),
      });
      expect(lower.status).toBe(200);
      const lowerBody = await lower.json();
      expect(lowerBody.updated).toBe(false);
      expect(lowerBody.username).not.toContain('@');

      const higher = await fetch(`${base}/score/singleplayer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ score: 600, idToken: 'token', uid: 'sp-user', username: 'typed@example.com' }),
      });
      expect(higher.status).toBe(200);
      const higherBody = await higher.json();
      expect(higherBody.updated).toBe(true);
      expect(higherBody.username).toBe('Player');
      expect(JSON.stringify(higherBody)).not.toContain('@');

      const rows = await (await fetch(`${base}/leaderboard/singleplayer?limit=20`)).json();
      expect(JSON.stringify(rows)).not.toContain('@');
      expect(rows.find((r) => r.uid === 'sp-email-name')).toMatchObject({ username: 'LegacyAce' });
      expect(rows.find((r) => r.uid === 'sp-email-only').username).toMatch(/^Player_/);
      expect(rows.find((r) => r.uid === 'sp-user').username).toBe('Player');
    } finally {
      await server.close();
    }
  });
});

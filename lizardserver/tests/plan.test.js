const Match = require('../game');
const Player = require('../player');
const { getAuthErrorMessage, isValidEmail } = require('../../authMessages');

function makeIo() {
  return { to: jest.fn(() => ({ emit: jest.fn() })) };
}

describe('night plan fixes', () => {
  test('multiplayer score grows at 10 points per second, like solo', () => {
    const player = new Player('uid-score', { id: 'socket-score' });
    const match = new Match(makeIo(), [player]);
    const before = player.score;
    for (let i = 0; i < 100; i++) match.updateScores(); // 100 ticks * 80 ms = 8 s
    expect(player.score - before).toBeCloseTo(80, 5);
  });

  test('a dead player earns no more score', () => {
    const player = new Player('uid-dead', { id: 'socket-dead' });
    const match = new Match(makeIo(), [player]);
    player.alive = false;
    const before = player.score;
    match.updateScores();
    expect(player.score).toBe(before);
  });

  test('state payloads include jumpActive for the jump animation', () => {
    const a = new Player('uid-jump-a', { id: 'socket-jump-a' });
    const b = new Player('uid-jump-b', { id: 'socket-jump-b' });
    const match = new Match(makeIo(), [a, b]);
    a.jumpActive = 7;
    let sent = null;
    match.broadcast = (event, payload) => { sent = payload; };
    match.broadcastState();
    expect(sent.players[a.id].jumpActive).toBe(7);
    expect(sent.players[b.id].jumpActive).toBe(0);
  });

  test('a fresh obstacle blocks its lane for other spawns', () => {
    const a = new Player('uid-lane-a', { id: 'socket-lane-a' });
    const match = new Match(makeIo(), [a]);
    match.frame = 500;
    match.obstacles = [{ id: 1, type: 'rat', lane: 0, spawnTick: match.frame }];
    const originalRandom = Math.random;
    Math.random = () => 0.0; // picks lane 0 and passes the spawn chance roll
    try {
      match.maybeSpawnObstacle();
      match.frame += 5;
      match.maybeSpawnObstacle();
    } finally {
      Math.random = originalRandom;
    }
    const laneZero = match.obstacles.filter((o) => o.lane === 0);
    expect(laneZero.length).toBe(1);
  });
});

describe('match cleanup', () => {
  test('endMatch calls onFinished exactly once and stops the loop', () => {
    const io = makeIo();
    const a = new Player('uid-end-a', { id: 'socket-end-a', leave: jest.fn() });
    const b = new Player('uid-end-b', { id: 'socket-end-b', leave: jest.fn() });
    const onFinished = jest.fn();
    const match = new Match(io, [a, b], onFinished);
    match.interval = setInterval(() => {}, 1000);
    match.endMatch([a.id]);
    match.endMatch([a.id]);
    expect(onFinished).toHaveBeenCalledTimes(1);
    expect(onFinished).toHaveBeenCalledWith(match);
    expect(match.interval).toBeNull();
    expect(a.match).toBeNull();
    expect(b.match).toBeNull();
  });
});

describe('plain auth messages', () => {
  test('maps common Firebase codes to short text', () => {
    expect(getAuthErrorMessage({ code: 'auth/invalid-email' })).toMatch(/email address/i);
    expect(getAuthErrorMessage({ code: 'auth/wrong-password' })).toBe('Email or password is wrong.');
    expect(getAuthErrorMessage({ code: 'auth/invalid-credential' })).toBe('Email or password is wrong.');
    expect(getAuthErrorMessage({ code: 'auth/email-already-in-use' })).toMatch(/already has an account/i);
    expect(getAuthErrorMessage({ code: 'auth/weak-password' })).toMatch(/6 characters/i);
    expect(getAuthErrorMessage({ code: 'auth/too-many-requests' })).toMatch(/Wait a minute/i);
    expect(getAuthErrorMessage({ code: 'auth/network-request-failed' })).toMatch(/No network/i);
  });

  test('never shows raw Firebase text', () => {
    const raw = { code: 'auth/some-new-code', message: 'Firebase: Error (auth/some-new-code).' };
    const text = getAuthErrorMessage(raw);
    expect(text).not.toMatch(/Firebase:/);
    expect(text).toBe('Something went wrong. Try again.');
    expect(getAuthErrorMessage(null)).toBe('Something went wrong. Try again.');
  });

  test('keeps our own messages', () => {
    expect(getAuthErrorMessage(new Error('Username already taken — pick another')))
      .toBe('Username already taken — pick another');
  });

  test('checks email format', () => {
    expect(isValidEmail('player@example.com')).toBe(true);
    expect(isValidEmail('bad')).toBe(false);
    expect(isValidEmail('a@b')).toBe(false);
    expect(isValidEmail('a @b.com')).toBe(false);
    expect(isValidEmail('')).toBe(false);
  });
});

const Match = require('../game');
const Player = require('../player');
const Lobby = require('../lobby');
const Matchmaking = require('../matchmaking');
const { MAX_PREDATOR_DELAY, OBSTACLE_TRAVEL_TICKS, ATTACK_RANGE } = require('../constants');

function makeIo() {
  return { to: jest.fn(() => ({ emit: jest.fn() })) };
}

function makeMatch() {
  const io = makeIo();
  const playerA = new Player('uid-fix-a', { id: 'socket-fix-a' });
  const playerB = new Player('uid-fix-b', { id: 'socket-fix-b' });
  const match = new Match(io, [playerA, playerB]);
  playerA.resetForMatch();
  playerB.resetForMatch();
  match.zones = [];
  match.obstacles = [];
  return { io, match, playerA, playerB };
}

describe('combat and dodge fixes', () => {
  test('flick predator needs lane range, takes time to arrive and burrow dodges it', () => {
    const { match, playerA, playerB } = makeMatch();
    match.frame = 100;
    playerA.lane = 0;
    playerB.lane = 3;

    match.applyFlick(playerA);
    expect(playerB.predatorQueue.length).toBe(0); // too far away now

    playerB.lane = 1; // one lane away: allowed
    match.applyFlick(playerA);
    expect(playerB.predatorQueue.length).toBe(1);
    expect(playerB.predatorQueue[0].arriveFrame).toBe(100 + MAX_PREDATOR_DELAY);

    // Still on its way: no kill yet.
    match.resolvePredators();
    expect(playerB.alive).toBe(true);

    // Arrives while the target is burrowed: dodged.
    match.frame = 100 + MAX_PREDATOR_DELAY;
    playerB.inBurrow = true;
    match.resolvePredators();
    expect(playerB.alive).toBe(true);
    expect(playerB.predatorQueue.length).toBe(0);

    // Arrives in the open: caught.
    match.applyFlick(playerA);
    match.frame += MAX_PREDATOR_DELAY;
    playerB.inBurrow = false;
    match.resolvePredators();
    expect(playerB.alive).toBe(false);
    expect(playerB.deathReason).toBe('Caught by opponent predator');
    expect(playerA.kills).toBe(1);
  });

  test('jump protects for a short window only', () => {
    const { match, playerA, playerB } = makeMatch();
    match.frame = 50;
    playerB.lane = 1;
    match.applyFlick(playerA);
    playerB.jumpActive = 5;
    match.frame += MAX_PREDATOR_DELAY;
    match.resolvePredators();
    expect(playerB.alive).toBe(true); // dodged mid-jump

    match.applyFlick(playerA);
    playerB.jumpActive = 0;
    match.frame += MAX_PREDATOR_DELAY;
    match.resolvePredators();
    expect(playerB.alive).toBe(false);
  });

  test('attack respects range and is dodged by burrow or jump', () => {
    const { match, playerA, playerB } = makeMatch();
    playerA.lane = 0;

    playerB.lane = ATTACK_RANGE + 2;
    match.applyAttack(playerA);
    expect(playerB.alive).toBe(true);

    playerB.lane = 1;
    playerB.inBurrow = true;
    match.applyAttack(playerA);
    expect(playerB.alive).toBe(true);

    playerB.inBurrow = false;
    playerB.jumpActive = 3;
    match.applyAttack(playerA);
    expect(playerB.alive).toBe(true);

    playerB.jumpActive = 0;
    match.applyAttack(playerA);
    expect(playerB.alive).toBe(false);
    expect(playerB.deathReason).toBe('Hit by attack');
  });

  test('push skips a burrowed target', () => {
    const { match, playerA, playerB } = makeMatch();
    playerA.lane = 1;
    playerB.lane = 2;
    playerB.inBurrow = true;
    match.applyPush(playerA);
    expect(playerB.lane).toBe(2);

    playerB.inBurrow = false;
    const originalRandom = Math.random;
    Math.random = () => 0.1;
    match.applyPush(playerA);
    Math.random = originalRandom;
    expect(playerB.lane).toBe(1);
  });

  test('jumping dodges hazards, standing still does not', () => {
    const { match, playerA, playerB } = makeMatch();
    playerB.lane = 2;
    match.frame = OBSTACLE_TRAVEL_TICKS + 10;

    match.obstacles = [{ id: 1, type: 'rat', lane: 2, spawnTick: 0 }];
    playerB.jumpActive = 4;
    match.updateObstacles();
    expect(playerB.alive).toBe(true);

    match.obstacles = [{ id: 2, type: 'rat', lane: 2, spawnTick: 0 }];
    match.frame += 1;
    playerB.jumpActive = 0;
    match.updateObstacles();
    expect(playerB.alive).toBe(false);
  });
});

describe('username safety', () => {
  test('sanitizeUsername strips HTML and caps length', () => {
    const { sanitizeUsername } = require('../stats');
    expect(sanitizeUsername('<img src=x onerror=alert(1)>Evil')).toBe('img srcx onerroralert1Evil'.slice(0, 20));
    expect(sanitizeUsername('lucas.sanford.nz')).toBe('lucas.sanford.nz');
    expect(sanitizeUsername('a'.repeat(50)).length).toBe(20);
    expect(sanitizeUsername('me@example.com')).toBe(null);
    expect(sanitizeUsername('  ')).toBe(null);
  });
});

describe('matchmaking fixes', () => {
  test('a third player gets their own lobby while another lobby counts down', () => {
    const io = { to: jest.fn(() => ({ emit: jest.fn() })) };
    const matchmaking = new Matchmaking(io, () => {});
    const mk = (id) => ({ id, lobby: null, match: null, socket: { emit: jest.fn() }, preferredMatchMode: 'casual' });
    const a = mk('a');
    const b = mk('b');
    const c = mk('c');

    matchmaking.joinQueue(a, 'casual');
    matchmaking.joinQueue(b, 'casual');
    expect(b.lobby.status).toBe('starting');

    matchmaking.joinQueue(c, 'casual');
    expect(c.lobby).toBeTruthy();
    expect(c.lobby).not.toBe(b.lobby);
    expect(c.lobby.players).toEqual([c]);

    // Clean up timers/lobbies.
    matchmaking.lobbies.forEach((lobby) => lobby.cancelCountdown?.());
    matchmaking.lobbies.clear();
  });

  test('ranked lobby waits when the Elo spread is too wide', () => {
    const io = { to: jest.fn(() => ({ emit: jest.fn() })) };
    const lobby = new Lobby(io, () => {}, 'ranked');
    const mk = (id, elo) => ({
      id, elo, lobby: null, match: null,
      preferredMatchMode: 'ranked',
      socket: { emit: jest.fn() }
    });
    lobby.addPlayer(mk('hi', 1900));
    lobby.addPlayer(mk('lo', 900));

    expect(lobby.status).toBe('waiting');
    expect(lobby.countdownTimer).toBeNull();
    expect(lobby.rankedCheckTimer).toBeTruthy();

    lobby.stopRankedTimer();
  });

  test('ranked lobby accepts a wide Elo gap after the max wait', () => {
    const io = { to: jest.fn(() => ({ emit: jest.fn() })) };
    const lobby = new Lobby(io, () => {}, 'ranked');
    lobby.createdAt = Date.now() - 31000;
    const mk = (id, elo) => ({
      id, elo, lobby: null, match: null,
      preferredMatchMode: 'ranked',
      socket: { emit: jest.fn() }
    });
    lobby.addPlayer(mk('hi', 1900));
    lobby.addPlayer(mk('lo', 900));

    expect(lobby.status).toBe('starting');
    expect(lobby.countdownTimer).toBeTruthy();

    lobby.cancelCountdown();
  });

  test('ranked lobby starts when the Elo spread is small', () => {
    const io = { to: jest.fn(() => ({ emit: jest.fn() })) };
    const lobby = new Lobby(io, () => {}, 'ranked');
    const mk = (id, elo) => ({
      id, elo, lobby: null, match: null,
      preferredMatchMode: 'ranked',
      socket: { emit: jest.fn() }
    });
    lobby.addPlayer(mk('p1', 1000));
    lobby.addPlayer(mk('p2', 1050));

    expect(lobby.status).toBe('starting');
    expect(lobby.countdownTimer).toBeTruthy();

    lobby.cancelCountdown();
  });
});

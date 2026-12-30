const Match = require('../game');
const Player = require('../player');
const Lobby = require('../lobby');
const Matchmaking = require('../matchmaking');
const { Bot } = require('../bot');
const { OBSTACLE_TRAVEL_TICKS } = require('../constants');

function makeIo() {
  return { to: jest.fn(() => ({ emit: jest.fn() })) };
}

function makeHuman(uid) {
  const socket = { id: `socket-${uid}`, emit: jest.fn(), join: jest.fn(), leave: jest.fn(), connected: true };
  return new Player(uid, socket, 'Human');
}

function makeBotMatch(bot) {
  const io = makeIo();
  const human = makeHuman('uid-bot-test');
  const match = new Match(io, [human, bot]);
  match.zones = [];
  match.obstacles = [];
  return { match, human, bot };
}

function fixedRng(value) {
  return () => value;
}

describe('server bots', () => {
  test('bots are flagged, have names, and never carry a firebase uid', () => {
    const bot = Bot.create(fixedRng(0.1));
    expect(bot.isBot).toBe(true);
    expect(bot.isGuest).toBe(true);
    expect(bot.firebaseUid).toBeNull();
    expect(typeof bot.displayName).toBe('string');
    expect(bot.displayName.length).toBeGreaterThan(2);
  });

  test('a bot steps out of the lane when a hazard is about to arrive', () => {
    const bot = new Bot('Tester', 'hard', fixedRng(0));
    const { match } = makeBotMatch(bot);
    bot.lane = 1;
    match.frame = 100;
    match.obstacles.push({ id: 1, type: 'rat', lane: 1, spawnTick: 100 - (OBSTACLE_TRAVEL_TICKS - 5) });

    match.updateBots();
    expect(bot.lane).not.toBe(1);

    match.frame = 100 - (OBSTACLE_TRAVEL_TICKS - 5) + OBSTACLE_TRAVEL_TICKS;
    match.updateObstacles();
    expect(bot.alive).toBe(true);
  });

  test('a boxed-in bot jumps, then survives the hazard', () => {
    const bot = new Bot('Tester', 'hard', fixedRng(0));
    const { match } = makeBotMatch(bot);
    bot.lane = 0;
    match.frame = 200;
    const spawnTick = 200 - (OBSTACLE_TRAVEL_TICKS - 10);
    // Every other lane has a hazard arriving this tick, and the bot's own
    // lane has one 10 ticks away, so no lane is safe to step into.
    const nowTick = 200 - OBSTACLE_TRAVEL_TICKS;
    match.obstacles.push({ id: 1, type: 'rat', lane: 0, spawnTick });
    match.obstacles.push({ id: 2, type: 'rat', lane: 1, spawnTick: nowTick });
    match.obstacles.push({ id: 3, type: 'rat', lane: 2, spawnTick: nowTick });
    match.obstacles.push({ id: 4, type: 'rat', lane: 3, spawnTick: nowTick });

    match.updateBots();
    expect(bot.lane).toBe(0);
    expect(bot.jumpActive).toBeGreaterThan(0);

    match.frame = spawnTick + OBSTACLE_TRAVEL_TICKS;
    match.updateObstacles();
    expect(bot.alive).toBe(true);
  });

  test('a cold bot moves toward the warmer lane', () => {
    const bot = new Bot('Tester', 'normal', fixedRng(0));
    const { match } = makeBotMatch(bot);
    bot.lane = 1;
    bot.temp = 11; // below the safe range
    // Lanes 2 and 3 are in a hot sun zone; lanes 0 and 1 are neutral.
    match.zones.push({ id: 1, type: 'sun', x: 0, w: 500, yTop: 200, yBot: 400, heatRate: 0.075 });

    match.updateBots();
    expect(bot.lane).toBe(2);
  });

  test('a bot uses burst when it is too cold', () => {
    const bot = new Bot('Tester', 'normal', fixedRng(0));
    const { match } = makeBotMatch(bot);
    bot.lane = 1;
    bot.temp = 10;
    const before = bot.temp;
    match.updateBots();
    expect(bot.burstCooldown).toBeGreaterThan(0);
    expect(bot.temp).toBeGreaterThan(before);
  });

  test('a casual lobby fills a lonely player with a bot after the wait', async () => {
    const lobby = new Lobby(makeIo(), jest.fn(), 'casual');
    const human = makeHuman('uid-lonely');
    lobby.addPlayer(human);
    expect(lobby.players.length).toBe(1);
    expect(lobby.players[0].isBot).toBeFalsy();

    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(lobby.players.length).toBe(2);
    expect(lobby.players.some((p) => p.isBot)).toBe(true);
    expect(lobby.status).toBe('starting');

    lobby.cancelCountdown();
  });

  test('leaving the queue removes the bots with the last human', async () => {
    const matchmaking = new Matchmaking(makeIo(), jest.fn());
    const human = makeHuman('uid-leaver');
    matchmaking.joinQueue(human, 'casual');
    const lobby = human.lobby;

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(lobby.players.some((p) => p.isBot)).toBe(true);

    matchmaking.leaveQueue(human);
    expect(lobby.players.length).toBe(0);
    expect(matchmaking.lobbies.size).toBe(0);
  });

  test('ranked lobbies never fill with bots', async () => {
    const lobby = new Lobby(makeIo(), jest.fn(), 'ranked');
    const human = makeHuman('uid-ranked');
    human.preferredMatchMode = 'ranked';
    lobby.addPlayer(human);

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(lobby.players.length).toBe(1);
    expect(lobby.players.some((p) => p.isBot)).toBe(false);
    lobby.cancelCountdown();
  });

  test('skill levels react differently to the same hazard roll', () => {
    // rng 0.6: easy (dodgeChance 0.45) misses it, hard (0.97) dodges it.
    for (const [skill, shouldDodge] of [['easy', false], ['hard', true]]) {
      const bot = new Bot('Tester', skill, fixedRng(0.6));
      const { match } = makeBotMatch(bot);
      bot.lane = 1;
      match.frame = 100;
      match.obstacles.push({ id: 1, type: 'rat', lane: 1, spawnTick: 100 - (OBSTACLE_TRAVEL_TICKS - 5) });
      match.updateBots();
      expect(bot.lane !== 1).toBe(shouldDodge);
    }
  });

  test('queue counts ignore bots', async () => {
    const matchmaking = new Matchmaking(makeIo(), jest.fn());
    const human = makeHuman('uid-counter');
    matchmaking.joinQueue(human, 'casual');
    const lobby = human.lobby;
    // Fill directly so we do not depend on timers here.
    lobby.players.push(Bot.create(fixedRng(0.3)));
    const snapshot = matchmaking.getQueueSnapshot();
    expect(snapshot.casual).toBe(1);
    expect(snapshot.totalWaiting).toBe(1);
    matchmaking.leaveQueue(human);
  });
});

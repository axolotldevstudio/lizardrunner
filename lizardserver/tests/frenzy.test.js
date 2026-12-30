const Match = require('../game');
const Player = require('../player');
const {
  MATCH_MAX_DURATION_MS,
  FRENZY_MAX_DURATION_MS,
  OBSTACLE_TRAVEL_TICKS,
  TEMP_START
} = require('../constants');

function makeIo() {
  return { to: jest.fn(() => ({ emit: jest.fn() })) };
}

function makeMatch(onFinished = jest.fn()) {
  const io = makeIo();
  const a = new Player('uid-fz-a', { id: 'socket-fz-a', leave: jest.fn() });
  const b = new Player('uid-fz-b', { id: 'socket-fz-b', leave: jest.fn() });
  const match = new Match(io, [a, b], onFinished);
  match.zones = [];
  match.obstacles = [];
  match.zoneSpawnCooldown = 100000;
  return { match, a, b, onFinished };
}

describe('frenzy overtime', () => {
  test('a new match starts in normal time, not frenzy', () => {
    const { match } = makeMatch();
    const clock = match.getClockState();
    expect(clock.frenzy).toBe(false);
    expect(clock.timeLeftMs).toBeGreaterThan(0);
    expect(clock.timeLeftMs).toBeLessThanOrEqual(MATCH_MAX_DURATION_MS);
    expect(clock.frenzyLeftMs).toBe(0);
  });

  test('when the match clock runs out the match enters frenzy instead of ending', () => {
    const { match, onFinished } = makeMatch();
    const events = [];
    match.broadcast = (event, payload) => events.push([event, payload]);
    match.startedAt = Date.now() - MATCH_MAX_DURATION_MS - 1;
    match.tick();
    match.tick();
    expect(match.frenzy).toBe(true);
    expect(onFinished).not.toHaveBeenCalled();
    expect(match.finished).toBe(false);

    const start = events.find(([event]) => event === 'frenzy_start');
    expect(start).toBeTruthy();
    expect(start[1].durationMs).toBe(FRENZY_MAX_DURATION_MS);

    const state = events.find(([event]) => event === 'state');
    expect(state).toBeTruthy();
    expect(state[1].frenzy).toBe(true);
    expect(state[1].frenzyLeftMs).toBeGreaterThan(0);
    expect(Array.isArray(state[1].zones)).toBe(true);
  });

  test('normal-time states carry the clock and zones for the HUD', () => {
    const { match } = makeMatch();
    const events = [];
    match.broadcast = (event, payload) => events.push([event, payload]);
    match.tick();
    match.tick();
    const state = events.find(([event]) => event === 'state');
    expect(state[1].frenzy).toBe(false);
    expect(state[1].timeLeftMs).toBeGreaterThan(0);
    expect(state[1].frenzyLeftMs).toBe(0);
    expect(state[1].zones).toEqual([]);
  });

  test('the frenzy clock ends the match with a frenzyTimeout reason', () => {
    const { match, onFinished } = makeMatch();
    const events = [];
    match.broadcast = (event, payload) => events.push([event, payload]);
    match.frenzy = true;
    match.frenzyStartedAt = Date.now() - FRENZY_MAX_DURATION_MS - 1;
    match.tick();
    expect(onFinished).toHaveBeenCalledTimes(1);
    expect(match.finished).toBe(true);
    const end = events.find(([event]) => event === 'match_end');
    expect(end).toBeTruthy();
    expect(end[1].reason).toBe('frenzyTimeout');
    expect(end[1].frenzy).toBe(true);
    // Both players were alive, so both win the overtime.
    expect(end[1].winnerIds.sort()).toEqual([match.players[0].id, match.players[1].id].sort());
  });

  test('frenzy spawns faster obstacles and doubles the score rate', () => {
    const { match, a } = makeMatch();
    match.frame = 500;
    match.frenzy = true;
    match.frenzyStartedAt = Date.now();
    const originalRandom = Math.random;
    Math.random = () => 0.0;
    try {
      match.maybeSpawnObstacle();
    } finally {
      Math.random = originalRandom;
    }
    expect(match.obstacles.length).toBe(1);
    expect(match.obstacles[0].travelTicks).toBeLessThan(OBSTACLE_TRAVEL_TICKS);
    expect(match.obstacles[0].travelTicks).toBeGreaterThan(0);

    a.score = 0;
    match.updateScores();
    expect(a.score).toBeCloseTo(1.6, 5); // 80 ms tick * 10 points/s * 2
  });

  test('normal obstacles keep the normal travel time', () => {
    const { match } = makeMatch();
    match.frame = 500;
    const originalRandom = Math.random;
    Math.random = () => 0.0;
    try {
      match.maybeSpawnObstacle();
    } finally {
      Math.random = originalRandom;
    }
    expect(match.obstacles.length).toBe(1);
    expect(match.obstacles[0].travelTicks).toBe(OBSTACLE_TRAVEL_TICKS);
  });

  test('a thermal zone only warms the lizard while it passes over it', () => {
    const { match, a } = makeMatch();
    a.lane = 0;

    // Zone still far on the right: no heat yet.
    match.zones = [{ id: 1, type: 'sun', x: 820, w: 120, yTop: 0, yBot: 100, heatRate: 0.055 }];
    a.temp = TEMP_START;
    match.tick();
    expect(a.temp).toBeLessThanOrEqual(TEMP_START + 0.01);

    // Zone over the lizard's track point (x = 100): warms lane 0.
    match.zones = [{ id: 2, type: 'sun', x: 50, w: 100, yTop: 0, yBot: 100, heatRate: 0.055 }];
    a.temp = TEMP_START;
    match.tick();
    expect(a.temp).toBeGreaterThan(TEMP_START + 0.03);
  });

  test('two overlapping zones in the lane add their heat', () => {
    const { match, a } = makeMatch();
    a.lane = 1;
    a.temp = TEMP_START;
    match.zones = [
      { id: 1, type: 'sun', x: 60, w: 100, yTop: 100, yBot: 200, heatRate: 0.055 },
      { id: 2, type: 'dappled', x: 80, w: 100, yTop: 100, yBot: 200, heatRate: 0.018 }
    ];
    match.tick();
    expect(a.temp).toBeGreaterThan(TEMP_START + 0.07); // 0.055 + 0.018 + drift
  });
});

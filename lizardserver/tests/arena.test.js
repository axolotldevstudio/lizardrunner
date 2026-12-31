const Match = require('../game');
const Player = require('../player');
const {
  OBSTACLE_TRAVEL_TICKS,
  OBSTACLE_EXIT_PROGRESS,
  TRACK_SCROLL_PX_PER_TICK,
  OBSTACLE_SPAWN_BASE,
  OBSTACLE_SPAWN_RAMP,
  ZONE_COOLDOWN_MIN_TICKS,
  ZONE_COOLDOWN_MAX_TICKS,
  FRENZY_OBSTACLE_SPAWN_BASE,
  FRENZY_OBSTACLE_SPAWN_RAMP,
  FRENZY_ZONE_COOLDOWN_MIN_TICKS,
  FRENZY_ZONE_COOLDOWN_MAX_TICKS,
  FRENZY_ZONE_HEAT_MULTIPLIER,
} = require('../constants');

function makeIo() {
  return { to: jest.fn(() => ({ emit: jest.fn() })) };
}

function makeMatch() {
  const a = new Player('uid-arena-a', { id: 'socket-arena-a' });
  const b = new Player('uid-arena-b', { id: 'socket-arena-b' });
  b.lane = 0;
  const match = new Match(makeIo(), [a, b]);
  match.zones = [];
  match.obstacles = [];
  match.zoneSpawnCooldown = 100000;
  return { match, a, b };
}

describe('multiplayer arena pacing', () => {
  test('hazards pass the lizard, keep going, and leave at the left edge', () => {
    const { match, a } = makeMatch();
    a.lane = 3;
    match.obstacles = [{ id: 1, type: 'rat', lane: 1, spawnTick: 0, travelTicks: OBSTACLE_TRAVEL_TICKS }];

    // At progress 1.0 the rat is at the lizard's x. It stays in the state and
    // reports progress above 1 so clients can draw it past the player.
    match.frame = OBSTACLE_TRAVEL_TICKS;
    match.updateObstacles();
    expect(match.obstacles.length).toBe(1);
    expect(match.getPublicObstacles()[0].progress).toBeCloseTo(1, 5);

    match.frame = Math.round(OBSTACLE_TRAVEL_TICKS * 1.1);
    match.updateObstacles();
    expect(match.obstacles.length).toBe(1);
    expect(match.getPublicObstacles()[0].progress).toBeGreaterThan(1);

    match.frame = Math.round(OBSTACLE_TRAVEL_TICKS * OBSTACLE_EXIT_PROGRESS);
    match.updateObstacles();
    expect(match.obstacles.length).toBe(0);
  });

  test('a hazard pays out only once while it is in the exit stretch', () => {
    const { match, a } = makeMatch();
    a.lane = 1;
    a.shieldHits = 1;
    match.obstacles = [{ id: 1, type: 'rat', lane: 1, spawnTick: 0, travelTicks: OBSTACLE_TRAVEL_TICKS }];

    for (let frame = OBSTACLE_TRAVEL_TICKS; frame < OBSTACLE_TRAVEL_TICKS * OBSTACLE_EXIT_PROGRESS; frame++) {
      match.frame = frame;
      match.updateObstacles();
    }

    expect(a.alive).toBe(true);
    expect(a.shieldHits).toBe(0); // one shield hit used, not one per tick
  });

  test('thermal zones scroll at the same speed as hazards', () => {
    const { match } = makeMatch();
    match.zones = [{ id: 1, type: 'sun', x: 820, w: 120, yTop: 0, yBot: 100, heatRate: 0.36 }];

    match.updateZones();

    // 12 base px per 80 ms tick = 150 px/sec on the 800px track.
    expect(TRACK_SCROLL_PX_PER_TICK).toBeCloseTo(12, 5);
    expect(match.zones[0].x).toBeCloseTo(820 - TRACK_SCROLL_PX_PER_TICK, 5);
  });

  test('spawned zones carry solo-level heat per second', () => {
    const { match } = makeMatch();
    match.zoneSpawnCooldown = 0;
    const rolls = [0, 0, 0.45, 0]; // lane 0, one more lane, type index 2 = sun, cooldown roll
    const originalRandom = Math.random;
    Math.random = () => (rolls.length ? rolls.shift() : 0);
    try {
      match.maybeSpawnZone();
    } finally {
      Math.random = originalRandom;
    }
    expect(match.zones.length).toBe(1);
    expect(match.zones[0].type).toBe('sun');
    // Solo sun adds 0.075 per frame = 4.5 per second; one 80 ms tick = 0.36.
    expect(match.zones[0].heatRate).toBeCloseTo(0.36, 5);
  });

  test('Frenzy stays denser and hotter than late normal play', () => {
    const lateNormal = OBSTACLE_SPAWN_BASE + OBSTACLE_SPAWN_RAMP;
    expect(FRENZY_OBSTACLE_SPAWN_BASE).toBeGreaterThanOrEqual(lateNormal);
    expect(FRENZY_OBSTACLE_SPAWN_BASE + FRENZY_OBSTACLE_SPAWN_RAMP).toBeGreaterThan(lateNormal);
    // Frenzy zones arrive faster on average than normal zones.
    const normalZoneAvg = (ZONE_COOLDOWN_MIN_TICKS + ZONE_COOLDOWN_MAX_TICKS) / 2;
    const frenzyZoneAvg = (FRENZY_ZONE_COOLDOWN_MIN_TICKS + FRENZY_ZONE_COOLDOWN_MAX_TICKS) / 2;
    expect(frenzyZoneAvg).toBeLessThan(normalZoneAvg);
    expect(FRENZY_ZONE_COOLDOWN_MIN_TICKS).toBeLessThan(ZONE_COOLDOWN_MIN_TICKS);
    expect(FRENZY_ZONE_COOLDOWN_MAX_TICKS).toBeLessThan(ZONE_COOLDOWN_MAX_TICKS);
    expect(FRENZY_ZONE_HEAT_MULTIPLIER).toBeGreaterThan(1);
  });
});

const Player = require('./player');
const { submitMatchResults } = require('./stats');
const { applyRankedMatchResult } = require('./elo');
const {
  TICK_MS,
  LANE_COUNT,
  TEMP_MIN,
  TEMP_MAX,
  TEMP_SAFE_LO,
  TEMP_SAFE_HI,
  TEMP_START,
  MATCH_MAX_DURATION_MS,
  FRENZY_MAX_DURATION_MS,
  FRENZY_SCORE_MULTIPLIER,
  FRENZY_ZONE_COOLDOWN_MIN_TICKS,
  FRENZY_ZONE_COOLDOWN_MAX_TICKS,
  FRENZY_ZONE_HEAT_MULTIPLIER,
  FRENZY_ZONE_MAX_CONCURRENT,
  FRENZY_OBSTACLE_TRAVEL_MULTIPLIER,
  FRENZY_OBSTACLE_SPAWN_BASE,
  FRENZY_OBSTACLE_SPAWN_RAMP,
  ATTACK_RANGE,
  MAX_ATTACK_COOLDOWN,
  MAX_PREDATOR_DELAY,
  OBSTACLE_TRAVEL_TICKS,
  OBSTACLE_WARMUP_TICKS,
  OBSTACLE_MAX_CONCURRENT,
  OBSTACLE_CAT_UNLOCK_TICKS,
  OBSTACLE_SPAWN_BASE,
  OBSTACLE_SPAWN_RAMP,
  OBSTACLE_SPAWN_RAMP_TICKS,
  OBSTACLE_LANE_BUSY_AGE,
  ZONE_COOLDOWN_MIN_TICKS,
  ZONE_COOLDOWN_MAX_TICKS,
  TRACK_PLAYER_X,
  OBSTACLE_SPAWN_X,
  OBSTACLE_EXIT_PROGRESS,
  TRACK_SCROLL_PX_PER_TICK
} = require('./constants');

// ── Thermal zone tuning ─────────────────────────────────────────────
// Thermal zones use the same strength per second as solo play, scaled to one
// server tick (solo per-frame rates: sun 0.075, dappled 0.022, shade -0.028,
// deepshade -0.055 at 60 fps).
const ZONE_HEAT_PER_TICK = {
  sun: 0.075 * 60 * (TICK_MS / 1000),
  dappled: 0.022 * 60 * (TICK_MS / 1000),
  shade: -0.028 * 60 * (TICK_MS / 1000),
  deepshade: -0.055 * 60 * (TICK_MS / 1000)
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

class Match {
  constructor(io, players, onFinished = () => {}, options = {}) {
    this.io = io;
    this.players = players;
    this.mode = options.mode || 'casual';
    this.frame = 0;
    this.startedAt = Date.now();
    this.interval = null;
    this.id = `match_${Math.random().toString(36).slice(2, 10)}`;
    this.state = 'waiting';
    this.tickRate = 1000 / TICK_MS;
    this.broadcastFrequency = Math.max(2, Math.round(120 / TICK_MS));
    this.mapSeed = Math.floor(Math.random() * 1e9);
    this.onFinished = onFinished;
    this.finished = false;

    // ── Frenzy overtime (starts when the normal match clock hits zero) ──
    this.frenzy = false;
    this.frenzyStartedAt = null;

    // ── Environment hazards (server-authoritative "rats/stoats/cats") ──
    // Obstacles are modeled in time, not pixels: each has a spawn tick and
    // a fixed travel duration. Progress (0..1.2: 1 = at the lizard, 1.2 = off
    // the left edge) is computed on demand so clients of any resolution can
    // render it consistently.
    this.obstacles = [];
    this.nextObstacleId = 1;

    // ── Thermal zones (hot / cold) mirror the single-player gameplay loop ──
    this.zones = [];
    this.nextZoneId = 1;
    this.zoneSpawnCooldown = 0;

    this.players.forEach((player) => {
      player.match = this;
      player.matchMode = this.mode;
      player.resetForMatch();
    });
  }

  start() {
    this.state = 'running';
    const startedAt = Date.now();
    this.startedAt = startedAt;
    this.players.forEach((player) => {
      player.matchStartTime = startedAt;
    });
    const payload = {
      matchId: this.id,
      state: this.state,
      startedAt: this.startedAt,
      tickRate: this.tickRate,
      mapSeed: this.mapSeed,
      durationMs: MATCH_MAX_DURATION_MS,
      frenzyDurationMs: FRENZY_MAX_DURATION_MS,
      players: this.players.map((player) => player.getPublicState())
    };
    this.players.forEach((player) => {
      if (player.socket) {
        player.socket.join(this.id);
        player.socket.emit('match_start', {
          ...payload,
          myPlayerId: player.id
        });
      }
    });
    this.interval = setInterval(() => this.tick(), TICK_MS);
  }

  broadcast(event, payload) {
    this.io.to(this.id).emit(event, payload);
  }

  getPublicObstacles() {
    return this.obstacles.map((o) => ({
      id: o.id,
      type: o.type,
      lane: o.lane,
      progress: (this.frame - o.spawnTick) / (o.travelTicks || OBSTACLE_TRAVEL_TICKS)
    }));
  }

  // Match clock for the client HUD: normal time left, then frenzy time left.
  getClockState() {
    const now = Date.now();
    if (!this.frenzy) {
      return {
        frenzy: false,
        timeLeftMs: Math.max(0, MATCH_MAX_DURATION_MS - (now - this.startedAt)),
        frenzyLeftMs: 0
      };
    }
    return {
      frenzy: true,
      timeLeftMs: 0,
      frenzyLeftMs: Math.max(0, FRENZY_MAX_DURATION_MS - (now - this.frenzyStartedAt))
    };
  }

  getObstacleTravelTicks() {
    // Frenzy hazards move faster: less travel time than normal.
    return this.frenzy
      ? Math.max(20, Math.round(OBSTACLE_TRAVEL_TICKS * FRENZY_OBSTACLE_TRAVEL_MULTIPLIER))
      : OBSTACLE_TRAVEL_TICKS;
  }

  startFrenzy() {
    if (this.frenzy || this.finished) return;
    this.frenzy = true;
    this.frenzyStartedAt = Date.now();
    console.log(`[GAME] Frenzy overtime started for match ${this.id}`);
    this.broadcast('frenzy_start', {
      matchId: this.id,
      durationMs: FRENZY_MAX_DURATION_MS
    });
  }

  getPublicZones() {
    return this.zones.map((z) => ({
      id: z.id,
      type: z.type,
      x: z.x,
      w: z.w,
      yTop: z.yTop,
      yBot: z.yBot,
      heatRate: z.heatRate
    }));
  }

  sendStateToPlayer(player) {
    player.socket?.emit('state', {
      frame: this.frame,
      ...this.getClockState(),
      players: this.players.reduce((acc, p) => {
        acc[p.id] = {
          id: p.id,
          lane: p.lane,
          alive: p.alive,
          temp: Number(p.temp.toFixed(1)),
          score: Number(p.score.toFixed(1)),
          inBurrow: p.inBurrow,
          jumpTimer: p.jumpTimer || 0,
          jumpActive: p.jumpActive || 0,
          shieldHits: p.shieldHits || 0,
          energy: Number(p.energy.toFixed(1)),
          sprinting: !!p.sprinting,
          pushCooldown: p.pushCooldown || 0,
          username: p.displayName || `Player_${String(p.id).slice(0,6)}`
        };
        return acc;
      }, {}),
      obstacles: this.getPublicObstacles(),
      zones: this.getPublicZones()
    });
  }

  handleInput(firebaseUid, input) {
    const player = this.players.find((p) => p.firebaseUid === firebaseUid || p.id === firebaseUid);
    if (!player || player.state !== 'alive') return;
    // Keep input logging behind a debug flag to avoid expensive console churn in hot paths.
    if (process.env.DEBUG === 'true' || process.env.NODE_ENV === 'development') {
      console.log(`[MATCH:${this.id}] handleInput from ${player.id}:`, input);
    }
    const action = player.applyInput(input);
    if (action === 'attack') {
      this.applyAttack(player);
    } else if (action === 'flick_predator') {
      this.applyFlick(player);
    } else if (action === 'push') {
      this.applyPush(player);
    }
  }

  applyPush(attacker) {
    if (!attacker.alive) return;
    const target = this.players.find((player) => player !== attacker && player.alive);
    if (!target) return;
    if (target.inBurrow) return; // burrowing dodges pushes
    const laneDelta = Math.abs(target.lane - attacker.lane);
    if (laneDelta > 1) return;

    const direction = Math.random() < 0.5 ? -1 : 1;
    const candidateLane = target.lane + direction;
    if (candidateLane < 0 || candidateLane >= LANE_COUNT) return;
    target.lane = candidateLane;
    this.io.to(this.id).emit('push_result', {
      attackerId: attacker.id,
      targetId: target.id,
      targetLane: target.lane
    });
  }

  applyAttack(attacker) {
    if (!attacker.alive) return;
    const target = this.players.find((player) =>
      player !== attacker &&
      player.alive &&
      !player.inBurrow &&        // burrowing dodges attacks
      !(player.jumpActive > 0) && // jumping dodges attacks
      Math.abs(player.lane - attacker.lane) <= ATTACK_RANGE
    );
    if (!target) return;

    target.alive = false;
    target.state = 'dead';
    target.deathReason = 'Hit by attack';
    attacker.kills = (attacker.kills || 0) + 1;
    this.io.to(this.id).emit('attack_hit', {
      attackerId: attacker.id,
      targetId: target.id,
      lane: target.lane
    });
  }

  applyFlick(attacker) {
    const target = this.players.find((player) =>
      player !== attacker &&
      player.alive &&
      Math.abs(player.lane - attacker.lane) <= ATTACK_RANGE
    );
    if (!target) return;
    // The predator takes MAX_PREDATOR_DELAY ticks to arrive, so the target
    // gets a real window to dodge by burrowing or jumping.
    target.predatorQueue.push({
      from: attacker.id,
      timestamp: Date.now(),
      arriveFrame: this.frame + MAX_PREDATOR_DELAY
    });
    this.io.to(this.id).emit('predator_incoming', {
      targetId: target.id,
      fromId: attacker.id,
      lane: target.lane,
      arriveInMs: MAX_PREDATOR_DELAY * TICK_MS
    });
  }

  // ── Thermal zones (hot / cold) ─────────────────────────────────────
  maybeSpawnZone() {
    if (this.zoneSpawnCooldown > 0) {
      this.zoneSpawnCooldown -= 1;
      return;
    }
    // Cap Frenzy zones so they never cover every lane for long.
    if (this.frenzy && this.zones.length >= FRENZY_ZONE_MAX_CONCURRENT) return;

    const laneA = Math.floor(Math.random() * LANE_COUNT);
    const laneB = Math.min(laneA + Math.floor(Math.random() * 2) + 1, LANE_COUNT - 1);
    const types = ['shade', 'shade', 'sun', 'dappled', 'deepshade'];
    const type = types[Math.floor(Math.random() * types.length)];
    const baseRates = ZONE_HEAT_PER_TICK;
    // Frenzy zones hit harder and arrive more often.
    const mult = this.frenzy ? FRENZY_ZONE_HEAT_MULTIPLIER : 1;
    const rates = {
      sun: baseRates.sun * mult,
      dappled: baseRates.dappled * mult,
      shade: baseRates.shade * mult,
      deepshade: baseRates.deepshade * mult
    };

    this.zones.push({
      id: this.nextZoneId++,
      type,
      x: OBSTACLE_SPAWN_X,
      w: Math.floor(Math.random() * 140) + 110,
      yTop: laneA * 100,
      yBot: (laneB + 1) * 100,
      heatRate: rates[type]
    });

    this.zoneSpawnCooldown = this.frenzy
      ? Math.floor(Math.random() * (FRENZY_ZONE_COOLDOWN_MAX_TICKS - FRENZY_ZONE_COOLDOWN_MIN_TICKS + 1)) + FRENZY_ZONE_COOLDOWN_MIN_TICKS
      : Math.floor(Math.random() * (ZONE_COOLDOWN_MAX_TICKS - ZONE_COOLDOWN_MIN_TICKS + 1)) + ZONE_COOLDOWN_MIN_TICKS;
  }

  updateZones() {
    // Zones scroll at the same base speed as hazards (150 px/sec on an 800px
    // track), so heat patches cross the lanes as fast as they do in solo.
    const moving = TRACK_SCROLL_PX_PER_TICK;
    this.zones = this.zones.filter((zone) => {
      zone.x -= moving;
      return zone.x + zone.w > -20;
    });
  }

  // ── Environment hazards ─────────────────────────────────────────────
  maybeSpawnObstacle() {
    if (this.frame < OBSTACLE_WARMUP_TICKS) return;
    const maxConcurrent = this.frenzy ? Math.max(OBSTACLE_MAX_CONCURRENT, 10) : OBSTACLE_MAX_CONCURRENT;
    if (this.obstacles.length >= maxConcurrent) return;

    let spawnChance;
    let types;
    if (this.frenzy) {
      // Frenzy: hazards come fast and get even denser as overtime runs on.
      const t = clamp((Date.now() - (this.frenzyStartedAt || Date.now())) / FRENZY_MAX_DURATION_MS, 0, 1);
      spawnChance = FRENZY_OBSTACLE_SPAWN_BASE + t * FRENZY_OBSTACLE_SPAWN_RAMP;
      types = ['rat', 'stoat', 'cat', 'cat'];
    } else {
      // Spawn probability ramps up faster than before, closer to the solo
      // curve: about 0.7 hazards/sec early and about 1.4/sec late (the live
      // hazard cap and lane spacing keep the real top rate near that).
      const rampTicks = OBSTACLE_SPAWN_RAMP_TICKS;
      const t = clamp((this.frame - OBSTACLE_WARMUP_TICKS) / rampTicks, 0, 1);
      spawnChance = OBSTACLE_SPAWN_BASE + t * OBSTACLE_SPAWN_RAMP;
      types = this.frame > OBSTACLE_CAT_UNLOCK_TICKS ? ['rat', 'rat', 'rat', 'rat', 'stoat', 'cat'] : ['rat', 'rat', 'rat', 'rat', 'stoat'];
    }

    if (Math.random() >= spawnChance) return;

    // Pick a lane with no fresh hazard, so dense waves spread across lanes
    // instead of failing on a busy lane. A lane is free once its last hazard
    // is 45% of the way to the lizard.
    const freeLanes = [];
    for (let lane = 0; lane < LANE_COUNT; lane++) {
      const busy = this.obstacles.some((o) => o.lane === lane &&
        (this.frame - o.spawnTick) / (o.travelTicks || OBSTACLE_TRAVEL_TICKS) < OBSTACLE_LANE_BUSY_AGE);
      if (!busy) freeLanes.push(lane);
    }
    if (!freeLanes.length) return;
    const lane = freeLanes[Math.floor(Math.random() * freeLanes.length)];

    const type = types[Math.floor(Math.random() * types.length)];

    this.obstacles.push({
      id: this.nextObstacleId++,
      type,
      lane,
      spawnTick: this.frame,
      travelTicks: this.getObstacleTravelTicks()
    });
  }

  updateObstacles() {
    const remaining = [];
    for (const o of this.obstacles) {
      const travelTicks = o.travelTicks || OBSTACLE_TRAVEL_TICKS;
      const progress = (this.frame - o.spawnTick) / travelTicks;
      // A hazard reaches the lizard at progress 1.0. Resolve it once, then
      // keep it moving to the left edge (progress 1.2) so it runs off screen.
      if (progress >= 1 && !o.resolved) {
        o.resolved = true;
        this.players.forEach((player) => {
          if (!player.alive || player.state !== 'alive') return;
          if (player.lane !== o.lane) return;
          if (player.inBurrow) return; // burrowing dodges ground hazards
          if (player.jumpActive > 0) return; // jumping dodges ground hazards

          if (player.shieldHits > 0) {
            player.shieldHits -= 1;
          } else {
            player.alive = false;
            player.state = 'dead';
            const labels = { rat: 'A rat', stoat: 'A stoat', cat: 'A cat' };
            player.deathReason = `${labels[o.type] || 'Something'} got you`;
          }
        });
      }
      if (progress < OBSTACLE_EXIT_PROGRESS) remaining.push(o);
    }
    this.obstacles = remaining;
  }

  tick() {
    this.frame += 1;
    const alivePlayers = this.players.filter((player) => player.alive);
    const now = Date.now();
    if (!this.frenzy && now - this.startedAt >= MATCH_MAX_DURATION_MS) {
      // Time is up: do not end the match. Start Frenzy overtime instead.
      this.startFrenzy();
    }
    if (this.frenzy && now - this.frenzyStartedAt >= FRENZY_MAX_DURATION_MS) {
      this.endMatch(alivePlayers.map((player) => player.id), 'frenzyTimeout');
      return;
    }

    this.maybeSpawnZone();
    this.updateZones();
    this.updateBots();
    alivePlayers.forEach((player) => {
      let zoneHeat = 0;
      for (const z of this.zones) {
        if (!z) continue;
        // A zone only changes temperature while it passes over the lizard.
        // The lizard runs at x = TRACK_PLAYER_X on the 800px-wide track.
        if (z.x > TRACK_PLAYER_X || z.x + z.w < TRACK_PLAYER_X) continue;
        const zoneLaneMin = Math.floor(z.yTop / 100);
        const zoneLaneMax = Math.floor((z.yBot - 1) / 100);
        if (player.lane >= zoneLaneMin && player.lane <= zoneLaneMax) {
          zoneHeat += z.heatRate || 0;
        }
      }
      if (zoneHeat !== 0) {
        player.temp += zoneHeat;
      }
      player.tick();
    });

    this.maybeSpawnObstacle();
    this.updateObstacles();
    this.resolveAttacks();
    this.resolvePredators();
    this.updateScores();
    if (this.frame % this.broadcastFrequency === 0) {
      this.broadcastState();
    }
    this.checkGameEnd();
  }

  // Let bots feed inputs into the normal input pipeline every tick.
  updateBots() {
    for (const player of this.players) {
      if (!player.isBot || !player.alive) continue;
      try {
        player.act(this);
      } catch (err) {
        console.warn('[GAME] Bot error:', err && err.message ? err.message : err);
      }
    }
  }

  resolveAttacks() {
    // Attack actions are resolved immediately at the time of input.
  }

  resolvePredators() {
    this.players.forEach((player) => {
      if (!player.alive) return;
      const incoming = player.predatorQueue[0];
      if (!incoming) return;
      if (this.frame < (incoming.arriveFrame || 0)) return; // still on its way
      player.predatorQueue.shift();
      if (player.inBurrow || player.jumpActive > 0) {
        this.io.to(this.id).emit('predator_dodged', { targetId: player.id, fromId: incoming.from });
        return;
      }
      player.alive = false;
      player.state = 'dead';
      player.deathReason = 'Caught by opponent predator';
      const attacker = this.players.find((p) => p.id === incoming.from);
      if (attacker) {
        attacker.kills = (attacker.kills || 0) + 1;
      }
    });
  }

  updateScores() {
    const mult = this.frenzy ? FRENZY_SCORE_MULTIPLIER : 1;
    this.players.forEach((player) => {
      if (!player.alive) return;
      // 10 points per second, the same rate as single-player runs.
      // Frenzy overtime doubles it.
      player.score += TICK_MS / 1000 * 10 * mult;
    });
  }

  broadcastState() {
    const state = {
      frame: this.frame,
      ...this.getClockState(),
      players: this.players.reduce((acc, player) => {
        acc[player.id] = {
          id: player.id,
          lane: player.lane,
          alive: player.alive,
          temp: Number(player.temp.toFixed(1)),
          score: Number(player.score.toFixed(1)),
          inBurrow: player.inBurrow,
          jumpTimer: player.jumpTimer || 0,
          jumpActive: player.jumpActive || 0,
          shieldHits: player.shieldHits || 0,
          energy: Number(player.energy.toFixed(1)),
          sprinting: !!player.sprinting,
          pushCooldown: player.pushCooldown || 0,
          username: player.displayName || `Player_${String(player.id).slice(0,6)}`
        };
        return acc;
      }, {}),
      obstacles: this.getPublicObstacles(),
      zones: this.getPublicZones()
    };
    this.broadcast('state', state);
  }

  checkGameEnd() {
    const alive = this.players.filter((player) => player.alive);
    if (alive.length <= 1) {
      this.endMatch(alive.map((player) => player.id));
    }
  }

  async endMatch(winnerIds, endReason = 'lastAlive') {
    // A match can reach its end from several places in the same tick (time
    // limit, last player alive, disconnect timer). Finish it only once.
    if (this.finished) return;
    this.finished = true;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    const resultPayload = {
      winnerIds,
      reason: endReason,
      frenzy: !!this.frenzy,
      players: this.players.map((player) => player.getPublicState()),
      mode: this.mode,
      matchId: this.id,
    };
    this.broadcast('match_end', resultPayload);
    
    // Submit results to Firebase (server-authoritative)
    submitMatchResults(this.id, this.players, winnerIds, this.startedAt).catch(err => {
      console.error('[GAME] Failed to submit match results:', err);
    });

    if (this.mode === 'ranked') {
      const rankedPlayers = this.players.map((player) => ({
        id: player.id,
        uid: player.firebaseUid,
        firebaseUid: player.firebaseUid,
      }));
      const store = {
        read: async (path) => {
          const { getRtdb } = require('./firebase');
          const rtdb = getRtdb();
          if (!rtdb) {
            throw new Error('Realtime Database not initialized for ranked ELO processing');
          }
          const snap = await rtdb.ref(path).once('value');
          return snap.val();
        },
        write: async (path, value) => {
          const { getRtdb } = require('./firebase');
          const rtdb = getRtdb();
          if (!rtdb) {
            throw new Error('Realtime Database not initialized for ranked ELO processing');
          }
          await rtdb.ref(path).set(value);
        },
        transaction: async (path, updateFn) => {
          const { getRtdb } = require('./firebase');
          const rtdb = getRtdb();
          if (!rtdb) {
            throw new Error('Realtime Database not initialized for ranked ELO processing');
          }
          return new Promise((resolve, reject) => {
            rtdb.ref(path).transaction((current) => {
              try {
                return updateFn(current);
              } catch (e) {
                return;
              }
            }, (err, committed, snapshot) => {
              if (err) return reject(err);
              resolve({ committed, val: snapshot && snapshot.val ? snapshot.val() : null });
            });
          });
        },
      };
      console.log(`[GAME] Applying ranked ELO for match ${this.id} mode=${this.mode}`);
      try {
        const result = await applyRankedMatchResult(store, this.id, rankedPlayers, winnerIds, { mode: 'ranked' });
        if (result && result.applied) {
          console.log(`[GAME] Ranked ELO applied for match ${this.id}`, result.updates || []);
          this.broadcast('ranked_result', {
            matchId: this.id,
            mode: 'ranked',
            updates: result.updates,
          });
        } else {
          console.log(`[GAME] applyRankedMatchResult returned:`, result && result.reason ? result.reason : result);
        }
      } catch (err) {
        console.error('[GAME] Failed to apply ranked ELO result:', err);
      }
    }

    this.players.forEach((player) => {
      player.match = null;
      player.socket?.leave?.(this.id);
      player.resetForMatch();
    });

    // Let the server remove this match from its active list so finished
    // matches do not stay in memory forever.
    try {
      if (typeof this.onFinished === 'function') this.onFinished(this);
    } catch (err) {
      console.error('[GAME] onFinished callback failed:', err);
    }
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }
}

module.exports = Match;
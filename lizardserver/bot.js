// bot.js — server-side bots that fill casual lobbies when no other human is waiting.
// Bots are real Player objects (no socket) that feed inputs into the match loop.
const Player = require('./player');
const {
  LANE_COUNT,
  TEMP_SAFE_LO,
  TEMP_SAFE_HI,
  OBSTACLE_TRAVEL_TICKS
} = require('./constants');

const BOT_NAMES = [
  'Raptor', 'Gecko', 'Skink', 'Tuatara', 'Iguana',
  'Anole', 'Monitor', 'Basilisk', 'Agama', 'Caiman'
];

// Skill profile:
//   senseTicks  — how early the bot notices an incoming hazard
//   dodgeChance — chance to react to a hazard it notices
//   moveChance  — chance to bother moving to a better temperature lane
//   coolChance  — chance to burrow when it is dangerously hot
const SKILLS = {
  easy:   { senseTicks: 6,  dodgeChance: 0.45, moveChance: 0.45, coolChance: 0.35 },
  normal: { senseTicks: 12, dodgeChance: 0.80, moveChance: 0.75, coolChance: 0.75 },
  hard:   { senseTicks: 20, dodgeChance: 0.97, moveChance: 0.95, coolChance: 0.95 }
};

let botSeq = 0;

class Bot extends Player {
  constructor(name, skill = 'normal', rng = Math.random) {
    super(null, null, name);
    this.isBot = true;
    this.isGuest = true;
    this.firebaseUid = null;
    this.socket = null;
    this.socketId = null;
    this.id = `bot_${++botSeq}_${Math.random().toString(36).slice(2, 6)}`;
    this.displayName = name;
    this.skill = SKILLS[skill] ? skill : 'normal';
    this.profile = SKILLS[this.skill];
    this.rng = rng;
    this.lobby = null;
    this.match = null;
  }

  static randomName(rng = Math.random) {
    const name = BOT_NAMES[Math.floor(rng() * BOT_NAMES.length) % BOT_NAMES.length];
    const suffix = 10 + Math.floor(rng() * 90);
    return `${name}${suffix}`;
  }

  static create(rng = Math.random) {
    const skills = ['easy', 'normal', 'normal', 'hard'];
    const skill = skills[Math.floor(rng() * skills.length) % skills.length];
    return new Bot(Bot.randomName(rng), skill, rng);
  }

  // True when a hazard is due to arrive in this lane within the next `senseTicks` ticks.
  laneDanger(match, lane, senseTicks) {
    return match.obstacles.some((o) => {
      if (o.lane !== lane) return false;
      const remaining = (o.travelTicks || OBSTACLE_TRAVEL_TICKS) - (match.frame - o.spawnTick);
      return remaining >= 0 && remaining <= senseTicks;
    });
  }

  // Heat change per tick this lane gives right now (temperature zones + passive drift).
  laneHeat(match, lane) {
    let rate = 0;
    for (const z of match.zones) {
      if (!z) continue;
      // Zones at or near the lizard, plus zones about to reach it soon.
      if (z.x > 240 || z.x + z.w < 40) continue;
      const min = Math.floor(z.yTop / 100);
      const max = Math.floor((z.yBot - 1) / 100);
      if (lane >= min && lane <= max) rate += z.heatRate || 0;
    }
    if (rate !== 0) return rate;
    if (this.temp > TEMP_SAFE_HI) return -0.01;
    if (this.temp < TEMP_SAFE_LO) return 0.005;
    return 0.004;
  }

  // Ticks until the next hazard reaches the lizard in this lane (Infinity if none).
  // A live Match caches this for all lanes once per tick, so 4 bots do not
  // rescan the hazard list dozens of times each tick.
  laneClearance(match, lane) {
    if (match && typeof match.getLaneClearance === 'function') {
      return match.getLaneClearance(lane);
    }
    let min = Infinity;
    for (const o of match.obstacles || []) {
      if (!o || o.lane !== lane) continue;
      const remaining = (o.travelTicks || OBSTACLE_TRAVEL_TICKS) - (match.frame - o.spawnTick);
      if (remaining < 0) continue;
      if (remaining < min) min = remaining;
    }
    return min;
  }

  // Lane with the most room before the next hazard; close and warm lanes win ties.
  bestDodgeLane(match) {
    let bestLane = this.lane;
    let bestScore = -Infinity;
    for (let lane = 0; lane < LANE_COUNT; lane++) {
      if (lane === this.lane) continue;
      const clear = Math.min(this.laneClearance(match, lane), 60);
      const predicted = this.temp + this.laneHeat(match, lane) * 12;
      const score = clear * 2 - Math.abs(lane - this.lane) * 2 - Math.abs(predicted - 16) * 0.05;
      if (score > bestScore) {
        bestScore = score;
        bestLane = lane;
      }
    }
    return bestLane;
  }

  // Lane whose temperature after a short look-ahead is closest to a safe 16C.
  // Lanes with a hazard due soon are skipped so the bot never walks back into
  // a lane it just dodged.
  bestThermalLane(match, senseTicks = 20) {
    let bestLane = this.lane;
    let bestScore = Infinity;
    for (let lane = 0; lane < LANE_COUNT; lane++) {
      if (this.laneClearance(match, lane) <= senseTicks) continue;
      const predicted = this.temp + this.laneHeat(match, lane) * 12;
      const score = Math.abs(predicted - 16);
      if (score < bestScore) {
        bestScore = score;
        bestLane = lane;
      }
    }
    return bestLane;
  }

  // Decide inputs for this tick. Pure with respect to `match`/`this` except for this.rng.
  decide(match) {
    if (!this.alive || this.state !== 'alive' || !match) return [];
    const inputs = [];
    const rng = this.rng;
    const sense = this.profile.senseTicks;

    // Hazards: when one is due soon in this lane, step toward the lane with
    // the most room. The bot can move one lane per tick, so it re-checks every
    // tick and never enters a lane where a hazard arrives on the same tick.
    const curClear = this.laneClearance(match, this.lane);
    if (curClear <= sense && rng() < this.profile.dodgeChance) {
      const target = this.bestDodgeLane(match);
      if (target !== this.lane) {
        const step = target > this.lane ? this.lane + 1 : this.lane - 1;
        if (this.laneClearance(match, step) >= 1) {
          inputs.push({ type: 'lane', lane: step });
          return inputs;
        }
      }
      // Boxed in: jump if the hazard is close, otherwise burrow while it passes.
      // A burrow cools only down to the safe zone floor, so it stays safe as
      // long as the lizard has a little heat margin above the cold limit.
      if (this.jumpCooldown === 0 && curClear <= 16) {
        inputs.push({ type: 'jump' });
        return inputs;
      }
      if (this.burrowCooldown === 0 && curClear <= 70 && this.temp > 16.5) {
        inputs.push({ type: 'burrow' });
        return inputs;
      }
    }

    // Dangerously hot and not in a cool lane: burrow cools the lizard and
    // keeps it safe from hazards while it waits.
    if (this.temp > TEMP_SAFE_HI + 2 && this.burrowCooldown === 0 && !this.inBurrow && rng() < this.profile.coolChance) {
      inputs.push({ type: 'burrow' });
      return inputs;
    }

    // Too cold: a burst adds +1.4 heat and can bring the bot back into the safe zone.
    if (this.temp < TEMP_SAFE_LO - 0.5 && this.burstCooldown === 0 && rng() < this.profile.moveChance) {
      inputs.push({ type: 'burst' });
    }

    // Thermal positioning: step toward the lane with the best temperature,
    // but never step into a lane where a hazard arrives on the next ticks.
    if (rng() < this.profile.moveChance && !this.inBurrow) {
      const target = this.bestThermalLane(match, sense);
      if (target !== this.lane) {
        const step = target > this.lane ? this.lane + 1 : this.lane - 1;
        if (this.laneClearance(match, step) > 3) {
          inputs.push({ type: 'lane', lane: step });
        }
      }
    }
    return inputs;
  }

  act(match) {
    for (const input of this.decide(match)) {
      match.handleInput(this.id, input);
    }
  }
}

module.exports = { Bot, BOT_NAMES, SKILLS };

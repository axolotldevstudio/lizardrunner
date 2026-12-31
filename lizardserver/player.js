const {
  TEMP_START,
  TEMP_MIN,
  TEMP_MAX,
  TEMP_SAFE_LO,
  TEMP_SAFE_HI,
  LANE_COUNT,
  MAX_LANE_DELTA,
  MAX_BURST_COOLDOWN,
  MAX_BURROW_COOLDOWN,
  BURROW_CHILL_FLOOR,
  MAX_JUMP_COOLDOWN,
  MAX_ATTACK_COOLDOWN,
  MAX_PUSH_COOLDOWN,
  MAX_INPUTS_PER_SECOND,
  ENERGY_MAX,
  ENERGY_START,
  ENERGY_REGEN_RATE,
  SPRINT_ENERGY_DRAIN,
  SPRINT_TEMP_RATE,
  PUSH_ENERGY_COST,
  JUMP_DODGE_TICKS
} = require('./constants');
const { sanitizeUsername, fallbackUsername: makeFallbackUsername } = require('./names');

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

class Player {
  constructor(firebaseUid, socket, displayName = null) {
    this.firebaseUid = firebaseUid || null;
    this.socket = socket;
    this.socketId = socket?.id || null;
    this.id = firebaseUid ? firebaseUid : `guest_${socket?.id || Math.random().toString(36).slice(2, 8)}`;
    // Precomputed fallback so every state broadcast does not build a new string.
    this.fallbackUsername = makeFallbackUsername(this.id);
    // Public names never show an email address.
    this.displayName = sanitizeUsername(displayName);
    this.isGuest = false;
    // Public profile id: the Firebase uid for accounts, or a browser-saved
    // guest id. Bots keep it null so they never get a profile link.
    this.profileId = null;
    this.elo = 1000;
    this.resetForMatch();
    this.disconnectTimer = null;
    this.lastSeen = Date.now();
    this.lobby = null;
    this.match = null;
    this.replay = [];
  }

  updateLastSeen() {
    this.lastSeen = Date.now();
  }

  attachSocket(socket) {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    this.socket = socket;
    this.socketId = socket.id;
    this.updateLastSeen();
  }

  detachSocket() {
    this.socket = null;
  }

  resetForMatch() {
    this.state = 'alive';
    this.alive = true;
    this.matchStartTime = null;
    this.lane = 1;
    this.temp = TEMP_START;
    this.score = 0;
    this.inBurrow = false;
    this.burrowTimer = 0;
    this.burrowCooldown = 0;
    this.burstCooldown = 0;
    this.jumpCooldown = 0;
    this.jumpTimer = 0;
    this.jumpActive = 0;
    this.attackCooldown = 0;
    this.flickCooldown = 0;
    this.pushCooldown = 0;
    this.lastInputSeq = -1;
    this.energy = ENERGY_START;
    this.sprinting = false;
    this.pendingAttack = false;
    this.deathReason = null;
    this.predatorQueue = [];
    // Reuse the same array so a match reset allocates nothing when replay is off.
    if (Array.isArray(this.replay)) this.replay.length = 0;
    else this.replay = [];
    // NOTE: powerups (e.g. the "scalemail" shield) live in Firebase user data
    // client-side but are not yet wired up server-side, so this always
    // starts at 0. Obstacle/attack collisions will treat any player without
    // a shield as a normal instant-kill hit.
    this.shieldHits = this.shieldHits || 0;
  }

  getPublicState() {
    return {
      id: this.id,
      state: this.state,
      alive: this.alive,
      lane: this.lane,
      temp: Number(this.temp.toFixed(1)),
      score: Number(this.score.toFixed(1)),
      deathReason: this.deathReason,
      inBurrow: this.inBurrow,
      jumpTimer: this.jumpTimer || 0,
      jumpActive: this.jumpActive || 0,
      shieldHits: this.shieldHits || 0,
      kills: this.kills || 0,
      energy: Number(this.energy.toFixed(1)),
      sprinting: !!this.sprinting,
      pushCooldown: this.pushCooldown || 0,
      lastInputSeq: Number.isInteger(this.lastInputSeq) ? this.lastInputSeq : -1,
      username: sanitizeUsername(this.displayName) || this.fallbackUsername,
      profileId: this.isBot ? null : (this.profileId || null)
    };
  }

  flagViolation(reason) {
    console.warn(`Anti-cheat flag for player ${this.id}: ${reason}`);
  }

  recordInput(input) {
    // Input history is only for debugging: keeping up to 2000 objects per
    // player for every live match wasted memory and garbage-collection time.
    if (process.env.REPLAY_LOG !== 'true') return;
    this.replay.push({ ts: Date.now(), ...input });
    if (this.replay.length > 500) this.replay.shift();
  }

  inputRateExceeded() {
    const now = Date.now();
    this.inputWindow = this.inputWindow || { count: 0, start: now };
    if (now - this.inputWindow.start >= 1000) {
      this.inputWindow.start = now;
      this.inputWindow.count = 0;
    }
    this.inputWindow.count += 1;
    return this.inputWindow.count > MAX_INPUTS_PER_SECOND;
  }

  applyInput(input) {
    if (!this.alive || this.state !== 'alive') return;
    if (!input || typeof input.type !== 'string' || input.type.length > 24) return;
    if (input.seq !== undefined && (!Number.isInteger(input.seq) || input.seq < 0 || input.seq > 1e9)) return;
    if (this.inputRateExceeded()) return;
    if (Number.isInteger(input.seq) && input.seq <= this.lastInputSeq) return;
    if (Number.isInteger(input.seq)) this.lastInputSeq = input.seq;
    this.recordInput(input);

    const type = input.type;
    switch (type) {
      case 'lane': {
        const requestedLane = Number(input.lane);
        if (!Number.isInteger(requestedLane) || requestedLane < 0 || requestedLane >= LANE_COUNT) {
          this.flagViolation('invalid lane');
          return;
        }
        // Allow small deltas; reject impossible jumps
        if (Math.abs(requestedLane - this.lane) > MAX_LANE_DELTA) {
          this.flagViolation('too fast lane change');
          return;
        }
        if (this.inBurrow) return;
        this.lane = requestedLane;
        break;
      }

      case 'left': {
        if (this.inBurrow) return;
        if (this.lane <= 0) return;
        this.lane -= 1;
        break;
      }

      case 'right': {
        if (this.inBurrow) return;
        if (this.lane >= LANE_COUNT - 1) return;
        this.lane += 1;
        break;
      }

      case 'burst': {
        if (this.burstCooldown > 0) return;
        this.burstCooldown = MAX_BURST_COOLDOWN;
        this.temp = clamp(this.temp + 1.4, TEMP_MIN, TEMP_MAX);
        break;
      }

      case 'burrow': {
        if (this.burrowCooldown > 0 || this.inBurrow) return;
        this.inBurrow = true;
        this.burrowTimer = 90;
        this.burrowCooldown = MAX_BURROW_COOLDOWN;
        break;
      }

      case 'jump': {
        if (this.jumpCooldown > 0) return;
        this.jumpTimer = MAX_JUMP_COOLDOWN;
        this.jumpActive = JUMP_DODGE_TICKS;
        this.jumpCooldown = MAX_JUMP_COOLDOWN;
        break;
      }

      case 'attack': {
        if (this.attackCooldown > 0) return;
        this.attackCooldown = MAX_ATTACK_COOLDOWN;
        return 'attack';
      }

      case 'sprint': {
        if (input.active === false) {
          this.sprinting = false;
          return 'sprint_stop';
        }
        if (this.energy <= 0) {
          this.sprinting = false;
          return 'sprint_stop';
        }
        this.sprinting = true;
        return 'sprint';
      }

      case 'push': {
        if (this.pushCooldown > 0 || this.energy < PUSH_ENERGY_COST) return;
        this.energy = clamp(this.energy - PUSH_ENERGY_COST, 0, ENERGY_MAX);
        this.pushCooldown = MAX_PUSH_COOLDOWN;
        return 'push';
      }

      case 'flick_predator': {
        if (this.flickCooldown > 0) return;
        this.flickCooldown = MAX_ATTACK_COOLDOWN;
        return 'flick_predator';
      }

      case 'zone_heat': {
        // Zone heat is no longer trusted directly from the client.
        return;
      }

      default:
        this.flagViolation(`unknown input type ${type}`);
    }
  }

  tick() {
    if (!this.alive || this.state !== 'alive') return;
    if (this.burrowCooldown > 0) this.burrowCooldown -= 1;
    if (this.burstCooldown > 0) this.burstCooldown -= 1;
    if (this.jumpCooldown > 0) this.jumpCooldown -= 1;
    if (this.attackCooldown > 0) this.attackCooldown -= 1;
    if (this.flickCooldown > 0) this.flickCooldown -= 1;

    if (this.inBurrow) {
      // Burrowing cools the lizard, but stops at the green zone floor shown on
      // the HUD, so a full burrow cannot freeze it from a normal temperature.
      if (this.temp > BURROW_CHILL_FLOOR) {
        this.temp = Math.max(BURROW_CHILL_FLOOR, this.temp - 0.08);
      }
      this.burrowTimer -= 1;
      if (this.burrowTimer <= 0) {
        this.inBurrow = false;
      }
    }

    if (this.pushCooldown > 0) this.pushCooldown -= 1;

    if (this.sprinting) {
      this.energy = clamp(this.energy - SPRINT_ENERGY_DRAIN, 0, ENERGY_MAX);
      this.temp += SPRINT_TEMP_RATE;
      if (this.energy <= 0) {
        this.sprinting = false;
      }
    } else {
      this.energy = clamp(this.energy + ENERGY_REGEN_RATE, 0, ENERGY_MAX);
    }

    if (this.jumpTimer > 0) {
      this.jumpTimer -= 1;
    }
    if (this.jumpActive > 0) {
      this.jumpActive -= 1;
    }

    if (!this.inBurrow) {
      if (this.temp > TEMP_SAFE_HI) this.temp -= 0.01;
      else if (this.temp < TEMP_SAFE_LO) this.temp += 0.005;
      else this.temp += 0.004;
    }

    this.temp = clamp(this.temp, TEMP_MIN, TEMP_MAX);

    if (this.temp >= TEMP_MAX) {
      this.alive = false;
      this.state = 'dead';
      this.deathReason = 'Overheated';
    }
    if (this.temp <= TEMP_MIN) {
      this.alive = false;
      this.state = 'dead';
      this.deathReason = 'Froze';
    }
  }
}

module.exports = Player;
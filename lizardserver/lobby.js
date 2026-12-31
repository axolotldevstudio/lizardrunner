const { LOBBY_COUNTDOWN_MS, MIN_PLAYERS_TO_START, MAX_LOBBY_PLAYERS, RANKED_MATCHMAKING_MAX_DIFFS, RANKED_MAX_WAIT_SECONDS, BOT_FILL_DELAY_MS } = require('./constants');
const { Bot } = require('./bot');
const { sanitizeUsername } = require('./names');

function lobbyLog(...args) {
  if (process.env.VERBOSE_LOGS === 'true' || process.env.DEBUG === 'true' || process.env.NODE_ENV === 'development') {
    console.log(...args);
  }
}

function makeLobbyId() {
  return 'lobby_' + Math.random().toString(36).slice(2, 10);
}

class Lobby {
  constructor(io, onReady, mode = 'casual', options = {}) {
    this.io = io;
    this.id = makeLobbyId();
    this.players = [];
    this.status = 'waiting';
    this.mode = mode;
    // Private friend rooms: up to maxPlayers humans, no automatic bot fill,
    // a host who starts the match, and a short room code to share.
    this.isPrivate = Boolean(options.isPrivate);
    this.maxPlayers = Number(options.maxPlayers) || MAX_LOBBY_PLAYERS;
    this.hostId = options.hostId || null;
    this.roomCode = options.roomCode || null;
    const countdownMs = process.env.NODE_ENV === 'test' ? 1000 : LOBBY_COUNTDOWN_MS;
    this.countdown = countdownMs;
    this.countdownStart = null;
    this.countdownTimer = null;
    this.rankedCheckTimer = null;
    this.botFillTimer = null;
    // Shorten the bot-fill wait in tests so they stay fast.
    this.botFillDelayMs = process.env.NODE_ENV === 'test' ? 100 : BOT_FILL_DELAY_MS;
    this.createdAt = Date.now();
    this.onReady = onReady;
  }

  humanCount() {
    return this.players.filter((player) => !player.isBot).length;
  }

  cancelBotFill() {
    if (this.botFillTimer) {
      clearTimeout(this.botFillTimer);
      this.botFillTimer = null;
    }
  }

  // Casual only: if one human waits alone, add bots after a short delay so a
  // match can start instead of waiting for another person who may never come.
  scheduleBotFill() {
    if (this.isPrivate) return;
    if (this.mode !== 'casual' || this.botFillTimer) return;
    if (this.status !== 'waiting' || this.humanCount() === 0) return;
    if (this.players.length >= MIN_PLAYERS_TO_START) return;
    this.botFillTimer = setTimeout(() => {
      this.botFillTimer = null;
      this.fillWithBots();
    }, this.botFillDelayMs);
    if (this.botFillTimer.unref) this.botFillTimer.unref();
  }

  fillWithBots() {
    if (this.mode !== 'casual' || this.status !== 'waiting' || this.humanCount() === 0) return;
    while (this.players.length < MIN_PLAYERS_TO_START) {
      const bot = Bot.create();
      this.players.push(bot);
      bot.lobby = this;
      lobbyLog(`[LOBBY] bot ${bot.displayName} (${bot.skill}) added to lobby ${this.id} (${this.players.length}/${MAX_LOBBY_PLAYERS})`);
    }
    this.broadcastUpdate();
    this.evaluateStart();
  }

  addPlayer(player) {
    if (this.players.includes(player)) return;
    if (this.players.length >= this.maxPlayers) return;
    this.players.push(player);
    player.lobby = this;
    this.broadcastUpdate();
    lobbyLog(`[LOBBY] player ${player.id} joined lobby ${this.id} (${this.players.length}/${this.maxPlayers})`);
    if (this.mode === 'ranked') {
      // Ranked lobbies only start when the Elo spread allows it (and widen
      // the allowed spread the longer the players wait).
      this.evaluateRankedPairing();
    } else if (this.isPrivate) {
      // Friend rooms start when the room is full or when the host presses Start.
      if (this.players.length >= this.maxPlayers) {
        this.startCountdown();
      }
    } else {
      if (this.players.length >= MIN_PLAYERS_TO_START) {
        this.cancelBotFill(); // a real opponent arrived first
      }
      this.evaluateStart();
      this.scheduleBotFill();
    }
  }

  // Host-only start for private rooms. A lone host gets one bot so the room
  // can start at once; with 2 or more humans the match starts as they are.
  startRoom() {
    if (!this.isPrivate || this.status === 'started') return;
    if (this.countdownTimer) {
      clearTimeout(this.countdownTimer);
      this.countdownTimer = null;
    }
    this.status = 'waiting';
    this.cancelBotFill();
    if (this.humanCount() === 0) return;
    while (this.players.length < MIN_PLAYERS_TO_START) {
      const bot = Bot.create();
      this.players.push(bot);
      bot.lobby = this;
    }
    this.broadcastUpdate();
    this.startImmediately();
  }

  removePlayer(player) {
    this.players = this.players.filter((p) => p !== player);
    if (player.lobby === this) {
      player.lobby = null;
    }
    // A leaving host hands the room to the next human player.
    if (this.isPrivate && this.hostId === player.id) {
      const nextHost = this.players.find((p) => !p.isBot);
      this.hostId = nextHost ? nextHost.id : null;
    }
    // If the last human leaves, drop any bots and stop all timers. A bot-only
    // lobby must never linger or start a match on its own.
    if (this.humanCount() === 0) {
      this.cancelBotFill();
      this.players.forEach((p) => { if (p.isBot) p.lobby = null; });
      this.players = this.players.filter((p) => !p.isBot);
    }
    const belowStart = this.isPrivate
      ? this.players.length < this.maxPlayers
      : this.players.length < MIN_PLAYERS_TO_START;
    if (belowStart) {
      this.cancelCountdown();
      this.stopRankedTimer();
    }
    this.broadcastUpdate();
  }

  allowedRankedDiff() {
    const waitSec = (Date.now() - this.createdAt) / 1000;
    const tiers = RANKED_MATCHMAKING_MAX_DIFFS || [];
    for (const tier of tiers) {
      if (waitSec <= tier.maxSeconds) return tier.maxDiff;
    }
    return tiers.length ? tiers[tiers.length - 1].maxDiff : 400;
  }

  stopRankedTimer() {
    if (this.rankedCheckTimer) {
      clearInterval(this.rankedCheckTimer);
      this.rankedCheckTimer = null;
    }
  }

  evaluateRankedPairing() {
    if (this.mode !== 'ranked') return;
    if (this.countdownTimer) return;
    const rankedPlayers = this.players.filter((player) => player.preferredMatchMode === 'ranked');
    if (rankedPlayers.length < 2) return;
    const eloValues = rankedPlayers.map((player) => Number(player.elo ?? 1000));
    const spread = Math.max(...eloValues) - Math.min(...eloValues);
    const waitedSec = (Date.now() - this.createdAt) / 1000;
    // A pair with a huge Elo gap waits for the spread to widen, but after
    // RANKED_MAX_WAIT_SECONDS any gap is accepted so nobody waits forever.
    const allowed = waitedSec >= RANKED_MAX_WAIT_SECONDS ? Infinity : this.allowedRankedDiff();
    if (spread <= allowed) {
      this.stopRankedTimer();
      this.startCountdown();
      return;
    }
    // Elo gap is too wide for now. Re-check as the allowed spread widens with wait time.
    if (!this.rankedCheckTimer) {
      const checkMs = process.env.NODE_ENV === 'test' ? 300 : 2000;
      this.rankedCheckTimer = setInterval(() => {
        if (this.players.length < MIN_PLAYERS_TO_START || this.status !== 'waiting') {
          this.stopRankedTimer();
          return;
        }
        this.evaluateRankedPairing();
      }, checkMs);
      if (this.rankedCheckTimer.unref) this.rankedCheckTimer.unref();
    }
  }

  evaluateStart() {
    if (this.humanCount() === 0) return;
    // If we have the maximum allowed players, start countdown immediately
    if (this.players.length >= this.maxPlayers) {
      return this.startCountdown();
    }

    // When reaching the minimum players required, start a short countdown (3s)
    // to give clients time to receive the lobby update and prepare.
    if (this.players.length >= MIN_PLAYERS_TO_START) {
      lobbyLog(`[LOBBY] reached MIN_PLAYERS_TO_START (${MIN_PLAYERS_TO_START}) - starting short countdown for lobby ${this.id}`);
      return this.startCountdown();
    }
  }

  startCountdown() {
    if (this.countdownTimer) return;
    this.cancelBotFill();
    this.stopRankedTimer();
    this.status = 'starting';
    // Use a short 3 second countdown for quick matches
    const countdownMs = 3000;
    this.countdown = countdownMs;
    this.countdownStart = Date.now();
    this.broadcastUpdate();
    lobbyLog(`[LOBBY] short countdown (${countdownMs}ms) started for lobby ${this.id}`);
    this.countdownTimer = setTimeout(() => {
      lobbyLog(`[LOBBY] countdown expired for lobby ${this.id}, starting match`);
      this.startMatch();
    }, countdownMs);
    if (this.countdownTimer.unref) this.countdownTimer.unref();
  }

  // Clear every timer and detach waiting players. Used on server shutdown and
  // by the lobby janitor so no timer keeps running after a lobby is gone.
  stop() {
    this.cancelBotFill();
    this.stopRankedTimer();
    if (this.countdownTimer) {
      clearTimeout(this.countdownTimer);
      this.countdownTimer = null;
    }
    this.status = 'closed';
    this.players.forEach((player) => {
      if (player && player.lobby === this) player.lobby = null;
    });
  }

  cancelCountdown() {
    if (!this.countdownTimer) return;
    clearTimeout(this.countdownTimer);
    this.countdownTimer = null;
    this.countdownStart = null;
    this.status = 'waiting';
    this.broadcastUpdate();
  }

  startImmediately() {
    if (this.countdownTimer) {
      clearTimeout(this.countdownTimer);
      this.countdownTimer = null;
    }
    this.status = 'starting';
    this.broadcastUpdate();
    this.startMatch();
  }

  startMatch() {
    this.cancelBotFill();
    this.stopRankedTimer();
    if (this.players.length < MIN_PLAYERS_TO_START) {
      this.status = 'waiting';
      this.broadcastUpdate();
      return;
    }
    this.status = 'started';
    this.broadcastUpdate();
    lobbyLog(`[LOBBY] startMatch invoked for lobby ${this.id} with ${this.players.length} players`);
    const players = [...this.players];
    this.players.forEach((p) => {
      p.lobby = null;
    });
    this.players = [];
    if (this.countdownTimer) {
      clearTimeout(this.countdownTimer);
      this.countdownTimer = null;
    }
    this.onReady(this, players);
  }

  // One payload shape for every lobby_update (public queue and friend rooms).
  getUpdatePayload() {
    const remaining = this.countdownStart ? Math.max(0, this.countdown - (Date.now() - this.countdownStart)) : 0;
    return {
      lobbyId: this.id,
      status: this.status,
      players: this.players.map((player) => ({
        id: player.id,
        username: sanitizeUsername(player.displayName) || (player.isBot ? 'Bot' : 'Player'),
        isBot: Boolean(player.isBot)
      })),
      count: this.players.length,
      maxPlayers: this.maxPlayers,
      countdownMs: remaining,
      isPrivate: this.isPrivate,
      roomCode: this.roomCode,
      hostId: this.hostId
    };
  }

  broadcastUpdate() {
    const payload = this.getUpdatePayload();
    this.players.forEach((player) => {
      player.socket?.emit('lobby_update', payload);
    });
  }
}

module.exports = Lobby;

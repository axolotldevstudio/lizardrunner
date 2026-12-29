const { LOBBY_COUNTDOWN_MS, MIN_PLAYERS_TO_START, MAX_LOBBY_PLAYERS, RANKED_MATCHMAKING_MAX_DIFFS, RANKED_MAX_WAIT_SECONDS } = require('./constants');

function makeLobbyId() {
  return 'lobby_' + Math.random().toString(36).slice(2, 10);
}

class Lobby {
  constructor(io, onReady, mode = 'casual') {
    this.io = io;
    this.id = makeLobbyId();
    this.players = [];
    this.status = 'waiting';
    this.mode = mode;
    const countdownMs = process.env.NODE_ENV === 'test' ? 1000 : LOBBY_COUNTDOWN_MS;
    this.countdown = countdownMs;
    this.countdownStart = null;
    this.countdownTimer = null;
    this.rankedCheckTimer = null;
    this.createdAt = Date.now();
    this.onReady = onReady;
  }

  addPlayer(player) {
    if (this.players.includes(player)) return;
    if (this.players.length >= MAX_LOBBY_PLAYERS) return;
    this.players.push(player);
    player.lobby = this;
    this.broadcastUpdate();
    console.log(`[LOBBY] player ${player.id} joined lobby ${this.id} (${this.players.length}/${MAX_LOBBY_PLAYERS})`);
    if (this.mode === 'ranked') {
      // Ranked lobbies only start when the Elo spread allows it (and widen
      // the allowed spread the longer the players wait).
      this.evaluateRankedPairing();
    } else {
      this.evaluateStart();
    }
  }

  removePlayer(player) {
    this.players = this.players.filter((p) => p !== player);
    if (player.lobby === this) {
      player.lobby = null;
    }
    if (this.players.length < MIN_PLAYERS_TO_START) {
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
    // If we have the maximum allowed players, start countdown immediately
    if (this.players.length >= MAX_LOBBY_PLAYERS) {
      return this.startCountdown();
    }

    // When reaching the minimum players required, start a short countdown (3s)
    // to give clients time to receive the lobby update and prepare.
    if (this.players.length >= MIN_PLAYERS_TO_START) {
      console.log(`[LOBBY] reached MIN_PLAYERS_TO_START (${MIN_PLAYERS_TO_START}) - starting short countdown for lobby ${this.id}`);
      return this.startCountdown();
    }
  }

  startCountdown() {
    if (this.countdownTimer) return;
    this.stopRankedTimer();
    this.status = 'starting';
    // Use a short 3 second countdown for quick matches
    const countdownMs = 3000;
    this.countdown = countdownMs;
    this.countdownStart = Date.now();
    this.broadcastUpdate();
    console.log(`[LOBBY] short countdown (${countdownMs}ms) started for lobby ${this.id}`);
    this.countdownTimer = setTimeout(() => {
      console.log(`[LOBBY] countdown expired for lobby ${this.id}, starting match`);
      this.startMatch();
    }, countdownMs);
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
    this.stopRankedTimer();
    if (this.players.length < MIN_PLAYERS_TO_START) {
      this.status = 'waiting';
      this.broadcastUpdate();
      return;
    }
    this.status = 'started';
    this.broadcastUpdate();
    console.log(`[LOBBY] startMatch invoked for lobby ${this.id} with ${this.players.length} players`);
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

  broadcastUpdate() {
    const remaining = this.countdownStart ? Math.max(0, this.countdown - (Date.now() - this.countdownStart)) : 0;
    const payload = {
      lobbyId: this.id,
      status: this.status,
      players: this.players.map((player) => ({ id: player.id })),
      count: this.players.length,
      maxPlayers: MAX_LOBBY_PLAYERS,
      countdownMs: remaining
    };
    this.players.forEach((player) => {
      player.socket?.emit('lobby_update', payload);
    });
  }
}

module.exports = Lobby;

const Lobby = require('./lobby');
const { MAX_PLAYERS_PER_MATCH, MAX_LOBBY_PLAYERS, MIN_PLAYERS_TO_START } = require('./constants');

class Matchmaking {
  constructor(io, onLobbyReady) {
    this.io = io;
    this.onLobbyReady = onLobbyReady;
    this.activeLobby = null;
    this.lobbies = new Map();
  }

  getOpenLobby(mode = 'casual') {
    // Only join lobbies that are still waiting and not full. A lobby that is
    // already counting down must not swallow new players (they would never match).
    const openLobbies = Array.from(this.lobbies.values()).filter((lobby) =>
      lobby &&
      !lobby.isPrivate &&
      lobby.mode === mode &&
      lobby.status === 'waiting' &&
      lobby.players.length < MAX_LOBBY_PLAYERS
    );
    const preferredLobby = openLobbies.find((lobby) => lobby.players.length < MIN_PLAYERS_TO_START) || openLobbies[0] || null;
    if (!preferredLobby) {
      const lobby = new Lobby(this.io, (readyLobby, players) => {
        this.lobbies.delete(readyLobby.id);
        if (this.activeLobby === readyLobby) {
          this.activeLobby = null;
        }
        this.onLobbyReady(readyLobby, players);
      }, mode);
      this.activeLobby = lobby;
      this.lobbies.set(lobby.id, lobby);
      return lobby;
    }
    return preferredLobby;
  }

  joinQueue(player, mode = 'casual') {
    if (player.lobby || player.match) return;
    const lobby = this.getOpenLobby(mode);
    lobby.addPlayer(player);
  }

  getQueueSnapshot() {
    // Private friend rooms are not part of the public queue counts.
    const lobbies = Array.from(this.lobbies.values()).filter((lobby) => lobby && !lobby.isPrivate);
    const byMode = lobbies.reduce((acc, lobby) => {
      if (!acc[lobby.mode]) acc[lobby.mode] = 0;
      // Bots do not count as real players waiting in the queue.
      acc[lobby.mode] += lobby.players.filter((p) => !p.isBot).length;
      return acc;
    }, {});
    return {
      casual: byMode.casual || 0,
      ranked: byMode.ranked || 0,
      totalWaiting: lobbies.reduce((sum, lobby) => sum + lobby.players.filter((p) => !p.isBot).length, 0),
      lobbyCount: lobbies.length,
    };
  }

  leaveQueue(player) {
    if (!player.lobby) return;
    const lobby = player.lobby;
    lobby.removePlayer(player);
    if (lobby.players.length === 0) {
      lobby.stopRankedTimer?.();
      this.lobbies.delete(lobby.id);
      if (this.activeLobby === lobby) {
        this.activeLobby = null;
      }
    }
  }

  remove(player) {
    return this.leaveQueue(player);
  }
}

module.exports = Matchmaking;

// lizardserver/stats.js - Server-authoritative multiplayer stats tracking

const firebase = require('./firebase');
const { getRankForElo } = require('./elo');
const { isGuestProfileId, recordGuestMatch } = require('./profiles');
const { sanitizeUsername, fallbackUsername, resolvePublicUsername } = require('./names');

// Public name for an account uid, with fallbacks for older records.
async function resolveUsername(uid) {
  try {
    return await resolvePublicUsername(uid);
  } catch (err) {
    console.warn('[STATS] Failed to resolve username for uid', uid, err.message);
    return null;
  }
}

/**
 * Submit match results to Firebase
 * Called when match ends - stores stats server-side
 * @param {string} matchId - Unique match identifier
 * @param {Array} players - Player objects from match
 * @param {Array} winnerIds - IDs of winning players
 */
async function submitMatchResults(matchId, players, winnerIds, startedAt = Date.now()) {
  const rtdb = firebase.getRtdb();
  if (!rtdb) {
    if (process.env.NODE_ENV !== 'test') {
      console.warn('[STATS] Firebase Realtime Database not initialized, skipping stats submission');
    }
    return;
  }

  try {
    const timestamp = Date.now();
    const matchDuration = Math.floor((timestamp - startedAt) / 1000);
    const placements = calculatePlacements(players, winnerIds);
    // Snapshot score and kills now: endMatch resets every player as soon as it
    // continues, so values read after an await would be zero.
    const frozen = new Map();
    players.forEach((p) => {
      if (!p) return;
      frozen.set(p.id, {
        score: Math.max(0, Math.floor(Number(p.score) || 0)),
        kills: Math.max(0, Number(p.kills) || 0),
        placement: placements[p.id],
      });
    });

    // Guests have no account, but a guest with a browser-saved profile id
    // still gets a public profile with match stats. Never touches the
    // account stats nodes above.
    const trackedGuests = players.filter(
      (p) => p && p.isGuest && !p.isBot && p.firebaseUid && isGuestProfileId(p.profileId)
    );
    await Promise.all(trackedGuests.map((guest) => {
      const snap = frozen.get(guest.id) || { placement: 0, kills: 0, score: 0 };
      const guestName = sanitizeUsername(guest.displayName) || 'Player';
      return recordGuestMatch(rtdb, guest.profileId, guestName, {
        placement: snap.placement,
        won: winnerIds.includes(guest.id),
        kills: snap.kills,
        score: snap.score,
      });
    }));

    // Only real accounts create multiplayer stats entries: nobody could read
    // throwaway socket-id stats, and churning ids would grow the database.
    const trackedPlayers = players.filter((p) => p && p.firebaseUid && !p.isGuest && !p.isBot);
    if (trackedPlayers.length === 0) {
      return;
    }

    // Write every player's record and stats transaction in parallel: the match
    // result screen does not wait for one database round trip per player.
    await Promise.all(trackedPlayers.map(async (player) => {
      const snap = frozen.get(player.id) || { placement: 0, kills: 0, score: 0 };
      const placement = snap.placement;
      const isWinner = winnerIds.includes(player.id);
      const kills = snap.kills;
      const username = sanitizeUsername(await resolveUsername(player.firebaseUid)) || fallbackUsername(player.firebaseUid);

      const statsEntry = {
        matchId,
        timestamp,
        placement,
        kills,
        score: snap.score,
        survived: Math.floor(matchDuration),
        won: isWinner,
        username,
      };

      await rtdb.ref(`multiplayer/players/${player.firebaseUid}/matches/${matchId}`).set({
        ...statsEntry,
        serverVerified: true
      });

      await updatePlayerStats(player.firebaseUid, placement, isWinner, kills, username, snap.score);
    }));

    await rtdb.ref(`multiplayer/matches/${matchId}`).set({
      timestamp,
      duration: matchDuration,
      playerCount: trackedPlayers.length,
      winners: winnerIds,
      results: placements,
      serverVerified: true
    });

    console.log(`[STATS] Match ${matchId} results submitted: ${trackedPlayers.length} tracked players, winners: ${winnerIds.join(',')}`);
  } catch (err) {
    console.error('[STATS] Error submitting match results:', err);
  }
}

/**
 * Update aggregated multiplayer stats for a player
 * @param {string} uid - Firebase UID
 * @param {number} placement - 1st, 2nd, 3rd, etc.
 * @param {boolean} won - Did player win?
 * @param {number} kills - Kills in this match
 */
async function updatePlayerStats(uid, placement, won, kills, username = null, score = 0) {
  const rtdb = firebase.getRtdb();
  if (!rtdb) return;
  const scoreValue = Math.max(0, Math.floor(Number(score) || 0));
  const cleanIncoming = sanitizeUsername(username);
  const placeholder = fallbackUsername(uid);

  const statsRef = rtdb.ref(`multiplayer/stats/${uid}`);

  return statsRef.transaction((current) => {
    if (!current) {
      return {
        username: cleanIncoming || placeholder,
        matches: 1,
        wins: won ? 1 : 0,
        losses: won ? 0 : 1,
        totalKills: kills,
        top3Finishes: placement <= 3 ? 1 : 0,
        bestPlacement: placement,
        bestScore: scoreValue,
        lastMatch: Date.now()
      };
    }

    const updated = {
      ...current,
      // Replace an old email-shaped value instead of keeping it forever.
      username: sanitizeUsername(current.username) || cleanIncoming || placeholder,
      matches: (current.matches || 0) + 1,
      wins: (current.wins || 0) + (won ? 1 : 0),
      losses: (current.losses || 0) + (won ? 0 : 1),
      totalKills: (current.totalKills || 0) + kills,
      top3Finishes: (current.top3Finishes || 0) + (placement <= 3 ? 1 : 0),
      bestPlacement: Math.min(current.bestPlacement || 999, placement),
      bestScore: Math.max(Number(current.bestScore || 0), scoreValue),
      lastMatch: Date.now()
    };

    updated.winRate = (updated.wins / updated.matches * 100).toFixed(1);

    return updated;
  });
}

/**
 * Calculate final placement for each player
 * Placement is determined by: survival time, then kills as tiebreaker
 * @param {Array} players - Player objects
 * @param {Array} winnerIds - Winner IDs (placed 1st)
 * @returns {Object} Map of playerId -> placement
 */
function calculatePlacements(players, winnerIds) {
  const placements = {};

  // Sort by survival time (longer = better), then by kills
  const sorted = [...players].sort((a, b) => {
    const scoreA = a.score || 0;
    const scoreB = b.score || 0;
    if (scoreA !== scoreB) return scoreB - scoreA; // Higher score is better
    return (b.kills || 0) - (a.kills || 0); // Tiebreaker: more kills is better
  });

  sorted.forEach((player, index) => {
    placements[player.id] = index + 1;
  });

  return placements;
}

/**
 * Fetch top multiplayer players for leaderboard display
 * Ranks by: wins → top 3 finishes → kill count → best placement
 * @param {number} limit - Number of players to return
 * @returns {Promise<Array>} Array of player leaderboard entries
 */
async function fetchMultiplayerLeaderboard(limit = 10) {
  const rtdb = firebase.getRtdb();
  if (!rtdb) return [];

  try {
    const snapshot = await rtdb.ref('users').once('value');
    if (!snapshot.exists()) return [];

    const players = [];
    snapshot.forEach((childSnapshot) => {
      const uid = childSnapshot.key;
      const profile = childSnapshot.val() || {};
      const rankedGames = Number(profile.rankedGames || 0);
      if (!rankedGames) return;

      const elo = Number(profile.elo || 1000);
      const savedName = sanitizeUsername(profile.username);
      players.push({
        uid,
        username: savedName || fallbackUsername(uid),
        needsName: !savedName,
        elo,
        rank: getRankForElo(elo),
        rankedWins: Number(profile.rankedWins || 0),
        rankedLosses: Number(profile.rankedLosses || 0),
        rankedGames,
        lastMatch: profile.lastRankedResultAt || 0
      });
    });

    players.sort((a, b) => {
      if (a.elo !== b.elo) return b.elo - a.elo;
      if (a.rankedGames !== b.rankedGames) return b.rankedGames - a.rankedGames;
      return (b.lastMatch || 0) - (a.lastMatch || 0);
    });

    // Resolve names for ranked players whose account record has no username,
    // then drop rows whose name cannot be found anywhere (old deleted test
    // accounts). Check at most the top 50 so one request cannot fan out.
    await Promise.all(players.slice(0, 50).map(async (row) => {
      if (!row.needsName) return;
      const resolved = await resolvePublicUsername(row.uid);
      if (resolved) {
        row.username = resolved;
        row.needsName = false;
      }
    }));
    return players
      .filter((row) => !row.needsName)
      .slice(0, limit)
      .map((row) => {
        const { needsName, ...clean } = row;
        return clean;
      });
  } catch (err) {
    console.error('[STATS] Error fetching multiplayer leaderboard:', err);
    return [];
  }
}

module.exports = {
  submitMatchResults,
  updatePlayerStats,
  calculatePlacements,
  fetchMultiplayerLeaderboard,
  resolveUsername,
  sanitizeUsername
};

// lizardserver/profiles.js - public player profiles for accounts and guests.
//
// Accounts keep their ranked data in `users/{uid}` and their multiplayer stats
// in `multiplayer/stats/{uid}`. Guests have no account, so their profile lives
// in `guestProfiles/{guestId}` (a random id saved in the browser). A guest
// profile is owned by a private browser key (stored as a SHA-256 hash on the
// record), so nobody can rename or take over another guest's profile.

const crypto = require('crypto');
const { getRankForElo } = require('./elo');
const { resolvePublicUsername, fallbackUsername } = require('./names');

const GUEST_ID_RE = /^g_[a-z0-9]{8,24}$/;
const PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const GUEST_KEY_RE = /^[a-f0-9]{32,64}$/;
const SEARCH_RESULT_LIMIT = 10;
const DIRECTORY_TTL_MS = 5000;
const MAX_PROFILE_NAME = 20;

// Plain public names only: letters, numbers, spaces and _ - . (max 20 chars).
function sanitizeProfileName(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('@')) return null;
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9_. -]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PROFILE_NAME)
    .trim();
  return cleaned || null;
}

function isGuestProfileId(value) {
  return typeof value === 'string' && GUEST_ID_RE.test(value);
}

function isValidProfileId(value) {
  return typeof value === 'string' && PROFILE_ID_RE.test(value) && !value.startsWith('bot_');
}

function makeGuestProfileId() {
  return 'g_' + crypto.randomBytes(8).toString('hex');
}

function hashGuestKey(key) {
  if (typeof key !== 'string' || !GUEST_KEY_RE.test(key)) return null;
  return crypto.createHash('sha256').update(key).digest('hex');
}

// Counts and timestamps: keep non-negative integers, 0 when missing or bad.
function toCount(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function snapshotValue(snap) {
  if (!snap) return null;
  if (typeof snap.exists === 'function' && !snap.exists()) return null;
  const value = typeof snap.val === 'function' ? snap.val() : null;
  return value == null ? null : value;
}

// Create or refresh a guest profile on connect. A profile with an owner key
// hash can only be updated by a client that presents the same private key.
// Returns true when this client owns (and may use) the profile.
async function ensureGuestProfile(rtdb, id, name, keyHash = null) {
  if (!rtdb || !isGuestProfileId(id)) return false;
  const clean = sanitizeProfileName(name) || 'Player';
  const now = Date.now();
  try {
    const res = await rtdb.ref(`guestProfiles/${id}`).transaction((current) => {
      const base = current && typeof current === 'object' ? current : {};
      const existingHash = typeof base.keyHash === 'string' ? base.keyHash : null;
      if (existingHash && existingHash !== keyHash) return; // not the owner
      return {
        ...base,
        kind: 'guest',
        keyHash: existingHash || keyHash || null,
        name: clean,
        createdAt: base.createdAt || now,
        lastSeen: now,
      };
    });
    if (res && typeof res.committed === 'boolean') return res.committed;
    return false;
  } catch (err) {
    console.warn('[PROFILES] Failed to save guest profile:', err && err.message ? err.message : err);
    return false;
  }
}

// Add one finished match to a guest profile. Called from stats.js. The
// owner key hash is never touched (spread from the current record).
async function recordGuestMatch(rtdb, id, name, entry = {}) {
  if (!rtdb || !isGuestProfileId(id)) return;
  const clean = sanitizeProfileName(name) || 'Player';
  const now = Date.now();
  const placement = toCount(entry.placement);
  const won = Boolean(entry.won);
  const kills = toCount(entry.kills);
  const score = toCount(entry.score);
  try {
    await rtdb.ref(`guestProfiles/${id}`).transaction((current) => {
      const base = current && typeof current === 'object' ? current : {};
      const matches = toCount(base.matches) + 1;
      const wins = toCount(base.wins) + (won ? 1 : 0);
      const losses = toCount(base.losses) + (won ? 0 : 1);
      const oldBest = toCount(base.bestPlacement);
      const bestPlacement = placement > 0 ? (oldBest > 0 ? Math.min(oldBest, placement) : placement) : oldBest;
      return {
        ...base,
        kind: 'guest',
        name: base.name || clean,
        matches,
        wins,
        losses,
        totalKills: toCount(base.totalKills) + kills,
        top3Finishes: toCount(base.top3Finishes) + (placement >= 1 && placement <= 3 ? 1 : 0),
        bestPlacement,
        bestScore: Math.max(toCount(base.bestScore), score),
        lastMatch: now,
        lastSeen: now,
        createdAt: base.createdAt || now,
      };
    });
  } catch (err) {
    console.warn('[PROFILES] Failed to save guest match stats:', err && err.message ? err.message : err);
  }
}

function createProfileService({ getRtdb, getOnlinePlayers }) {
  // Small fallback when the server runs without Firebase (local dev only).
  const memoryGuests = new Map();
  // Short cache for the offline directory (accounts + remembered guests) so
  // repeated searches do not scan the database on every keystroke.
  const directoryCache = { at: 0, entries: [] };

  function invalidateDirectory() {
    directoryCache.at = 0;
    directoryCache.entries = [];
  }

  function onlineList() {
    try {
      return typeof getOnlinePlayers === 'function' ? (getOnlinePlayers() || []) : [];
    } catch (err) {
      return [];
    }
  }

  // Returns true when the profile id belongs to this client (or was new).
  async function registerGuest(id, name, profileKey = null) {
    if (!isGuestProfileId(id)) return false;
    const clean = sanitizeProfileName(name) || 'Player';
    const keyHash = hashGuestKey(profileKey);
    invalidateDirectory();
    const rtdb = getRtdb();
    if (rtdb) {
      return ensureGuestProfile(rtdb, id, clean, keyHash);
    }
    const prev = memoryGuests.get(id);
    if (prev && prev.keyHash && prev.keyHash !== keyHash) return false;
    memoryGuests.set(id, {
      ...(prev || {}),
      kind: 'guest',
      keyHash: (prev && prev.keyHash) || keyHash || null,
      name: clean,
      createdAt: (prev && prev.createdAt) || Date.now(),
      lastSeen: Date.now(),
    });
    return true;
  }

  // Offline directory: accounts from `users` and remembered guests from
  // `guestProfiles` (never includes owner key hashes).
  async function loadDirectory() {
    const now = Date.now();
    if (directoryCache.at && now - directoryCache.at < DIRECTORY_TTL_MS) {
      return directoryCache.entries;
    }
    const entries = [];
    const rtdb = getRtdb();
    if (rtdb) {
      // Old accounts can miss `users/{uid}/username`. Pick up their public
      // name from the leaderboard or the username index instead.
      const fallbackNames = {};
      try {
        const legacyBoard = snapshotValue(await rtdb.ref('leaderboard').once('value'));
        if (legacyBoard && typeof legacyBoard === 'object') {
          Object.keys(legacyBoard).forEach((uid) => {
            const entry = legacyBoard[uid] || {};
            const name = sanitizeProfileName(entry.username || entry.displayName);
            if (name && !fallbackNames[uid]) fallbackNames[uid] = name;
          });
        }
      } catch (err) {
        // Optional fallback only.
      }
      try {
        const index = snapshotValue(await rtdb.ref('usernames').once('value'));
        if (index && typeof index === 'object') {
          Object.keys(index).forEach((nameKey) => {
            const uid = index[nameKey];
            if (typeof uid !== 'string' || fallbackNames[uid]) return;
            const name = sanitizeProfileName(nameKey);
            if (name) fallbackNames[uid] = name;
          });
        }
      } catch (err) {
        // Optional fallback only.
      }
      try {
        const users = snapshotValue(await rtdb.ref('users').once('value'));
        if (users && typeof users === 'object') {
          Object.keys(users).forEach((uid) => {
            if (!isValidProfileId(uid)) return;
            const user = users[uid] || {};
            const name = sanitizeProfileName(user.username || user.displayName) || fallbackNames[uid];
            if (name) entries.push({ id: uid, name, kind: 'account', online: false });
          });
        }
      } catch (err) {
        // Search still returns online players if the database read fails.
      }
      try {
        const guests = snapshotValue(await rtdb.ref('guestProfiles').once('value'));
        if (guests && typeof guests === 'object') {
          Object.keys(guests).forEach((gid) => {
            if (!isGuestProfileId(gid)) return;
            const guest = guests[gid] || {};
            const name = sanitizeProfileName(guest.name);
            if (name) entries.push({ id: gid, name, kind: 'guest', online: false });
          });
        }
      } catch (err) {
        // Same graceful fallback as above.
      }
    } else {
      memoryGuests.forEach((guest, gid) => {
        entries.push({ id: gid, name: guest.name, kind: 'guest', online: false });
      });
    }
    directoryCache.at = Date.now();
    directoryCache.entries = entries;
    return entries;
  }

  // Find players by name. Online players need no database read. Exact matches
  // come first, then prefix matches, then partial matches.
  async function search(rawQuery, excludeId = null) {
    const query = sanitizeProfileName(rawQuery);
    if (!query) return [];
    const q = query.toLowerCase();
    const byId = new Map();

    onlineList().forEach((entry) => {
      if (!entry || !entry.id || !isValidProfileId(entry.id) || entry.id === excludeId) return;
      const name = sanitizeProfileName(entry.name);
      if (!name) return;
      byId.set(entry.id, {
        id: entry.id,
        name,
        kind: entry.kind === 'guest' ? 'guest' : 'account',
        online: true,
      });
    });

    const directory = await loadDirectory();
    directory.forEach((entry) => {
      if (!entry || entry.id === excludeId || byId.has(entry.id)) return;
      byId.set(entry.id, entry);
    });

    const scored = [];
    byId.forEach((profile) => {
      const low = profile.name.toLowerCase();
      if (!low.includes(q)) return;
      const rank = low === q ? 0 : (low.startsWith(q) ? 1 : 2);
      scored.push({ profile, rank });
    });
    scored.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      const onlineDiff = Number(Boolean(b.profile.online)) - Number(Boolean(a.profile.online));
      if (onlineDiff !== 0) return onlineDiff;
      return a.profile.name.localeCompare(b.profile.name);
    });
    return scored.slice(0, SEARCH_RESULT_LIMIT).map((entry) => entry.profile);
  }

  async function get(targetId) {
    const id = typeof targetId === 'string' ? targetId.trim() : '';
    if (!isValidProfileId(id)) return null;
    const onlineEntry = onlineList().find((entry) => entry && entry.id === id) || null;
    const isOnline = Boolean(onlineEntry && onlineEntry.online !== false);
    const rtdb = getRtdb();

    if (isGuestProfileId(id)) {
      let data = null;
      if (rtdb) {
        try {
          data = snapshotValue(await rtdb.ref(`guestProfiles/${id}`).once('value'));
        } catch (err) {
          data = null;
        }
      } else {
        data = memoryGuests.get(id) || null;
      }
      const name = sanitizeProfileName(data && data.name) || sanitizeProfileName(onlineEntry && onlineEntry.name);
      if (!name) return null;
      const matches = toCount(data && data.matches);
      const wins = toCount(data && data.wins);
      const losses = toCount(data && data.losses);
      return {
        id,
        name,
        kind: 'guest',
        online: isOnline,
        ranked: null,
        stats: {
          matches,
          wins,
          losses,
          winRate: matches ? Number(((wins / matches) * 100).toFixed(1)) : 0,
          kills: toCount(data && data.totalKills),
          top3Finishes: toCount(data && data.top3Finishes),
          bestPlacement: toCount(data && data.bestPlacement),
          bestScore: toCount(data && data.bestScore),
          lastMatch: toCount(data && data.lastMatch),
        },
        createdAt: toCount(data && data.createdAt),
        lastSeen: isOnline ? Date.now() : toCount(data && data.lastSeen),
      };
    }

    let user = null;
    let stats = null;
    if (rtdb) {
      try {
        const [userSnap, statsSnap] = await Promise.all([
          rtdb.ref(`users/${id}`).once('value'),
          rtdb.ref(`multiplayer/stats/${id}`).once('value'),
        ]);
        user = snapshotValue(userSnap);
        stats = snapshotValue(statsSnap);
      } catch (err) {
        user = null;
        stats = null;
      }
    }
    if (!user && !stats && !onlineEntry) return null;
    let name = sanitizeProfileName(user && user.username)
      || sanitizeProfileName(stats && stats.username)
      || sanitizeProfileName(onlineEntry && onlineEntry.name);
    // Skip the generated placeholder old stats records saved as username.
    if (name && name.toLowerCase() === fallbackUsername(id).toLowerCase()) name = null;
    if (!name) {
      name = sanitizeProfileName(await resolvePublicUsername(id)) || fallbackUsername(id);
    }

    const elo = Math.max(100, Math.floor(Number(user && user.elo) || 1000));
    const rankedWins = toCount(user && user.rankedWins);
    const rankedLosses = toCount(user && user.rankedLosses);
    const rankedGames = Math.max(toCount(user && user.rankedGames), rankedWins + rankedLosses);
    const matches = toCount(stats && stats.matches);
    const wins = toCount(stats && stats.wins);
    const losses = toCount(stats && stats.losses);
    return {
      id,
      name,
      kind: 'account',
      online: isOnline,
      ranked: {
        elo,
        rank: sanitizeProfileName(user && user.rank) || getRankForElo(elo),
        wins: rankedWins,
        losses: rankedLosses,
        games: rankedGames,
        lastMatch: toCount(user && user.lastRankedResultAt),
      },
      stats: {
        matches,
        wins,
        losses,
        winRate: matches ? Number(((wins / matches) * 100).toFixed(1)) : 0,
        kills: toCount(stats && stats.totalKills),
        top3Finishes: toCount(stats && stats.top3Finishes),
        bestPlacement: toCount(stats && stats.bestPlacement),
        bestScore: toCount(stats && stats.bestScore),
        lastMatch: toCount(stats && stats.lastMatch),
      },
      createdAt: toCount(user && user.createdAt),
      lastSeen: isOnline ? Date.now() : toCount(user && user.lastSeen),
    };
  }

  return { registerGuest, search, get };
}

module.exports = {
  isGuestProfileId,
  makeGuestProfileId,
  recordGuestMatch,
  createProfileService,
};

// lizardserver/names.js - shared public player name helpers.
//
// New accounts store `users/{uid}/username`. Older or partial account records
// can miss it, so fall back to other places that hold the same public name:
// multiplayer stats, the single-player leaderboard entry, the username index
// or a caller-supplied fallback. Never returns an email address.

const firebase = require('./firebase');

// Short cache: long enough to cut repeat lookups on reconnects, short enough
// that a username change shows up within a minute.
const NAME_CACHE_TTL_MS = 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 15 * 1000;
const MAX_CACHE_ENTRIES = 2000;
const nameCache = new Map();

function cacheEnabled() {
  return process.env.NODE_ENV !== 'test' && process.env.NAME_CACHE !== 'false';
}

function readCache(uid) {
  if (!cacheEnabled()) return undefined;
  const hit = nameCache.get(uid);
  if (!hit) return undefined;
  if (hit.expires <= Date.now()) {
    nameCache.delete(uid);
    return undefined;
  }
  return hit.name;
}

function writeCache(uid, name) {
  if (!cacheEnabled()) return;
  if (nameCache.size >= MAX_CACHE_ENTRIES) {
    // Drop the oldest entry (Map keeps insertion order).
    const first = nameCache.keys().next().value;
    if (first !== undefined) nameCache.delete(first);
  }
  nameCache.set(uid, {
    name: name || null,
    expires: Date.now() + (name ? NAME_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
  });
}

function clearNameCache() {
  nameCache.clear();
}

function sanitizeUsername(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || /[@＠]/.test(trimmed)) return null;
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9_. -]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20)
    .trim();
  return cleaned || null;
}

function fallbackUsername(uid) {
  const short = String(uid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 6);
  return short ? `Player_${short}` : 'Player';
}

function snapshotValue(snap) {
  if (!snap) return null;
  if (typeof snap.exists === 'function' && !snap.exists()) return null;
  return typeof snap.val === 'function' ? snap.val() : null;
}

async function readNameAt(rtdb, path) {
  try {
    return sanitizeUsername(snapshotValue(await rtdb.ref(path).once('value')));
  } catch (err) {
    return null;
  }
}

async function readIndexName(rtdb, uid) {
  try {
    const snap = await rtdb.ref('usernames').once('value');
    let found = null;
    if (snap && typeof snap.forEach === 'function') {
      snap.forEach((child) => {
        if (!found && child.val() === uid) found = sanitizeUsername(child.key);
      });
    } else {
      const raw = snapshotValue(snap);
      if (raw && typeof raw === 'object') {
        for (const [key, value] of Object.entries(raw)) {
          if (value === uid) {
            found = sanitizeUsername(key);
            if (found) break;
          }
        }
      }
    }
    return found;
  } catch (err) {
    return null;
  }
}

async function readAuthName(uid) {
  const adminClient = firebase.getAdmin();
  if (!adminClient || typeof adminClient.auth !== 'function') return null;
  try {
    const authApi = adminClient.auth();
    if (!authApi || typeof authApi.getUser !== 'function') return null;
    const record = await authApi.getUser(uid);
    return sanitizeUsername(record && record.displayName);
  } catch (err) {
    // Account may be deleted; use the caller fallback.
    return null;
  }
}

async function resolvePublicUsername(uid, fallback = null) {
  const safeFallback = sanitizeUsername(fallback);
  if (!uid || typeof uid !== 'string') return safeFallback;
  const cached = readCache(uid);
  if (cached !== undefined) return cached || safeFallback;
  const rtdb = firebase.getRtdb();
  if (!rtdb) return safeFallback;

  const placeholder = fallbackUsername(uid).toLowerCase();
  const isReal = (name) => Boolean(name) && name.toLowerCase() !== placeholder;

  // Fast path: most accounts have users/{uid}/username (one read).
  const direct = await readNameAt(rtdb, `users/${uid}/username`);
  if (isReal(direct)) {
    writeCache(uid, direct);
    return direct;
  }

  // Old or partial records: look at every other source in parallel so a
  // connection never waits on a long chain of database round trips.
  const [statsName, legacy, legacyDisplay, indexName, authName] = await Promise.all([
    readNameAt(rtdb, `multiplayer/stats/${uid}/username`),
    readNameAt(rtdb, `leaderboard/${uid}/username`),
    readNameAt(rtdb, `leaderboard/${uid}/displayName`),
    readIndexName(rtdb, uid),
    readAuthName(uid),
  ]);
  // Old stats records stored the generated Player_xxxxxx placeholder, so it is
  // skipped just like the direct username.
  const resolved = [statsName, legacy, legacyDisplay, indexName, authName].find(isReal) || null;
  writeCache(uid, resolved);
  return resolved || safeFallback;
}

module.exports = {
  sanitizeUsername,
  fallbackUsername,
  resolvePublicUsername,
  clearNameCache,
};

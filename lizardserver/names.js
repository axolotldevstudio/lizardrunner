// lizardserver/names.js - shared public player name helpers.
//
// New accounts store `users/{uid}/username`. Older or partial account records
// can miss it, so fall back to other places that hold the same public name:
// multiplayer stats, the single-player leaderboard entry, the username index
// or a caller-supplied fallback. Never returns an email address.

const firebase = require('./firebase');

function sanitizeUsername(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('@')) return null;
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9_. -]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20)
    .trim();
  return cleaned || null;
}

function fallbackUsername(uid) {
  const short = String(uid || '').slice(0, 6);
  return short ? `Player_${short}` : 'Player';
}

async function readNameAt(rtdb, path) {
  try {
    const snap = await rtdb.ref(path).once('value');
    if (!snap) return null;
    if (typeof snap.exists === 'function' && !snap.exists()) return null;
    const value = typeof snap.val === 'function' ? snap.val() : null;
    return sanitizeUsername(value);
  } catch (err) {
    return null;
  }
}

async function resolvePublicUsername(uid, fallback = null) {
  if (!uid || typeof uid !== 'string') return fallback;
  const rtdb = firebase.getRtdb();
  if (!rtdb) return fallback;

  const placeholder = fallbackUsername(uid).toLowerCase();
  const direct = await readNameAt(rtdb, `users/${uid}/username`);
  if (direct && direct.toLowerCase() !== placeholder) return direct;
  // Old stats records stored the generated Player_xxxxxx placeholder, so skip
  // it and keep looking for a real name.
  const statsName = await readNameAt(rtdb, `multiplayer/stats/${uid}/username`);
  if (statsName && statsName.toLowerCase() !== placeholder) return statsName;
  const legacy = await readNameAt(rtdb, `leaderboard/${uid}/username`);
  if (legacy) return legacy;
  const legacyDisplay = await readNameAt(rtdb, `leaderboard/${uid}/displayName`);
  if (legacyDisplay) return legacyDisplay;

  // `usernames/{name} = uid`: scan this small index for a reverse match.
  try {
    const snap = await rtdb.ref('usernames').once('value');
    let found = null;
    if (snap && typeof snap.forEach === 'function') {
      snap.forEach((child) => {
        if (!found && child.val() === uid) found = sanitizeUsername(child.key);
      });
    } else if (snap && typeof snap.val === 'function') {
      const raw = snap.val();
      if (raw && typeof raw === 'object') {
        for (const [key, value] of Object.entries(raw)) {
          if (value === uid) {
            found = sanitizeUsername(key);
            if (found) break;
          }
        }
      }
    }
    if (found) return found;
  } catch (err) {
    // Ignore index errors; caller gets the fallback.
  }

  // Last resort for real accounts: the Firebase Auth display name.
  const adminClient = firebase.getAdmin();
  if (adminClient && typeof adminClient.auth === 'function') {
    try {
      const authApi = adminClient.auth();
      if (authApi && typeof authApi.getUser === 'function') {
        const record = await authApi.getUser(uid);
        const authName = sanitizeUsername(record && record.displayName);
        if (authName) return authName;
      }
    } catch (err) {
      // Account may be deleted; use the caller fallback.
    }
  }
  return fallback;
}

module.exports = {
  sanitizeUsername,
  fallbackUsername,
  resolvePublicUsername,
};

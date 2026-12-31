// firebase.js — Auth + Realtime DB, scores via Firebase Cloud Function

import { initializeApp } from "https://www.gstatic.com/firebasejs/9.23.0/firebase-app.js";
import { getAnalytics, logEvent } from "https://www.gstatic.com/firebasejs/9.23.0/firebase-analytics.js";
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged,
  updateProfile
} from "https://www.gstatic.com/firebasejs/9.23.0/firebase-auth.js";
import {
  getDatabase, ref, get, set, query, orderByChild, limitToLast, update, runTransaction
} from "https://www.gstatic.com/firebasejs/9.23.0/firebase-database.js";

const SCORE_FUNCTION_URL = 'https://us-central1-tuatara-5767d.cloudfunctions.net/submitScore';

const firebaseConfig = {
  apiKey: "AIzaSyBL_5kSGqnBCmzCvwljFA8T1dV5ttXUC0c",
  authDomain: "tuatara-5767d.firebaseapp.com",
  databaseURL: "https://tuatara-5767d-default-rtdb.firebaseio.com",
  projectId: "tuatara-5767d",
  storageBucket: "tuatara-5767d.firebasestorage.app",
  messagingSenderId: "431162836563",
  appId: "1:431162836563:web:d8cdec7590c992f22668a6",
  measurementId: "G-YTXVNDH06T"
};

const app = initializeApp(firebaseConfig);
const analytics = getAnalytics(app);

// Send a small named event to Firebase Analytics. Safe to call anywhere: the
// helper never throws and does nothing when analytics is blocked.
window.fbTrack = function(name, params = {}) {
  try {
    logEvent(analytics, String(name || ''), params || {});
  } catch (e) {}
};
const auth = getAuth(app);
const db = getDatabase(app);

function getBackendBaseUrl() {
  const globalBackend = window.SERVER_CONFIG?.global || window.SERVER_CONFIG?.GLOBAL;
  if (globalBackend) return globalBackend;
  return window.CONFIG?.BACKEND_URL || 'http://localhost:3001';
}

function ownedObjectToSet(obj) {
  return new Set(Object.keys(obj || {}));
}

function ownedSetToObject(set) {
  const obj = {};
  set.forEach(id => obj[id] = true);
  return obj;
}

// Shared client rules (publicNames.js). Local fallbacks keep this module safe
// if it is ever loaded without the helper script.
const PUBLIC_NAMES = window.LRPublicNames || {};
const hasAtSign = PUBLIC_NAMES.containsEmail || ((value) => typeof value === 'string' && /[@＠]/.test(value));
const cleanAccountUsername = PUBLIC_NAMES.cleanAccountUsername || ((value) => {
  if (!value || typeof value !== 'string' || hasAtSign(value)) return null;
  const cleaned = value.trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20);
  return cleaned.length >= 2 ? cleaned : null;
});
const sanitizePublicUsername = PUBLIC_NAMES.sanitizePublicName || ((value) => {
  if (!value || typeof value !== 'string' || hasAtSign(value)) return null;
  const cleaned = value.trim().replace(/[^A-Za-z0-9_. -]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20).trim();
  return cleaned || null;
});

function normalizePublicUsername(value) {
  return sanitizePublicUsername(value);
}

// Account usernames allow letters, numbers, _ and - only (same rule as signup).
// Emails are rejected, never stripped into a mangled username.
function cleanUsername(value) {
  return cleanAccountUsername(value);
}

// Public name for the signed-in account. Read-only: older accounts can have
// no users/{uid}/username, so fall back to their Auth display name or their
// old single-player leaderboard entry. Never uses the email address.
async function resolveAccountUsername(user, data) {
  const stored = normalizePublicUsername(data && data.username);
  if (stored) return stored;
  const display = normalizePublicUsername(user && user.displayName);
  if (display) return display;
  try {
    const legacy = await get(ref(db, `leaderboard/${user.uid}`));
    const entry = legacy.val() || {};
    // Check each field on its own so an email in one field cannot hide a
    // valid legacy name in the other.
    const legacyName = normalizePublicUsername(entry.username) || normalizePublicUsername(entry.displayName);
    if (legacyName) return legacyName;
  } catch (e) {}
  const short = String((user && user.uid) || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 6);
  return short ? `Player_${short}` : 'Player';
}

async function publishSinglePlayerLeaderboardEntry(score) {
  if (!window.currentUser || !Number.isFinite(Number(score)) || Number(score) <= 0) {
    return null;
  }

  const uid = window.currentUser.uid;
  const nextScore = Number(score);

  try {
    const idToken = await window.fbGetIdToken();
    const backendUrl = getBackendBaseUrl();
    const res = await fetch(`${backendUrl.replace(/\/$/, '')}/score/singleplayer`, {
      method: 'POST',
      mode: 'cors',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        score: nextScore,
        uid,
        idToken,
        username: normalizePublicUsername(window.currentUser.username) || 'Player',
      })
    });

    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (err) {
      console.warn('[FB] Single-player leaderboard publish returned invalid JSON', { status: res.status, text });
    }

    if (!res.ok) {
      console.error('[FB] Failed to publish single-player leaderboard entry', { status: res.status, body: data });
      return null;
    }

    console.log('[FB] Single-player leaderboard entry published', { uid, score: nextScore, response: data });
    return data;
  } catch (err) {
    console.error('[FB] Failed to publish single-player leaderboard entry', err);
    return null;
  }
}

window.fbSaveUserData = async function(data = {}) {
  console.log('[FB] fbSaveUserData start', { uid: window.currentUser?.uid, data });
  if (!window.currentUser) return null;
  const uid = window.currentUser.uid;
  const payload = {};
  if (data.scales !== undefined) payload.scales = data.scales;
  if (data.bestScore !== undefined) payload.bestScore = data.bestScore;
  if (data.owned !== undefined) payload.owned = Array.isArray(data.owned)
    ? ownedSetToObject(new Set(data.owned))
    : ownedSetToObject(data.owned instanceof Set ? data.owned : new Set(Object.keys(data.owned || {})));
  if (data.equipped !== undefined) payload.equipped = data.equipped;
  if (Object.keys(payload).length === 0) return null;
  await update(ref(db, `users/${uid}`), payload);
  console.log('[FB] fbSaveUserData complete', { uid, payload });
  return payload;
};

// Read the signed-in player's saved data, including paid items granted by the
// server (paidOwned). Used by the store after a checkout redirect.
window.fbLoadUserData = async function() {
  if (!window.currentUser || !auth.currentUser) return null;
  const snap = await get(ref(db, `users/${window.currentUser.uid}`));
  const data = snap.val() || {};
  const owned = new Set([
    ...Object.keys(data.owned || {}),
    ...Object.keys(data.paidOwned || {}),
  ]);
  return { owned: [...owned], data };
};

window.fbSaveScales = async function(scales) {
  console.log('[FB] fbSaveScales', { scales });
  if (!window.currentUser) return null;
  return window.fbSaveUserData({
    scales,
    bestScore: window.LR?.best,
    owned: [...(window.LR?.owned || [])],
    equipped: window.LR?.equipped,
  });
};

// ── Auth state ────────────────────────────────────────────────────
// Resolves after Firebase has restored (or ruled out) a saved login. The
// multiplayer client waits for this before connecting so a page refresh can
// resume a live match as the signed-in account instead of a fresh guest id.
let resolveAuthReady;
// True while fbRegister is saving a new account.
let signingUp = false;
// False until the first auth state answer arrives (used for the home card).
window.fbAuthSettled = false;
window.fbAuthReady = new Promise((resolve) => { resolveAuthReady = resolve; });

onAuthStateChanged(auth, async (user) => {
  console.log('[FB] auth state changed', { uid: user?.uid, loggedIn: !!user });
  if (user) {
    const snap = await get(ref(db, `users/${user.uid}`));
    let data = snap.val() || {};
    // A brand-new signup may still be saving its record. Wait for it so the
    // name is the chosen username, not a placeholder.
    if (!cleanUsername(data.username) && signingUp) {
      for (let i = 0; i < 20 && signingUp; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      try {
        const fresh = await get(ref(db, `users/${user.uid}/username`));
        const freshName = cleanUsername(fresh.val());
        if (freshName) data = { ...data, username: freshName };
      } catch (e) {}
    }

    const serverOwned = ownedObjectToSet(data.owned || { classic: true, none: true });
    const serverEquipped = data.equipped || { skin: 'classic', trail: 'none', hat: 'none', powerup: 'none' };
    const username = await resolveAccountUsername(user, data);

    window.currentUser = {
      uid:       user.uid,
      username,
      joinedAt:  data.joinedAt,
      bestScore: data.bestScore || 0,
    };

    if (window.LR) {
      window.LR.scales = Math.max(data.scales ?? window.LR.scales, window.LR.scales);
      window.LR.best = data.bestScore ?? window.LR.best;
      window.LR.owned = new Set([...window.LR.owned, ...serverOwned]);
      window.LR.equipped = { ...window.LR.equipped, ...serverEquipped };
      localStorage.setItem('lizardrun_scales', String(window.LR.scales));
      localStorage.setItem('lizardrun_best',   String(window.LR.best));
      localStorage.setItem('lizardrun_owned',  JSON.stringify([...window.LR.owned]));
      localStorage.setItem('lizardrun_equipped', JSON.stringify(window.LR.equipped));
      document.querySelectorAll('#start-scales, #store-scales').forEach(el => {
        el.textContent = window.LR.scales;
      });
      console.log('[FB] synced user data from server', {
        uid: window.currentUser.uid,
        scales: window.LR.scales,
        best: window.LR.best,
        owned: [...window.LR.owned],
        equipped: window.LR.equipped,
      });
      window.fbSaveUserData({
        scales: window.LR.scales,
        bestScore: window.LR.best,
        owned: [...window.LR.owned],
        equipped: window.LR.equipped,
      }).catch(err => console.error('[FB] fbSaveUserData failed', err));
    }

    updateAuthUI(true);
    // The saved best may have come from another device; refresh the menu badge.
    try { window.refreshDailyUI?.(); } catch (e) {}

    if (window.multiplayer && typeof window.multiplayer.isConnected === 'function' && window.multiplayer.isConnected()) {
      console.log('[FB] user logged in, reconnecting multiplayer socket with auth');
      window.multiplayer.connect();
    }
  } else {
    console.log('[FB] user logged out');
    window.currentUser = null;
    updateAuthUI(false);
  }
  window.fbAuthSettled = true;
  try { window.refreshStartProfile?.(); } catch (e) {}
  resolveAuthReady?.(!!user);
});

function updateAuthUI(loggedIn) {
  document.querySelectorAll('.auth-logged-in').forEach(el =>
    el.classList.toggle('hidden', !loggedIn));
  document.querySelectorAll('.auth-logged-out').forEach(el =>
    el.classList.toggle('hidden', loggedIn));
  const publicName = loggedIn && window.currentUser
    ? (normalizePublicUsername(window.currentUser.username) || 'Player')
    : '';
  if (loggedIn && window.currentUser) {
    document.querySelectorAll('.auth-username').forEach(el =>
      el.textContent = publicName);
  }
  // The login panel is collapsed into a small pill. Show the username there
  // when signed in, and the original prompt when signed out.
  document.querySelectorAll('.account-label').forEach(el => {
    if (loggedIn && window.currentUser) el.textContent = publicName;
    else if (el.dataset.loggedOut) el.textContent = el.dataset.loggedOut;
  });
}

// ── Register ──────────────────────────────────────────────────────
window.fbRegister = async function(email, password, username) {
  const raw = String(username || '').trim();
  if (hasAtSign(raw)) throw new Error('Use a username, not an email address.');
  const clean = raw.replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 20);
  console.log('[FB] fbRegister start', { username: clean });
  if (clean.length < 2) throw new Error('Username must be at least 2 characters');

  const taken = await get(ref(db, `usernames/${clean.toLowerCase()}`));
  if (taken.exists()) throw new Error('Username already taken — pick another');

  signingUp = true;
  try {
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    const user = cred.user;
    const uid  = user.uid;

    await updateProfile(user, {
      displayName: clean,
    });

    await set(ref(db, `users/${uid}`), {
      username:  clean,
      email,
      joinedAt:  Date.now(),
      bestScore: 0,
      scales:    0,
      owned:     { classic: true, none: true },
      equipped:  { skin: 'classic', trail: 'none', hat: 'none', powerup: 'none' },
      timezone:  Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown',
    });
    // Claim the username with a transaction so two people cannot take the same
    // name at the same time. The database rules also reject taking a name that
    // belongs to another account.
    const claim = await runTransaction(ref(db, `usernames/${clean.toLowerCase()}`), (current) => {
      if (current === null) return uid;
      return undefined; // abort: already taken
    });
    if (!claim.committed) {
      // Another auth event may have claimed this name for the same account.
      let owned = false;
      try {
        const check = await get(ref(db, `usernames/${clean.toLowerCase()}`));
        owned = Boolean(check.exists() && check.val() === uid);
      } catch (e) {}
      if (!owned) throw new Error('Username already taken — pick another');
    }
    console.log('[FB] fbRegister success', { uid, username: clean });
    window.fbTrack?.('sign_up', { method: 'email' });

    // The auth listener can run before the database record is saved. Patch the
    // name here so the home screen shows the chosen username at once.
    if (window.currentUser && window.currentUser.uid === uid) {
      window.currentUser.username = clean;
      updateAuthUI(true);
    }
    try { window.refreshStartProfile?.(); } catch (e) {}
  } finally {
    signingUp = false;
  }
};

// ── Login ─────────────────────────────────────────────────────────
window.fbLogin = async function(email, password) {
  console.log('[FB] fbLogin attempt');
  const result = await signInWithEmailAndPassword(auth, email, password);
  console.log('[FB] fbLogin success', { uid: result.user.uid });
  window.fbTrack?.('login', { method: 'email' });
  return result;
};

// ── Password reset ───────────────────────────────────────────────
// Sends a reset link to the email. Works when the player is logged out.
window.fbResetPassword = async function(email) {
  const clean = String(email || '').trim();
  if (!clean) throw new Error('Type your email first, then press Forgot password.');
  console.log('[FB] fbResetPassword request');
  await sendPasswordResetEmail(auth, clean);
  return true;
};

// ── Logout ────────────────────────────────────────────────────────
window.fbLogout = async function() {
  console.log('[FB] fbLogout attempt');
  await signOut(auth);
  console.log('[FB] fbLogout success');
};

window.fbGetIdToken = async function() {
  if (!auth.currentUser) return null;
  return auth.currentUser.getIdToken(true);
};

// ── Submit score via Firebase Cloud Function (secure) ───────
window.fbSubmitScore = async function(score) {
  console.log('[FB] fbSubmitScore', { score });
  if (!window.currentUser || score <= 0) return null;

  const previousBest = Number(window.currentUser?.bestScore || 0);
  const scoreValue = Number(score);

  try {
    // Fresh ID token proves this is a real logged-in user
    const idToken = await auth.currentUser.getIdToken(true);
    console.log('[FB] Score submit request', { url: SCORE_FUNCTION_URL, method: 'POST', uid: window.currentUser.uid, score });

    const res = await fetch(SCORE_FUNCTION_URL, {
      method: 'POST',
      mode: 'cors',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        score,
        idToken,
        uid:      window.currentUser.uid,
        username: normalizePublicUsername(window.currentUser.username) || 'Player',
      }),
    });

    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch (err) {
      console.error('[FB] Score submit invalid JSON response', { status: res.status, text });
      return null;
    }

    if (!res.ok) {
      console.error('[FB] Score rejected', { status: res.status, body: data });
      return null;
    }

    const newBest = Number(data.newBest || 0);
    const isNewBest = newBest > previousBest && scoreValue >= newBest;
    console.log('[FB] Score submit success', {
      uid: window.currentUser.uid,
      newScales: data.newScales,
      newBest,
      earnedScales: data.earnedScales,
      previousBest,
      isNewBest
    });

    // Update local state from server response
    window.LR.scales = data.newScales;
    window.LR.best   = newBest;
    localStorage.setItem('lizardrun_scales', String(data.newScales));
    localStorage.setItem('lizardrun_best',   String(newBest));
    document.querySelectorAll('#start-scales, #store-scales').forEach(el => {
      el.textContent = data.newScales;
    });

    if (isNewBest) {
      await publishSinglePlayerLeaderboardEntry(scoreValue);
    }

    window.currentUser.bestScore = newBest;

    return data;
  } catch (e) {
    console.error('[FB] Score submit failed', e.message);
    return null;
  }
};

// ── Fetch leaderboard ─────────────────────────────────────────────
window.fbFetchTopScores = async function(limit = 10) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 20));
  const cleanRows = (list) => (Array.isArray(list) ? list : [])
    .map((e) => ({
      username: normalizePublicUsername(e && e.username) || 'Player',
      score: Number(e && e.score) || 0,
      uid: e && e.uid ? String(e.uid) : '',
    }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, safeLimit);

  // The game server also resolves names for old rows. Fall back to a direct
  // database read if the game server is unreachable.
  try {
    const backendUrl = getBackendBaseUrl();
    const res = await fetch(`${backendUrl.replace(/\/$/, '')}/leaderboard/singleplayer?limit=${safeLimit}`, {
      method: 'GET',
      mode: 'cors',
    });
    if (res.ok) {
      const rows = cleanRows(await res.json());
      if (rows.length) return rows;
    }
  } catch (err) {
    console.warn('[FB] Server single-player leaderboard failed, using database:', err);
  }

  try {
    const q = query(ref(db, 'leaderboard'), orderByChild('score'), limitToLast(safeLimit));
    const snap = await get(q);
    if (!snap.exists()) return [];
    const entries = Object.entries(snap.val() || {}).map(([uid, e]) => ({
      username: normalizePublicUsername(e && e.username) || normalizePublicUsername(e && e.displayName) || 'Player',
      score: Number(e && e.score) || 0,
      uid: (e && e.uid) || uid,
    }));
    return cleanRows(entries);
  } catch (fallbackErr) {
    console.error('[FB] Single-player leaderboard fetch failed:', fallbackErr);
    return [];
  }
};

window.fbFetchMultiplayerLeaderboard = async function(limit = 10) {
  const backendUrl = getBackendBaseUrl();
  const res = await fetch(`${backendUrl.replace(/\/$/, '')}/leaderboard/multiplayer?limit=${limit}`, {
    method: 'GET',
    mode: 'cors'
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const rows = await res.json();
  return Array.isArray(rows)
    ? rows.slice(0, limit).map((row) => ({
      ...row,
      username: normalizePublicUsername(row && row.username) || 'Player',
    }))
    : [];
};
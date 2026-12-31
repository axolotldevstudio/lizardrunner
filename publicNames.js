// publicNames.js — shared rules for names shown to other players.
// Works in the browser (window.LRPublicNames) and in tests (module.exports).
// An email address is never a valid public username.

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LRPublicNames = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const MAX_PUBLIC_NAME = 20;
  const AT_SIGN_RE = /[@＠]/;

  function containsEmail(value) {
    return typeof value === 'string' && AT_SIGN_RE.test(value);
  }

  // Account usernames (signup, users/{uid}/username): letters, numbers, _ and -.
  function cleanAccountUsername(value) {
    if (!value || typeof value !== 'string' || containsEmail(value)) return null;
    const cleaned = value.trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, MAX_PUBLIC_NAME);
    return cleaned.length >= 2 ? cleaned : null;
  }

  // Public display names (legacy accounts, guests, boards, profiles): plain
  // text with letters, numbers, spaces and _ - . only. Emails return null.
  function sanitizePublicName(value) {
    if (!value || typeof value !== 'string' || containsEmail(value)) return null;
    const cleaned = value.trim()
      .replace(/[^A-Za-z0-9_. -]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_PUBLIC_NAME)
      .trim();
    return cleaned || null;
  }

  function displayName(value, fallback = 'Player') {
    // The fallback is a public name too, so sanitize it before display.
    return sanitizePublicName(value) || sanitizePublicName(fallback) || 'Player';
  }

  return {
    MAX_PUBLIC_NAME,
    containsEmail,
    cleanAccountUsername,
    sanitizePublicName,
    displayName,
  };
});

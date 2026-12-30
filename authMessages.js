// authMessages.js — plain-language login, register and password reset messages.
// Firebase errors look like "Firebase: Error (auth/invalid-email)." This file
// turns each error code into one short sentence a player can understand.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LRAuthMessages = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const MESSAGES = {
    'auth/invalid-email': 'That email address does not look right. Check it and try again.',
    'auth/missing-email': 'Type your email first.',
    'auth/missing-password': 'Type your password first.',
    'auth/user-not-found': 'Email or password is wrong.',
    'auth/wrong-password': 'Email or password is wrong.',
    'auth/invalid-credential': 'Email or password is wrong.',
    'auth/invalid-login-credentials': 'Email or password is wrong.',
    'auth/email-already-in-use': 'That email already has an account. Log in instead.',
    'auth/weak-password': 'Use a password with at least 6 characters.',
    'auth/too-many-requests': 'Too many tries. Wait a minute, then try again.',
    'auth/network-request-failed': 'No network. Check your connection and try again.',
    'auth/user-disabled': 'This account is turned off. Contact us for help.',
    'auth/operation-not-allowed': 'Email login is off right now. Try again later.',
    'auth/missing-continue-uri': 'Password reset is not ready yet. Try again in a moment.',
    'auth/unauthorized-continue-uri': 'Password reset is not ready yet. Try again in a moment.'
  };

  // Errors thrown by this site's own code have no Firebase code. Show their
  // text as it is. Anything else gets one safe, general sentence.
  function getAuthErrorMessage(error) {
    if (!error) return 'Something went wrong. Try again.';
    const code = typeof error === 'string' ? error : (error.code || '');
    if (code && MESSAGES[code]) return MESSAGES[code];
    const text = typeof error === 'string' ? error : (error.message || '');
    if (text && !/^Firebase:|^auth\//i.test(text)) return text;
    return 'Something went wrong. Try again.';
  }

  function isValidEmail(value) {
    const email = String(value || '').trim();
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
  }

  return { getAuthErrorMessage, isValidEmail };
});

// rewards.js — pure helpers for solo run rewards (milestones and pickups).
// Used by game.js and tested by lizardserver/tests/rewards.test.js.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LRRewards = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const MILESTONE_STEP = 100;
  const MILESTONE_SCALES = 2;
  const MAX_SHIELD_HITS = 2;

  const GOLDEN_PICKUP = { type: 'goldscale', scales: 5, points: 25, shieldHits: 0, label: '+5 scales', sound: 'bonus' };
  const SHIELD_PICKUP = { type: 'shield', scales: 0, points: 0, shieldHits: 1, label: '+1 shield', sound: 'shield' };

  // Pickups come in a repeating order: golden, shield, golden.
  // One in three pickups is a blue shield pickup that adds a shield hit.
  function pickupTypeForIndex(index) {
    if (!Number.isFinite(index) || index < 0) return 'goldscale';
    return (index % 3 === 1) ? 'shield' : 'goldscale';
  }

  // Returns a fresh copy so callers can not change the shared defaults.
  function pickupReward(type) {
    return type === 'shield' ? { ...SHIELD_PICKUP } : { ...GOLDEN_PICKUP };
  }

  // How many distance milestones a score has reached: 99 -> 0, 100 -> 1, 250 -> 2.
  function milestonesReached(score, step = MILESTONE_STEP) {
    const value = Number(score);
    const size = Number(step);
    if (!Number.isFinite(value) || !Number.isFinite(size) || size <= 0 || value <= 0) return 0;
    return Math.floor(value / size);
  }

  // Shield hits add up to a small cap so shields never stack without limit.
  function clampShieldHits(current, add = 1, max = MAX_SHIELD_HITS) {
    const base = Number.isFinite(Number(current)) ? Math.max(0, Math.floor(Number(current))) : 0;
    const extra = Number.isFinite(Number(add)) ? Math.max(0, Math.floor(Number(add))) : 0;
    const cap = Number.isFinite(Number(max)) ? Math.max(0, Math.floor(Number(max))) : MAX_SHIELD_HITS;
    return Math.min(cap, base + extra);
  }

  return {
    MILESTONE_STEP,
    MILESTONE_SCALES,
    MAX_SHIELD_HITS,
    pickupTypeForIndex,
    pickupReward,
    milestonesReached,
    clampShieldHits,
  };
});

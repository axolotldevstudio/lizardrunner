const rewards = require('../../rewards');

describe('solo run rewards', () => {
  test('100m milestones count up correctly', () => {
    expect(rewards.milestonesReached(0)).toBe(0);
    expect(rewards.milestonesReached(99)).toBe(0);
    expect(rewards.milestonesReached(100)).toBe(1);
    expect(rewards.milestonesReached(250)).toBe(2);
    expect(rewards.milestonesReached(1000)).toBe(10);
    expect(rewards.milestonesReached('not-a-number')).toBe(0);
    expect(rewards.milestonesReached(100, 0)).toBe(0);
  });

  test('pickups repeat golden, shield, golden and give the right reward', () => {
    const types = Array.from({ length: 7 }, (_, i) => rewards.pickupTypeForIndex(i));
    expect(types).toEqual([
      'goldscale', 'shield', 'goldscale',
      'goldscale', 'shield', 'goldscale',
      'goldscale',
    ]);
    expect(rewards.pickupTypeForIndex(-1)).toBe('goldscale');

    const gold = rewards.pickupReward('goldscale');
    expect(gold).toMatchObject({ scales: 5, points: 25, shieldHits: 0, label: '+5 scales', sound: 'bonus' });
    const shield = rewards.pickupReward('shield');
    expect(shield).toMatchObject({ scales: 0, points: 0, shieldHits: 1, label: '+1 shield', sound: 'shield' });

    // Rewards are fresh copies, so one caller can not change the defaults.
    gold.scales = 999;
    expect(rewards.pickupReward('goldscale').scales).toBe(5);
  });

  test('shield hits add up to a cap of two', () => {
    expect(rewards.clampShieldHits(0, 1)).toBe(1);
    expect(rewards.clampShieldHits(1, 1)).toBe(2);
    expect(rewards.clampShieldHits(2, 1)).toBe(2);
    expect(rewards.clampShieldHits(undefined, 1)).toBe(1);
    expect(rewards.clampShieldHits(1, -5)).toBe(1);
    expect(rewards.MAX_SHIELD_HITS).toBe(2);
    expect(rewards.MILESTONE_STEP).toBe(100);
    expect(rewards.MILESTONE_SCALES).toBe(2);
  });
});

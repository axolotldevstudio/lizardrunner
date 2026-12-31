const Player = require('../player');
const { TEMP_START, BURROW_CHILL_FLOOR } = require('../constants');

describe('burrow cooling', () => {
  test('a full burrow chills the lizard only to the green zone floor', () => {
    const player = new Player('uid-burrow', { id: 'socket-burrow' });
    player.temp = TEMP_START;
    player.applyInput({ type: 'burrow' });
    expect(player.inBurrow).toBe(true);

    for (let i = 0; i < 90; i++) player.tick();

    expect(player.inBurrow).toBe(false);
    expect(player.alive).toBe(true);
    expect(player.temp).toBeGreaterThanOrEqual(BURROW_CHILL_FLOOR);
    expect(player.temp).toBeLessThan(TEMP_START);
  });

  test('a hot lizard still cools at the normal burrow rate', () => {
    const player = new Player('uid-hot', { id: 'socket-hot' });
    player.temp = 25;
    player.applyInput({ type: 'burrow' });

    for (let i = 0; i < 90; i++) player.tick();

    expect(player.alive).toBe(true);
    expect(player.temp).toBeCloseTo(25 - 7.2, 1);
  });

  test('burrowing does not cool a lizard that is already below the safe zone', () => {
    const player = new Player('uid-cold', { id: 'socket-cold' });
    player.temp = 10;
    player.applyInput({ type: 'burrow' });
    player.tick();
    expect(player.temp).toBe(10);
  });
});

// Guest and bot players must never create Firebase multiplayer stats entries.
const firebase = require('../firebase');
const Player = require('../player');
const { Bot } = require('../bot');
const { submitMatchResults } = require('../stats');

function makeGuest(socketId, name = 'Lizard1234') {
  const player = new Player(null, { id: socketId }, name);
  player.isGuest = true;
  return player;
}

describe('match stats for guests and bots', () => {
  beforeAll(() => {
    process.env.NODE_ENV = 'test';
    firebase.initFirebase();
  });

  test('a guest-only casual match writes nothing to the database', async () => {
    const guest = makeGuest('socket-guest-only');
    const bot = Bot.create(() => 0.2);
    await submitMatchResults('match_guest_only', [guest, bot], [bot.id]);

    const rtdb = firebase.getRtdb();
    const snap = await rtdb.ref('multiplayer').once('value');
    expect(snap.exists()).toBe(false);
  });

  test('only the signed-in player is tracked when a guest or bot is in the match', async () => {
    const real = new Player('uid-real-player', { id: 'socket-real' }, 'RealPlayer');
    const guest = makeGuest('socket-guest-with-real');
    const bot = Bot.create(() => 0.2);

    await submitMatchResults('match_mixed', [real, guest, bot], [real.id]);

    const rtdb = firebase.getRtdb();
    const realEntry = await rtdb.ref('multiplayer/players/uid-real-player/matches/match_mixed').once('value');
    const guestEntry = await rtdb.ref('multiplayer/players/socket-guest-with-real').once('value');
    const matchDoc = await rtdb.ref('multiplayer/matches/match_mixed').once('value');

    expect(realEntry.exists()).toBe(true);
    expect(guestEntry.exists()).toBe(false);
    expect(matchDoc.exists()).toBe(true);
    expect(matchDoc.val().playerCount).toBe(1);
  });
});

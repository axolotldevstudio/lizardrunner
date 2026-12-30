# Lizard Runner

Lizard Runner is a free browser survival game made by Axolotl Studios. You are a lizard running down four lanes. Sun and shade zones change your body temperature. Rats, stoats and cats want you dead. Keep the temperature bar in the green zone and survive as long as you can.

Play at [lizardrunner.xyz](https://lizardrunner.xyz/). It runs on desktop and on phones in landscape.

## Features

- Solo endless run with a saved best score and scales (the free in-game currency).
- Daily Challenge: one seeded run per UTC day, plus a streak and three daily missions.
- Multiplayer: casual matches (bots fill an empty seat) and human-only ranked matches with an Elo rating.
- Multiplayer Frenzy overtime: when the 5-minute match clock ends, hazards get faster and denser, thermal zones hit harder and score doubles for up to 45 seconds.
- Solo dodge combo: chain close passes for up to +25 points each. Golden scales appear now and then for +5 scales and +25 points.
- Store: skins, trails, hats and perks bought with scales.
- Hide control hints option for players who know the keys.
- Newgrounds build: solo play offline, no ads, no accounts, casual multiplayer on demand.

## Controls

- `Arrow Up` / `W` — move up one lane
- `Arrow Down` / `S` — move down one lane
- `Arrow Right` — burst (fast dash, adds heat)
- `Space` — burrow (hide and cool down)
- `Shift` — sprint (drains energy, adds heat)
- `J` — jump over ground hazards
- `A` / `F` / `P` — attack, flick a predator, push (multiplayer)
- `Esc` or `P` — pause (solo only)
- `F3` — performance panel

## Project structure

- `index.html` — main game page and auth UI
- `game.js` — p5.js game loop, rendering, solo and multiplayer client logic
- `multiplayer.js` — socket connection, match search and socket events
- `serverManager.js` — server health checks, latency choice and failover
- `store.js` — store items and purchases
- `authMessages.js` — plain-language login, register and reset messages
- `audio.js` — Web Audio sound effects (no audio files)
- `leaderboard.js`, `multiplayerRender.js`, `monitor.js` — leaderboard UI, opponent layout, error reporting
- `lizardserver/` — authoritative Socket.IO match server, bots, matchmaking and tests
- `newgrounds/` — Newgrounds build output and upload guide
- `scripts/` — Newgrounds build, share image, IndexNow ping
- `pages.css`, `style.css`, `premium-store.css` — page and game styles
- Info pages: `how-to-play.html`, `tips.html`, `about.html`, `contact.html`, `privacy.html`, `blog/`, `404.html`

## Tests

```bash
node --check game.js
node scripts/build-newgrounds.mjs
cd lizardserver && npm run test:node --silent   # quick node tests
cd lizardserver && npx jest --silent            # full server test suite
```

## Multiplayer server

`lizardserver/server.js` is the authoritative match server: it runs the match loop, hazards, thermal zones, bots, ranked Elo updates and leaderboard endpoints. The client checks `/health` and fails over to another server if the active one drops.

Environment variables for `lizardserver/.env`: `PORT`, `NODE_ENV`, `ALLOWED_ORIGINS`, `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, `FIREBASE_DATABASE_URL`. Do not commit real keys.

## Notes

- Firebase is used for optional accounts, saved progress, leaderboards and ranked play.
- Do not commit private keys or service account credentials. Only public Firebase web config belongs in `firebase.js`.
- The site is hosted on Cloudflare Pages. Push to `main` deploys it. A top-level `404.html` makes unknown paths return a real 404 page.
- The AWS game server updates itself from `main` with the `lizard-auto-update.timer` systemd timer.

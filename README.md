# Lizard Runner

Lizard Runner is a browser-based multiplayer survival game built with p5.js and Socket.IO.
Players dodge hazards, manage temperature, and compete in short matches while the server authoritatively updates state and resolves player interactions.

## Game Overview

- Fast-paced lane-based survival gameplay.
- Multiplayer matches are server-authoritative, with the server broadcasting player state and hazards.
- The game is designed to render smoothly on the client while the server handles match logic, collisions, and state synchronization.

## Controls

- `Arrow Up` / `W` — move up one lane
- `Arrow Down` / `S` — move down one lane
- `Space` — burrow
- `Shift` — sprint
- `P` — push opponent
- `F` — flick predator
- `J` — jump
- `→` — burst

## Multiplayer

The multiplayer experience uses Socket.IO to connect the browser client to a backend match server.

Key multiplayer files:

- `multiplayer.js` — client connection flow, match search, cancel, and socket event handling
- `serverManager.js` — client-side server health checks, latency selection, and failover logic
- `serverConfig.js` — server URL configuration for available multiplayer backends
- `lizardserver/server.js` — authoritative multiplayer server, matchmaking, and state broadcasting
- `lizardserver/game.js` — server-side match loop, obstacle spawning, and match resolution

### Server discovery

- The client checks server health via `/health` and picks the best available endpoint.
- If the active server disconnects, the client attempts automatic failover to another available server.

### Matchmaking

- Players search for a match using `find_match`.
- The server groups waiting players and starts a match once enough players are available.
- The client keeps a small queue and renders incoming server updates while preserving responsive local visuals.

## Project Structure

- `index.html` — main game page
- `game.js` — core p5 game logic, rendering, and single/multiplayer handling
- `multiplayer.js` — multiplayer UI and socket integration
- `serverManager.js` — client server selection and health checks
- `store.js` — in-game store logic
- `style.css` — game styling
- `lizardserver/` — multiplayer backend and server tests

## Notes

- The game uses Firebase for optional profile and leaderboard integration.
- Do not commit private Firebase keys or service account credentials to the frontend.
- For local testing, set `window.CONFIG.IS_DEV` or use `localhost` to enable development behavior.

## Want to contribute?

- Improve multiplayer smoothness by tuning server broadcast cadence and client interpolation.
- Add additional powerups, hazards, or match modes.
- Polish the UI and HUD for multiplayer feedback.


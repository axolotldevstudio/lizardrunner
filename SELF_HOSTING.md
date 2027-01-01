# Self-hosting the Lizard Runner multiplayer server

You can run the game server on a small home machine. The server is one Node
process with no database of its own (Firebase holds the data) and no build step
at runtime. A laptop or mini PC with an Intel N100 and 4 GB RAM on Ubuntu Server
is enough for this game at small and medium traffic.

## Is an N100 with 4 GB enough?

Yes, for a home or community server. The work per match is tiny:

- One match ticks 12.5 times per second. A tick updates two to four lizards,
  a handful of hazards and zones, and builds one small JSON state.
- The server is event driven. It sleeps between ticks and timer callbacks.
- Each live match uses roughly a few hundred KB of memory. The base process
  uses about 100 MB RSS.
- Bandwidth is small: a state message is a few hundred bytes, sent about
  12.5 times per second per match (plus a little WebSocket framing).

Rough guide (N100, wired Ethernet):

- 10-20 players at once (5-10 casual 1v1 matches plus lobbies): comfortable.
- 50-100 players at once: likely fine for CPU, but home upload bandwidth and
  the N100's single-core speed become the limit. Watch `avgTickWorkMs` and the
  WebSocket ping in the client performance overlay (`?debug=1` or F3).
- The usual first limits are home internet upload speed, Wi-Fi latency and
  power cuts, not the CPU.

A few practical tips for laptop hosting:

1. Use wired Ethernet, not Wi-Fi. Wi-Fi adds jitter that players feel as lag.
2. Keep the lid open (or set `HandleLidSwitch=ignore` in `logind.conf`) so the
   machine does not sleep. Disable automatic suspend in Ubuntu Server.
3. Use a UPS or a small battery if power cuts are common. A sudden power loss
   also corrupts SD cards/SSDs less often when the machine is shut down cleanly.
4. Do not expose port 3001 straight to the internet from home. Use Cloudflare
   Tunnel or Tailscale Funnel so you get HTTPS/WSS without opening router ports.
5. Limit the Node heap (the included PM2 and systemd files cap it at 1024 MB
   heap / 1200 MB memory) and keep logs quiet (`VERBOSE_LOGS` off).
6. Put the machine somewhere with airflow; the N100 is low power but a closed
   laptop cabinet still gets hot.

## What you need

- Ubuntu Server on the N100 machine, with Node.js 18 or newer (`node -v`).
- The repository on the machine, for example `/home/ubuntu/lizardrunner`.
- A Firebase service account with Realtime Database access (same project as
  the website).
- A public HTTPS address for the server. Browsers block an HTTPS page from
  opening an insecure `ws://` connection, so use a tunnel or TLS certificate.

## 1. Configure the server

```bash
cd /home/ubuntu/lizardrunner/lizardserver
npm ci --omit=dev
cp .env.example .env
nano .env
```

Fill in `.env`:

- `FIREBASE_DATABASE_URL` and the Firebase credential fields.
- `SERVER_REGION=laptop` (or any short name you like).
- `ALLOWED_ORIGINS=https://lizardrunner.xyz,https://www.lizardrunner.xyz`
- `TRUST_PROXY=loopback` if you use Cloudflare Tunnel, Tailscale Funnel or a
  local reverse proxy. Both tunnels connect from 127.0.0.1, so this lets rate
  limits see the real visitor IP. Leave it blank for direct access.
- Leave `PORT=3001`, `SERVER_TICK_MS=80` and `STATE_BROADCAST_EVERY_TICKS=1`.

Test it by hand:

```bash
node server.js
# open another terminal:
curl http://127.0.0.1:3001/health
curl http://127.0.0.1:3001/status
```

Stop it with Ctrl+C (the server now shuts down cleanly on SIGTERM/SIGINT).

## 2. Give it a public HTTPS address

Option A: Cloudflare Tunnel (free, works with your domain)

```bash
# install cloudflared (see Cloudflare docs for the Ubuntu package)
cloudflared tunnel login
cloudflared tunnel create lizard-mp
cloudflared tunnel route dns lizard-mp mp.lizardrunner.xyz
cloudflared tunnel run --url http://127.0.0.1:3001 lizard-mp
```

Then install it as a service so it starts on boot:

```bash
sudo cloudflared service install
sudo systemctl enable --now cloudflared
```

Option B: Tailscale Funnel

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
sudo tailscale funnel 3001 on
```

Tailscale gives you a `https://<machine>.<tailnet>.ts.net` address. The current
production server uses this style of address. Tailscale Funnel also connects
to Node from 127.0.0.1, so set `TRUST_PROXY=loopback` in `.env` for it too.

After you have the address, open `serverConfig.js` in the repo root and point
the `global` (or a new region) entry at it, then deploy the website. The website
must be served over HTTPS and the server address must be `https://...`.

## 3. Start on boot

Pick one of these, not both.

PM2 (simple, also used on the current AWS server):

```bash
cd /home/ubuntu/lizardrunner/lizardserver
sudo npm i -g pm2
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup   # run the command it prints
```

systemd (no extra runtime):

```bash
sudo cp deploy/lizard-runner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now lizard-runner
journalctl -u lizard-runner -f
```

## 4. Updating the server

```bash
cd /home/ubuntu/lizardrunner
git pull --ff-only
cd lizardserver
npm ci --omit=dev
# PM2 (re-reads ecosystem.config.cjs so changed memory limits apply):
pm2 startOrRestart ecosystem.config.cjs --update-env
# or systemd:
sudo systemctl restart lizard-runner
```

The server now stops matches and lobbies cleanly on restart. Players get
disconnected and can rejoin; a match in progress does not carry over a restart.

## 5. Watching health

- `GET /health` - tiny check: `{ status, ts, uptime, matches }`.
- `GET /status` - connected players, live matches, rooms, queue counts,
  `avgTickWorkMs`, `stateHz`, memory and CPU load.
- `pm2 logs lizard-runner` or `journalctl -u lizard-runner -f`.
- `GET /status` `avgTickWorkMs` should stay well below 80 ms (the tick budget).
  If it climbs with many matches, the machine is overloaded.

## 6. Security and maintenance notes

- Never commit `.env` or Firebase private keys.
- Keep `ALLOWED_ORIGINS` to your real sites. Newgrounds origins are already
  allowed by the server code for the NG build.
- Keep the OS and Node updated (`sudo apt update && sudo apt upgrade`).
- Back up the `.env` file somewhere safe. All game data lives in Firebase, so
  there is no local database to back up.
- If you use `TRUST_PROXY`, only run the server behind a proxy that overwrites
  the `X-Forwarded-For` header; otherwise clients could fake their IP.
- Close port 3001 in the router/UFW. Let only the tunnel reach it.

## Expected resource use

| Item | Idle | 10 concurrent players |
| --- | --- | --- |
| Node RSS | ~90-110 MB | ~120-160 MB |
| CPU | near 0% | a few % of one core on N100 |
| Disk | logs only | logs only |
| Network | keepalive pings | ~5-15 KB/s per player |

The server also drops old rate-limit records, old board caches and empty
lobbies on a one-minute sweep, so memory stays flat over long uptimes.

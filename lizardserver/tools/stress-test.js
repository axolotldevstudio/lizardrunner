#!/usr/bin/env node
'use strict';

// Lizard Runner stress test.
//
// Serve mode starts the normal server in test mode, so Firebase is replaced by
// an in-memory stand-in and no production data is read or written:
//
//   node tools/stress-test.js serve 3002
//
// Load mode opens guest players in steps and keeps them playing 1v1 casual
// matches. Each step prints one line of measured numbers: the real state rate
// per player (12.5 Hz is the target), tick work, server and client memory,
// CPU use (Linux only), message latency and stalls.
//
//   node tools/stress-test.js load --url http://127.0.0.1:3002 \
//     --add 100,200,400,800 --settle 10 --hold 8 --server-pid 12345
//
// Linux tips:
// - Raise the open-file soft limit first (ulimit -n 65535) when you expect
//   more than about 900 connections per process.
// - Pin the server and the bots to different cores (taskset -c 1 for serve,
//   taskset -c 0 for load) so both get a full core.
// - Pass --server-pid <pid> (the serve process prints it) to see server CPU%.

const http = require('http');
const fs = require('fs');
const os = require('os');
const { LANE_COUNT, TRACK_PLAYER_X } = require('../constants');

const CLOCK_TICKS_PER_SECOND = 100; // Linux USER_HZ

const argv = process.argv.slice(2);
const mode = argv[0] || 'help';

const counters = {
  connectErrors: 0,
  statusErrors: 0,
  disconnects: 0,
  playerStarts: 0, // match_start events: two per 1v1 match
  playerEnds: 0, // match_end events: two per 1v1 match
  states: 0,
  stateBytes: 0,
  stateBytesSamples: 0,
  latencySumMs: 0,
  latencyCount: 0,
  inputsSent: 0,
  deathReasons: {},
  // Only for the current measured window:
  winLatencyMaxMs: 0,
  winGapEvents: 0,
  winGapMaxMs: 0,
};

const ADDITIVE_FIELDS = [
  'connectErrors', 'statusErrors', 'disconnects', 'playerStarts', 'playerEnds',
  'states', 'stateBytes', 'stateBytesSamples', 'latencySumMs', 'latencyCount',
  'inputsSent',
];

const bots = [];
let baseUrl = '';
let createClient = null;

function readOption(name, fallback) {
  const prefix = `--${name}=`;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}` && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mb(bytes) {
  return bytes == null ? null : Math.round((bytes / 1048576) * 10) / 10;
}

function round(value, places = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function snapshotCounters() {
  const copy = {};
  ADDITIVE_FIELDS.forEach((field) => { copy[field] = counters[field]; });
  return copy;
}

function httpGetJson(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(new Error(`Bad JSON from ${url}`));
        }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Request timed out: ${url}`)));
    req.on('error', reject);
  });
}

function readCpuSeconds(pid) {
  if (!pid || process.platform !== 'linux') return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
    return (utime + stime) / CLOCK_TICKS_PER_SECOND;
  } catch (err) {
    return null;
  }
}

function readAvailableMB() {
  if (process.platform !== 'linux') return null;
  try {
    const info = fs.readFileSync('/proc/meminfo', 'utf8');
    const match = info.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    return match ? Math.round(Number(match[1]) / 1024) : null;
  } catch (err) {
    return null;
  }
}

function processSample(serverPid) {
  return {
    at: Date.now(),
    serverCpuSec: readCpuSeconds(serverPid),
    botCpuSec: readCpuSeconds(process.pid),
    availableMB: readAvailableMB(),
    botRssBytes: process.memoryUsage().rss,
  };
}

async function sampleStatus() {
  try {
    return await httpGetJson(`${baseUrl}/status`);
  } catch (err) {
    counters.statusErrors += 1;
    return null;
  }
}

async function runServe() {
  // Set test mode before loading server.js. Running server.js directly forces
  // NODE_ENV=production, so this script requires it instead of spawning it.
  process.env.NODE_ENV = 'test';
  process.env.VERBOSE_LOGS = 'false';
  delete process.env.DEBUG;
  const positional = argv.slice(1).find((arg) => !arg.startsWith('--'));
  const port = Number(positional || readOption('port', '3002')) || 3002;
  const createServerInstance = require('../server');
  const server = createServerInstance(port);
  const actualPort = await server.start();
  console.log(`STRESS_SERVER_READY port=${actualPort} pid=${process.pid}`);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const hardExit = setTimeout(() => process.exit(1), 5000);
    if (hardExit.unref) hardExit.unref();
    Promise.resolve(server.close())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

function sendInput(bot, input) {
  bot.seq += 1;
  try {
    bot.socket.emit('input', { ...input, seq: bot.seq });
  } catch (err) {
    // A closed socket is reported by the disconnect counter.
  }
  counters.inputsSent += 1;
}

function isBetterScore(score, best) {
  for (let i = 0; i < score.length; i += 1) {
    if (score[i] < best[i]) return true;
    if (score[i] > best[i]) return false;
  }
  return false;
}

function think(bot, state, now) {
  const me = state.players && bot.playerId ? state.players[bot.playerId] : null;
  if (!me || !me.alive) return;

  if (me.inBurrow) {
    // A burrow lasts 90 ticks (7.2 s). Jump just before it ends so a hazard
    // that arrives on the last tick cannot hit the lizard as it comes out.
    if (!bot.burrowUntil) bot.burrowUntil = now + 7200;
    if (now >= bot.burrowUntil - 400 && now - bot.lastJumpAt >= 6500) {
      bot.lastJumpAt = now;
      sendInput(bot, { type: 'jump' });
    }
    // A burrow stops cooling at 13 C; burst if a cold zone is pulling it lower.
    if (me.temp < 15 && now - bot.lastBurstAt >= 6500) {
      bot.lastBurstAt = now;
      sendInput(bot, { type: 'burst' });
    }
    return;
  }
  bot.burrowUntil = 0;

  // Too hot: burrow to cool down (also hides from ground hazards).
  if (me.temp >= 23 && now - bot.lastBurrowAt >= 1500) {
    bot.lastBurrowAt = now;
    sendInput(bot, { type: 'burrow' });
    return;
  }
  // Too cold: burst adds +1.4 heat and brings the lizard back to the safe zone.
  if (me.temp < 12 && now - bot.lastBurstAt >= 6500) {
    bot.lastBurstAt = now;
    sendInput(bot, { type: 'burst' });
    return;
  }

  // Obstacles and zones are sent every other tick.
  if (!Array.isArray(state.obstacles)) return;
  const lane = Number(me.lane);
  if (lane < 0 || lane >= LANE_COUNT) return;

  // closest[l] is the progress (0..1, 1 = hit) of the hazard nearest to
  // arrival in lane l, or -1 when the lane has no hazard on the way.
  const closest = [-1, -1, -1, -1];
  for (const obstacle of state.obstacles) {
    if (!obstacle) continue;
    const l = Number(obstacle.lane);
    const progress = Number(obstacle.progress);
    if (l >= 0 && l < LANE_COUNT && Number.isFinite(progress) && progress >= 0 && progress < 1) {
      if (progress > closest[l]) closest[l] = progress;
    }
  }

  // Hot zones always matter; cold zones only when the lizard is cool enough
  // that they could freeze it.
  const zoneDanger = [false, false, false, false];
  if (Array.isArray(state.zones)) {
    for (const zone of state.zones) {
      if (!zone) continue;
      const heat = Number(zone.heatRate);
      if (!Number.isFinite(heat) || heat === 0) continue;
      if (heat < 0 && me.temp >= 16) continue;
      if (zone.x > TRACK_PLAYER_X + 40 || zone.x + zone.w < TRACK_PLAYER_X) continue;
      const from = Math.max(0, Math.floor(Number(zone.yTop) / 100));
      const to = Math.min(LANE_COUNT - 1, Math.floor((Number(zone.yBot) - 1) / 100));
      for (let l = from; l <= to; l += 1) zoneDanger[l] = true;
    }
  }

  // A hazard in the lizard's lane due soon: step toward the lane with the
  // most room. Lanes with no hazard due soon come first, then lanes without a
  // zone, then the nearest lane; if every lane has a hazard due soon, pick the
  // lane where it is farthest away.
  if (closest[lane] >= 0.5) {
    let target = -1;
    let best = null;
    for (let l = 0; l < LANE_COUNT; l += 1) {
      if (l === lane) continue;
      const score = [
        closest[l] < 0.5 ? 0 : 1,
        zoneDanger[l] ? 1 : 0,
        Math.abs(l - lane),
        closest[l],
      ];
      if (!best || isBetterScore(score, best)) {
        best = score;
        target = l;
      }
    }
    const step = target >= 0 ? lane + Math.sign(target - lane) : lane;
    if (step !== lane && closest[step] < 0.85) {
      sendInput(bot, { type: 'lane', lane: step });
      return;
    }
    // Boxed in: jump if the hazard is close, otherwise burrow while it passes.
    if (closest[lane] >= 0.72) {
      if (now - bot.lastJumpAt >= 6500) {
        bot.lastJumpAt = now;
        sendInput(bot, { type: 'jump' });
        return;
      }
      if (now - bot.lastBurrowAt >= 15000 && me.temp >= 13.5) {
        bot.lastBurrowAt = now;
        sendInput(bot, { type: 'burrow' });
      }
    }
    return;
  }

  // No hazard due in this lane: step out of a hot zone or a freezing zone.
  if (zoneDanger[lane]) {
    let target = -1;
    let best = null;
    for (let l = 0; l < LANE_COUNT; l += 1) {
      if (l === lane || zoneDanger[l] || closest[l] >= 0.85) continue;
      const score = [closest[l] < 0.5 ? 0 : 1, Math.abs(l - lane)];
      if (!best || isBetterScore(score, best)) {
        best = score;
        target = l;
      }
    }
    if (target >= 0) {
      const step = lane + Math.sign(target - lane);
      if (closest[step] < 0.85) {
        sendInput(bot, { type: 'lane', lane: step });
      }
    }
  }
}

function onState(bot, state) {
  if (!bot.inMatch || !state) return;
  const now = Date.now();
  counters.states += 1;

  if (counters.states % 50 === 0) {
    try {
      counters.stateBytes += JSON.stringify(state).length;
      counters.stateBytesSamples += 1;
    } catch (err) {
      // Ignore size samples on odd payloads.
    }
  }

  if (typeof state.serverNow === 'number') {
    const age = now - state.serverNow;
    if (Number.isFinite(age) && age >= 0) {
      counters.latencySumMs += age;
      counters.latencyCount += 1;
      if (age > counters.winLatencyMaxMs) counters.winLatencyMaxMs = age;
    }
  }

  if (bot.lastStateAt) {
    const gap = now - bot.lastStateAt;
    if (gap > 250) {
      counters.winGapEvents += 1;
      if (gap > counters.winGapMaxMs) counters.winGapMaxMs = gap;
    }
  }
  bot.lastStateAt = now;
  think(bot, state, now);
}

function createBot(index) {
  const socket = createClient(baseUrl, {
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    timeout: 20000,
    auth: { guestName: `Bot${index + 1}` },
  });
  const bot = {
    index,
    socket,
    ready: false,
    inMatch: false,
    playerId: null,
    seq: 0,
    lastStateAt: 0,
    lastBurrowAt: 0,
    lastJumpAt: 0,
    lastBurstAt: 0,
    burrowUntil: 0,
    requeueTimer: null,
  };
  bots.push(bot);

  socket.on('connected', () => {
    // The server sends 'connected' after auth and username lookup, and its
    // event handlers are ready by then. Open the queue from here.
    bot.ready = true;
    socket.emit('find_match', { mode: 'casual' });
  });
  socket.on('connect_error', () => {
    counters.connectErrors += 1;
  });
  socket.on('disconnect', () => {
    bot.ready = false;
    bot.inMatch = false;
    counters.disconnects += 1;
  });
  socket.on('match_start', (payload) => {
    if (!payload) return;
    bot.inMatch = true;
    bot.playerId = payload.myPlayerId || null;
    bot.lastStateAt = 0;
    bot.lastBurrowAt = 0;
    bot.lastJumpAt = 0;
    bot.lastBurstAt = 0;
    bot.burrowUntil = 0;
    if (bot.requeueTimer) {
      clearTimeout(bot.requeueTimer);
      bot.requeueTimer = null;
    }
    counters.playerStarts += 1;
  });
  socket.on('state', (state) => {
    onState(bot, state);
  });
  socket.on('match_end', (payload) => {
    if (bot.inMatch) counters.playerEnds += 1;
    const own = payload && Array.isArray(payload.players) && bot.playerId
      ? payload.players.find((player) => player && player.id === bot.playerId)
      : null;
    if (own && !own.alive && own.deathReason) {
      const reason = String(own.deathReason).slice(0, 40);
      counters.deathReasons[reason] = (counters.deathReasons[reason] || 0) + 1;
    }
    bot.inMatch = false;
    if (bot.requeueTimer) clearTimeout(bot.requeueTimer);
    bot.requeueTimer = setTimeout(() => {
      bot.requeueTimer = null;
      if (bot.ready && !bot.inMatch) {
        try {
          socket.emit('find_match', { mode: 'casual' });
        } catch (err) {
          // Ignore: a dead socket is counted on disconnect.
        }
      }
    }, 100 + Math.floor(Math.random() * 150));
    if (bot.requeueTimer.unref) bot.requeueTimer.unref();
  });
  return bot;
}

async function measureWindow(seconds, serverPid) {
  counters.winLatencyMaxMs = 0;
  counters.winGapEvents = 0;
  counters.winGapMaxMs = 0;
  const before = snapshotCounters();
  const procBefore = processSample(serverPid);
  const startAt = Date.now();
  const statusSamples = [];
  const firstStatus = await sampleStatus();
  if (firstStatus) statusSamples.push(firstStatus);
  let minAvailableMB = procBefore.availableMB;
  const endAt = startAt + seconds * 1000;
  while (Date.now() < endAt) {
    await sleep(Math.min(1000, Math.max(50, endAt - Date.now())));
    const available = readAvailableMB();
    if (available !== null && (minAvailableMB === null || available < minAvailableMB)) {
      minAvailableMB = available;
    }
    const status = await sampleStatus();
    if (status) statusSamples.push(status);
  }
  const procAfter = processSample(serverPid);
  const after = snapshotCounters();
  const elapsedSec = Math.max(0.1, (procAfter.at - procBefore.at) / 1000);
  const lastStatus = statusSamples.length ? statusSamples[statusSamples.length - 1] : null;

  const statesPerSec = (after.states - before.states) / elapsedSec;
  let matchedSum = 0;
  let matchedCount = 0;
  let tickWorkSum = 0;
  let tickWorkCount = 0;
  statusSamples.forEach((status) => {
    const inMatches = Math.max(0, Number(status.players) - Number(status.queue && status.queue.totalWaiting));
    matchedSum += inMatches;
    matchedCount += 1;
    if (Number.isFinite(Number(status.avgTickWorkMs))) {
      tickWorkSum += Number(status.avgTickWorkMs);
      tickWorkCount += 1;
    }
  });
  const avgInMatches = matchedCount ? matchedSum / matchedCount : 0;
  // Average per player in a live match. Players in the 3 s countdown or in a
  // requeue wait are not in the denominator, so this is approximate during churn.
  const latencyDeltaCount = after.latencyCount - before.latencyCount;
  const latencyDeltaSum = after.latencySumMs - before.latencySumMs;
  const memory = lastStatus && lastStatus.memory ? lastStatus.memory : {};
  const serverCpuDelta = procBefore.serverCpuSec !== null && procAfter.serverCpuSec !== null
    ? procAfter.serverCpuSec - procBefore.serverCpuSec : null;
  const botCpuDelta = procBefore.botCpuSec !== null && procAfter.botCpuSec !== null
    ? procAfter.botCpuSec - procBefore.botCpuSec : null;
  const byteSamples = after.stateBytesSamples - before.stateBytesSamples;

  return {
    status: lastStatus ? 'ok' : 'no /status reply',
    bots: bots.length,
    players: lastStatus ? lastStatus.players : null,
    inMatches: Math.round(avgInMatches),
    matches: lastStatus ? lastStatus.matches : null,
    waiting: lastStatus && lastStatus.queue ? lastStatus.queue.totalWaiting : null,
    stateHzPerPlayer: avgInMatches > 0 ? round(statesPerSec / avgInMatches, 2) : 0,
    statesPerSec: Math.round(statesPerSec),
    avgTickWorkMs: tickWorkCount ? round(tickWorkSum / tickWorkCount, 3) : null,
    serverRssMB: mb(memory.rss),
    serverHeapUsedMB: mb(memory.heapUsed),
    serverHeapTotalMB: mb(memory.heapTotal),
    serverCpuPct: serverCpuDelta !== null ? round((serverCpuDelta / elapsedSec) * 100, 1) : null,
    botCpuPct: botCpuDelta !== null ? round((botCpuDelta / elapsedSec) * 100, 1) : null,
    botRssMB: mb(procAfter.botRssBytes),
    machineAvailableMB: minAvailableMB,
    latencyAvgMs: latencyDeltaCount ? round(latencyDeltaSum / latencyDeltaCount, 1) : null,
    latencyMaxMs: counters.winLatencyMaxMs,
    stalls: counters.winGapEvents,
    longestGapMs: counters.winGapMaxMs,
    stateBytes: byteSamples > 0
      ? Math.round((after.stateBytes - before.stateBytes) / byteSamples)
      : null,
    playerStarts: after.playerStarts - before.playerStarts,
    playerEnds: after.playerEnds - before.playerEnds,
    disconnects: after.disconnects - before.disconnects,
    connectErrors: after.connectErrors - before.connectErrors,
    statusErrors: after.statusErrors - before.statusErrors,
    inputsPerSec: Math.round((after.inputsSent - before.inputsSent) / elapsedSec),
  };
}

async function runLoad() {
  baseUrl = String(readOption('url', 'http://127.0.0.1:3002')).replace(/\/+$/, '');
  const adds = String(readOption('add', '100,200,400,800'))
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const settleSec = Math.max(0, Number(readOption('settle', '10')) || 0);
  const holdSec = Math.max(1, Number(readOption('hold', '8')) || 8);
  const serverPid = Number(readOption('server-pid', '0')) || null;
  const minAvailableMB = Number(readOption('min-available-mb', '160'));
  const minStateHz = Number(readOption('min-state-hz', '11'));
  const connectMs = Math.max(0, Number(readOption('connect-ms', '5')) || 0);
  createClient = require('socket.io-client').io;

  const initial = await sampleStatus();
  if (!initial) {
    console.error(`Cannot reach ${baseUrl}/status. Start the test server first: node tools/stress-test.js serve 3002`);
    process.exit(1);
  }
  console.log(`STRESS_LOAD url=${baseUrl} serverPid=${serverPid || 'n/a'} node=${process.version} hostCores=${os.cpus().length}`);

  const results = [];
  let abortReason = null;
  for (const add of adds) {
    for (let i = 0; i < add; i += 1) {
      createBot(bots.length);
      if (connectMs > 0) await sleep(connectMs);
    }
    if (settleSec > 0) await sleep(settleSec * 1000);
    const result = await measureWindow(holdSec, serverPid);
    result.step = results.length + 1;
    result.added = add;
    results.push(result);
    console.log(`STEP ${JSON.stringify(result)}`);

    if (result.machineAvailableMB !== null && result.machineAvailableMB < minAvailableMB) {
      abortReason = `machine memory below ${minAvailableMB} MB`;
      break;
    }
    if (result.players === null) {
      abortReason = 'server stopped answering /status';
      break;
    }
    if (result.stateHzPerPlayer < minStateHz) {
      abortReason = `state rate ${result.stateHzPerPlayer} Hz is below ${minStateHz} Hz`;
      break;
    }
    if (result.disconnects >= 5) {
      abortReason = `${result.disconnects} players disconnected during the step`;
      break;
    }
  }

  console.log(`SUMMARY ${JSON.stringify({
    steps: results.length,
    bots: bots.length,
    abortReason,
    deathReasons: counters.deathReasons,
    results,
  })}`);
  for (const bot of bots) {
    if (bot.requeueTimer) clearTimeout(bot.requeueTimer);
    try {
      bot.socket.disconnect();
    } catch (err) {
      // Ignore cleanup errors.
    }
  }
  await sleep(300);
  process.exit(0);
}

if (mode === 'serve') {
  runServe().catch((err) => {
    console.error('serve failed:', err);
    process.exit(1);
  });
} else if (mode === 'load') {
  runLoad().catch((err) => {
    console.error('load failed:', err);
    process.exit(1);
  });
} else {
  console.log(`Usage:
  node tools/stress-test.js serve [port]
  node tools/stress-test.js load [--url http://127.0.0.1:3002] [--add 100,200,400,800]
       [--settle 10] [--hold 8] [--server-pid PID] [--connect-ms 5]
       [--min-state-hz 11] [--min-available-mb 160]`);
  process.exit(mode === 'help' || mode === '--help' ? 0 : 2);
}

const TICK_MS = Number(process.env.SERVER_TICK_MS) || 80; // 12.5 ticks per second for lighter traffic
// How many ticks pass between state broadcasts. 1 = send every tick for the
// smoothest play. Raise it to 2+ only when bandwidth matters more than smoothness.
const STATE_BROADCAST_EVERY_TICKS = Math.max(1, Number(process.env.STATE_BROADCAST_EVERY_TICKS) || 1);
// Default to 2 players per match (make PvP quick to test locally)
const MAX_PLAYERS_PER_MATCH = Number(process.env.MAX_PLAYERS_PER_MATCH) || 2;
const MAX_LOBBY_PLAYERS = MAX_PLAYERS_PER_MATCH;
// Minimum players required to start a match (default 2)
const MIN_PLAYERS_TO_START = Number(process.env.MIN_PLAYERS_TO_START) || 2;
// Casual lobbies fill empty seats with bots after this wait so one player can
// start a match when nobody else is online. Ranked never uses bots.
const BOT_FILL_DELAY_MS = Number(process.env.BOT_FILL_DELAY_MS) || 8000;
// Default lobby countdown (ms) when minimum players reached — set to 30s
const MATCHMAKING_TIMEOUT_MS = Number(process.env.MATCHMAKING_TIMEOUT_MS) || 30000;
const LOBBY_COUNTDOWN_MS = MATCHMAKING_TIMEOUT_MS;
const PLAYER_RECONNECT_MS = Number(process.env.RECONNECT_TIMEOUT_MS) || 30000;
// ── Social multiplayer ─────────────────────────────────────────────
// Private friend rooms hold up to 4 players; public matchmaking stays 1v1
// unless MAX_PLAYERS_PER_MATCH is raised.
const ROOM_MAX_PLAYERS = Number(process.env.ROOM_MAX_PLAYERS) || 4;
// How long a finished casual match waits for both players to ask for a rematch.
const REMATCH_WAIT_MS = Number(process.env.REMATCH_WAIT_MS) || 30000;
// Spectators per live match (watch link).
const MAX_SPECTATORS_PER_MATCH = Number(process.env.MAX_SPECTATORS_PER_MATCH) || 20;
// Preset quick chat lines and the minimum gap between two lines from one player.
const QUICK_CHAT_MESSAGES = ['GG', 'Nice!', 'Oops!', 'Good luck!'];
const QUICK_CHAT_COOLDOWN_MS = Number(process.env.QUICK_CHAT_COOLDOWN_MS) || 1500;
// Friend presence checks and the daily online board.
const FRIEND_NAMES_MAX = 50;
const DAILY_BOARD_MAX_ROWS = 20;
const MATCH_MAX_DURATION_MS = Number(process.env.MATCH_MAX_DURATION_MS) || 5 * 60 * 1000; // 5 minutes
// When the match clock hits zero the match enters Frenzy overtime instead of
// ending at once: hazards come faster, score is doubled, and the fun lasts
// until the frenzy clock runs out or one lizard is left.
const FRENZY_MAX_DURATION_MS = Number(process.env.FRENZY_MAX_DURATION_MS) || 45 * 1000;
const FRENZY_SCORE_MULTIPLIER = 2;
// Frenzy hazard tuning: zones spawn more often (but a cap stops them piling
// over every lane) and hit a little harder; hazards move faster and spawn
// denser. All are env-overridable so the balance can be tuned in simulation.
const FRENZY_ZONE_COOLDOWN_MIN_TICKS = Number(process.env.FRENZY_ZONE_COOLDOWN_MIN_TICKS) || 30;
const FRENZY_ZONE_COOLDOWN_MAX_TICKS = Number(process.env.FRENZY_ZONE_COOLDOWN_MAX_TICKS) || 70;
const FRENZY_ZONE_HEAT_MULTIPLIER = Number(process.env.FRENZY_ZONE_HEAT_MULTIPLIER) || 1.15;
const FRENZY_ZONE_MAX_CONCURRENT = Number(process.env.FRENZY_ZONE_MAX_CONCURRENT) || 5;
const FRENZY_OBSTACLE_TRAVEL_MULTIPLIER = Number(process.env.FRENZY_OBSTACLE_TRAVEL_MULTIPLIER) || 0.7;
const FRENZY_OBSTACLE_SPAWN_BASE = Number(process.env.FRENZY_OBSTACLE_SPAWN_BASE) || 0.16;
const FRENZY_OBSTACLE_SPAWN_RAMP = Number(process.env.FRENZY_OBSTACLE_SPAWN_RAMP) || 0.12;
const LANE_COUNT = 4;
const TEMP_MIN = 8;
const TEMP_MAX = 32;
const TEMP_SAFE_LO = 12;
const TEMP_SAFE_HI = 20;
const TEMP_START = 15;
const MAX_LANE_DELTA = 1;
const MAX_HIT_COOLDOWN = 300;
const MAX_BURST_COOLDOWN = 80;
const MAX_BURROW_COOLDOWN = 180;
// Burrow cooling stops at the green zone floor players see on the HUD.
const BURROW_CHILL_FLOOR = 13;
const MAX_JUMP_COOLDOWN = 80;
const MAX_ATTACK_COOLDOWN = 120;
const MAX_PUSH_COOLDOWN = 240;
const MAX_INPUTS_PER_SECOND = 45;
const ATTACK_RANGE = 1;
const JUMP_HEIGHT = 18;
const MAX_PREDATOR_DELAY = 24; // ticks
const ENERGY_MAX = 100;
const ENERGY_START = 100;
const ENERGY_REGEN_RATE = 0.6;
const SPRINT_ENERGY_DRAIN = 1.2;
const SPRINT_TEMP_RATE = 0.02;
const PUSH_ENERGY_COST = 10;
// How many ticks a jump protects a player from hazards and attacks.
// Matches the ~0.33s jump visual on the client, so a held jump is not a free shield.
const JUMP_DODGE_TICKS = 20;
// Largest single-player score the server will accept for the leaderboard.
// 10,000m needs about 16 minutes of clean survival (top real scores are ~1,500).
const MAX_SINGLEPLAYER_SCORE = Number(process.env.MAX_SINGLEPLAYER_SCORE) || 10000;

// ── Ranked ELO configuration ─────────────────────────────────────
const INITIAL_ELO = 1000;
const ELO_K_VALUE = Number(process.env.ELO_K_VALUE) || 32;
const ELO_RANK_THRESHOLDS = [
  { min: 1800, rank: 'Grandmaster' },
  { min: 1600, rank: 'Master' },
  { min: 1400, rank: 'Diamond' },
  { min: 1200, rank: 'Platinum' },
  { min: 1000, rank: 'Gold' },
  { min: 800, rank: 'Silver' },
  { min: 0, rank: 'Bronze' },
];
// After this long in the ranked queue, any Elo gap is accepted so a mismatched
// pair never waits forever.
const RANKED_MAX_WAIT_SECONDS = Number(process.env.RANKED_MAX_WAIT_SECONDS) || 30;
const RANKED_MATCHMAKING_MAX_DIFFS = [
  { maxSeconds: 10, maxDiff: Number(process.env.ELO_MATCHMAKING_MAX_DIFF_0_10) || 100 },
  { maxSeconds: 20, maxDiff: Number(process.env.ELO_MATCHMAKING_MAX_DIFF_10_20) || 200 },
  { maxSeconds: 999999, maxDiff: Number(process.env.ELO_MATCHMAKING_MAX_DIFF_20_30) || 400 },
];

// ── Environment hazards (rats/stoats/cats) ──────────────────────────
// Obstacles are modeled in ticks, not pixels, so they render consistently
// across clients regardless of screen size.
const OBSTACLE_TRAVEL_TICKS = Number(process.env.OBSTACLE_TRAVEL_TICKS) || 60; // ~4.8s at 12.5 ticks/sec
const OBSTACLE_WARMUP_TICKS = Number(process.env.OBSTACLE_WARMUP_TICKS) || 20; // short grace period at match start
const OBSTACLE_MAX_CONCURRENT = Number(process.env.OBSTACLE_MAX_CONCURRENT) || 10;
const OBSTACLE_CAT_UNLOCK_TICKS = Number(process.env.OBSTACLE_CAT_UNLOCK_TICKS) || 600; // cats appear after ~48s
// Normal-time hazard curve, closer to solo difficulty: about 0.7 hazards/sec
// at first, rising to about 1.4/sec once the ramp finishes (~72s in).
const OBSTACLE_SPAWN_BASE = Number(process.env.OBSTACLE_SPAWN_BASE) || 0.055;
const OBSTACLE_SPAWN_RAMP = Number(process.env.OBSTACLE_SPAWN_RAMP) || 0.085;
const OBSTACLE_SPAWN_RAMP_TICKS = Number(process.env.OBSTACLE_SPAWN_RAMP_TICKS) || 900;
const OBSTACLE_LANE_BUSY_AGE = Number(process.env.OBSTACLE_LANE_BUSY_AGE) || 0.45;
// Normal thermal zone cadence: one zone every 3.6-9.5 seconds.
const ZONE_COOLDOWN_MIN_TICKS = Number(process.env.ZONE_COOLDOWN_MIN_TICKS) || 45;
const ZONE_COOLDOWN_MAX_TICKS = Number(process.env.ZONE_COOLDOWN_MAX_TICKS) || 119;

// ── Track geometry (base 800px track) ───────────────────────────────
// Obstacles and thermal zones scroll at the same speed, like in solo play.
const TRACK_PLAYER_X = 100;
const OBSTACLE_SPAWN_X = 820;
// Progress 1.0 = hazard at the lizard; 1.2 = hazard fully off the left edge.
const OBSTACLE_EXIT_PROGRESS = 1.2;
const TRACK_SCROLL_PX_PER_TICK = (OBSTACLE_SPAWN_X - TRACK_PLAYER_X) / OBSTACLE_TRAVEL_TICKS;

module.exports = {
  TICK_MS,
  STATE_BROADCAST_EVERY_TICKS,
  MAX_PLAYERS_PER_MATCH,
  MAX_LOBBY_PLAYERS,
  MIN_PLAYERS_TO_START,
  BOT_FILL_DELAY_MS,
  MATCHMAKING_TIMEOUT_MS,
  LOBBY_COUNTDOWN_MS,
  PLAYER_RECONNECT_MS,
  ROOM_MAX_PLAYERS,
  REMATCH_WAIT_MS,
  MAX_SPECTATORS_PER_MATCH,
  QUICK_CHAT_MESSAGES,
  QUICK_CHAT_COOLDOWN_MS,
  FRIEND_NAMES_MAX,
  DAILY_BOARD_MAX_ROWS,
  MATCH_MAX_DURATION_MS,
  FRENZY_MAX_DURATION_MS,
  FRENZY_SCORE_MULTIPLIER,
  FRENZY_ZONE_COOLDOWN_MIN_TICKS,
  FRENZY_ZONE_COOLDOWN_MAX_TICKS,
  FRENZY_ZONE_HEAT_MULTIPLIER,
  FRENZY_ZONE_MAX_CONCURRENT,
  FRENZY_OBSTACLE_TRAVEL_MULTIPLIER,
  FRENZY_OBSTACLE_SPAWN_BASE,
  FRENZY_OBSTACLE_SPAWN_RAMP,
  LANE_COUNT,
  TEMP_MIN,
  TEMP_MAX,
  TEMP_SAFE_LO,
  TEMP_SAFE_HI,
  TEMP_START,
  MAX_LANE_DELTA,
  MAX_HIT_COOLDOWN,
  MAX_BURST_COOLDOWN,
  MAX_BURROW_COOLDOWN,
  BURROW_CHILL_FLOOR,
  MAX_JUMP_COOLDOWN,
  MAX_ATTACK_COOLDOWN,
  MAX_PUSH_COOLDOWN,
  MAX_INPUTS_PER_SECOND,
  ATTACK_RANGE,
  JUMP_HEIGHT,
  ENERGY_MAX,
  ENERGY_START,
  ENERGY_REGEN_RATE,
  SPRINT_ENERGY_DRAIN,
  SPRINT_TEMP_RATE,
  PUSH_ENERGY_COST,
  JUMP_DODGE_TICKS,
  MAX_SINGLEPLAYER_SCORE,
  INITIAL_ELO,
  ELO_K_VALUE,
  ELO_RANK_THRESHOLDS,
  RANKED_MATCHMAKING_MAX_DIFFS,
  RANKED_MAX_WAIT_SECONDS,
  MAX_PREDATOR_DELAY,
  OBSTACLE_TRAVEL_TICKS,
  OBSTACLE_WARMUP_TICKS,
  OBSTACLE_MAX_CONCURRENT,
  OBSTACLE_CAT_UNLOCK_TICKS,
  OBSTACLE_SPAWN_BASE,
  OBSTACLE_SPAWN_RAMP,
  OBSTACLE_SPAWN_RAMP_TICKS,
  OBSTACLE_LANE_BUSY_AGE,
  ZONE_COOLDOWN_MIN_TICKS,
  ZONE_COOLDOWN_MAX_TICKS,
  TRACK_PLAYER_X,
  OBSTACLE_SPAWN_X,
  OBSTACLE_EXIT_PROGRESS,
  TRACK_SCROLL_PX_PER_TICK
};
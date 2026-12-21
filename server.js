// server.js — Authoritative Bomberman game server
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const maps = require('./maps');

const PORT = process.env.PORT || 3000;
const TICK_RATE = 60;
const TICK_MS = 1000 / TICK_RATE;
const MAX_DT = 0.1; // seconds — a stalled event loop must not fast-forward the whole round

// Bumped whenever the client/server message contract changes incompatibly, so a
// tab still running an old cached client is told to refresh instead of half-working.
const PROTOCOL = 2;

// Timings. Overridable from the environment so the test suite can run fast.
function envMs(name, fallback) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}
const ROUND_END_MS       = envMs('ROUND_END_MS', 4000);        // results screen before returning to the lobby
const RECONNECT_GRACE_MS = envMs('RECONNECT_GRACE_MS', 10000); // how long a dropped player keeps their place in a live round
const HEARTBEAT_MS       = envMs('HEARTBEAT_MS', 5000) || 5000; // ping interval; a socket that misses one is dead
// A held direction has to be confirmed by the client this often, or it is
// treated as let go. Without it a phone whose connection stalls mid-run would
// keep its character running blind until the heartbeat noticed. 0 disables.
const HOLD_TIMEOUT_MS    = envMs('HOLD_TIMEOUT_MS', 900); // the client confirms every 200ms; this rides out a ~700ms hiccup
const MAX_QUEUED_TAPS    = 2;    // distinct presses remembered while a step is in progress
const BLIP_MS            = 70;   // a change of direction undone this quickly was a twitch, not a turn

// Grid dimensions — small maps are 15×13, large maps are 23×19
const GRID_W_SMALL = 15;
const GRID_H_SMALL = 13;

// Set at round start by generateGrid(); used throughout the tick logic
let currentGridW = GRID_W_SMALL;
let currentGridH = GRID_H_SMALL;
let currentMapName = '';

// Large maps live at indices LARGE_MAP_OFFSET … (LARGE_MAP_OFFSET + N-1) in maps.js
const LARGE_MAP_OFFSET = 6;
// Auto-switch to the large map variant when this many players are in the lobby
const LARGE_MAP_THRESHOLD = 5;
const MAX_PLAYERS = 8;
const MAX_NAME_LEN = 12;

// Spawn positions for small maps (4 corners)
const SMALL_SPAWNS = [
  { x: 1, y: 1 },
  { x: 13, y: 1 },
  { x: 1, y: 11 },
  { x: 13, y: 11 }
];

// Spawn positions for large maps (4 corners + 4 mid-edges)
const LARGE_SPAWNS = [
  { x: 1,  y: 1  },
  { x: 21, y: 1  },
  { x: 1,  y: 17 },
  { x: 21, y: 17 },
  { x: 11, y: 1  },
  { x: 11, y: 17 },
  { x: 1,  y: 9  },
  { x: 21, y: 9  }
];

function getActiveSpawns() {
  return currentGridW > GRID_W_SMALL ? LARGE_SPAWNS : SMALL_SPAWNS;
}

// Player colors (8 slots)
const COLORS = ['#FFFFFF', '#222222', '#FF3333', '#3399FF', '#33CC33', '#FF9900', '#CC33FF', '#FF66CC'];
const COLOR_NAMES = ['White', 'Black', 'Red', 'Blue', 'Green', 'Orange', 'Purple', 'Pink'];

// Safe zone offsets from each spawn (L-shape: 3 tiles in primary direction + 2 tiles in secondary).
// For corner spawns dx/dy both point inward; for mid-edge spawns one axis is 0 so
// we clear 1 tile each side plus 2 tiles inward.
function getSafeZoneTiles(spawn, gridW, gridH) {
  const tiles = [];
  const centerX = Math.floor((gridW || GRID_W_SMALL) / 2);
  const centerY = Math.floor((gridH || GRID_H_SMALL) / 2);
  const dx = spawn.x < centerX ? 1 : (spawn.x > centerX ? -1 : 0);
  const dy = spawn.y < centerY ? 1 : (spawn.y > centerY ? -1 : 0);

  if (dx !== 0 && dy !== 0) {
    // Corner spawn — original L-shape
    for (let i = 0; i < 3; i++) tiles.push({ x: spawn.x + dx * i, y: spawn.y });
    for (let i = 1; i < 3; i++) tiles.push({ x: spawn.x, y: spawn.y + dy * i });
  } else if (dx === 0) {
    // Top or bottom mid-edge — clear left, right, and 2 tiles inward
    tiles.push({ x: spawn.x,     y: spawn.y });
    tiles.push({ x: spawn.x - 1, y: spawn.y });
    tiles.push({ x: spawn.x + 1, y: spawn.y });
    tiles.push({ x: spawn.x,     y: spawn.y + dy });
    tiles.push({ x: spawn.x,     y: spawn.y + dy * 2 });
  } else {
    // Left or right mid-edge — clear up, down, and 2 tiles inward
    tiles.push({ x: spawn.x,          y: spawn.y });
    tiles.push({ x: spawn.x,          y: spawn.y - 1 });
    tiles.push({ x: spawn.x,          y: spawn.y + 1 });
    tiles.push({ x: spawn.x + dx,     y: spawn.y });
    tiles.push({ x: spawn.x + dx * 2, y: spawn.y });
  }
  return tiles;
}

// --- Game State ---
//
// One game, one process, all state in memory.
//
//   phase     'lobby'    — everyone is in the lobby readying up
//             'playing'  — a round is live and the tick loop is running
//             'roundEnd' — results are on screen; returns to 'lobby' after ROUND_END_MS
//
//   players / playerOrder          the roster: people who are in (or will be in) the round
//   waitingPlayers / waitingOrder  the queue: people who joined mid-round or while the roster was full
//
// A person is identified by the device id their browser keeps in localStorage,
// not by their socket. That is what makes a dropped connection survivable: when
// the same device connects again it is handed back the record it already had
// (see handleJoin) instead of being refused as a duplicate.
let phase = 'lobby';
let players = {};
let playerOrder = [];
let grid = [];
let bombs = [];
let explosions = [];
let powerups = [];
let kickedBombs = [];
let roundEndTimer = null; // short settle delay before a round is declared over
let lobbyTimer = null;    // results screen → back to the lobby
let lastRoundEnd = null;  // last 'roundEnd' message, replayed to anyone who (re)connects during the results screen
let gameStartedAt = 0;
let selectedMap = 0;
let itemDropRate = 0.3;
let gameLoopInterval = null;
let lastTick = Date.now();
let ticksSinceBroadcast = 0;
const BROADCAST_EVERY = 3; // broadcast at 20Hz (every 3rd tick of 60Hz loop)
let gridDirty = true; // send grid on first broadcast and whenever a block is destroyed

// Stats persist across rounds (keyed by player id, which is stable per device)
let stats = {};

// Players waiting to join the next round (joined mid-game, or the roster was full)
let waitingPlayers = {}; // id → { id, name, sprite, ws }
let waitingOrder = [];

// Ready-up tracking — game starts when all lobby players are ready
let readySet = new Set();

// Recently booted player id → who booted them. A booted client is told and
// stops; but one that was offline at that moment (the very case boot exists
// for) never hears it, and would quietly reconnect and take a seat again. Its
// automatic rejoin is answered with the boot it missed. Pressing Join by hand
// clears the mark — a boot is not a ban.
const bootedIds = new Map();

// --- HTTP Server ---
const mimeTypes = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const PUBLIC_DIR = path.join(__dirname, 'public');
const SPRITES_DIR = path.join(PUBLIC_DIR, '8 bit originals');
const ICONS_DIR  = path.join(PUBLIC_DIR, 'Icons');
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

// --- Build manifest ---------------------------------------------------------
// A short content hash of every client file. index.html and sw.js both carry a
// literal __BUILD__ placeholder that gets substituted at serve time, so:
//
//   • index.html asks for game.js?v=<build> — a new build is a *different URL*,
//     which no browser cache, service worker cache or proxy can serve stale;
//   • sw.js names its cache bomberman-<build>, so the existing activate handler
//     wipes the previous build's cache the moment a new one lands.
//
// It's hashed from file contents rather than a timestamp, so it only changes
// when something actually changed. Recomputed on demand (1s memo) so editing a
// file and reloading picks the change up without restarting the server.
const BUILD_FILES = ['index.html', 'game.js', 'style.css', 'sw.js', 'manifest.json'];
let buildIdCache = { value: null, at: 0 };

function getBuildId() {
  const now = Date.now();
  if (buildIdCache.value && now - buildIdCache.at < 1000) return buildIdCache.value;
  const hash = crypto.createHash('sha1');
  for (const name of BUILD_FILES) {
    try {
      hash.update(fs.readFileSync(path.join(PUBLIC_DIR, name)));
    } catch (e) {
      hash.update(name); // missing file still contributes, so it's a distinct build
    }
  }
  buildIdCache = { value: hash.digest('hex').slice(0, 10), at: now };
  return buildIdCache.value;
}

function getAvailableSprites() {
  try {
    return fs.readdirSync(SPRITES_DIR).filter(f => IMAGE_EXTS.has(path.extname(f).toLowerCase()));
  } catch (e) {
    return [];
  }
}

// Returns { symbol: filename } for every file in public/Icons/
// e.g. { B: "B.png", SH: "SH.png", ... }
function getAvailableIcons() {
  try {
    const files = fs.readdirSync(ICONS_DIR).filter(f => IMAGE_EXTS.has(path.extname(f).toLowerCase()));
    const map = {};
    files.forEach(f => {
      const sym = path.basename(f, path.extname(f)); // "B.png" → "B"
      map[sym] = f;
    });
    return map;
  } catch (e) {
    return {};
  }
}

const server = http.createServer((req, res) => {
  // Decode URL so paths with spaces (e.g. "8 bit originals") resolve correctly.
  // A malformed escape (a stray "%") throws — answer it rather than crash.
  let decodedUrl;
  try {
    decodedUrl = decodeURIComponent(req.url.split('?')[0]);
  } catch (e) {
    res.writeHead(400, { 'ngrok-skip-browser-warning': 'true' });
    res.end('Bad request');
    return;
  }

  // API: list available sprites
  if (decodedUrl === '/api/sprites') {
    const sprites = getAvailableSprites();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'ngrok-skip-browser-warning': 'true' });
    res.end(JSON.stringify(sprites));
    return;
  }

  // API: list available powerup icons  { symbol → filename }
  if (decodedUrl === '/api/icons') {
    const icons = getAvailableIcons();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'ngrok-skip-browser-warning': 'true' });
    res.end(JSON.stringify(icons));
    return;
  }

  // Current build id — lets a client confirm which version it's actually running
  if (decodedUrl === '/api/version') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'ngrok-skip-browser-warning': 'true'
    });
    res.end(JSON.stringify({ build: getBuildId() }));
    return;
  }

  // Only ever serve files that live inside public/ ("/../server.js" must not work).
  const filePath = path.join(PUBLIC_DIR, decodedUrl === '/' ? 'index.html' : decodedUrl);
  if (decodedUrl.includes('\0') || !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(404, { 'ngrok-skip-browser-warning': 'true' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = mimeTypes[ext] || 'application/octet-stream';
  const isShell = decodedUrl === '/' || /\.(html|js|css|json)$/.test(decodedUrl);

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'ngrok-skip-browser-warning': 'true' });
      res.end('Not found');
      return;
    }

    // index.html and sw.js carry __BUILD__ placeholders — stamp them.
    const base = path.basename(filePath);
    if (base === 'index.html' || base === 'sw.js') {
      data = Buffer.from(data.toString('utf8').split('__BUILD__').join(getBuildId()), 'utf8');
    }

    // ETag over what's actually being sent (post-substitution), so a new build
    // is a genuinely new entity and revalidation can't hand back stale bytes.
    const etag = '"' + crypto.createHash('sha1').update(data).digest('hex').slice(0, 16) + '"';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': isShell ? 'no-cache' : 'public, max-age=300',
        'ngrok-skip-browser-warning': 'true'
      });
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      ETag: etag,
      // no-cache = "keep a copy, but revalidate every time". With the ETag above
      // that's a cheap 304 when nothing changed, and never a stale app shell.
      // Images are the bulk of the bytes and change rarely, so they're allowed a
      // short window; the service worker's per-build cache name handles the rest.
      'Cache-Control': isShell ? 'no-cache' : 'public, max-age=300',
      'ngrok-skip-browser-warning': 'true'
    });
    res.end(data);
  });
});

// --- WebSocket Server ---
// Messages are tiny; anything bigger than this is not one of ours.
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

function sendRaw(ws, data) {
  if (ws && ws.readyState === 1) {
    try { ws.send(data); } catch (e) { /* ignore dead socket */ }
  }
}

function sendTo(ws, msg) {
  sendRaw(ws, JSON.stringify(msg));
}

// Own properties only: a client-supplied id such as "__proto__" must not match.
function memberRecord(id) {
  if (Object.prototype.hasOwnProperty.call(players, id)) return players[id];
  if (Object.prototype.hasOwnProperty.call(waitingPlayers, id)) return waitingPlayers[id];
  return null;
}

// Everyone who has joined: the roster first, then the queue.
function forEachMember(fn) {
  for (const id of playerOrder) fn(players[id], id);
  for (const id of waitingOrder) fn(waitingPlayers[id], id);
}

// Send to everyone who has joined. Sockets that are merely connected (sitting
// on the join screen, or just booted) are deliberately left out.
function broadcast(msg) {
  const data = JSON.stringify(msg);
  forEachMember(rec => sendRaw(rec.ws, data));
}

function statsFor(id) {
  if (!stats[id]) stats[id] = { wins: 0, score: 0 };
  return stats[id];
}

function lobbyStateMsg() {
  return {
    type: 'lobby',
    players: playerOrder.map(id => ({
      id, name: players[id].name, color: players[id].color, colorName: COLOR_NAMES[players[id].colorIndex],
      sprite: players[id].sprite || null,
      wins: statsFor(id).wins, score: statsFor(id).score,
      ready: readySet.has(id)
    })),
    waiting: waitingOrder.map(id => ({
      id, name: waitingPlayers[id].name, sprite: waitingPlayers[id].sprite || null
    })),
    // Only expose the base (small) maps for selection — large variants are auto-applied
    maps: maps.slice(0, LARGE_MAP_OFFSET).map((m, i) => ({ index: i, name: m.name, description: m.description })),
    selectedMap,
    itemDropRate: Math.round(itemDropRate * 100),
    usingLargeMaps: playerOrder.length >= LARGE_MAP_THRESHOLD,
    maxPlayers: MAX_PLAYERS
  };
}

function broadcastLobbyState() {
  if (phase !== 'lobby') return;
  broadcast(lobbyStateMsg());
}

function queueMsg() {
  return {
    type: 'queue',
    waiting: waitingOrder.map(id => ({ id, name: waitingPlayers[id].name, sprite: waitingPlayers[id].sprite || null }))
  };
}

// While a round is live: tell each queued spectator where they stand, and
// everyone who is queued (so a stuck spectator can be booted without waiting
// for the lobby). In the lobby the full lobby state carries the same information.
function sendQueuePositions() {
  waitingOrder.forEach((id, i) => {
    sendTo(waitingPlayers[id].ws, { type: 'queueUpdate', queuePosition: i + 1 });
  });
  broadcast(queueMsg());
}

// forceGrid: include the board even if nothing changed (for someone who just
// connected and has never seen it). Leaves gridDirty alone so everyone else
// still gets the pending update.
function getGameState(forceGrid) {
  const playerList = playerOrder.map(id => {
    const p = players[id];
    return {
      id, name: p.name, color: p.color, colorName: COLOR_NAMES[p.colorIndex],
      sprite: p.sprite || null,
      x: p.x, y: p.y, alive: p.alive, connected: p.connected,
      moving: p.moving, targetX: p.targetX, targetY: p.targetY, moveProgress: p.moveProgress,
      bombRange: p.bombRange, maxBombs: p.maxBombs, speed: p.speed,
      hasKick: p.hasKick, hasShield: p.hasShield,
      curse: p.curse, curseTimer: p.curseTimer,
      wins: statsFor(id).wins, score: statsFor(id).score,
      invincibleTimer: p.invincibleTimer
    };
  });
  const state = {
    type: 'gameState',
    players: playerList,
    bombs: bombs.map(b => ({ x: b.x, y: b.y, owner: b.owner, timer: b.timer })),
    explosions: explosions.map(e => ({ x: e.x, y: e.y, timer: e.timer })),
    powerups: powerups.map(p => ({ x: p.x, y: p.y, kind: p.kind })),
    kickedBombs: kickedBombs.map(b => ({
      x: b.bomb.x, y: b.bomb.y,
      dx: b.dx, dy: b.dy,
      moveProgress: b.moveProgress,
      timer: b.bomb.timer
    }))
  };
  // Only include grid when it has changed (saves ~1KB per broadcast)
  if (forceGrid) {
    state.grid = grid;
  } else if (gridDirty) {
    state.grid = grid;
    gridDirty = false;
  }
  return state;
}

function gameStartMsg() {
  return {
    type: 'gameStart',
    map: currentMapName,
    gridW: currentGridW, gridH: currentGridH,
    elapsedMs: Math.max(0, Date.now() - gameStartedAt)
  };
}

// Bring one member's client fully up to date: who they are, then whatever the
// current phase needs. Sent after every join/reconnect and on request, so a
// client can never be left guessing which screen it should be on.
function syncClient(id) {
  const rec = memberRecord(id);
  if (!rec || !rec.ws) return;
  const ws = rec.ws;
  if (players[id]) {
    sendTo(ws, { type: 'joined', playerId: id, colorIndex: rec.colorIndex, phase });
  } else {
    sendTo(ws, { type: 'spectate', playerId: id, queuePosition: waitingOrder.indexOf(id) + 1, phase });
  }
  if (phase === 'lobby') {
    sendTo(ws, lobbyStateMsg());
  } else {
    sendTo(ws, gameStartMsg());
    sendTo(ws, getGameState(true));
    sendTo(ws, queueMsg());
    if (phase === 'roundEnd' && lastRoundEnd) sendTo(ws, lastRoundEnd);
  }
}

// Returns the map index to actually use, upgrading to the large variant when 5+ players
function getEffectiveMapIndex() {
  if (playerOrder.length >= LARGE_MAP_THRESHOLD) {
    return selectedMap + LARGE_MAP_OFFSET;
  }
  return selectedMap;
}

// --- Map Generation ---
function generateGrid(mapIndex) {
  const mapDef = maps[mapIndex];
  const gridH = mapDef.layout.length;
  const gridW = mapDef.layout[0].split(' ').length;

  // Update runtime grid dimensions
  currentGridH = gridH;
  currentGridW = gridW;

  const spawns = gridW > GRID_W_SMALL ? LARGE_SPAWNS : SMALL_SPAWNS;
  const newGrid = [];
  const safeSet = new Set();
  for (const s of spawns) {
    for (const t of getSafeZoneTiles(s, gridW, gridH)) {
      safeSet.add(`${t.x},${t.y}`);
    }
  }

  for (let y = 0; y < gridH; y++) {
    const row = mapDef.layout[y].split(' ');
    const gridRow = [];
    for (let x = 0; x < gridW; x++) {
      const tile = row[x];
      if (tile === 'W') {
        gridRow.push('W');
      } else if (tile === 'S') {
        if (safeSet.has(`${x},${y}`)) {
          gridRow.push('_');
        } else {
          // 70% chance to become a soft block
          gridRow.push(Math.random() < 0.7 ? 'B' : '_');
        }
      } else {
        gridRow.push('_');
      }
    }
    newGrid.push(gridRow);
  }
  return newGrid;
}

// --- Power-up Types ---
const POWERUP_TYPES = ['fireUp', 'bombUp', 'speedUp', 'fullFire', 'kick', 'skull', 'shield'];
const POWERUP_WEIGHTS = [25, 25, 15, 5, 5, 7, 0]; // weighted random (shield=0 removed, kick=5)

function randomPowerup() {
  const totalWeight = POWERUP_WEIGHTS.reduce((a, b) => a + b, 0);
  let r = Math.random() * totalWeight;
  for (let i = 0; i < POWERUP_TYPES.length; i++) {
    r -= POWERUP_WEIGHTS[i];
    if (r <= 0 && POWERUP_WEIGHTS[i] > 0) return POWERUP_TYPES[i];
  }
  return POWERUP_TYPES[0];
}

// --- Curse Effects ---
const CURSE_TYPES = ['reversed', 'autoSpeed', 'rangeDown', 'autoBomb'];

function applyRandomCurse(player) {
  player.curse = CURSE_TYPES[Math.floor(Math.random() * CURSE_TYPES.length)];
  player.curseTimer = 10; // seconds
}

// Hand a curse from one player to another (they touched). The giver is briefly
// immune so two players pushing against each other don't bounce it every tick.
function passCurse(from, to) {
  if (!from.curse || to.curseImmune > 0) return;
  to.curse = from.curse;
  to.curseTimer = from.curseTimer;
  to.autoBombCooldown = 0;
  from.curse = null;
  from.curseTimer = 0;
  from.curseImmune = 1;
}

// --- Roster / queue bookkeeping ---

function lowestFreeColorIndex() {
  const used = new Set(playerOrder.map(id => players[id].colorIndex));
  let i = 0;
  while (used.has(i)) i++;
  return i % COLORS.length;
}

function clearInputs(p) {
  p.heldDir = null;  // direction currently held down
  p.heldAt = 0;      // when the client last confirmed it
  p.taps = [];       // fresh presses not yet acted on ({ dir, at, soft }) — each is good for exactly one step, even if already released
  p.altDir = null;   // fallback direction to keep moving in while heldDir is blocked
  p.altSteps = 0;    // how many more steps that fallback is good for (Infinity while the key is physically held)
}

// Everything about a player that belongs to a single round.
function resetRoundState(p, spawn) {
  p.x = spawn ? spawn.x : 0;
  p.y = spawn ? spawn.y : 0;
  p.targetX = p.x;
  p.targetY = p.y;
  p.alive = true;
  p.bombRange = 1;
  p.maxBombs = 1;
  p.speed = 1;
  p.hasKick = false;
  p.hasShield = false;
  p.curse = null;
  p.curseTimer = 0;
  p.curseImmune = 0;
  p.invincibleTimer = 0;
  p.moveProgress = 0;
  p.moving = false;
  p.moveDir = null;
  p.autoBombCooldown = 0;
  clearInputs(p);
}

function addToRoster(base) {
  const colorIndex = lowestFreeColorIndex();
  const p = {
    id: base.id, name: base.name, sprite: base.sprite, ws: base.ws,
    color: COLORS[colorIndex], colorIndex,
    connected: true, disconnectedAt: 0
  };
  resetRoundState(p, null);
  players[base.id] = p;
  playerOrder.push(base.id);
  statsFor(base.id);
  return p;
}

function addToQueue(base) {
  waitingPlayers[base.id] = { id: base.id, name: base.name, sprite: base.sprite, ws: base.ws };
  waitingOrder.push(base.id);
  statsFor(base.id);
}

// Move the head of the queue onto the roster. Returns the new player record.
function promoteFromQueue() {
  const id = waitingOrder.shift();
  const wp = waitingPlayers[id];
  delete waitingPlayers[id];
  return addToRoster(wp);
}

// Lobby only: seat queued players while there is room.
function fillRosterFromQueue() {
  while (waitingOrder.length > 0 && playerOrder.length < MAX_PLAYERS) {
    const p = promoteFromQueue();
    sendTo(p.ws, { type: 'joined', playerId: p.id, colorIndex: p.colorIndex, phase });
  }
}

// Promote the first waiting player directly into the live game (called when an active player leaves mid-game)
function promoteWaiterMidGame() {
  if (waitingOrder.length === 0) return;
  const p = promoteFromQueue();

  // Spawn as far from the action as possible, and never on a bomb or a blast.
  const alive = playerOrder.map(id => players[id]).filter(o => o !== p && o.alive);
  let best = null;
  let bestScore = -Infinity;
  for (const s of getActiveSpawns()) {
    const hot = bombs.some(b => b.x === s.x && b.y === s.y) || explosions.some(e => e.x === s.x && e.y === s.y);
    let nearest = Infinity;
    for (const o of alive) {
      const t = playerTile(o);
      nearest = Math.min(nearest, Math.abs(t.x - s.x) + Math.abs(t.y - s.y));
    }
    const score = (hot ? -1000 : 0) + (nearest === Infinity ? 0 : nearest);
    if (score > bestScore) { bestScore = score; best = s; }
  }
  resetRoundState(p, best);
  p.invincibleTimer = 3; // 3 seconds of spawn protection to get their bearings

  // Tell the promoted player they are now active in a live game
  sendTo(p.ws, { type: 'midgameJoin', playerId: p.id, colorIndex: p.colorIndex });
}

function stopGameLoop() {
  if (gameLoopInterval) clearInterval(gameLoopInterval);
  gameLoopInterval = null;
}

// Nobody left at all: forget everything, ready for the next group.
function resetAll() {
  stopGameLoop();
  clearTimeout(roundEndTimer);
  clearTimeout(lobbyTimer);
  roundEndTimer = null;
  lobbyTimer = null;
  phase = 'lobby';
  players = {};
  playerOrder = [];
  waitingPlayers = {};
  waitingOrder = [];
  readySet.clear();
  stats = {};
  bombs = [];
  explosions = [];
  powerups = [];
  kickedBombs = [];
  lastRoundEnd = null;
  bootedIds.clear();
}

// Take someone out of the game entirely (they left, were booted, or their
// reconnect grace ran out) and put things right for whoever remains.
function removeMember(id) {
  if (waitingPlayers[id]) {
    waitingOrder.splice(waitingOrder.indexOf(id), 1);
    delete waitingPlayers[id];
  } else if (players[id]) {
    readySet.delete(id);
    playerOrder.splice(playerOrder.indexOf(id), 1);
    delete players[id];
    if (phase === 'lobby') {
      fillRosterFromQueue();
    } else if (phase === 'playing') {
      if (playerOrder.length === 0) {
        // Every player is gone but people are still watching — call the round
        // off rather than drop a spectator into an empty arena to "win" it.
        if (waitingOrder.length > 0) endRound();
      } else if (!roundEndTimer) {
        // Not once the round is already decided (the short settle before it is
        // called): a spectator dropped in now would be counted as a survivor —
        // handed the win outright, or turning the real winner's win into a draw.
        promoteWaiterMidGame();
      }
    }
  } else {
    return;
  }

  if (playerOrder.length === 0 && waitingOrder.length === 0) {
    resetAll();
    return;
  }
  if (phase === 'lobby') {
    // The person holding everyone up may have been the one who just left.
    if (!maybeStartGame()) broadcastLobbyState();
  } else {
    sendQueuePositions();
  }
}

function maybeStartGame() {
  if (phase !== 'lobby') return false;
  if (playerOrder.length < 2 || !playerOrder.every(id => readySet.has(id))) return false;
  startGame();
  return true;
}

// --- Start Game ---
function startGame() {
  readySet.clear();
  clearTimeout(roundEndTimer);
  clearTimeout(lobbyTimer);
  roundEndTimer = null;
  lobbyTimer = null;
  lastRoundEnd = null;
  phase = 'playing';
  const effectiveIdx = getEffectiveMapIndex();
  grid = generateGrid(effectiveIdx); // sets currentGridW / currentGridH
  currentMapName = maps[effectiveIdx].name;
  gridDirty = true;
  bombs = [];
  explosions = [];
  powerups = [];
  kickedBombs = [];

  const spawns = getActiveSpawns();

  // Reset players for new round
  playerOrder.forEach((id, i) => {
    const p = players[id];
    resetRoundState(p, spawns[i % spawns.length]);
    p.invincibleTimer = 0.5; // 0.5s spawn invincibility
  });

  gameStartedAt = Date.now();
  broadcast(gameStartMsg());
  // Send the opening board straight away so nobody stares at an empty canvas
  // waiting for the first tick.
  broadcast(getGameState());
  broadcast(queueMsg());
  lastTick = Date.now();
  ticksSinceBroadcast = 0;
  stopGameLoop();
  gameLoopInterval = setInterval(gameTick, TICK_MS);
}

// --- Movement ---
const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
const DIR_NAMES = Object.keys(DIRS);
const REVERSE = { up: 'down', down: 'up', left: 'right', right: 'left' };
const isDir = d => typeof d === 'string' && Object.prototype.hasOwnProperty.call(DIRS, d);

function moveSpeed(p) {
  const base = 4 + (p.speed - 1) * 1.2; // tiles per second
  return p.curse === 'autoSpeed' ? base * 1.8 : base;
}

// The tile a player's centre is on (they count as being on the tile they are
// more than half-way into).
function playerTile(p) {
  if (p.moving && p.moveProgress >= 0.5) return { x: p.targetX, y: p.targetY };
  return { x: p.x, y: p.y };
}

// The direction an input actually moves you in (the reversed curse flips it).
function steer(p, dir) {
  return p.curse === 'reversed' ? REVERSE[dir] : dir;
}

function kickBomb(bomb, dx, dy) {
  const existing = kickedBombs.find(kb => kb.bomb === bomb);
  if (existing) {
    // Already sliding that way — leave it be. Restarting it on every push is
    // what used to pin a kicked bomb in place for as long as you held the stick.
    if (existing.dx === dx && existing.dy === dy) return;
    existing.dx = dx;
    existing.dy = dy;
    existing.moveProgress = 0;
    return;
  }
  kickedBombs.push({ bomb, dx, dy, moveProgress: 0 });
}

// Try to start a one-tile step. Returns true if the player is now moving.
function tryMove(id, p, dir) {
  const [dx, dy] = DIRS[dir];
  const nx = p.x + dx;
  const ny = p.y + dy;
  if (nx < 0 || nx >= currentGridW || ny < 0 || ny >= currentGridH) return false;
  const tile = grid[ny][nx];
  if (tile === 'W' || tile === 'B') return false;

  // Can't walk onto a bomb (walking off the one you just placed is fine) — but
  // with the kick power-up, walking into it sends it sliding.
  const bomb = bombs.find(b => b.x === nx && b.y === ny);
  if (bomb) {
    if (p.hasKick) kickBomb(bomb, dx, dy);
    return false;
  }
  // Nor into the tile a kicked bomb is already sliding into.
  if (kickedBombs.some(kb => kb.moveProgress > 0 && kb.bomb.x + kb.dx === nx && kb.bomb.y + kb.dy === ny)) return false;

  // Players standing still block the tile; bumping into one passes on a curse.
  for (const oid of playerOrder) {
    if (oid === id) continue;
    const op = players[oid];
    if (op.alive && !op.moving && op.x === nx && op.y === ny) {
      passCurse(p, op);
      return false;
    }
  }

  p.moving = true;
  p.moveDir = dir;
  p.targetX = nx;
  p.targetY = ny;
  p.moveProgress = 0;
  return true;
}

// Decide where an idle player steps next. Returns true if a step started.
//
// Order of preference:
//   1. a fresh press (the oldest queued tap) — so a quick flick is never lost,
//      and is good for exactly one tile even if the stick is already back at rest;
//   2. the direction being held;
//   3. the fallback (altDir) — the way you were already heading when you asked
//      for a turn that isn't open yet. You carry on one more tile to the next
//      gap instead of stopping dead against the wall beside it. One tile only
//      (unless a second key is physically held): any further and a turn pushed
//      into a wall at speed would run you on into trouble.
function beginStep(id, p, now) {
  if (p.curse === 'autoSpeed') {
    // Out of control: lurch in a random direction. A press made meanwhile is
    // dropped, not saved up to fire when the curse wears off.
    p.taps.length = 0;
    return tryMove(id, p, DIR_NAMES[Math.floor(Math.random() * DIR_NAMES.length)]);
  }

  // Nothing heard about the held direction for too long: the connection has
  // stalled. Let go rather than run on blind.
  if (p.heldDir && HOLD_TIMEOUT_MS && now - p.heldAt > HOLD_TIMEOUT_MS) {
    p.heldDir = null;
    p.altDir = null;
    p.altSteps = 0;
  }

  const queued = p.taps.shift();
  const tap = queued ? queued.dir : null;
  const held = p.heldDir;

  // A tapped *turn* that isn't open here because there is a wall beside the
  // player gets the same grace as a held one: if something else carries the
  // player on, it is tried once more at the next tile (where the gap usually
  // is) before being forgotten. Only a turn into a wall: a step back, or one
  // refused because of a bomb or another player, is simply dropped — replaying
  // those a tile later would walk the player into what they were avoiding.
  const keepTap = (carriedOn) => {
    if (!queued || queued.retried) return;
    const t = steer(p, tap);
    if (t === carriedOn || t === REVERSE[carriedOn]) return;
    const [dx, dy] = DIRS[t];
    const row = grid[p.y + dy];
    const tile = row ? row[p.x + dx] : 'W';
    if (tile !== 'W' && tile !== 'B' && tile !== undefined) return;
    queued.retried = true;
    p.taps.unshift(queued);
  };

  const first = tap || held;
  if (first && tryMove(id, p, steer(p, first))) {
    if (first === held && p.altSteps !== Infinity) p.altDir = null; // made the turn
    return true;
  }
  if (tap && held && held !== tap && tryMove(id, p, steer(p, held))) {
    keepTap(steer(p, held));
    if (p.altSteps !== Infinity) p.altDir = null;
    return true;
  }
  if (held && p.altDir && p.altSteps > 0 && tryMove(id, p, steer(p, p.altDir))) {
    if (tap) keepTap(steer(p, p.altDir));
    p.altSteps--; // Infinity stays Infinity
    return true;
  }
  return false;
}

// A step just completed: land on the tile and resolve what's there.
function finishStep(id, p) {
  p.moveProgress = 0;
  p.moving = false;
  p.x = p.targetX;
  p.y = p.targetY;

  checkPowerupPickup(id);

  // Curse passing (touching another player)
  if (p.curse) {
    for (const otherId of playerOrder) {
      if (otherId === id) continue;
      const op = players[otherId];
      if (op.alive && op.x === p.x && op.y === p.y) {
        passCurse(p, op);
        break;
      }
    }
  }
}

function updatePlayer(id, dt, now) {
  const p = players[id];
  if (!p || !p.alive) return;

  // Invincibility timer
  if (p.invincibleTimer > 0) p.invincibleTimer = Math.max(0, p.invincibleTimer - dt);
  if (p.curseImmune > 0) p.curseImmune = Math.max(0, p.curseImmune - dt);

  // Curse timer
  if (p.curse) {
    p.curseTimer -= dt;
    if (p.curseTimer <= 0) {
      if (p.curse === 'autoSpeed') p.taps.length = 0; // nothing pressed under the curse outlives it
      p.curse = null;
      p.curseTimer = 0;
    }
  }

  // Auto-bomb curse
  if (p.curse === 'autoBomb') {
    p.autoBombCooldown -= dt;
    if (p.autoBombCooldown <= 0) {
      placeBomb(id);
      p.autoBombCooldown = 0.5;
    }
  }

  // Movement. Whatever time is left over when a tile is reached carries straight
  // into the next step, so holding a direction moves at a steady speed instead
  // of pausing for a tick at every tile.
  let budget = dt;
  for (let guard = 0; guard < 8 && budget > 0; guard++) {
    if (!p.moving && !beginStep(id, p, now)) break;
    const speed = moveSpeed(p);
    const need = (1 - p.moveProgress) / speed;
    if (budget < need) {
      p.moveProgress += budget * speed;
      break;
    }
    budget -= need;
    finishStep(id, p);
  }
}

// --- Game Tick ---
function gameTick() {
  try {
    gameTickInner();
  } catch (err) {
    console.error('[gameTick crash]', err);
  }
}

function gameTickInner() {
  const now = Date.now();
  const dt = Math.min((now - lastTick) / 1000, MAX_DT);
  lastTick = now;

  if (phase !== 'playing' || dt <= 0) return;

  // Anyone whose connection dropped gets RECONNECT_GRACE_MS to come back to
  // their character. After that they're out, so a vanished player can't stall
  // the round.
  for (const id of playerOrder.slice()) {
    const p = players[id];
    if (p && !p.connected && now - p.disconnectedAt >= RECONNECT_GRACE_MS) removeMember(id);
  }
  if (phase !== 'playing') return; // that may have ended the round or emptied the game

  // Update players
  for (const id of playerOrder.slice()) updatePlayer(id, dt, now);

  // Update kicked bombs — move at the same speed as a base-speed player (4 tiles/sec)
  const KICK_SPEED = 4;
  for (let i = kickedBombs.length - 1; i >= 0; i--) {
    const kb = kickedBombs[i];
    const nx = kb.bomb.x + kb.dx;
    const ny = kb.bomb.y + kb.dy;

    // Pre-check BEFORE advancing: if the next tile is already blocked, stop immediately.
    // This prevents the bomb from visually sliding toward an obstacle — it just stays put.
    const hitsWall = nx < 0 || nx >= currentGridW || ny < 0 || ny >= currentGridH ||
        grid[ny][nx] === 'W' || grid[ny][nx] === 'B';
    const hitsBomb = bombs.some(b => b !== kb.bomb && b.x === nx && b.y === ny);
    const hitsPlayer = playerOrder.some(id => {
      const p = players[id];
      // Someone stepping into that tile blocks it too, or bomb and player pass through each other.
      return p.alive && ((p.x === nx && p.y === ny) || (p.moving && p.targetX === nx && p.targetY === ny));
    });

    if (hitsWall || hitsBomb || hitsPlayer) {
      kickedBombs.splice(i, 1);
      continue;
    }

    // Next tile is clear — advance the animation
    kb.moveProgress += KICK_SPEED * dt;
    if (kb.moveProgress >= 1) {
      kb.moveProgress -= 1;
      kb.bomb.x = nx;
      kb.bomb.y = ny;
    }
  }

  // Update bomb timers. A bomb sitting in fire (kicked into a blast) goes off now.
  bombs.forEach(b => {
    b.timer -= dt;
    if (explosions.some(e => e.x === b.x && e.y === b.y)) b.timer = 0;
  });

  // Explode expired bombs — use find-loop so chain explosions can't corrupt indices
  brokenThisTick.clear();
  let guard = 0;
  while (guard++ < 300) {
    const idx = bombs.findIndex(b => b.timer <= 0);
    if (idx === -1) break;
    explodeBomb(idx);
  }

  // Update explosions
  for (let i = explosions.length - 1; i >= 0; i--) {
    explosions[i].timer -= dt;
    if (explosions[i].timer <= 0) {
      explosions.splice(i, 1);
    }
  }

  // Check for explosion hits on players
  playerOrder.forEach(id => {
    const p = players[id];
    if (!p.alive || p.invincibleTimer > 0) return;
    const t = playerTile(p);
    if (explosions.some(e => e.x === t.x && e.y === t.y)) {
      if (p.hasShield) {
        p.hasShield = false;     // Shield absorbs the hit…
        p.invincibleTimer = 0.6; // …including the rest of this same blast
      } else {
        p.alive = false;
        clearInputs(p);
      }
    }
  });

  // Check round end
  const alivePlayers = playerOrder.filter(id => players[id].alive);
  if (alivePlayers.length <= 1 && !roundEndTimer) {
    // Small delay to let simultaneous explosions resolve
    roundEndTimer = setTimeout(endRound, 100);
  }

  // Broadcast at 20Hz (every 3rd tick) — client interpolation fills the gaps
  ticksSinceBroadcast++;
  if (ticksSinceBroadcast >= BROADCAST_EVERY) {
    ticksSinceBroadcast = 0;
    broadcast(getGameState());
  }
}

function placeBomb(playerId) {
  const p = players[playerId];
  if (!p || !p.alive) return;
  const myBombs = bombs.filter(b => b.owner === playerId);
  if (myBombs.length >= p.maxBombs) return;
  // The bomb goes on the tile the player is standing on (mid-step, that's the
  // one they're mostly on). Don't place if there's already one there.
  const t = playerTile(p);
  if (bombs.some(b => b.x === t.x && b.y === t.y)) return;

  const range = p.curse === 'rangeDown' ? 1 : p.bombRange;
  bombs.push({ x: t.x, y: t.y, owner: playerId, timer: 3, range });
}

// Soft blocks destroyed by the explosions being resolved this tick. Everything
// that goes off in one tick happens at once, so a block one bomb has just
// broken still stops every other blast in the same chain — otherwise a chain
// reaction would punch through two blocks in a row and burn the item the first
// one dropped.
const brokenThisTick = new Set();

function explodeBomb(index) {
  const bomb = bombs[index];
  bombs.splice(index, 1);

  // Remove from kicked list if present
  const ki = kickedBombs.findIndex(kb => kb.bomb === bomb);
  if (ki !== -1) kickedBombs.splice(ki, 1);

  const range = bomb.range;
  // Center tile
  addExplosion(bomb.x, bomb.y);

  // Four directions
  const dirs = [{ dx: 1, dy: 0 }, { dx: -1, dy: 0 }, { dx: 0, dy: 1 }, { dx: 0, dy: -1 }];
  dirs.forEach(d => {
    for (let i = 1; i <= range; i++) {
      const ex = bomb.x + d.dx * i;
      const ey = bomb.y + d.dy * i;
      if (ex < 0 || ex >= currentGridW || ey < 0 || ey >= currentGridH) break;
      if (grid[ey][ex] === 'W') break;
      if (brokenThisTick.has(ex + ',' + ey)) break;
      if (grid[ey][ex] === 'B') {
        // Destroy soft block
        grid[ey][ex] = '_';
        gridDirty = true;
        brokenThisTick.add(ex + ',' + ey);
        addExplosion(ex, ey);
        // Chance to spawn power-up
        if (Math.random() < itemDropRate) {
          powerups.push({ x: ex, y: ey, kind: randomPowerup() });
        }
        break; // Explosion stops at soft block
      }
      // Check if there's a powerup here — explosion destroys it but stops
      const hasPowerup = powerups.some(pu => pu.x === ex && pu.y === ey);
      addExplosion(ex, ey); // removes powerup if present

      // Chain-detonate other bombs at this tile
      const chainIdx = bombs.findIndex(b => b.x === ex && b.y === ey);
      if (chainIdx !== -1) {
        explodeBomb(chainIdx);
      }

      if (hasPowerup) break; // explosion blocked by powerup — doesn't travel past
    }
  });
}

function addExplosion(x, y) {
  // Remove powerup at this tile if any
  const pi = powerups.findIndex(p => p.x === x && p.y === y);
  if (pi !== -1) powerups.splice(pi, 1);
  // Don't duplicate an explosion on the same tile — but do refresh it, so a
  // second blast through a tile that's already burning lasts its full time.
  const existing = explosions.find(e => e.x === x && e.y === y);
  if (existing) {
    existing.timer = 0.5;
  } else {
    explosions.push({ x, y, timer: 0.5 });
  }
}

function checkPowerupPickup(playerId) {
  const p = players[playerId];
  const pi = powerups.findIndex(pu => pu.x === p.x && pu.y === p.y);
  if (pi === -1) return;
  const pu = powerups[pi];
  powerups.splice(pi, 1);

  switch (pu.kind) {
    case 'fireUp': if (p.bombRange < 8) p.bombRange++; break;
    case 'bombUp': p.maxBombs++; break;
    case 'speedUp': if (p.speed < 4) p.speed++; break;
    case 'fullFire': p.bombRange = 8; break;
    case 'kick': p.hasKick = true; break;
    case 'skull': applyRandomCurse(p); break;
    case 'shield': p.hasShield = true; break;
  }
}

function endRound() {
  clearTimeout(roundEndTimer);
  roundEndTimer = null;
  if (phase !== 'playing') return;
  phase = 'roundEnd';
  stopGameLoop();

  const alivePlayers = playerOrder.filter(id => players[id].alive);
  let winner = null;
  let draw = false;

  if (alivePlayers.length === 1) {
    winner = alivePlayers[0];
    statsFor(winner).wins++;
    statsFor(winner).score++;
  } else {
    draw = true;
  }

  // One last snapshot so every client sees the final board (and the new score)
  broadcast(getGameState());
  lastRoundEnd = {
    type: 'roundEnd',
    winner: winner ? { id: winner, name: players[winner].name, color: players[winner].color } : null,
    draw
  };
  broadcast(lastRoundEnd);

  // Return to lobby after the results screen
  lobbyTimer = setTimeout(returnToLobby, ROUND_END_MS);
}

function returnToLobby() {
  clearTimeout(lobbyTimer);
  lobbyTimer = null;
  if (phase !== 'roundEnd') return;
  phase = 'lobby';
  readySet.clear();
  lastRoundEnd = null;
  bombs = [];
  explosions = [];
  powerups = [];
  kickedBombs = [];

  // Anyone who dropped during the round and never came back isn't here to
  // ready up — leaving them in would stall the lobby.
  for (const id of playerOrder.slice()) {
    if (!players[id].connected) {
      playerOrder.splice(playerOrder.indexOf(id), 1);
      delete players[id];
    }
  }

  // Promote waiting players into empty active slots (up to MAX_PLAYERS total)
  fillRosterFromQueue();

  if (playerOrder.length === 0 && waitingOrder.length === 0) {
    resetAll();
    return;
  }
  broadcastLobbyState();
}

// --- WebSocket Handlers ---

function cleanName(raw) {
  const s = (typeof raw === 'string' ? raw : '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_NAME_LEN)
    .trim();
  return s || 'Player';
}

// Public player id: stable for a device, but doesn't give the device id away
// (knowing someone's device id would let you take over their seat).
function idForDevice(deviceId) {
  return crypto.createHash('sha1').update('bomberman:' + deviceId).digest('hex').slice(0, 12);
}

// The member record this socket currently speaks for, if any.
function memberFor(ws) {
  const rec = ws.playerId ? memberRecord(ws.playerId) : null;
  return rec && rec.ws === ws ? rec : null;
}

function handleJoin(ws, msg) {
  // A connection already on its way out (e.g. just replaced by a newer one)
  // must not take a seat: it would close moments later and take the seat with it.
  if (ws.readyState !== 1) return;
  if (msg.v !== PROTOCOL) {
    // A tab still running a client from before the last update.
    sendTo(ws, { type: 'error', message: 'The game was updated. Refresh the page to get the new version.' });
    return;
  }

  const deviceId = typeof msg.deviceId === 'string' && msg.deviceId.trim()
    ? msg.deviceId.trim().slice(0, 80)
    : null;
  const id = deviceId
    ? idForDevice(deviceId)
    : 'anon' + crypto.randomBytes(5).toString('hex');
  const validSprites = getAvailableSprites();
  const sprite = validSprites.includes(msg.sprite) ? msg.sprite : (validSprites[0] || 'Adam.png');
  const name = cleanName(msg.name);

  if (bootedIds.has(id)) {
    if (msg.auto === true) {
      sendTo(ws, { type: 'booted', by: bootedIds.get(id) });
      return;
    }
    bootedIds.delete(id);
  }

  // This socket was speaking for somebody else — let that seat go first.
  if (ws.playerId && ws.playerId !== id) {
    const prev = memberFor(ws);
    ws.playerId = null;
    if (prev) removeMember(prev.id);
  }

  const existing = memberRecord(id);
  if (existing) {
    // Same device, already in the game: hand the seat to this connection.
    //
    // This is the fix for "This device is already in the game": the old socket
    // is very often dead in a way the server hasn't noticed yet (phone slept,
    // page was refreshed, network changed). Refusing the newcomer left that
    // person locked out with a ghost holding their place. The newest connection
    // from a device is always the real one.
    const old = existing.ws;
    if (old && old !== ws) {
      old.playerId = null;
      sendTo(old, { type: 'replaced' });
      try { old.close(4001, 'replaced'); } catch (e) {}
      // A half-open socket never completes the close handshake; don't wait on it.
      setTimeout(() => { try { old.terminate(); } catch (e) {} }, 1000);
    }
    existing.ws = ws;
    existing.name = name;
    existing.sprite = sprite;
    if (players[id]) {
      existing.connected = true;
      existing.disconnectedAt = 0;
    }
    ws.playerId = id;
    syncClient(id);
    if (phase === 'lobby') broadcastLobbyState(); // name / character may have changed
    return;
  }

  ws.playerId = id;
  const base = { id, name, sprite, ws };

  if (phase === 'lobby' && playerOrder.length < MAX_PLAYERS) {
    addToRoster(base);
    sendTo(ws, { type: 'joined', playerId: id, colorIndex: players[id].colorIndex, phase });
    broadcastLobbyState(); // includes usingLargeMaps flag based on new count
    return;
  }

  // Round in progress (or the roster is full) — wait in the queue and watch.
  addToQueue(base);
  syncClient(id);
  if (phase === 'lobby') broadcastLobbyState();
  else sendQueuePositions();
}

// A socket went away. In the lobby or the queue that simply means they left.
// In a live round they keep their character for RECONNECT_GRACE_MS so a blip
// (or a page refresh) doesn't cost them the round.
function handleClose(ws) {
  const rec = memberFor(ws);
  ws.playerId = null;
  if (!rec) return; // never joined, or another connection has taken the seat over

  const id = rec.id;
  if (players[id] && phase !== 'lobby') {
    rec.ws = null;
    rec.connected = false;
    rec.disconnectedAt = Date.now();
    clearInputs(rec);
    return;
  }
  removeMember(id);
}

function handleMessage(ws, msg) {
  switch (msg.type) {
    case 'join':
      handleJoin(ws, msg);
      return;

    // "Are you there?" — answered so a client coming back from the background
    // can tell a live socket from a dead one without waiting for the next ping.
    case 'ping':
      sendTo(ws, { type: 'pong' });
      return;

    // Client asks to be told (again) exactly where things stand.
    case 'sync': {
      const rec = memberFor(ws);
      if (rec) syncClient(rec.id);
      else sendTo(ws, { type: 'notJoined' });
      return;
    }

    // Deliberate exit (Leave Lobby / Quit): no grace period, the seat is freed now.
    case 'leave': {
      const rec = memberFor(ws);
      ws.playerId = null;
      if (rec) removeMember(rec.id);
      sendTo(ws, { type: 'left' });
      return;
    }

    // Anyone in the game can remove anyone else — the escape hatch for a seat
    // that's stuck on somebody who isn't really there. Not a ban: they can rejoin.
    case 'boot': {
      const me = memberFor(ws);
      if (!me) return;
      const targetId = typeof msg.targetId === 'string' ? msg.targetId : '';
      if (targetId === me.id) return;
      const target = memberRecord(targetId);
      if (!target) return;
      const text = `${me.name} booted ${target.name}`;
      if (bootedIds.size > 200) bootedIds.clear();
      bootedIds.set(targetId, me.name);
      if (target.ws) {
        target.ws.playerId = null;
        sendTo(target.ws, { type: 'booted', by: me.name });
      }
      removeMember(targetId);
      broadcast({ type: 'chat', system: true, text, ts: Date.now() });
      return;
    }

    case 'selectMap': {
      const me = memberFor(ws);
      if (phase !== 'lobby' || !me || !players[me.id]) return;
      // Only allow selecting base (small) map indices — large variant is auto-applied
      if (Number.isInteger(msg.index) && msg.index >= 0 && msg.index < LARGE_MAP_OFFSET) {
        selectedMap = msg.index;
        broadcastLobbyState();
      }
      return;
    }

    case 'setDropRate': {
      const me = memberFor(ws);
      if (phase !== 'lobby' || !me || !players[me.id]) return;
      const rate = parseInt(msg.rate, 10);
      if (rate >= 0 && rate <= 100) {
        itemDropRate = rate / 100;
        broadcastLobbyState();
      }
      return;
    }

    case 'ready': {
      const me = memberFor(ws);
      if (phase !== 'lobby' || !me || !players[me.id]) return;
      // Toggle ready state
      if (readySet.has(me.id)) readySet.delete(me.id);
      else readySet.add(me.id);
      // Auto-start when all players are ready (min 2)
      if (!maybeStartGame()) broadcastLobbyState();
      return;
    }

    case 'chat': {
      const sender = memberFor(ws);
      if (!sender) return;
      const text = String(msg.text == null ? '' : msg.text)
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, 200);
      if (!text) return;
      broadcast({
        type: 'chat',
        playerId: sender.id,
        name: sender.name,
        sprite: sender.sprite || null,
        color: sender.color || '#888',
        text,
        ts: Date.now()
      });
      return;
    }

    // In-game inputs
    case 'input': {
      const p = memberFor(ws);
      if (phase !== 'playing' || !p || !players[p.id] || !p.alive) return;
      if (msg.action === 'dir' || msg.action === 'hold') {
        // 'dir': what is being held has changed. 'hold': it is still held (sent
        // a few times a second so a stalled connection can be told from a
        // steady thumb) — same state, but never a fresh press.
        // 'resume': a key was let go and this is the one still held underneath
        // it. The held direction changes, but nothing was pressed: no step is
        // queued and no fallback is armed.
        const fresh = msg.action === 'dir' && msg.resume !== true;
        const dir = isDir(msg.dir) ? msg.dir : null;
        if (!dir) {
          p.heldDir = null;
          p.altDir = null;
          p.altSteps = 0;
          return;
        }
        const prev = p.heldDir;
        const now = Date.now();
        const alt = isDir(msg.alt) && msg.alt !== dir && msg.alt !== REVERSE[dir] ? msg.alt : null;
        // A press that hasn't been acted on yet is kept (up to a couple), so a
        // quick tap of another direction while one is held, or several quick
        // taps in a row, are all honoured rather than overwritten.
        //
        // The exception is a twitch: the stick sliding from one direction into
        // another and straight back within a few hundredths of a second. That
        // swerve ("soft": a change of position, not a key or button the client
        // reports as a press of its own) is forgotten when it is undone that
        // fast, rather than played out as a step sideways. Nothing is queued
        // while the autoSpeed curse has the controls.
        if (fresh && dir !== prev && p.curse !== 'autoSpeed') {
          const last = p.taps[p.taps.length - 1];
          if (last && last.soft && now - last.at < BLIP_MS) p.taps.pop();
          const soft = !!prev && !alt && msg.press !== true;
          if (p.taps.length < MAX_QUEUED_TAPS) p.taps.push({ dir, at: now, soft, retried: false });
        }
        p.heldDir = dir;
        p.heldAt = now;
        if (alt) {
          // A second key is physically held: fall back to it for as long as it is.
          p.altDir = alt;
          p.altSteps = Infinity;
        } else if (fresh && dir !== prev) {
          // Turning while on the move: carry on the old way for one more tile
          // in case the turn isn't open yet (see beginStep).
          if (prev && prev !== REVERSE[dir] && p.moving && p.moveDir === steer(p, prev)) {
            p.altDir = prev;
            p.altSteps = 1;
          } else {
            p.altDir = null;
            p.altSteps = 0;
          }
        } else if (p.altSteps === Infinity || (msg.resume === true && dir !== prev)) {
          p.altDir = null; // the second key was let go
          p.altSteps = 0;
        }
      } else if (msg.action === 'move') {
        // Single step (kept for older clients)
        if (isDir(msg.dir) && p.curse !== 'autoSpeed' && p.taps.length < MAX_QUEUED_TAPS) {
          p.taps.push({ dir: msg.dir, at: Date.now(), soft: false, retried: false });
        }
      } else if (msg.action === 'bomb') {
        placeBomb(p.id);
      }
      return;
    }
  }
}

wss.on('connection', (ws) => {
  ws.playerId = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  // Without a listener an 'error' on any socket (bad frame, oversized message)
  // is an uncaught exception that takes the whole server down.
  ws.on('error', () => {});

  sendTo(ws, { type: 'hello', build: getBuildId(), protocol: PROTOCOL });

  ws.on('message', (data) => {
    ws.isAlive = true;
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    try {
      handleMessage(ws, msg);
    } catch (err) {
      console.error('[message crash]', msg && msg.type, err);
    }
  });

  ws.on('close', () => {
    try {
      handleClose(ws);
    } catch (err) {
      console.error('[close crash]', err);
    }
  });
});

wss.on('error', (err) => console.error('[wss error]', err));

// --- Heartbeat ---
// A phone that sleeps, changes network or closes the tab often never tells us:
// the socket just sits there looking open. Ping every socket; one that hasn't
// answered by the next round is dead and gets closed, which frees its seat the
// normal way. The app-level 'ping' is for the client's benefit — browsers don't
// expose protocol pings, so this is how a client can tell the server went quiet.
const heartbeat = setInterval(() => {
  const data = JSON.stringify({ type: 'ping', t: Date.now() });
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch (e) {}
      return;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
    sendRaw(ws, data);
  });
}, HEARTBEAT_MS);
heartbeat.unref();

server.listen(PORT, () => {
  console.log(`Bomberman server running on http://localhost:${PORT}`);
  // Show local IPs
  const os = require('os');
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`  LAN: http://${net.address}:${PORT}`);
      }
    }
  }
});

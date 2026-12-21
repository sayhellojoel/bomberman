// game.js — Bomberman client: input handling, WebSocket communication, Canvas rendering

const PROTOCOL = 2; // must match the server's; see handleJoin in server.js

let GRID_W = 15;
let GRID_H = 13;
const TILE = 40; // base tile size, will scale

let ws = null;
let myId = null;
let myColorIndex = 0;
let inLobby = true;        // which screen is up: the lobby/join screen (true) or the game (false)
let isSpectating = false;  // in the queue, watching, rather than playing
let queuePosition = 0;
let gameState = null;

// True from the moment the player asks to join until they leave, get booted or
// are replaced by another tab. While it is true the client keeps itself in the
// game: any dropped connection is re-opened and re-joined automatically.
let wantJoined = false;

// Canvas setup
const canvas = document.getElementById('gameCanvas');
const ctx = canvas.getContext('2d');
let scale = 1;

// DOM refs
const lobbyDiv = document.getElementById('lobby');
const gameDiv = document.getElementById('game');
const gameMain = document.getElementById('game-main');
const joinSection = document.getElementById('join-section');
const joinNotice = document.getElementById('join-notice');
const lobbyInfo = document.getElementById('lobby-info');
const lobbyOptions = document.querySelector('.lobby-options');
const nameInput = document.getElementById('nameInput');
const joinBtn = document.getElementById('joinBtn');
const startBtn = document.getElementById('startBtn');
const mapSelect = document.getElementById('mapSelect');
const dropRate = document.getElementById('dropRate');
const dropRateVal = document.getElementById('dropRateVal');
const playerList = document.getElementById('playerList');
const waitingQueue = document.getElementById('waiting-queue');
const scoreboard = document.getElementById('scoreboard');
const roundEndDiv = document.getElementById('roundEnd');
const roundEndText = document.getElementById('roundEndText');
const gameHeader = document.getElementById('game-header');
const gameTimerEl = document.getElementById('game-timer');
const spectatorBanner = document.getElementById('spectator-banner');
const connBanner = document.getElementById('conn-banner');
const quitBtn = document.getElementById('quitBtn');
const quitModal = document.getElementById('quitModal');
const bootModal = document.getElementById('bootModal');

// --- Game Timer ---
let gameStartTime = null;
let timerInterval = null;

// elapsedMs: how long the round has already been running (non-zero when we
// join or reconnect part-way through).
function startTimer(elapsedMs) {
  gameStartTime = Date.now() - (elapsedMs || 0);
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = setInterval(updateTimer, 500); // update twice/sec for accuracy
  updateTimer();
}

function stopTimer() {
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = null;
  gameStartTime = null;
  if (gameTimerEl) {
    gameTimerEl.textContent = '0:00';
    gameTimerEl.className = '';
  }
}

function updateTimer() {
  if (!gameStartTime) return;
  const elapsed = Math.max(0, Math.floor((Date.now() - gameStartTime) / 1000));
  const mins = Math.floor(elapsed / 60);
  const secs = elapsed % 60;
  const text = `${mins}:${secs.toString().padStart(2, '0')}`;
  const widened = text.length !== gameTimerEl.textContent.length;
  gameTimerEl.textContent = text;
  if (widened) fitScoreboard(); // the clock shares a row with the scoreboard in landscape
  // Colour shifts: yellow → orange (2 min) → red (3 min)
  gameTimerEl.classList.toggle('timer-warning',  elapsed >= 120 && elapsed < 180);
  gameTimerEl.classList.toggle('timer-critical', elapsed >= 180);
}

// --- Sprite Images ---
const spriteImages = {};
let selectedSprite = null;

function spriteLabel(filename) {
  return String(filename || '').replace(/\.[^.]+$/, '');
}

function spriteUrl(filename) {
  return `8%20bit%20originals/${encodeURIComponent(filename)}`;
}

// Canvas-ready image for a sprite, loading it on first use (a player can show
// up with a character that wasn't in the picker when this page loaded).
function spriteImage(filename) {
  if (!filename) return null;
  let img = spriteImages[filename];
  if (!img) {
    img = new Image();
    img.src = spriteUrl(filename);
    spriteImages[filename] = img;
  }
  return img;
}

// --- Powerup Icon Images ---
// iconUrls: sym → URL string (available as soon as /api/icons responds — used for HTML <img> tags)
// iconImages: sym → Image object (used for canvas drawing — needs .complete check)
const iconUrls = {};
const iconImages = {};

fetch('/api/icons')
  .then(r => r.json())
  .then(map => {
    // map = { B: "B.png", SH: "SH.png", ... }
    Object.entries(map).forEach(([sym, filename]) => {
      const url = `Icons/${encodeURIComponent(filename)}`;
      iconUrls[sym] = url;   // immediately usable in HTML img tags
      const img = new Image();
      img.src = url;
      iconImages[sym] = img; // for canvas — browser loads it in background
    });
    lastScoreHtml = null;    // badges can switch from text to icons now
  })
  .catch(() => {}); // silently fall back to drawn icons if fetch fails

function buildSpritePicker(sprites) {
  const picker = document.getElementById('sprite-picker');
  picker.innerHTML = '';
  sprites.forEach((filename, i) => {
    const img = spriteImage(filename); // preload

    // Build card
    const card = document.createElement('div');
    card.className = 'sprite-card' + (i === 0 ? ' selected' : '');
    card.dataset.sprite = filename;
    const imgEl = document.createElement('img');
    imgEl.src = img.src;
    imgEl.alt = spriteLabel(filename);
    const label = document.createElement('span');
    label.textContent = spriteLabel(filename);
    card.appendChild(imgEl);
    card.appendChild(label);
    picker.appendChild(card);
  });

  if (sprites.length > 0) {
    selectedSprite = sprites[0];
    nameInput.value = spriteLabel(sprites[0]);
  }
}

function selectSprite(filename) {
  selectedSprite = filename;
  nameInput.value = spriteLabel(filename);
  document.querySelectorAll('.sprite-card').forEach(c =>
    c.classList.toggle('selected', c.dataset.sprite === filename));
}

// Event delegation for sprite picker. A plain click is enough on touch screens
// too, and unlike touchend it doesn't fire at the end of a scroll.
document.getElementById('sprite-picker').addEventListener('click', (e) => {
  const card = e.target.closest('.sprite-card');
  if (card) selectSprite(card.dataset.sprite);
});

// Fetch sprite list from server and build picker — then pre-select the last-used
// character (if any) so coming back is one tap instead of hunting through the
// picker again.
fetch('/api/sprites')
  .then(r => r.json())
  .then(sprites => {
    buildSpritePicker(sprites);
    const saved = loadIdentity();
    if (saved && saved.sprite && sprites.includes(saved.sprite)) {
      selectSprite(saved.sprite);
      if (saved.name) nameInput.value = saved.name;
    }
  })
  .catch(() => buildSpritePicker(['Adam.png'])); // fallback if fetch fails

// --- Device ID ---
// Identifies this browser to the server across reconnects and reloads. It is
// what lets the server hand us back our own seat instead of treating a
// reconnect as a second player.
let memoryDeviceId = null;
function getDeviceId() {
  try {
    let id = localStorage.getItem('bomberman_device_id');
    if (!id) {
      id = newDeviceId();
      localStorage.setItem('bomberman_device_id', id);
    }
    return id;
  } catch (e) {
    // Storage unavailable (private mode, blocked): fine for this page load.
    if (!memoryDeviceId) memoryDeviceId = newDeviceId();
    return memoryDeviceId;
  }
}

function newDeviceId() {
  try {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

// --- Persisted identity ---
// localStorage: the character + name last used (pre-selects them next visit,
//   and is what a reconnect re-joins with).
// sessionStorage: "this tab is in the game". Survives a refresh (or the OS
//   reloading the page behind our back) so the player drops straight back in,
//   but not closing the tab. Cleared on Leave / Quit / being booted.
let identity = null;

function saveIdentity(id) {
  identity = id;
  try {
    localStorage.setItem('bomberman_identity', JSON.stringify(id));
  } catch (e) {}
}

function loadIdentity() {
  if (identity) return identity;
  try {
    const raw = localStorage.getItem('bomberman_identity');
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    return null;
  }
}

const SESSION_KEY = 'bomberman_in_game';
function markSession(active) {
  try {
    if (active) sessionStorage.setItem(SESSION_KEY, '1');
    else sessionStorage.removeItem(SESSION_KEY);
  } catch (e) {}
}
function hadSession() {
  try { return sessionStorage.getItem(SESSION_KEY) === '1'; } catch (e) { return false; }
}

// --- WebSocket Connection ---
let reconnectTimer = null;
let reconnectDelay = 400;
let connectStartedAt = 0;
let lastMsgAt = 0;       // when the server was last heard from
let msgCount = 0;        // how many messages have arrived (any socket)
let lastJoinSentAt = 0;
let lastSyncSentAt = 0;
let joinTimeout = null;
let leaveDone = null;

function closeSocket() {
  if (!ws) return;
  const old = ws;
  ws = null;
  // Detach first so the dying socket can't trigger another reconnect.
  old.onopen = old.onmessage = old.onclose = old.onerror = null;
  try { old.close(); } catch (e) {}
}

function connect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  closeSocket();

  let sock;
  try {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    sock = new WebSocket(`${protocol}//${window.location.host}`);
  } catch (e) {
    scheduleReconnect();
    return;
  }
  ws = sock;
  connectStartedAt = Date.now();

  // Every handler checks it still belongs to the current socket: a late event
  // from one we've already replaced must not touch anything.
  sock.onopen = () => {
    if (ws !== sock) return;
    reconnectDelay = 400;
    lastMsgAt = Date.now();
    if (wantJoined) sendJoin();
  };

  sock.onmessage = (event) => {
    if (ws !== sock) return;
    lastMsgAt = Date.now();
    msgCount++;
    let msg;
    try { msg = JSON.parse(event.data); } catch (e) { return; }
    if (msg && typeof msg === 'object') handleMessage(msg);
  };

  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    onConnectionLost();
  };

  sock.onerror = () => { /* onclose follows and handles the retry */ };
}

function onConnectionLost() {
  // Whatever is being held stays held: it is re-sent once we're back in
  // (showGame → pushInput), so a one-second blip doesn't need a re-press.
  if (!wantJoined) return;
  setConnBanner(true);
  scheduleReconnect();
}

// A page nobody is looking at does not reconnect by itself; it does so the
// moment it is looked at again (onResume). Otherwise a forgotten background tab
// — which shares this device's id — could wake up and take the seat away from
// the app the player is actually using.
function pageHidden() {
  return document.visibilityState === 'hidden';
}

function scheduleReconnect() {
  if (reconnectTimer || !wantJoined) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (wantJoined && !pageHidden()) connect();
  }, reconnectDelay);
  reconnectDelay = Math.min(Math.round(reconnectDelay * 1.7), 3000);
}

function send(msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

// manualJoin: the player pressed Join themselves (as opposed to this page
// reconnecting or resuming on its own). The server uses it to keep someone who
// was booted while offline from drifting back in automatically.
let manualJoin = false;

function sendJoin() {
  const id = loadIdentity();
  if (!id || !id.sprite) return false;
  lastJoinSentAt = Date.now();
  send({
    type: 'join', v: PROTOCOL,
    name: id.name || spriteLabel(id.sprite),
    deviceId: getDeviceId(),
    sprite: id.sprite,
    auto: !manualJoin
  });
  return true;
}

// Ask the server to say exactly where things stand (rate-limited).
function requestSync() {
  const now = Date.now();
  if (now - lastSyncSentAt < 1500) return;
  lastSyncSentAt = now;
  send({ type: 'sync' });
}

function setConnBanner(show) {
  if (show) connBanner.textContent = myId ? 'Reconnecting…' : 'Connecting…';
  connBanner.style.display = show ? 'block' : 'none';
}

// The server pings every few seconds. If it has gone quiet for this long the
// socket is dead even though the browser still calls it open (phones do this
// after sleeping or switching network) — replace it.
const SERVER_SILENCE_MS = 12000;
let lastWatchdogAt = Date.now();
setInterval(() => {
  const now = Date.now();
  // Timers stall while the page is in the background. Coming back from that is
  // not the server's silence; give it a fresh window.
  if (now - lastWatchdogAt > 4000) lastMsgAt = now;
  lastWatchdogAt = now;
  if (!wantJoined || pageHidden()) return;
  if (!ws) {
    if (!reconnectTimer) connect();
  } else if (ws.readyState === 1 && now - lastMsgAt > SERVER_SILENCE_MS) {
    setConnBanner(true);
    connect();
  } else if (ws.readyState === 0 && now - connectStartedAt > 8000) {
    connect(); // stuck opening
  }
}, 1000);

// Back in the foreground / back online: don't wait for a timer to notice.
function onResume() {
  if (!wantJoined) return;
  lastMsgAt = Date.now();
  if (!ws || ws.readyState > 1) {
    connect();
    return;
  }
  if (ws.readyState !== 1) return;
  // Looks open — prove it. If nothing comes back, it isn't.
  const sock = ws;
  const heardBefore = msgCount;
  send({ type: 'ping' });
  setTimeout(() => {
    if (ws === sock && wantJoined && msgCount === heardBefore) {
      setConnBanner(true);
      connect();
    }
  }, 2500);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') onResume();
  else releaseAllInput();
});
window.addEventListener('pageshow', (e) => { if (e.persisted) onResume(); });
window.addEventListener('online', onResume);

// The server announces its build when we connect. If this page is older (it
// was left open across an update), reload once to pick the new client up.
function checkBuild(serverBuild) {
  const mine = window.BUILD;
  if (!serverBuild || !mine || mine.indexOf('__') !== -1 || mine === serverBuild) return;
  try {
    if (sessionStorage.getItem('bomberman_reloaded_for') === serverBuild) return; // tried already — don't loop
    sessionStorage.setItem('bomberman_reloaded_for', serverBuild);
  } catch (e) {
    return;
  }
  window.location.reload();
}

// --- Message Handlers ---
function handleMessage(msg) {
  switch (msg.type) {
    case 'hello':
      checkBuild(msg.build);
      break;

    case 'ping':
    case 'pong':
      break; // only here to show the server is alive (see the watchdog above)

    case 'joined':
      becameMember(msg.playerId, false);
      myColorIndex = msg.colorIndex;
      break;

    case 'spectate':
      queuePosition = msg.queuePosition;
      becameMember(msg.playerId, true);
      break;

    case 'midgameJoin':
      // We were spectating and got promoted into the live game mid-round.
      becameMember(msg.playerId, false);
      myColorIndex = msg.colorIndex;
      pushInput(true);
      break;

    case 'notJoined':
      // The server doesn't have us. If we're meant to be in, get back in.
      if (wantJoined) rejoinSoon();
      break;

    case 'lobby':
      showLobby(msg);
      break;

    case 'gameStart':
      showGame(msg);
      break;

    case 'gameState':
      onGameState(msg);
      break;

    case 'roundEnd':
      showRoundEnd(msg);
      break;

    case 'queueUpdate':
      // Still waiting — queue position changed (someone ahead of us left or got promoted)
      queuePosition = msg.queuePosition;
      updateSpectatorBanner();
      break;

    case 'queue':
      // Who is waiting to play, while a round is on (the lobby has its own list)
      gameQueue = Array.isArray(msg.waiting) ? msg.waiting : [];
      if (quitModal.style.display !== 'none') renderBootList();
      break;

    case 'chat':
      msg.at = Date.now();
      chatHistory.push(msg);
      if (chatHistory.length > 200) chatHistory.splice(0, chatHistory.length - 200);
      if (inLobby) renderLobbyChat();
      else renderGameChat();
      break;

    case 'booted':
      leftTheGame(`${msg.by || 'Someone'} booted you from the game. Tap Join to come back in.`);
      break;

    case 'replaced':
      leftTheGame('This device joined the game from another tab or window.');
      break;

    case 'left':
      if (leaveDone) leaveDone();
      break;

    case 'error':
      leftTheGame(msg.message || 'Something went wrong. Please try again.');
      break;
  }
}

// The server has told us who we are (on first join and after every reconnect).
function becameMember(id, spectating) {
  myId = id;
  isSpectating = spectating;
  manualJoin = false; // from here on, any join this page sends is a reconnect
  setConnBanner(false);
  clearTimeout(joinTimeout);
  joinBtn.disabled = false;
  joinBtn.textContent = 'Join Game';
  gameDiv.classList.toggle('spectating', spectating);
  updateSpectatorBanner();
  lastScoreHtml = null; // "me" highlight may have moved
}

// We are out (booted, replaced, refused): stop reconnecting and say why.
function leftTheGame(notice) {
  wantJoined = false;
  markSession(false);
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  clearTimeout(joinTimeout);
  closeSocket();
  myId = null;
  isSpectating = false;
  gameState = null;
  showJoinScreen(notice);
}

function rejoinSoon() {
  if (Date.now() - lastJoinSentAt < 1500) return;
  sendJoin();
}

// --- Screens ---
function leaveGameScreen() {
  inLobby = true;
  stopTimer();
  releaseAllInput();
  hideDiedOverlay();
  roundEndDiv.style.display = 'none';
  quitModal.style.display = 'none';
  gameChatInputRow.style.display = 'none'; // a chat box open at the end of a round isn't wanted at the start of the next
  gameDiv.style.display = 'none';
  lobbyDiv.style.display = 'block';
}

function showJoinScreen(notice) {
  leaveGameScreen();
  bootModal.style.display = 'none';
  setConnBanner(false);
  joinSection.style.display = '';
  lobbyInfo.style.display = 'none';
  joinBtn.disabled = false;
  joinBtn.textContent = 'Join Game';
  joinNotice.textContent = notice || '';
  joinNotice.style.display = notice ? 'block' : 'none';
  lobbyDiv.scrollTop = 0; // the notice and Join are at the top; the lobby may have been scrolled down
}

function showLobby(msg) {
  const cameFromGame = !inLobby;
  leaveGameScreen();
  if (!wantJoined) return; // a stray update after we chose to leave

  const inRoster = !!myId && msg.players.some(p => p.id === myId);
  const inQueue = !!myId && (msg.waiting || []).some(p => p.id === myId);
  joinSection.style.display = 'none';
  lobbyInfo.style.display = 'block';

  if (!inRoster && !inQueue) {
    // The server's lobby doesn't include us. Ask to be let back in rather than
    // sit on a lobby we're not part of.
    setHtml(playerList, '<p class="waiting-label">Reconnecting…</p>');
    rejoinSoon();
    // rejoinSoon is rate-limited; make sure the ask does go out.
    setTimeout(() => { if (wantJoined && inLobby && !myId) rejoinSoon(); }, 1700);
    myId = null;
    return;
  }

  isSpectating = inQueue;
  gameDiv.classList.toggle('spectating', isSpectating);
  if (inQueue) updateSpectatorLobbyUI(msg);
  else updateLobbyUI(msg);
  renderLobbyChat();
  if (cameFromGame) lobbyDiv.scrollTop = 0;
}

function showGame(msg) {
  inLobby = false;
  if (msg.gridW) GRID_W = msg.gridW;
  if (msg.gridH) GRID_H = msg.gridH;

  // Nothing from the previous round may leak into this one.
  gameState = null;
  stateAt = 0;
  for (const k of Object.keys(renderPos)) delete renderPos[k];
  for (const k of Object.keys(kickedBombRenderPos)) delete kickedBombRenderPos[k];
  lastScoreHtml = null;
  scoreboard.innerHTML = '';

  // A text box left focused in the lobby would swallow the movement keys.
  if (document.activeElement && document.activeElement !== document.body && document.activeElement.blur) {
    document.activeElement.blur();
  }

  lobbyDiv.style.display = 'none';
  bootModal.style.display = 'none';
  gameDiv.style.display = 'grid';
  roundEndDiv.style.display = 'none';
  hideDiedOverlay();
  gameDiv.classList.toggle('spectating', isSpectating);
  updateSpectatorBanner();
  resizeCanvas();
  startTimer(msg.elapsedMs);
  renderGameChat();
  pushInput(true); // whatever is already held counts from the first tick
}

function onGameState(msg) {
  // Grid is only sent when it changes — preserve the last known grid otherwise
  if (!msg.grid && gameState) msg.grid = gameState.grid;
  if (inLobby || !msg.grid) {
    // A round is running that we were never shown the start of.
    requestSync();
    return;
  }
  // Sync grid dimensions if a new grid arrived with different size
  if (msg.grid.length > 0) {
    const newH = msg.grid.length;
    const newW = msg.grid[0].length;
    if (newH !== GRID_H || newW !== GRID_W) {
      GRID_H = newH;
      GRID_W = newW;
      resizeCanvas();
    }
  }
  // Detect local player death
  const prevMe = gameState && myId ? gameState.players.find(p => p.id === myId) : null;
  const nextMe = myId ? msg.players.find(p => p.id === myId) : null;
  if (prevMe && prevMe.alive && nextMe && !nextMe.alive) {
    // Check if there's already a winner (last player standing)
    const alivePlayers = msg.players.filter(p => p.alive);
    const winnerName = alivePlayers.length === 1 ? alivePlayers[0].name : null;
    showDiedOverlay(winnerName);
  }
  noteSnapshot(msg);
  gameState = msg;
  updateScoreboard(msg.players);
  if (quitModal.style.display !== 'none') renderBootList();
}

// --- Lobby UI ---
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, c => HTML_ESCAPES[c]);
}

function playerThumb(p) {
  return p.sprite
    ? `<img class="player-sprite-thumb" src="${spriteUrl(p.sprite)}" alt="">`
    : `<div class="player-color" style="background:${escapeHtml(p.color || '#888')}"></div>`;
}

// The ✕ on everyone else's tag. Anyone can boot anyone — it's how a seat that
// is stuck on someone who isn't really there gets cleared.
function bootButton(p) {
  if (p.id === myId) return '';
  return `<button type="button" class="boot-btn" data-boot="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}"` +
    ` title="Boot ${escapeHtml(p.name)}" aria-label="Boot ${escapeHtml(p.name)}">✕</button>`;
}

function setHtml(el, html) {
  if (el.__html !== html) {
    el.innerHTML = html;
    el.__html = html;
  }
}

function renderWaitingQueue(data) {
  if (data.waiting && data.waiting.length > 0) {
    waitingQueue.style.display = 'block';
    setHtml(waitingQueue, `<p class="waiting-label">Up next:</p>` +
      data.waiting.map((p, i) =>
        `<div class="player-tag waiting-tag${p.id === myId ? ' player-me' : ''}">${playerThumb(p)}` +
        `<span class="player-name">${escapeHtml(p.name)}</span><span style="color:#aaa;">#${i + 1}</span>${bootButton(p)}</div>`
      ).join(''));
  } else {
    waitingQueue.style.display = 'none';
    setHtml(waitingQueue, '');
  }
}

function updateLobbyUI(data) {
  lobbyOptions.style.display = '';
  startBtn.style.display = '';

  // Active player list — show checkmark for ready players
  setHtml(playerList, data.players.map(p =>
    `<div class="player-tag${p.id === myId ? ' player-me' : ''}">
      ${playerThumb(p)}
      <span class="player-name">${escapeHtml(p.name)}</span>
      <span class="ready-check${p.ready ? ' ready-check-on' : ''}">✓</span>
      <span style="color:#ffd700;">${p.wins}W</span>
      ${bootButton(p)}
    </div>`
  ).join(''));

  renderWaitingQueue(data);

  // Map select
  if (mapSelect.children.length !== data.maps.length) {
    mapSelect.innerHTML = data.maps.map(m =>
      `<option value="${m.index}">${escapeHtml(m.name)} — ${escapeHtml(m.description)}</option>`
    ).join('');
  }
  serverSelectedMap = data.selectedMap;
  if (document.activeElement !== mapSelect) mapSelect.value = data.selectedMap;

  // Large-map badge
  let largeMapNote = document.getElementById('large-map-note');
  if (!largeMapNote) {
    largeMapNote = document.createElement('p');
    largeMapNote.id = 'large-map-note';
    largeMapNote.className = 'large-map-note';
    mapSelect.closest('label').insertAdjacentElement('afterend', largeMapNote);
  }
  if (data.usingLargeMaps) {
    largeMapNote.textContent = '⬆ 5+ players detected — using expanded maps (23×19) with 8 spawn points';
    largeMapNote.style.display = 'block';
  } else {
    largeMapNote.style.display = 'none';
  }

  // Drop rate — don't fight the slider while this player is dragging it
  serverDropRate = data.itemDropRate;
  if (!draggingDropRate) {
    dropRate.value = data.itemDropRate;
    dropRateVal.textContent = data.itemDropRate + '%';
  }

  // Ready button state
  const me = data.players.find(p => p.id === myId);
  const iAmReady = !!(me && me.ready);
  const readyCount = data.players.filter(p => p.ready).length;
  const total = data.players.length;

  if (total < 2) {
    startBtn.disabled = true;
    startBtn.textContent = 'Ready Up (need 2+ players)';
    startBtn.classList.remove('btn-ready');
  } else {
    startBtn.disabled = false;
    startBtn.textContent = iAmReady ? '✓ Ready!' : 'Ready Up';
    startBtn.classList.toggle('btn-ready', iAmReady);
  }

  // Ready count hint
  let hint = document.getElementById('ready-hint');
  if (!hint) {
    hint = document.createElement('p');
    hint.id = 'ready-hint';
    hint.className = 'waiting-label';
    startBtn.insertAdjacentElement('beforebegin', hint);
  }
  hint.style.display = '';
  hint.textContent = total >= 2
    ? `${readyCount} / ${total} ready`
    : '';
}

// --- Died overlay ---
let diedFadeTimer = null;
let diedHideTimer = null;
function showDiedOverlay(winnerName) {
  const el = document.getElementById('died-overlay');
  const winnerEl = document.getElementById('died-winner');
  if (winnerName) {
    winnerEl.textContent = `🏆 ${winnerName} wins!`;
    winnerEl.style.display = 'block';
  } else {
    winnerEl.style.display = 'none';
  }
  el.style.display = 'flex';
  el.style.opacity = '1';
  clearTimeout(diedFadeTimer);
  clearTimeout(diedHideTimer);
  // Fade out after 3s — round end will also hide it
  diedFadeTimer = setTimeout(() => { el.style.opacity = '0'; }, 3000);
  diedHideTimer = setTimeout(() => { el.style.display = 'none'; el.style.opacity = '1'; }, 3800);
}
function hideDiedOverlay() {
  clearTimeout(diedFadeTimer);
  clearTimeout(diedHideTimer);
  const el = document.getElementById('died-overlay');
  el.style.display = 'none';
  el.style.opacity = '1';
}

function updateSpectatorBanner() {
  if (!isSpectating) {
    spectatorBanner.style.display = 'none';
    return;
  }
  spectatorBanner.style.display = 'block';
  spectatorBanner.textContent = queuePosition > 0
    ? `👁 Watching • You're #${queuePosition} in queue`
    : '👁 Watching';
}

function updateSpectatorLobbyUI(data) {
  // Spectator sees a stripped-down waiting screen
  const myPos = data.waiting.findIndex(p => p.id === myId) + 1;
  queuePosition = myPos;
  const full = data.players.length >= (data.maxPlayers || 8);
  setHtml(playerList,
    `<p class="waiting-label" style="color:#ffd700;margin-bottom:8px;">You're #${myPos} in queue — ` +
    (full ? `the game is full, you'll get the next free place.` : `you'll join next round!`) + `</p>` +
    `<p class="waiting-label">In the game:</p>` +
    data.players.map(p =>
      `<div class="player-tag">${playerThumb(p)}<span class="player-name">${escapeHtml(p.name)}</span>` +
      `<span style="color:#ffd700;">${p.wins}W</span>${bootButton(p)}</div>`
    ).join(''));
  renderWaitingQueue(data);

  // Hide controls spectators shouldn't see
  lobbyOptions.style.display = 'none';
  startBtn.style.display = 'none';
  const hint = document.getElementById('ready-hint');
  if (hint) hint.style.display = 'none';
}

// Returns an icon badge — uses URL directly so mobile browsers load it lazily without a .complete check
function iconBadge(sym, cssClass, label) {
  if (iconUrls[sym]) {
    return `<img src="${iconUrls[sym]}" alt="${escapeHtml(label)}" title="${escapeHtml(label)}" class="pu-badge-icon-standalone">`;
  }
  return `<span class="pu-badge ${cssClass}" title="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
}

// --- Scoreboard with powerup badges ---
// State arrives 20 times a second but the scoreboard rarely changes; only touch
// the DOM when it actually has (rebuilding it each time re-decodes every sprite).
let lastScoreHtml = null;
function updateScoreboard(players) {
  const html = players.map(p => {
    const isMe = p.id === myId;
    const badges = [];

    // Status first: when a card is too narrow for everything, it is the
    // power-ups at the end that get clipped, not "offline" or the curse.
    if (p.alive && p.connected === false) badges.push(`<span class="pu-badge pu-offline" title="Connection lost">offline</span>`);
    if (p.curse)          badges.push(`<span class="pu-badge pu-curse" title="Cursed">☠</span>`);
    if (p.bombRange >= 8) badges.push(iconBadge('FF', 'pu-fire',   'Full Fire'));
    else if (p.bombRange > 1) badges.push(iconBadge('F', 'pu-fire', `F:${p.bombRange}`));
    if (p.maxBombs > 1)   badges.push(iconBadge('B',  'pu-bomb',   `B:${p.maxBombs}`));
    if (p.speed > 1)      badges.push(iconBadge('S',  'pu-speed',  `S:${p.speed}`));
    if (p.hasKick)        badges.push(iconBadge('K',  'pu-kick',   'K'));
    if (p.hasShield)      badges.push(iconBadge('SH', 'pu-shield', 'SH'));

    const thumb = p.sprite
      ? `<img class="score-sprite" src="${spriteUrl(p.sprite)}" alt="">`
      : `<div class="score-color" style="background:${escapeHtml(p.color)}"></div>`;
    const offline = p.alive && p.connected === false;
    return `<div class="score-entry ${p.alive ? '' : 'score-dead'}${isMe ? ' score-me' : ''}${offline ? ' score-offline' : ''}">
      ${thumb}
      <span class="score-name">${escapeHtml(p.name)}</span>
      <span class="score-badges">${badges.join('')}</span>
      <span class="score-stats">${p.wins}W</span>
    </div>`;
  }).join('');
  if (html === lastScoreHtml) return;
  lastScoreHtml = html;
  scoreboard.innerHTML = html;
  // Layout hints for style.css: cards in the row, and columns when stacked in portrait
  scoreboard.style.setProperty('--score-n', String(Math.max(1, players.length)));
  scoreboard.style.setProperty('--score-cols', String(Math.max(1, Math.min(4, players.length))));
  fitScoreboard();
}

// What a card has room for depends on how wide it has ended up: below about
// 100px the win count goes (the name needs the room more), and below about 66px
// the name goes too, leaving the face — rather than showing either as a
// clipped sliver. Card width comes from the grid alone, never from what is in
// the card, so this cannot feed back on itself.
function fitScoreboard() {
  const card = scoreboard.firstElementChild;
  if (!card) return;
  const w = card.getBoundingClientRect().width;
  if (!w) return;
  gameHeader.classList.toggle('packed', w < 98);
  gameHeader.classList.toggle('faces-only', w < 66);
}

// --- Round End ---
function showRoundEnd(msg) {
  hideDiedOverlay(); // clear the in-game overlay — round-end handles it from here
  quitModal.style.display = 'none';
  releaseAllInput();
  if (timerInterval) clearInterval(timerInterval); // the clock stops with the round
  timerInterval = null;

  // If the local player died this round, show "You died!" inside the round-end overlay
  // so both messages stay visible together for the full round-end screen
  const roundEndDied = document.getElementById('roundEndDied');
  const iDied = myId && gameState && gameState.players.some(p => p.id === myId && !p.alive);
  roundEndDied.style.display = (iDied && !msg.draw) ? 'block' : 'none';

  roundEndDiv.style.display = 'flex';
  if (msg.draw || !msg.winner) {
    roundEndText.textContent = 'DRAW!';
    roundEndText.style.color = '#ffd700';
  } else {
    roundEndText.textContent = `${msg.winner.name} WINS!`;
    // Black on a near-black overlay is invisible — fall back to white
    roundEndText.style.color = /^#2222/.test(msg.winner.color || '') ? '#fff' : msg.winner.color;
  }
}

// --- Quit / Leave / Boot ---
// touchstart fires instantly on mobile; preventDefault on it cancels the 300ms synthetic click
// so we won't double-fire. The plain click handler catches desktop mice.
function addTapHandler(el, fn) {
  el.addEventListener('touchstart', (e) => { e.preventDefault(); fn(); }, { passive: false });
  el.addEventListener('click', fn);
}

// Tell the server we're going (so the seat is freed immediately rather than
// held for a reconnect), then reload to a clean join screen.
function leaveGame() {
  wantJoined = false;
  markSession(false);
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  let reloaded = false;
  const reload = () => {
    if (reloaded) return;
    reloaded = true;
    window.location.reload();
  };
  if (ws && ws.readyState === 1) {
    leaveDone = reload;
    send({ type: 'leave' });
    setTimeout(reload, 600); // don't wait on an answer that may never come
  } else {
    reload();
  }
}

function openQuitModal() {
  renderBootList();
  quitModal.style.display = 'flex';
}
function closeQuitModal() { quitModal.style.display = 'none'; }

// Everyone else in the round, each with a Boot button.
let gameQueue = []; // spectators waiting for a place, as last told by the server
function renderBootList() {
  const section = document.getElementById('quitBootSection');
  const list = document.getElementById('quitBootList');
  const playing = gameState ? gameState.players.filter(p => p.id !== myId) : [];
  const watching = gameQueue.filter(p => p.id !== myId);
  section.style.display = playing.length + watching.length ? 'block' : 'none';
  const row = (p, status) =>
    `<div class="boot-row">${playerThumb(p)}<span class="player-name">${escapeHtml(p.name)}</span>` +
    `<span class="boot-status">${status}</span>` +
    `<button type="button" class="boot-row-btn" data-boot="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}">Boot</button></div>`;
  setHtml(list,
    playing.map(p => row(p, p.connected === false ? 'offline' : (p.alive ? '' : 'out'))).join('') +
    watching.map(p => row(p, 'watching')).join(''));
}

let bootTarget = null;
function askBoot(id, name) {
  bootTarget = id;
  document.getElementById('bootModalText').textContent = `Boot ${name} from the game?`;
  bootModal.style.display = 'flex';
}
function closeBootModal() {
  bootTarget = null;
  bootModal.style.display = 'none';
}

// Boot buttons are re-created whenever the lists re-render, so listen on the
// containers rather than on the buttons themselves.
function onBootClick(e) {
  const btn = e.target.closest ? e.target.closest('[data-boot]') : null;
  if (!btn) return;
  e.preventDefault();
  askBoot(btn.dataset.boot, btn.dataset.name || 'this player');
}
lobbyInfo.addEventListener('click', onBootClick);
document.getElementById('quitBootList').addEventListener('click', onBootClick);

addTapHandler(quitBtn, openQuitModal);
addTapHandler(document.getElementById('quitCancel'), closeQuitModal);
addTapHandler(document.getElementById('quitConfirm'), leaveGame);
addTapHandler(document.getElementById('bootCancel'), closeBootModal);
addTapHandler(document.getElementById('bootConfirm'), () => {
  if (bootTarget) send({ type: 'boot', targetId: bootTarget });
  closeBootModal();
  closeQuitModal();
});
// Tapping the dimmed backdrop dismisses a dialog
quitModal.addEventListener('click', (e) => { if (e.target === quitModal) closeQuitModal(); });
bootModal.addEventListener('click', (e) => { if (e.target === bootModal) closeBootModal(); });

// --- Canvas Resize ---
// The board fills whatever room the layout leaves for it: #game-main minus the
// header. Measuring the real boxes (rather than guessing from the window size)
// keeps it right in every orientation, with any number of scoreboard rows.
function resizeCanvas() {
  if (inLobby) return;
  const headerH = gameHeader.offsetHeight;
  const availW = gameMain.clientWidth;
  const availH = gameMain.clientHeight - headerH;
  if (availW <= 0 || availH <= 0) return;
  gameDiv.style.setProperty('--header-h', headerH + 'px'); // overlays and side controls start below it

  const targetW = GRID_W * TILE;
  const targetH = GRID_H * TILE;

  scale = Math.min(availW / targetW, availH / targetH);
  const w = Math.max(1, Math.floor(targetW * scale));
  const h = Math.max(1, Math.floor(targetH * scale));
  // Assigning width/height clears the canvas, so only do it on a real change.
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    drawFrame(performance.now()); // don't leave a blank board until the next frame
  }
  fitScoreboard();
}

window.addEventListener('resize', resizeCanvas);
window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 150));
if (window.visualViewport) window.visualViewport.addEventListener('resize', resizeCanvas);
if (typeof ResizeObserver !== 'undefined') {
  // Catches everything else: the scoreboard wrapping onto another row, the
  // touch controls appearing when a spectator is promoted, and so on.
  const ro = new ResizeObserver(resizeCanvas);
  ro.observe(gameMain);
  ro.observe(gameHeader);
}

// --- Client-side motion smoothing ---
// The server sends positions 20 times a second; the screen redraws 60. Between
// snapshots each player is carried forward at their known speed, so movement is
// smooth without being shown late. When a new snapshot disagrees with where we
// had drawn someone (they stopped or turned), the difference is eased away over
// a few frames instead of snapping.
const renderPos = {};           // playerId → { rx, ry, ox, oy }  drawn position + correction still being eased out
const kickedBombRenderPos = {}; // "x,y,dx,dy" → current client-side moveProgress
let stateAt = 0;                // performance.now() when gameState arrived
let lastRenderTime = null;
const MAX_LEAD = 0.35;          // tiles a player may be carried past the tile they were heading for
const CORRECTION_TC = 0.06;     // seconds — time constant for easing corrections away

function playerSpeed(p) {
  const base = 4 + (p.speed - 1) * 1.2; // tiles per second — same formula as the server
  return p.curse === 'autoSpeed' ? base * 1.8 : base;
}

function tileIsOpen(state, x, y) {
  const row = state.grid[y];
  if (!row || row[x] !== '_') return false;
  if (state.bombs.some(b => b.x === x && b.y === y)) return false;
  return !state.players.some(o => o.alive && !o.moving && o.x === x && o.y === y);
}

// Where player p should be drawn `elapsed` seconds after the snapshot it came in.
function predictPosition(state, p, elapsed) {
  if (!p.moving || !p.alive) return { x: p.x, y: p.y };
  const dx = p.targetX - p.x;
  const dy = p.targetY - p.y;
  const prog = p.moveProgress + playerSpeed(p) * elapsed;
  if (prog <= 1) return { x: p.x + dx * prog, y: p.y + dy * prog };

  // Reached the tile they were heading for. Someone on the move usually keeps
  // going, so carry on a little way if the tile beyond is open; for ourselves
  // we know whether a direction is still being held.
  let keepsGoing = p.curse !== 'autoSpeed' && p.connected !== false;
  if (keepsGoing && p.id === myId) keepsGoing = !!sentDir;
  if (keepsGoing && tileIsOpen(state, p.targetX + dx, p.targetY + dy)) {
    const lead = Math.min(prog - 1, MAX_LEAD);
    return { x: p.targetX + dx * lead, y: p.targetY + dy * lead };
  }
  return { x: p.targetX, y: p.targetY };
}

// A new snapshot is about to replace gameState: note where everyone was drawn
// so the hand-over to the new prediction is seamless.
function noteSnapshot(next) {
  const now = performance.now();
  for (const p of next.players) {
    const r = renderPos[p.id];
    const start = predictPosition(next, p, 0);
    if (!r) {
      renderPos[p.id] = { rx: start.x, ry: start.y, ox: 0, oy: 0 };
      continue;
    }
    r.ox = r.rx - start.x;
    r.oy = r.ry - start.y;
    // Too far to be a correction (new round, respawn): just go there.
    if (Math.abs(r.ox) + Math.abs(r.oy) > 1.25) { r.ox = 0; r.oy = 0; }
  }
  for (const id of Object.keys(renderPos)) {
    if (!next.players.some(p => p.id === id)) delete renderPos[id];
  }
  stateAt = now;
}

function updateRenderPositions(now) {
  if (!gameState) return;
  // (never negative: a redraw straight after a resize can be stamped a hair
  // later than the animation frame that follows it)
  const dt = lastRenderTime ? Math.max(0, Math.min((now - lastRenderTime) / 1000, 0.1)) : 0;
  lastRenderTime = now;
  // If snapshots stop arriving, stop carrying people forward after a moment.
  const elapsed = Math.min(Math.max((now - stateAt) / 1000, 0), 0.15);
  const decay = Math.exp(-dt / CORRECTION_TC);

  gameState.players.forEach(p => {
    const pred = predictPosition(gameState, p, elapsed);
    let r = renderPos[p.id];
    if (!r) r = renderPos[p.id] = { rx: pred.x, ry: pred.y, ox: 0, oy: 0 };
    r.ox *= decay;
    r.oy *= decay;
    r.rx = pred.x + r.ox;
    r.ry = pred.y + r.oy;
  });

  // Interpolate kicked bomb positions — same speed as base player (4 tiles/sec)
  const KICK_SPEED = 4;
  const activeKickedKeys = new Set();
  (gameState.kickedBombs || []).forEach(kb => {
    const key = `${kb.x},${kb.y},${kb.dx},${kb.dy}`;
    activeKickedKeys.add(key);
    if (!(key in kickedBombRenderPos)) {
      // Seed from server's authoritative progress
      kickedBombRenderPos[key] = kb.moveProgress;
    }
    // Advance client-side progress, but never exceed 1 (we don't know next tile yet)
    kickedBombRenderPos[key] = Math.min(Math.max(kickedBombRenderPos[key], kb.moveProgress) + KICK_SPEED * dt, 0.999);
  });
  // Clean up entries for kicked bombs that are no longer active
  for (const key of Object.keys(kickedBombRenderPos)) {
    if (!activeKickedKeys.has(key)) delete kickedBombRenderPos[key];
  }
}

// --- Rendering ---
function render(now) {
  requestAnimationFrame(render);
  drawFrame(typeof now === 'number' ? now : performance.now());
}

function drawFrame(now) {
  if (inLobby || !gameState || !gameState.grid) return;

  updateRenderPositions(now);

  const s = TILE * scale;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Draw grid
  for (let y = 0; y < GRID_H; y++) {
    const row = gameState.grid[y];
    if (!row) continue;
    for (let x = 0; x < GRID_W; x++) {
      const tile = row[x];
      const px = x * s;
      const py = y * s;

      // Floor
      ctx.fillStyle = '#4a7a4a';
      ctx.fillRect(px, py, s, s);
      // Floor grid lines
      ctx.strokeStyle = '#3d6b3d';
      ctx.lineWidth = 1;
      ctx.strokeRect(px, py, s, s);

      if (tile === 'W') {
        // Indestructible wall — gray with pseudo-3D
        ctx.fillStyle = '#666';
        ctx.fillRect(px, py, s, s);
        ctx.fillStyle = '#888';
        ctx.fillRect(px + 1, py + 1, s - 4, s - 4);
        ctx.fillStyle = '#555';
        ctx.fillRect(px + 3, py + 3, s - 6, s - 6);
        ctx.strokeStyle = '#333';
        ctx.lineWidth = 2;
        ctx.strokeRect(px, py, s, s);
      } else if (tile === 'B') {
        // Soft block — brown brick
        ctx.fillStyle = '#c4813d';
        ctx.fillRect(px + 1, py + 1, s - 2, s - 2);
        ctx.fillStyle = '#a0692e';
        ctx.fillRect(px + 2, py + 2, s - 4, s / 2 - 2);
        ctx.strokeStyle = '#6b4226';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(px + 1, py + 1, s - 2, s - 2);
        // Brick lines
        ctx.beginPath();
        ctx.moveTo(px + 1, py + s / 2);
        ctx.lineTo(px + s - 1, py + s / 2);
        ctx.moveTo(px + s / 2, py + 1);
        ctx.lineTo(px + s / 2, py + s / 2);
        ctx.moveTo(px + s / 3, py + s / 2);
        ctx.lineTo(px + s / 3, py + s - 1);
        ctx.moveTo(px + s * 2 / 3, py + s / 2);
        ctx.lineTo(px + s * 2 / 3, py + s - 1);
        ctx.strokeStyle = '#6b4226';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
  }

  // Draw powerups
  gameState.powerups.forEach(pu => {
    drawPowerup(pu.x * s, pu.y * s, s, pu.kind);
  });

  // Draw bombs — skip those being kicked (they're drawn separately at interpolated positions)
  const kickedBombPositions = new Set(
    (gameState.kickedBombs || []).map(kb => `${kb.x},${kb.y}`)
  );
  gameState.bombs.forEach(b => {
    if (kickedBombPositions.has(`${b.x},${b.y}`)) return;
    drawBomb(b.x * s, b.y * s, s, b.timer);
  });

  // Draw kicked bombs at their smooth interpolated positions
  (gameState.kickedBombs || []).forEach(kb => {
    const key = `${kb.x},${kb.y},${kb.dx},${kb.dy}`;
    const prog = kickedBombRenderPos[key] ?? kb.moveProgress;
    const rx = kb.x + kb.dx * prog;
    const ry = kb.y + kb.dy * prog;
    drawBomb(rx * s, ry * s, s, kb.timer);
  });

  // Draw explosions
  gameState.explosions.forEach(e => {
    const px = e.x * s;
    const py = e.y * s;
    const intensity = Math.max(0, Math.min(1, e.timer / 0.5));
    ctx.fillStyle = `rgba(255, ${Math.floor(100 + 155 * intensity)}, 0, ${0.5 + 0.5 * intensity})`;
    ctx.fillRect(px, py, s, s);
    // Bright center
    ctx.fillStyle = `rgba(255, 255, 200, ${0.6 * intensity})`;
    ctx.beginPath();
    ctx.arc(px + s / 2, py + s / 2, s * 0.3, 0, Math.PI * 2);
    ctx.fill();
  });

  // Draw players
  gameState.players.forEach(p => {
    if (!p.alive) return;
    const r = renderPos[p.id] || { rx: p.x, ry: p.y };
    const px = r.rx * s;
    const py = r.ry * s;
    drawPlayer(px, py, s, p);
  });
}

function drawPlayer(px, py, s, p) {
  const cx = px + s / 2;
  const cy = py + s / 2;
  const r = s * 0.38;

  // Invincibility flash
  if (p.invincibleTimer > 0 && Math.floor(Date.now() / 100) % 2 === 0) return;

  // Someone whose connection has dropped is drawn faded until they're back
  const offline = p.connected === false;
  if (offline) ctx.globalAlpha = 0.45;

  // Shadow
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.beginPath();
  ctx.ellipse(cx, py + s * 0.92, s * 0.32, s * 0.08, 0, 0, Math.PI * 2);
  ctx.fill();

  const img = spriteImage(p.sprite);

  if (img && img.complete && img.naturalWidth > 0) {
    // --- Sprite image rendering ---
    // Use high-quality smoothing (these are photos, not pixel art)
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // Maintain aspect ratio — fit inside tile, centered
    const margin = s * 0.04;
    const maxW = s - margin * 2;
    const maxH = s - margin * 2;
    const aspect = img.naturalWidth / img.naturalHeight;
    let dw, dh;
    if (aspect >= 1) {
      dw = maxW;
      dh = maxW / aspect;
    } else {
      dh = maxH;
      dw = maxH * aspect;
    }
    const dx = px + margin + (maxW - dw) / 2;
    const dy = py + margin + (maxH - dh) / 2;
    ctx.drawImage(img, dx, dy, dw, dh);

    // Shield: cyan circle around sprite
    if (p.hasShield) {
      ctx.strokeStyle = '#00ffff';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(cx, cy, r + 4, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Curse: purple tint overlay
    if (p.curse) {
      ctx.fillStyle = 'rgba(128, 0, 128, 0.28)';
      ctx.fillRect(dx, dy, dw, dh);
    }

  } else {
    // --- Fallback: drawn Bomberman shape ---
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(cx, cy - r * 0.1, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Face
    const eyeY = cy - r * 0.25;
    const eyeOff = r * 0.25;
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(cx - eyeOff, eyeY, r * 0.15, 0, Math.PI * 2);
    ctx.arc(cx + eyeOff, eyeY, r * 0.15, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#000';
    ctx.beginPath();
    ctx.arc(cx - eyeOff, eyeY, r * 0.07, 0, Math.PI * 2);
    ctx.arc(cx + eyeOff, eyeY, r * 0.07, 0, Math.PI * 2);
    ctx.fill();

    // Antenna
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy - r * 0.1 - r);
    ctx.lineTo(cx, cy - r * 0.1 - r - r * 0.4);
    ctx.stroke();
    ctx.fillStyle = '#ff6600';
    ctx.beginPath();
    ctx.arc(cx, cy - r * 0.1 - r - r * 0.4, r * 0.12, 0, Math.PI * 2);
    ctx.fill();

    // Shield indicator
    if (p.hasShield) {
      ctx.strokeStyle = '#00ffff';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(cx, cy - r * 0.1, r + 4, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Curse tint
    if (p.curse) {
      ctx.fillStyle = 'rgba(128, 0, 128, 0.3)';
      ctx.beginPath();
      ctx.arc(cx, cy - r * 0.1, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  if (offline) ctx.globalAlpha = 1;
}

function drawBomb(px, py, s, timer) {
  const cx = px + s / 2;
  const cy = py + s / 2;
  const r = s * 0.32;

  // Pulse effect
  const pulse = 1 + Math.sin(Date.now() / 100) * 0.06;

  // Bomb body
  ctx.fillStyle = '#222';
  ctx.beginPath();
  ctx.arc(cx, cy + 2, r * pulse, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Highlight
  ctx.fillStyle = 'rgba(255,255,255,0.3)';
  ctx.beginPath();
  ctx.arc(cx - r * 0.2, cy - r * 0.2, r * 0.2, 0, Math.PI * 2);
  ctx.fill();

  // Fuse
  ctx.strokeStyle = '#888';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx + r * 0.3, cy - r * 0.7);
  ctx.quadraticCurveTo(cx + r * 0.6, cy - r * 1.2, cx + r * 0.1, cy - r * 1.1);
  ctx.stroke();

  // Fuse spark
  if (timer < 1.5 || Math.random() > 0.5) {
    ctx.fillStyle = '#ff4400';
    ctx.beginPath();
    ctx.arc(cx + r * 0.1, cy - r * 1.1, 3, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawPowerup(px, py, s, kind) {
  const cx = px + s / 2;
  const cy = py + s / 2;
  const pad = 3;

  const colors = {
    fireUp: '#ff4444', bombUp: '#4444ff', speedUp: '#44bb44',
    fullFire: '#ff8800', kick: '#bbbb44',
    skull: '#6b2fa0', shield: '#00cccc'
  };
  const symbols = {
    fireUp: 'F', bombUp: 'B', speedUp: 'S',
    fullFire: 'FF', kick: 'K',
    skull: 'SK', shield: 'SH'
  };

  const sym = symbols[kind];
  const img = sym ? iconImages[sym] : null;
  const pulse = 0.7 + Math.sin(Date.now() / 200) * 0.3;

  if (img && img.complete && img.naturalWidth > 0) {
    // --- Icon image: fill the whole tile ---
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, px, py, s, s);

  } else {
    // --- Fallback: drawn tile with text symbol ---
    ctx.fillStyle = kind === 'skull' ? '#2a0040' : '#222';
    ctx.fillRect(px + pad, py + pad, s - pad * 2, s - pad * 2);
    ctx.fillStyle = colors[kind] || '#888';
    ctx.globalAlpha = pulse;
    ctx.fillRect(px + pad + 2, py + pad + 2, s - pad * 2 - 4, s - pad * 2 - 4);
    ctx.globalAlpha = 1;

    ctx.strokeStyle = kind === 'skull' ? '#ff00ff' : '#fff';
    ctx.lineWidth = 2;
    ctx.strokeRect(px + pad, py + pad, s - pad * 2, s - pad * 2);

    ctx.fillStyle = '#fff';
    ctx.font = `bold ${Math.floor(s * 0.35)}px Arial`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(sym || '?', cx, cy);

    if (kind === 'skull') {
      ctx.strokeStyle = '#ff00ff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(cx, cy - 2, s * 0.18, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}

// --- Input Handling ---
//
// Movement is reported to the server as "what is being held", and only when
// that changes — not as a stream of single steps. The server keeps the player
// moving for as long as a direction is held and stops them at the end of the
// tile they're on when it's released. That is what makes turning and stopping
// immediate: there is no backlog of queued steps to play out first.
const DIR_KEYS = {
  arrowup: 'up', w: 'up',
  arrowdown: 'down', s: 'down',
  arrowleft: 'left', a: 'left',
  arrowright: 'right', d: 'right'
};
const OPPOSITE = { up: 'down', down: 'up', left: 'right', right: 'left' };

// WASD by where the keys are, not what they type, so it works on AZERTY,
// Cyrillic and the like. Returns the DIR_KEYS name for a key event, or null.
const CODE_KEYS = {
  KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd',
  ArrowUp: 'arrowup', ArrowDown: 'arrowdown', ArrowLeft: 'arrowleft', ArrowRight: 'arrowright'
};
function moveKey(e) {
  if (e.code && CODE_KEYS[e.code]) return CODE_KEYS[e.code];
  const key = (e.key || '').toLowerCase();
  if (key.indexOf('arrow') === 0 && DIR_KEYS[key]) return key; // an arrow is an arrow wherever it sits (numpad…)
  if (e.code) return null; // some other physical key: don't go by the letter it happens to type
  return DIR_KEYS[key] ? key : null; // no e.code at all (some virtual keyboards)
}

const heldKeys = [];  // direction keys currently down, oldest first
let touchDir = null;  // direction from the joystick / d-pad
let sentDir = null;   // what the server was last told
let sentAlt = null;

// The newest key wins. If an older key on the other axis is still held it is
// sent along as a fallback: holding Right and tapping Up early takes the next
// opening upward, and carries on right until there is one.
function currentInput() {
  if (touchDir) return { dir: touchDir, alt: null };
  if (heldKeys.length === 0) return { dir: null, alt: null };
  const dir = DIR_KEYS[heldKeys[heldKeys.length - 1]];
  let alt = null;
  for (let i = heldKeys.length - 2; i >= 0; i--) {
    const d = DIR_KEYS[heldKeys[i]];
    if (d !== dir && d !== OPPOSITE[dir]) { alt = d; break; }
  }
  return { dir, alt };
}

// force: send even if unchanged (the server forgets what was held at the start
// of each round and after a reconnect).
//
// press: this direction is a separate, deliberate press — a key, or a d-pad
// button put down with its own finger — as opposed to wherever a stick or a
// sliding thumb happens to be at this instant. The server never second-guesses
// a press, however brief; a swerve of the stick that is undone within a few
// hundredths of a second it treats as a twitch.
//
// resume: a key was let go and what is left is the key still held underneath
// it. That changes the direction but is not a press of anything, so the server
// queues no step for it.
function pushInput(force, press, resume) {
  const { dir, alt } = currentInput();
  if (!force && dir === sentDir && alt === sentAlt) return;
  sentDir = dir;
  sentAlt = alt;
  if (inLobby) return;
  const msg = { type: 'input', action: 'dir', dir };
  if (alt) msg.alt = alt;
  if (press && dir) msg.press = true;
  if (resume && dir) msg.resume = true;
  send(msg);
}

function setTouchDir(dir, press) {
  touchDir = dir;
  pushInput(false, press);
}

// While a direction is held, confirm it a few times a second. The server stops
// the character if the confirmations dry up — so a connection that stalls
// mid-run doesn't leave it running blind into whatever is ahead.
const HOLD_CONFIRM_MS = 200;
setInterval(() => {
  if (inLobby || !sentDir || isSpectating) return;
  const msg = { type: 'input', action: 'hold', dir: sentDir };
  if (sentAlt) msg.alt = sentAlt;
  send(msg);
}, HOLD_CONFIRM_MS);

// Let go of everything: used when focus is lost, the round ends, the screen
// changes or the connection drops — anywhere a "key up" might never arrive.
function releaseAllInput() {
  heldKeys.length = 0;
  touchDir = null;
  window.dispatchEvent(new Event('bomberman:releaseInput'));
  pushInput();
}

function dropBomb() {
  if (!inLobby) send({ type: 'input', action: 'bomb' });
}

function isTyping() {
  const el = document.activeElement;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

document.addEventListener('keydown', (e) => {
  // Close dialogs with Escape
  if (e.key === 'Escape') {
    closeBootModal();
    closeQuitModal();
    return;
  }

  if (inLobby) {
    if (e.key === 'Enter' && document.activeElement === nameInput) joinBtn.click();
    return;
  }

  // Don't intercept keypresses while typing a chat message
  if (isTyping() || e.ctrlKey || e.metaKey || e.altKey) return;

  const key = moveKey(e);

  // Bomb
  if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') {
    e.preventDefault();
    if (!e.repeat) dropBomb();
    return;
  }

  // Movement
  if (key) {
    e.preventDefault();
    if (!heldKeys.includes(key)) {
      heldKeys.push(key);
      pushInput(false, true);
    }
  }
});

document.addEventListener('keyup', (e) => {
  // macOS never reports the key-up of a key released while Cmd is down, so
  // when Cmd itself comes up, assume everything did.
  if (e.key === 'Meta') {
    if (heldKeys.length) { heldKeys.length = 0; pushInput(); }
    return;
  }
  const i = heldKeys.indexOf(moveKey(e));
  if (i !== -1) {
    heldKeys.splice(i, 1);
    pushInput(false, false, true);
  }
});

// A key released while another window has focus never reports its key-up.
window.addEventListener('blur', releaseAllInput);

// --- Mobile control type (Joystick or D-Pad) ---
// Choice is exposed to the joystick + dpad handlers below so they can no-op when
// the other one is active. Persisted in localStorage so it survives reloads.
let controlType = 'joystick';
try {
  const saved = localStorage.getItem('bomberman_control_type');
  if (saved === 'joystick' || saved === 'dpad') controlType = saved;
} catch (e) {}

function applyControlType() {
  const joystickEl = document.getElementById('joystick');
  const dpadEl     = document.getElementById('dpad');
  if (joystickEl) joystickEl.style.display = controlType === 'joystick' ? '' : 'none';
  if (dpadEl)     dpadEl.style.display     = controlType === 'dpad'     ? '' : 'none';
  for (const b of document.querySelectorAll('.ctl-btn')) {
    b.classList.toggle('ctl-active', b.dataset.ctl === controlType);
  }
}

function setControlType(type) {
  if (type !== 'joystick' && type !== 'dpad') return;
  releaseAllInput();
  controlType = type;
  try { localStorage.setItem('bomberman_control_type', type); } catch (e) {}
  applyControlType();
}

for (const btn of document.querySelectorAll('.ctl-btn')) {
  btn.addEventListener('click', () => setControlType(btn.dataset.ctl));
}
applyControlType();

// --- Dynamic virtual joystick (mobile) ---
//
// The joystick has no home position. Whichever point inside #joystick-zone the
// thumb first lands on becomes neutral; the ring + knob are drawn there and
// removed on lift, so the next touch builds a fresh joystick somewhere else.
//
// Strictly four directions, nothing diagonal: whichever quadrant the thumb is
// in is the direction. The knob matches — it sits at the centre or in one of
// four cardinal slots, never in a corner, so what you see is what's being sent.
//
// Every direction it reports is a step on the board, so what keeps it precise
// under a real thumb is mostly about *not* reporting things nobody meant:
//
//   • Where the thumb landed stays neutral. Bringing it back there always
//     stops. Only when it strays beyond FOLLOW_RADIUS — past the drawn ring —
//     is the neutral point dragged along behind it, so that however far a
//     thumb wanders, turning round never takes a long trip home first.
//
//   • Sticky edges. To switch between horizontal and vertical the new axis has
//     to win by a clear margin, and letting go needs the thumb well inside the
//     dead zone. A thumb resting near a diagonal or near the centre therefore
//     holds its direction instead of flickering between two.
//
//   • No bounce. Popping out of neutral the opposite way a split second after
//     letting go is the recoil of a flick or a thumb overshooting on its way
//     back, not a decision. That is held back for a moment and dropped unless
//     the thumb stays there. (Only the opposite way: nudging the same way
//     again, or turning a corner, is reported at once.)
//
//   • It only reports changes. The server keeps moving while a direction is
//     held, so there is no repeat timer here and nothing queued up to overshoot
//     with when the thumb lifts.
(function () {
  // ── Tuning constants ─────────────────────────────────────────────────────
  const ENGAGE_RADIUS   = 16;   // px — push this far from neutral to start moving
  const RELEASE_RADIUS  = 8;    // px — come back inside this to stop
  const FOLLOW_RADIUS   = 64;   // px — beyond this (just outside the ring) the neutral point trails the thumb
  const AXIS_BIAS       = 1.2;  // new axis must exceed the current one by 20% to take over
  const KNOB_OFFSET     = 35;   // px — centre → cardinal slot (visual only)
  const BOUNCE_WINDOW_MS = 220; // engaging the opposite way this soon after letting go is suspect…
  const BOUNCE_HOLD_MS   = 60;  // …and is only reported if it is still there this much later

  const joystickRoot  = document.getElementById('joystick');
  const joystickZone  = document.getElementById('joystick-zone');
  const joystickStick = document.getElementById('joystick-stick');
  const joystickKnob  = document.getElementById('joystick-knob');
  if (!joystickRoot || !joystickZone || !joystickStick || !joystickKnob) return;

  // ── State ─────────────────────────────────────────────────────────────────
  let pointerId = null;  // touch identifier (or 'mouse') owning the joystick
  let originX   = 0;     // neutral position, viewport coords
  let originY   = 0;
  let zoneLeft  = 0;     // #joystick-zone's corner, measured when the stick spawns
  let zoneTop   = 0;
  let joyDir    = null;  // direction being reported: 'up' | 'down' | 'left' | 'right' | null
  let thumbDir  = null;  // direction the thumb is in right now (may be waiting to be reported)
  let releasedAt = 0;    // when joyDir last went back to neutral during this touch…
  let releasedDir = null; // …and which direction that let go of
  let bounceTimer = null;

  // ── Direction snapping ────────────────────────────────────────────────────
  function snap4(dx, dy, current) {
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    const horizontal = dx > 0 ? 'right' : 'left';
    const vertical   = dy > 0 ? 'down' : 'up';
    if (current === 'left' || current === 'right') return ay > ax * AXIS_BIAS ? vertical : horizontal;
    if (current === 'up'   || current === 'down')  return ax > ay * AXIS_BIAS ? horizontal : vertical;
    return ax >= ay ? horizontal : vertical;
  }

  // ── Rendering ─────────────────────────────────────────────────────────────

  // Five states only: centred, or slotted into one of the four cardinals. The
  // knob deliberately does not trail the thumb into a corner — it shows the
  // direction being sent, not where the thumb happens to be.
  function drawKnob(dir) {
    const x = dir === 'left' ? -KNOB_OFFSET : dir === 'right' ? KNOB_OFFSET : 0;
    const y = dir === 'up'   ? -KNOB_OFFSET : dir === 'down'  ? KNOB_OFFSET : 0;
    joystickKnob.style.setProperty('--kx', x + 'px');
    joystickKnob.style.setProperty('--ky', y + 'px');
  }

  function placeStick() {
    joystickStick.style.setProperty('--ox', (originX - zoneLeft).toFixed(1) + 'px');
    joystickStick.style.setProperty('--oy', (originY - zoneTop).toFixed(1) + 'px');
  }

  function report(dir) {
    clearTimeout(bounceTimer);
    bounceTimer = null;
    if (dir === joyDir) return;
    if (!dir) {
      releasedAt = Date.now();
      releasedDir = joyDir;
    }
    joyDir = dir;
    joystickStick.dataset.dir = dir || '';
    drawKnob(dir);
    setTouchDir(dir);
  }

  // The thumb is now in `dir` (or back in neutral).
  function setDir(dir) {
    if (dir === thumbDir) return;
    thumbDir = dir;
    // Straight back out of neutral the opposite way just after letting go:
    // wait and see. Nothing else is ever delayed.
    if (dir && joyDir === null && releasedDir && dir === OPPOSITE[releasedDir] &&
        Date.now() - releasedAt < BOUNCE_WINDOW_MS) {
      clearTimeout(bounceTimer);
      bounceTimer = setTimeout(() => { bounceTimer = null; report(thumbDir); }, BOUNCE_HOLD_MS);
      return;
    }
    report(dir);
  }

  function spawn(clientX, clientY) {
    // #joystick-zone is the containing block for the stick, so place the stick
    // relative to it. Measured per gesture — the zone moves on rotate/resize.
    const rect = joystickZone.getBoundingClientRect();
    zoneLeft = rect.left;
    zoneTop  = rect.top;
    originX  = clientX;
    originY  = clientY;
    joyDir   = null;
    thumbDir = null;
    releasedAt = 0;
    releasedDir = null;
    clearTimeout(bounceTimer);
    bounceTimer = null;
    placeStick();
    joystickStick.dataset.dir = '';
    drawKnob(null);
    joystickRoot.classList.add('joy-live');
  }

  // silent: the shared input state is already being cleared by whoever asked.
  function despawn(silent) {
    const hadDir = joyDir !== null;
    clearTimeout(bounceTimer);
    bounceTimer = null;
    pointerId = null;
    joyDir    = null;
    thumbDir  = null;
    joystickStick.dataset.dir = '';
    drawKnob(null);
    joystickRoot.classList.remove('joy-live');
    if (hadDir && silent !== true) setTouchDir(null);
  }

  // ── Core input processing ─────────────────────────────────────────────────

  function processMove(clientX, clientY) {
    let dx = clientX - originX;
    let dy = clientY - originY;
    const dist = Math.hypot(dx, dy);

    // Drag the neutral point along so the thumb is never more than
    // FOLLOW_RADIUS from it. The angle is unchanged, only the distance.
    if (dist > FOLLOW_RADIUS) {
      const pull = (dist - FOLLOW_RADIUS) / dist;
      originX += dx * pull;
      originY += dy * pull;
      dx = clientX - originX;
      dy = clientY - originY;
      placeStick();
    }

    const limit = thumbDir ? RELEASE_RADIUS : ENGAGE_RADIUS;
    if (Math.min(dist, FOLLOW_RADIUS) < limit) {
      setDir(null);
      return;
    }
    setDir(snap4(dx, dy, thumbDir));
  }

  // ── Touch handlers ────────────────────────────────────────────────────────
  //
  // Only touchstart has to land inside the zone: once a touch is captured, the
  // browser keeps delivering its move/end events here even when the thumb
  // wanders onto the board or off the edge of the screen.

  function ownTouch(list) {
    for (const t of list) if (t.identifier === pointerId) return t;
    return null;
  }

  joystickZone.addEventListener('touchstart', (e) => {
    if (inLobby || controlType !== 'joystick') return;
    e.preventDefault();
    if (pointerId !== null) return; // one joystick at a time — ignore extra fingers
    const t = e.changedTouches[0];
    if (!t) return;
    pointerId = t.identifier;
    spawn(t.clientX, t.clientY);
  }, { passive: false });

  joystickZone.addEventListener('touchmove', (e) => {
    if (pointerId === null) return;
    e.preventDefault();
    const t = ownTouch(e.changedTouches);
    if (t) processMove(t.clientX, t.clientY);
  }, { passive: false });

  const onTouchEnd = (e) => {
    if (pointerId === null) return;
    // Our finger has gone if it's in the changed list, or (belt and braces) is
    // simply no longer among the touches on screen.
    if (!ownTouch(e.changedTouches) && ownTouch(e.touches)) return;
    if (e.cancelable) e.preventDefault();
    despawn();
  };

  joystickZone.addEventListener('touchend',    onTouchEnd, { passive: false });
  joystickZone.addEventListener('touchcancel', onTouchEnd, { passive: false });

  // ── Mouse fallback (desktop testing in a narrow/portrait window) ──────────
  joystickZone.addEventListener('mousedown', (e) => {
    if (inLobby || controlType !== 'joystick') return;
    if (pointerId !== null) return;
    e.preventDefault();
    pointerId = 'mouse';
    spawn(e.clientX, e.clientY);
  });

  window.addEventListener('mousemove', (e) => {
    if (pointerId !== 'mouse') return;
    processMove(e.clientX, e.clientY);
  });

  window.addEventListener('mouseup', () => {
    if (pointerId === 'mouse') despawn();
  });

  // Hard-stop when input is released from outside (round over, focus lost…).
  window.addEventListener('bomberman:releaseInput', () => despawn(true));
}());

// --- D-Pad input (alternate mobile control, selected from the lobby) ---
// Works with multi-touch: each touch is tracked by identifier so pressing one
// direction and then sliding the finger onto another direction button works
// the way you'd expect on a physical d-pad.
(function () {
  const dpad = document.getElementById('dpad');
  if (!dpad) return;

  const activeTouches = new Map(); // touchId → direction

  function currentDir() {
    // Most recently engaged direction wins (Map iterates in insertion order).
    let dir = null;
    for (const [, d] of activeTouches) dir = d;
    return dir;
  }

  function isHeld(dir) {
    for (const [, d] of activeTouches) if (d === dir) return true;
    return false;
  }

  function highlight(dir, on) {
    const btn = dpad.querySelector(`.dpad-btn[data-dir="${dir}"]`);
    if (btn) btn.classList.toggle('dpad-active', on);
  }

  // press: a finger put down on the button (as opposed to sliding onto it).
  function startDir(id, dir, press) {
    const prior = activeTouches.get(id);
    if (prior === dir) return;
    // Re-insert so this touch becomes the most recent one.
    activeTouches.delete(id);
    if (prior && !isHeld(prior)) highlight(prior, false);
    activeTouches.set(id, dir);
    highlight(dir, true);
    setTouchDir(currentDir(), press);
  }

  function endTouch(id, silent) {
    const dir = activeTouches.get(id);
    if (!dir) return;
    activeTouches.delete(id);
    if (!isHeld(dir)) highlight(dir, false);
    if (!silent) setTouchDir(currentDir());
  }

  function dirAt(x, y) {
    const el = document.elementFromPoint(x, y);
    const btn = el && el.closest ? el.closest('.dpad-btn') : null;
    return btn && dpad.contains(btn) ? btn.dataset.dir : null;
  }

  dpad.addEventListener('touchstart', (e) => {
    if (controlType !== 'dpad') return;
    e.preventDefault();
    if (inLobby) return;
    for (const t of e.changedTouches) {
      const dir = dirAt(t.clientX, t.clientY);
      if (dir) startDir(t.identifier, dir, true);
    }
  }, { passive: false });

  dpad.addEventListener('touchmove', (e) => {
    if (controlType !== 'dpad') return;
    e.preventDefault();
    const box = dpad.getBoundingClientRect();
    for (const t of e.changedTouches) {
      const dir = dirAt(t.clientX, t.clientY);
      if (dir) { startDir(t.identifier, dir); continue; }
      // Between two buttons (the thin gaps, the empty corners): keep the
      // direction it had, so sliding from one to the next doesn't blip a stop.
      // The empty middle is different — resting there means stop — and so is
      // leaving the pad altogether.
      const fx = (t.clientX - box.left) / box.width;
      const fy = (t.clientY - box.top) / box.height;
      const outside = fx < 0 || fx > 1 || fy < 0 || fy > 1;
      const middle = Math.abs(fx - 0.5) < 0.16 && Math.abs(fy - 0.5) < 0.16; // the centre cell, edge to edge
      if ((outside || middle) && activeTouches.has(t.identifier)) endTouch(t.identifier);
    }
  }, { passive: false });

  const endHandler = (e) => {
    if (controlType !== 'dpad') return;
    if (e.cancelable) e.preventDefault();
    for (const t of e.changedTouches) endTouch(t.identifier);
  };

  dpad.addEventListener('touchend',    endHandler, { passive: false });
  dpad.addEventListener('touchcancel', endHandler, { passive: false });

  // Mouse support for desktop testers who flip the setting manually.
  let mouseHeld = false;
  dpad.addEventListener('mousedown', (e) => {
    if (controlType !== 'dpad' || inLobby) return;
    const btn = e.target.closest && e.target.closest('.dpad-btn');
    if (!btn) return;
    e.preventDefault();
    mouseHeld = true;
    startDir('mouse', btn.dataset.dir, true);
  });
  window.addEventListener('mouseup', () => {
    if (!mouseHeld) return;
    mouseHeld = false;
    endTouch('mouse');
  });

  // Hard-stop when input is released from outside (round over, focus lost…).
  window.addEventListener('bomberman:releaseInput', () => {
    mouseHeld = false;
    for (const id of Array.from(activeTouches.keys())) endTouch(id, true);
  });
}());

// Bomb button: touchstart for instant response; touchend as fallback if touchstart was swallowed.
// Tracked per finger: with two thumbs on the button, one thumb's lift must not
// look like a tap whose touchstart went missing.
const _bombTouches = new Set();
let _bombLastTouchAt = 0;
const bombBtnEl = document.getElementById('bombBtn');
bombBtnEl.addEventListener('touchstart', (e) => {
  e.preventDefault();
  e.stopPropagation();
  for (const t of e.changedTouches) _bombTouches.add(t.identifier);
  _bombLastTouchAt = Date.now();
  dropBomb();
}, { passive: false });
bombBtnEl.addEventListener('touchend', (e) => {
  e.preventDefault();
  e.stopPropagation();
  _bombLastTouchAt = Date.now();
  let missed = false;
  for (const t of e.changedTouches) if (!_bombTouches.delete(t.identifier)) missed = true;
  if (missed) {
    // touchstart was swallowed by something — fire now instead
    dropBomb();
  }
}, { passive: false });
bombBtnEl.addEventListener('touchcancel', (e) => {
  for (const t of e.changedTouches) _bombTouches.delete(t.identifier);
});
// Mouse (desktop, or a touch laptop's trackpad). A click that merely follows a
// touch we already handled is ignored.
bombBtnEl.addEventListener('click', () => {
  if (Date.now() - _bombLastTouchAt > 700) dropBomb();
});

// --- Lobby Controls ---
function startJoining() {
  wantJoined = true;
  markSession(true);
  joinBtn.disabled = true;
  joinBtn.textContent = 'Joining…';
  joinNotice.style.display = 'none';
  clearTimeout(joinTimeout);
  // Still not in after a while: hand the button back so it can be pressed
  // again. (The connection keeps retrying in the background either way.)
  joinTimeout = setTimeout(() => {
    if (myId || !wantJoined) return;
    joinBtn.disabled = false;
    joinBtn.textContent = 'Join Game';
    joinNotice.textContent = "Can't reach the game right now — still trying…";
    joinNotice.style.display = 'block';
  }, 6000);
  if (ws && ws.readyState === 1) sendJoin();
  else connect();
}

joinBtn.addEventListener('click', () => {
  if (joinBtn.disabled || !selectedSprite) return;
  manualJoin = true;
  saveIdentity({
    name: nameInput.value.trim() || spriteLabel(selectedSprite) || 'Player',
    sprite: selectedSprite
  });
  startJoining();
});

// Lobby updates don't touch the picker while it's open (that would change the
// choice under the player's finger); once it closes, show what the server has.
let serverSelectedMap = 0;
mapSelect.addEventListener('change', () => {
  send({ type: 'selectMap', index: parseInt(mapSelect.value, 10) });
  mapSelect.blur();
});
mapSelect.addEventListener('blur', () => {
  setTimeout(() => { mapSelect.value = serverSelectedMap; }, 300);
});

// While the slider is being dragged, lobby updates from the server (including
// echoes of our own changes) must not yank it back.
let draggingDropRate = false;
let dropRateSettle = null;
let serverDropRate = null; // latest value from the server, applied once the drag settles
dropRate.addEventListener('input', () => {
  draggingDropRate = true;
  clearTimeout(dropRateSettle);
  dropRateSettle = setTimeout(() => {
    draggingDropRate = false;
    // Someone else may have moved it meanwhile; their update was skipped above.
    if (serverDropRate !== null) {
      dropRate.value = serverDropRate;
      dropRateVal.textContent = serverDropRate + '%';
    }
  }, 600);
  dropRateVal.textContent = dropRate.value + '%';
  send({ type: 'setDropRate', rate: dropRate.value });
});

startBtn.addEventListener('click', () => {
  send({ type: 'ready' });
});

// Leave Lobby — tells the server, then returns to the join screen. The saved
// character stays preselected for next time.
document.getElementById('leaveLobbyBtn').addEventListener('click', leaveGame);

// --- Chat ---
const chatHistory = [];
const GAME_CHAT_VISIBLE_MS = 12000; // in-game, a message clears off the board after this long
let gameChatExpiry = null;

function chatMsgHtml(msg) {
  if (msg.system) {
    return `<div class="chat-msg chat-system"><span class="chat-msg-text">${escapeHtml(msg.text)}</span></div>`;
  }
  const avatar = msg.sprite
    ? `<img class="chat-msg-avatar" src="${spriteUrl(msg.sprite)}" alt="">`
    : `<div class="chat-msg-avatar-dot" style="background:${escapeHtml(msg.color || '#888')}"></div>`;
  // Black (player 2's colour) is unreadable on the dark chat background
  const nameColor = /^#2222/.test(msg.color || '') ? '#bbb' : (msg.color || '#aaa');
  return `<div class="chat-msg">
    ${avatar}
    <span class="chat-msg-name" style="color:${escapeHtml(nameColor)}">${escapeHtml(msg.name)}:</span>
    <span class="chat-msg-text">${escapeHtml(msg.text)}</span>
  </div>`;
}

function renderLobbyChat() {
  const container = document.getElementById('lobby-chat-messages');
  if (!container) return;
  const html = chatHistory.map(chatMsgHtml).join('');
  if (container.__html === html) return;
  const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 40;
  container.innerHTML = html;
  container.__html = html;
  if (wasAtBottom || container.scrollHeight === container.clientHeight) {
    container.scrollTop = container.scrollHeight;
  }
}

function renderGameChat() {
  const container = document.getElementById('game-chat-messages');
  if (!container) return;
  clearTimeout(gameChatExpiry);
  const now = Date.now();
  const recent = chatHistory.filter(m => now - (m.at || 0) < GAME_CHAT_VISIBLE_MS).slice(-5);
  setHtml(container, recent.map(chatMsgHtml).join(''));
  if (recent.length > 0 && !inLobby) {
    const oldest = Math.min(...recent.map(m => m.at || 0));
    gameChatExpiry = setTimeout(renderGameChat, Math.max(250, oldest + GAME_CHAT_VISIBLE_MS - now + 50));
  }
}

function sendChat(text) {
  text = (text || '').trim();
  if (!text || !myId) return;
  send({ type: 'chat', text });
}

// Lobby chat input
const lobbyChatInput = document.getElementById('lobby-chat-input');
const lobbyChatSend = document.getElementById('lobby-chat-send');

function submitLobbyChat() {
  if (!lobbyChatInput.value.trim()) return;
  sendChat(lobbyChatInput.value);
  lobbyChatInput.value = '';
}

lobbyChatSend.addEventListener('click', submitLobbyChat);
lobbyChatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); submitLobbyChat(); }
  e.stopPropagation();
});

// Game chat
const gameChatBtn = document.getElementById('game-chat-btn');
const gameChatInputRow = document.getElementById('game-chat-input-row');
const gameChatInput = document.getElementById('game-chat-input');
const gameChatSend = document.getElementById('game-chat-send');

function toggleGameChatInput(forceOpen) {
  const showing = gameChatInputRow.style.display !== 'none';
  const open = forceOpen !== undefined ? forceOpen : !showing;
  gameChatInputRow.style.display = open ? 'flex' : 'none';
  if (open) {
    releaseAllInput(); // typing must not leave the character running
    gameChatInput.focus();
  } else {
    gameChatInput.blur();
  }
}

function submitGameChat() {
  if (gameChatInput.value.trim()) {
    sendChat(gameChatInput.value);
    gameChatInput.value = '';
  }
  toggleGameChatInput(false);
}

addTapHandler(gameChatBtn, () => toggleGameChatInput());
addTapHandler(gameChatSend, submitGameChat);

gameChatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); submitGameChat(); }
  if (e.key === 'Escape') { toggleGameChatInput(false); }
  e.stopPropagation();
});

// --- Keep the page still ---
// This is a fixed, full-screen game: nothing should ever pan, bounce or zoom
// the page itself. style.css does most of it (touch-action, fixed body); these
// cover what CSS can't on iOS, which ignores user-scalable=no.
['gesturestart', 'gesturechange', 'gestureend'].forEach(type => {
  document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
});
document.addEventListener('touchmove', (e) => {
  if (e.touches.length > 1) e.preventDefault(); // two fingers = pinch
}, { passive: false });

// The on-screen keyboard can leave the page scrolled after it closes.
function pinPage() {
  if (isTyping()) return;
  if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
  if (document.documentElement.scrollTop || document.documentElement.scrollLeft) {
    document.documentElement.scrollTop = 0;
    document.documentElement.scrollLeft = 0;
  }
  if (document.body.scrollTop || document.body.scrollLeft) {
    document.body.scrollTop = 0;
    document.body.scrollLeft = 0;
  }
}
window.addEventListener('scroll', pinPage, { passive: true });
document.addEventListener('focusout', () => setTimeout(pinPage, 100));

// --- Start ---
// If this tab was in the game before a refresh, go straight back in — once it
// is actually being looked at. A tab the browser restores in the background
// must not take the seat from wherever the player really is.
function resumeSession() {
  if (wantJoined) return;
  startJoining();
  joinBtn.textContent = 'Rejoining…';
}
if (hadSession() && loadIdentity() && loadIdentity().sprite) {
  if (!pageHidden()) {
    resumeSession();
  } else {
    const whenShown = () => {
      if (pageHidden()) return;
      document.removeEventListener('visibilitychange', whenShown);
      if (hadSession()) resumeSession(); // (unless they've since left, or joined by hand)
    };
    document.addEventListener('visibilitychange', whenShown);
  }
}

// Start render loop
render();

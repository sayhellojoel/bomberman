// test/server.test.js — end-to-end checks of the game server's protocol.
// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');
const { startServer, Client, startRound, sleep, ROOT } = require('./helpers');

// Each test gets its own server so nothing leaks between them.
function withServer(fn, env) {
  return async () => {
    const server = await startServer(env);
    try {
      await fn(server);
      assert.ok(server.alive(), 'server process died during the test:\n' + server.log());
    } finally {
      await server.stop();
    }
  };
}

function get(url, { rawPath } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: rawPath || u.pathname + u.search }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

const names = msg => msg.players.map(p => p.name);

// ───────────────────────────────────────────────────────── joining & sessions

test('joining seats you in the lobby', withServer(async server => {
  const a = new Client(server, 'Ann');
  const joined = await a.enter();
  assert.equal(joined.type, 'joined');
  assert.equal(joined.phase, 'lobby');
  const lobby = await a.untilLobby();
  assert.deepEqual(names(lobby), ['Ann']);
  assert.equal(lobby.players[0].id, a.id);
}));

test('a second connection from the same device takes the seat over instead of being refused', withServer(async server => {
  const a1 = new Client(server, 'Ann', { deviceId: 'phone-1' });
  const first = await a1.enter();
  await a1.untilLobby();

  // The old socket is still open as far as the server can tell — exactly what a
  // slept phone or a refreshed page looks like.
  const a2 = new Client(server, 'Ann', { deviceId: 'phone-1' });
  const replaced = a1.next('replaced');
  const second = await a2.enter();
  assert.equal(second.type, 'joined');
  assert.equal(second.playerId, first.playerId, 'same device keeps the same player id');
  await replaced;

  await a2.untilLobby();
  await sleep(100);
  assert.equal(a2.lobby.players.length, 1, 'no ghost left behind');
  assert.ok(!a2.has('error'));

  // The replaced socket closing must not take the seat with it.
  await sleep(1300);
  const b = new Client(server, 'Bob');
  await b.enter();
  const l2 = await b.untilLobby(l => l.players.length === 2);
  assert.deepEqual(names(l2).sort(), ['Ann', 'Bob']);
}));

test('a join still in flight from the replaced connection does not steal the seat back', withServer(async server => {
  const other = new Client(server, 'Other');
  await other.enter();
  const x1 = new Client(server, 'Ann', { deviceId: 'phone-1' });
  await x1.enter();
  const x2 = new Client(server, 'Ann', { deviceId: 'phone-1' });
  await x2.connect();

  // The old connection keeps sending join (a second tab retrying) while the new
  // one joins, so some of its joins land after it has been told it was replaced.
  let spam = true;
  (function loop() {
    if (!spam) return;
    if (x1.ws.readyState === WebSocket.OPEN) x1.join();
    setImmediate(loop);
  })();
  await sleep(5);
  x2.join();
  await x2.next('joined');
  await sleep(30);
  spam = false;

  await sleep(1500); // past the forced close of the replaced socket
  assert.ok(!x2.has('replaced'), 'the newest connection was replaced by the old one');
  assert.ok(!x2.closed, 'the newest connection was closed');
  other.clear();
  other.send({ type: 'sync' });
  const lobby = await other.next('lobby');
  assert.deepEqual(names(lobby).sort(), ['Ann', 'Other'], 'Ann lost her seat');
}));

test('a client from before the update is told to refresh', withServer(async server => {
  const old = new Client(server, 'Old');
  await old.connect();
  old.send({ type: 'join', name: 'Old', deviceId: 'old-device', sprite: 'Adam.png' }); // no protocol version
  const err = await old.next('error');
  assert.match(err.message, /refresh/i);
}));

test('leaving the lobby frees the seat; coming back keeps the same id', withServer(async server => {
  const a = new Client(server, 'Ann');
  const b = new Client(server, 'Bob');
  await a.enter(); await b.enter();
  const id = b.id;
  const gone = a.waitFor(m => m.type === 'lobby' && m.players.length === 1);
  await b.close();
  await gone;
  const back = new Client(server, 'Bob', { deviceId: b.deviceId });
  const joined = await back.enter();
  assert.equal(joined.playerId, id);
}));

test('colours stay unique after someone leaves and someone else joins', withServer(async server => {
  const a = new Client(server, 'A'), b = new Client(server, 'B'), c = new Client(server, 'C');
  await a.enter(); await b.enter(); await c.enter();
  await a.close();
  await sleep(100);
  const d = new Client(server, 'D');
  await d.enter();
  const lobby = await d.untilLobby(l => l.players.some(p => p.name === 'D'));
  assert.equal(lobby.players.length, 3);
  const colours = lobby.players.map(p => p.color);
  assert.equal(new Set(colours).size, colours.length, 'duplicate colour: ' + colours.join(','));
}));

test('when the roster is full the next person queues and is seated when a place opens', withServer(async server => {
  const seated = [];
  for (let i = 0; i < 8; i++) { const c = new Client(server, 'P' + i); await c.enter(); seated.push(c); }
  const ninth = new Client(server, 'Nine');
  const who = await ninth.enter();
  assert.equal(who.type, 'spectate');
  assert.equal(who.queuePosition, 1);
  const promoted = ninth.next('joined');
  await seated[0].close();
  await promoted;
}));

test('explicit leave is acknowledged and removes the player', withServer(async server => {
  const a = new Client(server, 'Ann'), b = new Client(server, 'Bob');
  await a.enter(); await b.enter();
  const alone = a.waitFor(m => m.type === 'lobby' && m.players.length === 1);
  b.send({ type: 'leave' });
  await b.next('left');
  await alone;
}));

// ───────────────────────────────────────────────────────────── round lifecycle

test('everyone ready starts the round and both players get the board', withServer(async server => {
  const [a, b] = await startRound(server, ['Ann', 'Bob']);
  for (const c of [a, b]) {
    assert.ok(c.state.grid, 'grid delivered');
    assert.equal(c.state.grid.length, 13);
    assert.equal(c.state.players.length, 2);
    assert.ok(c.me().alive);
  }
}));

test('one player cannot start alone', withServer(async server => {
  const a = new Client(server, 'Ann');
  await a.enter();
  a.send({ type: 'ready' });
  await sleep(200);
  assert.ok(!a.has('gameStart'));
}));

test('the round starts when the last unready player leaves', withServer(async server => {
  const a = new Client(server, 'Ann'), b = new Client(server, 'Bob'), c = new Client(server, 'Cat');
  await a.enter(); await b.enter(); await c.enter();
  a.send({ type: 'ready' });
  b.send({ type: 'ready' });
  await sleep(100);
  assert.ok(!a.has('gameStart'));
  const started = a.next('gameStart');
  await c.close();
  await started;
}));

test('a round can be played to the end and a new one started (the "restart" case)', withServer(async server => {
  const [a, b] = await startRound(server, ['Ann', 'Bob']);

  // Bob walks away; Ann's bomb goes off under her.
  a.send({ type: 'input', action: 'bomb' });
  await a.untilState(s => s.bombs.length === 1, 1000, 'bomb placed');
  const bomb = a.state.bombs[0];
  assert.deepEqual([bomb.x, bomb.y], [a.me().x, a.me().y]);
  assert.ok(!('remote' in bomb));

  const end = await b.next('roundEnd', 5000);
  assert.equal(end.draw, false);
  assert.equal(end.winner.id, b.id);

  // Everyone goes back to the lobby together…
  const [la, lb] = await Promise.all([a.untilLobby(), b.untilLobby()]);
  assert.deepEqual(names(la).sort(), ['Ann', 'Bob']);
  assert.equal(lb.players.find(p => p.id === b.id).wins, 1);
  assert.ok(la.players.every(p => !p.ready), 'ready flags reset');

  // …and can go again.
  const again = [a.next('gameStart'), b.next('gameStart')];
  a.send({ type: 'ready' }); b.send({ type: 'ready' });
  await Promise.all(again);
  const s = await a.waitFor(m => m.type === 'gameState' && m.grid);
  assert.ok(s.players.every(p => p.alive));
  assert.equal(s.bombs.length, 0);
}));

test('simultaneous deaths are a draw', withServer(async server => {
  // Two players who never move and both bomb themselves.
  const [a, b] = await startRound(server, ['Ann', 'Bob']);
  a.send({ type: 'input', action: 'bomb' });
  b.send({ type: 'input', action: 'bomb' });
  const end = await a.next('roundEnd', 5000);
  assert.equal(end.draw, true);
  assert.equal(end.winner, null);
}));

// ─────────────────────────────────────────────────── dropped connections in a round

test('a player who drops mid-round and reconnects gets their character back', withServer(async server => {
  const [a, b] = await startRound(server, ['Ann', 'Bob']);
  const id = b.id;
  const pos = [b.me().x, b.me().y];

  await b.kill();
  await a.untilState(s => s.players.find(p => p.id === id).connected === false, 1000, 'Bob shown as disconnected');

  const b2 = new Client(server, 'Bob', { deviceId: b.deviceId });
  const joined = await b2.enter();
  assert.equal(joined.type, 'joined');
  assert.equal(joined.playerId, id);
  assert.equal(joined.phase, 'playing');
  await b2.seen('gameStart');
  const s = await b2.seen('gameState');
  assert.ok(s.grid, 'reconnecting client is sent the board');
  const me = s.players.find(p => p.id === id);
  assert.ok(me.alive);
  assert.deepEqual([me.x, me.y], pos);

  // …and can still play.
  b2.send({ type: 'input', action: 'bomb' });
  await b2.untilState(st => st.bombs.some(x => x.owner === id), 1000, 'bomb from reconnected player');
}, { RECONNECT_GRACE_MS: '3000' }));

test('a player who drops and never returns is removed, and the lobby is not left with a ghost', withServer(async server => {
  const [a, b] = await startRound(server, ['Ann', 'Bob']);
  await b.kill();
  const end = await a.next('roundEnd', 3000);
  assert.equal(end.winner.id, a.id);
  const lobby = await a.untilLobby();
  assert.deepEqual(names(lobby), ['Ann']);

  // Bob can come back afterwards without any "already in the game".
  const b2 = new Client(server, 'Bob', { deviceId: b.deviceId });
  const joined = await b2.enter();
  assert.equal(joined.type, 'joined');
  assert.equal(joined.phase, 'lobby');
}));

test('a player who drops during the results screen is not carried into the lobby', withServer(async server => {
  const [a, b] = await startRound(server, ['Ann', 'Bob']);
  a.send({ type: 'input', action: 'bomb' });
  await b.next('roundEnd', 5000);
  await a.kill();
  const lobby = await b.untilLobby();
  assert.deepEqual(names(lobby), ['Bob']);
}, { ROUND_END_MS: '600' }));

test('when everyone leaves mid-round the server resets to an empty lobby', withServer(async server => {
  const [a, b] = await startRound(server, ['Ann', 'Bob']);
  a.send({ type: 'leave' }); b.send({ type: 'leave' });
  await Promise.all([a.next('left'), b.next('left')]);
  const c = new Client(server, 'Cat');
  const joined = await c.enter();
  assert.equal(joined.type, 'joined');
  assert.equal(joined.phase, 'lobby');
  const lobby = await c.untilLobby();
  assert.deepEqual(names(lobby), ['Cat']);
}));

test('a socket that stops answering pings is cleared out of the lobby', withServer(async server => {
  const a = new Client(server, 'Ann');
  await a.enter();

  // A "ghost": joined, then goes silent without closing (autoPong off = never answers).
  const ghost = new WebSocket(server.url, { autoPong: false });
  await new Promise(r => ghost.on('open', r));
  ghost.send(JSON.stringify({ type: 'join', v: 2, name: 'Ghost', deviceId: 'ghost-device', sprite: 'Adam.png' }));
  await a.waitFor(m => m.type === 'lobby' && m.players.length === 2);
  await a.waitFor(m => m.type === 'lobby' && m.players.length === 1, 3000, 'ghost removed by heartbeat');
  ghost.terminate();
}));

// ─────────────────────────────────────────────────────────────────── spectators

test('someone joining mid-round watches, then is seated for the next round', withServer(async server => {
  const [a, b] = await startRound(server, ['Ann', 'Bob']);
  const c = new Client(server, 'Cat');
  const who = await c.enter();
  assert.equal(who.type, 'spectate');
  assert.equal(who.queuePosition, 1);
  await c.seen('gameStart');
  const s = await c.seen('gameState');
  assert.ok(s.grid, 'spectator is sent the board straight away');
  assert.ok(!c.has('lobby'), 'spectator is not bounced to the lobby while the round is live');

  a.send({ type: 'input', action: 'bomb' });
  await c.next('roundEnd', 5000);
  await c.seen('joined', 2000);
  const lobby = await c.untilLobby();
  assert.deepEqual(names(lobby).sort(), ['Ann', 'Bob', 'Cat']);
  assert.equal(lobby.waiting.length, 0);
}));

test('a queued spectator takes over when a player leaves mid-round', withServer(async server => {
  const [a, b, c] = await startRound(server, ['Ann', 'Bob', 'Cat']);
  const d = new Client(server, 'Dan');
  await d.enter();
  const promoted = d.next('midgameJoin');
  c.send({ type: 'leave' });
  await promoted;
  const s = await a.untilState(st => st.players.some(p => p.id === d.id), 1000, 'Dan in the round');
  const dan = s.players.find(p => p.id === d.id);
  assert.ok(dan.alive);
  assert.ok(dan.invincibleTimer > 0, 'spawn protection');
  assert.equal(s.grid[dan.y][dan.x], '_', 'spawned on open floor');
}));

test('a spectator is not dropped into a round that has already been decided', withServer(async server => {
  const [a, b] = await startRound(server, ['Ann', 'Bob']);
  const w = new Client(server, 'Wes');
  await w.enter();
  // Bob blows himself up; Ann leaves while the result is settling.
  b.send({ type: 'input', action: 'bomb' });
  await a.untilState(s => s.players.some(p => p.id === b.id && !p.alive), 5000, 'Bob dead');
  a.send({ type: 'leave' });
  const end = await w.next('roundEnd', 2000);
  assert.ok(!w.has('midgameJoin'), 'Wes was put into a round that was already over');
  assert.ok(!end.winner || end.winner.id !== w.id, 'Wes credited with a win for a round he never played');
  const lobby = await w.untilLobby();
  assert.deepEqual(names(lobby).sort(), ['Bob', 'Wes']);
  assert.ok(lobby.players.every(p => p.wins === 0));
}));

// ───────────────────────────────────────────────────────────────────────── boot

test('anyone can boot a player from the lobby, and the booted player can rejoin', withServer(async server => {
  const a = new Client(server, 'Ann'), b = new Client(server, 'Bob'), c = new Client(server, 'Cat');
  await a.enter(); await b.enter(); await c.enter();
  const booted = c.next('booted');
  const notice = a.waitFor(m => m.type === 'chat' && m.system);
  const lobby = a.waitFor(m => m.type === 'lobby' && m.players.length === 2);
  b.send({ type: 'boot', targetId: c.id });
  assert.equal((await booted).by, 'Bob');
  assert.match((await notice).text, /Bob booted Cat/);
  assert.deepEqual(names(await lobby).sort(), ['Ann', 'Bob']);

  // Booted, not banned.
  c.clear();
  const back = c.waitFor(m => m.type === 'joined');
  c.join();
  await back;
}));

test('booting the one player who is not ready lets the round start', withServer(async server => {
  const a = new Client(server, 'Ann'), b = new Client(server, 'Bob');
  await a.enter(); await b.enter();
  // A ghost: joined, will never ready up.
  const ghost = new Client(server, 'Ghost');
  await ghost.enter();
  a.send({ type: 'ready' }); b.send({ type: 'ready' });
  await sleep(100);
  assert.ok(!a.has('gameStart'), 'stuck waiting on the ghost');
  const started = a.next('gameStart');
  a.send({ type: 'boot', targetId: ghost.id });
  const msg = await started;
  assert.equal(msg.gridW, 15);
  const s = await a.waitFor(m => m.type === 'gameState');
  assert.equal(s.players.length, 2);
}));

test('a player can be booted mid-round, and a spectator can do the booting', withServer(async server => {
  const [a, b, c] = await startRound(server, ['Ann', 'Bob', 'Cat']);
  const watcher = new Client(server, 'Wes');
  await watcher.enter();
  await sleep(50);
  const booted = c.next('booted');
  watcher.send({ type: 'boot', targetId: c.id });
  await booted;
  await a.untilState(s => !s.players.some(p => p.id === c.id), 1000, 'Cat gone from the round');
  // The freed place goes to the queue, as it does when someone leaves.
  await watcher.seen('midgameJoin', 1000);
}));

test('you cannot boot yourself or someone who is not there', withServer(async server => {
  const a = new Client(server, 'Ann'), b = new Client(server, 'Bob');
  await a.enter(); await b.enter();
  a.clear();
  a.send({ type: 'boot', targetId: a.id });
  a.send({ type: 'boot', targetId: 'nobody' });
  a.send({ type: 'boot' });
  await sleep(150);
  assert.ok(!a.has('booted'));
  assert.ok(!a.types().includes('chat'));

  // Someone who hasn't joined can't boot either.
  const stranger = new Client(server, 'X');
  await stranger.connect();
  stranger.send({ type: 'boot', targetId: a.id });
  await sleep(150);
  assert.ok(!a.has('booted'));
}));

test('booting a name like "__proto__" does not knock queued people out of the queue', withServer(async server => {
  const seated = [];
  for (let i = 0; i < 8; i++) { const c = new Client(server, 'P' + i); await c.enter(); seated.push(c); }
  const nine = new Client(server, 'Nine'), ten = new Client(server, 'Ten');
  await nine.enter(); await ten.enter();
  await seated[0].untilLobby(l => l.waiting.length === 2);
  seated[0].clear();
  for (const targetId of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    seated[0].send({ type: 'boot', targetId });
  }
  await sleep(200);
  assert.ok(!seated[0].types().includes('chat'), 'nobody real was booted, so no notice');
  seated[0].send({ type: 'sync' });
  const lobby = await seated[0].next('lobby');
  assert.deepEqual(lobby.waiting.map(w => w.name), ['Nine', 'Ten'], 'queue intact');

  // …and the queue still moves when a seat opens.
  const promoted = nine.next('joined');
  await seated[1].close();
  await promoted;
}));

// ───────────────────────────────────────────────────────────────────── movement

// Ann spawns top-left at (1,1); (2,1) and (3,1) are always open floor.
test('holding a direction keeps you moving; letting go stops you within the tile', withServer(async server => {
  const [a] = await startRound(server, ['Ann', 'Bob']);
  assert.deepEqual([a.me().x, a.me().y], [1, 1]);
  a.send({ type: 'input', action: 'dir', dir: 'right' });
  await a.untilState(s => a.me(s).x === 2, 1000, 'reached x=2');
  a.send({ type: 'input', action: 'dir', dir: null });
  await sleep(700);
  const me = a.me();
  assert.ok(!me.moving, 'stopped');
  assert.ok(me.x <= 3, `overshot after release: x=${me.x}`);
}));

test('a quick tap moves exactly one tile', withServer(async server => {
  const [a] = await startRound(server, ['Ann', 'Bob']);
  a.send({ type: 'input', action: 'dir', dir: 'right' });
  a.send({ type: 'input', action: 'dir', dir: null });
  await sleep(600);
  assert.deepEqual([a.me().x, a.me().y, a.me().moving], [2, 1, false]);
}));

test('holding a direction covers ground at the expected speed', withServer(async server => {
  const [a] = await startRound(server, ['Ann', 'Bob']);
  // Down from (1,1): (1,2) and (1,3) are always open on the default map.
  a.send({ type: 'input', action: 'dir', dir: 'down' });
  const t0 = Date.now();
  await a.untilState(s => a.me(s).y === 3, 1500, 'two tiles down');
  const elapsed = Date.now() - t0;
  // 2 tiles at 4 tiles/s = 500ms. Allow for tick + broadcast granularity.
  assert.ok(elapsed >= 400 && elapsed <= 800, `two tiles took ${elapsed}ms`);
}));

test('a turn into a wall keeps you moving until the gap (corner buffering)', withServer(async server => {
  const [a] = await startRound(server, ['Ann', 'Bob']);
  // Heading right along the top row from (1,1). "down" at (2,1) is a wall on
  // the default map; without buffering the player would stop dead at (2,1).
  a.send({ type: 'input', action: 'dir', dir: 'right' });
  await a.untilState(s => a.me(s).moving && a.me(s).targetX === 2, 500, 'moving right');
  a.send({ type: 'input', action: 'dir', dir: 'down' });
  await sleep(700);
  const me = a.me();
  assert.ok(me.x >= 3, `stopped against the wall at x=${me.x}`);
  a.send({ type: 'input', action: 'dir', dir: null });
}));

test('the old single-step input still works', withServer(async server => {
  const [a] = await startRound(server, ['Ann', 'Bob']);
  a.send({ type: 'input', action: 'move', dir: 'right' });
  await sleep(500);
  assert.deepEqual([a.me().x, a.me().y], [2, 1]);
}));

test('a bomb can be dropped while walking', withServer(async server => {
  const [a] = await startRound(server, ['Ann', 'Bob']);
  a.send({ type: 'input', action: 'dir', dir: 'right' });
  await a.untilState(s => a.me(s).moving, 500, 'moving');
  a.send({ type: 'input', action: 'bomb' });
  const s = await a.untilState(st => st.bombs.length === 1, 300, 'bomb placed without waiting for the step to finish');
  assert.ok([1, 2].includes(s.bombs[0].x));
  a.send({ type: 'input', action: 'dir', dir: null });
}));

// ──────────────────────────────────────────────────────────────── removed items

test('the remote control item is gone', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(!/hasRemote/.test(src), 'server still tracks hasRemote');
  assert.ok(!/'remote'/.test(src), 'server still lists the remote power-up');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'game.js'), 'utf8');
  assert.ok(!/hasRemote/.test(client), 'client still renders hasRemote');
  assert.ok(!fs.existsSync(path.join(ROOT, 'public', 'Icons', 'RC.png')), 'RC icon still shipped');
});

// ─────────────────────────────────────────────────────────────────── robustness

test('lobby settings are validated and only changeable from the lobby', withServer(async server => {
  const a = new Client(server, 'Ann'), b = new Client(server, 'Bob');
  await a.enter(); await b.enter();
  a.clear();
  a.send({ type: 'selectMap', index: 1.5 });
  a.send({ type: 'selectMap', index: 99 });
  a.send({ type: 'selectMap', index: '2' });
  a.send({ type: 'setDropRate', rate: 500 });
  a.send({ type: 'selectMap', index: 3 });
  const lobby = await a.waitFor(m => m.type === 'lobby' && m.selectedMap !== 0, 1000, 'map change');
  assert.equal(lobby.selectedMap, 3);
  assert.equal(lobby.itemDropRate, 30);

  const started = [a.next('gameStart'), b.next('gameStart')];
  a.send({ type: 'ready' }); b.send({ type: 'ready' });
  await Promise.all(started);
  a.send({ type: 'selectMap', index: 0 });
  a.send({ type: 'setDropRate', rate: 100 });
  a.send({ type: 'input', action: 'bomb' });
  await b.next('roundEnd', 5000);
  const back = await a.untilLobby();
  assert.equal(back.selectedMap, 3, 'map changed mid-round');
  assert.equal(back.itemDropRate, 30, 'drop rate changed mid-round');
}));

test('garbage on the socket does not crash the server', withServer(async server => {
  const a = new Client(server, 'Ann');
  await a.enter();
  const raw = ['null', '[]', '42', '"hi"', '{', '{"type":"input"}', '{"type":"input","action":"dir","dir":"sideways"}',
    '{"type":"join"}', '{"type":"boot","targetId":{}}', '{"type":"chat","text":{"a":1}}', '{"type":"ready","x":[1,2,3]}'];
  for (const r of raw) a.ws.send(r);
  a.ws.send(Buffer.from([0, 1, 2, 255]));
  await sleep(200);
  assert.ok(server.alive(), server.log());

  // An oversized frame closes that socket but nobody else's.
  const b = new Client(server, 'Bob');
  await b.enter();
  a.ws.send('x'.repeat(200000));
  await sleep(300);
  assert.ok(server.alive(), server.log());
  b.clear();
  b.send({ type: 'sync' });
  await b.next('joined');
}));

test('names are trimmed and capped', withServer(async server => {
  const a = new Client(server, '   A very long name indeed   ');
  await a.enter();
  const lobby = await a.untilLobby();
  assert.equal(lobby.players[0].name, 'A very long');
  const b = new Client(server, '   ');
  await b.enter();
  const l2 = await b.untilLobby(l => l.players.length === 2);
  assert.ok(l2.players.some(p => p.name === 'Player'));
}));

test('http: serves the app, stamps the build, and refuses to leave public/', withServer(async server => {
  const index = await get(server.http + '/');
  assert.equal(index.status, 200);
  assert.ok(!index.body.includes('__BUILD__'), 'build placeholder not substituted');
  const version = JSON.parse((await get(server.http + '/api/version')).body);
  assert.ok(index.body.includes(`game.js?v=${version.build}`));

  for (const rawPath of ['/../server.js', '/%2e%2e/server.js', '/..%2fserver.js', '/Icons/../../package.json']) {
    const res = await get(server.http, { rawPath });
    assert.equal(res.status, 404, rawPath + ' → ' + res.status);
    assert.ok(!res.body.includes('WebSocketServer'));
  }
  assert.equal((await get(server.http, { rawPath: '/%' })).status, 400);
  assert.equal((await get(server.http + '/nope.png')).status, 404);
  assert.equal((await get(server.http + '/8%20bit%20originals/Adam.png')).status, 200);
  assert.ok(server.alive());
}));

// ──────────────────────────────────────────────── game rules (in-process, fake clock)

const { loadGame } = require('./sim');

test('rules: a bomb kicked into a burning tile goes off there instead of sliding through the fire', () => {
  const g = loadGame().start(2);
  g.ev(`(() => {
    const a = players[playerOrder[0]]; a.x = a.targetX = 1; a.y = a.targetY = 3; a.hasKick = true;
    const b = players[playerOrder[1]]; b.x = b.targetX = 13; b.y = b.targetY = 11;
    bombs.push({ x: 2, y: 3, owner: 'nobody', timer: 3, range: 1 });
    explosions.push({ x: 4, y: 3, timer: 10 }); // a long-burning blast two tiles ahead
  })()`);
  g.input(0, { action: 'dir', dir: 'right' });
  g.tick(2);
  g.input(0, { action: 'dir', dir: null });
  let furthest = 2;
  for (let i = 0; i < 90 && g.ev('bombs.length'); i++) {
    g.tick();
    for (const b of g.ev('bombs')) furthest = Math.max(furthest, b.x);
  }
  assert.equal(g.ev('bombs.length'), 0, 'the bomb is still sliding about long after reaching the fire');
  assert.ok(furthest <= 4, `the bomb slid through the fire to x=${furthest}`);
  assert.ok(g.ev('explosions.some(e => e.x === 5 && e.y === 3)'), 'it exploded on the burning tile');
});

test('rules: a direction tapped while the autoSpeed curse has control is not replayed when the curse wears off', () => {
  const g = loadGame().start(2);
  g.setRandom(() => 0.3); // the curse always lurches 'down' (column x=7 is open floor all the way)
  g.ev(`(() => {
    const a = players[playerOrder[0]]; a.x = a.targetX = 7; a.y = a.targetY = 5;
    a.curse = 'autoSpeed'; a.curseTimer = 0.5;
  })()`);
  g.input(0, { action: 'dir', dir: 'up' });
  g.input(0, { action: 'dir', dir: null });
  for (let i = 0; i < 120 && g.player(0).curse; i++) g.tick();
  assert.equal(g.player(0).curse, null);
  // Whatever step the curse had started may finish, but nothing new should begin.
  const p = g.player(0);
  const restAt = p.moving ? [p.targetX, p.targetY] : [p.x, p.y];
  g.seconds(1);
  const q = g.player(0);
  assert.deepEqual([q.x, q.y, q.moving], [...restAt, false], 'moved on its own after the curse ended');
});

test('rules: walking towards a kicked bomb stops it in front of you instead of passing through it', () => {
  // Try a range of timings so the player is caught at every point of a step.
  for (let delay = 0; delay < 16; delay++) {
    const g = loadGame().start(2);
    g.ev(`(() => {
      const a = players[playerOrder[0]]; a.x = a.targetX = 9; a.y = a.targetY = 3;
      const b = players[playerOrder[1]]; b.x = b.targetX = 13; b.y = b.targetY = 11;
      const bomb = { x: 3, y: 3, owner: 'nobody', timer: 3, range: 1 };
      bombs.push(bomb);
      kickBomb(bomb, 1, 0); // sliding right, towards Ann
    })()`);
    g.tick(delay);
    g.input(0, { action: 'dir', dir: 'left' });
    let slid = 0;
    for (let i = 0; i < 120; i++) {
      const kb = g.ev('kickedBombs[0]');
      g.tick();
      const b = g.ev('bombs[0]');
      if (!b) break;
      const p = g.player(0);
      assert.ok(b.x < p.x, `delay ${delay}: bomb at x=${b.x} is on or past Ann at x=${p.x}`);
      // When it stops it should be on a tile, not yanked back from half-way into the next one.
      if (kb && !g.ev('kickedBombs.length')) slid = kb.moveProgress;
    }
    assert.ok(slid < 0.25, `delay ${delay}: bomb jumped back ${slid.toFixed(2)} of a tile when it stopped`);
  }
});

// iOS ignores SVG (and data: URL) icons for the home screen and falls back to
// a screenshot of the page; Android wants a real ≥192px PNG to make the app.
test('http: the home-screen icons are real PNGs that load', withServer(async server => {
  const index = (await get(server.http + '/')).body;
  const touch = index.match(/<link rel="apple-touch-icon"[^>]*href="([^"]+)"/);
  assert.ok(touch, 'no apple-touch-icon in index.html');
  const manifest = JSON.parse((await get(server.http + '/manifest.json')).body);
  const pngs = manifest.icons.filter(i => i.type === 'image/png' && !/^data:/.test(i.src));
  assert.ok(pngs.some(i => parseInt(i.sizes, 10) >= 512) && pngs.some(i => parseInt(i.sizes, 10) === 192), 'manifest lacks 192/512 PNG icons');
  for (const src of [touch[1], ...pngs.map(i => i.src)]) {
    const res = await get(new URL(src, server.http + '/').href);
    assert.equal(res.status, 200, src);
    assert.equal(res.headers['content-type'], 'image/png', src);
  }
}));

// ─────────────────────────────────────────────────── follow-ups from review

test('rules: a dead player leaving just as the round is decided does not turn the win into a draw', () => {
  const g = loadGame().start(2);
  // Someone is queued, watching.
  g.ev('handleJoin')({ readyState: 1, send() {} }, { v: 2, name: 'Watcher', deviceId: 'sim-watcher' });
  assert.equal(g.ev('waitingOrder.length'), 1);
  const [a, b] = g.ev('playerOrder.slice()');
  g.ev(`players['${b}'].alive = false`);
  g.tick();                                  // round is now decided; the 100ms settle is running
  assert.ok(g.ev('roundEndTimer'), 'settle timer should be pending');
  g.ev(`removeMember('${b}')`);              // the dead player quits inside that window
  g.tick(12);
  const end = g.ev('lastRoundEnd');
  assert.equal(g.ev('phase'), 'roundEnd');
  assert.equal(end.draw, false, 'the survivor was robbed of the win');
  assert.equal(end.winner.id, a);
});

test('rules: bombs going off together stop at the same soft block (a chain does not burn the item it just uncovered)', () => {
  // Row 1 of the default map is open floor from x=1 to x=13 once cleared.
  const layout = `(() => {
    grid[1][7] = 'B'; grid[1][9] = 'B';
    const far = players[playerOrder[0]]; far.x = far.targetX = 1; far.y = far.targetY = 11;
    const far2 = players[playerOrder[1]]; far2.x = far2.targetX = 13; far2.y = far2.targetY = 11;
    bombs.push({ x: 3, y: 1, owner: 'nobody', timer: 0.001, range: 8 });   // A — its blast reaches B
    bombs.push({ x: 5, y: 1, owner: 'nobody', timer: 3,     range: 8 });   // B — chained by A
  })()`;

  // Every broken block drops an item:
  let g = loadGame().start(2);
  g.ev('itemDropRate = 1');
  g.setRandom(() => 0.01);
  g.ev(layout);
  g.tick();
  assert.equal(g.ev('bombs.length'), 0, 'both bombs went off');
  assert.equal(g.ev('grid[1][7]'), '_', 'first block broken');
  assert.equal(g.ev('grid[1][9]'), 'B', 'the block behind it must survive');
  assert.ok(g.ev('powerups.some(p => p.x === 7 && p.y === 1)'), 'the item it dropped was burnt by the same chain');

  // No items: the second block must still be standing.
  g = loadGame().start(2);
  g.ev('itemDropRate = 0');
  g.ev(layout);
  g.tick();
  assert.equal(g.ev('grid[1][7]'), '_');
  assert.equal(g.ev('grid[1][9]'), 'B', 'a chain reaction broke two blocks in a row');

  // …but the next blast along, on a later tick, does reach it.
  g.ev(`bombs.push({ x: 5, y: 1, owner: 'nobody', timer: 0.001, range: 8 })`);
  g.seconds(1);
  assert.equal(g.ev('grid[1][9]'), '_');
});

test('a boot sticks even if the player was offline when it happened', withServer(async server => {
  const a = new Client(server, 'Ann'), b = new Client(server, 'Bob');
  await a.enter(); await b.enter();
  // Bob's phone is asleep: the socket is still open but he never hears the boot.
  a.send({ type: 'boot', targetId: b.id });
  await a.untilLobby(l => l.players.length === 1);

  // The phone wakes and the app reconnects by itself.
  const b2 = new Client(server, 'Bob', { deviceId: b.deviceId });
  await b2.connect();
  const told = b2.next('booted');
  b2.join({ auto: true });
  assert.equal((await told).by, 'Ann');
  await sleep(150);
  assert.equal(a.lobby.players.length, 1, 'booted player drifted back in on their own');
  // …and again, however often it retries.
  const again = b2.next('booted');
  b2.join({ auto: true });
  await again;

  // Pressing Join themselves is allowed — a boot is not a ban.
  const joined = b2.next('joined');
  b2.join({ auto: false });
  await joined;
  await a.untilLobby(l => l.players.length === 2);
  // And after that their reconnects are ordinary reconnects again.
  const b3 = new Client(server, 'Bob', { deviceId: b.deviceId });
  await b3.connect();
  const back = b3.next('joined');
  b3.join({ auto: true });
  await back;
}));

test('everyone in a round is told who is queued, so a stuck spectator can be booted', withServer(async server => {
  const [a, b] = await startRound(server, ['Ann', 'Bob']);
  const told = a.waitFor(m => m.type === 'queue' && m.waiting.length === 1);
  const w = new Client(server, 'Wes');
  await w.enter();
  const q = await told;
  assert.deepEqual(q.waiting.map(p => [p.id, p.name]), [[w.id, 'Wes']]);

  const emptied = a.waitFor(m => m.type === 'queue' && m.waiting.length === 0);
  const booted = w.next('booted');
  b.send({ type: 'boot', targetId: w.id });
  await booted;
  await emptied;
}));

test('a client "ping" is answered', withServer(async server => {
  const a = new Client(server, 'Ann');
  await a.connect();
  const pong = a.next('pong');
  a.send({ type: 'ping' });
  await pong;
}));

test('http: a revalidated image keeps its cache window', withServer(async server => {
  const first = await get(server.http + '/8%20bit%20originals/Adam.png');
  assert.match(first.headers['cache-control'], /max-age=300/);
  const again = await new Promise((resolve, reject) => {
    const u = new URL(server.http + '/8%20bit%20originals/Adam.png');
    http.get({ host: u.hostname, port: u.port, path: u.pathname, headers: { 'If-None-Match': first.headers.etag } },
      res => { res.resume(); resolve(res); }).on('error', reject);
  });
  assert.equal(again.statusCode, 304);
  assert.match(again.headers['cache-control'], /max-age=300/);
}));

// ───────────────────────────────────────── follow-ups from the controls review

// Row 3 of the default map is open floor from x=1 to x=13 once cleared; above
// it, row 2 has pillars at even x and open floor at odd x.
function onRow3(g, x, extra = '') {
  g.ev(`(() => {
    const a = players[playerOrder[0]]; a.x = a.targetX = ${x}; a.y = a.targetY = 3; ${extra}
    const b = players[playerOrder[1]]; b.x = b.targetX = 13; b.y = b.targetY = 11;
  })()`);
}

test('rules: an early turn carries on for one tile at most — not further the faster you are', () => {
  for (const speed of [1, 4]) {
    const g = loadGame().start(2);
    g.ev(`grid[2][3] = 'W'; grid[2][5] = 'W'; grid[2][7] = 'W'; grid[2][9] = 'W'; grid[2][11] = 'W'`); // no way up at all
    onRow3(g, 1, `a.speed = ${speed};`);
    g.input(0, { action: 'dir', dir: 'right' });
    while (!(g.player(0).x === 2 && g.player(0).moving)) g.tick();   // on the way from 2 to 3
    g.input(0, { action: 'dir', dir: 'up' });                        // a turn that never opens
    g.seconds(1.5);
    const p = g.player(0);
    assert.equal(p.moving, false, `speed ${speed}: still running`);
    assert.ok(p.x <= 4, `speed ${speed}: carried on to x=${p.x} after turning into a wall at x=2–3`);
    assert.ok(p.x >= 4, `speed ${speed}: should still carry on one tile to look for the gap (stopped at x=${p.x})`);
  }
});

test('rules: an early turn still takes the next gap', () => {
  const g = loadGame().start(2);
  onRow3(g, 1);
  g.input(0, { action: 'dir', dir: 'right' });
  g.tick(3);                                 // heading for x=2, where "up" is a pillar
  g.input(0, { action: 'dir', dir: 'up' });
  g.seconds(1.5);
  const p = g.player(0);
  assert.equal(p.x, 3, 'turned at the first opening');
  assert.ok(p.y < 3, 'went up');
});

test('rules: a direction tapped while another is held is not lost', () => {
  const g = loadGame().start(2);
  onRow3(g, 1);
  g.input(0, { action: 'dir', dir: 'right' });
  while (!(g.player(0).x === 2 && g.player(0).moving)) g.tick();     // between x=2 and x=3
  g.input(0, { action: 'dir', dir: 'up', alt: 'right' });            // tap Up while holding Right…
  g.tick(2);
  g.input(0, { action: 'dir', dir: 'right' });                       // …and let it go again
  g.seconds(0.6);
  const p = g.player(0);
  assert.deepEqual([p.x, p.y], [3, 2], 'the tapped step up at x=3 never happened');
  g.input(0, { action: 'dir', dir: null });
});

test('rules: three quick taps are three tiles', () => {
  const g = loadGame().start(2);
  onRow3(g, 1);
  for (let i = 0; i < 3; i++) {
    g.input(0, { action: 'dir', dir: 'right' });
    g.tick(2);
    g.input(0, { action: 'dir', dir: null });
    g.tick(2);
  }
  g.seconds(1.5);
  assert.deepEqual([g.player(0).x, g.player(0).moving], [4, false]);
});

test('rules: a held direction that stops being confirmed is let go (stalled connection)', () => {
  // The client says "still held" a few times a second. Silence = the link has stalled.
  let g = loadGame({ HOLD_TIMEOUT_MS: '600' }).start(2);
  onRow3(g, 1);
  g.input(0, { action: 'dir', dir: 'right' });
  g.seconds(3);
  assert.ok(g.player(0).x <= 5, `ran on blind to x=${g.player(0).x}`);
  assert.equal(g.player(0).moving, false);

  // Confirmed regularly, it runs the whole corridor…
  g = loadGame({ HOLD_TIMEOUT_MS: '600' }).start(2);
  onRow3(g, 1);
  g.input(0, { action: 'dir', dir: 'right' });
  for (let i = 0; i < 20; i++) { g.tick(12); g.input(0, { action: 'hold', dir: 'right' }); }
  assert.equal(g.player(0).x, 13);

  // …and a confirmation arriving after a stall picks the run back up without a new press.
  g = loadGame({ HOLD_TIMEOUT_MS: '600' }).start(2);
  onRow3(g, 1);
  g.input(0, { action: 'dir', dir: 'right' });
  g.seconds(2);
  const stalledAt = g.player(0).x;
  g.input(0, { action: 'hold', dir: 'right' });
  g.tick(40);
  assert.ok(g.player(0).x > stalledAt, 'did not resume');
  // A "still held" is never a fresh press: on its own it must not queue a step.
  g.input(0, { action: 'dir', dir: null });
  g.seconds(1);
  const rest = g.player(0).x;
  g.seconds(1);
  assert.equal(g.player(0).x, rest);
});

// ───────────────────────────────────────── follow-ups from the second verification

test('rules: a twitch of the stick into another direction and straight back is not played out as a step', () => {
  for (const flick of ['up', 'left']) {
    const g = loadGame().start(2);
    onRow3(g, 1);
    g.input(0, { action: 'dir', dir: 'right' });
    while (!(g.player(0).x === 4 && g.player(0).moving)) g.tick();
    g.input(0, { action: 'dir', dir: flick });   // no second key underneath: a joystick / d-pad swerve
    g.tick(2);                                   // 33ms
    g.input(0, { action: 'dir', dir: 'right' });
    const path = [];
    for (let i = 0; i < 60; i++) {
      g.tick();
      const p = g.player(0);
      const at = p.x + ',' + p.y;
      if (path[path.length - 1] !== at) path.push(at);
    }
    assert.deepEqual(path.slice(0, 4), ['4,3', '5,3', '6,3', '7,3'], `${flick} twitch: went ${path.join(' → ')}`);
  }
});

test('rules: a deliberate sidestep (held long enough to mean it) is still honoured', () => {
  const g = loadGame().start(2);
  onRow3(g, 1);
  g.input(0, { action: 'dir', dir: 'right' });
  while (!(g.player(0).x === 4 && g.player(0).moving)) g.tick();
  g.input(0, { action: 'dir', dir: 'up' });
  g.tick(6);                                     // 100ms
  g.input(0, { action: 'dir', dir: 'right' });
  g.seconds(1);
  assert.deepEqual([g.player(0).x, g.player(0).y], [5, 2]);
});

test('rules: nothing pressed in the last moments of the autoSpeed curse is replayed after it', () => {
  for (let lead = 1; lead <= 8; lead++) {
    const g = loadGame().start(2);
    g.setRandom(() => 0.3); // the curse always lurches 'down'; column x=7 is open floor
    g.ev(`(() => {
      const a = players[playerOrder[0]]; a.x = a.targetX = 7; a.y = a.targetY = 1; a.curse = 'autoSpeed'; a.curseTimer = 0.5;
      const b = players[playerOrder[1]]; b.x = b.targetX = 13; b.y = b.targetY = 11;
    })()`);
    g.tick(30 - lead);
    g.input(0, { action: 'dir', dir: 'right' });
    g.input(0, { action: 'dir', dir: null });
    g.input(0, { action: 'move', dir: 'right' }); // the legacy single-step message too
    while (g.player(0).curse) g.tick();
    g.seconds(1);
    assert.equal(g.player(0).x, 7, `tap ${lead} ticks before the curse ended was replayed`);
  }
});

// ───────────────────────────────────────── follow-ups from the final verification

test('rules: a tapped turn that is not open yet is tried once more at the next tile', () => {
  // Holding Right along row 3; Up is tapped (and let go) during the step that
  // ends at x=2, where "up" is a pillar. The gap is one tile further on.
  const g = loadGame().start(2);
  onRow3(g, 1);
  g.input(0, { action: 'dir', dir: 'right', press: true });
  g.tick(3);
  g.input(0, { action: 'dir', dir: 'up', alt: 'right', press: true });
  g.tick(3);
  g.input(0, { action: 'dir', dir: 'right', resume: true });
  g.seconds(1);
  assert.deepEqual([g.player(0).x, g.player(0).y], [3, 2], 'the tap was thrown away at the pillar');

  // …but only once: with no gap at the next tile either, it is forgotten.
  const h = loadGame().start(2);
  h.ev(`grid[2][3] = 'W'`);
  onRow3(h, 1);
  h.input(0, { action: 'dir', dir: 'right', press: true });
  h.tick(3);
  h.input(0, { action: 'dir', dir: 'up', alt: 'right', press: true });
  h.tick(3);
  h.input(0, { action: 'dir', dir: 'right', resume: true });
  while (h.player(0).x < 6) h.tick();
  assert.equal(h.player(0).y, 3, 'the tap was still being replayed three tiles later');
  h.input(0, { action: 'dir', dir: null });
});

test('rules: a key press is never mistaken for a twitch, however brief', () => {
  // Holding Right, a 33ms tap of Left (the opposite key, so no "alt" can vouch for it).
  const g = loadGame().start(2);
  onRow3(g, 1);
  g.input(0, { action: 'dir', dir: 'right', press: true });
  while (!(g.player(0).x === 4 && g.player(0).moving)) g.tick();
  g.input(0, { action: 'dir', dir: 'left', press: true });
  g.tick(2);
  g.input(0, { action: 'dir', dir: 'right', resume: true });  // Left comes up; Right is still down
  const path = [];
  for (let i = 0; i < 70; i++) {
    g.tick();
    const at = g.player(0).x;
    if (path[path.length - 1] !== at) path.push(at);
  }
  assert.deepEqual(path.slice(0, 4), [4, 5, 4, 5], 'the tapped step back was dropped: ' + path.join(' → '));
});

// ───────────────────────────────────────── follow-ups from the last verification

test('rules: a step back refused because of a bomb is not replayed a tile later', () => {
  const g = loadGame().start(2);
  onRow3(g, 1);
  g.input(0, { action: 'dir', dir: 'right', press: true });
  while (g.player(0).x < 4) g.tick();
  g.input(0, { action: 'bomb' });                              // dropped at x=4, and keeps running
  assert.equal(g.ev('bombs.length === 1 && bombs[0].x'), 4);
  while (!(g.player(0).x === 4 && g.player(0).moving)) g.tick();
  g.input(0, { action: 'dir', dir: 'left', press: true });     // a tap back, mid-step to x=5: from there the bomb is in the way
  g.tick(2);
  g.input(0, { action: 'dir', dir: 'right', resume: true });
  const path = [];
  for (let i = 0; i < 50; i++) {
    g.tick();
    const at = g.player(0).x;
    if (path[path.length - 1] !== at) path.push(at);
  }
  for (let i = 1; i < path.length; i++) assert.ok(path[i] >= path[i - 1], 'walked back towards the bomb: ' + path.join(' → '));
  g.input(0, { action: 'dir', dir: null });
});

test('rules: letting a key go is not a press — two quick taps while another key is held are both honoured', () => {
  // Holding Right along row 3: tap Up, then tap Down, both within the step
  // that arrives at x=3 (open above and below).
  const g = loadGame().start(2);
  onRow3(g, 1);
  g.input(0, { action: 'dir', dir: 'right', press: true });
  while (!(g.player(0).x === 2 && g.player(0).moving)) g.tick();
  g.input(0, { action: 'dir', dir: 'up', alt: 'right', press: true });
  g.tick(2);
  g.input(0, { action: 'dir', dir: 'right', resume: true });
  g.tick(5);                                                   // well clear of any "twitch" window
  g.input(0, { action: 'dir', dir: 'down', alt: 'right', press: true });
  g.tick(2);
  g.input(0, { action: 'dir', dir: 'right', resume: true });
  assert.equal(g.ev('players[playerOrder[0]].taps.length'), 2, 'the releases took up room in the queue');
  const path = [];
  for (let i = 0; i < 80; i++) {
    g.tick();
    const p = g.player(0);
    const at = p.x + ',' + p.y;
    if (path[path.length - 1] !== at) path.push(at);
  }
  const joined = path.join(' → ');
  assert.ok(joined.includes('3,3 → 3,2 → 3,3 → 4,3'), 'expected up, down, then on to the right: ' + joined);
  g.input(0, { action: 'dir', dir: null });
});

test('rules: releasing the newer key does not leave the released direction as a fallback', () => {
  // Moving right with Right held on top of Up; Right is let go where Up is a wall.
  const g = loadGame().start(2);
  onRow3(g, 2);                                                 // a pillar above, so Up alone goes nowhere
  g.input(0, { action: 'dir', dir: 'up', press: true });
  g.tick(2);
  assert.deepEqual([g.player(0).x, g.player(0).y], [2, 3]);
  g.input(0, { action: 'dir', dir: 'right', alt: 'up', press: true });
  while (!(g.player(0).x === 3 && g.player(0).moving)) g.tick();   // heading for x=4, a pillar above
  g.input(0, { action: 'dir', dir: 'up', resume: true });
  g.seconds(1);
  assert.deepEqual([g.player(0).x, g.player(0).y], [4, 3], 'carried on right after Right was released');
  g.input(0, { action: 'dir', dir: null });
});

// test/helpers.js — spins up the real server on a spare port and drives it with
// plain WebSocket clients, so tests exercise exactly what a browser would.
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// Starts server.js as a child process. Timings default to short values so the
// suite runs in seconds; pass env to override.
async function startServer(env = {}) {
  const port = env.PORT ? Number(env.PORT) : await freePort(); // PORT: restart on the same address
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ROUND_END_MS: '300',
      RECONNECT_GRACE_MS: '700',
      HEARTBEAT_MS: '400',
      ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });

  // Wait until it accepts connections
  const deadline = Date.now() + 5000;
  for (;;) {
    const ok = await new Promise(resolve => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); resolve(true); });
      s.on('error', () => resolve(false));
    });
    if (ok) break;
    if (Date.now() > deadline) { child.kill(); throw new Error('server did not start:\n' + log); }
    await sleep(40);
  }

  return {
    port,
    url: `ws://127.0.0.1:${port}`,
    http: `http://127.0.0.1:${port}`,
    log: () => log,
    alive: () => child.exitCode === null && child.signalCode === null,
    stop: () => new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill();
    })
  };
}

let deviceSeq = 0;

// A scripted player. Records every message; `next` / `waitFor` await one.
class Client {
  constructor(server, name, opts = {}) {
    this.server = server;
    this.name = name;
    this.deviceId = opts.deviceId || `dev-${process.pid}-${++deviceSeq}-${name}`;
    this.sprite = opts.sprite || 'Adam.png';
    this.msgs = [];
    this.waiters = [];
    this.ws = null;
    this.closed = false;
    this.id = null;
    this.state = null; // last gameState, with the grid carried forward
    this.lobby = null; // last lobby message
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.server.url);
      this.ws = ws;
      this.closed = false;
      ws.on('open', () => resolve(this));
      ws.on('error', reject);
      ws.on('close', () => { this.closed = true; });
      ws.on('message', data => {
        const msg = JSON.parse(data);
        if (msg.type === 'ping') return;
        if (msg.type === 'joined' || msg.type === 'spectate' || msg.type === 'midgameJoin') this.id = msg.playerId;
        if (msg.type === 'lobby') this.lobby = msg;
        if (msg.type === 'gameStart') this.lobby = null; // whatever the lobby said is history now
        if (msg.type === 'gameState') {
          if (!msg.grid && this.state) msg.grid = this.state.grid;
          this.state = msg;
        }
        this.msgs.push(msg);
        this.waiters = this.waiters.filter(w => !w(msg));
      });
    });
  }

  send(msg) { this.ws.send(JSON.stringify(msg)); }

  join(extra = {}) {
    this.send({ type: 'join', v: 2, name: this.name, deviceId: this.deviceId, sprite: this.sprite, ...extra });
  }

  // Connect + join, resolving once the server has said who we are.
  async enter(extra) {
    await this.connect();
    const who = this.waitFor(m => m.type === 'joined' || m.type === 'spectate');
    this.join(extra);
    return who;
  }

  // Resolves with the first message (from now on) matching pred.
  waitFor(pred, timeout = 3000, label = '') {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${this.name}: timed out waiting for ${label || pred.toString()}\n  recent: ` +
          this.msgs.slice(-6).map(m => m.type).join(', ')));
      }, timeout);
      this.waiters.push(msg => {
        if (!pred(msg)) return false;
        clearTimeout(timer);
        resolve(msg);
        return true;
      });
    });
  }

  next(type, timeout) { return this.waitFor(m => m.type === type, timeout, type); }

  // Like next(), but also satisfied by a message that has already arrived.
  seen(type, timeout) {
    const got = this.msgs.find(m => m.type === type);
    return got ? Promise.resolve(got) : this.next(type, timeout);
  }

  // Resolves once a gameState satisfying pred arrives.
  untilState(pred, timeout = 5000, label = 'state condition') {
    if (this.state && pred(this.state)) return Promise.resolve(this.state);
    return this.waitFor(m => m.type === 'gameState' && pred(m), timeout, label);
  }

  // Resolves once the lobby looks the way pred wants — straight away if it
  // already does. (Prefer this to next('lobby'): the lobby update that follows
  // a join often arrives in the same packet as the join's own reply.)
  untilLobby(pred = () => true, timeout = 3000, label = 'lobby condition') {
    if (this.lobby && pred(this.lobby)) return Promise.resolve(this.lobby);
    return this.waitFor(m => m.type === 'lobby' && pred(m), timeout, label);
  }

  me(state = this.state) { return state && state.players.find(p => p.id === this.id); }

  clear() { this.msgs.length = 0; }
  types() { return this.msgs.map(m => m.type); }
  has(type) { return this.msgs.some(m => m.type === type); }

  close() {
    return new Promise(resolve => {
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED) return resolve();
      this.ws.once('close', resolve);
      this.ws.close();
    });
  }

  // Drop the connection without a goodbye, like a phone losing signal.
  kill() {
    return new Promise(resolve => {
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED) return resolve();
      this.ws.once('close', resolve);
      this.ws.terminate();
    });
  }
}

// Seat `names` in the lobby and ready everyone up; resolves when the round is live.
async function startRound(server, names, opts = {}) {
  const clients = [];
  for (const n of names) {
    const c = new Client(server, n, opts[n]);
    await c.enter();
    clients.push(c);
  }
  const started = clients.map(c => c.next('gameStart'));
  const firstState = clients.map(c => c.untilState(s => !!s.grid));
  for (const c of clients) c.send({ type: 'ready' });
  await Promise.all(started);
  await Promise.all(firstState);
  return clients;
}

module.exports = { startServer, Client, startRound, sleep, ROOT };

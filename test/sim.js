// test/sim.js — loads server.js in-process with the network stubbed out and a
// fake clock, so game rules (kicks, blasts, curses…) can be set up exactly and
// stepped tick by tick. For protocol behaviour use helpers.js instead.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

// env: extra environment for the server. The "held direction must keep being
// confirmed" timeout is off unless asked for, since these tests feed inputs
// straight in rather than through a client that confirms them.
function loadGame(env = {}) {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8') +
    '\n;module.exports.__eval = (code) => eval(code);';

  let now = 1e12;
  class FakeDate extends Date { static now() { return now; } }
  const timers = [];
  const fakeHttp = { createServer: () => ({ listen() {} }) };
  class FakeWSS { constructor() { this.clients = new Set(); } on() {} }
  const mod = { exports: {} };
  const sandbox = {
    module: mod, exports: mod.exports, __dirname: ROOT, Buffer,
    process: Object.create(process, { env: { value: { ...process.env, HOLD_TIMEOUT_MS: '0', ...env } } }), console: { log() {}, error: console.error },
    require: n => n === 'http' ? fakeHttp
      : n === 'ws' ? { WebSocketServer: FakeWSS }
      : n === './maps' ? require(path.join(ROOT, 'maps.js'))
      : require(n),
    Date: FakeDate,
    Math: Object.create(Math), // own copy, so a test can pin Math.random
    setInterval: () => ({ unref() {} }), clearInterval() {},
    setTimeout: (fn, ms) => { const t = { fn, at: now + (ms || 0) }; timers.push(t); return t; },
    clearTimeout: t => { if (t) t.fn = null; }
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'server.js' });
  const ev = mod.exports.__eval;

  const sockets = [];
  const game = {
    ev,
    // Seat n players and start a round on the given map. Soft blocks are cleared
    // and spawn protection removed so a test can lay the board out itself.
    start(n = 2, mapIndex = 0) {
      ev(`selectedMap = ${mapIndex}`);
      for (let i = 0; i < n; i++) {
        const ws = { readyState: 1, send() {} }; // "open", and swallows whatever it is sent
        ev('handleJoin')(ws, { v: 2, name: 'P' + i, deviceId: 'sim-' + i });
        sockets.push(ws);
      }
      ev('playerOrder.forEach(id => readySet.add(id)); maybeStartGame()');
      ev(`grid = grid.map(r => r.map(c => c === 'B' ? '_' : c));
          playerOrder.forEach(id => { players[id].invincibleTimer = 0; });`);
      return game;
    },
    setRandom: fn => { sandbox.Math.random = fn; return game; },
    player: i => ev(`players[playerOrder[${i}]]`),
    input: (i, msg) => ev('handleMessage')(sockets[i], { type: 'input', ...msg }),
    // Advance the clock in 60Hz ticks, firing any timers that come due.
    tick(count = 1) {
      for (let k = 0; k < count; k++) {
        now += 1000 / 60;
        ev('gameTickInner()');
        for (const t of timers.splice(0)) {
          if (!t.fn) continue;
          if (t.at <= now) t.fn(); else timers.push(t);
        }
      }
    },
    seconds: s => game.tick(Math.round(s * 60))
  };
  return game;
}

module.exports = { loadGame };

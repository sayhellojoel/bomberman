// test/browser.test.js — drives the real client in a headless browser.
//
// Needs Playwright (`npm i -D playwright && npx playwright install chromium`).
// Without it these tests are skipped and the rest of the suite still runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, Client, sleep } = require('./helpers');

let chromium, devices;
try {
  ({ chromium, devices } = require('playwright'));
} catch (e) { /* not installed — tests below skip */ }

const SKIP = chromium ? false : 'playwright is not installed';
let browser;
test.before(async () => { if (chromium) browser = await chromium.launch(); });
test.after(async () => { if (browser) await browser.close(); });

const PHONE = () => devices['iPhone 13'];

// Runs fn with a fresh server; every page opened through `open` is checked for
// uncaught errors at the end.
function scenario(fn, env) {
  return async () => {
    const server = await startServer(env);
    const contexts = [];
    const errors = [];
    const open = async (device, { context } = {}) => {
      const ctx = context || await browser.newContext(device || PHONE());
      if (!context) contexts.push(ctx);
      const page = await ctx.newPage();
      page.on('pageerror', e => errors.push(e.message));
      // Record everything the page sends, so tests can assert on input traffic.
      await page.addInitScript(() => {
        window.__sent = [];
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          try { window.__sent.push(JSON.parse(data)); } catch (e) {}
          return send.call(this, data);
        };
      });
      await page.goto(server.http + '/');
      await page.waitForSelector('.sprite-card');
      return page;
    };
    try {
      await fn({ server, open });
      assert.deepEqual(errors, [], 'uncaught errors in the page');
      assert.ok(server.alive(), 'server died:\n' + server.log());
    } finally {
      for (const c of contexts) await c.close().catch(() => {});
      await server.stop();
    }
  };
}

async function joinAs(page, sprite) {
  await page.click(`.sprite-card[data-sprite="${sprite}.png"]`);
  await page.click('#joinBtn');
  await page.waitForFunction(() => !!myId);
}

// Page + one scripted opponent, both in a live round.
async function inRound(open, server, device) {
  const page = await open(device);
  await joinAs(page, 'Joel');
  const bot = new Client(server, 'Dan', { sprite: 'Dan.png' });
  await bot.enter();
  await page.waitForFunction(() => !startBtn.disabled);
  await page.click('#startBtn');
  bot.send({ type: 'ready' });
  await page.waitForFunction(() => !inLobby && gameState && gameState.grid);
  return { page, bot };
}

const view = page => page.evaluate(() => ({
  inLobby, myId, isSpectating, wantJoined,
  join: getComputedStyle(joinSection).display !== 'none' && getComputedStyle(lobbyDiv).display !== 'none',
  lobbyRoom: getComputedStyle(lobbyInfo).display !== 'none' && getComputedStyle(lobbyDiv).display !== 'none',
  game: getComputedStyle(gameDiv).display !== 'none',
  notice: joinNotice.style.display !== 'none' ? joinNotice.textContent : '',
  banner: connBanner.style.display !== 'none'
}));

// Anything that would let the page itself move.
const pageMovement = page => page.evaluate(() => {
  const de = document.documentElement, b = document.body;
  window.scrollTo(300, 300); de.scrollTop = 300; de.scrollLeft = 300; b.scrollTop = 300; b.scrollLeft = 300;
  const moved = [window.scrollX, window.scrollY, de.scrollTop, de.scrollLeft, b.scrollTop, b.scrollLeft];
  window.scrollTo(0, 0);
  const sideways = [...document.querySelectorAll('body *')].filter(el => {
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.overflowX !== 'visible' && cs.overflowX !== 'hidden' &&
      el.scrollWidth > el.clientWidth + 1;
  }).map(el => el.id || el.className);
  const spill = [...document.querySelectorAll('#lobby *, #game-main *, #game-ctrl-bomb *')].filter(el => {
    if (el.closest('#joystick-zone')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && (r.right > innerWidth + 1 || r.left < -1);
  }).map(el => el.id || el.className);
  return {
    moved, sideways, spill,
    doc: [de.scrollWidth - innerWidth, de.scrollHeight - innerHeight],
    touchAction: [getComputedStyle(b).touchAction, getComputedStyle(gameDiv).touchAction]
  };
});

function assertStill(m, label) {
  assert.deepEqual(m.moved, [0, 0, 0, 0, 0, 0], `${label}: the page can be scrolled`);
  assert.ok(m.doc[0] <= 0 && m.doc[1] <= 0, `${label}: document is larger than the screen (${m.doc})`);
  assert.deepEqual(m.sideways, [], `${label}: something scrolls sideways`);
  assert.deepEqual(m.spill, [], `${label}: content spills off the side of the screen`);
}

// ───────────────────────────────────────────────────────────────── scrolling

for (const [label, device] of [
  ['phone portrait', () => devices['iPhone 13']],
  ['phone landscape', () => devices['iPhone 13 landscape']],
  ['small phone', () => devices['iPhone SE']],
  ['android portrait', () => devices['Pixel 5']]
]) {
  test(`${label}: no screen can scroll or spill sideways`, { skip: SKIP }, scenario(async ({ server, open }) => {
    const page = await open(device());
    assertStill(await pageMovement(page), 'join screen');

    await joinAs(page, 'Joel');
    const bots = [];
    for (const n of ['Dan', 'Jer', 'Adam', 'Carolyn', 'Christian', 'Grayson', 'Maggie']) {
      const c = new Client(server, n, { sprite: n + '.png' }); await c.enter(); bots.push(c);
    }
    const queued = new Client(server, 'Tillie'); await queued.enter();
    bots[0].send({ type: 'chat', text: 'a long message ' + 'w'.repeat(150) });
    await page.waitForFunction(() => document.querySelectorAll('#playerList .player-tag').length === 8);
    await sleep(150);
    const lobby = await pageMovement(page);
    assertStill(lobby, 'full lobby');
    assert.ok(!/pinch-zoom|auto|manipulation/.test(lobby.touchAction[0]), 'page can be pinch-zoomed: ' + lobby.touchAction[0]);

    // The lobby itself must still scroll vertically to reach the buttons.
    const reach = await page.evaluate(() => {
      lobbyDiv.scrollTop = 99999;
      const r = document.getElementById('leaveLobbyBtn').getBoundingClientRect();
      return r.bottom <= innerHeight + 1 && r.top >= 0;
    });
    assert.ok(reach, 'bottom of the lobby is unreachable');

    await page.evaluate(() => { lobbyDiv.scrollTop = 0; });
    await page.click('#startBtn');
    for (const b of bots) b.send({ type: 'ready' });
    await page.waitForFunction(() => !inLobby && gameState && gameState.grid && scoreboard.children.length === 8);
    await sleep(250);
    const game = await pageMovement(page);
    assertStill(game, '8-player game');
    assert.equal(game.touchAction[1], 'none');

    // The whole board is on screen: inside its panel and below the header.
    const fit = await page.evaluate(() => {
      const c = canvas.getBoundingClientRect(), m = gameMain.getBoundingClientRect(), h = gameHeader.getBoundingClientRect();
      const bomb = bombBtn.getBoundingClientRect();
      return {
        inside: c.left >= m.left - 1 && c.right <= m.right + 1 && c.bottom <= m.bottom + 1 && c.top >= h.bottom - 1,
        onScreen: c.bottom <= innerHeight + 1 && c.right <= innerWidth + 1,
        size: [c.width, c.height],
        bombOnScreen: bomb.width > 0 && bomb.bottom <= innerHeight + 1 && bomb.right <= innerWidth + 1,
        bombClearOfBoard: bomb.left >= c.right - 1 || bomb.top >= c.bottom - 1
      };
    });
    assert.ok(fit.inside && fit.onScreen, 'board is clipped: ' + JSON.stringify(fit));
    assert.ok(fit.size[0] > 150 && fit.size[1] > 120, 'board is too small to play: ' + fit.size);
    assert.ok(fit.bombOnScreen && fit.bombClearOfBoard, 'bomb button misplaced: ' + JSON.stringify(fit));
  }));
}

test('desktop: the board fits the window and nothing scrolls', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server, { viewport: { width: 1100, height: 700 } });
  assertStill(await pageMovement(page), 'desktop game');
  const fit = await page.evaluate(() => {
    const c = canvas.getBoundingClientRect();
    return c.bottom <= innerHeight + 1 && c.right <= innerWidth + 1 && c.height > 400;
  });
  assert.ok(fit);
}));

// Seats the page plus scripted players named `names` and starts a round.
async function roundWith(open, server, device, names, setup) {
  const page = await open(device);
  if (setup) await setup(page);
  await joinAs(page, 'Joel');
  const bots = [];
  for (const n of names) { const c = new Client(server, n, { sprite: 'Dan.png' }); await c.enter(); bots.push(c); }
  await page.waitForFunction(k => document.querySelectorAll('#playerList .player-tag').length === k, names.length + 1);
  await page.click('#startBtn');
  for (const b of bots) b.send({ type: 'ready' });
  await page.waitForFunction(k => !inLobby && gameState && gameState.grid && scoreboard.children.length === k, names.length + 1);
  await sleep(200);
  return { page, bots };
}

test('a long name cannot make the boot dialog scroll sideways', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open(devices['iPhone SE']);
  await joinAs(page, 'Joel');
  const bot = new Client(server, 'WWWWWWWWWWWW'); await bot.enter();
  await page.click('.boot-btn[data-name="WWWWWWWWWWWW"]');
  const box = await page.evaluate(() => {
    const b = bootModal.querySelector('.modal-box');
    return [b.scrollWidth, b.clientWidth];
  });
  assert.ok(box[0] <= box[1], 'boot dialog scrolls sideways: ' + box);
  assertStill(await pageMovement(page), 'boot dialog');
}));

test('a long winner name stays on screen in the "you died" overlay', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await roundWith(open, server, devices['iPhone SE'], ['Dan']);
  const r = await page.evaluate(() => {
    showDiedOverlay('WWWWWWWWWWWW');
    const b = document.getElementById('died-winner').getBoundingClientRect();
    return [b.left, b.right, innerWidth];
  });
  assert.ok(r[0] >= 0 && r[1] <= r[2], 'winner name is cut off: ' + r);
}));

test('in-game chat from someone with a long name still shows the message', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bots } = await roundWith(open, server, devices['iPhone SE'], ['WWWWWWWWWWWW']);
  bots[0].send({ type: 'chat', text: 'watch out' });
  await page.waitForSelector('#game-chat-messages .chat-msg-text', { state: 'attached' });
  const w = await page.evaluate(() => document.querySelector('#game-chat-messages .chat-msg-text').getBoundingClientRect().width);
  assert.ok(w >= 40, `message squeezed to ${w}px`);
}));

// Everyone picks up a few power-ups (as they would mid-round).
const withPowerups = page => page.evaluate(() => {
  const real = updateScoreboard;
  window.updateScoreboard = ps => real(ps.map(p => ({ ...p, bombRange: 3, maxBombs: 3, speed: 2, hasKick: true, curse: 'reversed' })));
});

for (const [label, device, others] of [
  ['phone landscape, 4 players', () => devices['iPhone 13 landscape'], ['Dan', 'Jer', 'Adam']],
  ['small phone, 4 players', () => devices['iPhone SE'], ['Dan', 'Jer', 'Adam']],
  ['small phone, 8 players', () => devices['iPhone SE'], ['Dan', 'Jer', 'Adam', 'Carolyn', 'Christian', 'Grayson', 'Maggie']],
  ['phone, 8 players', () => devices['iPhone 13'], ['Dan', 'Jer', 'Adam', 'Carolyn', 'Christian', 'Grayson', 'Maggie']],
  ['desktop, 4 players', () => ({ viewport: { width: 1100, height: 700 } }), ['Dan', 'Jer', 'Adam']]
]) {
  test(`${label}: picking up power-ups does not grow the header or shrink the board`, { skip: SKIP }, scenario(async ({ server, open }) => {
    const { page } = await roundWith(open, server, device(), others);
    const measure = () => page.evaluate(() => ({
      header: gameHeader.offsetHeight,
      board: [canvas.getBoundingClientRect().width, canvas.getBoundingClientRect().height, Math.round(canvas.getBoundingClientRect().top)]
    }));
    const before = await measure();
    await withPowerups(page);
    await page.waitForFunction(k => document.querySelectorAll('.score-badges > *').length >= 5 * k, others.length + 1);
    await sleep(200);
    const after = await measure();
    assert.equal(after.header, before.header, 'the header changed height');
    assert.deepEqual(after.board, before.board, 'the board moved or changed size');
    assert.ok(after.header <= innerHeightOf(device()) * 0.25, `header is ${after.header}px — over a quarter of the screen`);
  }));
}
const innerHeightOf = d => (d.viewport || {}).height || 600;

test('scoreboard: names stay readable however many power-ups a player holds', { skip: SKIP }, scenario(async ({ server, open }) => {
  for (const [device, others, minName] of [
    [devices['iPhone 13 landscape'], ['Dan'], 40],
    [devices['iPhone 13 landscape'], ['Dan', 'Jer', 'Adam'], 30],
    [devices['iPhone SE'], ['Dan'], 40],
    [devices['iPhone SE'], ['Dan', 'Jer', 'Adam'], 28]
  ]) {
    const { page, bots } = await roundWith(open, server, device, others);
    await withPowerups(page);
    await page.waitForFunction(k => document.querySelectorAll('.score-badges > *').length >= 5 * k, others.length + 1);
    const m = await page.evaluate(() => ({
      names: [...document.querySelectorAll('.score-name')].map(e => Math.round(e.getBoundingClientRect().width)),
      me: document.querySelectorAll('.score-entry.score-me').length,
      faces: [...document.querySelectorAll('.score-entry')].every(e => {
        const f = e.querySelector('.score-sprite').getBoundingClientRect(), r = e.getBoundingClientRect();
        return f.width >= 19 && f.right <= r.right + 0.5;
      })
    }));
    assert.ok(m.names.every(w => w >= minName), `${others.length + 1} players, ${device.viewport.width}px: names squeezed to ${m.names}`);
    assert.equal(m.me, 1, 'own card is highlighted');
    assert.ok(m.faces, 'a face is cut off');
    await page.context().close();
    for (const b of bots) await b.close();
    await sleep(900); // let the server empty before the next size
  }
}));

test('landscape with a full house: every face in the scoreboard stays whole', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await roundWith(open, server, devices['iPhone SE landscape'], ['Dan', 'Jer', 'Adam', 'Carolyn', 'Christian', 'Grayson', 'Maggie']);
  const cut = await page.evaluate(() => [...document.querySelectorAll('.score-entry')].filter(e => {
    const s = e.querySelector('.score-sprite').getBoundingClientRect(), r = e.getBoundingClientRect(), b = scoreboard.getBoundingClientRect();
    return s.right > r.right + 0.5 || s.right > b.right + 0.5 || s.bottom > b.bottom + 0.5;
  }).length);
  assert.equal(cut, 0, `${cut} of 8 players are shown as a sliver`);
  assertStill(await pageMovement(page), '8-player landscape game');
}));

test('installed on a notched iPhone: a full quit menu stays clear of the notch and home bar', { skip: SKIP }, scenario(async ({ server, open }) => {
  const insets = { top: 0, bottom: 21, left: 47, right: 47 }; // iPhone 13, landscape, home-screen app
  const { page } = await roundWith(open, server, devices['iPhone 13 landscape'], ['Dan', 'Jer', 'Adam', 'Carolyn', 'Christian', 'Grayson', 'Maggie'], async p => {
    const cdp = await p.context().newCDPSession(p);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets });
  });
  await page.tap('#quitBtn');
  await page.waitForSelector('#quitBootList .boot-row');
  const box = await page.evaluate(() => {
    const r = document.getElementById('quitModalBox').getBoundingClientRect();
    return { left: r.left, right: innerWidth - r.right, bottom: innerHeight - r.bottom };
  });
  assert.ok(box.bottom >= insets.bottom && box.left >= insets.left && box.right >= insets.right,
    'quit menu runs under the notch / home bar: ' + JSON.stringify(box));
}));

test('d-pad fits on a 320px-wide phone', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await roundWith(open, server, devices['iPhone SE'], ['Dan'], async p => {
    await p.evaluate(() => setControlType('dpad'));
  });
  const r = await page.evaluate(() => {
    const d = document.getElementById('dpad').getBoundingClientRect(), b = bombBtn.getBoundingClientRect();
    return { left: d.left, right: d.right, bombLeft: b.left, w: innerWidth };
  });
  assert.ok(r.left >= 0 && r.right <= r.bombLeft, 'd-pad off screen or under the bomb button: ' + JSON.stringify(r));
}));

// ─────────────────────────────────────────────── refresh / reconnect / "limbo"

test('refreshing in the lobby puts you straight back in your seat', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await joinAs(page, 'Joel');
  const id = (await view(page)).myId;
  const bot = new Client(server, 'Dan'); await bot.enter();

  await page.reload();
  await page.waitForFunction(() => !!myId && getComputedStyle(lobbyInfo).display !== 'none');
  const v = await view(page);
  assert.equal(v.myId, id);
  assert.equal(v.notice, '');
  assert.ok(v.lobbyRoom && !v.join);
  await sleep(200);
  const tags = await page.$$eval('#playerList .player-name', els => els.map(e => e.textContent));
  assert.deepEqual(tags.sort(), ['Dan', 'Joel'], 'exactly one of each — no ghost, no duplicate');
}));

test('refreshing mid-round returns you to the same character, still alive', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server);
  const before = await page.evaluate(() => ({ id: myId, me: gameState.players.find(p => p.id === myId) }));

  await page.reload();
  await page.waitForFunction(() => !inLobby && gameState && gameState.grid && !!myId);
  const after = await page.evaluate(() => ({ id: myId, me: gameState.players.find(p => p.id === myId), spectating: isSpectating }));
  assert.equal(after.id, before.id);
  assert.equal(after.spectating, false);
  assert.ok(after.me && after.me.alive);
  assert.deepEqual([after.me.x, after.me.y], [before.me.x, before.me.y]);
  assert.equal((await view(page)).banner, false);

  // And the controls work: walk one tile.
  await page.keyboard.down('ArrowRight');
  await bot.untilState(s => s.players.find(p => p.id === before.id).x === 2, 1500, 'moved after refresh');
  await page.keyboard.up('ArrowRight');
}, { RECONNECT_GRACE_MS: '8000' }));

test('a dropped connection reconnects by itself and resumes the round', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server);
  const id = (await view(page)).myId;

  await page.evaluate(() => ws.close()); // the network goes away
  await page.waitForFunction(() => connBanner.style.display !== 'none', null, { timeout: 3000 });
  await page.waitForFunction(() => connBanner.style.display === 'none' && ws && ws.readyState === 1 && gameState && gameState.grid,
    null, { timeout: 6000 });
  const v = await view(page);
  assert.equal(v.myId, id);
  assert.ok(v.game && !v.inLobby);
  const s = await bot.untilState(st => st.players.find(p => p.id === id).connected === true, 2000, 'shown connected again');
  assert.ok(s.players.find(p => p.id === id).alive);
}, { RECONNECT_GRACE_MS: '8000' }));

test('playing through a round and into the next one never strands the client', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server);
  bot.send({ type: 'input', action: 'bomb' }); // Dan blows himself up → Joel wins
  await page.waitForFunction(() => getComputedStyle(roundEndDiv).display !== 'none', null, { timeout: 6000 });
  assert.match(await page.textContent('#roundEndText'), /Joel WINS/);
  await page.waitForFunction(() => inLobby && getComputedStyle(lobbyInfo).display !== 'none' && !startBtn.disabled,
    null, { timeout: 4000 });
  assert.equal(await page.evaluate(() => getComputedStyle(roundEndDiv).display), 'none');
  assert.match(await page.textContent('#playerList'), /1W/);

  // Round two.
  await page.click('#startBtn');
  bot.send({ type: 'ready' });
  await page.waitForFunction(() => !inLobby && gameState && gameState.grid && gameState.players.every(p => p.alive));
  const v = await view(page);
  assert.ok(v.game && !v.lobbyRoom);
}));

test('a chat box left open when the round ends is closed next round; one tap on 💬 opens it', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server);
  await page.tap('#game-chat-btn');
  await page.waitForFunction(() => document.activeElement === document.getElementById('game-chat-input'));
  bot.send({ type: 'input', action: 'bomb' }); // round over while the box is open
  await page.waitForFunction(() => inLobby && !startBtn.disabled, null, { timeout: 5000 });
  await page.click('#startBtn');
  bot.send({ type: 'ready' });
  await page.waitForFunction(() => !inLobby && gameState && gameState.grid);
  const rowShown = () => page.evaluate(() => getComputedStyle(document.getElementById('game-chat-input-row')).display !== 'none');
  assert.equal(await rowShown(), false, 'last round\'s chat box is still open over the board');
  await page.tap('#game-chat-btn');
  assert.equal(await rowShown(), true, 'first tap on the chat button did not open it');
}));

test('opening the game in a second tab moves you there; the first tab stops instead of fighting', { skip: SKIP }, scenario(async ({ server, open }) => {
  const context = await browser.newContext(PHONE());
  try {
    const first = await open(null, { context });
    await joinAs(first, 'Joel');
    const id = (await view(first)).myId;
    const second = await open(null, { context });
    await joinAs(second, 'Joel');
    assert.equal((await view(second)).myId, id);
    await first.waitForFunction(() => joinNotice.style.display !== 'none');
    const v1 = await view(first);
    assert.ok(v1.join && !v1.wantJoined);
    assert.match(v1.notice, /another tab/i);
    await sleep(1500); // long enough for a reconnect war to show itself
    assert.ok((await view(second)).lobbyRoom, 'second tab kept the seat');
    assert.equal((await view(second)).notice, '');
  } finally {
    await context.close();
  }
}));

// ─────────────────────────────────────────────────────────────────────── boot

test('booting from the lobby: confirm dialog, the player goes, and they see why', { skip: SKIP }, scenario(async ({ server, open }) => {
  const joel = await open();
  await joinAs(joel, 'Joel');
  const dan = await open();
  await joinAs(dan, 'Dan');
  await joel.waitForSelector('.boot-btn[data-name="Dan"]');
  assert.equal(await joel.$('.boot-btn[data-name="Joel"]'), null, 'no boot button on yourself');

  await joel.click('.boot-btn[data-name="Dan"]');
  assert.match(await joel.textContent('#bootModalText'), /Boot Dan/);
  await joel.click('#bootCancel');
  await sleep(150);
  assert.equal((await view(dan)).lobbyRoom, true, 'cancel does nothing');

  await joel.click('.boot-btn[data-name="Dan"]');
  await joel.click('#bootConfirm');
  await dan.waitForFunction(() => joinNotice.style.display !== 'none');
  const v = await view(dan);
  assert.ok(v.join && !v.lobbyRoom);
  assert.match(v.notice, /Joel booted you/);
  await joel.waitForFunction(() => document.querySelectorAll('#playerList .player-tag').length === 1);
  assert.match(await joel.textContent('#lobby-chat-messages'), /Joel booted Dan/);

  // Stays out until they choose to come back…
  await sleep(1200);
  assert.equal((await view(dan)).join, true);
  // …and survives a refresh without sneaking back in.
  await dan.reload();
  await dan.waitForSelector('.sprite-card');
  await sleep(400);
  assert.equal((await view(dan)).join, true);
  // …but can rejoin.
  await dan.click('#joinBtn');
  await dan.waitForFunction(() => !!myId && getComputedStyle(lobbyInfo).display !== 'none');
}));

test('booted while scrolled down the lobby: the notice and Join button are on screen', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open(devices['iPhone SE']);
  await joinAs(page, 'Joel');
  const bots = [];
  for (const n of ['Dan', 'Jer', 'Adam', 'Carolyn']) {
    const c = new Client(server, n, { sprite: n + '.png' }); await c.enter(); bots.push(c);
  }
  for (let i = 0; i < 6; i++) bots[0].send({ type: 'chat', text: 'message ' + i });
  await page.waitForFunction(() => document.querySelectorAll('#lobby-chat-messages .chat-msg').length === 6);
  await page.evaluate(() => { lobbyDiv.scrollTop = 99999; }); // down at the Ready button
  assert.ok(await page.evaluate(() => lobbyDiv.scrollTop > 100), 'lobby too short to scroll on this screen');

  bots[0].send({ type: 'boot', targetId: await page.evaluate(() => myId) });
  await page.waitForFunction(() => joinNotice.style.display !== 'none');
  const onScreen = await page.evaluate(() => [joinNotice, joinBtn].map(el => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight;
  }));
  assert.deepEqual(onScreen, [true, true], 'booted player is left looking at the middle of the character grid');
}));

test('booting mid-round from the quit menu', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await joinAs(page, 'Joel');
  const dan = new Client(server, 'Dan'); await dan.enter();
  const jer = new Client(server, 'Jer'); await jer.enter();
  await page.waitForFunction(() => !startBtn.disabled);
  await page.click('#startBtn');
  dan.send({ type: 'ready' }); jer.send({ type: 'ready' });
  await page.waitForFunction(() => !inLobby && gameState && gameState.players.length === 3);

  await page.tap('#quitBtn');
  await page.waitForSelector('#quitBootList .boot-row');
  const rows = await page.$$eval('#quitBootList .player-name', els => els.map(e => e.textContent));
  assert.deepEqual(rows.sort(), ['Dan', 'Jer']);
  const booted = jer.next('booted');
  await page.click('#quitBootList [data-name="Jer"]');
  await page.tap('#bootConfirm');
  await booted;
  await page.waitForFunction(() => gameState.players.length === 2);
  const v = await view(page);
  assert.ok(v.game, 'the booter stays in the round');
  assert.equal(await page.evaluate(() => getComputedStyle(quitModal).display), 'none');
}));

// ─────────────────────────────────────────────────────────────────── spectating

test('a spectator watches the round live and is seated in the lobby afterwards', { skip: SKIP }, scenario(async ({ server, open }) => {
  const a = new Client(server, 'Ann'), b = new Client(server, 'Bob');
  await a.enter(); await b.enter();
  const started = a.next('gameStart');
  a.send({ type: 'ready' }); b.send({ type: 'ready' });
  await started;

  const page = await open();
  await joinAs(page, 'Joel');
  await page.waitForFunction(() => !inLobby && gameState && gameState.grid);
  let v = await view(page);
  assert.ok(v.isSpectating && v.game);
  assert.match(await page.textContent('#spectator-banner'), /#1 in queue/);
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('game-ctrl-bomb')).display), 'none');

  // A second spectator arriving must not knock the first one out of the game view.
  const c = new Client(server, 'Cat'); await c.enter();
  await sleep(300);
  v = await view(page);
  assert.ok(v.game && !v.inLobby, 'spectator was bounced to the lobby');

  a.send({ type: 'input', action: 'bomb' });
  await page.waitForFunction(() => inLobby && !isSpectating && !startBtn.disabled && getComputedStyle(startBtn).display !== 'none',
    null, { timeout: 8000 });
  const tags = await page.$$eval('#playerList .player-name', els => els.map(e => e.textContent));
  assert.deepEqual(tags.sort(), ['Ann', 'Bob', 'Cat', 'Joel']);
}));

// ──────────────────────────────────────────────────────────────── lobby options

test('drop-rate slider: after two people move it at once, it shows what the server has', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await joinAs(page, 'Joel');
  const dan = new Client(server, 'Dan'); await dan.enter();
  await page.waitForFunction(() => document.querySelectorAll('#playerList .player-tag').length === 2);
  const drag = v => page.evaluate(x => { dropRate.value = x; dropRate.dispatchEvent(new Event('input')); }, v);

  await drag(45);
  await sleep(80);
  dan.send({ type: 'setDropRate', rate: 70 }); // Dan's change lands while Joel's thumb is still on it
  await sleep(80);
  await drag(50);
  await sleep(30);
  dan.send({ type: 'setDropRate', rate: 70 });
  await dan.untilLobby(l => l.itemDropRate === 70);
  await sleep(1200); // Joel has let go; no further lobby updates arrive
  assert.deepEqual(await page.evaluate(() => [dropRate.value, dropRateVal.textContent]), ['70', '70%'],
    'slider shows a drop rate the round will not use');
}));

// ───────────────────────────────────────────────────────────────────── controls

const dirsSent = page => page.evaluate(() =>
  window.__sent.filter(m => m.type === 'input' && m.action === 'dir').map(m => m.alt ? `${m.dir}+${m.alt}` : String(m.dir)));
const clearSent = page => page.evaluate(() => { window.__sent.length = 0; });

test('keyboard: newest key wins, the other held key is the fallback, releases are sent once', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server, { viewport: { width: 1100, height: 700 } });
  await clearSent(page);
  await page.keyboard.down('ArrowRight');
  await page.keyboard.down('ArrowDown');
  await sleep(350); // long enough for OS key-repeat to have spammed, if we let it
  await page.keyboard.up('ArrowDown');
  await page.keyboard.up('ArrowRight');
  await sleep(50);
  assert.deepEqual(await dirsSent(page), ['right', 'down+right', 'right', 'null']);

  await clearSent(page);
  await page.keyboard.press('Space');
  await sleep(50);
  assert.equal(await page.evaluate(() => window.__sent.filter(m => m.action === 'bomb').length), 1);
}));

test('keyboard: a key held when the window loses focus is released', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server, { viewport: { width: 1100, height: 700 } });
  await page.keyboard.down('ArrowRight');
  await sleep(100);
  await clearSent(page);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await sleep(50);
  assert.deepEqual(await dirsSent(page), ['null']);
  await sleep(700);
  const me = bot.state.players.find(p => p.name === 'Joel');
  assert.ok(!me.moving, 'still running after focus was lost');
}));

// Real (trusted) touch events through the DevTools protocol.
async function touch(page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, pts) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: pts.map(([x, y, id]) => ({ x, y, id: id || 1 }))
  });
  return {
    start: (...pts) => send('touchStart', pts),
    move: (...pts) => send('touchMove', pts),
    end: () => send('touchEnd', []), // lifts every finger; to lift one, send move() without it
    cancel: () => send('touchCancel', [])
  };
}

const zoneCentre = page => page.evaluate(() => {
  const r = document.getElementById('joystick-zone').getBoundingClientRect();
  return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
});

test('joystick: reports only changes, holds its direction near a diagonal, releases on lift', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server);
  const t = await touch(page);
  const [cx, cy] = await zoneCentre(page);
  await clearSent(page);

  await t.start([cx, cy]);
  await t.move([cx + 6, cy]);                       // inside the dead zone
  assert.deepEqual(await dirsSent(page), []);
  await t.move([cx + 20, cy]);                      // engaged
  assert.deepEqual(await dirsSent(page), ['right']);
  for (let i = 0; i < 12; i++) await t.move([cx + 20 + (i % 3), cy + (i % 2)]); // thumb tremor
  assert.deepEqual(await dirsSent(page), ['right'], 'no repeats while held');

  // Just past the diagonal: stays right. Clearly past it: switches.
  await t.move([cx + 20, cy + 22]);
  assert.deepEqual(await dirsSent(page), ['right']);
  await t.move([cx + 20, cy + 30]);
  assert.deepEqual(await dirsSent(page), ['right', 'down']);
  // …and the same margin applies coming back.
  await t.move([cx + 26, cy + 24]);
  assert.deepEqual(await dirsSent(page), ['right', 'down']);

  assert.equal(await page.evaluate(() => document.getElementById('joystick').classList.contains('joy-live')), true);
  await t.end();
  await sleep(30);
  assert.deepEqual(await dirsSent(page), ['right', 'down', 'null']);
  assert.equal(await page.evaluate(() => document.getElementById('joystick').classList.contains('joy-live')), false);

  // The server saw a hold then a release: Joel is not left running.
  await sleep(600);
  assert.ok(!bot.state.players.find(p => p.name === 'Joel').moving);
}));

test('joystick: however far the thumb wanders, turning round is never a long trip back', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server);
  const t = await touch(page);
  const [cx, cy] = await zoneCentre(page);
  const x0 = cx - 80;
  await clearSent(page);
  await t.start([x0, cy]);
  for (let dx = 10; dx <= 190; dx += 10) await t.move([x0 + dx, cy]); // a long push right
  assert.deepEqual(await dirsSent(page), ['right']);
  // Coming back 100px is plenty to reverse (with a fixed centre it would take over 200).
  for (let dx = 180; dx >= 90; dx -= 10) await t.move([x0 + dx, cy]);
  await sleep(150);
  const sent = await dirsSent(page);
  assert.equal(sent[sent.length - 1], 'left', 'did not reverse: ' + sent.join(','));
  await t.end();
}));

test('joystick: bringing the thumb back to where it landed stops — it does not step the other way', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server);
  const t = await touch(page);
  const [cx, cy] = await zoneCentre(page);
  await clearSent(page);
  await t.start([cx, cy]);
  for (let dx = 10; dx <= 60; dx += 10) await t.move([cx + dx, cy]);  // a firm push right, inside the ring
  for (let dx = 50; dx >= 0; dx -= 10) await t.move([cx + dx, cy]);   // …and back to where the thumb started
  await sleep(300);
  assert.deepEqual(await dirsSent(page), ['right', 'null'], 'returning to the landing spot sent something else');
  await t.end();
  await sleep(400);
  const me = bot.state.players.find(p => p.name === 'Joel');
  assert.ok(me.x >= 1 && !me.moving);
}));

test("joystick: a flick's recoil is not a step backwards", { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server);
  const t = await touch(page);
  const [cx, cy] = await zoneCentre(page);
  await clearSent(page);
  await t.start([cx, cy]);
  await t.move([cx + 15, cy]);
  await t.move([cx + 30, cy]);    // flick right…
  await t.move([cx + 5, cy]);
  await t.move([cx - 20, cy]);    // …the thumb whips back past where it started as it lifts
  await t.end();
  await sleep(200);
  assert.deepEqual(await dirsSent(page), ['right', 'null']);
}));

test('joystick: a real reversal still goes through, just not on a hair trigger', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server);
  const t = await touch(page);
  const [cx, cy] = await zoneCentre(page);
  await clearSent(page);
  await t.start([cx, cy]);
  await t.move([cx + 30, cy]);
  await t.move([cx, cy]);
  await t.move([cx - 30, cy]);    // across to the other side, and stay there
  await sleep(200);
  assert.deepEqual(await dirsSent(page), ['right', 'null', 'left']);
  // A thumb that has been resting in neutral for a moment is taken at its word at once.
  await t.move([cx, cy]);
  await sleep(350);
  await clearSent(page);
  await t.move([cx, cy - 30]);
  assert.deepEqual(await dirsSent(page), ['up']);
  await t.end();
}));

test('joystick + bomb at the same time: a second finger neither steals nor stops the stick', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server);
  const t = await touch(page);
  const [cx, cy] = await zoneCentre(page);
  const bomb = await page.evaluate(() => { const r = bombBtn.getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; });
  await clearSent(page);
  await t.start([cx, cy, 1]);
  await t.move([cx + 25, cy, 1]);
  await t.start([cx + 25, cy, 1], [bomb[0], bomb[1], 2]);   // thumb two taps BOMB
  await t.move([cx + 25, cy, 1]);                            // …and lifts (it's no longer in the list); thumb one still down
  await sleep(60);
  assert.deepEqual(await dirsSent(page), ['right'], 'stick was disturbed by the bomb tap');
  assert.equal(await page.evaluate(() => window.__sent.filter(m => m.action === 'bomb').length), 1);
  await bot.untilState(s => s.bombs.length === 1, 1000, 'bomb on the board');
  await t.end();
  await sleep(40);
  assert.deepEqual(await dirsSent(page), ['right', 'null']);
}));

test('bomb button: two thumbs drumming on it drop one bomb per tap', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server);
  const t = await touch(page);
  const [bx, by] = await page.evaluate(() => { const r = bombBtn.getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; });
  await clearSent(page);
  await t.start([bx - 10, by, 1]);                       // thumb A down
  await t.start([bx - 10, by, 1], [bx + 10, by, 2]);     // thumb B down while A is still on it
  await t.move([bx + 10, by, 2]);                        // A lifts
  await t.end();                                         // B lifts
  await sleep(60);
  assert.equal(await page.evaluate(() => window.__sent.filter(m => m.action === 'bomb').length), 2, 'two taps, two bombs');
}));

test('joystick: a cancelled touch (call, notification, app switch) lets go', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server);
  const t = await touch(page);
  const [cx, cy] = await zoneCentre(page);
  await clearSent(page);
  await t.start([cx, cy]);
  await t.move([cx, cy - 30]);
  await t.cancel();
  await sleep(40);
  assert.deepEqual(await dirsSent(page), ['up', 'null']);
}));

test('d-pad: press, slide to another button, release', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await page.evaluate(() => localStorage.setItem('bomberman_control_type', 'dpad'));
  await page.reload();
  await page.waitForSelector('.sprite-card');
  await joinAs(page, 'Joel');
  const bot = new Client(server, 'Dan'); await bot.enter();
  await page.waitForFunction(() => !startBtn.disabled);
  await page.click('#startBtn'); bot.send({ type: 'ready' });
  await page.waitForFunction(() => !inLobby && gameState && gameState.grid);
  const centre = dir => page.evaluate(d => {
    const r = document.querySelector(`.dpad-btn[data-dir="${d}"]`).getBoundingClientRect();
    return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
  }, dir);
  const t = await touch(page);
  const right = await centre('right'), down = await centre('down');
  await clearSent(page);
  await t.start(right);
  await sleep(250);
  await t.move(down);
  await sleep(50);
  await t.end();
  await sleep(40);
  assert.deepEqual(await dirsSent(page), ['right', 'down', 'null']);
}));

// ──────────────────────────────────────────────────────────────────── rendering

test('movement is drawn smoothly: no stutter, no jumping backwards', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server, { viewport: { width: 1100, height: 700 } });
  await page.keyboard.down('ArrowDown'); // (1,1) → (1,3): two open tiles
  const samples = await page.evaluate(() => new Promise(resolve => {
    const out = [];
    const t0 = performance.now();
    function frame(t) {
      const r = renderPos[myId];
      if (r) out.push([t - t0, r.ry]);
      if (t - t0 < 450) requestAnimationFrame(frame); else resolve(out);
    }
    requestAnimationFrame(frame);
  }));
  await page.keyboard.up('ArrowDown');
  const moving = samples.filter(([, y]) => y > 1.02 && y < 2.9);
  assert.ok(moving.length >= 10, 'not enough frames captured: ' + moving.length);
  let frozen = 0;
  for (let i = 1; i < moving.length; i++) {
    const dy = moving[i][1] - moving[i - 1][1];
    const dt = moving[i][0] - moving[i - 1][0];
    assert.ok(dy > -0.02, `jumped backwards by ${dy.toFixed(3)} tiles`);
    assert.ok(dy < 0.004 * dt + 0.12, `jumped forwards by ${dy.toFixed(3)} tiles in ${dt.toFixed(0)}ms`);
    if (dy < 0.0005) frozen++;
  }
  // At 20 snapshots a second, un-smoothed drawing would freeze on ~2 of every 3 frames.
  assert.ok(frozen <= moving.length * 0.2, `${frozen} of ${moving.length} frames did not move`);
}));

test('the scoreboard is not rebuilt on every state update', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server);
  await page.waitForFunction(() => scoreboard.children.length === 2);
  const same = await page.evaluate(() => new Promise(resolve => {
    const first = scoreboard.firstElementChild;
    setTimeout(() => resolve(scoreboard.firstElementChild === first), 500);
  }));
  assert.ok(same, 'scoreboard DOM was replaced while nothing changed');
}));

test('names and chat cannot inject markup', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await joinAs(page, 'Joel');
  const evil = new Client(server, '"><img src=x');
  await evil.enter();
  evil.send({ type: 'chat', text: '<img src=x onerror="window.__pwned=1">' });
  await page.waitForFunction(() => document.querySelectorAll('#playerList .player-tag').length === 2);
  await sleep(200);
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.equal(await page.$('#playerList img[src="x"], #lobby-chat-messages img[src="x"]'), null);
  assert.equal(await page.getAttribute('.boot-btn', 'data-name'), '"><img src=x');
}));

// ────────────────────────────────────────────────────────────────── PWA / offline

// The installed app opened while the server is down (laptop asleep, between
// restarts) must still boot the real client — styled, with its reconnect logic
// running — rather than a bare unstyled page that stays dead after the server
// comes back.
// (news.localhost: a host name with "ws" in it — the worker used to ignore
// every request whose URL merely contained those letters.)
for (const host of ['127.0.0.1', 'news.localhost']) test(`launching the installed app while the server is down still boots the client (${host})`, { skip: SKIP }, async () => {
  let server = await startServer();
  const port = server.port;
  const ctx = await browser.newContext({ viewport: { width: 900, height: 700 } });
  try {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://${host}:${port}/`);
    await page.waitForSelector('.sprite-card');
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload(); // now controlled by the service worker, as a relaunch would be
    await page.waitForFunction(() => !!navigator.serviceWorker.controller && document.querySelectorAll('.sprite-card').length > 1);
    await sleep(300); // let the worker finish writing its cache

    await server.stop();
    await page.reload();
    await page.waitForLoadState('load');
    await page.waitForFunction(() => document.querySelectorAll('.sprite-card').length > 1, null, { timeout: 2000 }).catch(() => {});
    const offline = await page.evaluate(() => ({
      script: typeof handleMessage === 'function',
      styled: getComputedStyle(document.body).backgroundColor === 'rgb(26, 26, 46)', // only style.css gives it that
      sprites: document.querySelectorAll('.sprite-card').length
    }));
    assert.ok(offline.script, 'game.js did not load offline');
    assert.ok(offline.styled, 'style.css did not load offline');
    assert.ok(offline.sprites > 1, 'character list unavailable offline');

    // The server comes back: joining works without relaunching the app.
    server = await startServer({ PORT: String(port) });
    await page.click('.sprite-card[data-sprite="Joel.png"]');
    await page.click('#joinBtn');
    await page.waitForFunction(() => !!myId && getComputedStyle(lobbyInfo).display !== 'none', null, { timeout: 8000 });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await server.stop();
  }
});

// Sprites are swapped by hand now and then (same file name, new picture). The
// service worker must not keep handing out the old picture for ever.
test('a replaced sprite image reaches players who already have the old one', { skip: SKIP }, async () => {
  const fs = require('fs');
  const path = require('path');
  const { ROOT } = require('./helpers');
  const sprites = path.join(ROOT, 'public', '8 bit originals');
  const file = path.join(ROOT, 'public', `__swtest-${process.pid}.png`);
  const url = '/' + path.basename(file);
  fs.copyFileSync(path.join(sprites, 'Dan.png'), file);
  const server = await startServer();
  const ctx = await browser.newContext({ viewport: { width: 900, height: 700 } });
  try {
    const page = await ctx.newPage();
    await page.goto(server.http + '/');
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    const size = () => page.evaluate(u => fetch(u).then(r => r.arrayBuffer()).then(b => b.byteLength), url);
    assert.equal(await size(), fs.statSync(file).size);

    fs.copyFileSync(path.join(sprites, 'Joel.png'), file);
    const want = fs.statSync(file).size;
    let got;
    for (let i = 0; i < 3 && got !== want; i++) { got = await size(); await sleep(200); } // at most one load behind
    assert.equal(got, want, 'still serving the old picture');
  } finally {
    await ctx.close();
    await server.stop();
    fs.rmSync(file, { force: true });
  }
});

// ─────────────────────────────────────────────────── follow-ups from review

// Pretend the page went to the background / came back.
const setVisibility = (page, state) => page.evaluate(s => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => s === 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
}, state);

test('booted while the phone was asleep: on waking it is told, and does not drift back in', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await joinAs(page, 'Joel');
  const id = (await view(page)).myId;
  const dan = new Client(server, 'Dan'); await dan.enter();

  // The phone sleeps: the page never hears another thing from this socket.
  await page.evaluate(() => { ws.onmessage = null; });
  dan.send({ type: 'boot', targetId: id });
  await dan.untilLobby(l => l.players.length === 1);
  assert.equal((await view(page)).lobbyRoom, true, 'page has no idea yet');

  // It wakes; the dead socket is replaced and the app tries to pick up where it was.
  await page.evaluate(() => connect());
  await page.waitForFunction(() => joinNotice.style.display !== 'none', null, { timeout: 5000 });
  const v = await view(page);
  assert.ok(v.join && !v.wantJoined);
  assert.match(v.notice, /Dan booted you/);
  await sleep(1500);
  assert.equal(dan.lobby.players.length, 1, 'booted player came back by themselves');

  // Their own tap on Join gets them back in.
  await page.click('#joinBtn');
  await page.waitForFunction(() => !!myId && getComputedStyle(lobbyInfo).display !== 'none');
  await dan.untilLobby(l => l.players.length === 2);
}));

test('the in-round boot list includes people waiting in the queue', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server);
  const wes = new Client(server, 'Wes'); await wes.enter();
  await page.waitForFunction(() => gameQueue.length === 1);
  await page.tap('#quitBtn');
  await page.waitForSelector('#quitBootList [data-name="Wes"]');
  assert.match(await page.textContent('#quitBootList'), /Wes\s*watching/);
  const booted = wes.next('booted');
  await page.click('#quitBootList [data-name="Wes"]');
  await page.tap('#bootConfirm');
  await booted;
  await page.waitForFunction(() => gameQueue.length === 0);
}));

test('a page in the background does not reconnect (and take the seat) until it is looked at', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await joinAs(page, 'Joel');
  const id = (await view(page)).myId;
  const dan = new Client(server, 'Dan'); await dan.enter();

  await setVisibility(page, 'hidden');
  await page.evaluate(() => ws.close());
  await dan.untilLobby(l => l.players.length === 1);
  await sleep(2500); // several reconnect intervals
  assert.equal(await page.evaluate(() => ws === null || ws.readyState > 1), true, 'hidden page reconnected by itself');
  assert.equal(dan.lobby.players.length, 1);

  await setVisibility(page, 'visible');
  await page.waitForFunction(() => ws && ws.readyState === 1 && !!myId && connBanner.style.display === 'none');
  await dan.untilLobby(l => l.players.length === 2);
  assert.equal((await view(page)).myId, id);
}));

test('coming back to the tab mid-round checks the connection without redrawing the round', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server);
  await sleep(1200);
  const before = await page.evaluate(() => { window.__gs = gameState; return gameTimerEl.textContent; });
  assert.notEqual(before, '0:00');
  await clearSent(page);
  await setVisibility(page, 'hidden');
  await setVisibility(page, 'visible');
  await sleep(400);
  const sent = await page.evaluate(() => window.__sent.map(m => m.type));
  assert.ok(sent.includes('ping'), 'no liveness check on return: ' + sent);
  assert.ok(!sent.includes('sync'), 'a full resync restarts the board, the clock and the overlays');
  assert.equal(await page.evaluate(() => gameTimerEl.textContent === '0:00'), false);
  assert.equal((await view(page)).banner, false);
}));

test('keyboard: WASD works by key position on a non-QWERTY layout', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server, { viewport: { width: 1100, height: 700 } });
  await clearSent(page);
  const key = (type, code, k) => page.evaluate(([t, c, kk]) =>
    document.dispatchEvent(new KeyboardEvent(t, { code: c, key: kk, bubbles: true })), [type, code, k]);
  // An AZERTY keyboard: the key where W sits types "z".
  await key('keydown', 'KeyW', 'z');
  assert.deepEqual(await dirsSent(page), ['up'], 'the key in the W position did nothing');
  await key('keyup', 'KeyW', 'z');
  assert.deepEqual(await dirsSent(page), ['up', 'null']);
  // …and the key that types "w" there (physically Z) is not a movement key.
  await key('keydown', 'KeyZ', 'w');
  await key('keyup', 'KeyZ', 'w');
  assert.deepEqual(await dirsSent(page), ['up', 'null'], 'the key that merely types "w" moved the player');
  // Arrows are arrows wherever they sit: the numpad with NumLock off…
  await key('keydown', 'Numpad4', 'ArrowLeft');
  await key('keyup', 'Numpad4', 'ArrowLeft');
  assert.deepEqual(await dirsSent(page), ['up', 'null', 'left', 'null']);
  // …and a keyboard that reports no key position at all still works by letter.
  await key('keydown', '', 's');
  await key('keyup', '', 's');
  assert.deepEqual(await dirsSent(page), ['up', 'null', 'left', 'null', 'down', 'null']);
}));

test('keyboard: releasing Cmd lets go of keys whose key-up macOS swallowed', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server, { viewport: { width: 1100, height: 700 } });
  await page.keyboard.down('ArrowRight');
  await sleep(60);
  await clearSent(page);
  // Cmd goes down, Right is released (no keyup arrives), Cmd comes up.
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keyup', { code: 'MetaLeft', key: 'Meta', bubbles: true })));
  await sleep(40);
  assert.deepEqual(await dirsSent(page), ['null']);
}));

test('d-pad: sliding across the gap between two buttons does not blip a stop', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await page.evaluate(() => localStorage.setItem('bomberman_control_type', 'dpad'));
  await page.reload();
  await page.waitForSelector('.sprite-card');
  await joinAs(page, 'Joel');
  const bot = new Client(server, 'Dan'); await bot.enter();
  await page.waitForFunction(() => !startBtn.disabled);
  await page.click('#startBtn'); bot.send({ type: 'ready' });
  await page.waitForFunction(() => !inLobby && gameState && gameState.grid);
  const box = dir => page.evaluate(d => {
    const r = document.querySelector(`.dpad-btn[data-dir="${d}"]`).getBoundingClientRect();
    return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  }, dir);
  const right = await box('right'), down = await box('down');
  const t = await touch(page);
  await clearSent(page);
  await t.start([right.cx, right.cy]);
  // Diagonally through the empty corner cell (below Right, right of Down)…
  await t.move([right.cx, Math.round(down.cy)]);
  await t.move([Math.round(down.right + 3), down.cy]);   // …and the gap beside Down
  await t.move([down.cx, down.cy]);
  await sleep(40);
  assert.deepEqual(await dirsSent(page), ['right', 'down'], 'a stop was sent while crossing between buttons');
  // Leaving the pad altogether still lets go.
  await t.move([down.cx, Math.round(down.bottom + 60)]);
  await sleep(40);
  assert.deepEqual(await dirsSent(page), ['right', 'down', 'null']);
  await t.end();
}));

// One-finger drag with real touch events (what a thumb does).
async function drag(page, x, y, dx, dy, steps = 8) {
  const t = await touch(page);
  await t.start([Math.round(x), Math.round(y)]);
  for (let i = 1; i <= steps; i++) await t.move([Math.round(x + dx * i / steps), Math.round(y + dy * i / steps)]);
  await t.end();
  await sleep(120);
}

test('landscape phone: the bottom of the lobby can be reached by dragging, wherever the thumb lands', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open(devices['iPhone 13 landscape']);
  await joinAs(page, 'Joel');
  const bots = [];
  for (const n of ['Dan', 'Jer', 'Adam', 'Carolyn', 'Christian', 'Grayson', 'Maggie']) {
    const c = new Client(server, n, { sprite: n + '.png' }); await c.enter(); bots.push(c);
  }
  for (let i = 0; i < 12; i++) bots[i % bots.length].send({ type: 'chat', text: 'chat line ' + i });
  await page.waitForFunction(() => document.querySelectorAll('#lobby-chat-messages .chat-msg').length === 12);
  const [W, H] = await page.evaluate(() => [innerWidth, innerHeight]);
  const leaveVisible = () => page.evaluate(() => {
    const r = document.getElementById('leaveLobbyBtn').getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight + 1;
  });

  // Down the middle — across the player list, then the chat log, then the options.
  let reached = false;
  for (let i = 0; i < 14 && !reached; i++) {
    await drag(page, W / 2, H * 0.8, 0, -H * 0.55);
    reached = await leaveVisible();
  }
  assert.ok(reached, 'stuck part-way: the chat log swallowed the drags (scrollTop ' +
    await page.evaluate(() => `${lobbyDiv.scrollTop}/${lobbyDiv.scrollHeight - lobbyDiv.clientHeight}`) + ')');

  // And from the empty margin beside the lobby column.
  await page.evaluate(() => { lobbyDiv.scrollTop = 0; });
  await drag(page, 40, H * 0.8, 0, -H * 0.55);
  assert.ok(await page.evaluate(() => lobbyDiv.scrollTop > 40), 'a drag in the side margin did nothing');
  assertStill(await pageMovement(page), 'landscape lobby after dragging');
}));

test('portrait phone, 3 and 4 players: one row of cards, a modest header, a full-width board', { skip: SKIP }, scenario(async ({ server, open }) => {
  for (const others of [['Christian', 'Carolyn'], ['Christian', 'Carolyn', 'Grayson']]) {
    const { page, bots } = await roundWith(open, server, devices['iPhone SE'], others);
    const m = await page.evaluate(() => ({
      header: gameHeader.offsetHeight,
      rows: new Set([...document.querySelectorAll('.score-entry')].map(e => Math.round(e.getBoundingClientRect().top))).size,
      stats: [...document.querySelectorAll('.score-stats')].map(e => e.getBoundingClientRect().width > 0 ? e.innerText.trim() : null),
      names: [...document.querySelectorAll('.score-name')].map(e => Math.round(e.getBoundingClientRect().width)),
      board: canvas.getBoundingClientRect().width
    }));
    const n = others.length + 1;
    assert.equal(m.rows, 1, `${n} players took ${m.rows} rows`);
    assert.ok(m.header <= 110, `header is ${m.header}px tall with ${n} players`);
    assert.ok(m.board >= 300, `board only ${m.board}px wide`);
    assert.ok(m.names.every(w => w >= 28), `names squeezed to ${m.names}`);
    if (n === 3) assert.deepEqual(m.stats, ['0W', '0W', '0W'], 'with three there is room for the win counts');
    await page.context().close();
    for (const b of bots) await b.close();
    await sleep(900);
  }
}));

test('a held direction is confirmed to the server, and a stalled connection stops the run', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server, { viewport: { width: 1100, height: 700 } });
  await clearSent(page);
  await page.keyboard.down('ArrowDown');   // (1,1) → down: two open tiles, then whatever the map has
  await sleep(700);
  const holds = await page.evaluate(() => window.__sent.filter(m => m.action === 'hold').map(m => m.dir));
  assert.ok(holds.length >= 2 && holds.every(d => d === 'down'), 'no "still held" confirmations: ' + holds);
  assert.deepEqual(await dirsSent(page), ['down'], 'confirmations must not be sent as fresh presses');
  await page.keyboard.up('ArrowDown');
  await sleep(300);
  await clearSent(page);
  await sleep(500);
  assert.equal(await page.evaluate(() => window.__sent.filter(m => m.action === 'hold').length), 0, 'still confirming after release');

  // Now the same hold, but the connection silently swallows everything.
  await page.keyboard.down('ArrowUp');
  await bot.untilState(s => s.players.find(p => p.name === 'Joel').moving, 1500, 'moving up');
  await page.evaluate(() => { ws.send = () => {}; });
  await sleep(1600);
  const me = bot.state.players.find(p => p.name === 'Joel');
  assert.equal(me.moving, false, 'still running long after the connection stalled');
  await page.keyboard.up('ArrowUp');
}));

// ─────────────────────────────────────── follow-ups from the second verification

test('a mid-size phone on its side with a full house: one row of whole faces, board not squeezed', { skip: SKIP }, scenario(async ({ server, open }) => {
  const se3 = { viewport: { width: 667, height: 375 }, hasTouch: true, isMobile: true, userAgent: devices['iPhone SE'].userAgent };
  const { page } = await roundWith(open, server, se3, ['Dan', 'Jer', 'Adam', 'Carolyn', 'Christian', 'Grayson', 'Maggie']);
  const m = await page.evaluate(() => ({
    header: gameHeader.offsetHeight,
    rows: new Set([...document.querySelectorAll('.score-entry')].map(e => Math.round(e.getBoundingClientRect().top))).size,
    cut: [...document.querySelectorAll('.score-entry')].filter(e => {
      const f = e.querySelector('.score-sprite').getBoundingClientRect(), r = e.getBoundingClientRect();
      return f.right > r.right + 0.5 || f.width < 19;
    }).length,
    board: canvas.getBoundingClientRect().height,
    dpadTop: Math.round(parseFloat(getComputedStyle(document.getElementById('game-ctrl-dpad')).paddingTop))
  }));
  assert.equal(m.rows, 1);
  assert.equal(m.cut, 0);
  assert.ok(m.header <= 46, `header ${m.header}px`);
  assert.ok(m.board >= 320, `board only ${m.board}px tall`);
  assert.equal(m.dpadTop, m.header, 'side controls are offset by the real header height');
}));

test('a tab restored in the background waits until it is looked at before taking the seat back', { skip: SKIP }, scenario(async ({ server, open }) => {
  const context = await browser.newContext(PHONE());
  try {
    const page = await open(null, { context });
    await joinAs(page, 'Joel');
    const id = (await view(page)).myId;
    const dan = new Client(server, 'Dan'); await dan.enter();
    await dan.untilLobby(l => l.players.length === 2);

    // The browser reloads the tab while it is not the one on screen.
    await page.addInitScript(() => {
      let state = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' });
      window.__show = () => { state = 'visible'; document.dispatchEvent(new Event('visibilitychange')); };
    });
    await page.reload();
    await page.waitForSelector('.sprite-card');
    await dan.untilLobby(l => l.players.length === 1);
    await sleep(1500);
    assert.equal(await page.evaluate(() => ws), null, 'a hidden tab connected by itself');
    assert.equal(dan.lobby.players.length, 1);

    await page.evaluate(() => window.__show());
    await page.waitForFunction(() => !!myId && getComputedStyle(lobbyInfo).display !== 'none');
    assert.equal((await view(page)).myId, id);
    await dan.untilLobby(l => l.players.length === 2);
  } finally {
    await context.close();
  }
}));

test('returning to the tab while watching after dying leaves the screen exactly as it was', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await joinAs(page, 'Joel');
  const dan = new Client(server, 'Dan'); await dan.enter();
  const jer = new Client(server, 'Jer'); await jer.enter();
  await page.waitForFunction(() => !startBtn.disabled && document.querySelectorAll('#playerList .player-tag').length === 3);
  await page.click('#startBtn');
  dan.send({ type: 'ready' }); jer.send({ type: 'ready' });
  await page.waitForFunction(() => !inLobby && gameState && gameState.players.length === 3);
  await page.tap('#bombBtn');                          // Joel blows himself up; the other two play on
  await page.waitForFunction(() => getComputedStyle(document.getElementById('died-overlay')).display !== 'none', null, { timeout: 6000 });
  await page.evaluate(() => { window.__card = scoreboard.firstElementChild; });
  await setVisibility(page, 'hidden');
  await setVisibility(page, 'visible');
  await sleep(400);
  const after = await page.evaluate(() => ({
    died: getComputedStyle(document.getElementById('died-overlay')).display !== 'none',
    sameBoard: scoreboard.firstElementChild === window.__card,
    clock: gameTimerEl.textContent
  }));
  assert.ok(after.died, 'the "You died" overlay was wiped by coming back to the tab');
  assert.ok(after.sameBoard, 'the round was re-initialised');
  assert.notEqual(after.clock, '0:00');
}));

test('the round clock stops when the round does', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server);
  await sleep(1100);
  bot.send({ type: 'input', action: 'bomb' });
  await page.waitForFunction(() => getComputedStyle(roundEndDiv).display !== 'none', null, { timeout: 6000 });
  const shown = await page.evaluate(() => gameTimerEl.textContent);
  await sleep(1300);
  assert.equal(await page.evaluate(() => gameTimerEl.textContent), shown);
}, { ROUND_END_MS: '2500' }));

test('the status banner says Connecting before the first join and Reconnecting after', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await page.evaluate(() => { setConnBanner(true); });
  assert.match(await page.textContent('#conn-banner'), /^Connecting/);
  await joinAs(page, 'Joel');
  await page.evaluate(() => ws.close());
  await page.waitForFunction(() => connBanner.style.display !== 'none');
  assert.match(await page.textContent('#conn-banner'), /^Reconnecting/);
}));

test('touch devices: no text field is small enough to make iOS zoom in, and the name field is not shrunk', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open(devices['iPhone 13']);
  const sizes = await page.evaluate(() => Object.fromEntries(
    ['nameInput', 'lobby-chat-input', 'game-chat-input', 'mapSelect'].map(id => [id, parseFloat(getComputedStyle(document.getElementById(id)).fontSize)])));
  for (const [id, px] of Object.entries(sizes)) assert.ok(px >= 16, `${id} is ${px}px`);
  assert.ok(sizes.nameInput > 17, `name field shrunk to ${sizes.nameInput}px`);
}));

test('the board is drawn at once after a resize, not left blank until the next frame', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server);
  const alpha = await page.evaluate(() => {
    gameMain.style.height = (gameMain.clientHeight - 60) + 'px';
    resizeCanvas();                                       // what the ResizeObserver does, between frames
    const a = ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data[3];
    gameMain.style.height = '';
    return a;
  });
  assert.equal(alpha, 255, 'canvas was blank straight after resizing');
}));

// ─────────────────────────────────────── follow-ups from the third verification

test('d-pad: resting the thumb on the empty middle stops', { skip: SKIP }, scenario(async ({ server, open }) => {
  const page = await open();
  await page.evaluate(() => localStorage.setItem('bomberman_control_type', 'dpad'));
  await page.reload();
  await page.waitForSelector('.sprite-card');
  await joinAs(page, 'Joel');
  const bot = new Client(server, 'Dan'); await bot.enter();
  await page.waitForFunction(() => !startBtn.disabled);
  await page.click('#startBtn'); bot.send({ type: 'ready' });
  await page.waitForFunction(() => !inLobby && gameState && gameState.grid);
  const g = await page.evaluate(() => {
    const pad = document.getElementById('dpad').getBoundingClientRect();
    const r = document.querySelector('.dpad-btn[data-dir="right"]').getBoundingClientRect();
    return { right: [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)],
             middle: [Math.round(pad.left + pad.width / 2), Math.round(pad.top + pad.height / 2)] };
  });
  const t = await touch(page);
  await clearSent(page);
  await t.start(g.right);
  await t.move([Math.round((g.right[0] + g.middle[0]) / 2), g.right[1]]);  // across the gap…
  await t.move(g.middle);                                                  // …and onto the middle
  await sleep(60);
  assert.deepEqual(await dirsSent(page), ['right', 'null'], 'still going with the thumb parked in the middle');
  assert.equal(await page.$('.dpad-btn.dpad-active'), null);
  // Back out onto a button without lifting picks up again.
  await t.move(g.right);
  await sleep(40);
  assert.deepEqual(await dirsSent(page), ['right', 'null', 'right']);
  await t.end();
}));

test('joystick: quick nudges the same way all count, and a turn through neutral is immediate', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page, bot } = await inRound(open, server);
  const t = await touch(page);
  const [cx, cy] = await zoneCentre(page);
  await clearSent(page);
  await t.start([cx, cy]);
  for (let i = 0; i < 3; i++) {             // drumming right: out, back to rest, out…
    await t.move([cx + 26, cy]);
    await sleep(45);
    await t.move([cx + 2, cy]);
    await sleep(45);
  }
  assert.deepEqual(await dirsSent(page), ['right', 'null', 'right', 'null', 'right', 'null'], 'nudges were swallowed');
  await bot.untilState(s => s.players.find(p => p.name === 'Joel').x >= 3, 2000, 'three nudges = at least the two open tiles');
  await sleep(300);
  await clearSent(page);
  await t.move([cx + 26, cy]);              // right…
  await t.move([cx + 2, cy]);               // …through neutral…
  await t.move([cx, cy + 26]);              // …and down, all in one sweep
  assert.deepEqual(await dirsSent(page), ['right', 'null', 'down'], 'a corner taken through neutral was delayed');
  await t.end();
}));

test('joystick: engages at 16px, not before; its zone keeps out of the home-indicator strip', { skip: SKIP }, scenario(async ({ server, open }) => {
  const { page } = await inRound(open, server);
  const t = await touch(page);
  const [cx, cy] = await zoneCentre(page);
  await clearSent(page);
  await t.start([cx, cy]);
  await t.move([cx + 15, cy]);
  assert.deepEqual(await dirsSent(page), []);
  await t.move([cx + 17, cy]);
  assert.deepEqual(await dirsSent(page), ['right']);
  await t.end();

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34, left: 0, right: 0 } });
  await sleep(150);
  const gap = await page.evaluate(() => Math.round(innerHeight - document.getElementById('joystick-zone').getBoundingClientRect().bottom));
  assert.equal(gap, 34);
}));

// ─────────────────────────────────────── follow-ups from the final verification

test('scoreboard: status stays visible and nothing is shown as a clipped sliver', { skip: SKIP }, scenario(async ({ server, open }) => {
  const NAMES = ['Dan', 'Jer', 'Adam', 'Carolyn', 'Christian', 'Grayson', 'Maggie'];
  const se3 = { viewport: { width: 667, height: 375 }, hasTouch: true, isMobile: true, userAgent: devices['iPhone SE'].userAgent };
  for (const [label, device, n] of [
    ['SE portrait, 5 players', devices['iPhone SE'], 4],
    ['SE landscape, 3 players', devices['iPhone SE landscape'], 2],
    ['iPhone 13 landscape, 8 players', devices['iPhone 13 landscape'], 7],
    ['667px landscape, 8 players', se3, 7],
    ['iPad portrait, 2 players', devices['iPad (gen 7)'], 1],
    ['desktop, 8 players', { viewport: { width: 1100, height: 700 } }, 7]
  ]) {
    const { page, bots } = await roundWith(open, server, device, NAMES.slice(0, n));
    // Everyone holds everything; the second player is cursed and has lost their connection.
    await page.evaluate(() => {
      const real = updateScoreboard;
      window.updateScoreboard = ps => real(ps.map((p, i) => ({
        ...p, bombRange: 3, maxBombs: 3, speed: 2, hasKick: true,
        curse: i === 1 ? 'reversed' : null, connected: i !== 1
      })));
    });
    await page.waitForFunction(() => !!document.querySelector('.pu-offline'));
    await sleep(150);
    const m = await page.evaluate(() => {
      const inside = (el, box) => { const r = el.getBoundingClientRect(), b = box.getBoundingClientRect(); return r.width > 0 && r.left >= b.left - 0.5 && r.right <= b.right + 0.5; };
      const cards = [...document.querySelectorAll('.score-entry')];
      return {
        cardW: Math.round(cards[0].getBoundingClientRect().width),
        offlineWord: inside(document.querySelector('.pu-offline'), cards[1]),
        offlineCard: cards[1].classList.contains('score-offline') &&
          parseFloat(getComputedStyle(cards[1].querySelector('.score-sprite')).opacity) < 0.6 &&
          cards.filter(c => c.classList.contains('score-offline')).length === 1,
        curse: inside(document.querySelector('.pu-curse'), cards[1]),
        names: cards.map(c => { const e = c.querySelector('.score-name'); return getComputedStyle(e).display === 'none' ? 'hidden' : Math.round(e.getBoundingClientRect().width); }),
        stats: cards.map(c => { const e = c.querySelector('.score-stats'); return getComputedStyle(e).display === 'none' ? 'hidden' : (inside(e, c) ? 'ok' : 'clipped'); })
      };
    });
    assert.ok(m.offlineCard, `${label}: the offline player's card is not marked`);
    if (m.cardW >= 56) assert.ok(m.offlineWord, `${label}: the "offline" badge is clipped out of the card (card ${m.cardW}px)`);
    assert.ok(m.curse, `${label}: the curse badge is clipped out of the card (card ${m.cardW}px)`);
    assert.ok(m.names.every(w => w === 'hidden' || w >= 22), `${label}: names shown as slivers: ${m.names}`);
    assert.ok(m.stats.every(st => st !== 'clipped'), `${label}: win count cut off: ${m.stats}`);
    assert.ok(m.cardW <= 201, `${label}: cards stretched to ${m.cardW}px`);
    await page.context().close();
    for (const b of bots) await b.close();
    await sleep(900);
  }
}));

test('keys and d-pad buttons are reported as presses; stick positions and slides are not', { skip: SKIP }, scenario(async ({ server, open }) => {
  const presses = page => page.evaluate(() =>
    window.__sent.filter(m => m.type === 'input' && m.action === 'dir').map(m => `${m.dir}${m.press ? '!' : ''}`));

  const { page } = await inRound(open, server);
  await clearSent(page);
  await page.keyboard.down('ArrowRight');
  await page.keyboard.down('ArrowLeft');
  await page.keyboard.up('ArrowLeft');
  await page.keyboard.up('ArrowRight');
  assert.deepEqual(await presses(page), ['right!', 'left!', 'right', 'null'], 'a key coming up is not a press');
  assert.equal(await page.evaluate(() => window.__sent.filter(m => m.resume).map(m => m.dir).join()), 'right');

  const t = await touch(page);
  const [cx, cy] = await zoneCentre(page);
  await clearSent(page);
  await t.start([cx, cy]);
  await t.move([cx + 30, cy]);
  await t.move([cx + 30, cy + 50]);
  await t.end();
  await sleep(40);
  assert.deepEqual(await presses(page), ['right', 'down', 'null']);

  await page.evaluate(() => setControlType('dpad'));
  const centre = dir => page.evaluate(d => {
    const r = document.querySelector(`.dpad-btn[data-dir="${d}"]`).getBoundingClientRect();
    return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
  }, dir);
  const right = await centre('right'), down = await centre('down');
  await clearSent(page);
  await t.start(right);           // a finger put down on Right…
  await t.move(down);             // …slid onto Down
  await t.end();
  await sleep(40);
  assert.deepEqual(await presses(page), ['right!', 'down', 'null']);
}));

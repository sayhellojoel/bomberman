# Bomberman

A Super Bomberman (SNES) inspired networked multiplayer game built with Node.js and HTML5 Canvas. Supports 2-8 players over local network or internet via ngrok. Installable as a PWA on mobile devices.

## Installation

```bash
npm install
```

## Running

```bash
npm start
```

The server starts on port 3000.

## Local Play

1. Start the server with `npm start`
2. Find your local IP — it's printed in the console on startup (e.g. `192.168.1.42`)
3. Share `http://YOUR_LOCAL_IP:3000` with other players on the same network
4. Each player opens the URL in their browser, enters a name, and joins the lobby

## Internet Play via ngrok

1. Install ngrok: https://ngrok.com/download
2. Start the game server: `npm start`
3. In another terminal: `ngrok http 3000`
4. Share the resulting `https://xxxx.ngrok-free.app` URL with players
5. Players open the URL in any browser — no config needed, WebSocket URL auto-detects

## How to Play

### Controls

**Desktop:**
- Arrow keys or WASD to move — hold to keep moving
- Space to place a bomb

**Mobile:**
- Touch and drag anywhere on the left to move (a joystick appears under your thumb), or pick the D-Pad in the lobby
- BOMB button to place a bomb

Movement is "hold to move": you keep going while a direction is held and stop at the end of the tile when you let go. If you turn slightly early — the gap you want is one tile further on — you carry on that one tile and take it, rather than stopping against the wall beside it. A quick tap is always exactly one tile.

### Power-ups

Power-ups are hidden under soft blocks. When destroyed, blocks have a configurable chance to reveal one:

| Power-up | Symbol | Effect |
|----------|--------|--------|
| Fire Up | F | +1 explosion range |
| Bomb Up | B | +1 max active bombs |
| Speed Up | S | Slightly faster movement (max 3 stacks) |
| Full Fire | FF | Explosion range set to maximum (8 tiles) |
| Kick | K | Walk into a bomb to kick it — it slides until hitting a wall or bomb |
| Skull | SK | Curse! Random negative effect for 10 seconds (see below) |
| 1-Up Shield | SH | Absorbs one explosion hit. Only one shield at a time |

### Skull Curse Effects

The Skull applies one random curse for 10 seconds:
- **Reversed Controls** — directions are swapped
- **Auto Speed** — your character moves uncontrollably in random directions
- **Range Down** — explosion range forced to 1
- **Auto Bomb** — you automatically place bombs constantly

**Passing the curse:** Walk into another player while cursed to transfer the curse to them!

### Round Rules

- One hit = eliminated (no extra lives)
- Last player standing wins the round and earns 1 point
- If all remaining players die simultaneously, the round is a draw (no points)
- After each round, a 4-second results screen shows, then back to the lobby
- Stats (wins and score) persist across rounds until everyone disconnects

## Connections, Rejoining and Booting

- **Dropped connection / refresh:** each device keeps its seat. If your phone sleeps, the network blips or you refresh the page, you are put straight back where you were — same character, same score. During a round your character waits where it stood for 10 seconds before being removed.
- **Quit / Leave Lobby:** frees your seat immediately.
- **Joining mid-round:** you watch the round and are seated for the next one (or straight away if someone leaves).
- **Boot:** anyone can remove anyone else — tap the ✕ on their name in the lobby, or use the list under **Quit** during a round (it includes people waiting in the queue). It is for clearing a seat that is stuck on someone who isn't really there. A booted player's app won't put them back in by itself, but they can tap Join again whenever they like.
- **Phone asleep in the lobby:** if a phone goes quiet for more than a few seconds it is taken out of the lobby so it can't hold up the start; when it wakes it rejoins by itself (as a spectator for that round, if one has started).

## Lobby Options

- **Map Select** — Choose from 6 pre-designed maps with different play styles
- **Item Drop Rate** — Slider (0-100%) controls how often destroyed blocks reveal power-ups (default 30%)
- **Controls** (touch devices) — Joystick or D-Pad
- The round starts when every player in the lobby has tapped **Ready Up** (2+ players). With 5 or more players the larger version of the chosen map is used

## Maps

| Map | Description |
|-----|-------------|
| Classic | Standard Bomberman checkerboard walls |
| Maze | Dense walls creating narrow corridors |
| Open Field | Few walls, wide open, lots of soft blocks |
| Fortress | Castle-like rooms and chokepoints |
| Chaos | Asymmetric, unpredictable layout |
| Island | Walled edges, open center |

## Adding New Maps

Edit `maps.js` and add a new entry to the array:

```javascript
{
  name: "My Map",
  description: "A short description",
  layout: [
    "W W W W W W W W W W W W W W W",
    "W _ _ S S S S S S S S S _ _ W",
    // ... 13 rows total, 15 columns each
    "W W W W W W W W W W W W W W W"
  ]
}
```

- `W` = indestructible wall
- `S` = soft block placeholder (randomly filled/cleared each round)
- `_` = guaranteed open floor

The four corners must remain accessible (safe zones are enforced automatically around spawn points).

## Tests

```bash
npm test
```

`test/server.test.js` starts the real server on a spare port and plays it through WebSockets (joining, reconnecting, booting, rounds, movement). `test/browser.test.js` drives the actual client in headless Chromium (scrolling, refresh/reconnect, joystick, boot UI); it needs [Playwright](https://playwright.dev) and is skipped when that isn't installed.

// Multiplayer Russian Roulette (max 8 players, 15s rounds)

const MAX_PLAYERS = 8;
const ROUND_DURATION_MS = 10 * 60 * 1000; // 10 minutes
const SHOT_INTERVAL_MS = 1500;
const BARREL_SIZE = 14;

const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");

let room = null;

// Local state
let isHost = false;
let isBotsMode = false;
let lastFrameTime = performance.now();
let spinAngle = 0;

// Resize to fit viewport
function resize() {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

window.addEventListener("resize", resize);
resize();

function randomColor() {
  const palette = [
    "#f94144",
    "#f3722c",
    "#f9c74f",
    "#90be6d",
    "#43aa8b",
    "#577590",
    "#ffd166",
    "#ef476f",
    "#06d6a0",
    "#118ab2",
  ];
  return palette[Math.floor(Math.random() * palette.length)];
}

// Local-only room implementation for Bots mode
class LocalRoom {
  constructor() {
    this.presence = {};
    this.roomState = { players: {}, game: {} };
    this.peers = {};
    this.clientId = "p0";

    this._presenceSubs = [];
    this._roomSubs = [];
    this._reqSubs = [];
    this.onmessage = () => {};
  }

  async initialize() {
    // no-op for local
  }

  updatePresence(update) {
    const prev = this.presence[this.clientId] || {};
    this.presence[this.clientId] = { ...prev, ...update };
    this._presenceSubs.forEach((cb) => cb(this.presence));
  }

  updateRoomState(partial) {
    const merged = { ...this.roomState, ...partial };

    if (partial.players) {
      merged.players = {
        ...(this.roomState.players || {}),
        ...(partial.players || {}),
      };
    }

    if (partial.game) {
      merged.game = {
        ...(this.roomState.game || {}),
        ...(partial.game || {}),
      };
    }

    this.roomState = merged;
    this._roomSubs.forEach((cb) => cb(this.roomState));
  }

  requestPresenceUpdate(clientId, update) {
    const current = this.presence[clientId] || {};
    if (update.type === "kill") {
      this.presence[clientId] = { ...current, alive: false };
    } else if (update.type === "revive") {
      this.presence[clientId] = { ...current, alive: true, joined: true };
    }
    this._presenceSubs.forEach((cb) => cb(this.presence));
    this._reqSubs.forEach((cb) => cb(update, clientId));
  }

  subscribePresence(callback) {
    this._presenceSubs.push(callback);
    return () => {
      this._presenceSubs = this._presenceSubs.filter((c) => c !== callback);
    };
  }

  subscribeRoomState(callback) {
    this._roomSubs.push(callback);
    return () => {
      this._roomSubs = this._roomSubs.filter((c) => c !== callback);
    };
  }

  subscribePresenceUpdateRequests(callback) {
    this._reqSubs.push(callback);
    return () => {
      this._reqSubs = this._reqSubs.filter((c) => c !== callback);
    };
  }

  send(_event) {
    // no-op in local mode
  }
}

function initBotsGame() {
  isBotsMode = true;
  room = new LocalRoom();
  isHost = true;

  // Create "you" + bots
  const players = {};
  const presences = {};
  const peers = {};

  for (let i = 0; i < MAX_PLAYERS; i++) {
    const id = `p${i}`;
    players[id] = { seatIndex: i };
    presences[id] = {
      color: randomColor(),
      alive: true,
      joined: true,
    };
    peers[id] = {
      username: i === 0 ? "You" : `Bot ${i}`,
      avatarUrl: "",
    };
  }

  room.clientId = "p0";
  room.roomState.players = players;
  room.presence = presences;
  room.peers = peers;

  // Start game loop & rendering
  ensureGameRound();
  startHostLoop();
  startRenderLoop();
}

function setupMenu() {
  const menuEl = document.getElementById("menu");
  const btnMulti = document.getElementById("btn-multiplayer");
  const btnBots = document.getElementById("btn-bots");

  if (!menuEl || !btnMulti || !btnBots) return;

  btnMulti.addEventListener("click", async () => {
    menuEl.style.display = "none";
    isBotsMode = false;
    try {
      await initMultiplayer();
    } catch (e) {
      console.error("Failed to init multiplayer", e);
    }
  });

  btnBots.addEventListener("click", () => {
    menuEl.style.display = "none";
    initBotsGame();
  });
}

async function initMultiplayer() {
  isBotsMode = false;
  room = new WebsimSocket();
  await room.initialize();

  // Decide host (first to set hostId)
  if (!room.roomState.gameHostId) {
    room.updateRoomState({ gameHostId: room.clientId });
  }
  isHost = room.roomState.gameHostId === room.clientId;

  // Ensure player registration in roomState
  joinGameIfPossible();

  // Setup presence for this client
  const myPresence = room.presence[room.clientId] || {};
  room.updatePresence({
    ...myPresence,
    color: myPresence.color || randomColor(),
    alive: myPresence.alive !== false,
  });

  room.subscribePresence(() => {
    // nothing heavy; rendering reads presence directly
  });

  room.subscribeRoomState(() => {
    // If hostId missing (host left), elect new host
    if (!room.roomState.gameHostId || !room.peers[room.roomState.gameHostId]) {
      const peerIds = Object.keys(room.peers).sort();
      const newHostId = peerIds[0];
      room.updateRoomState({ gameHostId: newHostId });
      isHost = newHostId === room.clientId;
    } else {
      isHost = room.roomState.gameHostId === room.clientId;
    }

    // Ensure we're in the players list if possible
    joinGameIfPossible();
  });

  room.subscribePresenceUpdateRequests((updateRequest, fromClientId) => {
    const myPresence = room.presence[room.clientId] || {};
    if (updateRequest.type === "kill" && updateRequest.targetId === room.clientId) {
      room.updatePresence({
        ...myPresence,
        alive: false,
      });
    }
  });

  room.onmessage = (event) => {
    // Could react to future custom events if needed
  };

  if (isHost) {
    ensureGameRound();
    startHostLoop();
  }

  startRenderLoop();
}

function joinGameIfPossible() {
  if (!room || isBotsMode) return;
  const players = room.roomState.players || {};

  // Already registered?
  if (players[room.clientId]) return;

  const occupiedSeats = new Set(
    Object.values(players)
      .map((p) => p.seatIndex)
      .filter((i) => typeof i === "number")
  );

  // Find first free seat
  let freeSeat = null;
  for (let i = 0; i < MAX_PLAYERS; i++) {
    if (!occupiedSeats.has(i)) {
      freeSeat = i;
      break;
    }
  }
  if (freeSeat === null) {
    // No slot; spectate only
    return;
  }

  room.updateRoomState({
    players: {
      ...(room.roomState.players || {}),
      [room.clientId]: {
        seatIndex: freeSeat,
      },
    },
  });

  const myPresence = room.presence[room.clientId] || {};
  room.updatePresence({
    ...myPresence,
    joined: true,
  });
}

function ensureGameRound() {
  const game = room.roomState.game || {};
  if (!game.roundStartedAt || Date.now() - game.roundStartedAt > ROUND_DURATION_MS) {
    // Start / restart round
    room.updateRoomState({
      game: {
        roundStartedAt: Date.now(),
        shotIndex: 0,
        barrelBullets: 1,
        lastShotAt: Date.now(),
        lastResult: null, // {targetId, hit: bool}
        currentTargetId: null,
        shotScheduledAt: null,
      },
    });

    // Reset everyone to alive
    const presences = room.presence;
    Object.keys(presences).forEach((id) => {
      if (presences[id].joined) {
        room.requestPresenceUpdate(id, { type: "revive" });
      }
    });
  }
}

–// Host loop to manage shots and revive handling
function startHostLoop() {
  // Handle revive requests
  room.subscribePresenceUpdateRequests((updateRequest, fromClientId) => {
    if (!isHost) return;
    if (updateRequest.type === "revive") {
      const p = room.presence[fromClientId] || {};
      room.updatePresence({
        ...p,
        alive: true,
      });
    }
  });

  const hostTick = () => {
    if (!isHost || !room) return;

    const game = room.roomState.game;
    if (!game) {
      ensureGameRound();
      setTimeout(hostTick, 200);
      return;
    }

    const now = Date.now();
    const elapsed = now - game.roundStartedAt;
    if (elapsed > ROUND_DURATION_MS) {
      // Round over; keep state, no more shots
      setTimeout(hostTick, 200);
      return;
    }

    // If no shot is currently scheduled and enough time has passed, schedule spin/aim
    if (!game.shotScheduledAt && now - game.lastShotAt >= SHOT_INTERVAL_MS) {
      scheduleShot();
    }

    // If a shot is scheduled and 3 seconds have passed, resolve the shot (fire)
    if (game.shotScheduledAt && now - game.shotScheduledAt >= 3000 && game.currentTargetId) {
      resolveShot();
    }

    setTimeout(hostTick, 200);
  };

  hostTick();
}

// Choose a target and start the "spin" delay before firing
function scheduleShot() {
  const game = room.roomState.game || {};
  const players = room.roomState.players || {};
  const presences = room.presence || {};

  const alivePlayerIds = Object.keys(players).filter((id) => {
    const p = presences[id];
    return p && p.joined && p.alive !== false;
  });

  const now = Date.now();

  if (alivePlayerIds.length === 0) {
    room.updateRoomState({
      game: {
        ...game,
        shotScheduledAt: null,
        currentTargetId: null,
        lastResult: null,
        lastShotAt: now,
      },
    });
    return;
  }

  const targetId =
    alivePlayerIds[Math.floor(Math.random() * alivePlayerIds.length)];

  room.updateRoomState({
    game: {
      ...game,
      currentTargetId: targetId,
      shotScheduledAt: now,
      // keep lastShotAt as the time of the previous completed shot
      lastResult: null,
    },
  });
}

// After the 3 second delay, actually fire and resolve hit/miss
function resolveShot() {
  const game = room.roomState.game || {};
  const players = room.roomState.players || {};
  const presences = room.presence || {};

  const targetId = game.currentTargetId;
  const now = Date.now();

  if (!targetId || !players[targetId]) {
    room.updateRoomState({
      game: {
        ...game,
        shotScheduledAt: null,
        currentTargetId: null,
        lastResult: null,
        lastShotAt: now,
      },
    });
    return;
  }

  // Determine if gun fires a bullet
  let barrelBullets = game.barrelBullets || 1;
  barrelBullets = Math.min(barrelBullets, BARREL_SIZE);
  const chance = barrelBullets / BARREL_SIZE;
  const hit = Math.random() < chance;

  if (hit) {
    room.requestPresenceUpdate(targetId, {
      type: "kill",
      targetId,
    });
  }

  room.updateRoomState({
    game: {
      ...game,
      roundStartedAt: game.roundStartedAt,
      shotIndex: (game.shotIndex || 0) + 1,
      barrelBullets: Math.min(barrelBullets + 1, BARREL_SIZE),
      lastShotAt: now,
      currentTargetId: targetId,
      lastResult: {
        targetId,
        hit,
      },
      shotScheduledAt: null,
    },
  });
}

// Rendering

function draw() {
  if (!room) return;

  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);

  const cx = w / 2;
  const cy = h / 2;
  const tableRadius = Math.min(w, h) * 0.35;
  const playerRadius = Math.min(w, h) * 0.06;

  // Table
  ctx.save();
  ctx.translate(cx, cy);
  ctx.fillStyle = "#2b4a2b";
  ctx.beginPath();
  ctx.arc(0, 0, tableRadius, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "#304b30";
  ctx.lineWidth = 10;
  ctx.stroke();

  // Players
  const players = room.roomState.players || {};
  const presences = room.presence || {};
  const peers = room.peers || {};

  const seatEntries = Object.entries(players).sort(
    (a, b) => a[1].seatIndex - b[1].seatIndex
  );

  const totalSeats = Math.max(seatEntries.length, MAX_PLAYERS);
  const angleStep = (Math.PI * 2) / totalSeats;
  const radiusFromCenter = tableRadius * 0.9;

  const positions = {}; // cache for gun aiming

  seatEntries.forEach(([clientId, info], index) => {
    const seatIndex = info.seatIndex;
    const angle = -Math.PI / 2 + angleStep * seatIndex;

    const x = Math.cos(angle) * radiusFromCenter;
    const y = Math.sin(angle) * radiusFromCenter;
    positions[clientId] = { x, y, angle };

    const presence = presences[clientId] || {};
    const color = presence.color || "#888";
    const alive = presence.alive !== false;

    ctx.save();
    ctx.translate(x, y);

    // Circle
    ctx.beginPath();
    ctx.arc(0, 0, playerRadius, 0, Math.PI * 2);
    ctx.fillStyle = alive ? color : "#222";
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = alive ? "#111" : "#555";
    ctx.stroke();

    // Name
    const peer = peers[clientId] || {};
    const label = peer.username || "Player";
    ctx.font = `${Math.round(playerRadius * 0.7)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.fillStyle = "#eee";
    ctx.save();
    ctx.translate(0, -playerRadius - 6);
    ctx.fillText(label, 0, 0);
    ctx.restore();

    ctx.restore();
  });

  // Gun
  const game = room.roomState.game || {};
  const targetPos =
    (game.currentTargetId && positions[game.currentTargetId]) || null;

  const gunBaseR = tableRadius * 0.2;
  const gunLength = tableRadius * 0.7;
  const barrelWidth = tableRadius * 0.09;

  // Determine gun angle
  let gunAngle = -Math.PI / 2;
  if (targetPos) {
    gunAngle = Math.atan2(targetPos.y, targetPos.x);
  }

  // Barrel spin effect (simple rotation)
  spinAngle += 0.06;

  ctx.save();
  ctx.rotate(gunAngle);

  // Gun body
  ctx.fillStyle = "#333";
  ctx.strokeStyle = "#111";
  ctx.lineWidth = 4;

  // Barrel
  ctx.beginPath();
  ctx.roundRect(
    gunBaseR,
    -barrelWidth / 2,
    gunLength,
    barrelWidth,
    barrelWidth / 2
  );
  ctx.fill();
  ctx.stroke();

  // Cylinder
  const cylR = gunBaseR * 0.9;
  ctx.save();
  ctx.translate(gunBaseR, 0);
  ctx.beginPath();
  ctx.arc(0, 0, cylR, 0, Math.PI * 2);
  ctx.fillStyle = "#555";
  ctx.fill();
  ctx.strokeStyle = "#222";
  ctx.stroke();

  // Chambers
  const chamberR = cylR * 0.2;
  const chamberDist = cylR * 0.6;
  const chamberCount = 6;
  for (let i = 0; i < chamberCount; i++) {
    const a = spinAngle + (i * Math.PI * 2) / chamberCount;
    const cx2 = Math.cos(a) * chamberDist;
    const cy2 = Math.sin(a) * chamberDist;
    ctx.beginPath();
    ctx.arc(cx2, cy2, chamberR, 0, Math.PI * 2);
    ctx.fillStyle = "#222";
    ctx.fill();
  }

  ctx.restore(); // cylinder
  ctx.restore(); // gun

  ctx.restore(); // table space -> screen

  // HUD: timer + bullets info
  drawHUD();
  drawPlayerList();
}

function drawHUD() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const game = room.roomState.game || {};

  ctx.save();
  ctx.font = "16px system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";

  const now = Date.now();
  let remaining = 0;
  if (game.roundStartedAt) {
    remaining = Math.max(
      0,
      Math.ceil((ROUND_DURATION_MS - (now - game.roundStartedAt)) / 1000)
    );
  }

  const isInGame =
    room.roomState.players && room.roomState.players[room.clientId];

  const bullets = game.barrelBullets || 1;
  const chance = bullets / BARREL_SIZE;

  ctx.fillStyle = "#eee";
  let y = 10;
  ctx.fillText(`Time: ${remaining}s`, 10, y);
  y += 20;
  ctx.fillText(
    `Bullet chance: ${bullets}/${BARREL_SIZE} (${(chance * 100).toFixed(0)}%)`,
    10,
    y
  );
  y += 20;

  const myPresence = room.presence[room.clientId] || {};
  let status = isInGame ? (myPresence.alive === false ? "DEAD" : "ALIVE") : "SPECTATING";
  ctx.fillStyle = myPresence.alive === false ? "#f94144" : "#06d6a0";
  ctx.fillText(`Status: ${status}`, 10, y);

  ctx.restore();
}

function drawPlayerList() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const players = room.roomState.players || {};
  const presences = room.presence || {};
  const peers = room.peers || {};

  const seatEntries = Object.entries(players).sort(
    (a, b) => a[1].seatIndex - b[1].seatIndex
  );

  ctx.save();
  ctx.font = "14px system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";

  const marginRight = 12;
  const panelWidth = 160;
  const x = w - panelWidth - marginRight;
  let y = 10;

  ctx.fillStyle = "#eee";
  ctx.fillText("Players", x, y);
  y += 20;

  seatEntries.forEach(([clientId]) => {
    const peer = peers[clientId] || {};
    const presence = presences[clientId] || {};
    const name = peer.username || clientId;
    const alive = presence.alive !== false;

    ctx.fillStyle = alive ? "#06d6a0" : "#f94144";
    ctx.fillText(`${name} - ${alive ? "Alive" : "Dead"}`, x, y);
    y += 18;
  });

  ctx.restore();
}

function startRenderLoop() {
  function loop(now) {
    const dt = now - lastFrameTime;
    lastFrameTime = now;

    draw(dt);
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
}

setupMenu();
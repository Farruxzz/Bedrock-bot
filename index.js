"use strict";
const bedrock = require("bedrock-protocol");
const express = require("express");
const { randomUUID } = require("crypto");
const config = require("./settings.json");

// ---------- logging ----------
const logs = [];
function log(msg) {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  console.log(line);
  logs.push(line);
  if (logs.length > 300) logs.shift();
}

// ---------- state ----------
let client = null;
let running = true;
let connected = false;
let reconnectTimer = null;
let attempts = 0;
let versionOverride = null; // set when auto-detect fails and we fall back
let fbIndex = 0;
let spawned = false;
let timers = [];
let pos = { x: 0, y: 0, z: 0 };
let rot = { yaw: 0, pitch: 0 };
let runtimeId = null;
let tick = 0n;
let held = { forward: false, jump: false };
const startTime = Date.now();

const every = (fn, ms) => timers.push(setInterval(fn, ms));
function clearTimers() { timers.forEach(clearInterval); timers = []; }
const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;

// ---------- packet helpers ----------
function sendChat(message) {
  if (!client || !connected) return;
  try {
    client.queue("text", {
      type: "chat",
      needs_translation: false,
      source_name: client.username,
      xuid: "",
      platform_chat_id: "",
      filtered_message: "",
      message,
    });
  } catch (e) { log(`[Chat] ${e.message}`); }
}

// True for Bedrock 1.21.130+ (incl. 1.26.x): command_request changes shape there.
function isModernProtocol() {
  const v = String((client && client.options && client.options.version) || "");
  const [maj, min, pat] = v.split(".").map(Number);
  if (!(maj >= 1) || Number.isNaN(min)) return true; // unknown -> assume latest
  return min > 21 || (min === 21 && (pat || 0) >= 130);
}

function sendCommand(command) {
  if (!client || !connected) return;
  const cmd = command.startsWith("/") ? command : "/" + command;
  const modern = isModernProtocol();
  try {
    client.queue("command_request", {
      command: cmd,
      origin: {
        type: "player",
        uuid: randomUUID(),
        request_id: "",
        player_entity_id: 0n, // required on 1.21.130+, ignored on older
      },
      internal: false,
      version: modern ? "latest" : 52, // string on 1.21.130+, varint before
    });
  } catch (e) { log(`[Cmd] ${e.message}`); }
}

function swingArm() {
  if (!client || !connected || runtimeId === null) return;
  try {
    client.queue("animate", { action_id: "swing_arm", runtime_entity_id: runtimeId });
  } catch (e) { log(`[Swing] ${e.message}`); }
}

// Bedrock servers expect a player_auth_input packet every tick (50 ms).
// This is what keeps the player "alive", and it's how we look/jump/walk.
function sendAuthInput() {
  if (!client || !connected || sendAuthInput.disabled) return;
  tick++;
  const moveZ = held.forward ? 1 : 0;
  // simple forward step along yaw (very small, server corrects if needed)
  const rad = (rot.yaw * Math.PI) / 180;
  const speed = held.forward ? 0.1 : 0;
  const dx = -Math.sin(rad) * speed;
  const dz = Math.cos(rad) * speed;
  pos.x += dx; pos.z += dz;
  try {
    client.queue("player_auth_input", {
      pitch: rot.pitch,
      yaw: rot.yaw,
      position: { x: pos.x, y: pos.y, z: pos.z },
      move_vector: { x: 0, z: moveZ },
      head_yaw: rot.yaw,
      input_data: {
        up: held.forward,
        jumping: held.jump,
        jump_down: held.jump,
        start_jumping: held.jump,
        auto_jumping_in_water: false,
        up_left: false, up_right: false,
        sprinting: false, sneaking: false,
      },
      input_mode: "mouse",
      play_mode: "screen",
      interaction_model: "classic",
      tick,
      delta: { x: dx, y: 0, z: dz },
      analogue_move_vector: { x: 0, z: moveZ },
      camera_orientation: { x: 0, y: 0, z: 0 },
      raw_move_vector: { x: 0, z: moveZ },
    });
  } catch (e) {
    sendAuthInput.disabled = true;
    log(`[AuthInput] disabled (${e.message}). Bot stays connected but will not walk/jump.`);
  }
}

// ---------- anti-AFK modules ----------
function startModules() {
  const m = config.movement;
  every(sendAuthInput, 50);

  if (m["look-around"]?.enabled)
    every(() => { rot.yaw = rand(-180, 180); rot.pitch = rand(-30, 30); }, m["look-around"].interval);

  if (m["swing-arm"]?.enabled)
    every(swingArm, m["swing-arm"].interval);

  if (m.walk?.enabled)
    every(() => {
      held.forward = true;
      setTimeout(() => (held.forward = false), m.walk.duration);
    }, m.walk.interval);

  if (m.jump?.enabled)
    every(() => {
      held.jump = true;
      setTimeout(() => (held.jump = false), 300);
    }, m.jump.interval);

  const cm = config.utils["chat-messages"];
  if (cm?.enabled && cm.messages?.length) {
    let i = 0;
    every(() => { sendChat(cm.messages[i]); i = (i + 1) % cm.messages.length; }, cm["repeat-delay"] * 1000);
  }

  const aa = config.utils["auto-auth"];
  if (aa?.enabled) {
    setTimeout(() => { sendCommand(`login ${aa.password}`); log("[Auth] Sent /login"); }, 8000);
  }
}

// ---------- connection ----------
function reconnectDelay() {
  const base = config.utils["auto-reconnect-delay"] || 3000;
  const max = config.utils["max-reconnect-delay"] || 120000;
  return Math.min(base * 2 ** attempts, max) + rand(0, 2000);
}

// If the library doesn't know the server's version (e.g. a brand-new 1.26.x),
// retry with the next newest version from settings.server["version-fallbacks"].
function tryVersionFallback(reason) {
  if (config.server.version || spawned) return false; // user pinned a version, or already joined
  if (!/unsupported|protocol|version|outdated|not supported/i.test(reason || "")) return false;
  const list = config.server["version-fallbacks"] || [];
  if (fbIndex >= list.length) return false;
  versionOverride = list[fbIndex++];
  log(`[Version] Server version not recognised (${reason}). Retrying as ${versionOverride}`);
  return true;
}

function scheduleReconnect() {
  if (!running || reconnectTimer) return;
  attempts++;
  const d = reconnectDelay();
  log(`[Bot] Reconnecting in ${Math.round(d / 1000)}s (attempt #${attempts})`);
  reconnectTimer = setTimeout(() => { reconnectTimer = null; createBot(); }, d);
}

function teardown() {
  connected = false;
  spawned = false;
  sendAuthInput.disabled = false;
  clearTimers();
  held = { forward: false, jump: false };
  runtimeId = null;
  if (client) {
    try { client.removeAllListeners(); client.close(); } catch (_) {}
    client = null;
  }
}

function createBot() {
  if (!running) return;
  teardown();
  const opts = {
    host: config.server.ip,
    port: config.server.port,
    username: config["bot-account"].username,
    offline: config["bot-account"].offline !== false,
    connectTimeout: 60000,
    transport: "raknet", // Aternos/BDS use RakNet; skips Nethernet discovery
    onMsaCode: (d) => log(`[Auth] Microsoft sign-in: open ${d.verification_uri} and enter code ${d.user_code}`),
  };
  if (config.server["raknet-backend"]) opts.raknetBackend = config.server["raknet-backend"];
  const ver = config.server.version || versionOverride;
  if (ver) opts.version = ver;
  if (!opts.offline) opts.profilesFolder = "./auth"; // Xbox login (device code shown in logs)

  log(`[Bot] Connecting to ${opts.host}:${opts.port} as ${opts.username} (${opts.offline ? "offline" : "xbox"})`);

  try { client = bedrock.createClient(opts); }
  catch (e) {
    log(`[Bot] Failed to create client: ${e.message}`);
    if (tryVersionFallback(e.message)) { attempts = 0; return setTimeout(createBot, 1000); }
    return scheduleReconnect();
  }

  const c = client;
  let ended = false;
  const onEnd = (why) => {
    if (ended || c !== client) return;
    ended = true;
    log(`[Bot] Disconnected: ${why}`);
    teardown();
    scheduleReconnect();
  };

  c.on("start_game", (p) => {
    runtimeId = p.runtime_entity_id;
    if (p.player_position) pos = { ...p.player_position };
    if (typeof p.rotation?.z === "number") rot = { yaw: p.rotation.z, pitch: p.rotation.x };
  });

  c.on("spawn", () => {
    connected = true;
    spawned = true;
    attempts = 0;
    log("[Bot] Spawned in world");
    startModules();
  });

  c.on("move_player", (p) => {
    if (runtimeId !== null && p.runtime_id == runtimeId && p.position) pos = { ...p.position };
  });

  c.on("text", (p) => {
    if (!["chat", "whisper", "announcement"].includes(p.type)) return;
    if (p.source_name === c.username) return;
    log(`[Chat] <${p.source_name}> ${p.message}`);
    if (config.chat?.respond && /\b(hello|hi)\b/i.test(p.message))
      sendChat(`Hello, ${p.source_name}!`);
  });

  c.on("kick", (r) => onEnd(`kicked: ${r?.message || JSON.stringify(r)}`));
  c.on("disconnect", (r) => onEnd(`disconnect: ${r?.message || JSON.stringify(r)}`));
  c.on("close", () => onEnd("connection closed"));
  c.on("error", (e) => {
    log(`[Bot] Error: ${e.message}`);
    if (/player_auth_input/.test(e.message)) sendAuthInput.disabled = true;
    if (tryVersionFallback(e.message) && !ended) {
      ended = true; attempts = 0; teardown();
      setTimeout(createBot, 1000);
    }
  });
}

// ---------- dashboard ----------
const app = express();
app.use(express.json());
const PORT = process.env.PORT || 5000;

app.get("/", (_, res) => res.send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;background:#0d1117;color:#e6edf3;padding:24px;max-width:420px;margin:auto">
<h2>${config.name}</h2><div id=s>…</div><p>
<button onclick="fetch('/start',{method:'POST'})">Start</button>
<button onclick="fetch('/stop',{method:'POST'})">Stop</button>
<a style="color:#58a6ff" href="/logs">Logs</a></p>
<script>async function u(){try{const d=await (await fetch('/health')).json();
document.getElementById('s').innerHTML='Status: <b>'+d.status+'</b><br>Uptime: '+d.uptime+'s<br>Pos: '+
(d.pos?d.pos.x.toFixed(1)+', '+d.pos.y.toFixed(1)+', '+d.pos.z.toFixed(1):'-')+'<br>Server: ${config.server.ip}:${config.server.port}'}catch(e){}}
setInterval(u,5000);u()</script></body>`));

app.get("/health", (_, res) => res.json({
  status: connected ? "connected" : "disconnected",
  uptime: Math.floor((Date.now() - startTime) / 1000),
  pos: connected ? pos : null,
  attempts,
}));
app.get("/ping", (_, res) => res.send("pong"));
app.get("/logs", (_, res) => res.type("text/plain").send(logs.join("\n")));
app.post("/start", (_, res) => {
  if (running) return res.json({ success: false, msg: "Already running" });
  running = true; createBot(); res.json({ success: true });
});
app.post("/stop", (_, res) => {
  running = false;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  teardown(); log("[Control] Bot stopped"); res.json({ success: true });
});
app.post("/command", (req, res) => {
  const cmd = (req.body.command || "").trim();
  if (!cmd) return res.json({ success: false, msg: "Empty" });
  cmd.startsWith("/") ? sendCommand(cmd) : sendChat(cmd);
  res.json({ success: true, msg: `Sent: ${cmd}` });
});

app.listen(PORT, "0.0.0.0", () => log(`[Server] Dashboard on port ${PORT}`));

// optional keep-alive for Render
if (process.env.RENDER_EXTERNAL_URL) {
  const lib = process.env.RENDER_EXTERNAL_URL.startsWith("https") ? require("https") : require("http");
  setInterval(() => lib.get(`${process.env.RENDER_EXTERNAL_URL}/ping`).on("error", () => {}), 10 * 60 * 1000);
}

process.on("uncaughtException", (e) => { log(`[FATAL] ${e.message}`); teardown(); scheduleReconnect(); });
process.on("unhandledRejection", (e) => log(`[FATAL] Rejection: ${e}`));

createBot();

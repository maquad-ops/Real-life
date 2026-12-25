// Real Life – server: file statici + multiplayer (giocatori + veicoli) via WebSocket
//
// PROTOCOLLO BINARIO (little-endian). Altezze RELATIVE al terreno, in decimetri (u16).
// client -> server
//   POS   [1][flags u8: bit0=sto guidando, bit1=paracadute aperto][lng i32 ×1e7][lat i32 ×1e7][h u16][v i16 ×100][alt u16 dm][floor u16 dm][pitch i8 ×100][roll i8 ×100][steer i8 ×100]   (21 B)
//         alt   = altezza sopra il terreno
//         floor = altezza del tetto sotto (0 = nessun tetto): dove un veicolo senza guida si ferma
//   ENTER [2][vid u32]
//   EXIT  [3]
//   CHAT  [4][testo utf8]
//   ZONE  [10][n u8 1-3][lng i32 ×1e7][lat i32 ×1e7]                            (10 B)
// server -> client
//   HELLO      [1][id u32][r][g][b]
//   VEHS       [2][n u32] n × ([id u32][tipo u8][r][g][b])
//   PADD       [3][n u32] n × ([id u32][r][g][b])
//   PDEL       [4][id u32]
//   DELTA      [5][nP u32][nV u32] nP × player(23 B) + nV × veicolo(26 B)
//       solo le entità entro INTEREST_M metri dal giocatore
//       player : id u32, lng i32, lat i32, h u16, v i16, vid u32 (0 = a piedi), alt u16 dm, flags u8 (bit0 = paracadute)
//       veicolo: id u32, lng i32, lat i32, h u16, v i16, alt u16 dm, pitch i8, roll i8, steer i8, driver u32 (0 = libero), occ u8
//   ENTER_OK   [6][vid u32][ruolo u8: 0 = guidatore, 1 = passeggero]
//   ENTER_FAIL [7]
//   CHAT       [8][id mittente u32][testo utf8]
//   PROMOTE    [9][vid u32]
//
// Veicoli: compaiono solo nei punti di teletrasporto usati (1 auto, 1 aereo, 1 elicottero per punto).
// Un veicolo senza occupanti scende fino alla sua floor (terreno o tetto) e ci resta.
// Se è vuoto da IDLE_MS e lontano più di IDLE_FAR_M dal suo punto, scompare e riappare nel punto.
//
// Avvio:  node server.js              → solo rete locale / di casa
//          node server.js -internet    → in più apre un tunnel Cloudflare e stampa il link pubblico
const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const { WebSocketServer } = require('ws');

const fs = require('fs');
const DEBUG = process.argv.includes('-debug');   // node server.js -debug → log in ./logs
const PORT = process.env.PORT || 3000;
const app = express();
app.use('/vendor', express.static(path.join(__dirname, 'node_modules/maplibre-gl/dist')));
app.use('/three', express.static(path.join(__dirname, 'node_modules/three')));
// log dal browser (solo con -debug): le righe JSON vengono aggiunte al file di log del server
if (DEBUG) app.post('/__debug', express.text({ type: '*/*', limit: '256kb' }), (req, res) => {
  for (const l of String(req.body || '').split('\n').slice(0, 500)) if (l.trim() && LOG_FILE) fs.appendFileSync(LOG_FILE, l.slice(0, 4000) + '\n');
  res.sendStatus(204);
});
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 1024 });

const C = { POS: 1, ENTER: 2, EXIT: 3, CHAT: 4, ZONE: 10, HOOK: 11 };
const S = { HELLO: 1, VEHS: 2, PADD: 3, PDEL: 4, DELTA: 5, ENTER_OK: 6, ENTER_FAIL: 7, CHAT: 8, PROMOTE: 9, YOU_HOOKED: 12, YOU_RELEASED: 13, HOOK_STATE: 14 };
const TYPE_ID = { car: 0, plane: 1, heli: 2 };
const CAP = { car: 4, plane: 2, heli: 6 };
const CHAT_MAX = 120;
const CHAT_GAP_MS = 400;
const INTEREST_M = 1500;
const IDLE_MS = 5 * 60 * 1000;
const IDLE_FAR_M = 50;
const WINCH_MIN_DM = 50;     // cavo agganciato: non si accorcia sotto 5 m
const CABLE_MAX_DM = 600;    // 60 m
const HOOK_REACH_M = 8;      // raggio della ventosa
const HOOK_ALT_DM = 80;      // differenza di quota massima per agganciare
// fisica della caduta (SI): a = -g - (ρ·cdA / 2m)·v·|v|, v verticale positiva verso l'alto
const G = 9.81, RHO = 1.225;
const PHYS = { plane: { m: 1000, cdA: 2.0 }, heli: { m: 2000, cdA: 3.0 } };   // massa kg, cd·A m²
const ZONE_VEHS = [
  ['car',   '#d62828',   14,   8, 0.6],
  ['plane', '#f1faee',  -30,  25, 1.2],
  ['heli',  '#ffb703',   12,  32, 0],
];

const M = 111320, TAU = Math.PI * 2;
const COLORS = ['#e63946', '#f4a261', '#2a9d8f', '#457b9d', '#9b5de5', '#f15bb5', '#00bbf9', '#8ac926'];
const rgb = (hex) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const qll = (d) => Math.round(d * 1e7);
const qh = (r) => Math.round((((r % TAU) + TAU) % TAU) / TAU * 65536) & 0xffff;
const u16 = (x) => Math.min(65535, Math.max(0, Math.round(x)));
// ---- debug: node server.js -debug → log JSONL in ./logs
const dbg = { inBytes: 0, outBytes: 0, msgIn: {}, msgOut: {}, interestMs: 0, interestRuns: 0, lagMax: 0 };
let LOG_FILE = null;
function dlog(type, data) {
  if (LOG_FILE) fs.appendFileSync(LOG_FILE, JSON.stringify({ t: Date.now(), type, ...data }) + '\n');
}
function sendCounted(c, buf) {
  if (DEBUG) { dbg.outBytes += buf.length; dbg.msgOut[buf[0]] = (dbg.msgOut[buf[0]] || 0) + 1; }
  c.send(buf);
}
if (DEBUG) {
  const dir = path.join(__dirname, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  LOG_FILE = path.join(dir, `server-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  dlog('meta', { note: 'Log di Real Life. Tipi: stats = server ogni 5 s; perf = browser ogni 5 s; eventi singoli. msgIn/msgOut = conteggio per tipo (1 POS, 2 ENTER, 3 EXIT, 4 CHAT, 5 DELTA, 6 ENTER_OK, 9 PROMOTE, 10 ZONE, 11 HOOK, 12 YOU_HOOKED, 13 YOU_RELEASED, 14 HOOK_STATE). rxBytesPerS/txBytesPerS = banda. loopLagMaxMs = ritardo massimo del ciclo eventi.' });
  console.log(`Log di debug: ${LOG_FILE}`);
  process.on('uncaughtException', (e) => { dlog('crash', { message: e.message, stack: e.stack }); process.exit(1); });
  process.on('unhandledRejection', (e) => dlog('rejection', { message: String(e) }));
  let lastLag = Date.now();
  setInterval(() => { const now = Date.now(), lag = now - lastLag - 100; lastLag = now; if (lag > dbg.lagMax) dbg.lagMax = lag; }, 100);
  setInterval(() => {
    const mem = process.memoryUsage();
    let announced = 0, empty = 0, hooked = 0;
    for (const q of players.values()) if (q.announced) announced++;
    for (const v of vehicles.values()) { if (occ(v) === 0) empty++; if (v.hookKey) hooked++; }
    dlog('stats', {
      clients: wss.clients.size, players: players.size, announced,
      vehicles: vehicles.size, emptyVehicles: empty, hooked, zones: zones.size,
      dirtyP: dirtyP.size, dirtyV: dirtyV.size,
      rxBytesPerS: Math.round(dbg.inBytes / 5), txBytesPerS: Math.round(dbg.outBytes / 5),
      msgIn: dbg.msgIn, msgOut: dbg.msgOut,
      interestMsAvg: dbg.interestRuns ? +(dbg.interestMs / dbg.interestRuns).toFixed(3) : 0,
      loopLagMaxMs: +dbg.lagMax.toFixed(1),
      rssMB: +(mem.rss / 1048576).toFixed(1), heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1),
    });
    Object.assign(dbg, { inBytes: 0, outBytes: 0, msgIn: {}, msgOut: {}, interestMs: 0, interestRuns: 0, lagMax: 0 });
  }, 5000);
}


const dirtyP = new Set();
const dirtyV = new Set();
const vehicles = new Map();
const zones = new Set();
let nextV = 1;
const players = new Map();
let nextId = 1;

// ---- veicoli (altezze relative al terreno, in dm)
function addVeh(type, color, zlng, zlat, east, north, h) {
  const id = nextV++;
  const lng = qll(zlng + east / (M * Math.cos(zlat * Math.PI / 180)));
  const lat = qll(zlat + north / M);
  const v = {
    id, type, color, driver: 0, pass: [], h: qh(h), v: 0,
    alt: 0, altM: 0, vz: 0, floor: 0, pitch: 0, roll: 0, steer: 0, cable: 0, hookKey: 0, hookedBy: 0,
    lng, lat, idle: Date.now(),
    home: { lng, lat, h: qh(h), alt: 0, floor: 0 },
  };
  vehicles.set(id, v);
  return v;
}
const occ = (v) => (v.driver ? 1 : 0) + v.pass.length;

function onZone(b) {
  const n = b[1], lng = b.readInt32LE(2), lat = b.readInt32LE(6);
  if (n < 1 || n > 3 || Math.abs(lat) > 900000000 || Math.abs(lng) > 1800000000) return;
  const key = n + ':' + lng + ':' + lat;
  if (zones.has(key)) return;
  zones.add(key);
  dlog('zone', { n, lng, lat });
  for (const [type, color, e, nn, h] of ZONE_VEHS) {
    dirtyV.add(addVeh(type, color, lng / 1e7, lat / 1e7, e, nn, h));
  }
  broadcast(encVehInfo());
}

// ---- codifica
function encHello(p) {
  const b = Buffer.allocUnsafe(8); b[0] = S.HELLO; b.writeUInt32LE(p.id, 1);
  const [r, g, bl] = rgb(p.color); b[5] = r; b[6] = g; b[7] = bl; return b;
}
function encVehInfo() {
  const list = [...vehicles.values()];
  const b = Buffer.allocUnsafe(5 + list.length * 8); b[0] = S.VEHS; b.writeUInt32LE(list.length, 1);
  let o = 5;
  for (const v of list) {
    b.writeUInt32LE(v.id, o); b[o + 4] = TYPE_ID[v.type];
    const [r, g, bl] = rgb(v.color); b[o + 5] = r; b[o + 6] = g; b[o + 7] = bl; o += 8;
  }
  return b;
}
function encPlayerAdd(list) {
  const b = Buffer.allocUnsafe(5 + list.length * 7); b[0] = S.PADD; b.writeUInt32LE(list.length, 1);
  let o = 5;
  for (const p of list) {
    b.writeUInt32LE(p.id, o);
    const [r, g, bl] = rgb(p.color); b[o + 4] = r; b[o + 5] = g; b[o + 6] = bl; o += 7;
  }
  return b;
}
function encPlayerDel(id) { const b = Buffer.allocUnsafe(5); b[0] = S.PDEL; b.writeUInt32LE(id, 1); return b; }
function encDelta(ps, vs) {
  const b = Buffer.allocUnsafe(9 + ps.length * 23 + vs.length * 32);
  b[0] = S.DELTA; b.writeUInt32LE(ps.length, 1); b.writeUInt32LE(vs.length, 5);
  let o = 9;
  for (const p of ps) {
    b.writeUInt32LE(p.id, o); b.writeInt32LE(p.lng, o + 4); b.writeInt32LE(p.lat, o + 8);
    b.writeUInt16LE(p.h, o + 12); b.writeInt16LE(p.v, o + 14); b.writeUInt32LE(p.vid ?? 0, o + 16);
    b.writeUInt16LE(u16(p.alt ?? 0), o + 20); b.writeUInt8(p.para ? 1 : 0, o + 22); o += 23;
  }
  for (const v of vs) {
    b.writeUInt32LE(v.id, o); b.writeInt32LE(v.lng, o + 4); b.writeInt32LE(v.lat, o + 8);
    b.writeUInt16LE(v.h, o + 12); b.writeInt16LE(v.v, o + 14); b.writeUInt16LE(u16(v.alt), o + 16);
    b.writeInt8(v.pitch, o + 18); b.writeInt8(v.roll, o + 19); b.writeInt8(v.steer, o + 20);
    b.writeUInt32LE(v.driver, o + 21); b.writeUInt8(occ(v), o + 25);
    b.writeUInt16LE(u16(v.cable), o + 26); b.writeUInt32LE(v.hookKey, o + 28); o += 32;
  }
  return b;
}
function encChat(id, text) {
  const t = Buffer.from(text, 'utf8');
  const b = Buffer.allocUnsafe(5 + t.length); b[0] = S.CHAT; b.writeUInt32LE(id, 1); t.copy(b, 5); return b;
}
const broadcast = (buf) => { for (const c of wss.clients) if (c.readyState === 1) sendCounted(c, buf); };

// ---- interesse: ogni giocatore riceve solo ciò che sta entro INTEREST_M
const inRange = (lng, lat, cx, cy, kx) => {
  const dx = (lng - cx) / 1e7 * kx, dy = (lat - cy) / 1e7 * M;
  return dx * dx + dy * dy <= INTEREST_M * INTEREST_M;
};
setInterval(() => {
  const _t0 = DEBUG ? process.hrtime.bigint() : 0n;
  const changedP = new Set(dirtyP), changedV = new Set(dirtyV);
  dirtyP.clear(); dirtyV.clear();
  for (const c of wss.clients) {
    if (c.readyState !== 1 || !c.me) continue;
    const me = c.me;
    const kx = M * Math.cos(me.lat / 1e7 * Math.PI / 180);
    const sv = [], sp = [];
    for (const v of vehicles.values()) {
      const ok = inRange(v.lng, v.lat, me.lng, me.lat, kx);
      if (ok && (changedV.has(v) || !c.seenV.has(v.id))) sv.push(v);
      if (ok) c.seenV.add(v.id); else c.seenV.delete(v.id);
    }
    for (const q of players.values()) {
      if (!q.announced || q === me) continue;
      const ok = inRange(q.lng, q.lat, me.lng, me.lat, kx);
      if (ok && (changedP.has(q) || !c.seenP.has(q.id))) sp.push(q);
      if (ok) c.seenP.add(q.id); else c.seenP.delete(q.id);
    }
    if (sv.length || sp.length) sendCounted(c, encDelta(sp, sv));
  }
  if (DEBUG) { dbg.interestMs += Number(process.hrtime.bigint() - _t0) / 1e6; dbg.interestRuns++; }
}, 100);

// ---- veicoli senza guida: cadono con la fisica fino alla floor (terreno o tetto) e ci restano
setInterval(() => {
  const dt = 0.1;
  for (const v of vehicles.values()) {
    if (v.hookedBy) continue;                              // appeso al cavo: lo muove l'elicottero
    if (occ(v) > 0) { v.altM = v.alt / 10; v.vz = 0; continue; }
    let moved = false;
    const floorM = v.floor / 10;
    if (v.altM < floorM) { v.altM = floorM; v.alt = Math.round(v.altM * 10); v.vz = 0; moved = true; }   // se il cavo l'ha portato sotto il tetto, lo riporta sopra
    if (v.altM > floorM) {
      const ph = PHYS[v.type] || PHYS.heli;
      const k = 0.5 * RHO * ph.cdA / ph.m;
      v.vz = (v.vz || 0) + (-G - k * v.vz * Math.abs(v.vz)) * dt;
      v.altM = Math.max(floorM, v.altM + v.vz * dt);
      if (v.altM <= floorM) v.vz = 0;
      v.alt = Math.round(v.altM * 10);
      moved = true;
    }
    if (v.v > 0) {
      const d = (v.v / 100) * dt, hr = v.h / 65536 * TAU;
      v.lng = Math.round(v.lng + Math.sin(hr) * d / (M * Math.cos(v.lat / 1e7 * Math.PI / 180)) * 1e7);
      v.lat = Math.round(v.lat + Math.cos(hr) * d / M * 1e7);
      v.v = Math.round(v.v * 0.8);
      if (v.v < 50) v.v = 0;
      moved = true;
    }
    if (moved) dirtyV.add(v);
  }
}, 100);

// ---- oggetti agganciati: seguono la punta del cavo
setInterval(() => {
  for (const h of vehicles.values()) {
    if (!h.hookKey) continue;
    const isP = h.hookKey % 2 === 1, id = isP ? (h.hookKey - 1) / 2 : h.hookKey / 2;
    const t = tipPos(h);
    if (isP) {
      const q = players.get(id);
      if (!q) { h.hookKey = 0; dirtyV.add(h); continue; }
      q.lng = t.lng; q.lat = t.lat; q.alt = t.alt; q.h = h.h; q.v = 0;
      dirtyP.add(q);
    } else {
      const v = vehicles.get(id);
      if (!v) { h.hookKey = 0; dirtyV.add(h); continue; }
      v.lng = t.lng; v.lat = t.lat; v.h = h.h; v.v = 0;
      v.alt = t.alt; v.altM = t.alt / 10; v.vz = 0;
      dirtyV.add(v);
    }
  }
}, 100);

// ---- ritorno dei veicoli abbandonati: vuoti da 5 minuti e lontani dal punto → ricompaiono nel punto
setInterval(() => {
  const now = Date.now();
  for (const v of vehicles.values()) {
    if (occ(v) > 0 || v.hookedBy) continue;
    if (!v.idle) v.idle = now;
    if (now - v.idle < IDLE_MS) continue;
    const dx = (v.lng - v.home.lng) / 1e7 * M * Math.cos(v.home.lat / 1e7 * Math.PI / 180);
    const dy = (v.lat - v.home.lat) / 1e7 * M;
    if (Math.hypot(dx, dy) <= IDLE_FAR_M) continue;
    dlog('respawn', { vid: v.id, type: v.type });
    Object.assign(v, { lng: v.home.lng, lat: v.home.lat, h: v.home.h, v: 0, alt: v.home.alt, floor: v.home.floor, altM: v.home.alt / 10, vz: 0, pitch: 0, roll: 0, steer: 0 });
    v.idle = now;
    dirtyV.add(v);
  }
}, 10000);

// ---- verricello: aggancio e sgancio
const encHookState = (on, id) => { const b = Buffer.allocUnsafe(6); b[0] = S.HOOK_STATE; b[1] = on; b.writeUInt32LE(id, 2); return b; };
const youHooked = (heliId) => { const b = Buffer.allocUnsafe(5); b[0] = S.YOU_HOOKED; b.writeUInt32LE(heliId, 1); return b; };

function unhook(h, floorDm) {
  if (!h.hookKey) return;
  const isP = h.hookKey % 2 === 1, id = isP ? (h.hookKey - 1) / 2 : h.hookKey / 2;
  if (isP) {
    const q = players.get(id);
    if (q) { q.hookedBy = 0; if (q.ws.readyState === 1) q.ws.send(Buffer.from([S.YOU_RELEASED])); }
  } else {
    const t = vehicles.get(id);
    if (t) {
      t.hookedBy = 0; t.idle = Date.now();
      if (floorDm != null) t.floor = u16(floorDm);     // quota del tetto sotto il punto di rilascio
      dirtyV.add(t);
    }
  }
  h.hookKey = 0;
  dirtyV.add(h);
  const d = h.driver ? players.get(h.driver) : null;
  if (d && d.ws.readyState === 1) d.ws.send(encHookState(0, 0));
}
// punta del cavo: sotto il suolo il cavo si adagia in orizzontale nella direzione dell'elicottero
function tipPos(h) {
  const tipAlt = Math.max(0, h.alt - h.cable);
  const d = Math.max(0, h.cable - h.alt) / 10;             // metri di cavo steso a terra
  const hr = h.h / 65536 * TAU, latR = h.lat / 1e7 * Math.PI / 180;
  return {
    lng: Math.round(h.lng + Math.sin(hr) * d / (M * Math.cos(latR)) * 1e7),
    lat: Math.round(h.lat + Math.cos(hr) * d / M * 1e7),
    alt: tipAlt,
  };
}
function inHookReach(h, lng, lat, altDm) {
  const t = tipPos(h);
  const dx = (lng - t.lng) / 1e7 * M * Math.cos(t.lat / 1e7 * Math.PI / 180), dy = (lat - t.lat) / 1e7 * M;
  return Math.hypot(dx, dy) <= HOOK_REACH_M && Math.abs(t.alt - altDm) <= HOOK_ALT_DM;
}
function onHook(p, b) {
  dlog('hookReq', { pid: p.id, kind: b[1], id: b.readUInt32LE(2) });
  const h = p.vid != null ? vehicles.get(p.vid) : null;
  if (!h || h.driver !== p.id || h.type !== 'heli') return;
  const kind = b[1], id = b.readUInt32LE(2);
  if (kind === 2) { unhook(h, b.readUInt32LE(2)); return; }   // rilascio: il campo id porta la quota del tetto (dm)
  if (h.hookKey) { unhook(h); return; }
  if (kind === 0) {
    const t = vehicles.get(id);
    if (!t || t === h || occ(t) > 0 || t.hookedBy || !inHookReach(h, t.lng, t.lat, t.alt)) return;
    h.hookKey = t.id * 2; t.hookedBy = h.id; t.v = 0;
  } else if (kind === 1) {
    const q = players.get(id);
    if (!q || !q.announced || q.vid != null || q.hookedBy || !inHookReach(h, q.lng, q.lat, q.alt)) return;
    h.hookKey = q.id * 2 + 1; q.hookedBy = h.id;
    if (q.ws.readyState === 1) q.ws.send(youHooked(h.id));
  } else return;
  dirtyV.add(h);
  p.ws.send(encHookState(1, id));
}

// ---- logica giocatori
function setFields(o, s, keys) {
  let changed = false;
  for (const k of keys) if (o[k] !== s[k]) { o[k] = s[k]; changed = true; }
  return changed;
}
const PKEYS = ['lng', 'lat', 'h', 'v', 'alt', 'para'];
const VKEYS = ['lng', 'lat', 'h', 'v', 'alt', 'floor', 'pitch', 'roll', 'steer'];

function release(p) {
  if (p.vid != null) dlog('exit', { pid: p.id, vid: p.vid });
  if (p.hookedBy) { const h = vehicles.get(p.hookedBy); if (h) unhook(h); p.hookedBy = 0; }
  if (p.vid == null) return;
  const v = vehicles.get(p.vid);
  if (v) {
    if (v.driver === p.id) {
      unhook(v);
      const next = v.pass.shift() || 0;
      v.driver = next;
      if (!next) v.v = 0;
      const q = next ? players.get(next) : null;
      if (q && q.ws.readyState === 1) { const b = Buffer.allocUnsafe(5); b[0] = S.PROMOTE; b.writeUInt32LE(v.id, 1); q.ws.send(b); }
    } else v.pass = v.pass.filter((x) => x !== p.id);
    v.idle = occ(v) ? 0 : Date.now();
    dirtyV.add(v);
  }
  p.vid = null;
  if (p.announced) dirtyP.add(p);
}
function onPos(p, b) {
  if (b.length < 23) return;
  if (p.hookedBy) return;                      // agganciato al cavo: la posizione la decide l'elicottero
  const s = {
    lng: b.readInt32LE(2), lat: b.readInt32LE(6), h: b.readUInt16LE(10), v: b.readInt16LE(12),
    alt: b.readUInt16LE(14), floor: b.readUInt16LE(16),
    pitch: b.readInt8(18), roll: b.readInt8(19), steer: b.readInt8(20),
    para: (b[1] >> 1) & 1,
  };
  if (Math.abs(s.lat) > 900000000 || Math.abs(s.lng) > 1800000000) return;
  const veh = (b[1] & 1) && p.vid != null ? vehicles.get(p.vid) : null;
  if (veh && veh.driver === p.id) {
    if (setFields(veh, s, VKEYS)) dirtyV.add(veh);
    const cab = Math.max(veh.hookKey ? WINCH_MIN_DM : 0, Math.min(CABLE_MAX_DM, b.readUInt16LE(21)));
    if (cab !== veh.cable) { veh.cable = cab; dirtyV.add(veh); }
    setFields(p, s, PKEYS);
  } else if (setFields(p, s, PKEYS) && p.announced) dirtyP.add(p);
  if (!p.announced) { p.announced = true; dirtyP.add(p); broadcast(encPlayerAdd([p])); }
}
function onEnter(p, ws, vid) {
  const v = vehicles.get(vid);
  if (v && p.vid == null && p.announced && !v.hookedBy && !p.hookedBy && occ(v) < CAP[v.type]) {
    let role = 0;
    if (v.driver === 0) v.driver = p.id; else { v.pass.push(p.id); role = 1; }
    v.idle = 0;
    p.vid = v.id; dirtyV.add(v); dirtyP.add(p);
    dlog('enter', { pid: p.id, vid: v.id, role });
    const b = Buffer.allocUnsafe(6); b[0] = S.ENTER_OK; b.writeUInt32LE(v.id, 1); b[5] = role; ws.send(b);
  } else { dlog('enterFail', { pid: p.id, vid }); ws.send(Buffer.from([S.ENTER_FAIL])); }
}
function cleanChat(raw) {
  const t = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(t).slice(0, CHAT_MAX).join('');
}
function onChat(p, b) {
  const now = Date.now();
  if (now - p.lastChat < CHAT_GAP_MS) return;
  const text = cleanChat(b.toString('utf8', 1));
  if (!text) return;
  p.lastChat = now;
  broadcast(encChat(p.id, text));
}

wss.on('connection', (ws) => {
  const id = nextId++;
  const p = { id, color: COLORS[id % COLORS.length], announced: false, lng: 0, lat: 0, h: 0, v: 0, alt: 0, para: 0, hookedBy: 0, vid: null, lastChat: 0, ws };
  players.set(id, p);
  ws.me = p; ws.seenV = new Set(); ws.seenP = new Set();

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  dlog('connect', { pid: id });
  ws.send(encHello(p));
  ws.send(encVehInfo());
  const known = [...players.values()].filter((q) => q.announced);
  if (known.length) ws.send(encPlayerAdd(known));

  ws.on('message', (raw, isBinary) => {
    if (isBinary === false) return;
    const b = Array.isArray(raw) ? Buffer.concat(raw) : raw;
    if (!Buffer.isBuffer(b) || b.length < 1) return;
    if (DEBUG) { dbg.inBytes += b.length; dbg.msgIn[b[0]] = (dbg.msgIn[b[0]] || 0) + 1; }
    switch (b[0]) {
      case C.POS: onPos(p, b); break;
      case C.ENTER: if (b.length >= 5) onEnter(p, ws, b.readUInt32LE(1)); break;
      case C.EXIT: release(p); break;
      case C.CHAT: onChat(p, b); break;
      case C.ZONE: if (b.length >= 10) onZone(b); break;
      case C.HOOK: if (b.length >= 6) onHook(p, b); break;
    }
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    dlog('disconnect', { pid: id, vid: p.vid });
    release(p);
    dirtyP.delete(p);
    players.delete(id);
    if (p.announced) broadcast(encPlayerDel(id));
  });
});

setInterval(() => {
  for (const c of wss.clients) {
    if (!c.isAlive) { c.terminate(); continue; }
    c.isAlive = false; c.ping();
  }
}, 15000);

server.listen(PORT, () => {
  console.log(`Real Life su http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`Rete di casa:   http://${a.address}:${PORT}`);
  if (process.argv.includes('-internet')) startTunnel();
});

async function startTunnel() {
  let lib;
  try { lib = require('cloudflared'); }
  catch { console.error('Manca il pacchetto del tunnel: esegui  npm install cloudflared  e riavvia.'); return; }
  try {
    await lib.install(lib.bin, {});
    const t = lib.Tunnel.quick(`http://127.0.0.1:${PORT}`);
    t.on('url', (url) => {
      if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(url) || url.includes('//api.')) return;
      console.log(`\nInternet:       ${url}\n(copia e condividi questo link con     i tuoi amici; da telefono usa questo, non l'IP di casa)\n`);
    });
    t.on('exit', (code) => console.log(`Tunnel Cloudflare chiuso (codice ${code})`));
    t.on('error', (err) => console.error('Errore tunnel:', (err && err.message) || err));
    process.on('exit', () => t.stop());
    process.on('SIGINT', () => process.exit());
  } catch (err) {
    console.error('Impossibile avviare il tunnel:', (err && err.message) || err);
  }
}

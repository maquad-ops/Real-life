// Real Life v0.3 – MapLibre 3D + layer three.js (modelli animati) + veicoli guidabili + multiplayer
// Rete: protocollo binario quantizzato a delta (vedi server.js). Tutta la grafica e la fisica restano lato client.
import * as THREE from 'three';

const SPOTS = {
  '1': { c: [9.09757154,45.32516665] },   // Binasco
  '2': { c: [12.457294795,41.902473485] },      // Roma
  '3': { c: [2.29728007, 48.85705786] },   // Parigi
};
const M = 111320, rad = Math.PI / 180, TAU = Math.PI * 2;

// ======== DEBUG: log per il server (apri il gioco con ?debug; il server va avviato con -debug) ========
const DBG = new URLSearchParams(location.search).has('debug') || localStorage.getItem('reallife.debug') === '1';
const dbg = { frames: [], renderMs: [], renderCalls: [], lastT: 0, bytesIn: 0, bytesOut: 0, msgIn: {}, createdEnts: 0, disposedEnts: 0 };
let dbgBuf = [];
function dlog(type, data) { if (DBG && dbgBuf.length < 2000) dbgBuf.push(JSON.stringify({ t: Date.now(), type, ...data })); }
function dbgFlush() {
  if (!DBG || !dbgBuf.length) return;
  const body = dbgBuf.join('\n'); dbgBuf = [];
  fetch('/__debug', { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'text/plain' } }).catch(() => {});
}
function dbgStats() {
  const avg = (a) => a.length ? +(a.reduce((s, x) => s + x, 0) / a.length).toFixed(2) : 0;
  const max = (a) => a.length ? +Math.max(...a).toFixed(2) : 0;
  const mem = threeLayer.renderer ? threeLayer.renderer.info.memory : {};
  const js = performance.memory ? { jsHeapMB: +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) } : {};
  let visible = 0; for (const e of ents) if (!e.hidden) visible++;
  dlog('perf', {
    fps: +(dbg.frames.length / 5).toFixed(1), frameMsAvg: avg(dbg.frames), frameMsMax: max(dbg.frames),
    renderMsAvg: avg(dbg.renderMs), renderMsMax: max(dbg.renderMs),
    drawCallsAvg: avg(dbg.renderCalls), drawCallsMax: max(dbg.renderCalls),
    geometries: mem.geometries, textures: mem.textures,
    ents: ents.size, entsVisible: visible, others: others.size, vehs: vehs.size,
    entCreated: dbg.createdEnts, entDisposed: dbg.disposedEnts,
    bytesInPerS: Math.round(dbg.bytesIn / 5), bytesOutPerS: Math.round(dbg.bytesOut / 5),
    msgIn: dbg.msgIn,
    zoom: mapReady ? +map.getZoom().toFixed(2) : null, pitch: mapReady ? +map.getPitch().toFixed(1) : null,
    mapLayers: mapReady ? map.getStyle().layers.length : 0,
    terrain: terrainOn, solid: CT.solid, ...js,
  });
  Object.assign(dbg, { frames: [], renderMs: [], renderCalls: [], bytesIn: 0, bytesOut: 0, msgIn: {}, createdEnts: 0, disposedEnts: 0 });
}


// ======== PARAMETRI (modificali liberamente) ========
const PERSON_SCALE = 2, CAR_SCALE = 1.25, AIR_SCALE = 1.5;   // scala visiva dei modelli
const ENTER_DIST = 14;                                        // metri per salire su un veicolo
const SPEED = {                                               // m/s  (x3.6 = km/h)
  walk: 9, run: 18, walkAcc: 45,                              // omino: 32 km/h camminando, 65 km/h di sprint
  car:   { max: 45, acc: 14, off: 0.5, turn: 1.7 },           // 162 km/h
  plane: { max: 90, rev: 12, acc: 18, stall: 28, climb: 16, turn: 0.9 },// 324 km/h, decollo > 100 km/h
  heli:  { max: 50, acc: 22, climb: 12, turn: 1.5 },          // 180 km/h
};

const CAP = { car: 4, plane: 2, heli: 6 };   // posti per veicolo, guidatore incluso
const LOOK_SENS = 0.12;                                       // gradi di rotazione per pixel di movimento del mouse

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

const me = { id: null, color: '#e63946', lng: SPOTS['1'].c[0], lat: SPOTS['1'].c[1], h: 0, v: 0, alt: 0, vid: null };
const others = new Map();   // altri giocatori
const vehs = new Map();     // veicoli (stato dal server; quello guidato è simulato in locale)
const ents = new Set();     // entità renderizzate con three.js
const camOpt = { center: [0, 0], bearing: 0, pitch: 0, zoom: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 }, elevation: 0 };
let camBearing = 0, camZoom = 19, camZ = 19, camP = 78;
let centerFree = false;           // il centro camera può stare in quota (veicoli volanti)
let lookYaw = 0, lookPitch = 0;   // rotazione della visuale col mouse, in gradi, rispetto alla camera che segue il personaggio

// ======== IMPOSTAZIONI (salvate nel browser) ========
const ACTIONS = [
  { id: 'forward',  label: 'Avanti / gas',                      def: ['KeyW', 'ArrowUp'] },
  { id: 'back',     label: 'Indietro / freno',                  def: ['KeyS', 'ArrowDown'] },
  { id: 'left',     label: 'Sinistra',                          def: ['KeyA', 'ArrowLeft'] },
  { id: 'right',    label: 'Destra',                            def: ['KeyD', 'ArrowRight'] },
  { id: 'sprint',   label: 'Sprint (a piedi)',                  def: ['ShiftLeft', 'ShiftRight'] },
  { id: 'up',       label: 'Sali di quota (aereo, elicottero)', def: ['Space', ''] },
  { id: 'down',     label: 'Scendi di quota',                   def: ['KeyC', ''] },
  { id: 'interact', label: 'Sali / scendi dal veicolo',         def: ['KeyF', ''] },
  { id: 'chat',     label: 'Apri / chiudi chat',                def: ['F1', ''] },
  { id: 'chatType', label: 'Scrivi in chat (chat aperta)',      def: ['Enter', 'NumpadEnter'] },
  { id: 'winchDown', label: 'Verricello: scendi cavo', def: ['KeyZ', ''] },
  { id: 'winchUp', label: 'Verricello: sali cavo', def: ['KeyQ', ''] },
  { id: 'hook', label: 'Aggancia / sgancia (verricello)', def: ['KeyX', ''] },
  { id: 'zoomIn',   label: 'Zoom avanti',                       def: ['Equal', 'NumpadAdd'] },
  { id: 'zoomOut',  label: 'Zoom indietro',                     def: ['Minus', 'NumpadSubtract'] },
  { id: 'tp1',      label: 'Teletrasporto: punto 1',             def: ['Digit1', 'Numpad1'] },
  { id: 'tp2',      label: 'Teletrasporto: punto 2',          def: ['Digit2', 'Numpad2'] },
  { id: 'tp3',      label: 'Teletrasporto: punto 3',               def: ['Digit3', 'Numpad3'] },
];
const PRESETS = {
  alta:  { terrain: true,  hillshade: true,  shadows: true,  anim: true,  pixelRatio: 0,    fpsCap: 0,  drawDist: 0,    labelPlaces: true,  labelPois: true,  labelRoads: true,  buildings3d: true   },
  media: { terrain: true,  hillshade: false, shadows: true,  anim: true,  pixelRatio: 1,    fpsCap: 60, drawDist: 1000, labelPlaces: true,  labelPois: false, labelRoads: true,  buildings3d: true   },
  bassa: { terrain: false, hillshade: false, shadows: false, anim: false, pixelRatio: 0.75, fpsCap: 30, drawDist: 300,  labelPlaces: false, labelPois: false, labelRoads: false, buildings3d: false  },
};
const VIDEO_OPTS = [
  { id: 'terrain',    label: 'Rilievo 3D del terreno',                      type: 'bool' },
  { id: 'hillshade',  label: 'Ombreggiatura dei rilievi',                   type: 'bool' },
  { id: 'buildings3d', label: 'Edifici in 3D',                               type: 'bool' },
  { id: 'labelPlaces', label: 'Nomi di luoghi (città, laghi, monti)',        type: 'bool' },
  { id: 'labelPois',   label: 'Attività e punti d\'interesse',               type: 'bool' },
  { id: 'labelRoads',  label: 'Nomi e numeri delle strade',                  type: 'bool' },
  { id: 'shadows',    label: 'Ombre sotto i modelli',                       type: 'bool' },
  { id: 'anim',       label: 'Animazioni degli altri (arti, ruote, eliche)', type: 'bool' },
  { id: 'pixelRatio', label: 'Risoluzione', type: 'select', options: [[0, 'Nativa'], [1, 'Standard (1×)'], [0.75, 'Ridotta (0,75×)'], [0.5, 'Bassa (0,5×)']] },
  { id: 'fpsCap',     label: 'Limite FPS',  type: 'select', options: [[0, 'Nessuno'], [60, '60'], [30, '30']] },
  { id: 'drawDist',   label: 'Distanza a cui si vedono gli altri', type: 'select', options: [[0, 'Illimitata'], [1000, '1000 m'], [300, '300 m'], [150, '150 m']] },
];
const LS_KEY = 'reallife.settings.v1';
const saved = (() => { try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch { return {}; } })();
const bind = {};
for (const a of ACTIONS) {
  const s = saved.bind && saved.bind[a.id];
  bind[a.id] = Array.isArray(s) && s.length === 2 ? [String(s[0] || ''), String(s[1] || '')] : [...a.def];
}
const V = { ...PRESETS.alta, terrain: false, hillshade: false, labelRoads: false, shadows: false, fpsCap: 30, ...(saved.video || {}) };
const IS_COARSE = matchMedia('(pointer: coarse)').matches;      // telefono / tablet
const CT = { solid: true, touchUI: 'auto', tilt: false, tiltRange: 35, tiltAir: true, tiltInvert: false, pad: true, ...(saved.ctl || {}) };
const spots = {};   // coordinate [lng, lat] dei punti di teletrasporto (modificabili nella scheda Gioco)
for (const n of Object.keys(SPOTS)) { const s = saved.spots && saved.spots[n]; spots[n] = Array.isArray(s) && s.length === 2 ? s.map(Number) : [...SPOTS[n].c]; }
function saveSettings() { try { localStorage.setItem(LS_KEY, JSON.stringify({ bind, video: V, ctl: CT, spots })); } catch { /* storage non disponibile */ } }

let mapReady = false, terrainOn = null, errNote = '';
// errori JavaScript e mappa lenta/non raggiungibile: li mostro nel riquadro in alto a destra invece di restare muti
addEventListener('error', e => { dlog('jsError', { msg: e.message, file: e.filename, line: e.lineno }); errNote = e.message || 'errore'; const s = document.getElementById('stat'); if (s) s.textContent = '⚠ ' + errNote; });
addEventListener('unhandledrejection', e => { errNote = String((e.reason && e.reason.message) || e.reason); const s = document.getElementById('stat'); if (s) s.textContent = '⚠ ' + errNote; });
setTimeout(() => { if (!mapReady && !errNote) errNote = 'la mappa non si carica: controlla la rete (tiles.openfreemap.org, s3.amazonaws.com) e la console F12'; }, 8000);
// gruppo di interruttore per ogni "source-layer" dei simboli; quelli non elencati seguono "luoghi"
const LABEL_GROUP = { poi: 'labelPois', transportation_name: 'labelRoads', housenumber: 'labelRoads' };
function applyMapDetail() {
  for (const l of map.getStyle().layers) {
    let on;
    if (l.type === 'fill-extrusion') on = V.buildings3d;
    else if (l.type === 'symbol') on = V[LABEL_GROUP[l['source-layer']] || 'labelPlaces'];
    else continue;
    map.setLayoutProperty(l.id, 'visibility', on ? 'visible' : 'none');
  }
}
function applyVideo() {
  if (!mapReady) return;
  if (terrainOn !== V.terrain) {
    terrainOn = V.terrain;
    map.setTerrain(V.terrain ? { source: 'dem', exaggeration: 1 } : null);   // 1 = quote reali, così i modelli combaciano col terreno
  }
  if (map.getLayer('hillshade')) map.setLayoutProperty('hillshade', 'visibility', V.hillshade ? 'visible' : 'none');
  if (typeof map.setPixelRatio === 'function') map.setPixelRatio(V.pixelRatio || window.devicePixelRatio || 1);
  applyMapDetail();
}

// ======== MAPPA ========
const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/liberty',
  center: [me.lng, me.lat], zoom: camZoom, pitch: 78, maxPitch: 85,
  interactive: false, antialias: false,
});

map.on('load', () => {
  const tiles = ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'];
  map.addSource('dem', { type: 'raster-dem', tiles, encoding: 'terrarium', tileSize: 256, maxzoom: 15 });
  map.addSource('dem-hs', { type: 'raster-dem', tiles, encoding: 'terrarium', tileSize: 256, maxzoom: 15 });
  const firstSymbol = map.getStyle().layers.find(l => l.type === 'symbol')?.id;
  map.addLayer({ id: 'hillshade', type: 'hillshade', source: 'dem-hs',
    paint: { 'hillshade-exaggeration': 0.6, 'hillshade-shadow-color': '#3b3b4f' } }, firstSymbol);
  mapReady = true;
  try { applyVideo(); } catch (err) { console.error('Impostazioni video:', err); }   // terreno, ombreggiatura, risoluzione
  try {   // cielo azzurro sfumato verso l'orizzonte (al posto del nero sopra l'orizzonte)
    if (typeof map.setSky === 'function') map.setSky({
      'sky-color': '#4f9be0', 'horizon-color': '#d3eaf8', 'fog-color': '#e4f1fa',
      'sky-horizon-blend': 0.65, 'horizon-fog-blend': 0.5, 'fog-ground-blend': 0.2 });
  } catch (err) { console.error('Cielo:', err); }
  try {   // il centro della camera non è più "incollato" al terreno: lo si sposta in quota insieme al veicolo
    if (typeof map.setCenterClampedToGround === 'function') { map.setCenterClampedToGround(false); centerFree = true; }
  } catch (err) { console.error('Centro camera:', err); }
  map.addLayer(threeLayer);
  requestAnimationFrame(tick);
});

// ======== MODELLI 3D (three.js, sistema locale: x=est, y=nord, z=su) ========
const MATS = {};
const mat = (c, o = {}) => (MATS[c + JSON.stringify(o)] ||= new THREE.MeshLambertMaterial({ color: c, ...o }));
const box = (w, l, h, c, x = 0, y = 0, z = 0, o) => {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, l, h), mat(c, o)); m.position.set(x, y, z); return m;
};
const ball = (r, c, x, y, z, sx = 1, sy = 1, sz = 1) => {
  const m = new THREE.Mesh(new THREE.SphereGeometry(r, 14, 10), mat(c)); m.position.set(x, y, z); m.scale.set(sx, sy, sz); return m;
};
const pivot = (x, y, z) => { const g = new THREE.Group(); g.position.set(x, y, z); return g; };
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

function wrap(shadowX, shadowY) {
  const root = new THREE.Group(); root.scale.set(1, -1, 1);       // y mercatore cresce verso sud
  const yaw = new THREE.Group(); root.add(yaw);
  const shadow = new THREE.Mesh(new THREE.CircleGeometry(1, 24), new THREE.MeshBasicMaterial({
    color: 0x000000, transparent: true, opacity: 0.35, depthWrite: false, polygonOffset: true,
    polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
  shadow.scale.set(shadowX, shadowY, 1); yaw.add(shadow);
  const tilt = new THREE.Group(); yaw.add(tilt);
  return { root, yaw, tilt, shadow };
}

function buildPerson(color) {
  const w = wrap(0.5 * PERSON_SCALE, 0.4 * PERSON_SCALE);
  const body = new THREE.Group(); body.scale.setScalar(PERSON_SCALE); w.tilt.add(body);
  const lean = new THREE.Group(); body.add(lean);
  const chute = new THREE.Group();                       // paracadute: visibile solo quando è aperto
  chute.add(ball(0.9, '#ff7b54', 0, 0, 2.6, 1.6, 1.6, 0.5));
  chute.visible = false; body.add(chute);
  lean.add(box(0.5, 0.26, 0.6, color, 0, 0, 1.2));
  lean.add(ball(0.14, '#f1c27d', 0, 0, 1.62));
  lean.add(box(0.3, 0.3, 0.08, '#3a2a1a', 0, -0.02, 1.74));
  const mkLimb = (x, z, len, thick, c, tip) => {
    const p = pivot(x, 0, z);
    p.add(box(thick, thick + 0.04, len, c, 0, 0, -len / 2));
    if (tip) p.add(box(thick + 0.02, thick + 0.14, 0.1, tip, 0, 0.04, -len));
    lean.add(p); return p;
  };
  const legL = mkLimb(-0.13, 0.9, 0.85, 0.18, '#2b2d42', '#111');
  const legR = mkLimb(0.13, 0.9, 0.85, 0.18, '#2b2d42', '#111');
  const armL = mkLimb(-0.33, 1.47, 0.6, 0.13, color);
  const armR = mkLimb(0.33, 1.47, 0.6, 0.13, color);
  let phase = 0;
  return { ...w, chute, update(st, dt, t) {
    const v = st.v || 0, sp = Math.abs(v);
    phase += clamp(v * 1.25, -22, 22) * dt;
    const amp = Math.min(1.0, 0.25 + sp * 0.06) * Math.min(1, sp / 1.5);
    legL.rotation.x = Math.sin(phase) * amp;  legR.rotation.x = -Math.sin(phase) * amp;
    armL.rotation.x = -Math.sin(phase) * amp * 0.9 + Math.sin(t * 1.6) * 0.04;
    armR.rotation.x = Math.sin(phase) * amp * 0.9 - Math.sin(t * 1.6) * 0.04;
    lean.position.z = Math.abs(Math.sin(phase)) * 0.05 * Math.min(1, sp / 3);
    lean.rotation.x = -Math.min(0.28, sp * 0.014);
    chute.visible = !!st.para;
  } };
}

function buildCar(color) {
  const w = wrap(1.2 * CAR_SCALE, 2.5 * CAR_SCALE);
  const g = new THREE.Group(); g.scale.setScalar(CAR_SCALE); w.tilt.add(g);
  g.add(box(1.9, 4.3, 0.6, color, 0, 0, 0.65));
  g.add(box(1.64, 2.2, 0.55, '#9ad1e6', 0, -0.25, 1.2));
  g.add(box(1.7, 1.9, 0.08, color, 0, -0.25, 1.5));
  const glow = { emissive: '#fff3b0' };
  g.add(box(0.4, 0.06, 0.18, '#fff7c2', -0.65, 2.15, 0.75, glow), box(0.4, 0.06, 0.18, '#fff7c2', 0.65, 2.15, 0.75, glow));
  g.add(box(0.4, 0.06, 0.16, '#c1121f', -0.65, -2.15, 0.8, { emissive: '#600' }), box(0.4, 0.06, 0.16, '#c1121f', 0.65, -2.15, 0.8, { emissive: '#600' }));
  const wheels = [];
  for (const [sx, sy, front] of [[-0.95, 1.35, 1], [0.95, 1.35, 1], [-0.95, -1.35, 0], [0.95, -1.35, 0]]) {
    const p = pivot(sx, sy, 0.38);
    const geo = new THREE.CylinderGeometry(0.38, 0.38, 0.28, 16); geo.rotateZ(Math.PI / 2);
    const m = new THREE.Mesh(geo, mat('#1a1a1a')); p.add(m); g.add(p);
    wheels.push({ p, m, front });
  }
  let spin = 0;
  return { ...w, update(st, dt) {
    spin -= (st.v || 0) * dt / 0.38;
    for (const wl of wheels) { wl.m.rotation.x = spin; if (wl.front) wl.p.rotation.z = -(st.steer || 0); }
  } };
}

function buildPlane(color) {
  const w = wrap(5.5 * AIR_SCALE, 3.4 * AIR_SCALE);
  const g = new THREE.Group(); g.scale.setScalar(AIR_SCALE); w.tilt.add(g);
  const fus = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.32, 5.2, 12), mat(color)); fus.position.set(0, 0, 0.9); g.add(fus);
  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.5, 1.1, 12), mat('#e63946')); nose.position.set(0, 3.15, 0.9); g.add(nose);
  g.add(ball(0.45, '#9ad1e6', 0, 0.7, 1.35, 0.9, 1.7, 0.8));
  g.add(box(11, 1.5, 0.14, color, 0, 0.3, 1.0), box(11, 0.4, 0.15, '#e63946', 0, -0.5, 1.0));
  g.add(box(4, 0.9, 0.1, color, 0, -2.4, 1.1), box(0.1, 1.1, 1.1, '#e63946', 0, -2.5, 1.65));
  for (const sx of [-0.9, 0.9]) {
    g.add(box(0.08, 0.08, 0.7, '#222', sx, 0.8, 0.6), ball(0.24, '#111', sx, 0.8, 0.28));
  }
  g.add(ball(0.14, '#111', 0, -2.4, 0.95));
  const prop = pivot(0, 3.75, 0.9);
  prop.add(box(0.14, 0.08, 2.4, '#222'), box(2.4, 0.08, 0.14, '#222'));
  g.add(prop);
  let ps = 0;
  return { ...w, update(st, dt) {
    ps += dt * (st.driver != null ? 30 + (st.v || 0) * 0.5 : 0);
    prop.rotation.y = ps;
  } };
}

function buildHeli(color) {
  const w = wrap(2.4 * AIR_SCALE, 4 * AIR_SCALE);
  const g = new THREE.Group(); g.scale.setScalar(AIR_SCALE); w.tilt.add(g);
  g.add(ball(1, color, 0, 0.2, 1.15, 0.9, 1.6, 0.85));
  g.add(ball(0.7, '#9ad1e6', 0, 1.1, 1.3, 0.75, 0.9, 0.7));
  g.add(box(0.3, 3.6, 0.3, color, 0, -3.0, 1.4), box(0.1, 0.7, 1.0, '#222', 0, -4.7, 1.8));
  for (const sx of [-0.8, 0.8]) g.add(box(0.1, 3.2, 0.1, '#222', sx, 0.2, 0.15), box(0.08, 0.08, 0.7, '#222', sx, 0.7, 0.5), box(0.08, 0.08, 0.7, '#222', sx, -0.5, 0.5));
  g.add(box(0.2, 0.2, 0.3, '#333', 0, 0.1, 2.15));
  const main = pivot(0, 0.1, 2.35);
  main.add(box(8.5, 0.25, 0.04, '#222'), box(0.25, 8.5, 0.04, '#222'));
  g.add(main);
  const tail = pivot(0.2, -4.7, 1.8);
  tail.add(box(0.04, 0.12, 1.5, '#222'));
  g.add(tail);
  const cab = new THREE.Group();                       // verricello: cavo nero con ventosa
  const cordV = box(0.07, 0.07, 1, '#111', 0, 0, -0.5);   // tratto verticale
  const cordH = box(0.07, 1, 0.07, '#111', 0, 0.5, 0);    // tratto steso a terra (lungo +y, avanti)
  const cup = ball(0.3, '#222', 0, 0, -0.2, 1, 1, 0.5);
  cab.add(cordV, cordH, cup); cab.visible = false; w.tilt.add(cab);
  // L = lunghezza del cavo, drop = altezza dell'elicottero sopra il suolo (metri)
  const setCable = (L, drop) => {
    const attachZ = -0.2;
    const vLen = Math.min(L, Math.max(0, drop - 0.2));     // parte che arriva a terra in verticale
    const hLen = L - vLen;                                  // parte adagiata a terra
    cab.visible = L > 0.05;
    cordV.visible = vLen > 0.01;
    cordV.scale.z = Math.max(vLen, 0.01); cordV.position.z = attachZ - vLen / 2;
    cordH.visible = hLen > 0.01;
    cordH.scale.y = Math.max(hLen, 0.01); cordH.position.set(0, hLen / 2, -drop + 0.035);
    if (hLen > 0.01) cup.position.set(0, hLen, -drop + 0.15);
    else cup.position.set(0, 0, attachZ - L);
  };
  let rs = 0, rate = 0;
  return { ...w, setCable, update(st, dt) {
    rate += ((st.driver != null ? 28 : 0) - rate) * Math.min(1, 1.5 * dt);
    rs += rate * dt; main.rotation.z = rs; tail.rotation.x = rs * 1.6;
  } };
}
const BUILD = { person: buildPerson, car: buildCar, plane: buildPlane, heli: buildHeli };

// ======== LAYER three.js dentro MapLibre ========
const _T = new THREE.Matrix4(), _S = new THREE.Matrix4(), _M = new THREE.Matrix4();
let genNow = 0;
const mercY = (lat) => 0.5 - 0.25 * Math.log((1 + Math.sin(lat * rad)) / (1 - Math.sin(lat * rad))) / Math.PI;
const threeLayer = {
  id: 'three-models', type: 'custom', renderingMode: '3d',
  onAdd(m, gl) {
    this.camera = new THREE.Camera();
    this.scene = new THREE.Scene();
    const hemi = new THREE.HemisphereLight(0xffffff, 0x667080, 1.7); hemi.position.set(0, 0, 1); this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xffffff, 2.6); sun.position.set(0.5, 0.6, 1); this.scene.add(sun);
    this.renderer = new THREE.WebGLRenderer({ canvas: m.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
  },
  render(gl, args) {
    const main = args.defaultProjectionData ? args.defaultProjectionData.mainMatrix
      : (args.modelViewProjectionMatrix || args);
    _M.fromArray(main);
    const r = this.renderer, cam = this.camera;
    r.resetState();
    r.setViewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    // origine unica (il giocatore); calcoli diretti, senza creare oggetti a ogni frame
    const ox = (me.lng + 180) / 360, oy = mercY(me.lat);
    const s = maplibregl.MercatorCoordinate.fromLngLat([me.lng, me.lat], 0).meterInMercatorCoordinateUnits();
    cam.projectionMatrix.copy(_M).multiply(_T.makeTranslation(ox, oy, 0)).multiply(_S.makeScale(s, s, s));
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
    for (const e of ents) {
      if (e.hidden || e.z == null) { e.model.root.visible = false; continue; }
      const st = e.st;
      e.model.root.position.set(((st.lng + 180) / 360 - ox) / s, (mercY(st.lat) - oy) / s, e.z + (st.alt || 0));
      e.model.root.visible = true;
    }
    const _t = DBG ? performance.now() : 0;
    r.render(this.scene, cam);
    if (DBG) { dbg.renderMs.push(performance.now() - _t); dbg.renderCalls.push(r.info.render.calls); }
  },
};

// ======== STATO DELL'INTERFACCIA ========
// 'game' = si gioca · 'menu' = menu Esc aperto · 'rebind' = attesa di un nuovo tasto · 'chat' = terminale aperto
let mode = 'game';
function setMode(m) { mode = m; keys.clear(); }

// ======== INPUT ========
const keys = new Set();
// sorgenti dei comandi virtuali (touch, controller, inclinazione): valori 0..1 per le stesse azioni della tastiera
const virt = { touch: {}, pad: {}, tilt: {} };
const act = (id) => {
  let m = bind[id].some(c => c && keys.has(c)) ? 1 : 0;
  if (mode === 'game') m = Math.max(m, virt.touch[id] || 0, virt.pad[id] || 0, virt.tilt[id] || 0);
  return m;
};
const isReserved = (e) => false;

addEventListener('keydown', e => {
  if (/^F\d+$/.test(e.code)) e.preventDefault();            // niente aiuto/ricerca del browser
  if (mode === 'rebind') { handleRebind(e); return; }
  if (mode === 'chat') return;           // il terminale gestisce da sé Invio/Esc
  if (e.code === 'Escape') {
    e.preventDefault(); if (e.repeat) return;
    if (mode === 'menu') { if (performance.now() - menuOpenedAt > 250) closeMenu(); }   // 250 ms: evita il doppio Esc (uscita dal puntatore + tasto)
    else openMenu();
    return;
  }
  if (mode !== 'game') return;
  const is = (id) => bind[id].includes(e.code);
  if (is('chat')) { e.preventDefault(); if (!e.repeat) (chatOpen ? closeChat() : openChat()); return; }
  if (chatOpen && is('chatType')) { e.preventDefault(); if (!e.repeat) startTyping(); return; }
  keys.add(e.code);
  if (!e.repeat && is('interact')) interact();
  if (!e.repeat && is('hook')) hookAction();
  if (!e.repeat) for (const n of ['1', '2', '3']) if (is('tp' + n)) teleport(n);
  if (is('zoomIn'))  camZoom = Math.min(21, camZoom + 0.25);
  if (is('zoomOut')) camZoom = Math.max(16, camZoom - 0.25);
  if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
});
addEventListener('keyup', e => keys.delete(e.code));
addEventListener('blur', () => keys.clear());

// ======== VISUALE COL MOUSE (puntatore bloccato: rotazione senza limiti di schermo) ========
const mapEl = $('map');
let lookIntentional = false;
function releaseLook() { if (document.pointerLockElement) { lookIntentional = true; document.exitPointerLock(); } }
let lookReturning = false;
mapEl.addEventListener('mousedown', () => {
  if (performance.now() - lastTouchAt < 800) return;     // clic emulato da un tocco: lo gestiscono i pointer events
  if (mode === 'menu' || mode === 'rebind') return;
  if (document.pointerLockElement) {  // secondo clic: esco e torno dietro al personaggio
    lookReturning = true; releaseLook(); return;
  }
  if (chatOpen) closeChat();                            // un clic sulla mappa chiude la chat
  lookReturning = false;
  if (mapEl.requestPointerLock) { try { const r = mapEl.requestPointerLock(); if (r && r.catch) r.catch(() => {}); } catch {} }
});
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement) return;
  if (lookIntentional) { lookIntentional = false; return; }
  // uscita non voluta dal blocco del puntatore (Esc): si apre il menu
  if (mode === 'game' && !document.hidden && document.hasFocus()) setTimeout(() => { if (mode === 'game') openMenu(); }, 0);
});
document.addEventListener('mousemove', e => {
  if (document.pointerLockElement !== mapEl || mode !== 'game') return;
  lookYaw = ((lookYaw + e.movementX * LOOK_SENS + 540) % 360) - 180;       // giro completo a 360°
  lookPitch = clamp(lookPitch - e.movementY * LOOK_SENS, -85, 85);          // su = guarda verso l'orizzonte, giù = guarda in basso
});


// ======== COMANDI TOUCH, INCLINAZIONE E CONTROLLER ========
// Tutte le sorgenti scrivono in virt.*: la fisica continua a leggere solo act('forward'), act('left'), ecc.
const touchOn = () => CT.touchUI === 'on' || (CT.touchUI === 'auto' && IS_COARSE);
const TOUCH_LOOK_SENS = 0.25;        // gradi per pixel di trascinamento
const PAD_LOOK = 120;                // gradi al secondo con la levetta destra al massimo
let lastTouchAt = 0;
const $tbAct = $('tb-act'), $tbUp = $('tb-up'), $tbDown = $('tb-down'), $tbSprint = $('tb-sprint'), $tbCalib = $('tb-calib');
const $joy = $('joy'), $joyKnob = $('joyknob');
let joyId = null;

function resetTouch() {
  const t = virt.touch; t.forward = t.back = t.left = t.right = t.up = t.down = 0;   // lo sprint a interruttore resta com'è
  joyId = null; $joy.classList.remove('active'); $joyKnob.style.transform = '';
  for (const b of document.querySelectorAll('#touch button.pressed')) b.classList.remove('pressed');
}
function applyControls() {
  const on = touchOn();
  document.body.classList.toggle('touch', on);
  $('tb-full').classList.toggle('hidden', !document.documentElement.requestFullscreen);
  document.querySelector('#menu .tabs button[data-tab="kb"]').style.display = on ? 'none' : '';
  if (on && $('tab-kb').classList.contains('on')) showTab('ctl');
  if (!on) resetTouch();
  refreshTiltUI();
}

// --- joystick
function joyMove(e) {
  const r = $joy.getBoundingClientRect(), R = r.width / 2, max = R - 8;
  let dx = e.clientX - (r.left + R), dy = e.clientY - (r.top + R);
  const d = Math.hypot(dx, dy), k = d > max ? max / d : 1;
  dx *= k; dy *= k;
  $joyKnob.style.transform = `translate(${dx}px, ${dy}px)`;
  const dead = 0.18, ax = ramp(dx / max, dead), ay = ramp(dy / max, dead);
  const t = virt.touch;
  t.forward = Math.max(0, -ay); t.back = Math.max(0, ay); t.left = Math.max(0, -ax); t.right = Math.max(0, ax);
}
const ramp = (v, dead) => Math.abs(v) < dead ? 0 : (Math.abs(v) - dead) / (1 - dead) * Math.sign(v);   // zona morta + rimappatura 0..1
$joy.addEventListener('pointerdown', e => {
  if (joyId !== null) return;
  e.preventDefault(); lastTouchAt = performance.now();
  joyId = e.pointerId; $joy.setPointerCapture(e.pointerId); $joy.classList.add('active'); joyMove(e);
});
$joy.addEventListener('pointermove', e => { if (e.pointerId === joyId) joyMove(e); });
const joyEnd = e => {
  if (e.pointerId !== joyId) return;
  joyId = null; $joy.classList.remove('active'); $joyKnob.style.transform = '';
  const t = virt.touch; t.forward = t.back = t.left = t.right = 0;
};
$joy.addEventListener('pointerup', joyEnd); $joy.addEventListener('pointercancel', joyEnd);

// --- pulsanti
function holdButton(btn, key) {
  btn.addEventListener('pointerdown', e => { e.preventDefault(); lastTouchAt = performance.now(); btn.setPointerCapture(e.pointerId); virt.touch[key] = 1; btn.classList.add('pressed'); });
  const release = () => { virt.touch[key] = 0; btn.classList.remove('pressed'); };
  btn.addEventListener('pointerup', release); btn.addEventListener('pointercancel', release);
}
holdButton($tbUp, 'up'); holdButton($tbDown, 'down');
$tbSprint.addEventListener('click', () => { const t = virt.touch; t.sprint = t.sprint ? 0 : 1; $tbSprint.classList.toggle('on', !!t.sprint); });
$tbAct.addEventListener('pointerdown', e => { e.preventDefault(); lastTouchAt = performance.now(); interact(); });
$('tb-menu').addEventListener('click', toggleMenu);
$('tb-chat').addEventListener('click', () => { if (mode === 'menu' || mode === 'rebind') return; if (chatOpen) closeChat(); else openChat(); });
$tbCalib.addEventListener('click', () => calibrateTilt());
$('tb-full').addEventListener('click', () => {
  if (document.fullscreenElement) { document.exitFullscreen(); return; }
  const r = document.documentElement;
  if (r.requestFullscreen) r.requestFullscreen({ navigationUI: 'hide' })
    .then(() => { if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {}); })
    .catch(() => {});
});

// --- visuale: un dito trascina = guardi intorno (al rilascio torna dietro al personaggio), due dita = zoom
const lookPtrs = new Map();
let pinch0 = 0, zoom0 = 19;
mapEl.addEventListener('pointerdown', e => {
  if (e.pointerType === 'mouse') return;
  lastTouchAt = performance.now();
  if (mode === 'menu' || mode === 'rebind') return;
  // Non chiudiamo più la chat se tocchi la mappa, così non interferisce con la tastiera
  // un tocco sulla mappa chiude la chat
  mapEl.setPointerCapture(e.pointerId);
  lookPtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  lookReturning = false;
  if (lookPtrs.size === 2) { const [a, b] = [...lookPtrs.values()]; pinch0 = Math.hypot(a.x - b.x, a.y - b.y) || 1; zoom0 = camZoom; }
});
mapEl.addEventListener('pointermove', e => {
  const p = lookPtrs.get(e.pointerId);
  if (!p || mode !== 'game') return;
  if (lookPtrs.size === 1) {
    lookYaw = ((lookYaw + (e.clientX - p.x) * TOUCH_LOOK_SENS + 540) % 360) - 180;
    lookPitch = clamp(lookPitch - (e.clientY - p.y) * TOUCH_LOOK_SENS, -85, 85);
  }
  p.x = e.clientX; p.y = e.clientY;
  if (lookPtrs.size === 2) {
    const [a, b] = [...lookPtrs.values()];
    camZoom = clamp(zoom0 + Math.log2((Math.hypot(a.x - b.x, a.y - b.y) || 1) / pinch0), 16, 21);
  }
});
const lookEnd = e => {
  if (!lookPtrs.delete(e.pointerId)) return;
  if (lookPtrs.size === 0) lookReturning = true;
};
mapEl.addEventListener('pointerup', lookEnd); mapEl.addEventListener('pointercancel', lookEnd);

// --- schermo sempre acceso (mentre si sterza inclinando il telefono lo schermo non viene toccato)
let wakeLock = null;
async function keepAwake() {
  try {
    if (!navigator.wakeLock || wakeLock || document.visibilityState !== 'visible') return;
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* non supportato o negato */ }
}
// il permesso ai sensori (iOS) si può chiedere solo dopo un gesto dell'utente
function firstGesture() { if (touchOn()) keepAwake(); if (CT.tilt && !tiltOn) startTilt(); }
for (const ev of ['click', 'touchend']) document.addEventListener(ev, firstGesture, { capture: true });

// --- inclinazione del telefono (sterzo = rotazione del "volante", quota = inclinazione avanti/indietro)
let tiltOn = false, tiltStarting = false, tiltMsg = '';
const tilt = { th: 0, ph: 0, th0: 0, ph0: null, valid: false, init: false };
const wrapPi = (x) => ((x + Math.PI) % TAU + TAU) % TAU - Math.PI;
// assi dello schermo (destra, alto) espressi negli assi del telefono [rx, ry, ux, uy], per ogni orientamento dello schermo
const SCREEN_AXES = { 0: [1, 0, 0, 1], 90: [0, -1, 1, 0], 180: [-1, 0, 0, -1], 270: [0, 1, -1, 0] };
function screenAngle() {
  const a = (screen.orientation && typeof screen.orientation.angle === 'number') ? screen.orientation.angle : (window.orientation || 0);
  return ((a % 360) + 360) % 360;
}
function onOrient(e) {
  if (e.beta == null || e.gamma == null) return;
  const b = e.beta * rad, g = e.gamma * rad;
  // direzione del "su" del mondo nel sistema del telefono (x = destra, y = alto, z = fuori dallo schermo)
  const ux = -Math.cos(b) * Math.sin(g), uy = Math.sin(b), uz = Math.cos(b) * Math.cos(g);
  const [rx, ry, px, py] = SCREEN_AXES[screenAngle()] || SCREEN_AXES[0];
  const sx = ux * rx + uy * ry, sy = ux * px + uy * py, mag = Math.hypot(sx, sy);
  const ph = Math.atan2(uz, mag);                       // > 0: parte alta dello schermo inclinata in avanti
  tilt.valid = mag > 0.3;                               // col telefono quasi orizzontale non esiste un "volante"
  const th = tilt.valid ? Math.atan2(-sx, sy) : tilt.th; // > 0: telefono ruotato in senso orario
  if (!tilt.init) { tilt.init = true; tilt.th = th; tilt.ph = ph; }
  else { tilt.th += wrapPi(th - tilt.th) * 0.35; tilt.ph += (ph - tilt.ph) * 0.35; }   // filtro anti-tremolio
  if (tilt.ph0 === null) tilt.ph0 = tilt.ph;
}
async function startTilt() {
  if (tiltOn || tiltStarting) return;
  if (!window.DeviceOrientationEvent) { tiltMsg = 'Sensori non disponibili su questo dispositivo.'; refreshTiltUI(); return; }
  if (!window.isSecureContext) { tiltMsg = 'I sensori funzionano solo con https: apri il link di Cloudflare.'; refreshTiltUI(); return; }
  tiltStarting = true;
  try {
    const D = window.DeviceOrientationEvent;
    if (typeof D.requestPermission === 'function') {
      const r = await D.requestPermission();
      if (r !== 'granted') { tiltMsg = 'Permesso ai sensori negato: abilitalo nelle impostazioni del browser.'; return; }
    }
    addEventListener('deviceorientation', onOrient);
    tiltOn = true; tiltMsg = '';
  } catch (err) { tiltMsg = 'Sensori non attivi (tocca lo schermo per riprovare).'; }
  finally { tiltStarting = false; refreshTiltUI(); }
}
function stopTilt() {
  removeEventListener('deviceorientation', onOrient);
  tiltOn = false; tilt.init = false; tilt.ph0 = null;
  for (const k of Object.keys(virt.tilt)) delete virt.tilt[k];
  refreshTiltUI();
}
function calibrateTilt() { if (tilt.init) { tilt.th0 = tilt.th; tilt.ph0 = tilt.ph; } }
function refreshTiltUI() {
  $tbCalib.classList.toggle('hidden', !(touchOn() && CT.tilt && tiltOn));
  if (mode === 'menu') renderCtl();
}
let wasAir = false;
function updateTilt(veh) {
  const t = virt.tilt; t.left = t.right = t.up = t.down = 0;
  const air = !!(veh && veh.type !== 'car');
  if (air && !wasAir && tilt.init) tilt.ph0 = tilt.ph;       // salendo su un veicolo volante, la posizione in cui tieni il telefono è il "neutro"
  wasAir = air;
  if (!CT.tilt || !tiltOn || !tilt.init) return;
  const DEG = 180 / Math.PI;
  if (tilt.valid) {
    const d = wrapPi(tilt.th - tilt.th0) * DEG, dead = 5, full = Math.max(15, CT.tiltRange);
    const s = clamp((Math.abs(d) - dead) / (full - dead), 0, 1) * Math.sign(d);
    t.right = Math.max(0, s); t.left = Math.max(0, -s);
  }
  if (air && CT.tiltAir && tilt.ph0 !== null) {
    let d = (tilt.ph - tilt.ph0) * DEG; if (CT.tiltInvert) d = -d;
    const s = clamp((Math.abs(d) - 4) / 14, 0, 1);            // 4° di zona morta, 18° = massimo
    if (d > 0) t.down = s; else t.up = s;                      // avanti = scendere, indietro = salire
  }
}

// --- controller (API Gamepad, mappatura "standard": Xbox / PlayStation / 8BitDo… via Bluetooth)
let padName = '';
const padPrev = [];
let padLooking = false;
function pollPad(dt) {
  const t = virt.pad; t.forward = t.back = t.left = t.right = t.up = t.down = t.sprint = 0;
  let gp = null;
  if (CT.pad && navigator.getGamepads) for (const p of navigator.getGamepads()) if (p && p.connected) { gp = p; break; }
  if (!gp) { padName = ''; if (padLooking) { padLooking = false; lookReturning = true; } return; }
  padName = gp.id.replace(/\s*\(.*$/, '').slice(0, 40) || 'controller';
  const val = i => { const b = gp.buttons[i]; return b ? (b.value || (b.pressed ? 1 : 0)) : 0; };
  const down = i => !!(gp.buttons[i] && gp.buttons[i].pressed);
  const edge = i => down(i) && !padPrev[i];
  const lx = ramp(gp.axes[0] || 0, 0.15), ly = ramp(gp.axes[1] || 0, 0.15), rx = ramp(gp.axes[2] || 0, 0.15), ry = ramp(gp.axes[3] || 0, 0.15);
  if (edge(9)) toggleMenu();                                   // Start: menu
  if (mode === 'game') {
    t.forward = Math.max(0, -ly, val(7)); t.back = Math.max(0, ly, val(6));    // levetta sx o grilletti RT / LT
    t.left = Math.max(0, -lx); t.right = Math.max(0, lx);
    t.sprint = down(2) || down(10) ? 1 : 0;                    // X o clic levetta sx
    t.up = down(5) ? 1 : 0; t.down = down(4) ? 1 : 0;          // RB / LB: quota
    if (edge(0)) interact();                                   // A: sali / scendi
    if (edge(3)) { if (chatOpen) closeChat(); else openChat(); }   // Y: chat
    if (down(12)) camZoom = Math.min(21, camZoom + 1.5 * dt);  // croce su / giù: zoom
    if (down(13)) camZoom = Math.max(16, camZoom - 1.5 * dt);
    if (rx || ry) {                                            // levetta dx: guardi intorno, al rilascio torni dietro
      padLooking = true; lookReturning = false;
      lookYaw = ((lookYaw + rx * PAD_LOOK * dt + 540) % 360) - 180;
      lookPitch = clamp(lookPitch - ry * PAD_LOOK * dt, -85, 85);
    } else if (padLooking) { padLooking = false; lookReturning = true; }
  }
  for (let i = 0; i < gp.buttons.length; i++) padPrev[i] = down(i);
}

// --- scheda "Controlli" del menu
function renderCtl() {
  const box = $('tab-ctl'); box.textContent = '';
  const row = (label, ctl) => { const r = el('div', 'row'); r.append(el('span', null, label), ctl); box.append(r); };
  const head = (t) => { const p = el('p', 'hint', t); p.style.cssText = 'color:#ffd166;font-weight:600;margin:14px 0 4px'; box.append(p); };
  const check = (key, after) => { const c = el('input'); c.type = 'checkbox'; c.checked = !!CT[key]; c.onchange = () => { CT[key] = c.checked; saveSettings(); if (after) after(); renderCtl(); }; return c; };
  const select = (key, opts, after) => {
    const c = el('select');
    for (const [v, l] of opts) c.add(new Option(l, String(v)));
    c.value = String(CT[key]);
    c.onchange = () => { CT[key] = typeof opts[0][0] === 'number' ? Number(c.value) : c.value; saveSettings(); if (after) after(); renderCtl(); };
    return c;
  };
  box.append(el('p', 'hint', 'Comandi per telefono, tablet e controller. Le impostazioni restano salvate in questo browser.'));
  row('Joystick e pulsanti a schermo', select('touchUI', [['auto', 'Automatico'], ['on', 'Sempre'], ['off', 'Mai']], applyControls));
  if (IS_COARSE || touchOn()) {
    head('Inclinazione del telefono');
    row('Sterza ruotando il telefono', check('tilt', () => { if (CT.tilt) startTilt(); else stopTilt(); refreshTiltUI(); }));
    row('Sensibilità dello sterzo', select('tiltRange', [[25, 'Alta'], [35, 'Media'], [50, 'Bassa']]));
    row('Quota inclinando avanti / indietro', check('tiltAir'));
    row('Inverti inclinazione per la quota', check('tiltInvert'));
    const cal = el('button', 'btn', 'Centra l\'inclinazione ora'); cal.onclick = () => calibrateTilt(); box.append(cal);
    box.append(el('p', 'hint', 'Tieni il telefono in orizzontale come un volante: in senso orario giri a destra, in senso antiorario a sinistra. Su aerei ed elicotteri: inclina in avanti per scendere, indietro per salire. Salendo su un veicolo volante, la posizione in cui tieni il telefono diventa il punto neutro; il pulsante ⊙ in alto la reimposta.'));
    const st = !CT.tilt ? '' : tiltMsg || (tiltOn ? 'Sensori attivi.' : 'Sensori non ancora attivi: tocca lo schermo.');
    if (st) box.append(el('p', 'hint', st));
  }
  head('Controller');
  row('Usa il controller', check('pad'));
  box.append(el('p', 'hint', padName ? `Collegato: ${padName}` : 'Nessun controller rilevato: collegalo via Bluetooth e premi un tasto.'));
  box.append(el('p', 'hint', 'Levetta sinistra o grilletti RT / LT: muovi, sterza, gas e freno · Levetta destra: guardi intorno · A: sali / scendi · X: corri · RB / LB: sali / scendi di quota · Croce su / giù: zoom · Y: chat · Start: menu.'));
}

// ---- verricello (solo per il pilota dell'elicottero)
function updateWinch(dt, veh) {
  if (!veh || veh.type !== 'heli' || me.role !== 0) return;
  const rate = (act('winchDown') - act('winchUp')) * 2;          // 2 m/s
  veh.cable = clamp((veh.cable || 0) + rate * dt, veh.hookOn ? 5 : 0, 60);
}
function sendHook(kind, id) {
  dlog('hookReq', { kind, id });
  const b = new DataView(new ArrayBuffer(6));
  b.setUint8(0, C.HOOK); b.setUint8(1, kind); b.setUint32(2, id, true);
  sendRaw(b.buffer);
}
// punta del cavo: sotto il suolo il cavo si adagia in orizzontale nella direzione dell'elicottero
function tipOf(v) {
  const alt = v.alt || 0, cab = v.cable || 0;
  const d = Math.max(0, cab - alt), kx = 1 / (M * Math.cos(v.lat * rad));
  return { lng: v.lng + Math.sin(v.h) * d * kx, lat: v.lat + Math.cos(v.h) * d / M, alt: Math.max(0, alt - cab) };
}
// quota del tetto (in decimetri) sotto la punta del cavo: è la quota a cui si ferma l'oggetto rilasciato
function roofDmAtTip(v) {
  const tip = tipOf(v);
  return Math.round(buildingTop(tip.lng, tip.lat) * 10);
}
function nearestHookable(v) {                 // oggetto più vicino alla ventosa: auto ferme o persone a piedi
  const tip = tipOf(v);
  const mAbs = elevAt(tip.lng, tip.lat, 0) + tip.alt;
  let best = null, bd = 8;
  for (const t of vehs.values()) {
    if (t === v || t.lng == null || (t.occ || 0) > 0 || t.hook) continue;
    const d = distM(tip, t);
    if (d < bd && Math.abs(elevAt(t.lng, t.lat, 0) + (t.alt || 0) - mAbs) <= 8) { bd = d; best = { kind: 0, id: t.id }; }
  }
  for (const p of others.values()) {
    if (p.lng == null || p.vid != null) continue;
    const d = distM(tip, p);
    if (d < bd && Math.abs(elevAt(p.lng, p.lat, 0) + (p.alt || 0) - mAbs) <= 8) { bd = d; best = { kind: 1, id: p.id }; }
  }
  return best;
}
function hookAction() {
  if (mode !== 'game' || !wsOpen() || me.vid == null || me.role !== 0) return;
  const v = vehs.get(me.vid);
  if (!v || v.type !== 'heli') return;
  if (v.hookOn) { sendHook(2, roofDmAtTip(v)); return; }   // sgancia: manda anche la quota del tetto sotto
  const t = nearestHookable(v);
  if (t) sendHook(t.kind, t.id);
}
let curZone = null;   // punto di teletrasporto attuale: il server assegna i veicoli in base a questo
function sendZone(n) {
  curZone = Number(n);
  const [lng, lat] = spots[n];
  const b = new DataView(new ArrayBuffer(10));
  b.setUint8(0, C.ZONE); b.setUint8(1, curZone);
  b.setInt32(2, Math.round(lng * 1e7), true); b.setInt32(6, Math.round(lat * 1e7), true);
  sendRaw(b.buffer);
}
function teleport(n) {
  dlog('teleport', { n: Number(n) });
  if (me.role === 1) return;                 // il passeggero non sposta il veicolo
  const [lng, lat] = spots[n];
  me.lng = lng; me.lat = lat; me.v = 0; me.alt = 0; me.fall = false; me.para = false;
  const v = me.vid != null ? vehs.get(me.vid) : null;
  if (v) { v.lng = lng; v.lat = lat; v.v = 0; v.alt = 0; v.vz = 0; }
  map.jumpTo({ center: [lng, lat] });
  sendZone(n);
}
const distM = (a, b) => Math.hypot((a.lng - b.lng) * M * Math.cos(a.lat * rad), (a.lat - b.lat) * M);
function nearestVeh() {                     // veicolo con posti liberi, vicino anche in quota
  let best = null, bd = ENTER_DIST;
  const mAbs = elevAt(me.lng, me.lat, 0) + (me.alt || 0);
  for (const v of vehs.values()) {
    if ((v.occ || 0) >= CAP[v.type] || v.lng == null || v.hook) continue;
    const d = distM(me, v);
    if (d < bd && Math.abs(elevAt(v.lng, v.lat, 0) + (v.alt || 0) - mAbs) <= ENTER_DIST) { bd = d; best = v; }
  }
  return best;
}
function interact() {
  if (mode !== 'game' || !wsOpen() || me.hookedBy) return;
  if (me.vid != null) {                       // scendere: sempre, anche in corsa o in volo
    const v = vehs.get(me.vid);
    if (!v) return;
    const vs = v.v || 0;
    if (me.role !== 1) {
      v.v = 0;                                // il veicolo si ferma; in volo scende fino alla sua superficie
      sendPos(true, packPos(v, true, false));
      Object.assign(v, { tlng: v.lng, tlat: v.lat, th: v.h, talt: v.alt || 0, tpitch: 0, troll: 0, tsteer: 0 });
      v.driver = null; v.vz = 0;
    }
    dlog('exit', { vid: v.id, role: me.role, altRel: +(v.alt || 0).toFixed(1) });
    sendRaw(Uint8Array.of(C.EXIT));
    const kx = 1 / (M * Math.cos(v.lat * rad));
    me.lng = v.lng + Math.cos(v.h) * 3.5 * kx; me.lat = v.lat - Math.sin(v.h) * 3.5 / M;
    me.h = v.h; me.alt = v.alt || 0;
    me.v = me.alt > 0.3 ? vs * 0.6 : 0;
    me.vid = null; me.role = null;
    keys.clear();
    me.fall = true; me.para = false; me.vz = 0; me.chuteT = 0;
  } else {
    const v = nearestVeh();
    if (v) {                                  // salire su un veicolo (anche in caduta)
      const b = new DataView(new ArrayBuffer(5)); b.setUint8(0, C.ENTER); b.setUint32(1, v.id, true); sendRaw(b.buffer);
    } else if (me.fall && !me.para) {
      openChute();                            // in caduta libera: apre il paracadute
    }
  }
}

// ======== MENU (Esc) ========
let rebinding = null;           // { action, slot }
let layoutMap = null;           // nomi reali dei tasti secondo il layout della tastiera (solo browser Chromium)
if (navigator.keyboard && navigator.keyboard.getLayoutMap) navigator.keyboard.getLayoutMap().then(m => { layoutMap = m; }).catch(() => {});
function codeLabel(c) {
  if (!c) return '—';
  const names = { Space: 'Spazio', ShiftLeft: 'Shift sx', ShiftRight: 'Shift dx', ControlLeft: 'Ctrl sx', ControlRight: 'Ctrl dx',
    AltLeft: 'Alt sx', AltRight: 'Alt dx', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Tab: 'Tab', CapsLock: 'Bloc Maiusc', Enter: 'Invio', NumpadEnter: 'Num Invio', NumpadAdd: 'Num +', NumpadSubtract: 'Num −' };
  if (names[c]) return names[c];
  const ch = layoutMap && layoutMap.get(c);
  if (ch) return ch.toUpperCase();
  if (c.startsWith('Key')) return c.slice(3);
  if (c.startsWith('Digit')) return c.slice(5);
  if (c.startsWith('Numpad')) return 'Num ' + c.slice(6);
  return c;
}

let menuOpenedAt = 0;
function openMenu() { menuOpenedAt = performance.now(); releaseLook(); setMode('menu'); $('menu').classList.add('open'); renderKeys(); renderCtl(); renderVideo(); renderGame(); }
function closeMenu() { rebinding = null; $('menu').classList.remove('open'); setMode('game'); }
function showTab(name) {
  for (const x of document.querySelectorAll('#menu .tabs button')) x.classList.toggle('on', x.dataset.tab === name);
  for (const s of document.querySelectorAll('#menu section')) s.classList.toggle('on', s.id === 'tab-' + name);
}
for (const b of document.querySelectorAll('#menu .tabs button')) {
  b.onclick = () => {
    if (mode === 'rebind') { rebinding = null; setMode('menu'); renderKeys(); }
    showTab(b.dataset.tab);
  };
}
// pulsante Chiudi, e clic/tocco sullo sfondo sfocato (fuori dal pannello) = come premere Esc
$('btn-close').onclick = () => closeMenu();
$('menu').addEventListener('pointerdown', e => { if (e.target === $('menu')) closeMenu(); });
function toggleMenu() {
  if (mode === 'menu') closeMenu();
  else if (mode === 'game' || mode === 'chat') { if (chatOpen) closeChat(); openMenu(); }
}

function renderKeys() {
  const box = $('tab-kb'); box.textContent = '';
  box.append(el('p', 'hint', 'Clicca su un tasto e premi quello nuovo. Backspace svuota la casella, Esc annulla.'));
  for (const a of ACTIONS) {
    const row = el('div', 'row'); row.append(el('span', null, a.label));
    const slots = el('span', 'slots');
    for (let i = 0; i < 2; i++) {
      const waiting = rebinding && rebinding.action === a.id && rebinding.slot === i;
      const b = el('button', 'key' + (waiting ? ' wait' : ''), waiting ? 'premi un tasto…' : codeLabel(bind[a.id][i]));
      b.onclick = () => { rebinding = { action: a.id, slot: i }; setMode('rebind'); renderKeys(); };
      slots.append(b);
    }
    row.append(slots); box.append(row);
  }
  const reset = el('button', 'btn', 'Ripristina i tasti predefiniti');
  reset.onclick = () => { for (const a of ACTIONS) bind[a.id] = [...a.def]; rebinding = null; setMode('menu'); saveSettings(); renderKeys(); };
  box.append(reset, el('p', 'hint', 'Tasto fisso: Esc apre/chiude il menu.'));
}
function handleRebind(e) {
  e.preventDefault();
  if (e.repeat) return;
  const { action, slot } = rebinding;
  if (e.code === 'Escape') { rebinding = null; setMode('menu'); renderKeys(); return; }
  if (e.code === 'Backspace' || e.code === 'Delete') bind[action][slot] = '';
  else {
    for (const a of ACTIONS) for (let i = 0; i < 2; i++) if (bind[a.id][i] === e.code) bind[a.id][i] = '';   // un tasto, una sola azione
    bind[action][slot] = e.code;
  }
  saveSettings(); rebinding = null; setMode('menu'); renderKeys();
}

function currentPreset() {
  for (const [name, p] of Object.entries(PRESETS)) if (Object.keys(p).every(k => V[k] === p[k])) return name;
  return 'custom';
}
function renderGame() {
  const box = $('tab-game'); box.textContent = '';
  box.append(el('p', 'hint', 'Regole di gioco. Le impostazioni restano salvate in questo browser.'));
  const row = el('div', 'row'); row.append(el('span', null, 'Edifici solidi'));
  const c = el('input'); c.type = 'checkbox'; c.checked = !!CT.solid;
  c.onchange = () => { CT.solid = c.checked; saveSettings(); };
  row.append(c); box.append(row);
  box.append(el('p', 'hint', 'Gli edifici bloccano auto e persone; aerei ed elicotteri non possono attraversarli ma possono atterrare sul tetto. Funziona meglio con "Edifici in 3D" attivo nella scheda Video.'));
  box.append(el('p', 'hint', 'Teletrasporto: latitudine e longitudine dei 3 punti (tasti 1–3). "Qui" usa la posizione attuale, "Vai" ti teletrasporta.'));
  for (let n = 1; n <= 3; n++) {
    const r = el('div', 'row geo'); r.append(el('span', null, `Punto ${n}`));
    const lat = el('input'); lat.type = 'number'; lat.step = 'any'; lat.placeholder = 'lat'; lat.value = spots[n][1];
    const lng = el('input'); lng.type = 'number'; lng.step = 'any'; lng.placeholder = 'lng'; lng.value = spots[n][0];
    const apply = () => {
      const a = Number(lat.value), o = Number(lng.value);
      if (!Number.isFinite(a) || !Number.isFinite(o) || Math.abs(a) > 90 || Math.abs(o) > 180) return;
      spots[n] = [o, a]; saveSettings();
    };
    lat.onchange = apply; lng.onchange = apply;
    const here = el('button', 'key', 'Qui');
    here.onclick = () => { lat.value = me.lat.toFixed(6); lng.value = me.lng.toFixed(6); apply(); };
    const go = el('button', 'key', 'Vai');
    go.onclick = () => { apply(); teleport(n); closeMenu(); };
    r.append(lat, lng, here, go); box.append(r);
  }
}
function renderVideo() {
  const box = $('tab-video'); box.textContent = '';
  box.append(el('p', 'hint', 'Riduci gli effetti se il gioco va a scatti. Le impostazioni restano salvate in questo browser.'));
  const row = el('div', 'row'); row.append(el('span', null, 'Preset'));
  const sel = el('select');
  for (const [v, l] of [['alta', 'Alta qualità'], ['media', 'Media'], ['bassa', 'Bassa (PC datati)'], ['custom', 'Personalizzato']]) sel.add(new Option(l, v));
  sel.value = currentPreset();
  sel.onchange = () => { if (PRESETS[sel.value]) { Object.assign(V, PRESETS[sel.value]); saveSettings(); applyVideo(); renderVideo(); } };
  row.append(sel); box.append(row);
  for (const o of VIDEO_OPTS) {
    const r = el('div', 'row'); r.append(el('span', null, o.label));
    let c;
    if (o.type === 'bool') { c = el('input'); c.type = 'checkbox'; c.checked = !!V[o.id]; c.onchange = () => { V[o.id] = c.checked; videoChanged(); }; }
    else {
      c = el('select');
      for (const [v, l] of o.options) c.add(new Option(l, String(v)));
      c.value = String(V[o.id]);
      c.onchange = () => { V[o.id] = Number(c.value); videoChanged(); };
    }
    r.append(c); box.append(r);
  }
}
function videoChanged() { saveSettings(); applyVideo(); renderVideo(); }


// ======== CHAT (tasto F1) ========
// F1 apre il pannello in basso a sinistra e si può scrivere subito. Invio invia: il pannello resta aperto e i comandi di gioco tornano attivi.
// Invio (a pannello aperto) per scrivere ancora · F1 di nuovo o un clic sulla mappa lo chiudono.
// Il pannello è alto al massimo 5 righe con scroll verticale; la cronologia (solo su questo client) arriva a 20 messaggi.
const $term = $('term'), $termInput = $('terminput'), $termHist = $('termhist');
const CHAT_KEEP = 20;
const chatHist = [];            // gli ultimi 20 messaggi ricevuti: vivono solo in memoria su questo client
let chatOpen = false;           // pannello visibile
let unread = 0;                 // messaggi arrivati a pannello chiuso
function openChat() {
  if (mode !== 'game' || !wsOpen()) return;
  chatOpen = true; unread = 0; releaseLook();                  // col pannello aperto il mouse è libero
  $term.classList.add('open'); renderHist();
  startTyping();
}
function startTyping() { 
  if (!chatOpen) return; 
  setMode('chat'); 
  setTimeout(() => $termInput.focus(), 50); // Piccolo ritardo per evitare che iOS/Android chiudano la tastiera
}
function stopTyping() { if (mode === 'chat') setMode('game'); $termInput.blur(); }
function closeChat() { chatOpen = false; $term.classList.remove('open'); stopTyping(); }
$termInput.addEventListener('keydown', e => {
  e.stopPropagation();
  if (bind.chat.includes(e.code) && e.key.length > 1) { e.preventDefault(); if (!e.repeat) closeChat(); }
  else if (e.key === 'Enter') { e.preventDefault(); const t = $termInput.value.trim(); if (t) sendChat(t); $termInput.value = ''; stopTyping(); }
  else if (e.key === 'Escape') { e.preventDefault(); stopTyping(); }
});
$termInput.addEventListener('focus', () => { if (mode === 'game' && chatOpen) setMode('chat'); });
// RIMOSSO il blur che chiudeva la chat se si toccava fuori, per evitare conflitti con la tastiera mobile
function sendChat(text) {
  const t = new TextEncoder().encode(text);
  const b = new Uint8Array(1 + t.length); b[0] = C.CHAT; b.set(t, 1);
  sendRaw(b);
}
function msgLine(m) { const d = el('div'); const n = el('b', null, m.name + ': '); n.style.color = m.color; d.append(n, document.createTextNode(m.text)); return d; }
function renderHist() {
  $termHist.textContent = '';
  for (const m of chatHist) $termHist.append(msgLine(m));
  $termHist.scrollTop = $termHist.scrollHeight;
}
function onChatMsg(id, text) {
  const who = id === me.id ? me : others.get(id);
  const m = { name: id === me.id ? 'Tu' : `Giocatore ${id}`, color: (who && who.color) || '#ffffff', text };
  chatHist.push(m); if (chatHist.length > CHAT_KEEP) chatHist.shift();
  if (chatOpen) {
    const atEnd = $termHist.scrollHeight - $termHist.scrollTop - $termHist.clientHeight < 30;
    $termHist.append(msgLine(m));
    while ($termHist.children.length > CHAT_KEEP) $termHist.firstChild.remove();
    if (atEnd || id === me.id) $termHist.scrollTop = $termHist.scrollHeight;      // se sto rileggendo più in alto, non mi sposta
  } else if (id !== me.id) unread++;
}

// ======== SUPERFICIE (strada / acqua / terreno) ========
const ROADS = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track', 'path', 'pedestrian']);
function surfaceAt(lng, lat) {
  const p = map.project([lng, lat]);
  let road = false;
  for (const f of map.queryRenderedFeatures([[p.x - 3, p.y - 3], [p.x + 3, p.y + 3]])) {
    if (f.sourceLayer === 'water') return 'water';
    if (f.sourceLayer === 'transportation' && ROADS.has(f.properties.class)) road = true;
  }
  return road ? 'road' : 'ground';
}

// ======== FISICA ========
function accelerate(st, target, acc, dt, drag) {
  st.v += clamp(target - st.v, -acc * dt, acc * dt);
  if (drag) st.v *= 1 - Math.min(1, drag * dt);
}
function advance(st, dt) {
  const d = st.v * dt; if (!d) return;
  st.lng += Math.sin(st.h) * d / (M * Math.cos(st.lat * rad));
  st.lat += Math.cos(st.h) * d / M;
}
const WATER_SLOW = 0.1;           // in acqua la velocità massima è 10 volte più bassa: si rallenta, non ci si ferma
function walk(dt, surf) {
  const fwd = act('forward') - act('back'), turn = act('right') - act('left');
  const base = act('sprint') ? SPEED.run : SPEED.walk, mult = surf === 'road' ? 1 : surf === 'water' ? WATER_SLOW : 0.85;
  accelerate(me, fwd > 0 ? base * mult : fwd < 0 ? -base * 0.5 * mult : 0, SPEED.walkAcc, dt, fwd ? 0 : 10);
  me.h += turn * 2.8 * dt;
  advance(me, dt);
}
// auto: sta sul tetto alla sua quota; se esce dal bordo cade con la fisica, mantenendo la velocità orizzontale
const CAR_MASS = 1500, CAR_CDA = 0.7;     // kg, m²
function carGravity(v, dt) {
  const top = buildingTop(v.lng, v.lat);
  v.alt = v.alt || 0; v.vz = v.vz || 0;
  if (v.alt > top + 0.05 || v.vz < 0) {   // in aria o in caduta
    const k = 0.5 * RHO * CAR_CDA / CAR_MASS;
    v.vz += (-G - k * v.vz * Math.abs(v.vz)) * dt;
    v.alt += v.vz * dt;
    if (v.alt <= top) { v.alt = top; v.vz = 0; }   // atterra sul tetto o sul suolo
  } else {
    v.alt = top; v.vz = 0;                          // ferma sul tetto alla quota del tetto
  }
}
function driveCar(v, dt, surf) {
  const c = SPEED.car;
  const fwd = act('forward') - act('back'), turn = act('right') - act('left');
  const mult = surf === 'road' ? 1 : surf === 'water' ? WATER_SLOW : c.off;
  accelerate(v, fwd > 0 ? c.max * mult : fwd < 0 ? -c.max * mult * 0.35 : 0, c.acc, dt, fwd ? 0 : 1.2);
  v.h += turn * c.turn * Math.min(1, Math.abs(v.v) / 8) * Math.sign(v.v || 1) * dt;
  v.steer = (v.steer || 0) + (turn * 0.5 - (v.steer || 0)) * Math.min(1, 8 * dt);
  advance(v, dt);
}
function driveAir(v, dt) {
  const c = SPEED[v.type];
  const fwd = act('forward') - act('back'), turn = act('right') - act('left');
  const up = act('up') - act('down');
  v.alt = v.alt || 0; v.vz = v.vz || 0;
  const air = v.alt > 0.3;
  let rollT = 0, pitchT = 0;
  if (v.type === 'plane') {
    if (fwd > 0) v.v += c.acc * dt;                          // avanti: accelera (dà portanza)
    else if (fwd < 0) v.v -= c.acc * 1.6 * dt;               // retro: frena
    else if (v.v > 0) v.v = Math.max(0, v.v - (air ? 2 : 6) * dt);   // senza comandi rallenta naturalmente
    v.v = clamp(v.v, air ? 0 : -c.rev, c.max);               // in volo non va mai in retromarcia
    const stalled = air && v.v < c.stall;                    // sotto la velocità di stallo non c'è portanza
    let target;
    if (!air) target = v.v < 0 ? up * c.climb * 0.5 - 2 : (v.v < c.stall ? 0 : up * c.climb);
    else if (stalled) target = -(c.stall - v.v) * 0.9 - 4;   // stallo: cade
    else target = up * c.climb;
    v.vz += (target - v.vz) * Math.min(1, 2.5 * dt);
    v.h += turn * c.turn * Math.min(1, Math.abs(v.v) / 18) * (air ? 1 : 0.7) * dt;
    rollT = air ? turn * 0.75 : 0;
    pitchT = air ? clamp(v.vz / Math.max(Math.abs(v.v), 15), -0.5, 0.5) : 0;
  } else {
    accelerate(v, fwd > 0 ? c.max : fwd < 0 ? -15 : 0, c.acc, dt, fwd ? 0 : 0.6);
    if (!air) v.v = clamp(v.v, -6, 6);
    v.vz += (up * c.climb - v.vz) * Math.min(1, 3 * dt);
    v.h += turn * c.turn * dt;
    rollT = air ? turn * 0.4 : 0;
    pitchT = air ? -(v.v / c.max) * 0.35 : 0;
  }
  
  
  v.alt = clamp(v.alt + v.vz * dt, 0, 2000);
  if (v.alt === 0 && v.vz < 0) v.vz = 0;
  v.roll = (v.roll || 0) + (rollT - (v.roll || 0)) * Math.min(1, 4 * dt);
  v.pitch = (v.pitch || 0) + (pitchT - (v.pitch || 0)) * Math.min(1, 4 * dt);
  advance(v, dt);
}
// un passo di simulazione (usato sia dal ciclo di rendering sia dal clock di rete a scheda nascosta)
let bCache = { t: 0, lng: 0, lat: 0, list: [] }, extL = null;
// altezza dell'edificio sotto il punto (0 = nessuno). Usa i poligoni dei dati della mappa, non il rendering
function buildingTop(lng, lat) {
  if (!CT.solid || !mapReady) return 0;
  if (!extL) {
    const l = map.getStyle().layers.find(x => x.type === 'fill-extrusion');
    if (!l) return 0;
    extL = { source: l.source, sl: l['source-layer'] };
  }
  if (performance.now() - bCache.t > 1000 || Math.hypot((lng - bCache.lng) * M * Math.cos(lat * rad), (lat - bCache.lat) * M) > 40) refreshBuildings(lng, lat);
  let top = 0;
  for (const b of bCache.list) if (b.top > top && inRing(b.ring, lng, lat)) top = b.top;
  return top;
}
function refreshBuildings(lng, lat) {
  bCache.t = performance.now(); bCache.lng = lng; bCache.lat = lat; bCache.list = [];
  const kx = M * Math.cos(lat * rad);
  for (const f of map.querySourceFeatures(extL.source, { sourceLayer: extL.sl })) {
    const g = f.geometry; if (!g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    const top = Number(f.properties.render_height || f.properties.height) || 8;
    for (const poly of polys) {
      const ring = poly[0];
      if (ring.some(([x, y]) => Math.hypot((x - lng) * kx, (y - lat) * M) < 90)) bCache.list.push({ ring, top });
    }
  }
}
function inRing(ring, x, y) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}
// blocca il movimento contro i muri; per aerei ed elicotteri atterra sul tetto
function collideSolid(st, prev, air) {
  const top = buildingTop(st.lng, st.lat), prevTop = buildingTop(prev.lng, prev.lat);
  const clear = st.alt || 0;   // prima era solo per aerei: ora vale per auto e persone
  if (top > clear + 0.3 && top > prevTop + 0.01) {     // muro: non si entra in un edificio più alto di te
    st.lng = prev.lng; st.lat = prev.lat; st.v *= 0.2;
    return;
  }
  if (air) {
    const floor = buildingTop(st.lng, st.lat);
    if ((st.alt || 0) < floor) { st.alt = floor; if (st.vz < 0) st.vz = 0; }
  }
}
// ---- caduta e paracadute (SI): a = -g - (ρ·cdA / 2m)·v·|v|, v positiva verso l'alto
const G = 9.81, RHO = 1.225;
const MASS_PERSON = 100;     // kg
const CDA_FREE = 0.53;       // caduta libera: circa 55 m/s
const CDA_CHUTE = 64;        // paracadute aperto: circa 5 m/s
const CHUTE_OPEN_S = 2;      // apertura del paracadute (s), con resistenza crescente
function startFall() {
  me.fall = true; me.para = false; me.vz = 0; me.chuteT = 0;
}
function openChute() {
  dlog('chute', { alt: +(me.alt || 0).toFixed(1), fall: me.fall }); if (me.fall && !me.para) { me.para = true; me.chuteT = 0; } }
function landMe() {
  dlog('land', { alt: +(me.alt || 0).toFixed(1) }); me.alt = buildingTop(me.lng, me.lat); me.fall = false; me.para = false; me.vz = 0; me.v = 0; }
function fallStep(dt) {
  if (me.para) me.chuteT = Math.min(CHUTE_OPEN_S, (me.chuteT || 0) + dt);
  const cdA = me.para ? CDA_FREE + (CDA_CHUTE - CDA_FREE) * ((me.chuteT || 0) / CHUTE_OPEN_S) : CDA_FREE;
  const k = 0.5 * RHO * cdA / MASS_PERSON;
  const vz = me.vz || 0;
  me.vz = vz + (-G - k * vz * Math.abs(vz)) * dt;
  const prev = { lng: me.lng, lat: me.lat };
  me.alt = (me.alt || 0) + me.vz * dt;
  me.v *= Math.max(0, 1 - 0.8 * dt);
  advance(me, dt);
  if (CT.solid) collideSolid(me, prev, true);
  if (me.alt <= buildingTop(me.lng, me.lat)) landMe();
}
function stepSim(dt, surf) {
  const veh = me.vid != null ? vehs.get(me.vid) : null;
  if (me.vid != null && !veh) me.vid = null;
  if (veh && me.role === 1) {                            // passeggero: segue il veicolo, nessun comando
    me.lng = veh.lng; me.lat = veh.lat; me.h = veh.h; me.v = veh.v; me.alt = veh.alt || 0;
    return veh;
  }
  if (!veh && me.hookedBy) {                             // agganciato: segue la punta del cavo
    const h = vehs.get(me.hookedBy);
    if (h) { const t = tipOf(h); me.lng = t.lng; me.lat = t.lat; me.h = h.h; me.v = 0; me.alt = t.alt; }
    return null;
  }
  if (!veh && me.fall) { fallStep(dt); return null; }
  const body = veh || me;
  const prev = { lng: body.lng, lat: body.lat };
  if (veh && veh.type !== 'car') driveAir(veh, dt);
  else if (veh) {
    driveCar(veh, dt, veh.alt > 0.3 ? 'road' : surf);
    carGravity(veh, dt);
  }
  else {
    walk(dt, surf);
    // a piedi: se la quota è sopra il terreno o il tetto sotto (es. dopo essere usciti dal bordo), si cade
    if (!veh && (me.alt || 0) > buildingTop(me.lng, me.lat) + 0.05) startFall();
  }
  if (CT.solid) collideSolid(body, prev, !!(veh && veh.type !== 'car'));
  if (veh) { me.lng = veh.lng; me.lat = veh.lat; me.h = veh.h; me.v = veh.v; me.alt = veh.alt || 0; }
  return veh;
}

// ======== RETE: protocollo binario quantizzato (vedi server.js) ========
const C = { POS: 1, ENTER: 2, EXIT: 3, CHAT: 4, ZONE: 10, HOOK: 11 };
const S = { HELLO: 1, VEHS: 2, PADD: 3, PDEL: 4, DELTA: 5, ENTER_OK: 6, ENTER_FAIL: 7, CHAT: 8, PROMOTE: 9 };
const TYPES = ['car', 'plane', 'heli'];
const hex = (r, g, b) => '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('');
const qh = (r) => Math.round((((r % TAU) + TAU) % TAU) / TAU * 65536) & 0xffff;
const q8 = (x) => clamp(Math.round((x || 0) * 100), -127, 127);

let ws = null, wantOnline = true, retry = 0, retryTimer = 0, lastPos = null;
const wsOpen = () => !!ws && ws.readyState === 1;
const sendRaw = (buf) => { if (wsOpen()) { if (DBG) dbg.bytesOut += buf.byteLength; ws.send(buf); } };

// POS: 19 byte. "still" = veicolo/giocatore fermo (usato quando si scende)
// POS (21 B): altezza relativa al terreno (dm) e altezza del tetto sotto (dm, 0 = nessuno); bit1 = paracadute
// POS (23 B): altezza relativa (dm), tetto sotto (dm), cavo del verricello (dm), bit1 = paracadute
function packPos(s, driving, still) {
  const b = new ArrayBuffer(23), dv = new DataView(b);
  dv.setUint8(0, C.POS); dv.setUint8(1, (driving ? 1 : 0) | (s.para ? 2 : 0));
  dv.setInt32(2, Math.round(s.lng * 1e7), true);
  dv.setInt32(6, Math.round(s.lat * 1e7), true);
  dv.setUint16(10, qh(s.h), true);
  dv.setInt16(12, clamp(Math.round((still ? 0 : (s.v || 0)) * 100), -32767, 32767), true);
  dv.setUint16(14, clamp(Math.round((s.alt || 0) * 10), 0, 65535), true);
  dv.setUint16(16, clamp(Math.round(buildingTop(s.lng, s.lat) * 10), 0, 65535), true);
  dv.setInt8(18, still ? 0 : q8(s.pitch)); dv.setInt8(19, still ? 0 : q8(s.roll)); dv.setInt8(20, still ? 0 : q8(s.steer));
  dv.setUint16(21, clamp(Math.round((s.cable || 0) * 10), 0, 65535), true);
  return b;
}
// invia solo se qualcosa è cambiato rispetto all'ultimo invio (stessi byte = nessun traffico)
function sendPos(force, buf) {
  if (!wsOpen()) return;
  if (!buf) {
    const v = me.vid != null ? vehs.get(me.vid) : null;
    buf = v ? packPos(v, me.role !== 1, false) : packPos(me, false, false);
  }
  const u = new Uint8Array(buf);
  if (!force && lastPos && lastPos.every((x, i) => x === u[i])) return;
  lastPos = u; if (DBG) dbg.bytesOut += buf.byteLength; ws.send(buf);
}

const getOther = (id) => {
  let p = others.get(id);
  if (!p) { p = { id, color: '#ffffff', lng: null, lat: null, h: 0, v: 0, alt: 0, vid: null }; others.set(id, p); }
  return p;
};
function applyDelta(dv) {
  const len = dv.byteLength; if (len < 9) return;
  const nP = dv.getUint32(1, true), nV = dv.getUint32(5, true);
  let o = 9;
  for (let i = 0; i < nP && o + 23 <= len; i++, o += 23) {
    const id = dv.getUint32(o, true); if (id === me.id) continue;
    const p = getOther(id);
    p.tlng = dv.getInt32(o + 4, true) / 1e7; p.tlat = dv.getInt32(o + 8, true) / 1e7;
    p.th = dv.getUint16(o + 12, true) / 65536 * TAU; p.v = dv.getInt16(o + 14, true) / 100;
    p.vid = dv.getUint32(o + 16, true) || null;
    p.talt = dv.getUint16(o + 20, true) / 10; p.tpitch = 0; p.troll = 0; p.tsteer = 0;
    p.para = dv.getUint8(o + 22) & 1;
    if (p.lng == null) { p.lng = p.tlng; p.lat = p.tlat; p.h = p.th; p.alt = p.talt; }
  }
  for (let i = 0; i < nV && o + 32 <= len; i++, o += 32) {
    const id = dv.getUint32(o, true); if (id === me.vid && me.role === 0) continue;   // il veicolo che guido lo simulo io
    const s = vehs.get(id); if (!s) continue;
    s.tlng = dv.getInt32(o + 4, true) / 1e7; s.tlat = dv.getInt32(o + 8, true) / 1e7;
    s.th = dv.getUint16(o + 12, true) / 65536 * TAU; s.v = dv.getInt16(o + 14, true) / 100;
    s.talt = dv.getUint16(o + 16, true) / 10;
    s.tpitch = dv.getInt8(o + 18) / 100; s.troll = dv.getInt8(o + 19) / 100; s.tsteer = dv.getInt8(o + 20) / 100;
    s.driver = dv.getUint32(o + 21, true) || null; s.occ = dv.getUint8(o + 25);
    s.cable = dv.getUint16(o + 26, true) / 10; s.hook = dv.getUint32(o + 28, true);
    if (s.lng == null) { s.lng = s.tlng; s.lat = s.tlat; s.h = s.th; s.alt = s.talt; s.pitch = s.tpitch; s.roll = s.troll; s.steer = s.tsteer; }
  }
}
function onFrame(buf) {
  if (DBG) { dbg.bytesIn += buf.byteLength; const k = new DataView(buf).getUint8(0); dbg.msgIn[k] = (dbg.msgIn[k] || 0) + 1; }
  const dv = new DataView(buf), len = dv.byteLength;
  if (len < 1) return;
  switch (dv.getUint8(0)) {
    case S.HELLO:
      if (len >= 8) { me.id = dv.getUint32(1, true); me.color = hex(dv.getUint8(5), dv.getUint8(6), dv.getUint8(7)); }
      break;
    case S.VEHS: {
      const n = dv.getUint32(1, true); let o = 5;
      for (let i = 0; i < n && o + 8 <= len; i++, o += 8) {
        const id = dv.getUint32(o, true);
        if (!vehs.has(id)) vehs.set(id, { id, type: TYPES[dv.getUint8(o + 4)] || 'car', color: hex(dv.getUint8(o + 5), dv.getUint8(o + 6), dv.getUint8(o + 7)),
          lng: null, lat: null, h: 0, v: 0, alt: 0, pitch: 0, roll: 0, steer: 0, driver: null });
      }
      break;
    }
    case S.PADD: {
      const n = dv.getUint32(1, true); let o = 5;
      for (let i = 0; i < n && o + 7 <= len; i++, o += 7) {
        const id = dv.getUint32(o, true); if (id === me.id) continue;
        getOther(id).color = hex(dv.getUint8(o + 4), dv.getUint8(o + 5), dv.getUint8(o + 6));
      }
      break;
    }
    case S.PDEL: if (len >= 5) others.delete(dv.getUint32(1, true)); break;
    case S.DELTA: applyDelta(dv); break;
    case S.ENTER_OK: {
      dlog('enterOk', { vid: dv.getUint32(1, true), role: dv.getUint8(5) });
      const vid = dv.getUint32(1, true), role = dv.getUint8(5), v = vehs.get(vid);
      if (v) {
        me.vid = vid; me.role = role; me.v = 0; me.fall = false; me.para = false; me.vz = 0;
        if (role === 0) { v.driver = me.id; v.v = 0; v.vz = 0; }
      }
      break;
    }
    case S.PROMOTE: {                                   // il guidatore è sceso: ora guido io
      const vid = dv.getUint32(1, true), v = vehs.get(vid);
      if (me.vid === vid) { me.role = 0; if (v) v.driver = me.id; }
      break;
    }
    case 12: me.hookedBy = dv.getUint32(1, true); me.vid = null; me.role = null; me.fall = false; me.para = false; break;   // YOU_HOOKED
    case 13: me.hookedBy = null; me.fall = true; me.para = false; me.vz = 0; me.v = 0; me.chuteT = 0; me.fallStart = me.alt; break;   // YOU_RELEASED
    case 14: { const h = me.vid != null ? vehs.get(me.vid) : null; if (h) h.hookOn = !!dv.getUint8(1); break; }   // HOOK_STATE
    case S.CHAT: if (len > 5) onChatMsg(dv.getUint32(1, true), new TextDecoder().decode(new Uint8Array(buf, 5))); break;
  }
}

// Stato di rete azzerato: serve a ogni caduta/riconnessione, perché il server assegna un NUOVO id
// e ricostruisce da zero chi guida cosa (BUG riconnessione: prima me.vid restava assegnato).
function resetWorld() {
  me.vid = null; me.role = null; me.hookedBy = null; me.fall = false; me.para = false; me.id = null; me.v = 0; me.alt = 0;
  others.clear(); vehs.clear(); lastPos = null;
}
function connect() {
  if (ws) return;
  clearTimeout(retryTimer);
  const sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
  sock.binaryType = 'arraybuffer';
  ws = sock;
  sock.onopen = () => {
    retry = 0; lastPos = null;
    if (curZone == null) { curZone = 1; me.lng = spots[1][0]; me.lat = spots[1][1]; }
    sendZone(curZone); sendPos(true);
  };   // il server non ha nulla di mio: invio subito la posizione
  sock.onmessage = ev => { if (ws === sock && ev.data instanceof ArrayBuffer) onFrame(ev.data); };
  sock.onclose = () => {
    if (ws !== sock) return;                                            // chiusura voluta o socket vecchio
    ws = null; resetWorld();
    if (wantOnline) retryTimer = setTimeout(connect, Math.min(10000, 1000 * 2 ** retry++));   // 1 s, 2 s, 4 s… max 10 s
  };
}

// Clock di rete a 10 Hz su un Web Worker: i timer della pagina vengono rallentati dal browser
// a ~1 Hz quando la scheda è in background, quelli dei Worker di norma no (BUG scheda in background).
// A scheda nascosta il rendering è sospeso, quindi la simulazione prosegue qui senza input ("a motore spento").
let lastNet = performance.now();
function netTick() {
  const now = performance.now(), dt = Math.min(0.25, (now - lastNet) / 1000); lastNet = now;
  if (document.hidden) stepSim(dt, 'ground');
  sendPos(false);                                                       // solo se è cambiato qualcosa
}
(function startNetClock() {
  try {
    const url = URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),100)'], { type: 'text/javascript' }));
    new Worker(url).onmessage = netTick;
  } catch { setInterval(netTick, 100); }
})();
document.addEventListener('visibilitychange', () => {
  keys.clear(); resetTouch();
  if (!document.hidden) {
    last = performance.now(); if (touchOn()) keepAwake();
    if (wantOnline && !ws) { clearTimeout(retryTimer); connect(); }     // tornando in primo piano riprova subito
  }
});

function smoothRemote(o, dt) {
  if (o.lng == null) return;
  const a = Math.min(1, 12 * dt);
  o.lng += (o.tlng - o.lng) * a; o.lat += (o.tlat - o.lat) * a;
  const dh = ((o.th - o.h + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  o.h += dh * a;
  if (o.talt !== undefined) {
    o.alt = (o.alt || 0) + (o.talt - (o.alt || 0)) * a;
    o.pitch = (o.pitch || 0) + (o.tpitch - (o.pitch || 0)) * a;
    o.roll = (o.roll || 0) + (o.troll - (o.roll || 0)) * a;
    o.steer = (o.steer || 0) + (o.tsteer - (o.steer || 0)) * a;
  }
}

// ======== ENTITÀ: posizione sul terreno + animazione ========
function elevAt(lng, lat, fb) {
  if (terrainOn === false) return 0;            // rilievo spento: la mappa è piatta a quota 0
  const e = map.queryTerrainElevation([lng, lat]);
  return e == null ? fb : e;
}
function place(e, st, now, dt) {
  // terreno sotto il modello: ricalcolato ogni 100 ms, non a ogni frame
  if (now - e.zAt >= 100) {
    e.zAt = now;
    if (e.kind === 'car') {
      const d = 2.2, kx = 1 / (M * Math.cos(st.lat * rad)), fx = Math.sin(st.h), fy = Math.cos(st.h);
      const ef = elevAt(st.lng + fx * d * kx, st.lat + fy * d / M, e.z ?? 0);
      const eb = elevAt(st.lng - fx * d * kx, st.lat - fy * d / M, e.z ?? 0);
      e.zRaw = (ef + eb) / 2; e.gpRaw = Math.atan2(ef - eb, 2 * d);
    } else { e.zRaw = elevAt(st.lng, st.lat, e.z ?? 0); e.gpRaw = 0; }
  }
  const z = e.zRaw;
  e.z = (e.z == null || Math.abs(z - e.z) > 30) ? z : e.z + (z - e.z) * Math.min(1, 12 * dt);
  e.gp = (e.gp || 0) + (e.gpRaw - (e.gp || 0)) * Math.min(1, 10 * dt);
  const m = e.model;
  m.yaw.rotation.z = -st.h;
  m.tilt.rotation.set(e.kind === 'car' ? e.gp : (st.pitch || 0), e.kind === 'car' ? 0 : (st.roll || 0), 0);
  m.shadow.visible = V.shadows;
  m.shadow.position.z = -(st.alt || 0) + 0.12;
  m.shadow.material.opacity = Math.max(0.12, 0.35 - (st.alt || 0) / 400);
}
function putEnt(st, kind, color, hidden, always, now, dt, gen) {
  let e = st.ent;
  if (!e) {
    e = { kind, model: BUILD[kind](color), z: null, zAt: -1e9, zRaw: 0, gpRaw: 0, gen: 0, hidden: false, st };
    threeLayer.scene.add(e.model.root); st.ent = e; ents.add(e); if (DBG) dbg.createdEnts++;
  }
  e.gen = gen; e.st = st;
  if (!always && distM(me, st) > (V.drawDist > 0 ? V.drawDist : 1500)) { e.hidden = true; return; }   // lontano: niente calcoli
  e.hidden = hidden;
  place(e, st, now, dt);
  if (e.kind === 'person') e.model.chute.visible = !!st.para;
  if (e.kind === 'heli') e.model.setCable(st.cable || 0, st.alt || 0);
  if (always || V.anim) e.model.update(st, dt, now / 1000);
}
function syncEnts(now, dt, drivingVeh) {
  if (!threeLayer.scene) return;
  const gen = ++genNow;
  putEnt(me, 'person', me.color, !!drivingVeh, true, now, dt, gen);      // il mio personaggio: sempre visibile e animato
  for (const p of others.values()) if (p.lng != null) putEnt(p, 'person', p.color, p.vid != null, false, now, dt, gen);
  for (const v of vehs.values()) if (v.lng != null) putEnt(v, v.type, v.color, false, v.id === me.vid, now, dt, gen);
  for (const e of ents) if (e.gen !== gen) {
    threeLayer.scene.remove(e.model.root);
    e.model.root.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material && o.material.type === 'MeshBasicMaterial') o.material.dispose(); });
    ents.delete(e);
    if (DBG) dbg.disposedEnts++;
  }
}

// ======== LOOP ========
const $speed = $('speed'), $prompt = $('prompt'), $stat = $('stat');
const NAMES = { car: 'auto', plane: 'aereo', heli: 'elicottero' };
let last = performance.now(), lastStat = '';
const surfC = { t: -1e9, lng: 0, lat: 0, v: 'ground' };
function surfaceCached(lng, lat, now) {
  if (now - surfC.t < 200 && Math.hypot((lng - surfC.lng) * M * Math.cos(lat * rad), (lat - surfC.lat) * M) < 1) return surfC.v;
  surfC.t = now; surfC.lng = lng; surfC.lat = lat; surfC.v = surfaceAt(lng, lat);
  return surfC.v;
}
function tick(now) {
  if (V.fpsCap && now - last < 1000 / V.fpsCap - 2) { requestAnimationFrame(tick); return; }
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  if (DBG) { if (dbg.lastT) dbg.frames.push(now - dbg.lastT); dbg.lastT = now; }
  let veh = me.vid != null ? vehs.get(me.vid) : null;
  if (me.vid != null && !veh) me.vid = null;

  pollPad(dt); updateTilt(veh); updateWinch(dt, veh);

  let surf = 'ground';
  if (!(veh && veh.type !== 'car')) surf = surfaceCached(me.lng, me.lat, now);
  veh = stepSim(dt, surf);

  for (const o of others.values()) smoothRemote(o, dt);
  for (const v of vehs.values()) if (v.id !== me.vid || me.role === 1) smoothRemote(v, dt);

  // camera
  const air = veh && veh.type !== 'car', alt = me.alt || 0;
  const zT = camZoom + (veh ? (air ? -1.3 : -0.7) - Math.min(1, Math.abs(me.v) / 80) * 0.6 : 0);   // in volo il centro è il veicolo: niente compensazione di quota
  const pT = air && alt > 5 ? 68 : 78;
  camZ += (zT - camZ) * Math.min(1, 3 * dt); camP += (pT - camP) * Math.min(1, 2 * dt);
  camBearing += (((me.h * 180 / Math.PI - camBearing + 540) % 360) - 180) * Math.min(1, 4 * dt);
  lookPitch = clamp(lookPitch, 5 - camP, 85 - camP);          // l'inclinazione totale resta tra 5° (dall'alto) e 85° (verso l'orizzonte)
  
  if (lookReturning && !document.pointerLockElement) {
    const k = Math.min(1, 6 * dt);
    lookYaw -= lookYaw * k; lookPitch -= lookPitch * k;
    if (Math.abs(lookYaw) < 0.2 && Math.abs(lookPitch) < 0.2) { lookYaw = lookPitch = 0; lookReturning = false; }
  }
  
  camOpt.center[0] = me.lng; camOpt.center[1] = me.lat;
  camOpt.bearing = camBearing + lookYaw; camOpt.pitch = camP + lookPitch; camOpt.zoom = camZ;
  camOpt.padding.top = Math.round(innerHeight * 0.35);
  if (centerFree) {                                            // quota del centro = terreno + altitudine del veicolo
    const ce = veh ? veh.ent : me.ent;
    camOpt.elevation = ((ce && ce.z) || 0) + alt;
  }
  map.jumpTo(camOpt);

  syncEnts(now, dt, veh);
  map.triggerRepaint();

  // HUD
  let label = 'a piedi';
  if (veh) label = NAMES[veh.type] + (me.role === 1 ? ' (passeggero)' : '') + (air ? ` · quota ${Math.round(alt)} m` : '');
  else if (me.fall) label = me.para ? 'paracadute' : 'caduta libera';
  else label = surf === 'road' ? 'strada' : surf === 'water' ? 'acqua' : 'terreno';
  $speed.textContent = `${Math.round(Math.abs(me.v) * 3.6)} km/h · ${label}`;
  const near = veh ? null : nearestVeh();
  const ik = codeLabel(bind.interact.find(Boolean) || '');
  if (veh) { $prompt.style.display = 'block'; $prompt.textContent = `${ik} – scendi`; }
  else if (near && mode === 'game') { $prompt.style.display = 'block'; $prompt.textContent = `${ik} – sali su ${NAMES[near.type]}`; }
  else if (me.fall && !me.para && mode === 'game') { $prompt.style.display = 'block'; $prompt.textContent = `${ik} – apri paracadute`; }
  else $prompt.style.display = 'none';

  if (document.body.classList.contains('touch')) {            // pulsanti a schermo che dipendono dal contesto
    const chuteBtn = !veh && !near && me.fall && !me.para && mode === 'game';
    const showAct = veh ? true : !!((near && mode === 'game') || chuteBtn);
    $tbAct.classList.toggle('hidden', !showAct);
    if (showAct) $tbAct.textContent = veh ? 'Scendi' : (near ? 'Sali' : 'Paracadute');
    $tbUp.classList.toggle('hidden', !air); $tbDown.classList.toggle('hidden', !air);
    $tbSprint.classList.toggle('hidden', !!veh);
  }

  requestAnimationFrame(tick);
}

function updateStatus() {
  const base = wsOpen() ? `● Online: ${others.size + 1}` : '○ Connessione…';
  const note = errNote ? ` · ⚠ ${errNote}` : mapReady ? '' : ' · mappa in caricamento…';
  const st = base + (padName ? ' · 🎮' : '') + note + (unread ? ` · ✉ ${unread} nuovi (${codeLabel(bind.chat.find(Boolean) || '')})` : '');
  if (st !== lastStat) { lastStat = st; $stat.textContent = st; }
  const badge = $('tb-badge'); badge.textContent = unread > 9 ? '9+' : String(unread); badge.classList.toggle('on', unread > 0);
  $('lookhint').style.display = mapReady && mode === 'game' && !chatOpen && !document.pointerLockElement ? 'block' : 'none';
}
setInterval(updateStatus, 400);
if (DBG) {
  dlog('meta', { ua: navigator.userAgent, w: innerWidth, h: innerHeight, dpr: devicePixelRatio, touch: IS_COARSE, note: 'perf ogni 5 s: fps/frameMs = tempo tra frame; renderMs = tempo di three.js; drawCalls = disegni per frame; geometries/textures = memoria GPU di three.js; ents = entità in scena; entCreated/entDisposed = creazioni e rimozioni (se crescono senza tornare, c è una perdita)' });
  setInterval(dbgStats, 5000); setInterval(dbgFlush, 5000); addEventListener('pagehide', dbgFlush);
}
applyControls();      // mostra i comandi touch se serve
if (CT.tilt) startTilt();
connect();            // la rete parte subito, senza aspettare la mappa

addEventListener('pagehide', () => {
  wantOnline = false; clearTimeout(retryTimer);
  const s = ws; ws = null;
  if (s) { try { s.close(1000); } catch {} }
  resetWorld();
});
addEventListener('pageshow', e => { if (e.persisted) { wantOnline = true; retry = 0; connect(); } });   // pagina ripristinata dalla cache
// Lane-level navigation server for Austin.
//   HTTP:  static web client, /api/route, /api/lanes/15/x/y, /api/coverage, /api/sim/*
//   WS:    /ws/car      <- the car sends GPS events (JSON, e.g. every 30 ms); receives the active route
//          /ws/display  -> guidance state for the in-car display / browser
// usage: node server/server.js   (env: PORT=8765, GRAPH=data/graph/austin.json, VALHALLA_URL=http://127.0.0.1:8002)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Graph } from '../web/js/graph.js';
import { Valhalla } from './valhalla.js';
import { Planner } from './planner.js';
import { NavEngine } from './navengine.js';
import { LaneTiles, TILE_Z } from './tiles.js';
import { CarSim, GPS_PROFILES } from './carsim.js';
import { Places, CATEGORIES } from './places.js';
import { CarplayBridge } from './carbridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const PORT = +(process.env.PORT || 8765);
const HOST = process.env.HOST || '127.0.0.1';
const GRAPH = path.resolve(ROOT, process.env.GRAPH || 'data/graph/austin.json');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

let t0 = Date.now();
const data = JSON.parse(fs.readFileSync(GRAPH));
const g = new Graph(data);
log(`graph ${path.relative(ROOT, GRAPH)}: ${g.edges.length} edges, ${g.segments.length} segments (${Date.now() - t0} ms)`);
t0 = Date.now();
const tiles = new LaneTiles(g);
log(`lane tile index: ${tiles.index.size} tiles (${Date.now() - t0} ms)`);
const PLACES = path.resolve(ROOT, process.env.PLACES || 'data/graph/places.json');
let places = null;
if (fs.existsSync(PLACES)) {
  places = new Places(PLACES, { bbox: data.meta.bbox });
  log(`place index: ${places.items.length} places (${places.loadMs} ms)${places.online ? ', online fallback on' : ''}`);
} else log(`no place index at ${path.relative(ROOT, PLACES)} (tools/build_places.py) — search disabled`);
const valhalla = new Valhalla();
const planner = new Planner(g, valhalla);
const engine = new NavEngine(g, planner);
let sim = null;

// carplayd's live car events (carplay project): CARPLAY_EVENTS=host:port, or "off"
let bridge = null;
if (process.env.CARPLAY_EVENTS !== 'off') {
  const [h, p] = (process.env.CARPLAY_EVENTS || '127.0.0.1:5290').split(':');
  bridge = new CarplayBridge(engine, { host: h, port: +p || 5290, log }).start();
}

// pages reload themselves when they reconnect to a newer server (e.g. the car's window after an update)
const VERSION = Date.now().toString(36);
const displays = new Set();
const cars = new Set();
const send = (ws, msg) => ws.readyState === 1 && ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
const broadcast = (set, msg) => {
  const s = JSON.stringify(msg);
  for (const ws of set) send(ws, s);
};

engine.on('state', (st) => broadcast(displays, { type: 'nav', ...st }));
engine.on('route', (rec, reason) => {
  // each display gets the route drawn at its own lane scale
  for (const ws of displays) send(ws, { type: 'route', reason, route: rec ? planner.view(rec, ws.xs) : null });
  broadcast(cars, { type: 'route', reason, route: rec ? rec.json : null });
  if (rec) log(`route #${rec.id} (${reason}) via ${rec.router}${rec.json.destination ? ` to "${rec.json.destination.name}"` : ''}: ${(rec.rt.length / 1000).toFixed(2)} km, ${rec.rt.legs.length} edges, ${rec.ms} ms${rec.note ? ' — ' + rec.note : ''}`);
});
engine.on('rerouting', () => broadcast(displays, { type: 'rerouting' }));
engine.on('pending', (info) => broadcast(displays, { type: 'pending', pending: info }));
if (bridge) {
  bridge.on('status', (st) => broadcast(displays, { type: 'car', ...st }));
  setInterval(() => broadcast(displays, { type: 'car', ...bridge.status() }), 2000);
}

// The destination survives a server restart (an update, a crash): saved here and resumed at start-up,
// so the car keeps its guidance. Only destinations picked by name (the car app, search) are kept.
const DEST_FILE = path.resolve(ROOT, process.env.DEST_FILE || 'data/state/destination.json');
const DEST_MAX_AGE_MS = 3 * 3600 * 1000;
function saveDestination(d) {
  try {
    if (!d || !d.name) return fs.rmSync(DEST_FILE, { force: true });
    fs.mkdirSync(path.dirname(DEST_FILE), { recursive: true });
    fs.writeFileSync(DEST_FILE, JSON.stringify({ ...d, savedAt: Date.now() }));
  } catch (err) {
    log('could not save the destination:', err.message);
  }
}
let arrivedAt = null;
engine.on('route', (rec) => {
  arrivedAt = null;
  const d = rec && rec.json.destination;
  saveDestination(d ? { ll: d.ll, name: d.name, detail: d.detail || '', router: rec.router === 'builtin' ? 'builtin' : 'valhalla' } : null);
});
engine.on('pending', (info) => info && saveDestination({ ll: info.ll, name: info.name, detail: info.detail, router: engine.pending?.router || 'valhalla' }));
engine.on('state', (st) => {
  if (st.arrived && engine.route && arrivedAt !== engine.route.id) {
    arrivedAt = engine.route.id;
    saveDestination(null); // there: nothing to resume
  }
});
try {
  const d = JSON.parse(fs.readFileSync(DEST_FILE, 'utf8'));
  const to = Date.now() - d.savedAt < DEST_MAX_AGE_MS && Array.isArray(d.ll) ? g.snap(d.ll, 400, { routable: true }) || g.snap(d.ll) : null;
  if (to) {
    engine.setPending({ to, ll: d.ll, name: d.name, detail: d.detail, router: d.router }, 'resuming after a restart');
    log(`resuming the destination "${d.name}" (saved ${Math.round((Date.now() - d.savedAt) / 60000)} min ago)`);
  } else saveDestination(null);
} catch {
  // nothing saved
}

/** lane drawing scale requested by a display (1 = true width; the car app uses ~1.8) */
const laneScale = (v) => Math.max(1, Math.min(2.5, Math.round((Number(v) || 1) * 10) / 10));

/** where search results are ranked from: the car, else the caller's map centre */
function nearPoint(url) {
  const n = url.searchParams.get('near');
  if (n) {
    const ll = n.split(',').map(Number);
    if (ll.length === 2 && ll.every(Number.isFinite)) return ll;
  }
  return engine.lastFix ? engine.lastFix.ll : null;
}
engine.on('error', (err) => {
  log('nav error:', err.message);
  broadcast(displays, { type: 'error', message: err.message });
});

function stopSim() {
  if (sim) {
    const s = sim;
    sim = null;
    s.onDone = null;
    s.stop();
    broadcast(displays, { type: 'sim', running: false });
  }
}

// ---------------------------------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

function reply(req, res, status, body, type = 'application/json') {
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-store' };
  if (buf.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    buf = zlib.gzipSync(buf);
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(status, headers);
  res.end(buf);
}

/** lane tiles and coverage: cached by the browser until the server restarts (new code or data) */
function replyGzip(req, res, gz) {
  const etag = `"${VERSION}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    return res.end();
  }
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-cache', ETag: etag });
    res.end(gz);
  } else reply(req, res, 200, zlib.gunzipSync(gz));
}

async function readJSON(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1e6) throw Object.assign(new Error('body too large'), { status: 413 });
  }
  return body ? JSON.parse(body) : {};
}

async function api(req, res, url) {
  const p = url.pathname;
  if (p === '/api/meta' && req.method === 'GET') {
    return reply(req, res, 200, {
      bbox: data.meta.bbox, stats: data.meta.stats, city: data.meta.city || null, osm_base: data.meta.osm_base,
      valhalla: await valhalla.available(), route: engine.route ? engine.route.json : null, sim: !!sim, gpsProfiles: GPS_PROFILES,
      search: !!places, categories: Object.fromEntries(Object.entries(CATEGORIES).map(([k, v]) => [k, v.label])),
      car: bridge ? bridge.status() : null, carFix: engine.lastFix || null,
    });
  }
  if (p === '/api/search' && req.method === 'GET') {
    if (!places) return reply(req, res, 503, { error: 'search index not built (tools/build_places.py)' });
    const q = (url.searchParams.get('q') || '').slice(0, 120);
    const out = await places.search(q, nearPoint(url), Math.min(20, +url.searchParams.get('limit') || 8), url.searchParams.get('online') === '1');
    return reply(req, res, 200, { q, ...out });
  }
  if (p === '/api/nearby' && req.method === 'GET') {
    if (!places) return reply(req, res, 503, { error: 'search index not built' });
    const near = nearPoint(url);
    if (!near) return reply(req, res, 409, { error: 'No position yet' });
    return reply(req, res, 200, { cat: url.searchParams.get('cat'), results: places.nearby(url.searchParams.get('cat'), near, 10) });
  }
  if (p === '/api/route' && req.method === 'POST') {
    const body = await readJSON(req);
    stopSim();
    const router = body.router === 'builtin' ? 'builtin' : 'valhalla';
    let rec;
    const destName = body.name ? String(body.name).slice(0, 120) : null;
    const xs = laneScale(body.xs);
    if (body.from === 'car') {
      // from where the car is, in the direction it is driving. If it is not on a road yet (in a
      // building or garage, no GPS fix), keep the destination and start once it is.
      const fix = engine.lastFix;
      const toSnap = Array.isArray(body.to) ? g.snap(body.to, 400, { routable: true }) || g.snap(body.to) : null;
      if (!toSnap) return reply(req, res, 400, { error: 'The destination is not near a road in Austin' });
      const start = fix && engine.onRoadSnap(fix.ll, fix.heading, fix.speed, fix.accuracy);
      if (!start) {
        const reason = fix ? 'not on a road yet' : 'no GPS fix yet';
        engine.setPending({ to: toSnap, ll: body.to, name: destName, detail: body.detail || '', router }, reason);
        log(`destination "${destName || body.to}" pending: ${reason}${fix ? ` (car at ${fix.ll.map((v) => v.toFixed(5))}, ±${fix.accuracy ?? '?'} m)` : ''}`);
        return reply(req, res, 202, { pending: true, reason, destination: engine.pendingInfo() });
      }
      const moving = (fix.speed ?? 0) > 1.5 ? fix.heading : null;
      try {
        rec = await planner.plan({ fromDirected: { edge: start.edge, s: start.s }, heading: moving, to: toSnap, router });
      } catch (err) {
        log(`route from car ${fix.ll.map((v) => v.toFixed(5))} to "${destName || body.to}" ${body.to} failed: ${err.message}`);
        throw err;
      }
    } else {
      rec = await planner.plan({ from: body.from, to: body.to, router });
    }
    if (destName) rec.json.destination = { name: destName, detail: body.detail || '', ll: body.to };
    engine.setRoute(rec, 'new');
    return reply(req, res, 200, planner.view(rec, xs));
  }
  if (p === '/api/route' && req.method === 'DELETE') {
    stopSim();
    engine.clearRoute();
    return reply(req, res, 200, { ok: true });
  }
  let m = p.match(/^\/api\/lanes\/(\d+)\/(\d+)\/(\d+)(?:\.json)?$/);
  if (m && req.method === 'GET') {
    if (+m[1] !== TILE_Z) return reply(req, res, 400, { error: `only z${TILE_Z} tiles` });
    return replyGzip(req, res, tiles.get(+m[2], +m[3], laneScale(url.searchParams.get('xs'))));
  }
  if (p === '/api/coverage' && req.method === 'GET') return replyGzip(req, res, tiles.coverage());
  if (p === '/api/sim/start' && req.method === 'POST') {
    const body = await readJSON(req);
    if (!engine.route) return reply(req, res, 400, { error: 'Plan a route first' });
    stopSim();
    // restart the active route from its beginning so the car starts at A
    const fresh = engine.route;
    engine.setRoute(fresh, 'new');
    const prof = GPS_PROFILES[body.gps] || GPS_PROFILES.phone;
    sim = new CarSim({
      url: `ws://127.0.0.1:${PORT}/ws/car`, g, log,
      hz: Math.max(1, Math.min(100, +body.hz || 33)), speedup: Math.max(0.25, Math.min(20, +body.speedup || 3)),
      noise: prof.noise, driver: body.driver === 'late' ? 'late' : 'ideal', detour: !!body.detour,
    });
    sim.onDone = () => {
      sim = null;
      broadcast(displays, { type: 'sim', running: false, finished: true });
    };
    sim.start();
    broadcast(displays, { type: 'sim', running: true });
    return reply(req, res, 200, { ok: true });
  }
  if (p === '/api/sim/stop' && req.method === 'POST') {
    stopSim();
    return reply(req, res, 200, { ok: true });
  }
  return reply(req, res, 404, { error: 'not found' });
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/car' || rel === '/car/') rel = '/car.html'; // the in-car app (Chrome --app window)
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(WEB, rel));
  if (!file.startsWith(WEB + path.sep)) return reply(req, res, 403, { error: 'forbidden' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return reply(req, res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else serveStatic(req, res, url);
  } catch (err) {
    log('error', req.method, url.pathname, err.message);
    if (!res.headersSent) reply(req, res, err.status || 500, { error: err.message });
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const { pathname, searchParams } = new URL(req.url, 'http://x');
  if (pathname !== '/ws/car' && pathname !== '/ws/display') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    const role = pathname === '/ws/car' ? 'car' : 'display';
    ws.xs = laneScale(searchParams.get('xs')); // the display's lane scale (see /api/lanes)
    (role === 'car' ? cars : displays).add(ws);
    log(`${role} connected (${cars.size} car, ${displays.size} display)`);
    const route = engine.route ? (role === 'car' ? engine.route.json : planner.view(engine.route, ws.xs)) : null;
    send(ws, { type: 'hello', role, version: VERSION, route, pending: engine.pendingInfo(), sim: !!sim, last: engine.last || null });
    ws.on('message', (raw) => {
      if (role !== 'car') return;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.type === 'gps') engine.onGps(msg);
      else if (msg.type === 'speed') engine.onSpeed(msg);
    });
    ws.on('close', () => {
      (role === 'car' ? cars : displays).delete(ws);
      log(`${role} disconnected`);
    });
  });
});

// smooth guidance between GPS fixes (real cars often send 1 Hz): ~30 predicted states per second
// (any source: WebSocket cars and carplayd's event stream alike)
setInterval(() => {
  if (engine.lastRecv != null && Date.now() - engine.lastRecv < 3000) engine.predict();
}, 33);

server.listen(PORT, HOST, async () => {
  log(`listening on http://${HOST}:${PORT}  (car GPS: ws://${HOST}:${PORT}/ws/car)`);
  log(`Valhalla at ${valhalla.url}: ${(await valhalla.available()) ? 'up' : 'NOT reachable — built-in router will be used'}`);
});

/* global maplibregl */
// In-car app (opened by the carplay project's Car Home tile as a Chrome --app window).
// Position comes from the car itself: carplayd's event stream -> nav server -> /ws/display.
import { setOrigin, toXY, Line } from './geo.js';
import { makeNav } from './nav.js';
import { addRoadLayers, addRouteLayers, setRoute, setRouteDone } from './layers.js';
import { LaneTileLoader } from './tiles.js';
import { LiveView } from './live.js';
import { UI, fmtDist, fmtTime } from './ui.js';

const params = new URLSearchParams(location.search);
// lane scale: lanes drawn wider than real so the lane to take is obvious at a glance (Gaode-style)
const XS = Math.max(1, Math.min(2.5, +(params.get('lanes') || 1.8)));
const STYLE = 'https://tiles.openfreemap.org/styles/positron';
const $ = (id) => document.getElementById(id);
const S = { meta: null, route: null, carFix: null, follow: true, preview: false, chip: null };
window.app = { S };

const ICON = { fuel: '⛽', parking: 'P', restaurant: '🍴', fast_food: '🍔', cafe: '☕', charging_station: '⚡', supermarket: '🛒', house: '⌂', street: '⟋' };

class CarUI extends UI {
  clearRoute() {
    this.banner.hidden = true;
    this.lastBannerKey = '';
    $('eta').hidden = true;
  }

  renderRoute() {}

  hint(text) {
    toast(text.replace(/<[^>]+>/g, ''));
  }

  freeHint() {
    return 'Free drive · tap Where to? to navigate';
  }

  updateHud(st) {
    if (st.mode !== 'route' || !S.route || S.preview) return;
    $('eta').hidden = false;
    const arrive = new Date(Date.now() + st.eta * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    $('eta-time').textContent = fmtTime(st.eta);
    $('eta-rest').textContent = `${fmtDist(st.remaining)} · arrive ${arrive}${S.route.json.destination ? ` · ${S.route.json.destination.name}` : ''}`;
  }
}
const ui = new CarUI();
ui.laneSize = 46; // big lane icons in the banner

let toastTimer = null;
function toast(text, ms = 3500) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), ms);
}

async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

const map = new maplibregl.Map({
  container: 'map', style: STYLE, center: [-97.7431, 30.2672], zoom: 14,
  maxPitch: 70, attributionControl: { compact: true, customAttribution: '© OpenStreetMap, City of Austin' },
  fadeDuration: 0, // signs and arrows appear at once, not fading in each time their tiles update
  canvasContextAttributes: { preserveDrawingBuffer: params.has('shot') },
});
window.app.map = map;

function setFollow(on) {
  S.follow = on;
  if (S.live) S.live.follow = on;
  $('b-recenter').hidden = on;
  if (!on) map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
}

function routeView(json) {
  const line = new Line(json.ll.map(toXY));
  return { json, line, nav: makeNav({ legs: json.legs }, json.plan, { line, legRanges: json.legRanges }) };
}

function showRoute(json, { preview = false } = {}) {
  S.route = routeView(json);
  S.live.setRoute(S.route);
  setRoute(map, json.ll);
  setRouteDone(map, null);
  $('b-search').hidden = true;
  $('b-end').hidden = preview;
  S.preview = preview;
  if (preview) {
    setFollow(false);
    ui.clearRoute(); // no turn-by-turn while choosing
    const d = json.destination || {};
    $('p-title').textContent = d.name || 'Destination';
    $('p-detail').textContent = d.detail || '';
    $('p-stats').innerHTML = `${fmtTime(json.time)} <span>· ${fmtDist(json.length)} · via ${json.router === 'valhalla' ? 'Valhalla' : 'built-in router'}</span>`;
    $('preview').hidden = false;
    $('eta').hidden = true;
    const xs = json.ll.map((p) => p[0]);
    const ys = json.ll.map((p) => p[1]);
    map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], {
      padding: { top: 40, bottom: 40, left: Math.min(460, window.innerWidth * 0.48), right: 40 }, pitch: 0, bearing: 0, duration: params.has('shot') ? 0 : 800,
    });
  } else {
    $('preview').hidden = true;
    ui.updateBanner(S.route.nav.state(0));
  }
}

/** destination kept until the car is on a road (in a building, garage, no GPS yet) */
function showPending(p) {
  S.route = null;
  S.preview = false;
  S.pending = p;
  setRoute(map, null);
  $('p-title').textContent = p.name || 'Destination';
  $('p-detail').textContent = p.detail || '';
  $('p-stats').innerHTML = `Waiting for a road <span>· ${p.dist != null ? `${fmtDist(p.dist)} away · ` : ''}guidance starts as soon as you drive onto a road</span>`;
  $('p-go').hidden = true;
  $('preview').hidden = false;
  $('b-search').hidden = true;
  $('b-end').hidden = true;
}

function clearRoute() {
  S.pending = null;
  $('p-go').hidden = false;
  S.route = null;
  S.preview = false;
  S.live.setRoute(null);
  setRoute(map, null);
  setRouteDone(map, null);
  ui.clearRoute();
  $('preview').hidden = true;
  $('b-end').hidden = true;
  $('b-search').hidden = false;
}

// ---- search ---------------------------------------------------------------------------------
function nearParam() {
  const ll = S.carFix || [map.getCenter().lng, map.getCenter().lat];
  return `${ll[0].toFixed(5)},${ll[1].toFixed(5)}`;
}

function renderResults(list, emptyText) {
  const ul = $('results');
  if (!list.length) {
    ul.innerHTML = `<li class="r-empty">${emptyText}</li>`;
    return;
  }
  ul.innerHTML = '';
  for (const r of list) {
    const li = document.createElement('li');
    const ico = ICON[r.kind] || (r.cat === 'address' ? ICON.house : r.cat === 'street' ? ICON.street : '📍');
    li.innerHTML = `<div class="r-ico">${ico}</div><div class="r-main"><div class="r-name"></div><div class="r-detail"></div></div><div class="r-dist">${r.dist != null ? fmtDist(r.dist) : ''}</div>`;
    li.querySelector('.r-name').textContent = r.name;
    li.querySelector('.r-detail').textContent = r.detail + (r.source === 'online' ? ' · online' : '');
    li.addEventListener('click', () => choose(r));
    ul.appendChild(li);
  }
}

let searchSeq = 0;
let searchTimer = null;
async function runSearch(online = false) {
  const q = $('q').value;
  const seq = ++searchSeq;
  if (q.trim().length < 2) {
    renderResults([], 'Type an address, a place or a business');
    return;
  }
  try {
    const j = await api(`/api/search?q=${encodeURIComponent(q)}&near=${nearParam()}&limit=10${online ? '&online=1' : ''}`);
    if (seq === searchSeq) renderResults(j.results, 'No match in Austin');
  } catch (err) {
    if (seq === searchSeq) renderResults([], err.message);
  }
}

async function runCategory(cat, btn) {
  document.querySelectorAll('.chips button').forEach((b) => b.classList.toggle('on', b === btn));
  try {
    const j = await api(`/api/nearby?cat=${cat}&near=${nearParam()}`);
    renderResults(j.results, 'Nothing nearby');
  } catch (err) {
    renderResults([], err.message);
  }
}

function openSearch() {
  $('sheet').hidden = false;
  $('q').value = '';
  renderResults([], 'Type an address, a place or a business');
  setTimeout(() => $('q').focus(), 50); // brings up the on-screen keyboard in the car session
}

function closeSearch() {
  $('sheet').hidden = true;
  $('q').blur();
}

async function choose(place) {
  closeSearch();
  // always from the car: if it has no fix yet or is not on a road, the server keeps the destination
  // and starts guidance once the car is on a road
  const from = S.carFix || !params.has('mapstart') ? 'car' : [map.getCenter().lng, map.getCenter().lat];
  try {
    const json = await api('/api/route', { method: 'POST', body: { from, to: place.ll, name: place.name, detail: place.detail, xs: XS, router: S.meta.valhalla ? 'valhalla' : 'builtin' } });
    if (json.pending) {
      showPending(json.destination);
      return;
    }
    json.destination = { ...(json.destination || {}), name: place.name, detail: place.detail };
    showRoute(json, { preview: true });
  } catch (err) {
    toast(err.message);
  }
}

// ---- live updates from the server -----------------------------------------------------------
function carChip(st) {
  const chip = $('carchip');
  let cls = 'off';
  let text = 'Car not connected';
  if (st && st.connected) {
    if (st.state === 'sensors') {
      cls = 'ok';
      text = 'Car GPS';
    } else if (st.state === 'linked') {
      cls = 'wait';
      text = 'Car linked · waiting for GPS';
    } else {
      cls = 'wait';
      text = `Car: ${st.state}`;
    }
  } else if (S.lastNavAt && Date.now() - S.lastNavAt < 3000) {
    cls = 'ok'; // GPS from another source (simulator / WebSocket car)
    text = 'GPS';
  } else if (st) text = 'carplayd not running';
  if (S.hz && cls === 'ok') text += ` · ${S.hz} Hz`;
  chip.className = `chip ${cls}`;
  chip.querySelector('span').textContent = text;
}

function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/display?xs=${XS}`);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'hello') {
      // a newer server (updated code): load the new page, the car's window has no reload button
      if (S.version && msg.version && msg.version !== S.version) return location.reload();
      S.version = msg.version;
      if (msg.route) showRoute(msg.route);
      else if (msg.pending) showPending(msg.pending);
      if (msg.last) S.live.onNav(msg.last);
    } else if (msg.type === 'pending') {
      if (msg.pending) showPending(msg.pending);
    } else if (msg.type === 'route') {
      if (!msg.route) clearRoute();
      else if (!S.route || S.route.json.id !== msg.route.id) {
        const keep = S.route && S.route.json.destination;
        if (keep && !msg.route.destination) msg.route.destination = keep;
        const wasPending = !!S.pending;
        S.pending = null;
        $('p-go').hidden = false;
        showRoute(msg.route, { preview: false });
        if (msg.reason === 'reroute') toast('Rerouting from your position');
        if (msg.reason === 'start' || wasPending) {
          setFollow(true);
          toast('You are on the road — guidance started');
        }
      }
    } else if (msg.type === 'nav') {
      S.carFix = msg.raw;
      S.hz = msg.hz;
      if (!S.lastNavAt || Date.now() - S.lastNavAt > 2000) setTimeout(() => carChip(S.chip), 0);
      S.lastNavAt = Date.now();
      if (!S.preview) S.live.onNav(msg);
      if (S.pending && msg.pending && msg.pending.dist != null) $('p-stats').querySelector('span').textContent = `· ${fmtDist(msg.pending.dist)} away · ${msg.pending.reason}`;
      if (msg.arrived && S.route) toast('You have arrived', 6000);
    } else if (msg.type === 'car') {
      S.chip = msg;
      carChip(msg);
    }
  };
  ws.onclose = () => setTimeout(connect, 1500);
}

// ---- wiring -----------------------------------------------------------------------------------
$('b-search').addEventListener('click', openSearch);
$('s-close').addEventListener('click', closeSearch);
$('q').addEventListener('input', () => {
  document.querySelectorAll('.chips button').forEach((b) => b.classList.remove('on'));
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 200);
});
$('q').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = $('results').querySelector('li:not(.r-empty)');
    if (first) first.click();
    else runSearch(true); // nothing offline: ask the online geocoder once
  }
});
$('b-recenter').addEventListener('click', () => setFollow(true));
$('b-end').addEventListener('click', async () => {
  await api('/api/route', { method: 'DELETE' }).catch(() => {});
  clearRoute();
  setFollow(true);
});
$('p-cancel').addEventListener('click', async () => {
  await api('/api/route', { method: 'DELETE' }).catch(() => {});
  clearRoute();
  setFollow(true);
});
$('p-go').addEventListener('click', () => {
  S.preview = false;
  $('preview').hidden = true;
  $('b-end').hidden = false;
  setFollow(true);
  ui.updateBanner(S.route.nav.state(0));
  if (!S.carFix) toast('Waiting for the car\'s GPS…');
});
map.on('dragstart', () => setFollow(false));

map.on('load', async () => {
  S.meta = await api('/api/meta');
  const [s, w, n, e] = S.meta.bbox;
  setOrigin((w + e) / 2, (s + n) / 2);
  const firstSymbol = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
  const empty = { type: 'FeatureCollection', features: [] };
  addRoadLayers(map, { asphalt: empty, solid: empty, dashed: empty, arrows: empty, controls: empty, ctlnodes: empty }, firstSymbol, { xs: XS });
  addRouteLayers(map, firstSymbol, { carpet: true, xs: XS });
  // the car's view reaches ~1 km ahead: the 3x3 tiles around it (each change re-sends them all)
  S.tiles = new LaneTileLoader(map, { xs: XS, radius: 1, border: 0 });
  // traffic controls only around the car: hundreds of far-off signs crowd the horizon at this pitch
  S.live = new LiveView(map, ui, { laneZoom: true, focus: (ll) => S.tiles.setFocus(ll, 320) });
  if (!params.has('debug')) map.setLayoutProperty('gps-trail', 'visibility', 'none');
  S.live.follow = true;
  S.tiles.update();
  $('chips').innerHTML = Object.entries(S.meta.categories || {}).map(([k, label]) => `<button data-cat="${k}">${label}</button>`).join('');
  $('chips').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => runCategory(b.dataset.cat, b)));
  carChip(S.meta.car);
  if (S.meta.carFix) {
    S.carFix = S.meta.carFix.ll;
    map.jumpTo({ center: S.carFix, zoom: 17 });
  }
  connect();
  if (params.has('q')) {
    openSearch();
    $('q').value = params.get('q');
    await runSearch();
    if (params.get('pick') != null) $('results').querySelectorAll('li')[+params.get('pick')]?.click();
  }
  setTimeout(() => document.body.setAttribute('data-ready', '1'), 2500);
});

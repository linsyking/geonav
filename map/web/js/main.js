/* global maplibregl */
import { setOrigin, toLL, toXY, Line } from './geo.js';
import { makeNav } from './nav.js';
import { addRoadLayers, addRouteLayers, setRoute, setRouteDone, setCoverage, COVERAGE_COLOR } from './layers.js';
import { LaneTileLoader } from './tiles.js';
import { LiveView } from './live.js';
import { UI } from './ui.js';

const PRESETS = [
  { name: 'UT Tower → Convention Center', sub: 'downtown grid, turn bays', a: [-97.7417, 30.2873], b: [-97.74, 30.2638] },
  { name: 'Domain → Downtown', sub: 'MoPac / I-35, freeway lanes and exits', a: [-97.7253, 30.4021], b: [-97.7431, 30.2672] },
  { name: 'Airport → UT', sub: 'SH-71 / US-183, long freeway run', a: [-97.6664, 30.2025], b: [-97.7394, 30.2849] },
  { name: 'Mueller → Zilker', sub: 'arterials across town', a: [-97.7046, 30.2984], b: [-97.7726, 30.2669] },
];

const params = new URLSearchParams(location.search);
const ui = new UI();
const $ = (id) => document.getElementById(id);
const S = { meta: null, a: null, b: null, route: null, live: null, simRunning: false };
window.app = { S };

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/positron',
  center: [-97.7425, 30.2735],
  zoom: 13,
  maxPitch: 75,
  attributionControl: { compact: true, customAttribution: 'Lanes: © OpenStreetMap contributors, City of Austin' },
  canvasContextAttributes: { preserveDrawingBuffer: params.has('shot') },
});
window.app.map = map;
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'imperial' }), 'bottom-right');

async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

function pinEl(label, cls) {
  const el = document.createElement('div');
  el.className = `pin ${cls}`;
  el.innerHTML = `<span>${label}</span>`;
  return el;
}

function setPin(which, ll) {
  if (S[which]) S[which].marker.remove();
  S[which] = null;
  if (!ll) return;
  const marker = new maplibregl.Marker({ element: pinEl(which === 'a' ? 'A' : 'B', which), draggable: true, anchor: 'bottom' }).setLngLat(ll).addTo(map);
  marker.on('dragend', () => {
    const p = marker.getLngLat();
    S[which].ll = [p.lng, p.lat];
    if (S.a && S.b) requestRoute({ fit: false });
  });
  S[which] = { ll, marker };
}

/** client-side view of a server route: geometry line + nav state helper */
function routeView(json) {
  const line = new Line(json.ll.map(toXY));
  return { json, line, nav: makeNav({ legs: json.legs }, json.plan, { line, legRanges: json.legRanges }) };
}

function showRoute(json, { fit = true } = {}) {
  S.route = routeView(json);
  S.live.setRoute(S.route);
  setRoute(map, json.ll);
  setRouteDone(map, null);
  ui.renderRoute(json, { onStepClick: focusManeuver });
  ui.updateBanner(S.route.nav.state(0));
  $('btn-sim').disabled = false;
  if (fit) {
    map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
    const xs = json.ll.map((p) => p[0]);
    const ys = json.ll.map((p) => p[1]);
    map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: { top: 230, bottom: 60, left: 60, right: 60 }, pitch: 0, bearing: 0, duration: params.has('shot') ? 0 : 900 });
  }
}

function clearRouteUI() {
  S.route = null;
  S.live.setRoute(null);
  S.live.stop();
  setRoute(map, null);
  ui.clearRoute();
  $('btn-sim').disabled = true;
}

async function requestRoute({ fit = true } = {}) {
  ui.hint('Planning route…');
  try {
    const json = await api('/api/route', { method: 'POST', body: { from: S.a.ll, to: S.b.ll, router: $('router').value } });
    showRoute(json, { fit });
    ui.hint('Route ready. Press <b>Simulate car</b> to stream GPS events, or connect a real car to <code>/ws/car</code>.');
  } catch (err) {
    clearRouteUI();
    ui.hint(`⚠ ${err.message}. Drag a pin or click elsewhere.`);
  }
}

function focusManeuver(m, idx) {
  if (!S.route) return;
  S.live.follow = false;
  $('tog-follow').checked = false;
  const d = Math.max(0, S.route.nav.mPos[idx] - 40);
  const { line } = S.route;
  const p = line.at(Math.min(line.length, d + 25)).p;
  const q = line.at(d).p;
  const brg = (Math.atan2(p[0] - q[0], p[1] - q[1]) * 180) / Math.PI;
  map.flyTo({ center: toLL(p), zoom: 18.6, pitch: 55, bearing: brg, duration: params.has('shot') ? 0 : 1400, padding: { top: 200, bottom: 0, left: 0, right: 0 } });
  ui.updateBanner(S.route.nav.state(d));
}

async function runPreset(i) {
  const p = PRESETS[i];
  if (!p) return;
  setPin('a', p.a);
  setPin('b', p.b);
  await requestRoute();
}

function renderPresets() {
  $('presets').innerHTML = PRESETS.map((p, i) => `<button class="preset" data-i="${i}"><b>${p.name}</b><span>${p.sub}</span></button>`).join('');
  $('presets').querySelectorAll('.preset').forEach((b) => b.addEventListener('click', () => runPreset(+b.dataset.i)));
}

function setSimRunning(on) {
  S.simRunning = on;
  $('btn-sim').textContent = on ? '■ Stop car' : '▶ Simulate car';
  $('btn-sim').classList.toggle('stop', on);
  document.body.classList.toggle('driving', on);
}

async function toggleSim() {
  if (S.simRunning) {
    await api('/api/sim/stop', { method: 'POST' });
    setSimRunning(false);
    return;
  }
  S.live.follow = $('tog-follow').checked;
  await api('/api/sim/start', {
    method: 'POST',
    body: { gps: $('sim-gps').value, driver: $('sim-driver').value, detour: $('sim-detour').checked, speedup: +$('sim-speed').value, hz: 33 },
  });
  setSimRunning(true);
  ui.hint('The car simulator sends a GPS event every 30 ms to <code>/ws/car</code>; the guidance is computed by the server from those events.');
}

function connectDisplay() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/display`);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'hello') {
      if (S.version && msg.version && msg.version !== S.version) return location.reload();
      S.version = msg.version;
      if (msg.route && (!S.route || S.route.json.id !== msg.route.id)) showRoute(msg.route, { fit: !params.has('preset') });
      setSimRunning(!!msg.sim);
    } else if (msg.type === 'route') {
      if (!msg.route) clearRouteUI();
      else if (!S.route || S.route.json.id !== msg.route.id) {
        showRoute(msg.route, { fit: false });
        if (msg.reason === 'reroute') ui.hint('Rerouted from the car\'s position.');
      }
    } else if (msg.type === 'nav') {
      S.live.onNav(msg);
    } else if (msg.type === 'sim') {
      setSimRunning(msg.running);
      if (msg.finished) ui.hint('Simulation finished.');
    } else if (msg.type === 'error') {
      ui.hint(`⚠ ${msg.message}`);
    }
  };
  ws.onclose = () => setTimeout(connectDisplay, 1500);
}

map.on('click', (e) => {
  if (!S.meta || S.simRunning) return;
  const ll = [e.lngLat.lng, e.lngLat.lat];
  if (!S.a || S.b) {
    setPin('b', null);
    setPin('a', ll);
    clearRouteUI();
    api('/api/route', { method: 'DELETE' }).catch(() => {});
    ui.hint('Now click a <b>destination</b>.');
  } else {
    setPin('b', ll);
    requestRoute();
  }
});

$('btn-sim').addEventListener('click', () => toggleSim().catch((err) => ui.hint(`⚠ ${err.message}`)));
$('btn-clear').addEventListener('click', async () => {
  await api('/api/route', { method: 'DELETE' }).catch(() => {});
  setSimRunning(false);
  clearRouteUI();
  setPin('a', null);
  setPin('b', null);
  map.easeTo({ pitch: 0, bearing: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 } });
  ui.hint('Click the map to set a <b>start</b> point, or pick a demo route.');
});
$('router').addEventListener('change', () => S.a && S.b && requestRoute({ fit: false }));
$('tog-follow').addEventListener('change', (e) => {
  S.live.follow = e.target.checked;
  if (!e.target.checked) map.easeTo({ pitch: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 } });
});
$('tog-coverage').addEventListener('change', async (e) => {
  const on = e.target.checked;
  if (on && !map.getSource('coverage')) {
    const data = await (await fetch('/api/coverage')).json();
    map.addSource('coverage', { type: 'geojson', data });
    map.addLayer({ id: 'coverage', type: 'line', source: 'coverage', maxzoom: 15, layout: { 'line-cap': 'round' }, paint: { 'line-color': COVERAGE_COLOR, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 14, 3] } }, 'route-casing');
  }
  if (map.getLayer('coverage')) map.setLayoutProperty('coverage', 'visibility', on ? 'visible' : 'none');
  setCoverage(map, on);
  $('legend').hidden = !on;
});

map.on('load', async () => {
  S.meta = await api('/api/meta');
  const [s, w, n, e] = S.meta.bbox;
  setOrigin((w + e) / 2, (s + n) / 2); // same local projection as the server
  const firstSymbol = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
  const empty = { type: 'FeatureCollection', features: [] };
  addRoadLayers(map, { asphalt: empty, solid: empty, dashed: empty, arrows: empty, controls: empty, ctlnodes: empty }, firstSymbol);
  addRouteLayers(map, firstSymbol);
  map.addSource('area', { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } } });
  map.addLayer({ id: 'area', type: 'line', source: 'area', paint: { 'line-color': '#1a73e8', 'line-width': 1.2, 'line-dasharray': [3, 2], 'line-opacity': 0.5 } });
  map.setMaxBounds([[w - 0.08, s - 0.06], [e + 0.08, n + 0.06]]);
  S.tiles = new LaneTileLoader(map);
  S.live = new LiveView(map, ui);
  S.tiles.update();

  const st = S.meta.stats;
  const city = S.meta.city;
  $('data-info').innerHTML = `${st.edges.toLocaleString()} directed road edges in Austin · ${st.edges_with_turn_lanes.toLocaleString()} approaches with OSM lane arrows`
    + (city ? ` · +${city.filled_from_city.toLocaleString()} from City of Austin markings (OSM and City agree on ${Math.round((100 * city.compared_agree) / (city.compared_agree + city.compared_differ))}% of ${(city.compared_agree + city.compared_differ).toLocaleString()} approaches both cover)` : '')
    + ` · OSM extract ${(S.meta.osm_base || '').slice(0, 10)}`;
  if (!S.meta.valhalla) {
    $('router').querySelector('option[value="valhalla"]').textContent = 'Valhalla (not running)';
    $('router').value = 'builtin';
  }
  ui.hint('Click the map to set a <b>start</b> point, or pick a demo route.');
  renderPresets();
  connectDisplay();

  // URL parameters (automation/screenshots): ?preset=0&focus=2&coverage=1&sim=1&gps=rtk&driver=late&detour=1&speed=3
  if (params.get('coverage') === '1') {
    $('tog-coverage').checked = true;
    $('tog-coverage').dispatchEvent(new Event('change'));
  }
  if (params.has('router')) $('router').value = params.get('router');
  for (const [k, id] of [['gps', 'sim-gps'], ['driver', 'sim-driver'], ['speed', 'sim-speed']]) if (params.has(k)) $(id).value = params.get(k);
  if (params.get('detour') === '1') $('sim-detour').checked = true;
  if (params.has('from') && params.has('to')) {
    setPin('a', params.get('from').split(',').map(Number));
    setPin('b', params.get('to').split(',').map(Number));
    await requestRoute();
    if (params.has('focus') && S.route) focusManeuver(S.route.json.plan.maneuvers[+params.get('focus')], +params.get('focus'));
  } else if (params.has('preset')) {
    await runPreset(+params.get('preset'));
    if (params.has('focus') && S.route) focusManeuver(S.route.json.plan.maneuvers[+params.get('focus')], +params.get('focus'));
    if (params.get('sim') === '1') {
      await toggleSim();
      document.body.setAttribute('data-ready', '1'); // the follow camera keeps the map busy, so don't wait for idle
      return;
    }
  }
  if (params.has('center')) {
    // e.g. ?center=-97.7068,30.3184&zoom=19&pitch=50&bearing=290
    map.jumpTo({ center: params.get('center').split(',').map(Number), zoom: +(params.get('zoom') || 18.5), pitch: +(params.get('pitch') || 45), bearing: +(params.get('bearing') || 0) });
  }
  map.once('idle', () => document.body.setAttribute('data-ready', '1'));
  setTimeout(() => document.body.setAttribute('data-ready', '1'), 6000); // a live car keeps the map busy
});

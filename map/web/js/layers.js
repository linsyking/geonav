// MapLibre layers: lane-accurate road surfaces, lane markings, pavement arrows, the route.
import { toLL, metersPerPixel, bearingOf } from './geo.js';
import { arrowKey, arrowImage } from './arrows.js';
import { controlImage } from './signs.js';

const fc = (features) => ({ type: 'FeatureCollection', features });
const lineFeature = (coords, properties) => ({ type: 'Feature', properties, geometry: { type: 'LineString', coordinates: coords } });

/** zoom expression that renders `prop` meters as the right number of pixels at every zoom */
export function meters(prop, z0 = 13, z1 = 22) {
  const k0 = 1 / metersPerPixel(z0);
  const k1 = 1 / metersPerPixel(z1);
  return ['interpolate', ['exponential', 2], ['zoom'], z0, ['*', ['get', prop], k0], z1, ['*', ['get', prop], k1]];
}

const r6 = ([x, y]) => [Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6];
const ll6 = (p) => r6(toLL(p));

/**
 * lane-level road features for the given segments (all segments if omitted).
 * xs: lane scale. Real lanes are ~3.3 m, a few pixels at driving zoom; like Gaode's lane-level view
 * the in-car app draws them wider (e.g. 1.8x): carriageway widths, lane offsets, intersection
 * set-backs, arrows and signs all scale together; road centrelines stay where they are.
 */
export function buildRoadData(g, segIds = null, { xs = 1 } = {}) {
  const asphalt = [];
  const solid = [];
  const dashed = [];
  const arrows = [];
  const controls = []; // sign / signal at each controlled approach
  const ctlNodes = new Map(); // one icon per signalised / all-way-stop intersection (low zoom)
  const ids = segIds || g.segments.map((_, i) => i);

  for (const si of ids) {
    const sg = g.segments[si];
    const grp = sg.layer > 0 ? 'u' : 'g';
    asphalt.push(lineFeature(sg.c.map(r6), { w: Math.round((sg.width + 0.8) * xs * 100) / 100, q: sg.q, layer: sg.layer, grp }));

    const L = sg.line.length;
    const s0 = Math.min(sg.setA * xs, L * 0.45);
    const s1 = L - Math.min(sg.setB * xs, L * 0.45);
    if (s1 - s0 < 2 || sg.hw === 'service') continue; // parking aisles / driveways: plain pavement
    const N = sg.nf + sg.nb + sg.cl;
    const W = sg.width;
    const xb = (k) => -W / 2 + k * sg.w;
    const mws = 1 + (xs - 1) * 0.6; // markings get bolder, a little less than the lanes widen
    const add = (off, kind, dash, mw = 0.3) => {
      const pts = sg.line.offsetPoints(s0, s1, () => off * xs);
      (dash ? dashed : solid).push(lineFeature(pts.map(ll6), { kind, grp, mw: Math.round(mw * mws * 100) / 100 }));
    };
    const oneFwd = sg.nb === 0 && sg.cl === 0;
    const oneBwd = sg.nf === 0 && sg.cl === 0;
    // pavement edges (US: the left edge of a one-way roadway is yellow)
    add(xb(0) + 0.2, oneFwd ? 'yellow' : 'white', false, 0.22);
    add(xb(N) - 0.2, oneBwd ? 'yellow' : 'white', false, 0.22);
    for (let k = 1; k < sg.nb; k++) add(xb(k), 'white', true);
    if (sg.nf && sg.nb) {
      if (sg.cl) {
        // two-way left-turn lane: solid outside, dashed inside
        add(xb(sg.nb) - 0.15, 'yellow', false, 0.2);
        add(xb(sg.nb) + 0.15, 'yellow', true, 0.2);
        add(xb(sg.nb + 1) - 0.15, 'yellow', true, 0.2);
        add(xb(sg.nb + 1) + 0.15, 'yellow', false, 0.2);
      } else {
        add(xb(sg.nb) - 0.17, 'yellow', false, 0.2);
        add(xb(sg.nb) + 0.17, 'yellow', false, 0.2);
      }
    }
    for (let k = sg.nb + sg.cl + 1; k < N; k++) add(xb(k), 'white', true);
  }

  const edgeIds = segIds ? ids.flatMap((si) => g.segEdges[si]) : g.edges.map((e) => e.id);
  for (const eid of edgeIds) {
    const ed = g.edges[eid];
    const grp = g.segments[ed.s].layer > 0 ? 'u' : 'g';
    const L = ed.line.length;
    const sEnd = L - Math.min(g.setEnd(ed.id) * xs, L * 0.45);
    const sStart = Math.min(g.setStart(ed.id) * xs, L * 0.45);
    // traffic control of this approach (OSM + City of Austin): stop line + sign/signal at the kerb
    const tc = ed.tc;
    // (also on short approach pieces, e.g. a street split by a driveway just before the intersection)
    if (tc && sEnd > 1.5) {
      const [lo, hi] = g.laneBounds(ed.id).map((v) => v * xs);
      const s = sEnd - 0.4;
      if (tc !== 'yield' && g.degree(ed.t) >= 3 && ed.hw !== 'service') {
        solid.push(lineFeature([ll6(ed.line.offsetAt(s, lo)), ll6(ed.line.offsetAt(s, hi))], { kind: 'white', grp, mw: Math.round(0.6 * (1 + (xs - 1) * 0.6) * 100) / 100 }));
      }
      controls.push({
        type: 'Feature',
        properties: { icon: `tc-${tc}`, kind: tc, src: ed.tcs || '', grp },
        geometry: { type: 'Point', coordinates: ll6(ed.line.offsetAt(Math.max(0, s - 1), hi + 1.6)) },
      });
      if ((tc === 'signal' || tc === 'allstop') && !ctlNodes.has(ed.t)) {
        ctlNodes.set(ed.t, { type: 'Feature', properties: { icon: `tc-${tc}`, kind: tc }, geometry: { type: 'Point', coordinates: g.nodes[ed.t].ll } });
      }
    }
    // painted turn arrows from OSM turn:lanes
    if (ed.tl) {
      const s = sEnd - 9 * Math.min(xs, 1.5);
      if (s < sStart + 3 || s < 1) continue;
      const brg = Math.round(bearingOf(ed.line.at(s).t));
      ed.tl.forEach((lane, k) => {
        const key = arrowKey(lane);
        if (!key) return;
        arrows.push({
          type: 'Feature',
          properties: { icon: key, brg, grp },
          geometry: { type: 'Point', coordinates: ll6(ed.line.offsetAt(s, g.laneCenter(ed.id, k) * xs)) },
        });
      });
    }
  }
  return { asphalt: fc(asphalt), solid: fc(solid), dashed: fc(dashed), arrows: fc(arrows), controls: fc(controls), ctlnodes: fc([...ctlNodes.values()]) };
}

export const ASPHALT_COLOR = '#5d636c';
export const COVERAGE_COLOR = ['match', ['get', 'q'], 3, '#3d7be0', 2, '#2f9e62', 1, '#d9a23c', '#c4544d'];

export function addRoadLayers(map, data, beforeId, { xs = 1 } = {}) {
  map.on('styleimagemissing', (e) => {
    if (map.hasImage(e.id)) return;
    if (e.id.startsWith('arr:')) map.addImage(e.id, arrowImage(e.id.slice(4).split(',')), { pixelRatio: 2 });
    else if (e.id.startsWith('tc-')) map.addImage(e.id, controlImage(e.id.slice(3)), { pixelRatio: 2 });
  });
  const empty = { type: 'FeatureCollection', features: [] };
  for (const k of ['asphalt', 'solid', 'dashed', 'arrows', 'controls', 'ctlnodes']) map.addSource(`lane-${k}`, { type: 'geojson', data: data[k] || empty });

  const arrowM = 2.6 * xs; // painted arrows fill the (scaled) lane
  const arrowSize = ['interpolate', ['exponential', 2], ['zoom'],
    15, arrowM / metersPerPixel(15) / 32, 22, arrowM / metersPerPixel(22) / 32];
  const markColor = ['match', ['get', 'kind'], 'yellow', '#f3c623', '#f7f7f5'];

  for (const grp of ['g', 'u']) {
    const filter = ['==', ['get', 'grp'], grp];
    if (grp === 'u') {
      map.addLayer({
        id: 'asphalt-casing-u', type: 'line', source: 'lane-asphalt', filter, minzoom: 14,
        layout: { 'line-cap': 'butt', 'line-join': 'round', 'line-sort-key': ['get', 'layer'] },
        paint: { 'line-color': '#2f3338', 'line-width': ['interpolate', ['exponential', 2], ['zoom'], 13, ['*', ['+', ['get', 'w'], 2.5], 1 / metersPerPixel(13)], 22, ['*', ['+', ['get', 'w'], 2.5], 1 / metersPerPixel(22)]] },
      }, beforeId);
    }
    map.addLayer({
      id: `asphalt-${grp}`, type: 'line', source: 'lane-asphalt', filter, minzoom: 15,
      layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'layer'] },
      paint: { 'line-color': ASPHALT_COLOR, 'line-width': meters('w'), 'line-opacity': ['interpolate', ['linear'], ['zoom'], 15, 0, 15.5, 1] },
    }, beforeId);
    map.addLayer({
      id: `mark-solid-${grp}`, type: 'line', source: 'lane-solid', filter, minzoom: 16,
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: { 'line-color': markColor, 'line-width': meters('mw') },
    }, beforeId);
    map.addLayer({
      id: `mark-dash-${grp}`, type: 'line', source: 'lane-dashed', filter, minzoom: 16,
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: { 'line-color': markColor, 'line-width': meters('mw'), 'line-dasharray': [10, 22] },
    }, beforeId);
    map.addLayer({
      id: `arrows-${grp}`, type: 'symbol', source: 'lane-arrows', filter, minzoom: 16.5,
      layout: {
        'icon-image': ['get', 'icon'], 'icon-size': arrowSize, 'icon-rotate': ['get', 'brg'],
        'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map',
        'icon-allow-overlap': true, 'icon-ignore-placement': true,
      },
    }, beforeId);
  }
  // traffic controls: one icon per signalised / all-way intersection at medium zoom, then an upright
  // sign or signal at the kerb of every controlled approach when zoomed in
  map.addLayer({
    id: 'control-nodes', type: 'symbol', source: 'lane-ctlnodes', minzoom: 15, maxzoom: 16.8,
    layout: {
      'icon-image': ['get', 'icon'], 'icon-size': ['interpolate', ['linear'], ['zoom'], 15, 0.32, 16.8, 0.45],
      'icon-allow-overlap': true, 'icon-ignore-placement': true,
    },
  }, beforeId);
  map.addLayer({
    id: 'controls', type: 'symbol', source: 'lane-controls', minzoom: 16.8,
    layout: {
      'icon-image': ['get', 'icon'], 'icon-anchor': 'bottom',
      'icon-size': ['interpolate', ['linear'], ['zoom'], 16.8, 0.38, 18, 0.5, 20, 0.72],
      'icon-rotation-alignment': 'viewport', 'icon-pitch-alignment': 'viewport',
      'icon-allow-overlap': true, 'icon-ignore-placement': true,
    },
  }, beforeId);
}

export function setCoverage(map, on) {
  for (const grp of ['g', 'u']) map.setPaintProperty(`asphalt-${grp}`, 'line-color', on ? COVERAGE_COLOR : ASPHALT_COLOR);
}

/** a white chevron pointing along +x, for arrows placed along the route line */
function chevronImage() {
  const W = 48;
  const H = 32;
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : Object.assign(document.createElement('canvas'), { width: W, height: H });
  const ctx = canvas.getContext('2d');
  ctx.strokeStyle = 'rgba(255,255,255,0.95)';
  ctx.lineWidth = 6;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(16, 6);
  ctx.lineTo(30, 16);
  ctx.lineTo(16, 26);
  ctx.stroke();
  const img = ctx.getImageData(0, 0, W, H);
  return { width: W, height: H, data: img.data };
}

/**
 * The route. Default: a thin line in the lane (desktop, true scale). carpet: Gaode-style lane-level
 * guide band — fills the (scaled) lane, curves from lane to lane through junctions, with chevrons.
 */
export function addRouteLayers(map, beforeId, { carpet = false, xs = 1 } = {}) {
  map.addSource('route', { type: 'geojson', data: fc([]) });
  map.addSource('route-done', { type: 'geojson', data: fc([]) });
  const k18 = 1 / metersPerPixel(18);
  const k22 = 1 / metersPerPixel(22);
  const w = (m, lo) => ['interpolate', ['exponential', 2], ['zoom'], 12, lo, 16, lo * 1.6, 18, Math.max(lo * 2, m * k18), 22, m * k22];
  const lane = 2.5 * xs; // the carpet sits inside the drawn lane (~3 m x xs), with a dark edge
  map.addLayer({
    id: 'route-casing', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: carpet
      ? { 'line-color': '#0b4fb3', 'line-width': w(lane + 0.5, 8), 'line-opacity': 0.95 }
      : { 'line-color': '#ffffff', 'line-width': w(2.5, 6), 'line-opacity': 0.95 },
  }, beforeId);
  map.addLayer({
    id: 'route-line', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: carpet
      ? { 'line-color': '#2d7ff9', 'line-width': w(lane, 6), 'line-opacity': 0.92 }
      : { 'line-color': '#1a73e8', 'line-width': w(1.6, 3.5) },
  }, beforeId);
  map.addLayer({
    id: 'route-done', type: 'line', source: 'route-done',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#9aa5b1', 'line-width': carpet ? w(lane, 6) : w(1.6, 3.5), 'line-opacity': carpet ? 0.95 : 1 },
  }, beforeId);
  if (carpet) {
    if (!map.hasImage('route-chevron')) map.addImage('route-chevron', chevronImage(), { pixelRatio: 2 });
    map.addLayer({
      id: 'route-chevrons', type: 'symbol', source: 'route', minzoom: 15.5,
      layout: {
        'symbol-placement': 'line', 'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 16, 50, 20, 110],
        'icon-image': 'route-chevron', 'icon-size': ['interpolate', ['exponential', 2], ['zoom'], 16, 0.5, 19, 1.0, 21, 2.2],
        'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      },
    }, beforeId);
  }
}

export function setRoute(map, ll) {
  map.getSource('route').setData(ll ? fc([lineFeature(ll, {})]) : fc([]));
  map.getSource('route-done').setData(fc([]));
}

export function setRouteDone(map, ll) {
  map.getSource('route-done').setData(ll && ll.length > 1 ? fc([lineFeature(ll, {})]) : fc([]));
}

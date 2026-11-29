// Enlarged junction view (Gaode's 路口放大图): a second map in a side panel that shows the next complex
// junction close up, from the direction of approach, with the lane-level guide carpet into the exact
// lane to take, the car, and a countdown bar. Appears ~450 m before highway entries/exits, forks and
// multi-lane junctions; disappears just after the junction.
/* global maplibregl */
import { toLL, bearingOf } from './geo.js';
import { addRoadLayers, addRouteLayers, setRoute, setRouteDone } from './layers.js';
import { LaneTileLoader } from './tiles.js';
import { fmtDist } from './ui.js';

const SHOW_M = 450;
const HIDE_AFTER_M = 30;
const FREEWAY = /^(motorway|trunk)/;

/** junctions worth enlarging: entering / leaving a highway, forks, junctions with 3+ lanes */
export function isComplex(route, m) {
  if (!m || m.kind !== 'turn' || m.minor) return false;
  const hw = route.json.plan.legHw || [];
  const a = hw[m.junction] || '';
  const b = hw[m.junction + 1] || '';
  const highway = FREEWAY.test(a) || FREEWAY.test(b) || a.endsWith('_link') || b.endsWith('_link');
  return highway || m.movement.startsWith('slight') || (m.lanes && m.lanes.n >= 3);
}

export class JunctionView {
  constructor(el, { style, xs = 1 }) {
    this.el = el;
    this.xs = xs;
    this.route = null;
    this.current = -1;
    this.ready = false;
    this.map = new maplibregl.Map({
      container: el.querySelector('.jv-map'), style, interactive: false, attributionControl: false,
      center: [-97.7431, 30.2672], zoom: 18, pitch: 55, fadeDuration: 0,
    });
    const car = document.createElement('div');
    car.className = 'car';
    car.innerHTML = '<svg viewBox="0 0 40 40" width="30" height="30"><circle cx="20" cy="20" r="17" fill="#fff" opacity="0.95"/><path d="M20 6 L31 31 L20 25 L9 31 Z" fill="#1a73e8" stroke="#0b4fb3" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    this.car = new maplibregl.Marker({ element: car, rotationAlignment: 'map', pitchAlignment: 'map' }).setLngLat([0, 0]).addTo(this.map);
    this.map.on('load', () => {
      const first = this.map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
      // labels would only clutter a close-up of the lanes
      for (const l of this.map.getStyle().layers) if (l.type === 'symbol') this.map.setLayoutProperty(l.id, 'visibility', 'none');
      const empty = { type: 'FeatureCollection', features: [] };
      addRoadLayers(this.map, { asphalt: empty, solid: empty, dashed: empty, arrows: empty, controls: empty, ctlnodes: empty }, first, { xs });
      addRouteLayers(this.map, first, { carpet: true, xs });
      this.tiles = new LaneTileLoader(this.map, { xs, radius: 1 });
      this.ready = true;
      if (this.route) setRoute(this.map, this.route.json.ll);
    });
    this.title = el.querySelector('.jv-title');
    this.bar = el.querySelector('.jv-bar i');
    this.dist = el.querySelector('.jv-dist');
  }

  setRoute(view) {
    this.route = view;
    this.current = -1;
    if (this.ready) setRoute(this.map, view ? view.json.ll : null);
    this.hide();
  }

  /** s: drawn position along the route (m); ll / brg: the drawn car */
  update(s, ll, brg) {
    const r = this.route;
    if (!r) return this.hide();
    const M = r.json.plan.maneuvers;
    const mPos = r.nav.mPos;
    let pick = -1;
    for (let k = 0; k < M.length; k++) {
      const d = mPos[k] - s;
      if (d < -HIDE_AFTER_M) continue;
      if (d > SHOW_M) break;
      if (isComplex(r, M[k])) {
        pick = k;
        break;
      }
    }
    if (pick < 0) return this.hide();
    const line = r.line;
    const at = mPos[pick];
    const d = at - s;
    if (pick !== this.current) {
      this.current = pick;
      this.approach = bearingOf(line.direction(at - 45, at));
      this.title.textContent = M[pick].text;
      this.show();
    }
    // frame the car and the junction (plus a little of the road beyond), seen from the approach;
    // closes in as the car gets near
    const end = Math.min(line.length, at + 35);
    const span = Math.max(70, end - Math.max(0, s));
    const zoom = Math.max(17.4, Math.min(19.3, 19.3 - Math.log2(span / 70)));
    const center = toLL(line.at((Math.max(0, Math.min(s, at)) + end) / 2).p);
    if (this.ready) {
      this.map.jumpTo({ center, bearing: this.approach, zoom, pitch: 55 });
      this.car.setLngLat(ll).setRotation(brg);
      if (s > 0) {
        const i = line.segIndex(s);
        setRouteDone(this.map, [...r.json.ll.slice(0, i + 1), ll]);
      }
    }
    this.bar.style.height = `${Math.max(0, Math.min(100, (d / SHOW_M) * 100))}%`;
    this.dist.textContent = d > 5 ? fmtDist(d) : 'now';
  }

  show() {
    if (this.el.hidden) {
      this.el.hidden = false;
      this.map.resize();
    }
  }

  hide() {
    if (!this.el.hidden) this.el.hidden = true;
    this.current = -1;
  }
}

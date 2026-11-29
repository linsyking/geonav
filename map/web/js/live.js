// Live navigation view. The server sends a guidance state per car GPS fix (real cars: ~1 Hz) plus
// predictions; this view animates at the display's frame rate on its own so the map is fluent:
//   * the car glides along the route line (dead reckoning with the current speed) and eases into each
//     new fix instead of jumping once a second
//   * the camera turns with a short time constant and looks a little ahead along the route, so it
//     swings into a turn as the car enters it (the driver sees where the road goes)
//   * zoom widens with speed; the banner's distance counts down continuously
/* global maplibregl */
import { toLL, toXY, angleDiff, bearingOf, dist } from './geo.js';
import { setRouteDone } from './layers.js';

const TRAIL = 90;
const POS_TAU = 0.25; // s: how quickly the drawn position eases into a new fix
const CAM_TAU = 0.18; // s: camera turn time constant (90° turn: ~95% done in 0.55 s)
const ZOOM_TAU = 1.5; // s
const MAX_COAST = 2.5; // s: dead reckon at most this long without a new state
const exp1 = (dt, tau) => 1 - Math.exp(-dt / tau);

/**
 * Guidance states carry s on the route's true-scale line; a display that draws lanes wider has its
 * own line, and the route's smap pairs (true s, own s) at every leg's ends.
 */
export function mapS(smap, s) {
  if (!smap || smap.length < 4) return s;
  const n = smap.length / 2;
  if (s <= smap[0]) return smap[1] + (s - smap[0]);
  for (let i = 1; i < n; i++) {
    const c1 = smap[2 * i];
    if (s > c1) continue;
    const c0 = smap[2 * i - 2];
    const v0 = smap[2 * i - 1];
    const v1 = smap[2 * i + 1];
    return c1 - c0 > 1e-6 ? v0 + ((v1 - v0) * (s - c0)) / (c1 - c0) : v1;
  }
  return smap[2 * n - 1] + (s - smap[2 * n - 2]);
}

export class LiveView {
  /** opts.laneZoom: zoom to lane level near maneuvers (car app); opts.focus(ll): the drawn car position, now and then */
  constructor(map, ui, { laneZoom = false, focus = null } = {}) {
    this.map = map;
    this.ui = ui;
    this.laneZoom = laneZoom;
    this.focus = focus;
    this.focusAt = 0;
    this.route = null;
    this.state = null;
    this.trail = [];
    this.follow = true;
    this.camBrg = null;
    this.zoom = null;
    this.dispS = null; // drawn position along the route line (m)
    this.dispXY = null; // drawn position in free drive
    this.anchor = null; // latest state + when it arrived, for dead reckoning
    this.lastFrame = null;
    this.lastDone = 0;
    this.running = false;
    this.frame = this.frame.bind(this);
    const el = document.createElement('div');
    el.className = 'car';
    el.hidden = true;
    el.innerHTML = '<svg viewBox="0 0 40 40" width="34" height="34"><circle cx="20" cy="20" r="17" fill="#fff" opacity="0.92"/><path d="M20 6 L31 31 L20 25 L9 31 Z" fill="#1a73e8" stroke="#0b4fb3" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    this.car = new maplibregl.Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' }).setLngLat([0, 0]).addTo(map);
    map.addSource('gps-trail', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'gps-trail', type: 'circle', source: 'gps-trail',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 14, 1.5, 19, 4],
        'circle-color': '#e8453c', 'circle-opacity': ['get', 'a'], 'circle-stroke-width': 0,
      },
    });
  }

  setRoute(view) {
    this.route = view;
    this.trail = [];
    this.dispS = null; // re-acquired from the next state on the new route
  }

  stop() {
    this.state = null;
    this.anchor = null;
    this.trail = [];
    this.dispS = null;
    this.dispXY = null;
    this.car.getElement().hidden = true;
    this.map.getSource('gps-trail').setData({ type: 'FeatureCollection', features: [] });
  }

  onNav(st) {
    this.state = st;
    const now = performance.now();
    // off the route (driving another way, rerouting): show the car on the road it is really on
    const onRoute = st.mode === 'route' && this.route && st.routeId === this.route.json.id && !st.offRoute;
    const actual = st.mode === 'route' && st.offRoute && st.actual ? st.actual : null;
    this.anchor = {
      t: now, onRoute,
      s: onRoute ? mapS(this.route.json.smap, st.s) : null,
      xy: toXY(actual ? actual.matched : st.matched),
      heading: (actual ? actual.heading : st.heading) || 0,
      v: Math.max(0, st.speed ?? st.gpsSpeed ?? 0),
    };
    if (!st.predicted) {
      this.trail.push(st.raw);
      if (this.trail.length > TRAIL) this.trail.shift();
      const n = this.trail.length;
      this.map.getSource('gps-trail').setData({
        type: 'FeatureCollection',
        features: this.trail.map((c, i) => ({ type: 'Feature', properties: { a: 0.15 + (0.75 * i) / n }, geometry: { type: 'Point', coordinates: c } })),
      });
    }
    if (!onRoute) {
      if (st.mode === 'free') this.ui.updateFree(st);
      else if (st.mode === 'pending') this.ui.updatePending(st);
    }
    this.ui.updateHud(st, this.route);
    if (!this.running) {
      this.running = true;
      this.lastFrame = null;
      requestAnimationFrame(this.frame);
    }
  }

  frame(ts) {
    const a = this.anchor;
    if (!a || ts - a.t > 15000) {
      this.running = false; // car gone quiet: stop animating until the next state
      return;
    }
    const dt = this.lastFrame == null ? 0 : Math.min(0.1, (ts - this.lastFrame) / 1000);
    this.lastFrame = ts;
    const coast = Math.min(MAX_COAST, (ts - a.t) / 1000);
    let pos;
    let carBrg;
    let camTarget;
    if (a.onRoute && this.route) {
      const line = this.route.line;
      const target = Math.min(line.length, a.s + a.v * coast);
      if (this.dispS == null || Math.abs(target - this.dispS) > 80) this.dispS = target;
      else this.dispS += (target - this.dispS) * exp1(dt, POS_TAU);
      const s = this.dispS;
      pos = line.at(s).p;
      carBrg = bearingOf(line.direction(s - 2, s + 4));
      // look ahead along the route: the camera starts turning as the car enters a bend
      const ahead = Math.max(10, Math.min(30, a.v * 1.3));
      camTarget = bearingOf(line.direction(s, s + ahead));
      this.local = this.updateRouteUI(s, ts);
    } else {
      const rad = (a.heading * Math.PI) / 180;
      const target = [a.xy[0] + Math.sin(rad) * a.v * coast, a.xy[1] + Math.cos(rad) * a.v * coast];
      if (!this.dispXY || dist(target, this.dispXY) > 80) this.dispXY = target;
      else {
        const k = exp1(dt, POS_TAU);
        this.dispXY = [this.dispXY[0] + (target[0] - this.dispXY[0]) * k, this.dispXY[1] + (target[1] - this.dispXY[1]) * k];
      }
      pos = this.dispXY;
      carBrg = a.heading;
      camTarget = a.heading;
      this.local = null;
    }
    const ll = toLL(pos);
    if (this.focus && ts - this.focusAt > 500) {
      this.focusAt = ts;
      this.focus(ll);
    }
    this.car.getElement().hidden = false;
    this.car.setLngLat(ll).setRotation(carBrg);
    if (this.follow) {
      this.camBrg = this.camBrg == null ? camTarget : this.camBrg + angleDiff(this.camBrg, camTarget) * exp1(dt || 1, CAM_TAU);
      // further ahead at speed: 18.4 when crawling, ~17.0 at 45 mph; lane level near a maneuver
      let zt = Math.max(16.9, Math.min(18.4, 18.4 - Math.max(0, a.v - 6) * 0.1));
      let pitch = 58;
      const m = this.local && this.local.maneuver;
      if (this.laneZoom && m && m.kind === 'turn' && !m.minor && this.local.distTo < 260) {
        zt = 19.1;
        pitch = 64;
      }
      this.pitch = this.pitch == null ? pitch : this.pitch + (pitch - this.pitch) * exp1(dt || 1, ZOOM_TAU);
      this.zoom = this.zoom == null ? zt : this.zoom + (zt - this.zoom) * exp1(dt || 1, ZOOM_TAU);
      const h = this.map.getContainer().clientHeight;
      this.map.jumpTo({ center: ll, bearing: this.camBrg, pitch: this.pitch, zoom: this.zoom, padding: { top: Math.round(h * 0.42), bottom: 0, left: 0, right: 0 } });
    }
    requestAnimationFrame(this.frame);
  }

  /** banner and travelled line from the drawn position (the server's state still decides flags) */
  updateRouteUI(s, ts) {
    const st = this.state;
    const nav = this.route.nav;
    const local = nav.state(s);
    const M = this.route.json.plan.maneuvers;
    const maneuver = local.maneuverIndex >= 0 ? M[local.maneuverIndex] : M[M.length - 1];
    const live = st && st.mode === 'route' ? st : null;
    this.ui.updateBanner({
      maneuver, distTo: local.distTo, live, nextControl: local.nextControl,
      now: { ...local.now, detected: live && live.now ? live.now.detected : null },
    });
    local.maneuver = maneuver;
    if (ts - this.lastDone > 500) { // (re-sends the whole travelled line to the map's worker)
      this.lastDone = ts;
      const line = this.route.line;
      const i = line.segIndex(s);
      setRouteDone(this.map, [...this.route.json.ll.slice(0, i + 1), toLL(line.at(s).p)]);
    }
    return local;
  }
}

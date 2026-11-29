// Simulated car: drives the active route and sends GPS events over the car WebSocket, exactly like a
// real vehicle would (default every 30 ms). CarModel is the pure motion/noise model (testable
// offline); CarSim wraps it with the WebSocket transport.
import { Line, toXY, toLL, bearingOf, angleDiff } from '../web/js/geo.js';
import { buildRouteGeometry } from '../web/js/routegeom.js';

function makeRng(seed = Date.now()) {
  let s = seed >>> 0 || 1;
  const uni = () => ((s = (s * 1664525 + 1013904223) >>> 0) + 0.5) / 2 ** 32;
  return () => Math.sqrt(-2 * Math.log(uni())) * Math.cos(2 * Math.PI * uni()); // standard normal
}

export const GPS_PROFILES = {
  phone: { noise: 3.0, label: 'Phone-grade GPS (±3 m, drifting)' },
  rtk: { noise: 0.1, label: 'RTK / HD positioning (±0.1 m)' },
};

export class CarModel {
  /**
   * opts: noise (m, 1σ-ish), driver: 'ideal' | 'late' (changes lanes at the last moment),
   * detour: skip one upcoming turn to force a reroute, seed: RNG seed
   */
  constructor(g, { noise = 3, driver = 'ideal', detour = false, seed } = {}) {
    this.g = g;
    this.noise = noise;
    this.driver = driver;
    this.detourWanted = detour;
    this.detoured = false;
    this.gauss = makeRng(seed);
    this.bias = [0, 0];
    this.v = 0;
    this.path = null;
    this.done = false;
    this.pos = null;
  }

  follow(route, reason = 'new') {
    if (!route) {
      this.path = null;
      return;
    }
    let ll = route.ll;
    if (this.driver === 'late') {
      const geom = buildRouteGeometry(this.g, { legs: route.legs }, { entries: route.plan.entries, exits: route.plan.exits }, { late: true });
      ll = geom.ll;
    }
    const path = new Line(ll.map(toXY));
    let s0 = 0;
    if (reason === 'reroute' && this.pos) s0 = path.projectRange(this.pos, 0, Math.min(path.length, 400)).s;
    else {
      this.v = 0;
      this.detoured = false;
    }
    this.path = path;
    this.s = s0;
    this.legRanges = route.legRanges;
    // traffic controls along the route: full stop at stop signs, random red lights at signals
    this.stops = [];
    const ctl = route.plan.controls || [];
    route.legRanges.forEach((r, j) => {
      const k = ctl[j];
      if (!k || r.d1 <= s0 + 5) return;
      if (k === 'stop' || k === 'allstop') this.stops.push({ d: r.d1, hold: 1.5 + Math.abs(this.gauss()) });
      else if (k === 'signal' && this.gauss() > 0.25) this.stops.push({ d: r.d1, hold: 4 + 6 * Math.abs(this.gauss()) });
    });
    this.holdLeft = 0;
    this.done = false;
    this.detourAt = null;
    if (this.detourWanted && !this.detoured) {
      for (const m of route.plan.maneuvers) {
        if (m.kind !== 'turn' || m.movement === 'through') continue;
        const d = route.legRanges[m.junction].d1;
        if (d > s0 + 250) {
          this.detourAt = { d, junction: m.junction, legs: route.legs };
          break;
        }
      }
    }
  }

  legSpeed(s) {
    if (!this.legRanges) return 13;
    let lo = 0;
    let hi = this.legRanges.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.legRanges[mid].d0 <= s) lo = mid;
      else hi = mid - 1;
    }
    return Math.max(7, Math.min(27, this.legRanges[lo].speed));
  }

  /** skip the planned turn: continue (nearly) straight for ~350 m */
  startDetour() {
    const { junction, legs } = this.detourAt;
    this.detourAt = null;
    this.detoured = true;
    const g = this.g;
    const ein = legs[junction].e;
    const routeNext = legs[junction + 1].e;
    const straightest = (eFrom, exclude) => {
      let best = null;
      for (const f of g.out[g.edges[eFrom].t]) {
        if (f === exclude || g.edges[f].s === g.edges[eFrom].s || g.isBanned(eFrom, f)) continue;
        const a = Math.abs(g.turnAngle(eFrom, f));
        if (!best || a < best.a) best = { f, a };
      }
      return best ? best.f : null;
    };
    const chain = [];
    let cur = straightest(ein, routeNext);
    let total = 0;
    while (cur != null && total < 350 && chain.length < 12) {
      chain.push(cur);
      total += g.edges[cur].line.length;
      cur = straightest(cur, null);
    }
    if (!chain.length) return;
    const head = [];
    for (let i = 0; i < this.path.pts.length && this.path.cum[i] < this.s; i++) head.push(this.path.pts[i]);
    head.push(this.path.at(this.s).p);
    const tail = [];
    for (const e of chain) {
      const ed = g.edges[e];
      const k = ed.n - 1;
      tail.push(...ed.line.offsetPoints(Math.min(3, ed.line.length / 3), ed.line.length, () => g.laneCenter(e, k)));
    }
    this.path = new Line([...head, ...tail]);
    this.legRanges = null;
  }

  /** advance dt seconds of simulated time; returns a GPS event (without timestamp) or null */
  step(dt) {
    if (!this.path || this.done) return null;
    if (this.detourAt && this.s >= this.detourAt.d - 2) this.startDetour();
    const L = this.path.length;
    const s = this.s;
    // target speed: road speed, slower in curves (2.5 m/s² lateral), stop at the end
    const h0 = bearingOf(this.path.direction(s, s + 5));
    const h1 = bearingOf(this.path.direction(s + 20, s + 25));
    const dTheta = Math.abs(angleDiff(h0, h1)) * (Math.PI / 180);
    const vCurve = dTheta > 0.05 ? Math.sqrt(2.5 * (22 / dTheta)) : Infinity;
    const vStop = Math.sqrt(2 * 2.0 * Math.max(0, L - s));
    let vCtl = Infinity;
    const stop = this.stops && this.legRanges ? this.stops.find((x) => x.d > s - 1) : null;
    if (stop) {
      const gap = stop.d - 1 - s;
      if (gap <= 0.5 && this.v < 0.8) {
        // standing at the stop line
        this.holdLeft = this.holdLeft > 0 ? this.holdLeft - dt : stop.hold;
        if (this.holdLeft <= dt) {
          this.stops.splice(this.stops.indexOf(stop), 1);
          this.holdLeft = 0;
        } else vCtl = 0;
      } else vCtl = Math.sqrt(2 * 2.5 * Math.max(0, gap));
    }
    const vt = Math.max(0, Math.min(this.legSpeed(s), vCurve, vStop, vCtl));
    this.v += Math.max(-3 * dt, Math.min(2 * dt, vt - this.v));
    if (L - s < 0.6 && this.v < 0.6) {
      this.v = 0;
      this.done = true;
    }
    this.s = Math.min(L, s + this.v * dt);
    const p = this.path.at(this.s).p;
    this.pos = p;
    const heading = bearingOf(this.path.direction(this.s - 2, this.s + 6));
    // GPS error = slowly drifting bias (Gauss-Markov, tau 20 s) + white noise
    const tau = 20;
    const a = Math.exp(-dt / tau);
    const sb = this.noise * 0.8 * Math.sqrt(1 - a * a);
    this.bias = [this.bias[0] * a + sb * this.gauss(), this.bias[1] * a + sb * this.gauss()];
    const wn = this.noise * 0.6;
    const meas = [p[0] + this.bias[0] + wn * this.gauss(), p[1] + this.bias[1] + wn * this.gauss()];
    const [lon, lat] = toLL(meas);
    return {
      type: 'gps', lat, lon,
      speed: Math.max(0, this.v + 0.1 * this.gauss()),
      heading: (heading + 1.5 * this.gauss() + 360) % 360,
      accuracy: this.noise <= 0.3 ? 0.1 : Math.round(this.noise * 1.5 * 10) / 10,
      truth: toLL(p),
    };
  }
}

export class CarSim {
  /** url: ws://host/ws/car; hz: events per second (33 ≈ every 30 ms); speedup: simulated time factor */
  constructor({ url, g, hz = 33, speedup = 1, log = () => {}, ...modelOpts }) {
    this.url = url;
    this.hz = hz;
    this.speedup = speedup;
    this.model = new CarModel(g, modelOpts);
    this.log = log;
    this.seq = 0;
    this.onDone = null;
  }

  start() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener('open', () => {
      this.ws.send(JSON.stringify({ type: 'hello', role: 'car', name: 'simulator' }));
      this.timer = setInterval(() => this.tick(), 1000 / this.hz);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if ((msg.type === 'hello' || msg.type === 'route') && msg.route !== undefined) this.model.follow(msg.route, msg.reason || 'new');
    });
    this.ws.addEventListener('close', () => this.stop());
    this.ws.addEventListener('error', (e) => this.log('car websocket error', e.message || e));
  }

  tick() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const evt = this.model.step(this.speedup / this.hz);
    if (!evt) {
      if (this.model.done) this.stop();
      return;
    }
    delete evt.truth;
    evt.t = Date.now();
    evt.seq = ++this.seq;
    this.ws.send(JSON.stringify(evt));
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close();
    this.ws = null;
    const cb = this.onDone;
    this.onDone = null;
    if (cb) cb();
  }
}

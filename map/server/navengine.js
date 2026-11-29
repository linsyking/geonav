// Navigation engine: consumes GPS events from the car (~every 30 ms), matches them to the active
// route, tracks progress, detects off-route + reroutes, estimates the lane when positioning is
// precise enough, and produces the guidance state shown on the display.
import { EventEmitter } from 'node:events';
import { toXY, toLL, bearingOf, angleDiff, dist } from '../web/js/geo.js';
import { laneArrows, roadName } from '../web/js/lanes.js';

const OFF_ROUTE_SECONDS = 1.5;
const LANE_ACCURACY = 1.0; // meters; below this we trust GPS to tell lanes apart (RTK / HD positioning)
const GAP_REACQUIRE_S = 3; // after a longer gap in fixes, search the whole route again
const HEADING_MIN_SPEED = 1.5; // m/s; GPS heading is meaningless when (nearly) stopped
const PREDICT_MAX_AGE_S = 2.5; // dead-reckon between fixes for at most this long
// Lane detection self-check: cars drive near lane centres, so with lane-accurate positioning the
// lateral distance to the nearest lane centre stays small (~0.3 m rms); with ordinary GPS (or a map
// whose centreline is off) it is spread over the whole lane (~0.95 m rms for 3.3 m lanes).
const LANE_RMS_ON = 0.5; // hysteresis: switch lane detection on below, off above LANE_RMS_OFF
const LANE_RMS_OFF = 0.7;
const LANE_CALIB_TAU_S = 30;
const LANE_CALIB_MIN_S = 20;
const REROUTE_MIN_GAP_S = 8; // never reroute more often than this; doubles while reroutes keep failing
const ARRIVE_RADIUS_M = 60; // leaving the route this close to the destination = arriving (parking)

export class NavEngine extends EventEmitter {
  /**
   * g: Graph; planner: { plan({ fromDirected, heading, fromLL, to }) -> route record }
   */
  constructor(g, planner) {
    super();
    this.g = g;
    this.planner = planner;
    this.route = null;
    this.reset();
    this.events = 0;
    this.hz = 0;
  }

  reset() {
    this.latMS = null;
    this.latT = 0;
    this.offGraph = false;
    this.retryAt = 0;
    this.s = 0;
    this.v = 0;
    this.init = false;
    this.offTime = 0;
    this.lastT = null;
    this.lastRecv = null;
    this.latOff = null;
    this.detected = null;
    this.arrived = false;
  }

  /** vehicle speed from the car (CAN bus, typically several Hz): more reliable than GPS speed */
  onSpeed(evt) {
    if (!Number.isFinite(evt.speed)) return;
    this.carSpeed = evt.speed;
    this.carSpeedT = Number.isFinite(evt.t) ? evt.t : Date.now();
    if (this.init) this.v += 0.5 * (evt.speed - this.v);
  }

  setRoute(rec, reason = 'new') {
    this.route = rec;
    this.pending = null;
    this.reset();
    this.emit('route', rec, reason);
  }

  clearRoute() {
    this.route = null;
    this.pending = null;
    this.reset();
    this.emit('route', null, 'clear');
  }

  /**
   * A destination chosen while the car is not on a road (inside a building or garage, no GPS fix
   * yet): keep it and plan the route as soon as the car is on a road. dest: { to (snap), ll, name,
   * detail, router }
   */
  setPending(dest, reason = 'no GPS fix yet') {
    this.route = null;
    this.reset();
    this.pending = { ...dest, reason, since: Date.now() };
    this.pendingRetryAt = 0;
    this.emit('pending', this.pendingInfo());
  }

  pendingInfo(ll = null) {
    const p = this.pending;
    if (!p) return null;
    const here = ll || (this.lastFix && this.lastFix.ll);
    return {
      name: p.name || 'Destination', detail: p.detail || '', ll: p.ll, reason: p.reason,
      dist: here ? Math.round(dist(toXY(here), toXY(p.ll))) : null,
    };
  }

  /** is the car clearly on a road? moving on one, or stopped with a precise fix close to one */
  onRoadSnap(ll, heading, speed, acc) {
    const moving = (speed ?? 0) > 1.5;
    if (!moving && !(acc != null && acc <= 8)) return null;
    const radius = Math.min(25, Math.max(10, acc ?? 10));
    return this.g.snapDirected(ll, moving ? heading : null, radius, { routable: true });
  }

  tryStartPending(ll, heading, speed, acc, t) {
    if (this.startingPending || t < (this.pendingRetryAt || 0)) return;
    const st = this.onRoadSnap(ll, heading, speed, acc);
    if (!st) {
      this.pending.reason = 'not on a road yet';
      return;
    }
    const p = this.pending;
    p.reason = 'planning the route';
    this.startingPending = true;
    const moving = (speed ?? 0) > 1.5;
    this.planner.plan({ fromDirected: { edge: st.edge, s: st.s }, heading: moving ? heading : null, to: p.to, router: p.router || 'valhalla', xs: p.xs || 1 })
      .then((rec) => {
        if (this.pending !== p) return; // cancelled meanwhile
        rec.json.destination = { name: p.name, detail: p.detail, ll: p.ll };
        this.setRoute(rec, 'start');
      })
      .catch((err) => {
        p.reason = `no route yet (${err.message})`;
        this.pendingRetryAt = t + 5000;
      })
      .finally(() => {
        this.startingPending = false;
      });
  }

  /**
   * evt: { t (ms), lat, lon, speed (m/s), heading (deg), accuracy (m) }
   * now: receive time (ms) used for dead reckoning between fixes (defaults to the wall clock)
   */
  onGps(evt, now = Date.now()) {
    if (!Number.isFinite(evt.lat) || !Number.isFinite(evt.lon)) return null;
    const t = Number.isFinite(evt.t) ? evt.t : now;
    const gap = this.lastT == null ? 0 : (t - this.lastT) / 1000;
    const dt = Math.min(1, Math.max(0, gap));
    if (gap > GAP_REACQUIRE_S) {
      this.init = false; // long gap (tunnel, logging pause): re-acquire on the whole route
      this.offTime = 0;
    }
    this.lastT = t;
    this.lastRecv = now;
    this.events++;
    if (dt > 0) this.hz = this.hz ? this.hz * 0.9 + (1 / dt) * 0.1 : 1 / dt;
    const ll = [evt.lon, evt.lat];
    const q = toXY(ll);
    this.lastFix = {
      ll, t, heading: Number.isFinite(evt.heading) ? evt.heading : null, speed: Number.isFinite(evt.speed) ? evt.speed : null,
      accuracy: Number.isFinite(evt.accuracy) ? evt.accuracy : null,
    };
    // prefer the car's own speed if it is fresh
    const carFresh = this.carSpeedT != null && Math.abs(t - this.carSpeedT) < 1500;
    const speed = carFresh ? this.carSpeed : Number.isFinite(evt.speed) ? evt.speed : null;
    const heading = Number.isFinite(evt.heading) && (speed == null || speed > HEADING_MIN_SPEED) ? evt.heading : null;
    const acc = Number.isFinite(evt.accuracy) ? evt.accuracy : 5;
    const base = { t, raw: ll, accuracy: acc, gpsSpeed: speed, hz: Math.round(this.hz), events: this.events };

    if (!this.route) {
      if (this.pending) this.tryStartPending(ll, heading, speed, acc, t);
      const free = this.freeDrive(ll, heading);
      return this.publish({ ...base, ...free, ...(this.pending ? { mode: 'pending', pending: this.pendingInfo(ll) } : {}) });
    }

    const { geom, nav } = this.route;
    const line = geom.line;
    const lo = this.init ? Math.max(0, this.s - 40) : 0;
    const hi = this.init ? Math.min(line.length, this.s + 150 + (speed || 20) * dt * 3) : line.length;
    const pr = line.projectRange(q, lo, hi);

    // off-route detection: too far from the route, or driving the wrong way along it
    // (GPS heading lags in turns: only trust it at speed and when we are not right on the line).
    // In parking lots / driveways people take any aisle and turn sharply: distance only, generous.
    const legNow = this.route.rt.legs[nav.legAt(this.init ? this.s : pr.s)];
    const inLot = this.g.edges[legNow.e].hw === 'service';
    // ...and not around junctions, where the route line turns before / after the GPS heading does
    const R = geom.legRanges[nav.legAt(this.init ? this.s : pr.s)];
    const sNow = this.init ? this.s : pr.s;
    const nearJunction = sNow - R.d0 < 35 || R.d1 - sNow < 25;
    let headingOk = true;
    if (!inLot && !nearJunction && heading != null && (speed ?? 0) > 5 && pr.d > 8) headingOk = Math.abs(angleDiff(bearingOf(pr.t), heading)) < 70;
    const far = pr.d > Math.max(inLot ? 40 : 22, 2.5 * acc);
    if (far || !headingOk) this.offTime += dt;
    else this.offTime = Math.max(0, this.offTime - 2 * dt);
    if (this.offTime > OFF_ROUTE_SECONDS && !this.rerouting && !this.arrived && t >= (this.retryAt || 0)) this.reroute(ll, heading, t);

    // along-route filter (alpha filter on position, speed from GPS when available)
    if (!this.init) {
      this.s = pr.s;
      this.v = speed ?? 0;
      this.init = true;
    } else if (!far) {
      const pred = this.s + this.v * dt;
      this.s = Math.max(this.s - 0.5, Math.min(line.length, pred + 0.25 * (pr.s - pred)));
      if (speed != null) this.v += 0.15 * (speed - this.v);
      else if (dt > 0) this.v = Math.max(0, this.v + 0.02 * ((pr.s - pred) / dt));
    } else if (speed != null) {
      this.v = speed;
    }
    // lane position: self-check whether positioning is lane-accurate, then detect the lane
    const st = nav.state(this.s);
    let detected = null;
    const leg = this.route.rt.legs[st.leg];
    const ed = this.g.edges[leg.e];
    const p2 = !far ? ed.line.projectRange(q) : null;
    if (p2 && p2.d < 15) {
      const [left, rightB] = this.g.laneBounds(ed.id);
      const w = this.g.segments[ed.s].w;
      if ((speed ?? 0) > 3 && dt > 0) {
        let r;
        if (p2.off < left) r = left - p2.off + w / 2;
        else if (p2.off > rightB) r = p2.off - rightB + w / 2;
        else {
          const pos = (p2.off - left) / w;
          r = (pos - Math.floor(pos) - 0.5) * w;
        }
        const a = 1 - Math.exp(-dt / LANE_CALIB_TAU_S);
        this.latMS = this.latMS == null ? r * r : this.latMS * (1 - a) + r * r * a;
        this.latT += dt;
      }
      this.laneRms = this.latMS == null ? null : Math.sqrt(this.latMS);
      const limit = this.laneOk ? LANE_RMS_OFF : LANE_RMS_ON;
      this.laneOk = acc <= LANE_ACCURACY && this.latT >= LANE_CALIB_MIN_S && this.laneRms < limit;
      if (this.laneOk) {
        this.latOff = this.latOff == null ? p2.off : this.latOff * 0.85 + p2.off * 0.15;
        detected = Math.max(0, Math.min(ed.n - 1, Math.floor((this.latOff - left) / w)));
      } else this.latOff = null;
    } else {
      this.latOff = null;
    }
    this.detected = detected;
    this.detectedOnLeg = st.leg;
    this.lastBase = base;
    this.offDist = Math.round(pr.d);
    const remaining = Math.max(0, line.length - this.s);
    if ((remaining < 15 && this.v < 3) || remaining < 3) this.arrived = true; // stopped at, or driving past, the destination
    // destinations are usually parking lots / driveways off the road network
    if (!this.arrived && remaining < ARRIVE_RADIUS_M * 2 && (far || this.offTime > 0.5)) {
      if (dist(q, line.at(line.length).p) < ARRIVE_RADIUS_M) this.arrived = true;
    }
    return this.publish(this.routeState(this.s, base));
  }

  routeState(s, base, predicted = false) {
    const { geom, nav } = this.route;
    const line = geom.line;
    const st = nav.state(s);
    const remaining = Math.max(0, line.length - s);
    return {
      ...base,
      mode: 'route', routeId: this.route.id, predicted,
      matched: toLL(line.at(s).p), heading: bearingOf(line.direction(s - 3, s + 12)), speed: this.v,
      s, total: line.length, remaining,
      eta: this.route.time * (remaining / Math.max(1, line.length)),
      offRoute: this.offTime > 0.5, offDist: this.offDist, offGraph: !!this.offGraph && this.offTime > 0.5, rerouting: !!this.rerouting, arrived: this.arrived,
      maneuverIndex: st.maneuverIndex, distTo: st.distTo, leg: st.leg, nextControl: st.nextControl,
      lanePositioning: { ok: !!this.laneOk, rms: this.laneRms == null ? null : Math.round(this.laneRms * 100) / 100 },
      // a lane measured on one road says nothing about the next one
      now: { ...st.now, detected: st.leg === this.detectedOnLeg ? this.detected : null },
    };
  }

  /**
   * Dead-reckoned state between GPS fixes (car GPS is often 1 Hz): advance along the route with the
   * current speed. Does not change the filter state. Returns null when there is nothing to predict.
   */
  predict(now = Date.now()) {
    if (!this.route || !this.init || this.lastRecv == null || this.arrived || this.rerouting || this.offTime > 0.5) return null;
    const age = (now - this.lastRecv) / 1000;
    if (age <= 0.02 || age > PREDICT_MAX_AGE_S || this.v < 0.3) return null;
    const s = Math.min(this.route.geom.line.length, this.s + this.v * age);
    return this.publish(this.routeState(s, this.lastBase, true));
  }

  /** no route: show the road (and its lanes) the car is on */
  freeDrive(ll, heading) {
    const hit = this.g.snapDirected(ll, heading, 30);
    if (!hit) return { mode: 'free', matched: ll, heading };
    const ed = this.g.edges[hit.edge];
    const { arrows, source } = laneArrows(ed);
    return {
      mode: 'free', matched: toLL(ed.line.at(hit.s).p), heading: bearingOf(ed.line.at(hit.s).t),
      road: roadName(ed), lanes: { n: ed.n, arrows, source },
    };
  }

  async reroute(ll, heading, t = Date.now()) {
    const start = this.g.snapDirected(ll, heading, 40, { routable: true });
    if (!start) {
      // e.g. a parking lot or campus road that is not in the lane graph: wait until we are back on it
      this.offGraph = true;
      this.retryAt = t + 3000;
      return;
    }
    this.offGraph = false;
    this.rerouting = true;
    this.emit('rerouting');
    // back off if we keep falling off freshly computed routes (bad GPS, car park, construction)
    const quick = this.lastRerouteT != null && t - this.lastRerouteT < 20000;
    this.rerouteGap = quick ? Math.min(60, (this.rerouteGap || REROUTE_MIN_GAP_S) * 2) : REROUTE_MIN_GAP_S;
    this.lastRerouteT = t;
    try {
      const router = this.route.router === 'builtin' ? 'builtin' : 'valhalla';
      const rec = await this.planner.plan({ fromDirected: { edge: start.edge, s: start.s }, heading, to: this.route.to, router, xs: this.route.xs || 1 });
      if (this.route.json.destination) rec.json.destination = this.route.json.destination;
      const gap = this.rerouteGap;
      const lastT = this.lastRerouteT;
      this.setRoute(rec, 'reroute');
      this.rerouteGap = gap;
      this.lastRerouteT = lastT;
      this.retryAt = t + gap * 1000;
    } catch (err) {
      this.retryAt = t + 5000;
      if (this.listenerCount('error')) this.emit('error', err);
    } finally {
      this.rerouting = false;
    }
  }

  publish(state) {
    this.last = state;
    this.emit('state', state);
    return state;
  }
}

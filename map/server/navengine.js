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
const A_LAT = 4.5; // m/s²: cars slow down to take a turn at most this hard (urban turns at low speed)
const A_BRAKE = 4; // m/s²: firm braking; a car that cannot slow enough for a turn by braking is not taking it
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
    this.leaving = false; // not taking the route's turn, as far as the fixes tell
    this.actual = null; // where the car is while off the route or leaving it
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
    this.planner.plan({ fromDirected: { edge: st.edge, s: st.s }, heading: moving ? heading : null, to: p.to, router: p.router || 'valhalla' })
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
    // ...or it took another road out of a junction: off route at once. With 1 Hz fixes the distance
    // test takes 2-3 fixes, while the route line carries the car round a turn it did not take.
    const left = this.init && !this.rerouting ? this.leftAtJunction(q, heading, speed, acc, sNow, pr, inLot) : null;
    const far = !!left || pr.d > Math.max(inLot ? 40 : 22, 2.5 * acc);
    if (left) this.offTime = Math.max(this.offTime + dt, OFF_ROUTE_SECONDS + 0.01);
    else if (far || !headingOk) this.offTime += dt;
    else this.offTime = Math.max(0, this.offTime - 2 * dt);
    if (this.offTime > OFF_ROUTE_SECONDS && !this.rerouting && !this.arrived && t >= (this.retryAt || 0)) this.reroute(ll, heading, t, { left, speed });

    // along-route filter (alpha filter on position, speed from GPS when available)
    this.leaving = false;
    if (!this.init) {
      this.s = pr.s;
      this.v = speed ?? 0;
      this.init = true;
    } else if (!far) {
      const adv = this.advance(this.s, this.v, dt);
      const pred = adv.s;
      // too fast for the route's next turn and already beside it: the car is going straight on
      this.leaving = adv.capped && this.v > 7 && pr.d > Math.max(4, acc);
      this.s = Math.max(this.s - 0.5, Math.min(line.length, pred + 0.25 * (pr.s - pred)));
      // never far ahead of the fix: when the car stops following the route, its projection stalls
      this.s = Math.max(Math.min(this.s, pr.s + Math.max(12, 2 * acc, this.v)), 0);
      // GPS / car speed is Doppler-accurate: follow it within about a second (fixes may come at 1 Hz)
      if (speed != null) this.v += (1 - Math.exp(-dt / 0.4)) * (speed - this.v);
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
    // off the route: where the car really is, for the display (the route line is the wrong road)
    if (this.offTime > 0.5) this.leaving = false;
    this.actual = this.offTime > 0.5 || this.leaving ? this.actualPosition(ll, q, heading, left, speed) : null;
    this.lastQ = q;
    this.lastHeading = heading;
    const remaining = Math.max(0, line.length - this.s);
    if ((remaining < 15 && this.v < 3) || remaining < 3) this.arrived = true; // stopped at, or driving past, the destination
    // destinations are usually parking lots / driveways off the road network
    if (!this.arrived && remaining < ARRIVE_RADIUS_M * 2 && (far || this.offTime > 0.5)) {
      if (dist(q, line.at(line.length).p) < ARRIVE_RADIUS_M) this.arrived = true;
    }
    return this.publish(this.routeState(this.s, base));
  }

  routeState(s, base, predicted = false, { speed = this.v, leaving = this.leaving, actual = this.actual } = {}) {
    const { geom, nav } = this.route;
    const line = geom.line;
    const st = nav.state(s);
    const remaining = Math.max(0, line.length - s);
    return {
      ...base,
      mode: 'route', routeId: this.route.id, predicted,
      matched: toLL(line.at(s).p), heading: bearingOf(line.direction(s - 3, s + 12)), speed,
      s, total: line.length, remaining,
      eta: this.route.time * (remaining / Math.max(1, line.length)),
      // off the route, or (leaving) not taking its turn as far as the fixes tell: actual is where the car is
      offRoute: this.offTime > 0.5, offDist: this.offDist, leaving: !!leaving, actual: this.offTime > 0.5 || leaving ? actual : null, offGraph: !!this.offGraph && this.offTime > 0.5, rerouting: !!this.rerouting, arrived: this.arrived,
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
    const { s, v, capped } = this.advance(this.s, this.v, age);
    if ((this.leaving || (capped && this.v > 7)) && this.lastQ) {
      // too fast for the route's turn: dead-reckon straight on from the last fix until the next one decides
      const brg = this.lastHeading ?? bearingOf(this.route.geom.line.direction(this.s - 12, this.s));
      const rad = (brg * Math.PI) / 180;
      const d = this.v * age;
      const ll = toLL([this.lastQ[0] + Math.sin(rad) * d, this.lastQ[1] + Math.cos(rad) * d]);
      const near = this.nearRouteEdges();
      const hit = this.g.snapDirected(ll, brg, 20, { skip: (e) => near.has(e) || this.g.edges[e].hw === 'service' });
      const ed = hit && this.g.edges[hit.edge];
      const actual = ed ? { matched: toLL(ed.line.at(hit.s).p), heading: bearingOf(ed.line.at(hit.s).t) } : { matched: ll, heading: brg };
      return this.publish(this.routeState(s, this.lastBase, true, { speed: this.v, leaving: true, actual }));
    }
    return this.publish(this.routeState(s, this.lastBase, true, { speed: v }));
  }

  /**
   * Did the car leave the route at a junction? Checks the junction ahead and the one just passed:
   * the fix must be on another road out of it, clearly past the junction, and much nearer that
   * road's lanes than the route's. A GPS heading along that road (and away from the route's)
   * lets this decide on the first such fix. In parking lots (inLot) only a real road counts: people
   * take any aisle. Returns { ed, p } for the road taken, or null.
   */
  leftAtJunction(q, heading, speed, acc, sNow, pr, inLot = false) {
    const { rt, geom, nav } = this.route;
    const R = geom.legRanges;
    const i = nav.legAt(sNow);
    // how far the fix is from an edge's lanes: sideways beyond them, and before / past its ends
    const laneDist = (ed, p) => {
      const [l, r] = this.g.laneBounds(ed.id);
      const side = p.off < l ? l - p.off : p.off > r ? p.off - r : 0;
      return Math.hypot(side, Math.sqrt(Math.max(0, p.d * p.d - p.off * p.off)));
    };
    const useHeading = heading != null && (speed ?? 0) > 4;
    for (const k of [i, i - 1]) {
      if (k < 0 || k + 1 >= rt.legs.length) continue;
      const along = sNow - R[k].d1;
      if (along < -25 || along > 90) continue;
      const eIn = this.g.edges[rt.legs[k].e];
      const eNext = this.g.edges[rt.legs[k + 1].e];
      if (eNext.f !== eIn.t) continue;
      const pn = eNext.line.projectRange(q, 0, Math.min(eNext.line.length, 120));
      const dRoute = Math.min(pr.d, laneDist(eNext, pn));
      let best = null;
      for (const eo of this.g.out[eIn.t]) {
        const ed = this.g.edges[eo];
        if (eo === eNext.id || ed.s === eIn.s || (inLot && ed.hw === 'service')) continue; // the route's road, the way back
        const p = ed.line.projectRange(q, 0, Math.min(ed.line.length, 120));
        if (p.s < 8) continue; // not clearly past the junction yet
        const d = laneDist(ed, p);
        if (!best || d < best.d) best = { ed, p, d };
      }
      if (!best) continue;
      // on that road's lanes, or near them (car GPS can be off by more than it reports) with a
      // heading that leaves no doubt
      const close = best.d <= Math.max(4, acc);
      const hAlt = useHeading ? Math.abs(angleDiff(bearingOf(best.p.t), heading)) : 180;
      const hNext = useHeading ? Math.abs(angleDiff(eNext.startBrg, heading)) : 0;
      const strong = close ? hAlt < 40 && hNext > 50 : hAlt < 25 && hNext > 60;
      if (!close && !(strong && best.d <= Math.max(8, 2.5 * acc))) continue;
      const sep = dRoute - best.d;
      // (at a crossing the roads' lanes are only metres apart 10 m past it: there the heading decides)
      if (strong ? sep >= Math.max(2, 0.5 * acc) : sep >= Math.max(12, 2.5 * acc) && best.p.s >= 15) return best;
    }
    return null;
  }

  /** the route's edges around the car: a car leaving the route is on some other road */
  nearRouteEdges() {
    const legs = this.route.rt.legs;
    const i = this.route.nav.legAt(this.s);
    const set = new Set();
    for (let k = Math.max(0, i - 2); k <= Math.min(legs.length - 1, i + 3); k++) set.add(legs[k].e);
    return set;
  }

  /** where the car is when it is off the route: on the road it took, else the nearest other road */
  actualPosition(ll, q, heading, left, speed = null) {
    if (left) return { matched: toLL(left.p.p), heading: bearingOf(left.p.t), road: roadName(left.ed) };
    const near = this.nearRouteEdges();
    // (at speed, not a parking aisle that happens to be nearer than the street: GPS is off by metres)
    const fast = (speed ?? 0) > 6;
    const hit = (fast && this.g.snapDirected(ll, heading, 30, { skip: (e) => near.has(e) || this.g.edges[e].hw === 'service' }))
      || this.g.snapDirected(ll, heading, 30, { skip: (e) => near.has(e) }) || this.g.snapDirected(ll, heading, 30);
    if (!hit) return { matched: ll, heading };
    const ed = this.g.edges[hit.edge];
    return { matched: toLL(ed.line.at(hit.s).p), heading: bearingOf(ed.line.at(hit.s).t), road: roadName(ed) };
  }

  /**
   * Where the car is along the route dt seconds after s at speed v: through the turns at junctions
   * no faster than a car takes them. A car still at full speed where the route turns is not taking
   * the turn, so the drawn car waits at the corner for the next fix instead of racing round it.
   * Returns { s, v, capped } (v: the speed at the new position; capped: the car cannot brake enough
   * to take a turn ahead).
   */
  advance(s, v, dt) {
    const { geom, nav } = this.route;
    const line = geom.line;
    const R = geom.legRanges;
    let t = 0;
    let u = v;
    let capped = false;
    const s0 = s;
    while (t < dt - 1e-6 && s < line.length && v > 0.05) {
      u = v;
      const k = nav.legAt(s);
      // junction connectors (and a few metres either side): where the route turns between roads
      const inTurn = (k + 1 < R.length && s > R[k].d1 - 6) || (k > 0 && s < R[k].d0 + 6);
      if (inTurn) {
        // (over ±8 m: the line has small kinks where a junction's curve meets the roads)
        const turn = Math.abs(angleDiff(bearingOf(line.direction(s - 8, s)), bearingOf(line.direction(s, s + 8))));
        const curv = (turn * Math.PI) / 180 / 8;
        if (curv > 1e-3) u = Math.max(2, Math.min(v, Math.sqrt(A_LAT / curv)));
        // even braking hard from here, the car would reach the turn far too fast to take it
        if (u * 1.6 < Math.sqrt(Math.max(0, v * v - 2 * A_BRAKE * (s - s0)))) capped = true;
      }
      const ds = Math.min(1, (dt - t) * u);
      s += ds;
      t += ds / u;
    }
    return { s: Math.min(s, line.length), v: u, capped };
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

  /** left: the road the car took out of a junction (leftAtJunction), speed: m/s */
  async reroute(ll, heading, t = Date.now(), { left = null, speed = null } = {}) {
    // from the road the car took; else the nearest road that is not the route it left (and, at
    // speed, not a parking aisle that GPS error puts nearer than the street)
    const near = this.route ? this.nearRouteEdges() : new Set();
    const service = (e) => this.g.edges[e].hw === 'service';
    const start = (left && this.g.isRoutableEdge(left.ed.id) ? { edge: left.ed.id, s: left.p.s } : null)
      || ((speed ?? 0) > 6 && this.g.snapDirected(ll, heading, 40, { routable: true, skip: (e) => near.has(e) || service(e) }))
      || this.g.snapDirected(ll, heading, 40, { routable: true, skip: (e) => near.has(e) })
      || this.g.snapDirected(ll, heading, 40, { routable: true });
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
      const rec = await this.planner.plan({ fromDirected: { edge: start.edge, s: start.s }, heading, to: this.route.to, router });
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

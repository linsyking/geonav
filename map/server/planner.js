// Route planning service: Valhalla (or the built-in A*) -> lane plan -> lane-level geometry.
import { route as astar, pathCost } from '../web/js/router.js';
import { planRoute } from '../web/js/lanes.js';
import { buildRouteGeometry } from '../web/js/routegeom.js';
import { makeNav } from '../web/js/nav.js';
import { toLL } from '../web/js/geo.js';
import { followShape } from './valhalla.js';

// lane-graph highway class -> Valhalla road class (ramps are left unconstrained)
const VALHALLA_CLASS = {
  motorway: 'motorway', trunk: 'trunk', primary: 'primary', secondary: 'secondary', tertiary: 'tertiary',
  unclassified: 'unclassified', residential: 'residential', living_street: 'residential',
};

const r6 = ([x, y]) => [Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6];
const r2 = (x) => Math.round(x * 100) / 100;

/**
 * Find stretches of a route that loop (travel far more than the straight-line distance between their
 * ends, e.g. leaving a road onto ramps and coming back to it) and replace each with the fastest local
 * path between the same two points that avoids parking aisles / driveways. Keeps everything else.
 */
export function repairDetours(g, rt) {
  let legs = rt.legs.map((l) => ({ ...l }));
  let repaired = 0;
  let saved = 0;
  let savedM = 0;
  const len = (l) => Math.max(0, l.s1 - l.s0);
  for (let guard = 0; guard < 5; guard++) {
    let fix = null;
    // cumulative length at the end of each leg
    const cum = [];
    let acc = 0;
    for (const l of legs) cum.push((acc += len(l)));
    outer: for (let i = 0; i < legs.length - 2; i++) {
      const a = g.nodes[g.edges[legs[i].e].t].xy;
      for (let j = i + 2; j < legs.length; j++) {
        const between = cum[j - 1] - cum[i]; // path length from the end of leg i to the start of leg j
        if (between > 1500) break;
        const b = g.nodes[g.edges[legs[j].e].f].xy;
        const straight = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (between < 120 || between < 1.6 * straight + 30) continue; // cheap pre-filter; the gain check decides
        const sectionUsesService = legs.slice(i + 1, j).some((l) => g.edges[l.e].hw === 'service');
        const target = g.edges[legs[j].e];
        const local = astar(g, { edge: legs[i].e, s: g.edges[legs[i].e].line.length - 0.01 }, { seg: target.s, s: target.d === 1 ? 0.5 : target.line.length - 0.5 }, {
          factor: (e) => (e === legs[j].e || g.edges[e].s !== target.s ? (!sectionUsesService && g.edges[e].hw === 'service' ? 50 : 1) : 1000),
        });
        if (!local || local.legs[local.legs.length - 1].e !== legs[j].e) continue;
        const oldSection = legs.slice(i, j + 1).map((l, k, arr) => ({ ...l, s0: k === 0 ? l.s0 : 0, s1: k === arr.length - 1 ? 0.5 : g.edges[l.e].line.length }));
        const newSection = local.legs.map((l, k, arr) => ({ ...l, s0: k === 0 ? legs[i].s0 : 0, s1: k === arr.length - 1 ? 0.5 : g.edges[l.e].line.length }));
        const gain = pathCost(g, oldSection) - pathCost(g, newSection);
        if (gain > 10) {
          fix = { i, j, mid: local.legs.slice(1, -1), gain, dm: between - (local.length - len(local.legs[0]) - 0.5) };
          break outer;
        }
      }
    }
    if (!fix) break;
    legs = [...legs.slice(0, fix.i + 1), ...fix.mid.map((l) => ({ e: l.e, s0: 0, s1: g.edges[l.e].line.length })), ...legs.slice(fix.j)];
    repaired++;
    saved += fix.gain;
    savedM += fix.dm;
  }
  if (!repaired) return { rt, repaired: 0 };
  const length = legs.reduce((a, l) => a + len(l), 0);
  return { rt: { ...rt, legs, length, time: pathCost(g, legs) }, repaired, saved, savedM };
}

export class Planner {
  constructor(g, valhalla) {
    this.g = g;
    this.valhalla = valhalla;
    this.nextId = 1;
  }

  pointOf(snap) {
    const g = this.g;
    const line = snap.edge != null ? g.edges[snap.edge].line : g.segments[snap.seg].line;
    return toLL(line.at(snap.s).p);
  }

  /**
   * from / to: [lon, lat] or snaps; fromDirected: { edge, s } for a moving vehicle
   * router: 'valhalla' (falls back to built-in when Valhalla is down) | 'builtin'
   */
  roadClassOf(snap) {
    const e = snap.edge != null ? snap.edge : this.g.segEdges[snap.seg][0];
    return VALHALLA_CLASS[this.g.edges[e].hw] || null;
  }

  async plan({ from, to, fromDirected, heading = null, toHeading = null, router = 'valhalla' }) {
    const g = this.g;
    // prefer roads in the connected network: a destination snapped onto an island (behind a private
    // gate, a one-way stub) has no route
    const toSnap = to && to.seg != null ? to : g.snap(to, 400, { routable: true }) || g.snap(to);
    const fromSnap = fromDirected || (from && from.seg != null ? from : g.snap(from, 250, { routable: true }) || g.snap(from));
    if (!fromSnap || !toSnap) throw Object.assign(new Error('Point is not near a drivable road in the map area'), { status: 400 });
    const t0 = performance.now();
    let rt = null;
    let vr = null;
    let used = 'builtin';
    let note = null;
    if (router === 'valhalla') {
      try {
        vr = await this.valhalla.route(this.pointOf(fromSnap), this.pointOf(toSnap), heading, {
          toHeading, fromClass: this.roadClassOf(fromSnap), toClass: this.roadClassOf(toSnap),
        });
        let ways = null;
        try {
          ways = await this.valhalla.wayIds(vr.encoded);
        } catch {
          note = 'Valhalla way ids unavailable; matched by geometry only';
        }
        rt = followShape(g, fromSnap, toSnap, vr.shape, ways);
        used = 'valhalla';
      } catch (err) {
        note = `Valhalla unavailable (${err.message}); used the built-in router`;
        vr = null;
      }
    }
    // Valhalla's car costing occasionally refuses a legal move (e.g. straight through on E Koenig Ln at
    // Airport Blvd: bicycles go straight, cars are sent round a ramp loop) and detours: repair such
    // loops locally, keeping the rest of Valhalla's route
    if (rt && used === 'valhalla') {
      const fixed = repairDetours(g, rt);
      if (fixed.repaired) {
        note = `repaired ${fixed.repaired} detour(s) in Valhalla's route (${Math.round(fixed.saved)} s, ${Math.round(fixed.savedM)} m shorter)`;
        rt = fixed.rt;
      }
    }
    if (!rt) rt = astar(g, fromSnap, toSnap);
    if (!rt) {
      // last resort: start and end on the nearest connected roads
      const from2 = fromSnap.edge != null
        ? g.snapDirected(this.pointOf(fromSnap), heading, 150, { routable: true }) || g.snapDirected(this.pointOf(fromSnap), null, 300, { routable: true })
        : g.snap(this.pointOf(fromSnap), 400, { routable: true });
      // (closed grounds such as Camp Mabry, or roads that connect outside the map area: go as close as possible)
      const to2 = g.snap(this.pointOf(toSnap), 600, { routable: true }) || g.snap(this.pointOf(toSnap), 3000, { routable: true });
      if (from2 && to2) rt = astar(g, from2.edge != null ? { edge: from2.edge, s: from2.s } : from2, to2);
    }
    if (!rt) throw Object.assign(new Error('No route found between these points'), { status: 404 });
    return this.build(rt, { to: toSnap, router: used, note, time: vr ? vr.time : rt.time, valhalla: vr, t0 });
  }

  /**
   * route record (lane plan + lane-level geometry + nav helper) for an already computed path. The
   * geometry is at true scale: GPS is matched against it. Displays that draw lanes wider than real
   * get their own copy from view().
   */
  build(rt, { to, router = 'builtin', note = null, time = rt.time, valhalla = null, t0 = performance.now() }) {
    const plan = planRoute(this.g, rt);
    const geom = buildRouteGeometry(this.g, rt, plan);
    const nav = makeNav(rt, plan, geom);
    const rec = { id: this.nextId++, rt, plan, geom, nav, to, router, note, time, valhalla, views: new Map(), ms: Math.round(performance.now() - t0) };
    rec.json = this.serialize(rec);
    return rec;
  }

  /**
   * The route for a display whose lane tiles are drawn at lane scale xs: the lane-level line at
   * that scale, and smap, pairs of route distances (true-scale line, this line) at each leg's ends.
   * Guidance states carry s on the true-scale line; displays map it through smap.
   */
  view(rec, xs = 1) {
    if (!(xs > 1)) return rec.json;
    let part = rec.views.get(xs);
    if (!part) {
      const geom = buildRouteGeometry(this.g, rec.rt, rec.plan, { xs });
      const smap = [];
      rec.geom.legRanges.forEach((r, i) => {
        const v = geom.legRanges[i];
        smap.push(r2(r.d0), r2(v.d0), r2(r.d1), r2(v.d1));
      });
      part = { xs, ll: geom.ll.map(r6), legRanges: legRangesJSON(geom), smap };
      rec.views.set(xs, part);
    }
    return { ...rec.json, ...part }; // after rec.json: its destination may be set later
  }

  serialize(rec) {
    const { rt, plan, geom, valhalla: vr } = rec;
    return {
      id: rec.id, router: rec.router, note: rec.note, ms: rec.ms, time: rec.time, length: rt.length, xs: 1,
      legs: rt.legs.map((l) => ({ e: l.e, s0: r2(l.s0), s1: r2(l.s1) })),
      ll: geom.ll.map(r6),
      legRanges: legRangesJSON(geom),
      plan: {
        maneuvers: plan.maneuvers, roads: plan.roads, laneChanges: plan.laneChanges,
        entries: plan.entries, exits: plan.exits, names: plan.names, laneCounts: plan.laneCounts, controls: plan.controls,
        legHw: rt.legs.map((l) => this.g.edges[l.e].hw),
      },
      valhalla: vr ? { time: vr.time, length: vr.length, maneuvers: vr.maneuvers, matchedEdges: rt.matchedEdges } : null,
    };
  }
}

function legRangesJSON(geom) {
  return geom.legRanges.map((r) => ({ d0: r2(r.d0), d1: r2(r.d1), cA: r2(r.cA), cB: r2(r.cB), speed: r.speed }));
}

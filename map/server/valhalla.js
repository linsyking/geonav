// Valhalla client + mapping of a Valhalla route onto the lane graph.
//
// Valhalla decides *which roads* to take (good costing, restrictions, ETAs). The lane planner needs
// the route as a sequence of our graph edges, so we (1) ask Valhalla's map matcher which OSM ways the
// route uses (keeps stacked roads such as the I-35 decks apart), (2) mark our edges that lie on those
// ways, hug the route shape and point the same way, and (3) run our A* with every other edge made
// expensive, which reproduces Valhalla's path exactly where both graphs agree.
import { Line, toXY, toLL, dist, dot, sub, norm } from '../web/js/geo.js';
import { route as astar } from '../web/js/router.js';

const LANE_BITS = [
  [1, 'none'], [2, 'through'], [4, 'sharp_left'], [8, 'left'], [16, 'slight_left'], [32, 'slight_right'],
  [64, 'right'], [128, 'sharp_right'], [256, 'reverse'], [512, 'merge_to_left'], [1024, 'merge_to_right'],
];
const maskToList = (m) => LANE_BITS.filter(([b]) => m & b).map(([, n]) => n);

export function decodePolyline6(str) {
  const out = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  while (i < str.length) {
    for (const which of [0, 1]) {
      let shift = 0;
      let result = 0;
      let b;
      do {
        b = str.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += d;
      else lon += d;
    }
    out.push([lon / 1e6, lat / 1e6]);
  }
  return out;
}

export class Valhalla {
  constructor(url = process.env.VALHALLA_URL || 'http://127.0.0.1:8002') {
    this.url = url;
  }

  async available() {
    try {
      const r = await fetch(`${this.url}/status`, { signal: AbortSignal.timeout(1000) });
      return r.ok;
    } catch {
      return false;
    }
  }

  async post(action, body) {
    const r = await fetch(`${this.url}/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(`valhalla ${action}: ${j.error || r.status}`);
    return j;
  }

  /**
   * from/to: [lon, lat]; heading: vehicle heading at the start (degrees);
   * opts.toHeading: travel direction at the destination; opts.fromClass / opts.toClass: Valhalla road
   * class of the road we snapped to, so Valhalla snaps to the same road and not to an overlapping
   * one (frontage road vs. freeway main lanes, stacked decks).
   */
  async route(from, to, heading = null, opts = {}) {
    const loc = (ll, hdg, cls) => {
      const l = { lon: ll[0], lat: ll[1], type: 'break', radius: 0 };
      if (hdg != null) Object.assign(l, { heading: Math.round(hdg), heading_tolerance: 45 });
      if (cls) l.search_filter = { min_road_class: cls, max_road_class: cls };
      return l;
    };
    const j = await this.post('route', {
      locations: [loc(from, heading, opts.fromClass), loc(to, opts.toHeading ?? null, opts.toClass)],
      costing: 'auto', turn_lanes: true, directions_options: { units: 'kilometers' },
    });
    const leg = j.trip.legs[0];
    return {
      encoded: leg.shape,
      shape: decodePolyline6(leg.shape),
      time: j.trip.summary.time,
      length: j.trip.summary.length * 1000,
      maneuvers: leg.maneuvers.map((m) => ({
        instruction: m.instruction, type: m.type, length: Math.round(m.length * 1000), time: m.time,
        begin: m.begin_shape_index, end: m.end_shape_index,
        lanes: m.lanes ? m.lanes.map((l) => ({
          directions: maskToList(l.directions),
          active: l.active != null ? maskToList(l.active) : [],
          valid: l.valid != null ? maskToList(l.valid) : [],
        })) : null,
      })),
    };
  }

  /**
   * Map-match a noisy GPS trace (Valhalla Meili): returns the matched road shape, the OSM ways used
   * and per-point match info. points: [{ lat, lon, time (s), heading? }]
   */
  async matchTrace(points) {
    const j = await this.post('trace_attributes', {
      shape: points.map((p) => ({ lat: p.lat, lon: p.lon, time: p.time, ...(p.heading != null ? { heading: p.heading, heading_tolerance: 60 } : {}) })),
      costing: 'auto', shape_match: 'map_snap', use_timestamps: true,
      trace_options: { search_radius: 30, gps_accuracy: 5 },
      filters: { attributes: ['edge.way_id', 'edge.names', 'shape', 'matched.point', 'matched.type', 'matched.distance_from_trace_point', 'matched.edge_index'], action: 'include' },
    });
    return {
      shape: decodePolyline6(j.shape),
      ways: new Set((j.edges || []).map((e) => e.way_id)),
      names: (j.edges || []).map((e) => (e.names || [])[0] || ''),
      matched: j.matched_points || [],
    };
  }

  /** OSM way ids along an encoded route shape (Valhalla map matching, edge walk) */
  async wayIds(encoded) {
    const j = await this.post('trace_attributes', {
      encoded_polyline: encoded, shape_match: 'edge_walk', costing: 'auto',
      filters: { attributes: ['edge.way_id'], action: 'include' },
    });
    return new Set((j.edges || []).map((e) => e.way_id));
  }
}

/** edges of our graph that lie on the given route shape (same way, close, same direction) */
export function edgesOnShape(g, shapeLL, ways) {
  const shape = new Line(shapeLL.map(toXY));
  const cell = 30;
  const grid = new Map();
  for (let i = 0; i < shape.pts.length - 1; i++) {
    const [x0, y0] = shape.pts[i];
    const [x1, y1] = shape.pts[i + 1];
    for (let cx = Math.floor(Math.min(x0, x1) / cell); cx <= Math.floor(Math.max(x0, x1) / cell); cx++) {
      for (let cy = Math.floor(Math.min(y0, y1) / cell); cy <= Math.floor(Math.max(y0, y1) / cell); cy++) {
        const k = `${cx},${cy}`;
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(i);
      }
    }
  }
  const nearest = (p) => {
    let best = null;
    const cx = Math.floor(p[0] / cell);
    const cy = Math.floor(p[1] / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const i of grid.get(`${cx + dx},${cy + dy}`) || []) {
          const a = shape.pts[i];
          const b = shape.pts[i + 1];
          const ab = sub(b, a);
          const l2 = dot(ab, ab) || 1e-9;
          const t = Math.max(0, Math.min(1, dot(sub(p, a), ab) / l2));
          const d = dist(p, [a[0] + ab[0] * t, a[1] + ab[1] * t]);
          if (!best || d < best.d) best = { d, dir: norm(ab) };
        }
      }
    }
    return best;
  };

  const cand = new Set();
  for (let s = 0; s <= shape.length; s += 20) for (const si of g.segmentsNear(shape.at(s).p, 25)) cand.add(si);
  const on = new Set();
  for (const si of cand) {
    if (ways && !ways.has(g.segments[si].way)) continue;
    for (const e of g.segEdges[si]) {
      const ln = g.edges[e].line;
      const n = Math.max(2, Math.min(20, Math.ceil(ln.length / 10)));
      let ok = 0;
      for (let k = 0; k <= n; k++) {
        const { p, t } = ln.at((ln.length * k) / n);
        const nb = nearest(p);
        if (nb && nb.d < 6 && dot(t, nb.dir) > 0.5) ok++;
      }
      if (ok >= Math.ceil((n + 1) * 0.8)) on.add(e);
    }
  }
  return on;
}

/**
 * Reproduce an arbitrary driven path (loops, U-turns, revisits included) on the lane graph: cut the
 * matched shape into ~250 m pieces and route each piece with A* biased to that piece only, continuing
 * from exactly where the previous piece ended. Returns { legs, length, time } or null.
 */
export function pathAlongShape(g, shapeLL, ways, step = 250) {
  const shape = new Line(shapeLL.map(toXY));
  if (shape.length < 5) return null;
  const cuts = [];
  for (let s = 0; s < shape.length; s += step) cuts.push(s);
  cuts.push(shape.length);
  const snapAt = (s) => {
    const { p, t } = shape.at(Math.min(shape.length, s));
    const brg = (Math.atan2(t[0], t[1]) * 180) / Math.PI;
    return g.snapDirected(toLL(p), (brg + 360) % 360, 15);
  };
  // the trace may start in a parking lot (not in the lane graph): begin at the first point on a road
  let cur = null;
  let s0 = 0;
  for (; s0 < shape.length && !cur; s0 += 10) cur = snapAt(s0);
  if (!cur) return null;
  cur = { edge: cur.edge, s: cur.s };
  while (cuts.length > 1 && cuts[1] <= s0) cuts.splice(1, 1);
  const legs = [];
  for (let i = 1; i < cuts.length; i++) {
    const target = snapAt(cuts[i]);
    if (!target) continue;
    const lo = Math.max(0, cuts[i - 1] - 30);
    const hi = Math.min(shape.length, cuts[i] + 30);
    const piece = shape.offsetPoints(lo, hi, () => 0).map(toLL);
    const on = edgesOnShape(g, piece, ways);
    const tEd = g.edges[target.edge];
    const toSnap = { seg: tEd.s, s: tEd.d === 1 ? target.s : tEd.line.length - target.s };
    const rt = astar(g, cur, toSnap, { factor: (e) => (on.has(e) ? 1 : 30) });
    if (!rt) continue;
    for (const leg of rt.legs) {
      const last = legs[legs.length - 1];
      if (last && last.e === leg.e && Math.abs(last.s1 - leg.s0) < 0.5) last.s1 = leg.s1;
      else legs.push({ ...leg });
    }
    const end = legs[legs.length - 1];
    cur = { edge: end.e, s: end.s1 };
  }
  if (!legs.length) return null;
  const length = legs.reduce((a, l) => a + (l.s1 - l.s0), 0);
  const time = legs.reduce((a, l) => a + (l.s1 - l.s0) / g.edges[l.e].v, 0);
  return { legs, length, time };
}

/** A* on our graph biased to Valhalla's path */
export function followShape(g, from, to, shapeLL, ways) {
  const on = edgesOnShape(g, shapeLL, ways);
  const rt = astar(g, from, to, { factor: (e) => (on.has(e) ? 1 : 30) });
  if (rt) rt.matchedEdges = on.size;
  return rt;
}

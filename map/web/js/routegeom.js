// Lane-level route polyline: follows the planned lane on every road, changes lanes smoothly,
// and curves through intersections from the approach lane into the target lane.
import { Line, cubic, dist, add, mul, sub, smoothstep, toLL } from './geo.js';
import { isFreeway } from './graph.js';

/**
 * opts.late: change lanes at the last moment (used to simulate a driver who ignores early advice)
 * opts.xs: lane scale, matching the lane tiles the route is drawn on (see buildRoadData)
 */
export function buildRouteGeometry(g, rt, plan, opts = {}) {
  const xs = opts.xs || 1;
  const legs = rt.legs;
  const m = legs.length;
  const pieces = legs.map((l, i) => {
    const ed = g.edges[l.e];
    const L = ed.line.length;
    let lo = i === 0 ? l.s0 : Math.max(l.s0, Math.min(g.setStart(l.e) * xs, L * 0.45));
    let hi = i === m - 1 ? l.s1 : Math.min(l.s1, L - Math.min(g.setEnd(l.e) * xs, L * 0.45));
    if (hi < lo) {
      if (i === 0) hi = lo;
      else if (i === m - 1) lo = hi;
      else lo = hi = (lo + hi) / 2;
    }
    const a = plan.entries[i];
    const b = plan.exits[i];
    const offA = g.laneCenter(l.e, a) * xs;
    const offB = g.laneCenter(l.e, b) * xs;
    let sA = lo;
    let sB = lo;
    if (a !== b) {
      const fw = isFreeway(ed.hw);
      const total = Math.abs(b - a) * (fw ? 90 : 25);
      const avail = hi - lo;
      const margin = Math.min(8, avail * 0.15);
      // finish the change a little before the end of the road, not at the last moment
      const lead = opts.late ? 0 : Math.min(fw ? 300 : 40, Math.max(0, avail - total - 2 * margin) * 0.5);
      sB = hi - margin - lead;
      sA = sB - total;
      if (sA < lo + margin) {
        sA = lo + margin;
        sB = Math.min(hi - margin, sA + total);
      }
      if (sB <= sA) {
        sA = lo;
        sB = hi;
      }
    }
    const offFn = (s) => (s <= sA ? offA : s >= sB ? offB : offA + (offB - offA) * smoothstep((s - sA) / (sB - sA || 1)));
    const pts = hi - lo < 0.05
      ? [ed.line.offsetAt(lo, offFn(lo))]
      : ed.line.offsetPoints(lo, hi, offFn, a !== b ? [[sA, sB]] : []);
    return { pts, lo, sA, sB, changes: a !== b, tStart: ed.line.at(lo).t, tEnd: ed.line.at(hi).t, speed: ed.v };
  });

  const xy = [];
  const legRanges = [];
  let line;
  for (let i = 0; i < m; i++) {
    const pc = pieces[i];
    if (i > 0 && xy.length) {
      const p0 = xy[xy.length - 1];
      const p3 = pc.pts[0];
      const d = dist(p0, p3);
      if (d > 0.3) {
        const h = Math.min(d * 0.45, 30);
        const c1 = add(p0, mul(pieces[i - 1].tEnd, h));
        const c2 = sub(p3, mul(pc.tStart, h));
        const n = Math.max(4, Math.min(24, Math.ceil(d / 2.5)));
        xy.push(...cubic(p0, c1, c2, p3, n).slice(0, -1));
      }
    }
    const startIdx = xy.length;
    for (const p of pc.pts) {
      if (xy.length && dist(xy[xy.length - 1], p) < 0.05) continue;
      xy.push(p);
    }
    legRanges.push({ startIdx, endIdx: xy.length - 1, speed: pc.speed });
  }
  if (xy.length < 2) xy.push(add(xy[0], [0.1, 0.1]));
  line = new Line(xy);
  legRanges.forEach((r, i) => {
    const pc = pieces[i];
    r.d0 = line.cum[Math.min(r.startIdx, xy.length - 1)];
    r.d1 = line.cum[Math.max(0, Math.min(r.endIdx, xy.length - 1))];
    // lane-change window in route distance (offset lines are ~ as long as the centre line)
    r.cA = pc.changes ? r.d0 + (pc.sA - pc.lo) : r.d0;
    r.cB = pc.changes ? r.d0 + (pc.sB - pc.lo) : r.d0;
  });
  return { line, ll: xy.map(toLL), legRanges };
}

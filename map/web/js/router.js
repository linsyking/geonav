// Edge-based A* (state = directed edge) so turn restrictions and turn costs are exact.
import { dist } from './geo.js';

class Heap {
  constructor() {
    this.k = [];
    this.v = [];
  }
  get size() {
    return this.k.length;
  }
  push(key, val) {
    const { k, v } = this;
    let i = k.length;
    k.push(key);
    v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p];
      v[i] = v[p];
      i = p;
    }
    k[i] = key;
    v[i] = val;
  }
  pop() {
    const { k, v } = this;
    const topK = k[0];
    const topV = v[0];
    const lk = k.pop();
    const lv = v.pop();
    if (k.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= k.length) break;
        const r = l + 1;
        const c = r < k.length && k[r] < k[l] ? r : l;
        if (k[c] >= lk) break;
        k[i] = k[c];
        v[i] = v[c];
        i = c;
      }
      k[i] = lk;
      v[i] = lv;
    }
    return [topK, topV];
  }
}

const MAX_SPEED = 36; // m/s (~80 mph), keeps the A* heuristic admissible

/** seconds added for making the turn eIn -> eOut (Infinity if not allowed) */
export function turnCost(g, eIn, eOut) {
  if (g.isBanned(eIn, eOut)) return Infinity;
  const a = g.edges[eIn];
  const b = g.edges[eOut];
  const v = a.t;
  if (b.s === a.s) {
    // U-turn back along the same road: only at dead ends
    const others = g.out[v].filter((x) => g.edges[x].s !== a.s);
    return others.length ? Infinity : 30;
  }
  const ang = g.turnAngle(eIn, eOut);
  const abs = Math.abs(ang);
  let c;
  if (abs < 30) c = 0;
  else if (abs < 70) c = 3;
  else if (abs < 150) c = ang > 0 ? 6 : 14;
  else c = 45;
  // expected delay of the control on this approach (OSM + City of Austin)
  const tc = a.tc;
  if (tc === 'signal') c += abs < 30 ? 6 : ang > 0 ? 4 : 12;
  else if (tc === 'stop' || tc === 'allstop') c += abs >= 30 && ang < 0 ? 9 : 6;
  else if (tc === 'yield') c += 2;
  else if (g.streetDegree(v) >= 3 && abs >= 30 && ang < 0) c += 4; // unprotected left across traffic
  // don't cut through parking lots / driveways unless the trip starts or ends there
  if (b.hw === 'service' && a.hw !== 'service') c += 20;
  return c;
}

const travelTime = (ed, meters) => meters / ed.v;

/**
 * Route between two positions. `from` is { seg, s } (either direction) or { edge, s } (a moving
 * vehicle: only that direction); `to` is { seg, s }.
 * opts.factor(e): cost multiplier per edge (used to follow an external router's path).
 * Returns { legs: [{ e, s0, s1 }], time, length } or null.
 */
export function route(g, from, to, opts = {}) {
  const factor = opts.factor || null;
  const startCands = [];
  const goalCands = new Map(); // edge -> distance along that edge to the goal
  if (from.edge != null) startCands.push({ e: from.edge, s0: from.s });
  else for (const e of g.segEdges[from.seg]) {
    const ed = g.edges[e];
    startCands.push({ e, s0: ed.d === 1 ? from.s : ed.line.length - from.s });
  }
  for (const e of g.segEdges[to.seg]) {
    const ed = g.edges[e];
    goalCands.set(e, ed.d === 1 ? to.s : ed.line.length - to.s);
  }
  if (!startCands.length || !goalCands.size) return null;
  const travel = factor ? (ed, m) => (m / ed.v) * factor(ed.id) : travelTime;

  const goalXY = g.segments[to.seg].line.at(to.s).p;
  const h = (e) => dist(g.nodes[g.edges[e].t].xy, goalXY) / MAX_SPEED;

  const best = new Float64Array(g.edges.length).fill(Infinity);
  const prev = new Int32Array(g.edges.length).fill(-1);
  const startOff = new Map();
  const heap = new Heap();
  let bestGoal = { cost: Infinity, prevEdge: -1, edge: -1 };

  for (const { e, s0 } of startCands) {
    const ed = g.edges[e];
    const t = goalCands.get(e);
    if (t !== undefined && t >= s0 - 0.5) {
      const c = travel(ed, Math.max(0, t - s0));
      if (c < bestGoal.cost) bestGoal = { cost: c, prevEdge: -1, edge: e, direct: true, s0 };
    }
    const c = travel(ed, ed.line.length - s0);
    if (c < best[e]) {
      best[e] = c;
      startOff.set(e, s0);
      heap.push(c + h(e), e);
    }
  }

  while (heap.size) {
    const [key, e] = heap.pop();
    if (key >= bestGoal.cost) break;
    const base = best[e];
    if (key - h(e) > base + 1e-9) continue; // stale entry
    const v = g.edges[e].t;
    for (const f of g.out[v]) {
      const tc = turnCost(g, e, f);
      if (!Number.isFinite(tc)) continue;
      const c0 = base + tc;
      const t = goalCands.get(f);
      if (t !== undefined) {
        const cg = c0 + travel(g.edges[f], t);
        if (cg < bestGoal.cost) bestGoal = { cost: cg, prevEdge: e, edge: f };
      }
      const c = c0 + travel(g.edges[f], g.edges[f].line.length);
      if (c < best[f]) {
        best[f] = c;
        prev[f] = e;
        startOff.delete(f);
        heap.push(c + h(f), f);
      }
    }
  }

  if (!Number.isFinite(bestGoal.cost)) return null;

  let legs;
  if (bestGoal.direct) {
    legs = [{ e: bestGoal.edge, s0: bestGoal.s0, s1: goalCands.get(bestGoal.edge) }];
  } else {
    const chain = [];
    for (let e = bestGoal.prevEdge; e !== -1; e = prev[e]) chain.push(e);
    chain.reverse();
    legs = chain.map((e) => ({ e, s0: 0, s1: g.edges[e].line.length }));
    legs[0].s0 = startOff.get(chain[0]) ?? 0;
    legs.push({ e: bestGoal.edge, s0: 0, s1: goalCands.get(bestGoal.edge) });
  }
  const length = legs.reduce((acc, l) => acc + (l.s1 - l.s0), 0);
  return { legs, time: bestGoal.cost, length };
}

/** time (s) of a path of legs under this router's model: travel + turn / traffic-control delays */
export function pathCost(g, legs) {
  let c = 0;
  for (let i = 0; i < legs.length; i++) {
    const l = legs[i];
    c += travelTime(g.edges[l.e], Math.max(0, l.s1 - l.s0));
    if (i + 1 < legs.length) c += turnCost(g, l.e, legs[i + 1].e);
  }
  return c;
}

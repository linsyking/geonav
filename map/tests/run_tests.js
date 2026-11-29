// Headless checks of routing + lane planning + lane geometry on the real downtown graph.
import { readFileSync } from 'node:fs';
import { Graph } from '../web/js/graph.js';
import { route } from '../web/js/router.js';
import { planRoute, validLanes, mapLanes, classify } from '../web/js/lanes.js';
import { buildRouteGeometry } from '../web/js/routegeom.js';

let failures = 0;
const check = (cond, msg) => { if (!cond) { failures++; console.error('FAIL:', msg); } };

// ---- unit checks of lane semantics -------------------------------------------------------
{
  const ed = { n: 4, tl: [['left'], ['through'], ['through'], ['right']], hw: 'primary' };
  check(JSON.stringify(validLanes(ed, 'left').lanes) === '[0]', 'left lane for left turn');
  check(JSON.stringify(validLanes(ed, 'through').lanes) === '[1,2]', 'through lanes');
  check(JSON.stringify(validLanes(ed, 'right').lanes) === '[3]', 'right lane for right turn');
  const shared = { n: 3, tl: [['left'], ['through'], ['through', 'right']], hw: 'primary' };
  check(JSON.stringify(validLanes(shared, 'right').lanes) === '[2]', 'shared through;right');
  const none = { n: 3, tl: [['left'], ['none'], ['none']], hw: 'primary' };
  check(JSON.stringify(validLanes(none, 'right').lanes) === '[2]', 'US rule: right from rightmost when unmarked');
  const untagged = { n: 3, tl: null, hw: 'primary' };
  check(JSON.stringify(validLanes(untagged, 'left').lanes) === '[0]', 'untagged left -> leftmost');
  check(JSON.stringify(validLanes(untagged, 'through').lanes) === '[0,1,2]', 'untagged through -> all');
  const exit = { n: 4, tl: [['through'], ['through'], ['through', 'slight_right'], ['slight_right']], hw: 'motorway' };
  check(JSON.stringify(validLanes(exit, 'slight_right', true).lanes) === '[2,3]', 'motorway exit lanes');
  // dual right turn onto a 3-lane road -> two rightmost lanes
  const m = mapLanes([2, 3], 'right', 3, { tl: null });
  check(m.get(2) === 1 && m.get(3) === 2, 'dual right turn mapping');
  // 2 lanes continue into left|through|through bay -> through lanes shift right
  const bay = mapLanes([0, 1], 'through', 3, { tl: [['left'], ['through'], ['through']] });
  check(bay.get(0) === 1 && bay.get(1) === 2, 'left-bay mapping');
  check(classify(-90, [90, 0]) === 'left' && classify(3, [-90, 90]) === 'through', 'classify basic');
  check(classify(-20, [25]) === 'slight_left' && classify(25, [-20]) === 'slight_right', 'classify fork');
}

// ---- end-to-end on the real graph ----------------------------------------------------------
const data = JSON.parse(readFileSync(new URL('../data/graph/austin.json', import.meta.url)));
const g = new Graph(data);
console.log(`graph: ${g.nodes.length} vertices, ${g.edges.length} edges, ${g.segments.length} segments`);

let seed = 42;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const N = 300;
let found = 0, totalMs = 0, laneChanges = 0, maneuvers = 0, osmManeuvers = 0, legsTotal = 0;
for (let k = 0; k < N; k++) {
  const s1 = Math.floor(rnd() * g.segments.length), s2 = Math.floor(rnd() * g.segments.length);
  const a = { seg: s1, s: rnd() * g.segments[s1].line.length };
  const b = { seg: s2, s: rnd() * g.segments[s2].line.length };
  const t0 = performance.now();
  const rt = route(g, a, b);
  if (!rt) continue;
  const plan = planRoute(g, rt);
  const geom = buildRouteGeometry(g, rt, plan);
  totalMs += performance.now() - t0;
  found++;
  const L = rt.legs;
  legsTotal += L.length;
  for (let i = 0; i + 1 < L.length; i++) check(g.edges[L[i].e].t === g.edges[L[i + 1].e].f, `route ${k}: legs connected`);
  for (let i = 0; i < L.length; i++) {
    const n = g.edges[L[i].e].n;
    check(plan.entries[i] >= 0 && plan.entries[i] < n, `route ${k} leg ${i}: entry lane in range`);
    check(plan.exits[i] >= 0 && plan.exits[i] < n, `route ${k} leg ${i}: exit lane in range`);
    check(plan.info[i].V.includes(plan.exits[i]), `route ${k} leg ${i}: exit lane is valid`);
    check(plan.recommended[i].includes(plan.exits[i]), `route ${k} leg ${i}: chosen lane is recommended`);
  }
  check(geom.ll.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)), `route ${k}: finite geometry`);
  check(geom.line.length > 0, `route ${k}: non-empty geometry`);
  laneChanges += plan.laneChanges;
  for (const mv of plan.maneuvers) if (mv.kind === 'turn' && !mv.minor) { maneuvers++; if (mv.lanes.source !== 'inferred') osmManeuvers++; }
}
console.log(`routes: ${found}/${N} found, avg ${(totalMs / found).toFixed(1)} ms (route+plan+geometry), avg ${(legsTotal / found).toFixed(1)} edges`);
console.log(`avg lane changes/route: ${(laneChanges / found).toFixed(2)}; turn maneuvers with lane arrows (OSM or City): ${osmManeuvers}/${maneuvers} (${(100 * osmManeuvers / maneuvers).toFixed(0)}%)`);
check(found > N * 0.8, 'most random routes should be found');

// ---- scenario: left turns from approaches with a left-only lane 0 must end in a left-arrow lane ----
let scen = 0;
for (const ed of g.edges) {
  if (!ed.tl || ed.tl[0].join() !== 'left' || ed.n < 3) continue;
  const v = ed.t;
  const lefts = g.out[v].filter((f) => { const d = g.turnAngle(ed.id, f); return d < -60 && d > -125 && g.edges[f].s !== ed.s; });
  if (!lefts.length) continue;
  const rt = { legs: [{ e: ed.id, s0: 0, s1: ed.line.length }, { e: lefts[0], s0: 0, s1: g.edges[lefts[0]].line.length }], time: 0, length: 0 };
  const plan = planRoute(g, rt);
  if (plan.junctions[0].movement !== 'left') continue;
  const lane = ed.tl[plan.exits[0]];
  check(lane.includes('left'), `left turn from edge ${ed.id} (${ed.nm}) must use a lane with a left arrow, got lane ${plan.exits[0]} [${lane}]`);
  check(plan.recommended[0].every((l) => ed.tl[l].includes('left')), `edge ${ed.id}: every recommended lane has a left arrow`);
  if (++scen >= 25) break;
}
console.log(`left-turn scenarios checked: ${scen}`);
if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
console.log('all checks passed');

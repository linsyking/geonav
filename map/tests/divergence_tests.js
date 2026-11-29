// A car that does not take the route's turn, seen through 1 Hz GPS (real car GPS): the engine must
// say "off route" on the first fix that is clearly on the other road, and the display must show the
// car where it is, not carried round the turn by the route line. A car that follows the route must
// never be called off route.
//
// Scenario: westbound E Koenig Ln at Airport Blvd. Route B turns left onto Airport Blvd; the car
// drives route A, straight on along Koenig.
import { readFileSync } from 'node:fs';
import { Graph } from '../web/js/graph.js';
import { toXY, toLL, dist, angleDiff, bearingOf } from '../web/js/geo.js';
import { Valhalla } from '../server/valhalla.js';
import { Planner } from '../server/planner.js';
import { NavEngine } from '../server/navengine.js';

let failures = 0;
const check = (c, m) => { if (!c) { failures++; console.error('FAIL:', m); } };
const g = new Graph(JSON.parse(readFileSync(new URL('../data/graph/austin.json', import.meta.url))));
const planner = new Planner(g, new Valhalla());

const START = [-97.7091108, 30.3219942];
const WEST = [-97.7176209, 30.3215466]; // straight on along Koenig
const SOUTH = [-97.7147823, 30.31471]; // left onto Airport Blvd
const straight = await planner.plan({ from: START, to: WEST });
const turn = await planner.plan({ from: START, to: SOUTH });
const ea = straight.rt.legs.map((l) => l.e);
const eb = turn.rt.legs.map((l) => l.e);
let k = 0;
while (k < ea.length && ea[k] === eb[k]) k++;
check(k > 0 && k < eb.length && turn.plan.maneuvers.some((m) => /left onto Airport/.test(m.text)), 'scenario: routes share Koenig, then B turns left onto Airport Blvd');
const fork = toXY(g.nodes[g.edges[ea[k - 1]].t].ll);

// seeded noise
let seed = 1;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

/** a driver's speed along a line: v0 on the straight, slowing (2.5 m/s²) to take turns at ≤ 3 m/s² */
function speedProfile(line, v0) {
  const n = Math.ceil(line.length) + 1;
  const vm = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const turn = Math.abs(angleDiff(bearingOf(line.direction(i - 4, i)), bearingOf(line.direction(i, i + 4))));
    const curv = (turn * Math.PI) / 180 / 4;
    vm[i] = curv > 1e-3 ? Math.min(v0, Math.max(3, Math.sqrt(3 / curv))) : v0;
  }
  for (let i = n - 2; i >= 0; i--) vm[i] = Math.min(vm[i], Math.sqrt(vm[i + 1] ** 2 + 2 * 2.5));
  for (let i = 1; i < n; i++) vm[i] = Math.min(vm[i], Math.sqrt(vm[i - 1] ** 2 + 2 * 2.0));
  return vm;
}

/** drive `path` (true-scale route line) with 1 Hz fixes; route the engine on `rec` */
function drive(path, rec, { v = 13, sigma = 2, s0 = 20 } = {}) {
  const engine = new NavEngine(g, planner);
  engine.reroute = async () => {}; // measure the detection, not the new route
  engine.setRoute(rec, 'new');
  const line = path.geom.line;
  const forkS = line.projectRange(fork).s;
  const vm = speedProfile(line, v);
  const sAt = []; // true position every 33 ms
  for (let s = s0; s < Math.min(line.length - 5, forkS + 120); ) {
    sAt.push(s);
    s += vm[Math.floor(s)] * 0.033;
  }
  const out = { offAt: null, maxErr: 0, maxErrBefore: 0, offBefore: false, leaving: 0 };
  const T0 = 1e12;
  for (let i = 0; i * 30 < sAt.length; i++) {
    const s = sAt[i * 30];
    const p = line.at(s);
    const q = [p.p[0] + sigma * gauss(), p.p[1] + sigma * gauss()];
    const ll = toLL(q);
    const t = T0 + i * 1000;
    const st = engine.onGps({ t, lat: ll[1], lon: ll[0], speed: vm[Math.floor(s)], heading: (bearingOf(p.t) + 3 * gauss() + 360) % 360, accuracy: 4 }, t);
    const past = s - forkS; // meters past the fork
    if (st.offRoute && past < -5) out.offBefore = true;
    if (st.offRoute && out.offAt == null) out.offAt = past;
    // drawn position at the fix and between fixes (predictions at 30 Hz)
    for (let j = 0; j < 30; j++) {
      const now = t + j * 33;
      // the car's own speed, ~3 Hz (carplayd's speed lines)
      if (j === 10 || j === 20) engine.onSpeed({ t: now, speed: vm[Math.floor(sAt[Math.min(sAt.length - 1, i * 30 + j)])] });
      const sj = j === 0 ? st : engine.predict(now);
      if (!sj) continue;
      if (sj.leaving) out.leaving++;
      const shown = toXY((sj.offRoute || sj.leaving) && sj.actual ? sj.actual.matched : sj.matched); // as the display draws it
      const err = dist(shown, line.at(sAt[Math.min(sAt.length - 1, i * 30 + j)]).p);
      if (past > 0) out.maxErr = Math.max(out.maxErr, err);
      else out.maxErrBefore = Math.max(out.maxErrBefore, err);
    }
  }
  return out;
}

// A. the car goes straight where the route turns: off route on the first clear fix
const res = [];
for (let n = 0; n < 12; n++) {
  seed = 1000 + n;
  res.push(drive(straight, turn, { s0: 20 + n * 1.1 }));
}
const detect = res.map((r) => r.offAt);
console.log(`A: off route ${detect.map((d) => (d == null ? '—' : Math.round(d))).join(', ')} m past the fork; shown at most ${Math.max(...res.map((r) => r.maxErr)).toFixed(1)} m from the car after it`);
check(detect.every((d) => d != null && d < 26), 'off route within 2 fixes of passing the fork (< 26 m)');
check(res.every((r) => r.maxErr < 18), 'the display never carries the car far round the turn it did not take');
check(res.every((r) => !r.offBefore), 'not off route before the fork');

// B. the car follows the route (turns left; goes straight): never off route
for (const [name, rec] of [['turning left', turn], ['straight on', straight]]) {
  let off = 0;
  let maxErr = 0;
  let leaving = 0;
  for (let n = 0; n < 12; n++) {
    seed = 2000 + n;
    const r = drive(rec, rec, { s0: 20 + n * 1.1 });
    if (r.offAt != null) off++;
    leaving += r.leaving;
    maxErr = Math.max(maxErr, r.maxErr, r.maxErrBefore);
  }
  console.log(`B: following the route ${name}: off route in ${off}/12 drives, "going straight on" in ${leaving} states; shown at most ${maxErr.toFixed(1)} m from the car`);
  check(off === 0, `following the route ${name} is never off route`);
  check(maxErr < 14, `following the route ${name}: drawn within 14 m of the car`);
  check(leaving === 0, `following the route ${name}: never drawn as going straight on`);
}

if (failures) {
  console.error(`${failures} divergence check(s) failed`);
  process.exit(1);
}
console.log('all divergence checks passed');

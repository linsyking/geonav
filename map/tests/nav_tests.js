// Offline tests of the navigation pipeline on the whole-Austin graph:
//   planner (Valhalla if running, else built-in) -> nav engine fed by the simulated car's GPS events.
// usage: node tests/nav_tests.js
import { readFileSync } from 'node:fs';
import { Graph } from '../web/js/graph.js';
import { toXY, dist } from '../web/js/geo.js';
import { Valhalla } from '../server/valhalla.js';
import { Planner } from '../server/planner.js';
import { NavEngine } from '../server/navengine.js';
import { CarModel } from '../server/carsim.js';

let failures = 0;
const check = (cond, msg) => {
  if (!cond) {
    failures++;
    console.error('FAIL:', msg);
  }
};

const t0 = Date.now();
const g = new Graph(JSON.parse(readFileSync(new URL('../data/graph/austin.json', import.meta.url))));
console.log(`graph loaded: ${g.edges.length} edges (${Date.now() - t0} ms)`);
const valhalla = new Valhalla();
const vUp = await valhalla.available();
const planner = new Planner(g, valhalla);
console.log(`Valhalla: ${vUp ? 'up' : 'not running (built-in router only)'}`);

const TRIPS = [
  ['UT Tower -> Convention Ctr', [-97.7417, 30.2873], [-97.74, 30.2638]],
  ['Domain -> Downtown', [-97.7253, 30.4021], [-97.7431, 30.2672]],
  ['Airport -> UT', [-97.6664, 30.2025], [-97.7394, 30.2849]],
  ['Mueller -> Zilker', [-97.7046, 30.2984], [-97.7726, 30.2669]],
];

// 1) routing: Valhalla vs built-in, and how well our edges reproduce Valhalla's path
for (const [name, a, b] of TRIPS) {
  const builtin = await planner.plan({ from: a, to: b, router: 'builtin' });
  let line = `${name.padEnd(28)} builtin ${(builtin.rt.length / 1000).toFixed(2)} km ${Math.round(builtin.time / 60)} min (${builtin.ms} ms)`;
  if (vUp) {
    const v = await planner.plan({ from: a, to: b, router: 'valhalla' });
    check(v.router === 'valhalla', `${name}: used valhalla`);
    const ratio = v.rt.length / v.valhalla.length;
    line += ` | valhalla ${(v.valhalla.length / 1000).toFixed(2)} km ${Math.round(v.valhalla.time / 60)} min; mapped onto lane graph ${(v.rt.length / 1000).toFixed(2)} km (x${ratio.toFixed(3)}, ${v.ms} ms)`;
    check(ratio > 0.95 && ratio < 1.05, `${name}: lane-graph path reproduces Valhalla's length (ratio ${ratio.toFixed(3)})`);
  }
  console.log(line);
}

// 2) drive simulation: GPS every 30 ms into the nav engine
async function drive(label, { noise, driver = 'ideal', detour = false, trip = TRIPS[0], speedup = 1 }) {
  const engine = new NavEngine(g, planner);
  const rec = await planner.plan({ from: trip[1], to: trip[2], router: vUp ? 'valhalla' : 'builtin' });
  const car = new CarModel(g, { noise, driver, detour, seed: 7 });
  engine.on('route', (r, reason) => r && car.follow(r.json, reason));
  engine.setRoute(rec, 'new');
  let tMs = 0;
  let errSum = 0;
  let errMax = 0;
  let n = 0;
  let laneOk = 0;
  let laneN = 0;
  let reroutes = 0;
  let lastS = -1;
  let backwards = 0;
  engine.on('route', (_r, reason) => reason === 'reroute' && reroutes++);
  let st = null;
  for (let i = 0; i < 200000; i++) {
    const evt = car.step(0.03 * speedup);
    if (!evt) break;
    tMs += 30;
    st = engine.onGps({ ...evt, t: tMs });
    if (engine.rerouting) await new Promise((r) => setTimeout(r, 0)); // let the async reroute finish
    while (engine.rerouting) await new Promise((r) => setTimeout(r, 5));
    if (st.mode !== 'route' || st.offRoute) continue;
    const e = dist(toXY(st.matched), toXY(evt.truth));
    errSum += e;
    errMax = Math.max(errMax, e);
    n++;
    if (st.s < lastS - 1) backwards++;
    lastS = st.s;
    if (st.now.detected != null) {
      laneN++;
      // ground truth lane: lateral offset of the true position on the current edge
      const ed = g.edges[engine.route.rt.legs[st.leg].e];
      const pr = ed.line.projectRange(toXY(evt.truth));
      const [left] = g.laneBounds(ed.id);
      const truthLane = Math.max(0, Math.min(ed.n - 1, Math.floor((pr.off - left) / g.segments[ed.s].w)));
      if (truthLane === st.now.detected) laneOk++;
    }
  }
  const res = {
    label, events: n, simSeconds: Math.round((tMs / 1000) * speedup), meanErr: errSum / Math.max(1, n), maxErr: errMax,
    arrived: !!(st && st.arrived), reroutes, laneAcc: laneN ? laneOk / laneN : null, backwards,
  };
  console.log(`${label.padEnd(34)} events=${res.events} sim=${res.simSeconds}s matched-vs-true mean ${res.meanErr.toFixed(1)} m max ${res.maxErr.toFixed(1)} m, arrived=${res.arrived}, reroutes=${reroutes}` +
    (res.laneAcc != null ? `, lane detection ${(100 * res.laneAcc).toFixed(1)}%` : ''));
  return res;
}

const phone = await drive('phone GPS, ideal driver', { noise: 3 });
check(phone.arrived, 'phone: arrives');
check(phone.reroutes === 0, 'phone: no false reroutes');
check(phone.meanErr < 8, `phone: mean matched error < 8 m (got ${phone.meanErr.toFixed(1)})`);
check(phone.backwards === 0, 'phone: progress never jumps backwards');

const rtk = await drive('RTK GPS, late lane changes', { noise: 0.1, driver: 'late' });
check(rtk.arrived, 'rtk: arrives');
check(rtk.laneAcc != null && rtk.laneAcc > 0.85, `rtk: lane detection > 85% (got ${rtk.laneAcc})`);

const det = await drive('phone GPS, skips a turn (detour)', { noise: 3, detour: true });
check(det.reroutes >= 1, 'detour: triggers a reroute');
check(det.arrived, 'detour: still arrives after rerouting');

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log('all nav checks passed');

// Destinations chosen while the car is not on a road wait (don't fail), and start on the road;
// destinations near unreachable islands still get a route.
import { readFileSync, existsSync } from 'node:fs';
import { Graph } from '../web/js/graph.js';
import { toXY, toLL, dist } from '../web/js/geo.js';
import { Valhalla } from '../server/valhalla.js';
import { Planner } from '../server/planner.js';
import { NavEngine } from '../server/navengine.js';
import { parseEventsCSV } from '../server/logreplay.js';

let failures = 0;
const check = (c, m) => { if (!c) { failures++; console.error('FAIL:', m); } };
const g = new Graph(JSON.parse(readFileSync(new URL('../data/graph/austin.json', import.meta.url))));
const planner = new Planner(g, new Valhalla());
const MOODY = [-97.7322, 30.2813];
// a real carplayd session log (events.csv) that starts parked off-road; part A is skipped without one
const LOG = process.env.CARPLAY_LOG || '';

// A. real log: parked in a lot at the start (stationary, ±14 m), destination chosen right away
if (!LOG || !existsSync(LOG)) console.log('A: skipped (set CARPLAY_LOG=/path/to/events.csv)');
else {
  const engine = new NavEngine(g, planner);
  const started = [];
  engine.on('route', (rec, reason) => rec && started.push({ reason, rec }));
  engine.setPending({ to: g.snap(MOODY, 400, { routable: true }), ll: MOODY, name: 'Moody Center', router: 'valhalla' }, 'no GPS fix yet');
  const evs = parseEventsCSV(LOG).filter((e) => e.type === 'gps' || e.type === 'speed').slice(0, 1200);
  let startFix = null;
  let pendingStates = 0;
  for (const e of evs) {
    if (e.type === 'speed') { engine.onSpeed(e); continue; }
    const st = engine.onGps(e, e.t);
    if (st && st.mode === 'pending') pendingStates++;
    await new Promise((r) => setImmediate(r));
    while (engine.startingPending) await new Promise((r) => setTimeout(r, 5));
    if (started.length && !startFix) startFix = e;
  }
  check(pendingStates > 0, 'stays pending while parked');
  check(started.length === 1 && started[0].reason === 'start', 'route started exactly once');
  if (startFix) {
    const t0 = evs.find((e) => e.type === 'gps').t;
    const hit = g.snapDirected([startFix.lon, startFix.lat], startFix.heading, 25);
    console.log(`A: pending for ${pendingStates} fixes; started at +${Math.round((startFix.t - t0) / 1000)} s, ${startFix.speed?.toFixed(1)} m/s, ±${startFix.accuracy} m on ${hit ? g.edges[hit.edge].nm || g.edges[hit.edge].hw : '?'} → ${(started[0].rec.rt.length / 1000).toFixed(2)} km to "${started[0].rec.json.destination?.name}"`);
    check(started[0].rec.json.destination?.name === 'Moody Center', 'destination name kept');
  }
}

// B. inside a building: a fix 60 m from the nearest road, poor accuracy, not moving -> keeps waiting
{
  const engine = new NavEngine(g, planner);
  let started = 0;
  engine.on('route', (rec) => rec && started++);
  engine.setPending({ to: g.snap(MOODY), ll: MOODY, name: 'Moody Center' }, 'no GPS fix yet');
  // Texas State Capitol building interior
  for (let i = 0; i < 10; i++) engine.onGps({ t: 1000 * i, lat: 30.27472, lon: -97.74035, accuracy: 35, speed: 0, heading: 0 }, 1000 * i);
  await new Promise((r) => setTimeout(r, 50));
  check(started === 0 && engine.pending && engine.pending.reason === 'not on a road yet', `waits inside a building (reason: ${engine.pending?.reason})`);
  console.log(`B: inside the Capitol: still pending ("${engine.pending?.reason}")`);
}

// C. destinations whose nearest road is an island now route to the nearest connected road
{
  const islands = [];
  for (let si = 0; si < g.segments.length && islands.length < 25; si += 97) if (!g.isRoutableSeg(si)) islands.push(si);
  const from = g.snap([-97.7431, 30.2672], 250, { routable: true });
  let ok = 0;
  for (const si of islands) {
    const ll = toLL(g.segments[si].line.at(g.segments[si].line.length / 2).p);
    try {
      await planner.plan({ from, to: ll, router: 'builtin' });
      ok++;
    } catch { /* counted below */ }
  }
  console.log(`C: ${ok}/${islands.length} destinations on unreachable islands got a route (to the nearest connected road)`);
  check(ok === islands.length, 'island destinations route');
}
if (failures) process.exit(1);
console.log('all pending/routing checks passed');

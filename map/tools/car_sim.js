#!/usr/bin/env node
// Stand-alone simulated car: connects to the navigation server like a real vehicle and sends a GPS
// event every 1/hz seconds over ws://<server>/ws/car (default 33 Hz ≈ every 30 ms).
//
//   node tools/car_sim.js --from=-97.7417,30.2873 --to=-97.74,30.2638 --gps phone --speedup 3   (use = for negative numbers)
//   node tools/car_sim.js --detour            # skip one turn to exercise rerouting
//   node tools/car_sim.js                     # just drive whatever route is active on the server
//
// Event format (one JSON message per fix):
//   {"type":"gps","t":<epoch ms>,"seq":<n>,"lat":..,"lon":..,"speed":<m/s>,"heading":<deg>,"accuracy":<m>}
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Graph } from '../web/js/graph.js';
import { CarSim, GPS_PROFILES } from '../server/carsim.js';

const { values: a } = parseArgs({
  options: {
    server: { type: 'string', default: 'http://127.0.0.1:8765' },
    from: { type: 'string' }, to: { type: 'string' },
    router: { type: 'string', default: 'valhalla' },
    hz: { type: 'string', default: '33' },
    gps: { type: 'string', default: 'phone' },
    driver: { type: 'string', default: 'ideal' },
    detour: { type: 'boolean', default: false },
    speedup: { type: 'string', default: '1' },
    graph: { type: 'string', default: new URL('../data/graph/austin.json', import.meta.url).pathname },
  },
});

const parseLL = (s) => s.split(',').map(Number);
if (a.from && a.to) {
  const r = await fetch(`${a.server}/api/route`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: parseLL(a.from), to: parseLL(a.to), router: a.router }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error);
  console.log(`route #${j.id} via ${j.router}: ${(j.length / 1000).toFixed(2)} km, ${j.plan.maneuvers.length} maneuvers`);
}

// the simulator uses the map only to drive realistically (lane choice, detours)
const g = new Graph(JSON.parse(readFileSync(a.graph)));
const prof = GPS_PROFILES[a.gps] || GPS_PROFILES.phone;
const wsUrl = a.server.replace(/^http/, 'ws') + '/ws/car';
const sim = new CarSim({ url: wsUrl, g, hz: +a.hz, speedup: +a.speedup, noise: prof.noise, driver: a.driver, detour: a.detour, log: console.log });
const t0 = Date.now();
sim.onDone = () => {
  console.log(`arrived: ${sim.seq} GPS events in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  process.exit(0);
};
sim.start();
console.log(`car connected to ${wsUrl}: ${prof.label}, ${a.hz} Hz, driver=${a.driver}${a.detour ? ', will skip a turn' : ''}, speedup ${a.speedup}x`);
const timer = setInterval(() => {
  const m = sim.model;
  if (!m.path) console.log('waiting for an active route…');
  else console.log(`  ${sim.seq} events · ${(m.s / 1000).toFixed(2)}/${(m.path.length / 1000).toFixed(2)} km · ${(m.v * 2.237).toFixed(0)} mph${m.detoured ? ' · detoured' : ''}`);
}, 3000);
timer.unref();
process.on('SIGINT', () => {
  sim.stop();
  process.exit(0);
});

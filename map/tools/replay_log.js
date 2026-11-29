#!/usr/bin/env node
// Replay a recorded car session (events.csv from the CarPlay/head-unit logger) into the navigation
// server as if the car were live: location fixes -> {"type":"gps"}, vehicle speed -> {"type":"speed"},
// with the original timing (optionally sped up). Watch it at http://127.0.0.1:8765.
//
//   node tools/replay_log.js <events.csv> [--speedup 4] [--route auto|none] [--server http://127.0.0.1:8765]
//
// --route auto (default): plan a route from the first to the last on-road fix first, so you see
// turn-by-turn + lane guidance driven by the real fixes. --route none: free-drive (road + lanes only).
import { parseArgs } from 'node:util';
import { parseEventsCSV } from '../server/logreplay.js';

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: 'string', default: 'http://127.0.0.1:8765' },
    speedup: { type: 'string', default: '1' },
    route: { type: 'string', default: 'auto' },
    from: { type: 'string' }, // skip to this many seconds into the log
  },
});
if (!positionals.length) {
  console.error('usage: node tools/replay_log.js <events.csv> [--speedup 4] [--route auto|none]');
  process.exit(2);
}
const speedup = Math.max(0.1, +a.speedup);
let evs = parseEventsCSV(positionals[0]).filter((e) => e.type === 'gps' || e.type === 'speed');
const gps = evs.filter((e) => e.type === 'gps');
if (!gps.length) throw new Error('no location fixes in this log');
// start at --from seconds, or shortly before the car first moves
const tFrom = a.from != null ? gps[0].t + +a.from * 1000 : -Infinity;
const firstMove = gps.find((e) => e.t >= tFrom && (e.speed || 0) > 1) || gps[0];
const t0 = a.from != null ? tFrom : firstMove.t - 5000;
evs = evs.filter((e) => e.t >= t0);
const lastMove = [...gps].reverse().find((e) => (e.speed || 0) > 1) || gps[gps.length - 1];

if (a.route === 'auto') {
  const r = await fetch(`${a.server}/api/route`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: [firstMove.lon, firstMove.lat], to: [lastMove.lon, lastMove.lat] }),
  });
  const j = await r.json();
  if (r.ok) console.log(`route #${j.id} via ${j.router}: ${(j.length / 1000).toFixed(2)} km (first → last moving fix)`);
  else console.log(`could not plan a route (${j.error}); replaying in free-drive mode`);
} else {
  await fetch(`${a.server}/api/route`, { method: 'DELETE' });
}

const ws = new WebSocket(a.server.replace(/^http/, 'ws') + '/ws/car');
await new Promise((res, rej) => {
  ws.addEventListener('open', res);
  ws.addEventListener('error', rej);
});
ws.send(JSON.stringify({ type: 'hello', role: 'car', name: 'log-replay' }));
const nGps = evs.filter((e) => e.type === 'gps').length;
console.log(`replaying ${nGps} fixes / ${evs.length - nGps} speed readings over ${((evs[evs.length - 1].t - evs[0].t) / 1000 / speedup).toFixed(0)} s (${speedup}x)`);
const wall0 = Date.now();
let sent = 0;
for (const e of evs) {
  const due = wall0 + (e.t - evs[0].t) / speedup;
  const wait = due - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  // timestamps are rebased to now so the server sees a live stream; speeds are scaled by the same
  // factor so dead reckoning between fixes stays consistent when replaying faster than real time
  const t = wall0 + (e.t - evs[0].t) / speedup;
  const v = e.speed == null ? null : e.speed * speedup;
  ws.send(JSON.stringify(e.type === 'gps'
    ? { type: 'gps', t, lat: e.lat, lon: e.lon, speed: v, heading: e.heading, accuracy: e.accuracy }
    : { type: 'speed', t, speed: v }));
  if (e.type === 'gps' && ++sent % 60 === 0) console.log(`  ${sent}/${nGps} fixes`);
}
console.log('done');
ws.close();

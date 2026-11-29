#!/usr/bin/env node
// Stand-in for carplayd's event stream (TCP 127.0.0.1:5290, interface v1) that replays a recorded
// drive, for testing the navigation app without the car or root:
//   <wall> hello carplay-events 1 / <wall> status <state> <text> every second / sensor lines at their
//   recorded spacing, stamped as they go out (like `carplayd.py start --fake-car --replay`).
//
//   node tools/fake_carplay_events.js <events.csv> [--port 5290] [--speedup 1] [--from SECONDS] [--loop]
import net from 'node:net';
import fs from 'node:fs';
import { parseArgs } from 'node:util';

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: { port: { type: 'string', default: '5290' }, speedup: { type: 'string', default: '1' }, from: { type: 'string' }, loop: { type: 'boolean', default: false } },
});
if (!positionals.length) {
  console.error('usage: node tools/fake_carplay_events.js <events.csv> [--port 5290] [--speedup 1] [--from SECONDS] [--loop]');
  process.exit(2);
}
const SENSORS = new Set(['location', 'compass', 'speed', 'rpm', 'odometer', 'fuel', 'parking-brake', 'gear', 'night', 'environment', 'driving', 'gyroscope', 'satellites']);
const rows = [];
for (const line of fs.readFileSync(positionals[0], 'utf8').split(/\r?\n/).slice(1)) {
  const m = line.match(/^([\d.]+),([^,]+),"?(.*?)"?$/);
  if (m && SENSORS.has(m[2])) rows.push([Number(m[1]), m[2], m[3]]);
}
const t0 = a.from != null ? rows[0][0] + Number(a.from) : rows[0][0];
const drive = rows.filter((r) => r[0] >= t0);
const speedup = Math.max(0.1, Number(a.speedup));
const clients = new Set();
const latest = new Map();
const stamp = () => (Date.now() / 1000).toFixed(6);
const send = (line) => {
  for (const c of clients) c.write(line + '\n');
};
let state = 'linked';
let text = 'fake car: replaying ' + positionals[0].split('/').slice(-2).join('/');

net.createServer((c) => {
  clients.add(c);
  c.write(`${stamp()} hello carplay-events 1\n${stamp()} status ${state} ${text}\n`);
  for (const l of latest.values()) c.write(l + '\n');
  c.on('close', () => clients.delete(c));
  c.on('error', () => clients.delete(c));
}).listen(+a.port, '127.0.0.1', () => console.log(`carplay events on 127.0.0.1:${a.port}: ${drive.length} sensor lines, ${speedup}x`));

setInterval(() => send(`${stamp()} status ${state} ${text}`), 1000);

async function play() {
  do {
    const wall0 = Date.now();
    for (const [w, kind, values] of drive) {
      const due = wall0 + ((w - drive[0][0]) * 1000) / speedup;
      const wait = due - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      state = 'sensors';
      let vals = values;
      if (speedup !== 1 && (kind === 'speed' || kind === 'location')) {
        // keep dead reckoning consistent with compressed time
        const v = vals.split(' ');
        const i = kind === 'speed' ? 0 : 4;
        if (v[i] && v[i] !== '-') v[i] = String(Number(v[i]) * speedup);
        vals = v.join(' ');
      }
      const line = `${stamp()} ${kind} ${vals}`;
      latest.set(kind, line);
      send(line);
    }
    console.log('replay finished');
  } while (a.loop);
  state = 'linked';
}
play();

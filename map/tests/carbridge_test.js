// carplayd event-stream bridge: interface v1 lines over TCP -> navigation engine.
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { Graph } from '../web/js/graph.js';
import { NavEngine } from '../server/navengine.js';
import { CarplayBridge } from '../server/carbridge.js';

const g = new Graph(JSON.parse(readFileSync(new URL('../data/graph/austin.json', import.meta.url))));
const engine = new NavEngine(g, { plan: async () => { throw new Error('no planner'); } });
const states = [];
engine.on('state', (s) => states.push(s));
let failures = 0;
const check = (c, m) => { if (!c) { failures++; console.error('FAIL:', m); } };

const now = () => (Date.now() / 1000).toFixed(6);
const server = net.createServer((c) => {
  c.write(`${now()} hello carplay-events 1\n${now()} status linked Android Auto session up\n`);
  // a late viewer first gets the latest reading of each sensor with its original (old) stamp
  c.write(`${(Date.now() / 1000 - 600).toFixed(6)} location 30.30 -97.70 3.0 200 0 0\n`);
  let i = 0;
  const timer = setInterval(() => {
    // the I-35 frontage southbound (as in the 2026-10-19 log), 1 Hz like the Corolla; each line
    // arrives split across two TCP writes
    if (i === 0) c.write(`${now()} status sensors Android Auto session up\n`);
    const line = `${now()} location ${(30.2955 - i * 0.0001).toFixed(7)} -97.71946 0.9 183 10.5 208.2\n${now()} speed 10.4\n`;
    c.write(line.slice(0, 20));
    c.write(line.slice(20));
    if (++i >= 4) {
      clearInterval(timer);
      setTimeout(() => c.end(), 50);
    }
  }, 120);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const bridge = new CarplayBridge(engine, { port: server.address().port, retryMs: 100000 }).start();
await new Promise((r) => setTimeout(r, 900));
const st = bridge.status();
console.log('bridge status:', st);
check(st.protocol === 'carplay-events 1', 'hello parsed');
check(bridge.fixes === 4, `4 live fixes fed to the engine, stale replay ignored (got ${bridge.fixes})`);
check(states.length === 4 && states.every((s) => s.mode === 'free'), 'engine produced free-drive states');
check(states.at(-1).road && /35/.test(states.at(-1).road), `snapped to I-35 frontage (got ${states.at(-1).road})`);
check(engine.carSpeed === 10.4, 'vehicle speed forwarded');
check(st.state === 'disconnected' || st.state === 'sensors', `status tracked (${st.state})`);
bridge.stop();
server.close();
if (failures) process.exit(1);
console.log(`last state: ${states.at(-1).road}, lanes ${states.at(-1).lanes?.n}; all bridge checks passed`);

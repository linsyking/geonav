#!/usr/bin/env node
// How accurate is a car's GPS feed, and can it tell lanes apart?
// usage: node tools/gps_accuracy.js <events.csv> [...]
//
// Lateral position is measured against the OSM road centreline in the direction of travel
// (+ = right). OSM geometry has its own errors (≈1 m), so the key tests are ones where the map error
// cancels out or the answer is known:
//   * two-way roads with one lane each way: the car must be right of the centreline (in its lane)
//   * the same single-lane road driven in different sessions: the lane is the same, so differences
//     between passes are GPS error (map error is common to all passes)
//   * short-term lateral noise (wobble around a 10 s running median)
//   * multi-lane roads: do positions cluster at lane centres?
import fs from 'node:fs';
import path from 'node:path';
import { Graph } from '../web/js/graph.js';
import { toXY, dist } from '../web/js/geo.js';
import { parseEventsCSV } from '../server/logreplay.js';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: node tools/gps_accuracy.js <events.csv> [...]');
  process.exit(2);
}
const g = new Graph(JSON.parse(fs.readFileSync(new URL('../data/graph/austin.json', import.meta.url))));
const q = (xs, p) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const f = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '-');
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(0)}%` : '-');
const rms = (xs) => Math.sqrt(xs.reduce((a, x) => a + x * x, 0) / Math.max(1, xs.length));

const samples = []; // per moving fix on a plain road section
let accAll = [];
const sats = [];
const stops = [];
for (const file of files) {
  const session = path.basename(path.dirname(file));
  const evs = parseEventsCSV(file);
  // satellites rows are not parsed by logreplay; read them directly
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^[\d.]+,satellites,"?(\d+) (\d+|-)/);
    if (m) sats.push({ used: +m[1], view: m[2] === '-' ? null : +m[2] });
  }
  const gps = evs.filter((e) => e.type === 'gps');
  // stationary behaviour: max wander while stopped (speed < 0.2 for 20+ s)
  let run = [];
  for (const e of gps) {
    if ((e.speed ?? 1) < 0.2) run.push(toXY([e.lon, e.lat]));
    else {
      if (run.length >= 20) stops.push(Math.max(...run.map((p) => dist(p, run[0]))));
      run = [];
    }
  }
  for (const e of gps) {
    if ((e.speed || 0) < 4 || e.heading == null) continue;
    if (Number.isFinite(e.accuracy)) accAll.push(e.accuracy);
    const hit = g.snapDirected([e.lon, e.lat], e.heading, 12);
    if (!hit) continue;
    const ed = g.edges[hit.edge];
    // plain road sections only: away from junctions, reasonably long, not ramps
    const L = ed.line.length;
    if (L < 60 || hit.s < 25 || hit.s > L - 25 || ed.hw.endsWith('_link')) continue;
    const pr = ed.line.projectRange(toXY([e.lon, e.lat]));
    const sg = g.segments[ed.s];
    const opp = ed.d === 1 ? sg.nb : sg.nf;
    const [left, right] = g.laneBounds(ed.id);
    samples.push({ session, t: e.t, edge: ed.id, seg: ed.s, way: sg.way, name: ed.nm, n: ed.n, opp, cl: sg.cl, w: sg.w, off: pr.off, left, right, acc: e.accuracy });
  }
}

console.log(`fixes analysed: ${samples.length} moving fixes on plain road sections from ${files.length} session(s)\n`);
console.log('1. What the device reports');
console.log(`   horizontal accuracy while moving: median ${f(q(accAll, 0.5))} m, p10 ${f(q(accAll, 0.1))} m, p90 ${f(q(accAll, 0.9))} m`);
const used = sats.map((s) => s.used).filter((x) => x > 0);
console.log(`   satellites used: median ${q(used, 0.5)}, p10 ${q(used, 0.1)} (of ${q(sats.map((s) => s.view).filter(Boolean), 0.5)} in view)`);
console.log(`   when stopped: position wanders at most ${f(q(stops, 0.5))} m (median over ${stops.length} stops) — i.e. it is held/filtered, not raw GNSS`);

// 2. two-way, one lane each way
const tw = samples.filter((s) => s.n === 1 && s.opp === 1 && s.cl === 0);
const twOff = tw.map((s) => s.off);
const wrongSide = tw.filter((s) => s.off < 0).length;
console.log('\n2. Two-way roads with one lane each way (true position: right lane, centre ≈ +' + f(q(tw.map((s) => s.w / 2), 0.5), 1) + ' m)');
console.log(`   ${tw.length} fixes: lateral offset median ${f(q(twOff, 0.5))} m, IQR ${f(q(twOff, 0.25))}…${f(q(twOff, 0.75))} m`);
console.log(`   on the WRONG side of the centreline (oncoming lane): ${pct(wrongSide, tw.length)}`);

// 3. short-term lateral noise
const bySessEdge = new Map();
for (const s of samples) {
  const k = `${s.session}|${s.edge}`;
  if (!bySessEdge.has(k)) bySessEdge.set(k, []);
  bySessEdge.get(k).push(s);
}
const wobble = [];
for (const arr of bySessEdge.values()) {
  if (arr.length < 5) continue;
  arr.sort((a, b) => a.t - b.t);
  for (let i = 0; i < arr.length; i++) {
    const win = arr.filter((x) => Math.abs(x.t - arr[i].t) <= 5000).map((x) => x.off);
    wobble.push(arr[i].off - q(win, 0.5));
  }
}
console.log('\n3. Short-term lateral noise (offset minus 10 s running median)');
console.log(`   rms ${f(rms(wobble))} m, p95 |noise| ${f(q(wobble.map(Math.abs), 0.95))} m — the feed is very smooth`);

// 4. repeatability: same single-lane road, same direction, different sessions
const passes = new Map(); // edge -> session -> offsets
for (const s of samples.filter((x) => x.n === 1)) {
  if (!passes.has(s.edge)) passes.set(s.edge, new Map());
  const m = passes.get(s.edge);
  if (!m.has(s.session)) m.set(s.session, []);
  m.get(s.session).push(s.off);
}
const diffs = [];
const repeatRows = [];
for (const [e, m] of passes) {
  const means = [...m.entries()].filter(([, v]) => v.length >= 4).map(([k, v]) => [k, q(v, 0.5)]);
  if (means.length < 2) continue;
  const vals = means.map(([, v]) => v);
  const spread = Math.max(...vals) - Math.min(...vals);
  diffs.push(spread);
  repeatRows.push(`   ${(g.edges[e].nm || '(unnamed)').padEnd(22)} ${means.map(([k, v]) => `${k.slice(4)}: ${f(v, 1)} m`).join('  ')}  → spread ${f(spread, 1)} m`);
}
console.log('\n4. Repeatability: the same single-lane road driven in different sessions (same lane every time)');
if (repeatRows.length) {
  console.log(repeatRows.slice(0, 10).join('\n'));
  console.log(`   session-to-session lateral spread: median ${f(q(diffs, 0.5), 1)} m, max ${f(Math.max(...diffs), 1)} m over ${diffs.length} road pieces`);
} else console.log('   (no road piece driven in more than one session)');

// 5. multi-lane roads: lane-centre clustering
const ml = samples.filter((s) => s.n >= 2);
const frac = ml.map((s) => {
  const pos = (s.off - s.left) / s.w;
  return pos - Math.floor(pos) - 0.5; // -0.5..0.5, 0 = lane centre
});
const outside = ml.filter((s) => s.off < s.left - 0.5 || s.off > s.right + 0.5).length;
const hist = new Array(5).fill(0);
for (const x of frac) hist[Math.min(4, Math.floor((x + 0.5) * 5))]++;
console.log('\n5. Multi-lane roads: position within the lane (0 = lane centre, ±0.5 = lane line)');
console.log(`   ${ml.length} fixes; outside the carriageway: ${pct(outside, ml.length)}; distance to nearest lane centre rms ${f(rms(frac.map((x, i) => x * ml[i].w)))} m`);
console.log(`   histogram [line … centre … line]: ${hist.map((h) => pct(h, ml.length)).join(' | ')}  (uniform = no lane information)`);

// 6. what it means
const tol = 3.3 / 2;
const err = rms(twOff.map((o, i) => o - tw[i].w / 2));
console.log('\n6. Verdict');
console.log(`   lateral error vs the expected lane centre (two-way roads): ${f(err)} m rms; a lane decision needs < ~${f(tol / 2.5, 1)} m rms (lane half-width ${f(tol, 2)} m at 2.5σ)`);

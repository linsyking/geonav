// Replay real car session logs (events.csv) through the navigation pipeline and report how it does.
// usage: node tests/replay_logs.js <events.csv> [...more] [--out DIR]
//
// For each drive:
//  A. free-drive snapping: does every fix land on a plausible road/lane? (lateral position statistics)
//  B. Valhalla map matching of the trace -> the roads actually driven -> lane-graph route
//  C. replay with that route ("driver followed the navigation"): tracking, false off-route,
//     maneuver announcements, lane detection, smoothness of 1 Hz fixes + prediction
//  D. replay with Valhalla's suggested route start->end: reroutes where the driver chose differently
import fs from 'node:fs';
import path from 'node:path';
import { Graph } from '../web/js/graph.js';
import { toXY, toLL, dist } from '../web/js/geo.js';
import { Valhalla, pathAlongShape } from '../server/valhalla.js';
import { Planner } from '../server/planner.js';
import { NavEngine } from '../server/navengine.js';
import { parseEventsCSV } from '../server/logreplay.js';

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outDir = outIdx >= 0 ? args.splice(outIdx, 2)[1] : null;
if (!args.length) {
  console.error('usage: node tests/replay_logs.js <events.csv> [...] [--out DIR]');
  process.exit(2);
}

const g = new Graph(JSON.parse(fs.readFileSync(new URL('../data/graph/austin.json', import.meta.url))));
const valhalla = new Valhalla();
const vUp = await valhalla.available();
const planner = new Planner(g, valhalla);
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(0)}%` : '-');
const quant = (xs, q) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');

async function replay(rec, evs, label) {
  const engine = new NavEngine(g, planner);
  let reroutes = 0;
  engine.on('route', (_r, reason) => reason === 'reroute' && reroutes++);
  engine.setRoute(rec, 'new');
  const out = { label, fixes: 0, offRouteFixes: 0, offD: [], announcements: [], lanes: { fixes: 0, onTarget: 0, changes: 0 }, jumps: [] };
  let lastMan = null;
  let lastDet = null;
  let lastFixT = null;
  let st = null;
  for (const e of evs) {
    if (e.type === 'speed') {
      engine.onSpeed(e);
      continue;
    }
    if (e.type !== 'gps') continue;
    // what the display showed just before this fix (prediction), vs. where the fix puts us
    let predS = null;
    if (lastFixT != null && e.t - lastFixT < 2500) {
      const p = engine.predict(e.t - 1);
      if (p) predS = p.s;
    }
    st = engine.onGps(e, e.t);
    lastFixT = e.t;
    while (engine.rerouting) await new Promise((r) => setTimeout(r, 5));
    if (!st || st.mode !== 'route') continue;
    if (st.arrived) {
      out.arrived = true;
      break; // after arrival the car parks; nothing to evaluate
    }
    out.fixes++;
    if (st.offRoute) out.offRouteFixes++;
    out.offD.push(st.offDist);
    if (predS != null && (e.speed || 0) > 2) out.jumps.push(Math.abs(st.s - predS));
    const m = engine.route.json.plan.maneuvers[st.maneuverIndex];
    if (m && m !== lastMan && m.kind === 'turn' && !m.minor) {
      out.announcements.push({ t: e.t, text: m.text, distTo: Math.round(st.distTo), lanes: m.lanes ? m.lanes.arrows.map((a, k) => (m.lanes.recommended.includes(k) ? '*' : '') + a.join('+')).join(' | ') : '' });
      lastMan = m;
    }
    if (st.now.detected != null) {
      out.lanes.fixes++;
      if (st.now.detected === st.now.target) out.lanes.onTarget++;
      if (lastDet != null && st.now.detected !== lastDet) out.lanes.changes++;
      lastDet = st.now.detected;
    }
  }
  out.reroutes = reroutes;
  out.laneRms = engine.laneRms;
  out.arrived = !!(out.arrived || (st && st.arrived));
  out.finalRemaining = st && st.mode === 'route' ? Math.round(st.remaining) : null;
  return out;
}

const report = [];
for (const file of args) {
  const name = path.basename(path.dirname(file));
  const all = parseEventsCSV(file);
  const gps = all.filter((e) => e.type === 'gps');
  const movingIdx = gps.map((e, i) => ((e.speed || 0) > 1 ? i : -1)).filter((i) => i >= 0);
  if (movingIdx.length < 10) {
    console.log(`\n### ${name}: car never moves (${gps.length} fixes) — skipped`);
    continue;
  }
  const i0 = Math.max(0, movingIdx[0] - 5);
  const i1 = Math.min(gps.length - 1, movingIdx[movingIdx.length - 1] + 10);
  const trip = gps.slice(i0, i1 + 1);
  const tA = trip[0].t;
  const tB = trip[trip.length - 1].t;
  const evs = all.filter((e) => e.t >= tA && e.t <= tB);
  let km = 0;
  for (let i = 1; i < trip.length; i++) km += dist(toXY([trip[i - 1].lon, trip[i - 1].lat]), toXY([trip[i].lon, trip[i].lat])) / 1000;
  console.log(`\n### ${name}: ${trip.length} fixes over ${Math.round((tB - tA) / 1000)} s, ${km.toFixed(2)} km, accuracy median ${f1(quant(trip.map((e) => e.accuracy ?? NaN).filter(Number.isFinite), 0.5))} m`);

  // A. free-drive snapping & lateral position
  const A = { n: 0, unmatched: 0, d: [], single: [], outside: 0, multi: 0 };
  for (const e of trip) {
    if ((e.speed || 0) < 3) continue;
    A.n++;
    const hit = g.snapDirected([e.lon, e.lat], e.heading, 40);
    if (!hit) {
      A.unmatched++;
      continue;
    }
    const ed = g.edges[hit.edge];
    const pr = ed.line.projectRange(toXY([e.lon, e.lat]));
    A.d.push(pr.d);
    const [L, R] = g.laneBounds(ed.id);
    const w = g.segments[ed.s].w;
    if (ed.n === 1) A.single.push(pr.off - (L + w / 2));
    else {
      A.multi++;
      if (pr.off < L - 0.5 || pr.off > R + 0.5) A.outside++;
    }
  }
  const absSingle = A.single.map(Math.abs);
  console.log(`A  snapping (moving fixes): ${pct(A.n - A.unmatched, A.n)} on a road within 40 m; distance to OSM centreline median ${f1(quant(A.d, 0.5))} m, p95 ${f1(quant(A.d, 0.95))} m`);
  console.log(`   single-lane roads: offset from lane centre median ${f1(quant(A.single, 0.5))} m, |offset| p50 ${f1(quant(absSingle, 0.5))} / p90 ${f1(quant(absSingle, 0.9))} m (n=${A.single.length}); multi-lane: ${pct(A.outside, A.multi)} of fixes outside the carriageway`);

  if (!vUp) {
    console.log('   (Valhalla not running: skipping B–D)');
    continue;
  }
  // split the session into trips: a trip ends when the car leaves the public road network (parking
  // lot, campus service road) for > 20 s, stands still > 180 s, or the log has a > 30 s gap
  const onRoad = trip.map((e) => !!g.snapDirected([e.lon, e.lat], (e.speed || 0) > 2 ? e.heading : null, 20));
  const trips = [];
  let cur = null;
  let offSince = null;
  let stillSince = null;
  for (let i = 0; i < trip.length; i++) {
    const e = trip[i];
    const gapEnd = cur && e.t - trip[cur.last].t > 30000;
    if (cur && (gapEnd || (offSince != null && e.t - offSince > 20000) || (stillSince != null && e.t - stillSince > 180000))) {
      trips.push(cur);
      cur = null;
    }
    if (!onRoad[i]) offSince = offSince ?? e.t;
    else offSince = null;
    if ((e.speed || 0) < 0.5) stillSince = stillSince ?? e.t;
    else stillSince = null;
    if (!cur && onRoad[i] && (e.speed || 0) > 2) cur = { first: i, last: i };
    else if (cur && onRoad[i] && (e.speed || 0) > 0.5) cur.last = i;
  }
  if (cur) trips.push(cur);
  const tripLen = (tr) => {
    let m = 0;
    for (let i = tr.first + 1; i <= tr.last; i++) m += dist(toXY([trip[i - 1].lon, trip[i - 1].lat]), toXY([trip[i].lon, trip[i].lat]));
    return m;
  };
  const real = trips.filter((tr) => tripLen(tr) > 300);
  console.log(`   ${real.length} trip(s) on public roads: ` + real.map((tr) => `+${Math.round((trip[tr.first].t - tA) / 1000)}…+${Math.round((trip[tr.last].t - tA) / 1000)} s (${(tripLen(tr) / 1000).toFixed(2)} km)`).join(', '));

  for (const [k, tr] of real.entries()) {
    const fixes = trip.slice(tr.first, tr.last + 1);
    const tag = `${name}#${k + 1}`;
    // B. what was actually driven (Valhalla map matching), rebuilt on the lane graph piece by piece
    let mt;
    try {
      mt = await valhalla.matchTrace(fixes.filter((e, i) => i === 0 || i === fixes.length - 1 || (e.speed || 0) > 0.5)
        .map((e) => ({ lat: e.lat, lon: e.lon, time: e.t / 1000, heading: (e.speed || 0) > 2 ? e.heading : null })));
    } catch (err) {
      console.log(`B  ${tag}: Valhalla map matching failed (${err.message.slice(0, 80)})`);
      continue;
    }
    const rt = pathAlongShape(g, mt.shape, mt.ways);
    if (!rt) {
      console.log(`B  ${tag}: could not rebuild the driven path on the lane graph`);
      continue;
    }
    const names = [];
    for (const n of mt.names) if (n && names[names.length - 1] !== n) names.push(n);
    const endE = g.edges[rt.legs[rt.legs.length - 1].e];
    const endSnap = { seg: endE.s, s: endE.d === 1 ? rt.legs[rt.legs.length - 1].s1 : endE.line.length - rt.legs[rt.legs.length - 1].s1 };
    const drivenRec = planner.build(rt, { to: endSnap, router: 'valhalla-trace' });
    console.log(`B  ${tag}: driven ${names.join(' → ')}`);
    console.log(`   rebuilt on the lane graph: ${(rt.length / 1000).toFixed(2)} km (trace ${(tripLen(tr) / 1000).toFixed(2)} km), ${rt.legs.length} edges, ${drivenRec.plan.maneuvers.filter((m) => m.kind === 'turn' && !m.minor).length} turns, ${drivenRec.plan.laneChanges} planned lane changes`);
    const evsTrip = evs.filter((e) => e.t >= fixes[0].t - 500 && e.t <= fixes[fixes.length - 1].t + 15000);

    // C. replay following the driven route
    const C = await replay(drivenRec, evsTrip, 'driven route');
    console.log(`C  ${tag} replay, route = driven path: ${C.fixes} fixes, off-route ${C.offRouteFixes} (${pct(C.offRouteFixes, C.fixes)}), reroutes ${C.reroutes}, arrived ${C.arrived}${C.arrived ? '' : ` (remaining ${C.finalRemaining} m)`}`);
    console.log(`   fix→route-line distance median ${f1(quant(C.offD, 0.5))} m, p95 ${f1(quant(C.offD, 0.95))} m; 1 Hz prediction error at next fix median ${f1(quant(C.jumps, 0.5))} m, p95 ${f1(quant(C.jumps, 0.95))} m`);
    console.log(`   lane detection: ${C.lanes.fixes ? `active on ${pct(C.lanes.fixes, C.fixes)} of fixes, in the recommended lane ${pct(C.lanes.onTarget, C.lanes.fixes)}` : 'never enabled'}; lateral spread vs lane centres ${f1(C.laneRms)} m rms (needs < 0.6 m)`);
    for (const a of C.announcements.slice(0, 12)) console.log(`     +${String(Math.round((a.t - tA) / 1000)).padStart(4)} s  ${a.text.padEnd(46)} first shown ${String(a.distTo).padStart(4)} m ahead  ${a.lanes}`);
    if (C.announcements.length > 12) console.log(`     … ${C.announcements.length - 12} more`);

    // D. replay against Valhalla's own suggestion from the trip start to the trip end
    const s0 = fixes.find((e) => (e.speed || 0) > 2) || fixes[0];
    const st0 = g.snapDirected([s0.lon, s0.lat], s0.heading, 20);
    if (!st0) continue;
    const eFix = fixes[fixes.length - 1];
    const sugg = await planner.plan({ fromDirected: { edge: st0.edge, s: st0.s }, heading: s0.heading, to: endSnap, toHeading: (eFix.speed || 0) > 2 ? eFix.heading : null, router: 'valhalla' });
    const D = await replay(sugg, evsTrip, 'suggested route');
    const same = Math.abs(sugg.rt.length - rt.length) / rt.length < 0.03;
    console.log(`D  ${tag} replay, route = Valhalla's suggestion (${(sugg.rt.length / 1000).toFixed(2)} km${same ? ', ~same as driven' : ', differs from driven'}): reroutes ${D.reroutes}, off-route fixes ${D.offRouteFixes}, arrived ${D.arrived}`);
    report.push({ trip: tag, km: rt.length / 1000, C: { ...C, offD: undefined, jumps: undefined }, D: { reroutes: D.reroutes, arrived: D.arrived, km: sugg.rt.length / 1000 } });
    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, `${tag.replace('#', '_')}.geojson`), JSON.stringify({
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', properties: { kind: 'raw' }, geometry: { type: 'LineString', coordinates: fixes.map((e) => [e.lon, e.lat]) } },
          { type: 'Feature', properties: { kind: 'valhalla-matched' }, geometry: { type: 'LineString', coordinates: mt.shape } },
          { type: 'Feature', properties: { kind: 'lane-route' }, geometry: { type: 'LineString', coordinates: drivenRec.json.ll } },
        ],
      }));
    }
  }
}
if (outDir) fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 1));

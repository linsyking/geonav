// Evaluate candidate demo routes: maneuvers, lane-data coverage, lane changes.
import { readFileSync } from 'node:fs';
import { Graph } from '../web/js/graph.js';
import { route } from '../web/js/router.js';
import { planRoute } from '../web/js/lanes.js';
import { buildRouteGeometry } from '../web/js/routegeom.js';
import { makeNav } from '../web/js/nav.js';

const g = new Graph(JSON.parse(readFileSync(new URL('../data/graph/austin.json', import.meta.url))));
const P = {
  'UT Tower': [-97.7417, 30.2873], 'Capitol': [-97.7404, 30.2729], 'Congress Bridge': [-97.7448, 30.2627],
  'Rainey St': [-97.7389, 30.2588], 'Lamar & 6th': [-97.7537, 30.2706], 'Seaholm': [-97.7525, 30.2675],
  'Dell Seton': [-97.7347, 30.2765], 'Moody Center': [-97.7323, 30.2815], 'Convention Ctr': [-97.7400, 30.2638],
  'Barton Springs Rd': [-97.7560, 30.2615], 'I-35 & 15th': [-97.7330, 30.2770],
};
const names = Object.keys(P);
const verbose = process.argv[2];
const rows = [];
for (const a of names) for (const b of names) {
  if (a === b) continue;
  if (verbose && `${a} -> ${b}` !== verbose) continue;
  const rt = route(g, g.snap(P[a]), g.snap(P[b]));
  if (!rt) { rows.push([a, b, 'NO ROUTE']); continue; }
  const plan = planRoute(g, rt);
  const geom = buildRouteGeometry(g, rt, plan);
  makeNav(rt, plan, geom).state(0);
  const turns = plan.maneuvers.filter((m) => m.kind === 'turn' && !m.minor);
  const osm = turns.filter((m) => m.lanes.source !== 'inferred').length;
  const multi = turns.filter((m) => m.lanes.n > 1 && m.lanes.source !== 'inferred').length;
  rows.push([a, b, (rt.length / 1609).toFixed(2) + 'mi', turns.length + ' turns', osm + ' osm', multi + ' multi', plan.laneChanges + ' chg', (osm / Math.max(1, turns.length)).toFixed(2)]);
  if (verbose) {
    for (const m of plan.maneuvers) {
      const l = m.lanes ? ` [${m.lanes.arrows.map((x, k) => (m.lanes.recommended.includes(k) ? '*' : '') + x.join(';')).join(' | ')}] ${m.lanes.source}` : '';
      console.log(`${m.minor ? '   (minor) ' : ''}${m.text}${l}`);
    }
    console.log(plan.roads.map((r) => `${r.name}: ${r.entry + 1}/${r.nEntry} -> ${r.exit + 1}/${r.nExit}`).join('\n'));
  }
}
rows.sort((x, y) => (+y[7] || 0) * 10 + parseInt(y[5]) - ((+x[7] || 0) * 10 + parseInt(x[5])));
for (const r of rows.slice(0, verbose ? 1 : 25)) console.log(r.join('  '));

// Lane semantics + lane planning for a route.
//
// For every junction on the route we work out the movement (left / through / slight_right ...),
// which lanes of the approach can make it (from OSM turn:lanes, else US default rules), and how
// those lanes connect to lanes of the next road. A dynamic program over (road, lane) states then
// picks the lane sequence that minimises lane changes, with look-ahead (e.g. moving left early when
// a left turn follows a short block). Lanes are indexed from the left, 0 = leftmost.
import { angleDiff } from './geo.js';
import { isFreeway } from './graph.js';

const CONTROL_PHRASE = { signal: 'At the light', stop: 'At the stop sign', allstop: 'At the all-way stop', yield: 'At the yield sign' };

export const LEFTISH = new Set(['left', 'sharp_left', 'slight_left', 'uturn']);
export const RIGHTISH = new Set(['right', 'sharp_right', 'slight_right']);
const TURN_ARROWS = new Set(['left', 'sharp_left', 'slight_left', 'right', 'sharp_right', 'slight_right', 'reverse']);
const LEFT_ARROWS = new Set(['left', 'sharp_left', 'slight_left', 'reverse']);
const RIGHT_ARROWS = new Set(['right', 'sharp_right', 'slight_right']);

// which turn:lanes indications can serve a movement, in order of preference
const COMPAT = {
  through: [['through', 'none'], ['slight_left', 'slight_right', 'merge_to_left', 'merge_to_right']],
  slight_left: [['slight_left'], ['left', 'merge_to_left'], ['through', 'none']],
  slight_right: [['slight_right'], ['right', 'merge_to_right'], ['through', 'none']],
  left: [['left'], ['sharp_left', 'slight_left']],
  right: [['right'], ['sharp_right', 'slight_right']],
  sharp_left: [['sharp_left', 'left'], ['slight_left']],
  sharp_right: [['sharp_right', 'right'], ['slight_right']],
  uturn: [['reverse'], ['left', 'sharp_left']],
};

export const MOVEMENT_ARROW = {
  through: 'through', slight_left: 'slight_left', slight_right: 'slight_right', left: 'left',
  right: 'right', sharp_left: 'sharp_left', sharp_right: 'sharp_right', uturn: 'reverse',
};

const range = (a, b) => Array.from({ length: Math.max(0, b - a) }, (_, i) => a + i);
const isLink = (hw) => hw.endsWith('_link');
const isFreewayLink = (hw) => hw === 'motorway_link' || hw === 'trunk_link';

/** classify the route's movement given its turn angle and the angles of the alternatives */
export function classify(d, others, outIsLink = false, inIsLink = false) {
  const a = Math.abs(d);
  if (a > 160) return 'uturn';
  if (a > 125) return d > 0 ? 'sharp_right' : 'sharp_left';
  if (a > 55) return d > 0 ? 'right' : 'left';
  // leaving a freeway onto a ramp is a 'keep left/right' even when the ramp barely bends
  if (outIsLink && !inIsLink && others.length) return d >= 0 ? 'slight_right' : 'slight_left';
  const competing = others.filter((x) => Math.abs(x) <= 60);
  if (!competing.length) return 'through';
  const minOther = Math.min(...competing.map(Math.abs));
  if (a < minOther - 15 && a <= 22) return 'through';
  if (competing.every((x) => x > d)) return 'slight_left';
  if (competing.every((x) => x < d)) return 'slight_right';
  return 'through';
}

/** arrows to show for an edge: real OSM turn:lanes or US-default inferred ones */
export function laneArrows(ed) {
  if (ed.tl) return { arrows: ed.tl, source: ed.tls };
  const n = ed.n;
  if (isFreeway(ed.hw) || isLink(ed.hw)) return { arrows: range(0, n).map(() => ['through']), source: 'inferred' };
  if (n === 1) return { arrows: [['left', 'through', 'right']], source: 'inferred' };
  return {
    arrows: range(0, n).map((k) => (k === 0 ? ['left', 'through'] : k === n - 1 ? ['through', 'right'] : ['through'])),
    source: 'inferred',
  };
}

/** lanes of `ed` (at its end) that can make `movement` */
export function validLanes(ed, movement, outIsLink) {
  const n = ed.n;
  const all = range(0, n);
  if (ed.tl) {
    for (const tier of COMPAT[movement]) {
      const L = all.filter((k) => ed.tl[k].some((x) => tier.includes(x)));
      if (!L.length) continue;
      if (movement.startsWith('slight') && tier.includes('through') && L.length === n && n > 1) {
        // fork without distinguishing arrows: use the side lane
        return { lanes: [movement === 'slight_left' ? 0 : n - 1], matched: null };
      }
      return { lanes: L, matched: tier };
    }
  }
  // US default rules
  if (movement === 'through') {
    if (ed.tl) {
      const L = all.filter((k) => !ed.tl[k].every((x) => TURN_ARROWS.has(x)));
      if (L.length) return { lanes: L, matched: null };
    }
    return { lanes: all, matched: null };
  }
  if (LEFTISH.has(movement)) {
    if (movement === 'slight_left' && !outIsLink && n > 2) return { lanes: range(0, Math.ceil(n / 2)), matched: null };
    return { lanes: [0], matched: null };
  }
  if (movement === 'slight_right' && !outIsLink && n > 2) return { lanes: range(n - Math.ceil(n / 2), n), matched: null };
  return { lanes: [n - 1], matched: null };
}

function countBays(tl, set, fromLeft) {
  let k = 0;
  const lanes = fromLeft ? tl : tl.slice().reverse();
  for (const lane of lanes) {
    if (lane.every((x) => set.has(x))) k++;
    else break;
  }
  return k;
}

/** lane connectivity across a junction: approach lane -> lane on the next road */
export function mapLanes(V, movement, nOut, outEdge) {
  const k = V.length;
  const m = new Map();
  const clamp = (x) => Math.max(0, Math.min(nOut - 1, x));
  if (RIGHTISH.has(movement)) V.forEach((l, j) => m.set(l, clamp(nOut - k + j)));
  else if (LEFTISH.has(movement)) V.forEach((l, j) => m.set(l, clamp(j)));
  else {
    // through / continue: if the next road gains lanes and they are turn bays, the through lanes
    // continue to the right of the left bays
    let off = 0;
    if (k < nOut && outEdge.tl) {
      const lb = countBays(outEdge.tl, LEFT_ARROWS, true);
      const rb = countBays(outEdge.tl, RIGHT_ARROWS, false);
      if (lb + rb > 0) off = Math.min(lb, nOut - k);
    }
    V.forEach((l, j) => m.set(l, clamp(j + off)));
  }
  return m;
}

function isDualCrossing(g, ein, emid, eout2) {
  const v0 = g.edges[ein].t;
  const b2 = g.edges[eout2].startBrg;
  for (const si of g.segAt[v0]) {
    if (si === g.edges[ein].s || si === g.edges[emid].s) continue;
    const sg = g.segments[si];
    if (sg.nf && sg.nb) continue; // two-way road, not a carriageway
    const ed = g.edges[g.segEdges[si][0]];
    if (!ed) continue;
    const brg = ed.t === v0 ? ed.endBrg : ed.startBrg;
    if (Math.abs(angleDiff(brg, b2)) > 140) return true;
  }
  return false;
}

/** per-junction movement analysis */
export function analyzeJunctions(g, legs) {
  const J = [];
  for (let i = 0; i < legs.length - 1; i++) {
    const ein = legs[i].e;
    const eout = legs[i + 1].e;
    const a = g.edges[ein];
    const v = a.t;
    const opts = g.out[v].filter((f) => f !== eout && g.edges[f].s !== a.s && !g.isBanned(ein, f));
    const d = g.turnAngle(ein, eout);
    const movement = classify(d, opts.map((f) => g.turnAngle(ein, f)), isFreewayLink(g.edges[eout].hw), isLink(a.hw));
    J.push({ i, v, ein, eout, d, decision: opts.length > 0, movement, internal: false, combined: false });
  }
  // left turns / U-turns across a divided road are two OSM junctions; treat them as one movement
  for (let i = 0; i < J.length - 1; i++) {
    const j0 = J[i];
    const j1 = J[i + 1];
    if (j0.internal || !j0.decision || !j1.decision) continue;
    const mid = g.edges[legs[i + 1].e];
    if (mid.line.length > 40) continue;
    const total = j0.d + j1.d;
    const uturnLike = Math.sign(j0.d) === Math.sign(j1.d) && Math.abs(j0.d) >= 45 && Math.abs(j1.d) >= 45;
    const crossing = Math.abs(j0.d) < 40 && Math.abs(total) > 55 && isDualCrossing(g, j0.ein, mid.id, legs[i + 2].e);
    if (!uturnLike && !crossing) continue;
    j0.movement = classify(total, []);
    j0.d = total;
    j0.combined = true;
    j1.internal = true;
    j1.movement = total < 0 ? 'left' : 'right';
  }
  return J;
}

function laneChangeCost(ed, avail, a, l, i) {
  const c = Math.abs(l - a);
  if (!c) return 0;
  const per = isFreeway(ed.hw) ? 120 : 30; // meters needed per lane change
  const need = c * per;
  // tiny tie-breaker: among equally good plans, change lanes early and in one go
  return c * (1 + 0.002 * i) + (need > avail ? (4 * (need - avail)) / per : 0);
}

const ABBR = [
  [/\bNorth\b/g, 'N'], [/\bSouth\b/g, 'S'], [/\bEast\b/g, 'E'], [/\bWest\b/g, 'W'],
  [/\bStreet\b/g, 'St'], [/\bAvenue\b/g, 'Ave'], [/\bBoulevard\b/g, 'Blvd'], [/\bDrive\b/g, 'Dr'],
  [/\bRoad\b/g, 'Rd'], [/\bLane\b/g, 'Ln'], [/\bInterstate\s+/g, 'I-'], [/\bI (\d+)/g, 'I-$1'],
];

const SERVICE_NAME = { parking_aisle: 'the parking lot', driveway: 'the driveway', alley: 'the alley', 'drive-through': 'the drive-through' };

export function roadName(ed) {
  let s;
  if (/^(motorway|trunk)$/.test(ed.hw) && ed.ref) s = ed.ref.split(';')[0].replace(/^I (\d+)/, 'I-$1');
  else if (ed.hw === 'service' && !ed.nm) s = SERVICE_NAME[ed.sv] || 'the service road';
  else s = ed.nm || ed.ref || (isLink(ed.hw) ? '' : 'unnamed road');
  for (const [re, r] of ABBR) s = s.replace(re, r);
  return s.replace(/;/g, ' / ');
}

/** display names along a route; unnamed ramps are named after the road they lead to */
function routeNames(E) {
  const names = E.map(roadName);
  for (let i = names.length - 1; i >= 0; i--) {
    if (!names[i]) names[i] = i + 1 < names.length ? `ramp to ${names[i + 1].replace(/^ramp to /, '')}` : 'ramp';
  }
  return names;
}

const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];

function instruction(movement, outEd, inEd, name, inName) {
  const target = name.replace(/^ramp to /, '');
  switch (movement) {
    case 'through':
      return inName === name ? `Continue straight on ${name}` : `Continue onto ${name}`;
    case 'slight_left':
    case 'slight_right': {
      const side = movement === 'slight_left' ? 'left' : 'right';
      if (isFreewayLink(outEd.hw) && !isLink(inEd.hw)) return `Take the ramp on the ${side} toward ${target}`;
      if (isFreeway(inEd.hw) || isLink(inEd.hw)) return `Keep ${side} toward ${target}`;
      return `Slight ${side} onto ${target}`;
    }
    case 'left':
    case 'right':
      if (outEd.hw === 'service' && !outEd.nm) return `Turn ${movement} into ${target}`;
      return `Turn ${movement} onto ${target}`;
    case 'sharp_left':
    case 'sharp_right':
      return `Turn sharp ${movement.slice(6)} onto ${target}`;
    case 'uturn':
      return `Make a U-turn onto ${target}`;
    default:
      return target;
  }
}

/**
 * Plan lanes for a route ({legs}). Returns per-leg entry/exit lanes, recommended/valid lane sets
 * at every junction, and a maneuver list.
 */
export function planRoute(g, rt) {
  const legs = rt.legs;
  const m = legs.length;
  const E = legs.map((l) => g.edges[l.e]);
  const n = E.map((e) => e.n);
  const J = analyzeJunctions(g, legs);
  const names = routeNames(E);

  const avail = legs.map((l, i) => {
    const L = E[i].line.length;
    const lo = i === 0 ? l.s0 : Math.max(l.s0, g.setStart(l.e));
    const hi = i === m - 1 ? l.s1 : Math.min(l.s1, L - g.setEnd(l.e));
    return Math.max(0, hi - lo);
  });

  const info = [];
  for (let i = 0; i < m - 1; i++) {
    const j = J[i];
    const ed = E[i];
    let V = range(0, n[i]);
    let matched = null;
    if (j.decision && !j.internal) ({ lanes: V, matched } = validLanes(ed, j.movement, isLink(E[i + 1].hw)));
    const pref = new Float64Array(n[i]);
    if (matched && ed.tl) {
      const shared = (k) => ed.tl[k].some((x) => !matched.includes(x) && x !== 'none');
      if (V.some((k) => !shared(k))) for (const k of V) if (shared(k)) pref[k] = 0.3;
    }
    const mapMove = j.decision || j.internal ? j.movement : 'through';
    info.push({ V, matched, pref, map: mapLanes(V, mapMove, n[i + 1], E[i + 1]) });
  }
  // destination: prefer ending at the curb (rightmost lane)
  const nl = n[m - 1];
  info.push({ V: range(0, nl), matched: null, pref: Float64Array.from(range(0, nl), (l) => 0.1 * (nl - 1 - l)), map: null });

  const cc = (i, a, l) => laneChangeCost(E[i], avail[i], a, l, i);
  const a0 = n[0] - 1; // start from the curb

  // forward pass
  const F = [];
  const B = [];
  F[0] = new Float64Array(n[0]).fill(Infinity);
  for (const l of info[0].V) F[0][l] = cc(0, a0, l) + info[0].pref[l];
  for (let i = 1; i < m; i++) {
    F[i] = new Float64Array(n[i]).fill(Infinity);
    B[i] = new Int32Array(n[i]).fill(-1);
    for (const p of info[i - 1].V) {
      if (!Number.isFinite(F[i - 1][p])) continue;
      const a = info[i - 1].map.get(p);
      for (const l of info[i].V) {
        const c = F[i - 1][p] + cc(i, a, l) + info[i].pref[l];
        if (c < F[i][l]) {
          F[i][l] = c;
          B[i][l] = p;
        }
      }
    }
  }
  // backward pass (cost-to-go)
  const G = [];
  G[m - 1] = new Float64Array(n[m - 1]);
  for (let i = m - 2; i >= 0; i--) {
    G[i] = new Float64Array(n[i]).fill(Infinity);
    for (const l of info[i].V) {
      const a = info[i].map.get(l);
      for (const q of info[i + 1].V) {
        const c = cc(i + 1, a, q) + info[i + 1].pref[q] + G[i + 1][q];
        if (c < G[i][l]) G[i][l] = c;
      }
    }
  }

  let lEnd = info[m - 1].V[0];
  for (const l of info[m - 1].V) if (F[m - 1][l] < F[m - 1][lEnd]) lEnd = l;
  const best = F[m - 1][lEnd];
  const exits = new Array(m);
  exits[m - 1] = lEnd;
  for (let i = m - 1; i >= 1; i--) exits[i - 1] = B[i][exits[i]];
  const entries = new Array(m);
  entries[0] = a0;
  for (let i = 1; i < m; i++) entries[i] = info[i - 1].map.get(exits[i - 1]);

  const recommended = info.map((inf, i) => inf.V.filter((l) => F[i][l] + G[i][l] <= best + 0.25));

  const laneView = (i) => {
    const { arrows, source } = laneArrows(E[i]);
    return {
      n: n[i], arrows, source, valid: info[i].V, recommended: recommended[i], chosen: exits[i],
      matched: info[i].matched, movement: J[i] ? J[i].movement : null,
      cmp: E[i].cmp || null, cityArrows: E[i].ctl || null,
    };
  };

  // maneuvers
  const maneuvers = [];
  const dep = E[0].line.at(legs[0].s0).t;
  const brg = (Math.atan2(dep[0], dep[1]) * 180) / Math.PI;
  maneuvers.push({
    kind: 'depart', leg: 0, movement: 'through',
    text: E[0].hw === 'service' && !E[0].nm
      ? `Head ${COMPASS[Math.round((((brg % 360) + 360) % 360) / 45) % 8]} out of ${names[0]}`
      : `Head ${COMPASS[Math.round((((brg % 360) + 360) % 360) / 45) % 8]} on ${names[0]}`,
  });
  for (let i = 0; i < m - 1; i++) {
    const j = J[i];
    if (j.internal) continue;
    // a combined median-crossing movement is named after the road reached after the median
    const o = j.combined ? i + 2 : i + 1;
    const nameChange = names[o] !== names[i];
    let movement = j.movement;
    if (!j.decision) {
      // no alternative (e.g. a street ending at a one-way frontage road): still announce a real turn
      // onto another road, as drivers expect "At the stop sign, turn right onto ..."
      movement = classify(j.d, []);
      if (movement === 'through' || !nameChange || Math.abs(j.d) < 40) continue;
    }
    const restricts = info[i].V.length < n[i];
    if (movement === 'through' && !nameChange && !restricts) continue;
    let text = instruction(movement, E[o], E[i], names[o], names[i]);
    const tc = E[i].tc || null;
    if (tc && movement !== 'through') text = `${CONTROL_PHRASE[tc]}, ${text[0].toLowerCase()}${text.slice(1)}`;
    maneuvers.push({
      kind: 'turn', leg: i, junction: i, movement,
      minor: movement === 'through' && !nameChange,
      text, control: tc,
      lanes: laneView(i),
    });
  }
  maneuvers.push({ kind: 'arrive', leg: m - 1, movement: 'arrive', text: 'Arrive at your destination' });

  // road-by-road lane plan (consecutive legs on the same road are grouped)
  const roads = [];
  for (let i = 0; i < m; i++) {
    const name = names[i];
    const len = legs[i].s1 - legs[i].s0;
    const last = roads[roads.length - 1];
    const changes = Math.abs(exits[i] - entries[i]);
    if (last && last.name === name) {
      last.length += len;
      last.toLeg = i;
      last.exit = exits[i];
      last.nExit = n[i];
      last.changes += changes;
      last.lanesMax = Math.max(last.lanesMax, n[i]);
    } else {
      roads.push({
        name, fromLeg: i, toLeg: i, length: len, entry: entries[i], nEntry: n[i], exit: exits[i], nExit: n[i],
        changes, lanesMax: n[i], source: !E[i].tl ? 'inferred' : E[i].tls === 'city' ? 'city' : 'osm',
      });
    }
    if (E[i].tl) {
      const r = roads[roads.length - 1];
      if (r.source !== 'osm') r.source = E[i].tls === 'city' ? 'city' : 'osm';
    }
  }

  return {
    junctions: J, info, entries, exits, recommended, maneuvers, roads, laneView, names, laneCounts: n,
    // traffic control at the end of each leg (the junction it leads to); none at the destination
    controls: E.map((e, i) => (i < m - 1 && J[i] && !J[i].internal ? e.tc || null : null)),
    laneChanges: legs.reduce((acc, _, i) => acc + Math.abs(exits[i] - entries[i]), 0),
  };
}

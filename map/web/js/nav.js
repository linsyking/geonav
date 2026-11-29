// Navigation state at a distance along the lane-level route: next maneuver, distance, current lane.

/** rt: { legs }, plan: planRoute() output (or its serialised form), geom: buildRouteGeometry() output */
export function makeNav(rt, plan, geom) {
  const R = geom.legRanges;
  const total = geom.line.length;
  const mPos = plan.maneuvers.map((m) => (m.kind === 'turn' ? R[m.junction].d1 : m.kind === 'arrive' ? total : 0));

  function legAt(d) {
    let lo = 0;
    let hi = R.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (R[mid].d0 <= d + 1e-6) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  function state(d) {
    const M = plan.maneuvers;
    let next = -1;
    for (let k = 1; k < M.length; k++) {
      if (mPos[k] > d + 2 && !M[k].minor) {
        next = k;
        break;
      }
    }
    // a lane-restricting "continue straight" close ahead takes precedence over a far turn
    const limit = next < 0 ? M.length : next;
    for (let k = 1; k < limit; k++) {
      if (M[k].minor && mPos[k] > d + 2 && mPos[k] - d < 150) {
        next = k;
        break;
      }
    }
    const maneuver = next >= 0 ? M[next] : M[M.length - 1];
    const distTo = next >= 0 ? Math.max(0, mPos[next] - d) : 0;
    const i = legAt(d);
    const r = R[i];
    const entry = plan.entries[i];
    const exit = plan.exits[i];
    let lane = exit;
    if (entry !== exit) {
      if (d <= r.cA) lane = entry;
      else if (d < r.cB) lane = Math.round(entry + ((exit - entry) * (d - r.cA)) / (r.cB - r.cA));
    }
    // next traffic control on the route (signal / stop / all-way / yield) within 600 m
    let nextControl = null;
    if (plan.controls) {
      for (let j = i; j < R.length; j++) {
        if (R[j].d1 - d > 600) break;
        if (plan.controls[j] && R[j].d1 > d + 3) { // ahead only, not the junction just passed
          nextControl = { kind: plan.controls[j], dist: Math.max(0, R[j].d1 - d), leg: j };
          break;
        }
      }
    }
    return { maneuver, maneuverIndex: next, distTo, leg: i, nextControl, now: { name: plan.names[i], n: plan.laneCounts[i], lane, target: exit } };
  }

  return { state, mPos, legAt, total };
}

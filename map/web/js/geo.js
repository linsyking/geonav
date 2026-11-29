// Local planar geometry (meters) around a projection origin.
// The demo area is a few km wide, so an equirectangular projection is accurate to well under 0.1%.

const R = 6371008.8;
const DEG = Math.PI / 180;

let lon0 = -97.7425;
let lat0 = 30.2735;
let kx = Math.cos(lat0 * DEG) * R * DEG;
const ky = R * DEG;

export function setOrigin(lon, lat) {
  lon0 = lon;
  lat0 = lat;
  kx = Math.cos(lat0 * DEG) * R * DEG;
}

export const toXY = ([lon, lat]) => [(lon - lon0) * kx, (lat - lat0) * ky];
export const toLL = ([x, y]) => [x / kx + lon0, y / ky + lat0];

export const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
export const mul = (a, k) => [a[0] * k, a[1] * k];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
export const len = (a) => Math.hypot(a[0], a[1]);
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const norm = (a) => {
  const l = Math.hypot(a[0], a[1]) || 1;
  return [a[0] / l, a[1] / l];
};
/** right-hand normal of a direction vector (x = east, y = north) */
export const right = (t) => [t[1], -t[0]];

/** compass bearing in degrees (0 = north, clockwise) of a direction vector */
export const bearingOf = (t) => (Math.atan2(t[0], t[1]) / DEG + 360) % 360;

/** signed difference b - a in (-180, 180]; positive = clockwise (a right turn) */
export function angleDiff(a, b) {
  let d = (b - a) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

export const smoothstep = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/** Polyline with cumulative arc length. */
export class Line {
  constructor(pts) {
    this.pts = pts;
    this.cum = new Float64Array(pts.length);
    for (let i = 1; i < pts.length; i++) this.cum[i] = this.cum[i - 1] + dist(pts[i - 1], pts[i]);
    this.length = this.cum[pts.length - 1];
  }

  reversed() {
    return new Line(this.pts.slice().reverse());
  }

  /** index i of the segment [i, i+1] containing arc length s */
  segIndex(s) {
    const c = this.cum;
    if (s <= 0) return 0;
    if (s >= this.length) return this.pts.length - 2;
    let lo = 0;
    let hi = c.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (c[mid] <= s) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  /** point and unit tangent at arc length s */
  at(s) {
    const i = this.segIndex(s);
    const a = this.pts[i];
    const b = this.pts[i + 1];
    const segLen = this.cum[i + 1] - this.cum[i] || 1e-9;
    const t = Math.min(1, Math.max(0, (s - this.cum[i]) / segLen));
    return { p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], t: norm(sub(b, a)), i };
  }

  /** averaged direction over a window (robust against tiny zig-zags at the ends) */
  direction(s0, s1) {
    const a = this.at(Math.max(0, Math.min(this.length, s0))).p;
    const b = this.at(Math.max(0, Math.min(this.length, s1))).p;
    const d = sub(b, a);
    return len(d) < 1e-6 ? this.at(s0).t : norm(d);
  }

  startBearing(win = 15) {
    return bearingOf(this.direction(0, Math.min(win, this.length)));
  }

  endBearing(win = 15) {
    return bearingOf(this.direction(Math.max(0, this.length - win), this.length));
  }

  /** project point q onto the line: { s, d, p } */
  project(q) {
    let best = { s: 0, d: Infinity, p: this.pts[0] };
    for (let i = 0; i < this.pts.length - 1; i++) {
      const a = this.pts[i];
      const b = this.pts[i + 1];
      const ab = sub(b, a);
      const l2 = dot(ab, ab) || 1e-9;
      const t = Math.max(0, Math.min(1, dot(sub(q, a), ab) / l2));
      const p = [a[0] + ab[0] * t, a[1] + ab[1] * t];
      const d = dist(p, q);
      if (d < best.d) best = { s: this.cum[i] + t * Math.sqrt(l2), d, p };
    }
    return best;
  }

  /** like project() but only searching arc lengths [lo, hi]; also returns the unit tangent `t` */
  projectRange(q, lo = 0, hi = this.length) {
    const i0 = this.segIndex(Math.max(0, lo));
    const i1 = this.segIndex(Math.min(this.length, hi));
    let best = null;
    for (let i = i0; i <= i1; i++) {
      const a = this.pts[i];
      const b = this.pts[i + 1];
      const ab = sub(b, a);
      const l2 = dot(ab, ab);
      if (l2 < 1e-12) continue;
      const t = Math.max(0, Math.min(1, dot(sub(q, a), ab) / l2));
      const p = [a[0] + ab[0] * t, a[1] + ab[1] * t];
      const d = dist(p, q);
      if (!best || d < best.d) {
        const tn = norm(ab);
        best = { s: this.cum[i] + t * Math.sqrt(l2), d, p, t: tn, off: dot(sub(q, p), right(tn)) };
      }
    }
    return best;
  }

  /**
   * Points between s0 and s1, shifted sideways by offFn(s) meters (positive = right of travel).
   * dense: list of [a, b] ranges where the offset changes and extra samples are needed.
   */
  offsetPoints(s0, s1, offFn, dense = [], step = 2) {
    const ss = [s0];
    for (let i = 1; i < this.pts.length - 1; i++) {
      if (this.cum[i] > s0 + 1e-6 && this.cum[i] < s1 - 1e-6) ss.push(this.cum[i]);
    }
    for (const [a, b] of dense) {
      const lo = Math.max(s0, a);
      const hi = Math.min(s1, b);
      for (let s = lo; s <= hi; s += step) ss.push(s);
      if (hi > lo) ss.push(hi);
    }
    ss.push(s1);
    ss.sort((x, y) => x - y);
    const out = [];
    let last = -Infinity;
    for (const s of ss) {
      if (s - last < 0.05) continue;
      last = s;
      out.push(this.offsetAt(s, offFn(s)));
    }
    return out;
  }

  /** point at s shifted by `off` meters to the right, mitred at interior vertices */
  offsetAt(s, off) {
    const { p, i } = this.at(s);
    const n = this.pts.length;
    // exactly on an interior vertex -> mitre
    for (const k of [i, i + 1]) {
      if (k > 0 && k < n - 1 && Math.abs(this.cum[k] - s) < 1e-6) {
        const t1 = norm(sub(this.pts[k], this.pts[k - 1]));
        const t2 = norm(sub(this.pts[k + 1], this.pts[k]));
        const n1 = right(t1);
        const m = norm(add(n1, right(t2)));
        const scale = 1 / Math.max(0.5, dot(m, n1));
        return add(this.pts[k], mul(m, off * scale));
      }
    }
    const t = norm(sub(this.pts[i + 1], this.pts[i]));
    return add(p, mul(right(t), off));
  }
}

/** cubic Bezier sampled into n points (excluding p0, including p3) */
export function cubic(p0, c1, c2, p3, n = 12) {
  const out = [];
  for (let k = 1; k <= n; k++) {
    const t = k / n;
    const u = 1 - t;
    out.push([
      u * u * u * p0[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * p3[1],
    ]);
  }
  return out;
}

/** meters per (CSS) pixel in MapLibre (512 px tiles) at zoom z and latitude lat */
export function metersPerPixel(z, lat = lat0) {
  return (40075016.686 * Math.cos(lat * DEG)) / (512 * 2 ** z);
}

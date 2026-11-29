// Road graph built from the preprocessed OSM JSON (tools/build_graph.py).
import { Line, setOrigin, toXY, angleDiff, bearingOf } from './geo.js';

export const isFreeway = (hw) => /^(motorway|trunk)/.test(hw);

export class Graph {
  constructor(data) {
    const [s, w, n, e] = data.meta.bbox;
    setOrigin((w + e) / 2, (s + n) / 2);
    this.meta = data.meta;

    this.nodes = data.nodes.map(([lon, lat, flags]) => ({
      ll: [lon, lat],
      xy: toXY([lon, lat]),
      signal: !!(flags & 1),
      stop: !!(flags & 2),
    }));

    this.segments = data.segments.map((sg) => {
      const line = new Line(sg.c.map(toXY));
      return { ...sg, line, a: -1, b: -1, setA: 0, setB: 0, width: (sg.nf + sg.nb + sg.cl) * sg.w };
    });

    this.edges = data.edges.map((ed, id) => {
      const sg = this.segments[ed.s];
      if (ed.d === 1) {
        sg.a = ed.f;
        sg.b = ed.t;
      } else {
        sg.a = ed.t;
        sg.b = ed.f;
      }
      return { ...ed, id, line: null };
    });
    for (const ed of this.edges) {
      const sg = this.segments[ed.s];
      ed.line = ed.d === 1 ? sg.line : (sg.lineRev ??= sg.line.reversed());
      ed.startBrg = ed.line.startBearing();
      ed.endBrg = ed.line.endBearing();
    }

    this.out = this.nodes.map(() => []);
    this.inc = this.nodes.map(() => []);
    this.segEdges = this.segments.map(() => []);
    for (const ed of this.edges) {
      this.out[ed.f].push(ed.id);
      this.inc[ed.t].push(ed.id);
      this.segEdges[ed.s].push(ed.id);
    }

    this.banned = new Set(data.banned.map(([a, b]) => a * 100000 + b));

    // segments touching each vertex
    this.segAt = this.nodes.map(() => []);
    this.segments.forEach((sg, i) => {
      this.segAt[sg.a].push(i);
      if (sg.b !== sg.a) this.segAt[sg.b].push(i);
    });

    this.computeSetbacks();
    this.computeRoutable();
    this.buildIndex();
  }

  degree(v) {
    return this.segAt[v].length;
  }

  isBanned(eIn, eOut) {
    return this.banned.has(eIn * 100000 + eOut);
  }

  /** signed turn angle from edge a into edge b (positive = right) */
  turnAngle(a, b) {
    return angleDiff(this.edges[a].endBrg, this.edges[b].startBrg);
  }

  /** lateral offset (m, + = right of travel) of the centre of lane k (0 = leftmost) on edge e */
  laneCenter(e, k) {
    const ed = this.edges[e];
    const sg = this.segments[ed.s];
    const opp = ed.d === 1 ? sg.nb : sg.nf;
    const W = (ed.n + opp + sg.cl) * sg.w;
    return -W / 2 + (opp + sg.cl) * sg.w + (k + 0.5) * sg.w;
  }

  /** lateral offsets of the left and right boundary of the lanes of edge e */
  laneBounds(e) {
    const ed = this.edges[e];
    const sg = this.segments[ed.s];
    const opp = ed.d === 1 ? sg.nb : sg.nf;
    const W = (ed.n + opp + sg.cl) * sg.w;
    const left = -W / 2 + (opp + sg.cl) * sg.w;
    return [left, left + ed.n * sg.w];
  }

  /** how far from its start / end vertex an edge's lane markings and lane geometry stop */
  setStart(e) {
    const ed = this.edges[e];
    const sg = this.segments[ed.s];
    return ed.d === 1 ? sg.setA : sg.setB;
  }

  setEnd(e) {
    const ed = this.edges[e];
    const sg = this.segments[ed.s];
    return ed.d === 1 ? sg.setB : sg.setA;
  }

  /** public streets at a vertex: driveways / parking aisles joining a street don't make an intersection */
  streetDegree(v) {
    let n = 0;
    for (const si of this.segAt[v]) if (this.segments[si].hw !== 'service') n++;
    return n;
  }

  computeSetbacks() {
    for (let v = 0; v < this.nodes.length; v++) {
      const segs = this.segAt[v];
      const streets = segs.filter((si) => this.segments[si].hw !== 'service');
      for (const si of segs) {
        const sg = this.segments[si];
        let sb = 0;
        if (sg.hw === 'service' && streets.length) {
          // a driveway meets the kerb of the street it joins
          let half = 0;
          for (const sj of streets) half = Math.max(half, this.segments[sj].width / 2);
          sb = Math.min(half + 0.5, sg.line.length * 0.45);
        } else if (sg.hw === 'service') {
          sb = segs.length >= 3 ? Math.min(3, sg.line.length * 0.3) : 0;
        } else if (streets.length >= 3) {
          // real intersection: stay clear of the crossing streets
          let maxHalf = 0;
          for (const sj of streets) if (sj !== si) maxHalf = Math.max(maxHalf, this.segments[sj].width / 2);
          sb = Math.min(maxHalf + 2, sg.line.length * 0.45);
        } else if (streets.length === 2) {
          // way split or driveway: blend over a longer stretch so lane-count changes look smooth
          sb = Math.min(15, sg.line.length * 0.35);
        }
        if (sg.a === v) sg.setA = sb;
        if (sg.b === v) sg.setB = sb;
      }
    }
  }

  /**
   * Vertices of the largest strongly connected part of the road network (Tarjan, iterative): from
   * any of them you can drive to any other. Small islands (a street reachable only through a
   * private gate, a one-way stub) are not "routable" and are avoided when snapping.
   */
  computeRoutable() {
    const N = this.nodes.length;
    const index = new Int32Array(N).fill(-1);
    const low = new Int32Array(N);
    const onStack = new Uint8Array(N);
    const comp = new Int32Array(N).fill(-1);
    const stack = [];
    let idx = 0;
    let nComp = 0;
    const sizes = [];
    for (let root = 0; root < N; root++) {
      if (index[root] !== -1) continue;
      const work = [[root, 0]];
      index[root] = low[root] = idx++;
      stack.push(root);
      onStack[root] = 1;
      while (work.length) {
        const top = work[work.length - 1];
        const v = top[0];
        const out = this.out[v];
        if (top[1] < out.length) {
          const w = this.edges[out[top[1]++]].t;
          if (index[w] === -1) {
            index[w] = low[w] = idx++;
            stack.push(w);
            onStack[w] = 1;
            work.push([w, 0]);
          } else if (onStack[w]) low[v] = Math.min(low[v], index[w]);
        } else {
          work.pop();
          if (work.length) {
            const u = work[work.length - 1][0];
            low[u] = Math.min(low[u], low[v]);
          }
          if (low[v] === index[v]) {
            let size = 0;
            let w;
            do {
              w = stack.pop();
              onStack[w] = 0;
              comp[w] = nComp;
              size++;
            } while (w !== v);
            sizes.push(size);
            nComp++;
          }
        }
      }
    }
    let main = 0;
    for (let c = 1; c < sizes.length; c++) if (sizes[c] > sizes[main]) main = c;
    this.routableNode = new Uint8Array(N);
    for (let v = 0; v < N; v++) this.routableNode[v] = comp[v] === main ? 1 : 0;
    this.routableEdges = this.edges.reduce((n, e) => n + (this.routableNode[e.f] && this.routableNode[e.t] ? 1 : 0), 0);
  }

  isRoutableEdge(e) {
    const ed = this.edges[e];
    return !!(this.routableNode[ed.f] && this.routableNode[ed.t]);
  }

  isRoutableSeg(si) {
    return this.segEdges[si].some((e) => this.isRoutableEdge(e));
  }

  buildIndex() {
    this.cell = 60;
    this.grid = new Map();
    this.segments.forEach((sg, si) => {
      const pts = sg.line.pts;
      for (let i = 0; i < pts.length - 1; i++) {
        const [x0, y0] = pts[i];
        const [x1, y1] = pts[i + 1];
        const cx0 = Math.floor(Math.min(x0, x1) / this.cell);
        const cx1 = Math.floor(Math.max(x0, x1) / this.cell);
        const cy0 = Math.floor(Math.min(y0, y1) / this.cell);
        const cy1 = Math.floor(Math.max(y0, y1) / this.cell);
        for (let cx = cx0; cx <= cx1; cx++) {
          for (let cy = cy0; cy <= cy1; cy++) {
            const k = `${cx},${cy}`;
            let arr = this.grid.get(k);
            if (!arr) this.grid.set(k, (arr = new Set()));
            arr.add(si);
          }
        }
      }
    });
  }

  /** segments with geometry within `r` meters of planar point q (coarse, via the grid) */
  segmentsNear(q, r) {
    const out = new Set();
    const c0x = Math.floor((q[0] - r) / this.cell);
    const c1x = Math.floor((q[0] + r) / this.cell);
    const c0y = Math.floor((q[1] - r) / this.cell);
    const c1y = Math.floor((q[1] + r) / this.cell);
    for (let cx = c0x; cx <= c1x; cx++) {
      for (let cy = c0y; cy <= c1y; cy++) {
        const set = this.grid.get(`${cx},${cy}`);
        if (set) for (const si of set) out.add(si);
      }
    }
    return out;
  }

  /**
   * Directed-edge snap for a moving vehicle: nearest edge whose travel direction agrees with the
   * heading. Returns { edge, s, d } (s = arc length along the edge in travel direction) or null.
   * skip(edge): edges to leave out.
   */
  snapDirected(ll, heading, maxDist = 40, { routable = false, skip = null } = {}) {
    const q = toXY(ll);
    let best = null;
    for (const si of this.segmentsNear(q, maxDist)) {
      const pr = this.segments[si].line.project(q);
      if (pr.d > maxDist) continue;
      for (const e of this.segEdges[si]) {
        if ((routable && !this.isRoutableEdge(e)) || (skip && skip(e))) continue;
        const ed = this.edges[e];
        const s = ed.d === 1 ? pr.s : ed.line.length - pr.s;
        let score = pr.d;
        if (heading != null) {
          const brg = bearingOf(ed.line.at(s).t);
          const da = Math.abs(angleDiff(brg, heading));
          if (da > 75) continue;
          score += da * 0.15;
        }
        if (!best || score < best.score) best = { edge: e, s, d: pr.d, score };
      }
    }
    return best;
  }

  /** nearest road position to a lon/lat: { seg, s, d } (s = arc length along the segment) */
  snap(ll, maxDist = 250, { routable = false } = {}) {
    const q = toXY(ll);
    const cx = Math.floor(q[0] / this.cell);
    const cy = Math.floor(q[1] / this.cell);
    let best = null;
    for (let r = 0; r <= Math.ceil(maxDist / this.cell); r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const set = this.grid.get(`${cx + dx},${cy + dy}`);
          if (!set) continue;
          for (const si of set) {
            if (routable && !this.isRoutableSeg(si)) continue;
            const pr = this.segments[si].line.project(q);
            if (!best || pr.d < best.d) best = { seg: si, s: pr.s, d: pr.d };
          }
        }
      }
      if (best && best.d < r * this.cell) break;
    }
    return best && best.d <= maxDist ? best : null;
  }
}

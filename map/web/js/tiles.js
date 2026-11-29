// Loads lane-level road tiles (z15 GeoJSON from the server) around the viewport.
const Z = 15;
const KINDS = ['asphalt', 'solid', 'dashed', 'arrows', 'controls', 'ctlnodes'];
const lon2x = (lon) => Math.floor(((lon + 180) / 360) * 2 ** Z);
const lat2y = (lat) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** Z);
};

export class LaneTileLoader {
  constructor(map, { minZoom = 15, radius = 2, xs = 1 } = {}) {
    this.xs = xs; // lane scale of the tiles (see buildRoadData)
    this.map = map;
    this.minZoom = minZoom;
    this.radius = radius;
    this.cache = new Map(); // key -> data | 'loading'
    this.visibleKey = '';
    map.on('moveend', () => this.update());
  }

  visible() {
    const m = this.map;
    if (m.getZoom() < this.minZoom - 0.01) return [];
    const b = m.getBounds();
    const c = m.getCenter();
    const cx = lon2x(c.lng);
    const cy = lat2y(c.lat);
    const r = this.radius;
    const x0 = Math.max(lon2x(b.getWest()), cx - r);
    const x1 = Math.min(lon2x(b.getEast()), cx + r);
    const y0 = Math.max(lat2y(b.getNorth()), cy - r);
    const y1 = Math.min(lat2y(b.getSouth()), cy + r);
    const out = [];
    for (let x = x0 - 1; x <= x1 + 1; x++) for (let y = y0 - 1; y <= y1 + 1; y++) out.push(`${x}/${y}`);
    return out;
  }

  update() {
    const vis = this.visible();
    const key = vis.join(',');
    for (const k of vis) {
      if (this.cache.has(k)) continue;
      this.cache.set(k, 'loading');
      fetch(`/api/lanes/${Z}/${k}.json${this.xs !== 1 ? `?xs=${this.xs}` : ''}`)
        .then((r) => r.json())
        .then((d) => {
          this.cache.set(k, d.empty ? null : d);
          if (this.current && this.current.includes(k)) this.refresh(true);
        })
        .catch(() => this.cache.delete(k));
    }
    if (key !== this.visibleKey) {
      this.visibleKey = key;
      this.current = vis;
      this.refresh();
    }
    if (this.cache.size > 300) {
      for (const k of this.cache.keys()) {
        if (!vis.includes(k)) this.cache.delete(k);
        if (this.cache.size <= 200) break;
      }
    }
  }

  refresh() {
    const merged = Object.fromEntries(KINDS.map((k) => [k, []]));
    for (const k of this.current || []) {
      const d = this.cache.get(k);
      if (!d || d === 'loading') continue;
      for (const kind of KINDS) if (d[kind]) merged[kind].push(...d[kind].features);
    }
    for (const kind of KINDS) {
      const src = this.map.getSource(`lane-${kind}`);
      if (src) src.setData({ type: 'FeatureCollection', features: merged[kind] });
    }
  }
}

// Loads lane-level road tiles (z15 GeoJSON from the server) around the viewport.
const Z = 15;
const KINDS = ['asphalt', 'solid', 'dashed', 'arrows', 'controls', 'ctlnodes'];
const lon2x = (lon) => Math.floor(((lon + 180) / 360) * 2 ** Z);
const lat2y = (lat) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** Z);
};

function metersBetween([lon1, lat1], [lon2, lat2]) {
  const dx = (lon2 - lon1) * 111320 * Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot(dx, (lat2 - lat1) * 110540);
}

// Every change re-sends all loaded tiles to the map's worker (~0.25 MB, 1.3k features per tile), so
// keep the set small and coalesce changes: in the car's view the camera moves every frame.
const UPDATE_MS = 250; // check which tiles are needed at most this often
const REFRESH_MS = 300; // and hand them to the map at most this often

export class LaneTileLoader {
  /** radius: tiles around the centre tile; border: extra ring of tiles beyond the visible area */
  constructor(map, { minZoom = 15, radius = 2, border = 1, xs = 1 } = {}) {
    this.xs = xs; // lane scale of the tiles (see buildRoadData)
    this.map = map;
    this.minZoom = minZoom;
    this.radius = radius;
    this.border = border;
    this.cache = new Map(); // key -> data | 'loading'
    this.visibleKey = '';
    this.focus = null; // { ll, r }: draw traffic controls only within r meters of ll
    this.lastUpdate = 0;
    this.updateTimer = null;
    this.refreshTimer = null;
    this.lastRefresh = 0;
    this.dirty = new Set(); // kinds to hand to the map at the next refresh
    map.on('moveend', () => this.scheduleUpdate());
  }

  scheduleUpdate() {
    const wait = this.lastUpdate + UPDATE_MS - performance.now();
    if (wait <= 0) this.update();
    else if (!this.updateTimer) this.updateTimer = setTimeout(() => this.update(), wait);
  }

  scheduleRefresh(kinds = KINDS) {
    for (const k of kinds) this.dirty.add(k);
    if (this.refreshTimer) return;
    const wait = Math.max(0, this.lastRefresh + REFRESH_MS - performance.now());
    this.refreshTimer = setTimeout(() => this.refresh(), wait);
  }

  /** draw traffic controls only within r meters of ll (redrawn once the point moves 25 m) */
  setFocus(ll, r) {
    const f = this.focus;
    if (f && f.r === r && metersBetween(f.ll, ll) < 25) return;
    this.focus = { ll, r };
    this.scheduleRefresh(['controls']);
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
    const b1 = this.border;
    for (let x = Math.max(x0 - b1, cx - r); x <= Math.min(x1 + b1, cx + r); x++) {
      for (let y = Math.max(y0 - b1, cy - r); y <= Math.min(y1 + b1, cy + r); y++) out.push(`${x}/${y}`);
    }
    return out;
  }

  update() {
    clearTimeout(this.updateTimer);
    this.updateTimer = null;
    this.lastUpdate = performance.now();
    const vis = this.visible();
    const key = vis.join(',');
    for (const k of vis) {
      if (this.cache.has(k)) continue;
      this.cache.set(k, 'loading');
      fetch(`/api/lanes/${Z}/${k}.json${this.xs !== 1 ? `?xs=${this.xs}` : ''}`)
        .then((r) => r.json())
        .then((d) => {
          this.cache.set(k, d.empty ? null : d);
          if (this.current && this.current.includes(k)) this.scheduleRefresh();
        })
        .catch(() => this.cache.delete(k));
    }
    if (key !== this.visibleKey) {
      this.visibleKey = key;
      this.current = vis;
      this.scheduleRefresh();
    }
    if (this.cache.size > 120) {
      for (const k of this.cache.keys()) {
        if (!vis.includes(k)) this.cache.delete(k);
        if (this.cache.size <= 80) break;
      }
    }
  }

  refresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.lastRefresh = performance.now();
    const kinds = this.dirty.size ? [...this.dirty] : KINDS;
    this.dirty.clear();
    const merged = Object.fromEntries(kinds.map((k) => [k, []]));
    for (const k of this.current || []) {
      const d = this.cache.get(k);
      if (!d || d === 'loading') continue;
      for (const kind of kinds) if (d[kind]) merged[kind].push(...d[kind].features);
    }
    const f = this.focus;
    if (f && merged.controls) merged.controls = merged.controls.filter((ft) => metersBetween(f.ll, ft.geometry.coordinates) < f.r);
    for (const kind of kinds) {
      const src = this.map.getSource(`lane-${kind}`);
      if (src) src.setData({ type: 'FeatureCollection', features: merged[kind] });
    }
  }
}

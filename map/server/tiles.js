// Lane-level road rendering served as z15 GeoJSON tiles (segments assigned by midpoint), plus a
// light city-wide "lane data coverage" layer for low zooms.
import zlib from 'node:zlib';
import { toLL } from '../web/js/geo.js';
import { buildRoadData } from '../web/js/layers.js';

export const TILE_Z = 15;
const lon2x = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2y = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};

export class LaneTiles {
  constructor(g) {
    this.g = g;
    this.index = new Map();
    g.segments.forEach((sg, si) => {
      const [lon, lat] = toLL(sg.line.at(sg.line.length / 2).p);
      const k = `${lon2x(lon, TILE_Z)}/${lat2y(lat, TILE_Z)}`;
      if (!this.index.has(k)) this.index.set(k, []);
      this.index.get(k).push(si);
    });
    this.cache = new Map();
  }

  /** gzip'd JSON for tile x/y (z15) at lane scale xs */
  get(x, y, xs = 1) {
    const k = `${x}/${y}@${xs}`;
    if (this.cache.has(k)) return this.cache.get(k);
    const segs = this.index.get(`${x}/${y}`) || [];
    const data = segs.length ? buildRoadData(this.g, segs, { xs }) : null;
    const buf = zlib.gzipSync(JSON.stringify(data || { empty: true }));
    if (this.cache.size > 4000) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(k, buf);
    return buf;
  }

  /** major roads + anything with lane data, coloured by data quality */
  coverage() {
    if (this.cov) return this.cov;
    const minor = new Set(['residential', 'living_street', 'unclassified']);
    const features = [];
    for (const sg of this.g.segments) {
      if (minor.has(sg.hw) && sg.q < 2) continue;
      features.push({ type: 'Feature', properties: { q: sg.q }, geometry: { type: 'LineString', coordinates: sg.c.map(([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]) } });
    }
    this.cov = zlib.gzipSync(JSON.stringify({ type: 'FeatureCollection', features }));
    return this.cov;
  }
}

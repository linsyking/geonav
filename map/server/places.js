// Location search (place -> coordinate) over the offline Austin place index (tools/build_places.py),
// with an optional online fallback (OSM Nominatim, 1 request/s) when nothing matches locally.
import fs from 'node:fs';
import { toXY, dist } from '../web/js/geo.js';

const ABBR = {
  st: 'street', str: 'street', ave: 'avenue', av: 'avenue', blvd: 'boulevard', dr: 'drive', rd: 'road', ln: 'lane',
  ct: 'court', pkwy: 'parkway', hwy: 'highway', fwy: 'freeway', pl: 'place', cir: 'circle', trl: 'trail',
  ter: 'terrace', cv: 'cove', sq: 'square', n: 'north', s: 'south', e: 'east', w: 'west', ne: 'northeast',
  nw: 'northwest', se: 'southeast', sw: 'southwest', mt: 'mount', ft: 'fort', univ: 'university',
  intl: 'international', ut: 'university texas', i35: 'interstate 35', mopac: 'mopac', apt: 'unit',
};
// words people type for a kind of place
const KIND_WORDS = {
  fuel: 'gas station fuel petrol', parking: 'parking garage', charging_station: 'ev charging charger electric',
  cafe: 'coffee cafe', restaurant: 'restaurant food', fast_food: 'fast food restaurant', supermarket: 'grocery supermarket',
  convenience: 'convenience store', hospital: 'hospital er emergency', pharmacy: 'pharmacy drugstore',
  aerodrome: 'airport', university: 'university campus', bank: 'bank', atm: 'atm', hotel: 'hotel',
  car_wash: 'car wash', car_repair: 'car repair mechanic', park: 'park', school: 'school', library: 'library',
};
export const CATEGORIES = {
  gas: { label: 'Gas', kinds: ['fuel'] },
  parking: { label: 'Parking', kinds: ['parking', 'parking_entrance'] },
  food: { label: 'Food', kinds: ['restaurant', 'fast_food', 'food_court'] },
  coffee: { label: 'Coffee', kinds: ['cafe'] },
  ev: { label: 'EV charging', kinds: ['charging_station'] },
  grocery: { label: 'Grocery', kinds: ['supermarket', 'greengrocer'] },
};
const CAT_BONUS = { poi: 1, place: 1.5, street: 0.5, address: -1 };

export function tokenize(text) {
  return text
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .flatMap((t) => (ABBR[t] || t).split(' '));
}

const titleKind = (k) => k.replace(/_/g, ' ');

export class Places {
  constructor(file, { online = process.env.OFFLINE_ONLY !== '1', bbox = null } = {}) {
    const t0 = Date.now();
    const data = JSON.parse(fs.readFileSync(file));
    this.items = data.items;
    this.online = online;
    this.bbox = bbox;
    this.xy = new Float64Array(this.items.length * 2);
    const post = new Map();
    this.items.forEach((it, i) => {
      const [x, y] = toXY([it[1], it[2]]);
      this.xy[2 * i] = x;
      this.xy[2 * i + 1] = y;
      const toks = new Set(tokenize(it[0]));
      if (it[5] === 'poi' || it[5] === 'place') for (const t of tokenize(KIND_WORDS[it[3]] || titleKind(it[3]))) toks.add(t);
      for (const t of toks) {
        let arr = post.get(t);
        if (!arr) post.set(t, (arr = []));
        arr.push(i);
      }
    });
    this.vocab = [...post.keys()].sort();
    this.post = new Map([...post].map(([k, v]) => [k, Uint32Array.from(v)]));
    this.pois = [];
    this.items.forEach((it, i) => it[5] === 'poi' && this.pois.push(i));
    this.lastOnline = 0;
    this.loadMs = Date.now() - t0;
  }

  /** item ids whose tokens start with prefix */
  prefixIds(prefix) {
    const v = this.vocab;
    let lo = 0;
    let hi = v.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (v[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    const out = new Set();
    let terms = 0;
    for (let i = lo; i < v.length && v[i].startsWith(prefix); i++) {
      for (const id of this.post.get(v[i])) out.add(id);
      if (++terms > 400) break; // a one-letter prefix: enough candidates
    }
    return out;
  }

  result(i, score, nearXY) {
    const it = this.items[i];
    const d = nearXY ? dist(nearXY, [this.xy[2 * i], this.xy[2 * i + 1]]) : null;
    return {
      id: i, name: it[0], ll: [it[1], it[2]], kind: it[3], cat: it[5],
      detail: it[4] || (it[5] === 'poi' || it[5] === 'place' ? titleKind(it[3]) : ''),
      dist: d == null ? null : Math.round(d), score: Math.round(score * 100) / 100, source: 'offline',
    };
  }

  /** q: free text; near: [lon, lat] to rank by distance */
  searchOffline(q, near = null, limit = 8) {
    const toks = tokenize(q);
    if (!toks.length) return [];
    const found = this.matchTokens(q, toks, near, limit);
    if (found.length || !(toks.length > 1 && /^\d+$/.test(toks[0]))) return found;
    return this.approxAddress(toks, near, limit);
  }

  matchTokens(q, toks, near, limit) {
    const endsWithSpace = /\s$/.test(q);
    const full = endsWithSpace ? toks : toks.slice(0, -1);
    const last = endsWithSpace ? null : toks[toks.length - 1];
    let cand = null;
    for (const t of [...full].sort((a, b) => (this.post.get(a)?.length || 0) - (this.post.get(b)?.length || 0))) {
      const p = this.post.get(t);
      if (!p) return [];
      if (!cand) cand = new Set(p);
      else {
        const next = new Set();
        for (const id of p) if (cand.has(id)) next.add(id);
        cand = next;
      }
      if (!cand.size) return [];
    }
    if (last) {
      const pre = this.prefixIds(last);
      if (!cand) cand = pre;
      else {
        const next = new Set();
        for (const id of cand) if (pre.has(id)) next.add(id);
        cand = next;
      }
    }
    if (!cand || !cand.size) return [];
    const nearXY = near ? toXY(near) : null;
    const numeric = /^\d/.test(toks[0]);
    const qstr = toks.join(' ');
    const scored = [];
    for (const i of cand) {
      const it = this.items[i];
      const nameToks = tokenize(it[0]);
      const nameStr = nameToks.join(' ');
      let s = it[6] || 0;
      s += CAT_BONUS[it[5]] || 0;
      if (numeric) s += it[5] === 'address' ? 5 : -1;
      if (nameStr === qstr) s += 3;
      else if (nameStr.startsWith(qstr)) s += 1.5;
      const covered = nameToks.filter((t) => toks.some((q2) => t.startsWith(q2))).length;
      s += (2 * covered) / Math.max(1, nameToks.length);
      if (nearXY) s -= Math.log2(1 + dist(nearXY, [this.xy[2 * i], this.xy[2 * i + 1]]) / 2000) * 1.5;
      scored.push([s, i]);
    }
    scored.sort((a, b) => b[0] - a[0]);
    const out = [];
    for (const [s, i] of scored) {
      const it = this.items[i];
      // the same name a few steps away is the same place (several OSM objects)
      if (out.some((r) => r.name === it[0] && dist([this.xy[2 * r.id], this.xy[2 * r.id + 1]], [this.xy[2 * i], this.xy[2 * i + 1]]) < 300)) continue;
      out.push(this.result(i, s, nearXY));
      if (out.length >= limit) break;
    }
    return out;
  }

  /** house number not mapped: the nearest mapped number on that street (same side of the street first) */
  approxAddress(toks, near, limit) {
    const want = Number(toks[0]);
    const street = this.searchOffline(toks.slice(1).join(' ') + ' ', near, 50).filter((r) => r.cat === 'address' || r.cat === 'street');
    const streetName = street.find((r) => r.cat === 'street')?.name;
    const pool = [];
    for (const id of this.post.get(toks[1]) || []) {
      const it = this.items[id];
      if (it[5] !== 'address') continue;
      const m = it[0].match(/^(\d+) (.+?)( #.*)?$/);
      if (!m || (streetName && m[2] !== streetName)) continue;
      if (!toks.slice(1).every((t) => tokenize(m[2]).some((n) => n.startsWith(t)))) continue;
      const n = Number(m[1]);
      pool.push([Math.abs(n - want) + (n % 2 === want % 2 ? 0 : 1000), id, m[2]]);
    }
    pool.sort((a, b) => a[0] - b[0]);
    const nearXY = near ? toXY(near) : null;
    return pool.slice(0, 1).map(([, id, st]) => ({ ...this.result(id, 0, nearXY), name: `${want} ${st}`, detail: `approx. — nearest mapped: ${this.items[id][0]}` })).slice(0, limit);
  }

  async searchOnline(q, limit = 5) {
    if (!this.online) return [];
    const wait = this.lastOnline + 1100 - Date.now(); // Nominatim policy: at most 1 request per second
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastOnline = Date.now();
    const params = new URLSearchParams({ q, format: 'jsonv2', limit: String(limit) });
    if (this.bbox) {
      const [s, w, n, e] = this.bbox;
      params.set('viewbox', `${w},${n},${e},${s}`);
      params.set('bounded', '1');
    }
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, {
        headers: { 'User-Agent': 'austin-lane-nav/0.4 (personal in-car navigation demo)' }, signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) return [];
      const arr = await r.json();
      return arr.map((x) => {
        const parts = x.display_name.split(', ');
        return { id: `osm:${x.osm_type}${x.osm_id}`, name: x.name || parts[0], detail: parts.slice(1, 4).join(', '), ll: [+x.lon, +x.lat], kind: x.type, cat: x.category, dist: null, source: 'online' };
      });
    } catch {
      return [];
    }
  }

  /** online: also ask Nominatim when few local matches (use on an explicit submit, not per keystroke) */
  async search(q, near = null, limit = 8, online = false) {
    const local = this.searchOffline(q, near, limit);
    if (!online || local.length >= 3 || q.trim().length < 4) return { results: local, source: 'offline' };
    const remote = await this.searchOnline(q);
    const nearXY = near ? toXY(near) : null;
    for (const r of remote) if (nearXY) r.dist = Math.round(dist(nearXY, toXY(r.ll)));
    const merged = [...local, ...remote.filter((o) => !local.some((l) => dist(toXY(l.ll), toXY(o.ll)) < 100))].slice(0, limit);
    return { results: merged, source: remote.length ? 'offline+online' : 'offline' };
  }

  /** places of a category (gas, parking, ...) nearest to `near` */
  nearby(cat, near, limit = 10, radius = 15000) {
    const c = CATEGORIES[cat];
    if (!c || !near) return [];
    const kinds = new Set(c.kinds);
    const q = toXY(near);
    const hits = [];
    for (const i of this.pois) {
      if (!kinds.has(this.items[i][3])) continue;
      const d = dist(q, [this.xy[2 * i], this.xy[2 * i + 1]]);
      if (d <= radius) hits.push([d, i]);
    }
    hits.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [, i] of hits) {
      // one station mapped as a node and an area is one result
      if (out.some((r) => r.name === this.items[i][0] && dist([this.xy[2 * r.id], this.xy[2 * r.id + 1]], [this.xy[2 * i], this.xy[2 * i + 1]]) < 150)) continue;
      out.push(this.result(i, 0, q));
      if (out.length >= limit) break;
    }
    return out;
  }
}

// Side panel, guidance banner, lane strips and the live HUD.
import { arrowSVG, maneuverSVG } from './arrows.js';
import { MOVEMENT_ARROW } from './lanes.js';
import { controlSVG, CONTROL_NAME } from './signs.js';

export function fmtDist(m) {
  const ft = m * 3.28084;
  if (ft < 1000) return `${Math.max(50, Math.round(ft / 50) * 50)} ft`;
  return `${(m / 1609.344).toFixed(1)} mi`;
}

export const fmtTime = (s) => `${Math.max(1, Math.round(s / 60))} min`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtLanes = (tl) => tl.map((l) => l.join('+')).join(' | ');

export function sourceLabel(v) {
  switch (v.source) {
    case 'osm':
    case 'propagated': {
      const base = 'Lane arrows: OpenStreetMap';
      if (v.cmp === 'agree') return `${base} · confirmed by City of Austin markings`;
      if (v.cmp === 'differ') return `${base} · City of Austin markings differ (${fmtLanes(v.cityArrows)})`;
      return base;
    }
    case 'city':
      return 'Lane arrows: City of Austin pavement-marking inventory (not in OSM)';
    default:
      return 'No lane arrows mapped here — inferred from US default rules';
  }
}

/** Google-style lane strip: recommended lanes bright, other valid lanes medium, the rest dim */
export function laneStripHTML(v, { size = 30, showChosen = true, detected = null } = {}) {
  const want = MOVEMENT_ARROW[v.movement];
  const lanes = v.arrows.map((raw, k) => {
    const cls = v.recommended.includes(k) ? 'rec' : v.valid.includes(k) ? 'ok' : 'off';
    let arr = raw.every((x) => x === 'none') ? ['through'] : raw.filter((x) => x !== 'none');
    // an unmarked lane the route uses for a turn (US default rules): show that turn on it
    if (cls !== 'off' && want && want !== 'through' && raw.every((x) => x === 'none')) arr = [want, 'through'];
    let active = null;
    if (cls === 'off') active = new Set();
    else {
      let s = new Set();
      if (v.matched) s = new Set(arr.filter((x) => v.matched.includes(x)));
      if (!s.size && want && arr.includes(want)) s = new Set([want]);
      if (s.size) active = s;
    }
    const color = cls === 'off' ? '#8a94a3' : '#ffffff';
    const dim = cls === 'off' ? 'rgba(138,148,163,0.45)' : 'rgba(255,255,255,0.33)';
    const chosen = showChosen && k === v.chosen ? ' chosen' : '';
    const here = detected === k ? ' here' : '';
    return `<div class="lane ${cls}${chosen}${here}" title="Lane ${k + 1}: ${esc(raw.join(' / '))}">${arrowSVG(arr, { active, color, dim, size })}</div>`;
  });
  return `<div class="lanes src-${v.source}">${lanes.join('')}</div>`;
}

/** Valhalla's own maneuver lanes (bitmask lists) -> lane strip view */
function valhallaLaneView(lanes) {
  return {
    n: lanes.length, arrows: lanes.map((l) => l.directions), source: 'valhalla',
    recommended: lanes.map((l, k) => (l.active.length ? k : -1)).filter((k) => k >= 0),
    valid: lanes.map((l, k) => (l.valid.length || l.active.length ? k : -1)).filter((k) => k >= 0),
    matched: null, movement: null, chosen: -1,
  };
}

export class UI {
  constructor() {
    this.$ = (id) => document.getElementById(id);
    this.banner = this.$('banner');
    this.lastBannerKey = '';
  }

  hint(text) {
    this.$('hint').innerHTML = text;
  }

  clearRoute() {
    for (const id of ['summary', 'steps', 'roads', 'vroute']) this.$(id).innerHTML = '';
    this.banner.hidden = true;
    this.$('hud').hidden = true;
    this.lastBannerKey = '';
  }

  renderRoute(route, { onStepClick }) {
    const { plan } = route;
    const turns = plan.maneuvers.filter((m) => m.kind === 'turn' && !m.minor);
    const withData = turns.filter((m) => m.lanes.source !== 'inferred');
    const fromCity = turns.filter((m) => m.lanes.source === 'city').length;
    const routerTxt = route.router === 'valhalla'
      ? `Route by <b>Valhalla</b>, lanes by the lane planner (${route.ms} ms)`
      : `Route by the <b>built-in router</b> (${route.ms} ms)`;
    this.$('summary').innerHTML = `
      <div class="stats">
        <div><b>${fmtTime(route.time)}</b><span>${fmtDist(route.length)}</span></div>
        <div><b>${plan.laneChanges}</b><span>lane changes</span></div>
        <div><b>${turns.length ? Math.round((100 * withData.length) / turns.length) : 0}%</b><span>turns with lane data${fromCity ? ` (${fromCity} from City)` : ''}</span></div>
      </div>
      <p class="router-note">${routerTxt}${route.note ? `<br><span class="warn">${esc(route.note)}</span>` : ''}</p>`;

    const steps = plan.maneuvers.map((m, idx) => {
      const ind = m.kind === 'arrive' ? 'arrive' : MOVEMENT_ARROW[m.movement] || 'through';
      const lanes = m.lanes && (m.lanes.n > 1 || m.lanes.source !== 'inferred')
        ? `${laneStripHTML(m.lanes, { size: 20 })}<div class="src">${esc(this.laneAdvice(m.lanes))} · ${esc(sourceLabel(m.lanes))}</div>` : '';
      return `<li class="step ${m.minor ? 'minor' : ''}" data-idx="${idx}">
          <div class="ico">${maneuverSVG(ind, m.minor ? 20 : 26, '#1f2933')}</div>
          <div class="body"><div class="txt">${m.control ? `<span class="ctl-ico">${controlSVG(m.control, 15)}</span>` : ''}${esc(m.text)}</div>${lanes}</div>
        </li>`;
    });
    this.$('steps').innerHTML = `<h3>Turn-by-turn</h3><ol>${steps.join('')}</ol>`;
    this.$('steps').querySelectorAll('.step').forEach((li) => {
      li.addEventListener('click', () => onStepClick(plan.maneuvers[+li.dataset.idx], +li.dataset.idx));
    });

    const badge = { osm: 'OSM', city: 'City', inferred: 'inferred' };
    const rows = plan.roads.map((r) => {
      const lane = r.entry === r.exit && r.nEntry === r.nExit
        ? `lane ${r.exit + 1} of ${r.nExit}`
        : `lane ${r.entry + 1}/${r.nEntry} → ${r.exit + 1}/${r.nExit}`;
      return `<tr><td>${esc(r.name)}</td><td>${fmtDist(r.length)}</td><td>${lane}</td><td>${r.changes}</td>
        <td><span class="badge ${r.source}">${badge[r.source]}</span></td></tr>`;
    });
    this.$('roads').innerHTML = `<details><summary>Recommended lane on every road (${plan.roads.length})</summary>
      <p class="note">Lanes are counted from the left (lane 1 = leftmost).</p>
      <table><thead><tr><th>Road</th><th>Length</th><th>Lane</th><th>Changes</th><th>Data</th></tr></thead>
      <tbody>${rows.join('')}</tbody></table></details>`;

    if (route.valhalla) {
      const v = route.valhalla;
      const items = v.maneuvers.map((m) => `<li><div>${esc(m.instruction)}</div>${m.lanes ? laneStripHTML(valhallaLaneView(m.lanes), { size: 16, showChosen: false }) : ''}</li>`);
      this.$('vroute').innerHTML = `<details><summary>Valhalla's own directions &amp; lane hints</summary>
        <p class="note">Valhalla: ${fmtTime(v.time)}, ${fmtDist(v.length)}. It only gives lane hints at maneuvers
        (from OSM turn:lanes); the lane planner adds a lane for every road and the City data.</p><ol class="vlist">${items.join('')}</ol></details>`;
    } else this.$('vroute').innerHTML = '';
  }

  laneAdvice(v) {
    const rec = v.recommended.map((k) => k + 1);
    if (!rec.length) return '';
    const lanes = rec.length === 1 ? `lane ${rec[0]}` : `lanes ${rec[0]}–${rec[rec.length - 1]}`;
    return `Use ${lanes} of ${v.n}`;
  }

  /** state: { maneuver, distTo, now: { name, n, lane, target, detected }, live? } */
  updateBanner({ maneuver: m, distTo, now, live = null, nextControl = null }) {
    const flags = live ? `${live.rerouting ? 'R' : ''}${live.offRoute ? 'O' : ''}${live.arrived ? 'A' : ''}` : '';
    const nc = nextControl && nextControl.dist < 400 ? nextControl : null;
    const key = `${m ? m.text : ''}|${Math.round(distTo / 10)}|${now ? `${now.name}${now.lane}${now.target}${now.n}${now.detected}` : ''}|${flags}|${nc ? nc.kind + Math.round(nc.dist / 10) : ''}`;
    if (key === this.lastBannerKey) return;
    this.lastBannerKey = key;
    this.banner.hidden = false;
    this.banner.classList.toggle('alert', !!(live && (live.rerouting || live.offRoute)));
    if (live && live.arrived) {
      this.banner.innerHTML = `<div class="b-main"><div class="b-icon">${maneuverSVG('arrive', 46)}</div><div class="b-txt"><div class="b-dist">Arrived</div><div class="b-instr">You have reached your destination</div></div></div>`;
      return;
    }
    if (live && (live.rerouting || live.offRoute)) {
      this.banner.innerHTML = `<div class="b-main"><div class="b-icon spin">⟳</div><div class="b-txt"><div class="b-dist">${live.rerouting ? 'Rerouting…' : 'Off route'}</div><div class="b-instr">${live.rerouting ? 'Finding a new route from your position' : `${live.offDist} m from the route`}</div></div></div>`;
      return;
    }
    const ind = !m ? 'through' : m.kind === 'arrive' ? 'arrive' : MOVEMENT_ARROW[m.movement] || 'through';
    const det = now && now.detected != null && m && m.lanes && m.leg === (live ? live.leg : -1) ? now.detected : null;
    const lanes = m && m.lanes && (m.lanes.n > 1 || m.lanes.source !== 'inferred')
      ? `<div class="b-lanes">${laneStripHTML(m.lanes, { size: this.laneSize || 34, detected: det })}</div><div class="b-src">${esc(sourceLabel(m.lanes))}</div>`
      : '';
    this.banner.innerHTML = `
      <div class="b-main">
        <div class="b-icon">${maneuverSVG(ind, 46)}</div>
        <div class="b-txt"><div class="b-dist">${m ? fmtDist(distTo) : ''}</div><div class="b-instr">${m ? esc(m.text) : ''}</div></div>
      </div>${lanes}${nc ? `<div class="b-ctl">${controlSVG(nc.kind, 22)}<span>${CONTROL_NAME[nc.kind]} in <b>${fmtDist(nc.dist)}</b></span></div>` : ''}${now ? this.nowRow(now) : ''}`;
  }

  nowRow(now) {
    const have = now.detected != null;
    const cur = have ? now.detected : now.lane;
    const boxes = Array.from({ length: now.n }, (_, k) => `<i class="${k === cur ? 'cur' : ''} ${k === now.target ? 'tgt' : ''}"></i>`).join('');
    let advice;
    if (cur === now.target) advice = `${have ? 'You are in' : 'Stay in'} lane ${cur + 1} of ${now.n}`;
    else {
      const d = Math.abs(now.target - cur);
      advice = `${have ? `In lane ${cur + 1} · ` : ''}move ${now.target < cur ? 'left' : 'right'} ${d} lane${d > 1 ? 's' : ''} → lane ${now.target + 1}`;
    }
    const tag = have ? '<span class="b-tag">lane detected</span>' : '';
    return `<div class="b-now ${have && cur !== now.target ? 'warn' : ''}"><span class="b-road">${esc(now.name)}</span><span class="mini">${boxes}</span><span class="b-adv">${advice}</span>${tag}</div>`;
  }

  /** free drive (no route): current road and its lanes */
  updateFree(st) {
    const key = `free|${st.road}|${st.lanes ? st.lanes.n : 0}`;
    if (key === this.lastBannerKey) return;
    this.lastBannerKey = key;
    this.banner.hidden = false;
    this.banner.classList.remove('alert');
    const v = st.lanes ? { ...st.lanes, recommended: [], valid: st.lanes.arrows.map((_, k) => k), matched: null, movement: null, chosen: -1 } : null;
    this.banner.innerHTML = `<div class="b-main"><div class="b-icon">${maneuverSVG('through', 46)}</div><div class="b-txt"><div class="b-dist">${esc(st.road || 'Not on a mapped road')}</div><div class="b-instr">${esc(this.freeHint())}</div></div></div>
      ${v ? `<div class="b-lanes">${laneStripHTML(v, { size: 30, showChosen: false })}</div><div class="b-src">${esc(sourceLabel(v))}</div>` : ''}`;
  }

  freeHint() {
    return 'Free drive — no destination set';
  }

  /** destination chosen while the car is not on a road yet: guidance starts once it is */
  updatePending(st) {
    const p = st.pending || {};
    const key = `pending|${p.name}|${p.reason}|${Math.round((p.dist || 0) / 50)}`;
    if (key === this.lastBannerKey) return;
    this.lastBannerKey = key;
    this.banner.hidden = false;
    this.banner.classList.remove('alert');
    const where = p.dist != null ? ` · ${fmtDist(p.dist)} away` : '';
    this.banner.innerHTML = `<div class="b-main"><div class="b-icon">${maneuverSVG('arrive', 46)}</div><div class="b-txt">
      <div class="b-dist">${esc(p.name || 'Destination')}</div>
      <div class="b-instr">Guidance starts when the car is on a road${where}</div></div></div>
      <div class="b-src">${esc(p.reason ? `Waiting: ${p.reason}` : '')}</div>`;
  }

  updateHud(st, route) {
    const hud = this.$('hud');
    hud.hidden = false;
    const mph = (st.speed ?? st.gpsSpeed ?? 0) * 2.23694;
    const parts = [
      `<b>${Math.round(mph)}</b> mph`,
      `GPS <b>${st.hz || '–'}</b> Hz`,
      `±${st.accuracy} m`,
    ];
    if (st.mode === 'route') parts.push(`${fmtDist(st.remaining)} · ETA ${fmtTime(st.eta)}`);
    if (st.lanePositioning && st.lanePositioning.rms != null) {
      parts.push(st.lanePositioning.ok
        ? `lane detection on (±${st.lanePositioning.rms.toFixed(1)} m)`
        : `lane detection off: positions ±${st.lanePositioning.rms.toFixed(1)} m vs lanes`);
    }
    if (route) parts.push(route.json.router === 'valhalla' ? 'Valhalla' : 'built-in router');
    hud.innerHTML = parts.join('<span class="sep">·</span>');
  }
}

// Lane arrow glyphs (64x64 box, pointing up = direction of travel), rendered as SVG for the UI
// and rasterised for MapLibre pavement-arrow icons.

const LEFT_SHAPES = {
  left: { d: [['M', 32, 42], ['C', 32, 30, 29, 25, 19, 25]], tip: [7, 25], dir: [-1, 0] },
  slight_left: { d: [['M', 32, 42], ['C', 32, 33, 27, 27, 21, 19]], tip: [13.8, 9.4], dir: [-0.6, -0.8] },
  sharp_left: { d: [['M', 32, 36], ['C', 32, 27, 27, 28, 21, 35]], tip: [13.8, 44.6], dir: [-0.6, 0.8] },
  reverse: { d: [['M', 32, 44], ['L', 32, 26], ['C', 32, 12, 14, 12, 14, 26], ['L', 14, 33]], tip: [14, 45], dir: [0, 1] },
};
LEFT_SHAPES.merge_to_left = LEFT_SHAPES.slight_left;

const mirror = (sh) => ({
  d: sh.d.map(([c, ...xs]) => [c, ...xs.map((v, i) => (i % 2 === 0 ? 64 - v : v))]),
  tip: [64 - sh.tip[0], sh.tip[1]],
  dir: [-sh.dir[0], sh.dir[1]],
});

const SHAPES = {
  through: { d: [['M', 32, 36], ['L', 32, 17]], tip: [32, 5], dir: [0, -1] },
  ...LEFT_SHAPES,
  right: mirror(LEFT_SHAPES.left),
  slight_right: mirror(LEFT_SHAPES.slight_left),
  sharp_right: mirror(LEFT_SHAPES.sharp_left),
  merge_to_right: mirror(LEFT_SHAPES.slight_left),
};

const ORDER = ['reverse', 'sharp_left', 'left', 'slight_left', 'merge_to_left', 'through', 'merge_to_right', 'slight_right', 'right', 'sharp_right'];
const STEM = 'M32 60 L32 36';

const pathOf = (cmds) => cmds.map(([c, ...xs]) => c + xs.map((v) => +v.toFixed(2)).join(' ')).join(' ');

function headOf({ tip, dir }, len = 12, half = 9) {
  const b = [tip[0] - dir[0] * len, tip[1] - dir[1] * len];
  const p = [-dir[1], dir[0]];
  const f = (v) => +v.toFixed(2);
  return `M${f(tip[0])} ${f(tip[1])} L${f(b[0] + p[0] * half)} ${f(b[1] + p[1] * half)} L${f(b[0] - p[0] * half)} ${f(b[1] - p[1] * half)} Z`;
}

/** canonical, de-duplicated list of drawable indications */
export function normalizeIndications(list) {
  const set = new Set(list.filter((x) => SHAPES[x]));
  return ORDER.filter((x) => set.has(x));
}

export function arrowKey(list) {
  const ind = normalizeIndications(list);
  return ind.length ? 'arr:' + ind.join(',') : null;
}

/**
 * SVG markup for a lane arrow.
 * active: indications to draw highlighted (others drawn dim); null = everything highlighted.
 */
export function arrowSVG(list, { active = null, color = '#fff', dim = 'rgba(255,255,255,0.32)', size = 30, stroke = 6 } = {}) {
  const ind = normalizeIndications(list);
  const isOn = (x) => !active || active.has(x);
  const part = (xs, col) => {
    if (!xs.length) return '';
    const d = xs.map((x) => pathOf(SHAPES[x].d)).join(' ');
    const h = xs.map((x) => headOf(SHAPES[x])).join(' ');
    return `<path d="${d}" fill="none" stroke="${col}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<path d="${h}" fill="${col}" stroke="${col}" stroke-width="1.5" stroke-linejoin="round"/>`;
  };
  const off = ind.filter((x) => !isOn(x));
  const on = ind.filter(isOn);
  const stemCol = on.length ? color : dim;
  const stem = ind.length ? `<path d="${STEM}" stroke="${stemCol}" stroke-width="${stroke}" stroke-linecap="round"/>` : '';
  return `<svg viewBox="0 0 64 64" width="${size}" height="${size}" aria-hidden="true">${part(off, dim)}${stem}${part(on, color)}</svg>`;
}

/** maneuver icon (bigger, single movement); 'arrive' draws a destination pin */
export function maneuverSVG(indication, size = 44, color = '#fff') {
  if (indication === 'arrive') {
    return `<svg viewBox="0 0 64 64" width="${size}" height="${size}"><path d="M32 6c-10 0-18 8-18 18 0 13 18 32 18 32s18-19 18-32c0-10-8-18-18-18z" fill="${color}"/><circle cx="32" cy="24" r="7" fill="#1f2933"/></svg>`;
  }
  return arrowSVG([indication], { size, color, stroke: 7 });
}

/** RGBA image of a white pavement arrow, for map.addImage (pixelRatio 2 => 32 css px) */
export function arrowImage(list) {
  const S = 64;
  const scale = 2;
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(S * scale, S * scale) : Object.assign(document.createElement('canvas'), { width: S * scale, height: S * scale });
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.strokeStyle = 'rgba(250,250,250,0.95)';
  ctx.fillStyle = 'rgba(250,250,250,0.95)';
  ctx.lineWidth = 6.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const ind = normalizeIndications(list);
  if (ind.length) ctx.stroke(new Path2D(STEM));
  for (const x of ind) {
    ctx.stroke(new Path2D(pathOf(SHAPES[x].d)));
    ctx.fill(new Path2D(headOf(SHAPES[x])));
  }
  const img = ctx.getImageData(0, 0, S * scale, S * scale);
  return { width: img.width, height: img.height, data: img.data };
}

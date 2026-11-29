// Traffic-control icons: traffic light, STOP, ALL-WAY STOP, YIELD. Raster (map) and SVG (UI).
export const CONTROL_LABEL = { signal: 'light', stop: 'stop sign', allstop: 'all-way stop', yield: 'yield sign' };
export const CONTROL_NAME = { signal: 'Traffic light', stop: 'Stop sign', allstop: 'All-way stop', yield: 'Yield' };

const octagon = (cx, cy, r) => {
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const a = ((22.5 + 45 * i) * Math.PI) / 180;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return pts;
};

/** SVG markup (viewBox in px) */
export function controlSVG(kind, size = 22) {
  if (kind === 'signal') {
    return `<svg viewBox="0 0 20 44" width="${(size * 20) / 44}" height="${size}"><rect x="1" y="1" width="18" height="42" rx="5" fill="#1f2328" stroke="#fff" stroke-width="1.5"/>
      <circle cx="10" cy="9" r="5" fill="#e5322d"/><circle cx="10" cy="22" r="5" fill="#f4b400"/><circle cx="10" cy="35" r="5" fill="#2bb24c"/></svg>`;
  }
  if (kind === 'yield') {
    return `<svg viewBox="0 0 44 40" width="${size * 1.1}" height="${size}"><path d="M2 2 H42 L22 38 Z" fill="#fff" stroke="#c8102e" stroke-width="5" stroke-linejoin="round"/></svg>`;
  }
  const pts = octagon(22, 22, 20).map((p) => p.map((v) => v.toFixed(1)).join(',')).join(' ');
  const inner = octagon(22, 22, 17.5).map((p) => p.map((v) => v.toFixed(1)).join(',')).join(' ');
  const plate = kind === 'allstop'
    ? '<rect x="4" y="46" width="36" height="12" rx="1.5" fill="#fff" stroke="#c8102e" stroke-width="1.5"/><text x="22" y="55.5" font-size="8.5" font-family="Arial,Helvetica,sans-serif" font-weight="700" fill="#c8102e" text-anchor="middle">ALL-WAY</text>'
    : '';
  const h = kind === 'allstop' ? 60 : 44;
  return `<svg viewBox="0 0 44 ${h}" width="${(size * 44) / 44}" height="${(size * h) / 44}"><polygon points="${pts}" fill="#fff"/><polygon points="${inner}" fill="#c8102e"/>
    <text x="22" y="26.5" font-size="12" font-family="Arial,Helvetica,sans-serif" font-weight="700" fill="#fff" text-anchor="middle">STOP</text>${plate}</svg>`;
}

/** RGBA image for map.addImage (drawn at 2x; use pixelRatio 2) */
export function controlImage(kind) {
  const S = 2;
  const dims = { signal: [22, 46], stop: [44, 44], allstop: [44, 60], yield: [44, 40] }[kind] || [44, 44];
  const [w, h] = dims;
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w * S, h * S) : Object.assign(document.createElement('canvas'), { width: w * S, height: h * S });
  const ctx = canvas.getContext('2d');
  ctx.scale(S, S);
  const poly = (pts) => {
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
  };
  if (kind === 'signal') {
    ctx.fillStyle = '#1f2328';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(2, 2, 18, 42, 5);
    ctx.fill();
    ctx.stroke();
    for (const [y, c] of [[10, '#e5322d'], [23, '#f4b400'], [36, '#2bb24c']]) {
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.arc(11, y, 5, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (kind === 'yield') {
    ctx.lineJoin = 'round';
    poly([[3, 3], [41, 3], [22, 37]]);
    ctx.fillStyle = '#fff';
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle = '#c8102e';
    ctx.stroke();
  } else {
    poly(octagon(22, 22, 20));
    ctx.fillStyle = '#fff';
    ctx.fill();
    poly(octagon(22, 22, 17.5));
    ctx.fillStyle = '#c8102e';
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 12px Arial, Helvetica, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('STOP', 22, 22.5);
    if (kind === 'allstop') {
      ctx.fillStyle = '#fff';
      ctx.fillRect(4, 46, 36, 12);
      ctx.strokeStyle = '#c8102e';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(4, 46, 36, 12);
      ctx.fillStyle = '#c8102e';
      ctx.font = 'bold 8.5px Arial, Helvetica, sans-serif';
      ctx.fillText('ALL-WAY', 22, 52.5);
    }
  }
  const img = ctx.getImageData(0, 0, w * S, h * S);
  return { width: img.width, height: img.height, data: img.data };
}

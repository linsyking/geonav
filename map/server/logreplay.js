// Parser for CarPlay/head-unit session logs (events.csv: wall_time,kind,values) into nav events.
//   location   -> { type: 'gps', t, lat, lon, accuracy, altitude, speed, heading }
//                 values: "lat lon accuracy_m altitude_m speed_mps bearing_deg" ('-' = missing)
//   speed      -> { type: 'speed', t, speed }           (vehicle speed, ~3 Hz)
//   gyroscope  -> { type: 'gyro', t, x, y, z }           (rad/s, ~10 Hz)
import fs from 'node:fs';

const num = (s) => (s === undefined || s === '-' || s === '' ? null : Number(s));

function parseCSVLine(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

export function parseEventsCSV(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const events = [];
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const [wt, kind, values = ''] = parseCSVLine(line);
    const t = Math.round(Number(wt) * 1000);
    if (!Number.isFinite(t)) continue;
    const v = values.trim().split(/\s+/);
    if (kind === 'location') {
      const lat = num(v[0]);
      const lon = num(v[1]);
      if (lat == null || lon == null || (lat === 0 && lon === 0)) continue;
      events.push({ type: 'gps', t, lat, lon, accuracy: num(v[2]), altitude: num(v[3]), speed: num(v[4]), heading: num(v[5]) });
    } else if (kind === 'speed') {
      const s = num(v[0]);
      if (s != null) events.push({ type: 'speed', t, speed: s });
    } else if (kind === 'gyroscope') {
      events.push({ type: 'gyro', t, x: num(v[0]), y: num(v[1]), z: num(v[2]) });
    }
  }
  events.sort((a, b) => a.t - b.t);
  return events;
}

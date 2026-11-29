// Measures how fluent the car app is: samples the car marker and camera every animation frame in
// headless Chrome while the server streams real 1 Hz fixes.
// usage: node tests/smoothness_probe.js [url] [seconds]
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.argv[2] || 'http://127.0.0.1:8765/car?shot=1';
const seconds = +(process.argv[3] || 6);
const port = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn('google-chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), 'probe-'))}`,
  '--no-first-run', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--window-size=960,540', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch { /* starting */ }
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Page.enable');
  await send('Page.navigate', { url });
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const r = await send('Runtime.evaluate', { expression: "document.body.getAttribute('data-ready')", returnByValue: true });
    if (r.result?.result?.value === '1') break;
  }
  await sleep(3000);
  const r = await send('Runtime.evaluate', {
    awaitPromise: true, returnByValue: true,
    expression: `new Promise((res) => {
      const out = []; const t0 = performance.now();
      const live = window.app.S.live;
      const tick = (ts) => {
        const p = live.car.getLngLat();
        out.push([ts - t0, p.lng, p.lat, window.app.map.getBearing(), live.anchor ? live.anchor.v : 0]);
        if (ts - t0 < ${seconds * 1000}) requestAnimationFrame(tick); else res(out);
      };
      requestAnimationFrame(tick);
    })`,
  });
  const s = r.result.result.value;
  const R = 6371008.8;
  const m = (a, b) => Math.hypot((b[1] - a[1]) * Math.cos((a[2] * Math.PI) / 180), b[2] - a[2]) * (Math.PI / 180) * R;
  let distinct = 0;
  let maxJump = 0;
  let maxTurn = 0;
  const frameDt = [];
  for (let i = 1; i < s.length; i++) {
    const d = m(s[i - 1], s[i]);
    if (d > 0.005) distinct++;
    const dt = (s[i][0] - s[i - 1][0]) / 1000;
    frameDt.push(dt);
    const expected = s[i][4] * dt;
    maxJump = Math.max(maxJump, d - expected);
    let db = Math.abs(s[i][3] - s[i - 1][3]) % 360;
    if (db > 180) db = 360 - db;
    maxTurn = Math.max(maxTurn, db / dt);
  }
  frameDt.sort((a, b) => a - b);
  const fps = s.length / seconds;
  console.log(`frames: ${s.length} in ${seconds} s (${fps.toFixed(0)} fps, median frame ${(frameDt[frameDt.length >> 1] * 1000).toFixed(0)} ms)`);
  console.log(`car marker moved on ${distinct} of ${s.length - 1} frames (${(distinct / seconds).toFixed(0)} position updates/s; 1 Hz GPS alone would be ~1/s)`);
  console.log(`largest jump beyond speed×dt in one frame: ${maxJump.toFixed(2)} m; fastest camera turn: ${maxTurn.toFixed(0)} °/s; speed ${(s[s.length - 1][4] * 2.237).toFixed(0)} mph`);
  ws.close();
} finally {
  chrome.kill('SIGKILL');
}

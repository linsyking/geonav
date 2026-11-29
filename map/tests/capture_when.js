// Open a page once in headless Chrome and screenshot it when a JS condition becomes true.
// usage: node tests/capture_when.js <url> <out.png> "<js condition>" [timeoutSec] [w] [h]
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [url, out, cond, timeout = '120', w = '960', h = '540'] = process.argv.slice(2);
const port = 9800 + Math.floor(Math.random() * 150);
const chrome = spawn('google-chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), 'cap-'))}`,
  '--no-first-run', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', `--window-size=${w},${h}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let t;
  for (let i = 0; i < 50 && !t; i++) { await sleep(200); try { t = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'); } catch { /* */ } }
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pend = new Map();
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Emulation.setDeviceMetricsOverride', { width: +w, height: +h, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  const t0 = Date.now();
  let ok = false;
  while (Date.now() - t0 < +timeout * 1000) {
    await sleep(300);
    const r = await send('Runtime.evaluate', { expression: `(() => { try { return !!(${cond}); } catch (e) { return false; } })()`, returnByValue: true });
    if (r.result?.result?.value === true) { ok = true; break; }
  }
  await sleep(700);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log(ok ? `condition met after ${((Date.now() - t0) / 1000).toFixed(0)} s → ${out}` : `timeout; captured anyway → ${out}`);
  ws.close();
} finally {
  chrome.kill('SIGKILL');
}

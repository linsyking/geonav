// Headless Chrome screenshots over the DevTools protocol, with console capture.
// usage: node tests/screenshot.js <url> <out.png> [width] [height] [extraWaitMs]
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [url, out, w = '1500', h = '950', extra = '1500'] = process.argv.slice(2);
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), 'lane-chrome-'));
const chrome = spawn('google-chrome', [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run',
  '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--hide-scrollbars', `--window-size=${w},${h}`, 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
try {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      target = list.find((t) => t.type === 'page');
    } catch { /* not up yet */ }
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      console.log(`[console.${msg.params.type}]`, msg.params.args.map((a) => a.value ?? a.description).join(' '));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      console.log('[exception]', d.exception?.description || d.text, d.url || '', d.lineNumber ?? '');
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      console.log('[log.error]', msg.params.entry.text, msg.params.entry.url || '');
    }
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: +w, height: +h, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) {
    await sleep(500);
    const r = await send('Runtime.evaluate', { expression: "document.body && document.body.getAttribute('data-ready')", returnByValue: true });
    ready = r.result?.result?.value === '1';
  }
  if (!ready) console.log('[warn] app did not report ready within 60 s');
  // wait for the map to settle (tiles) after any camera moves
  if (!process.env.NOIDLE) {
    await send('Runtime.evaluate', {
      expression: `new Promise((res) => { const m = window.app && window.app.map; if (!m) return res(0); if (m.loaded() && !m.isMoving()) setTimeout(res, 300); else m.once('idle', () => res(1)); setTimeout(res, 15000); })`,
      awaitPromise: true,
    });
  }
  await sleep(+extra);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('saved', out);
} finally {
  try { ws && ws.close(); } catch { /* ignore */ }
  chrome.kill('SIGKILL');
}

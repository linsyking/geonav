// Bridge from carplayd's live event stream (TCP 127.0.0.1:5290, "carplay-events" interface v1) to
// the navigation engine. carplayd (in the carplay project) relays every line behead prints:
//   <wall> hello carplay-events 1
//   <wall> status <state> <text>                 state: idle bluetooth wifi linked sensors stopping
//   <wall> location <lat> <lon> <acc_m> <alt_m> <speed_mps> <bearing_deg>   ('-' = missing)
//   <wall> speed <mps>        <wall> gyroscope <x> <y> <z>        ... (other sensors are ignored)
// A viewer that connects late first gets the latest line of each sensor, with its original stamp.
import net from 'node:net';
import { EventEmitter } from 'node:events';

const num = (s) => (s === undefined || s === '-' || s === '' ? null : Number(s));
const STALE_MS = 10000; // replayed "latest" lines older than this are not fed to the engine

export class CarplayBridge extends EventEmitter {
  constructor(engine, { host = '127.0.0.1', port = 5290, retryMs = 3000, log = () => {} } = {}) {
    super();
    Object.assign(this, { engine, host, port, retryMs, log });
    this.connected = false;
    this.protocol = null;
    this.state = 'disconnected';
    this.text = 'carplayd not running';
    this.fixes = 0;
    this.lastFix = null;
    this.buffer = '';
    this.stopped = false;
  }

  start() {
    this.stopped = false;
    this.connect();
    return this;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    if (this.sock) this.sock.destroy();
  }

  connect() {
    const sock = net.createConnection({ host: this.host, port: this.port });
    this.sock = sock;
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      this.connected = true;
      this.buffer = '';
      this.log(`carplay events: connected to ${this.host}:${this.port}`);
    });
    sock.on('data', (chunk) => {
      this.buffer += chunk;
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop();
      for (const line of lines) this.handle(line.trim());
    });
    const lost = () => {
      if (this.sock !== sock) return;
      const was = this.connected;
      this.connected = false;
      this.setStatus('disconnected', 'carplayd not running');
      if (was) this.log('carplay events: disconnected');
      if (!this.stopped) this.retry = setTimeout(() => this.connect(), this.retryMs);
    };
    sock.on('error', () => {});
    sock.on('close', lost);
  }

  setStatus(state, text) {
    if (state === this.state && text === this.text) return;
    this.state = state;
    this.text = text;
    this.emit('status', this.status());
  }

  handle(line) {
    if (!line) return;
    const parts = line.split(' ');
    const wall = Number(parts[0]);
    const kind = parts[1];
    const v = parts.slice(2);
    if (!Number.isFinite(wall) || !kind) return;
    const t = Math.round(wall * 1000);
    if (kind === 'hello') {
      this.protocol = `${v[0]} ${v[1]}`;
    } else if (kind === 'status') {
      this.setStatus(v[0], v.slice(1).join(' '));
    } else if (kind === 'location') {
      const lat = num(v[0]);
      const lon = num(v[1]);
      if (lat == null || lon == null || (lat === 0 && lon === 0)) return;
      const evt = { type: 'gps', t, lat, lon, accuracy: num(v[2]), altitude: num(v[3]), speed: num(v[4]), heading: num(v[5]), src: 'carplay' };
      this.lastFix = evt;
      if (Date.now() - t > STALE_MS) return; // a late viewer's replay of an old reading
      this.fixes++;
      this.engine.onGps(evt);
    } else if (kind === 'speed') {
      const speed = num(v[0]);
      if (speed != null && Date.now() - t <= STALE_MS) this.engine.onSpeed({ t, speed });
    }
  }

  status() {
    return {
      connected: this.connected, state: this.state, text: this.text, protocol: this.protocol, fixes: this.fixes,
      lastFixAge: this.lastFix ? Math.round((Date.now() - this.lastFix.t) / 1000) : null,
    };
  }
}

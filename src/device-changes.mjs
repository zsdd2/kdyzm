import { quietUntil } from './collection-schedule.mjs';
import { fail } from './security.mjs';

const HOUR = 3600000;

// One open, authenticated request per device. No heartbeats, held credentials, parcel data or arbitrary callback URLs.
export class DeviceChanges {
  #listeners = new Map();
  constructor({ now, devices, version }) {
    this.now = now;
    this.devices = devices;
    this.version = version;
  }
  subscribe(deviceId, version, response) {
    const now = this.now();
    if (!/^[a-f0-9]{64}$/.test(version)) fail(400, 'INVALID_CURSOR', '缺少有效同步版本');
    if (quietUntil(now)) {
      response.writeHead(204, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }
    const previous = this.#listeners.get(deviceId);
    if (!previous && this.#listeners.size >= 128) fail(429, 'PUSH_BUSY', '订阅繁忙，请稍后同步');
    previous?.response.end('{}');
    const listener = { response, version, hour: Math.floor(now / HOUR), expires: now + 6 * HOUR };
    this.#listeners.set(deviceId, listener);
    response.once('close', () => {
      if (this.#listeners.get(deviceId) === listener) this.#listeners.delete(deviceId);
    });
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    response.flushHeaders();
  }
  runDue() {
    const now = this.now(), hour = Math.floor(now / HOUR);
    let devices;
    for (const [id, listener] of this.#listeners) {
      if (quietUntil(now) || now >= listener.expires) {
        this.#finish(id, false);
        continue;
      }
      if (hour <= listener.hour) continue;
      listener.hour = hour;
      try {
        devices ??= new Map(this.devices().filter(device => !device.revokedAt).map(device => [device.id, device]));
        const device = devices.get(id);
        if (!device) this.#finish(id, false);
        else if (this.version(device) !== listener.version) this.#finish(id, true);
      } catch {
        // A projection failure must not crash the scheduler or announce a change.
        this.#finish(id, false);
      }
    }
  }
  #finish(id, changed) {
    const { response } = this.#listeners.get(id);
    this.#listeners.delete(id);
    response.end(changed ? '{"changed":true}' : '{}');
  }
  close() {
    for (const id of this.#listeners.keys()) this.#finish(id, false);
  }
}

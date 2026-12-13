import { parcelPhase, quietUntil } from './collection-schedule.mjs';
import { fail } from './security.mjs';

const HOUR = 3600000;

// One open, authenticated request per device. No heartbeats, held credentials, parcel data or arbitrary callback URLs.
export class DeviceChanges {
  #closed = false;
  #listeners = new Map();
  constructor({ now, devices, version, appVersion = async () => undefined, canRead = () => false }) {
    this.now = now;
    this.devices = devices;
    this.version = version;
    this.appVersion = appVersion;
    this.canRead = canRead;
  }
  get closed() { return this.#closed; }
  subscribe(deviceId, version, response, knownAppVersion = undefined) {
    if (this.#closed) return this.#stopping(response);
    if (!this.#writable(response)) return false;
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
    const listener = { response, version, knownAppVersion, hour: Math.floor(now / HOUR), expires: now + 6 * HOUR };
    this.#listeners.set(deviceId, listener);
    response.once('close', () => {
      if (this.#listeners.get(deviceId) === listener) this.#listeners.delete(deviceId);
    });
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    response.flushHeaders();
    return true;
  }
  async runDue() {
    const now = this.now(), hour = Math.floor(now / HOUR);
    let devices, appVersion, checkedAppVersion = false;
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
        else if (this.version(device, listener.version) !== listener.version) this.#finish(id, true);
        else if (listener.knownAppVersion) {
          if (!checkedAppVersion) {
            checkedAppVersion = true;
            try { appVersion = await this.appVersion(); } catch { appVersion = undefined; }
          }
          if (this.#listeners.get(id) !== listener || quietUntil(this.now())) continue;
          if (Number.isSafeInteger(appVersion) && appVersion > listener.knownAppVersion) {
            this.#finish(id, { appVersion });
          }
        }
      } catch {
        // A projection failure must not crash the scheduler or announce a change.
        this.#finish(id, false);
      }
    }
  }
  notifyImported(changes) {
    const now = this.now();
    if (this.#closed || quietUntil(now) || !this.#listeners.size || !Array.isArray(changes)) return 0;
    const immediate = changes.filter(change => this.#immediate(change));
    if (!immediate.length) return 0;
    const devices = new Map(this.devices().filter(device => !device.revokedAt).map(device => [device.id, device]));
    let notified = 0;
    for (const [id, listener] of this.#listeners) {
      const device = devices.get(id);
      if (!device) {
        this.#finish(id, false);
        continue;
      }
      if (immediate.some(({ order, after }) => order && this.canRead(device, order) && this.canRead(device, after))) {
        this.#finish(id, true);
        notified++;
      }
    }
    return notified;
  }
  #immediate(change) {
    const { before, after, order, beforeOrder } = change || {};
    if (!after) return false;
    const previous = before && parcelPhase(before, beforeOrder || order);
    const phase = parcelPhase(after, order);
    if (phase === 'closed') return false;
    if (phase !== previous && ['dispatch', 'arrived', 'missing_code', 'exception'].includes(phase)) return true;
    if (!before) return false;
    return before.arrivalAt !== after.arrivalAt
      || String(before.station || '') !== String(after.station || '')
      || String(before.pickupCode || '') !== String(after.pickupCode || '');
  }
  #writable(response) {
    return !response.destroyed && !response.writableEnded && !response.closed;
  }
  #stopping(response) {
    if (!this.#writable(response)) return false;
    if (response.headersSent) {
      response.end('{"reconnect":true}');
      return false;
    }
    response.writeHead(503, { 'Cache-Control': 'no-store' });
    response.end();
    return false;
  }
  #finish(id, result) {
    const listener = this.#listeners.get(id);
    if (!listener) return;
    this.#listeners.delete(id);
    if (!this.#writable(listener.response)) return;
    const body = result === true ? '{"changed":true}' : result?.appVersion
      ? JSON.stringify({ appVersion: result.appVersion }) : result?.reconnect ? '{"reconnect":true}' : '{}';
    listener.response.end(body);
  }
  close() {
    this.#closed = true;
    for (const [id, listener] of this.#listeners) {
      if (listener.response.headersSent) this.#finish(id, { reconnect: true });
      else {
        this.#listeners.delete(id);
        this.#stopping(listener.response);
      }
    }
  }
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createService } from '../src/service.mjs';
import { ShipmentDeltas } from '../src/shipment-delta.mjs';
import { DeviceChanges } from '../src/device-changes.mjs';
import { EventEmitter } from 'node:events';

const FIXED_NOW = Date.parse('2026-12-12T09:05:00+08:00');
const HOUR = 3600000;
const bytes = value => Buffer.byteLength(JSON.stringify(value));

async function fixture(t) {
  let now = FIXED_NOW;
  const service = createService({ encryptionKey: randomBytes(32).toString('hex'),
    adminToken: randomBytes(24).toString('hex'), scheduler: false, fixture: true, now: () => now });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const store = service.store;
  const account = store.saveAccount({ platform: 'jd', label: 'fixture', cookie: 'SYNTHETIC' }, undefined, true);
  const orders = Array.from({ length: 24 }, (_, i) => ({ platformOrderId: `test-${i}`, title: `测试商品${i}` }));
  const shipment = (order, i) => ({ platformOrderId: order.platformOrderId, waybillNo: `JD12345678${100 + i}`, status: 'transit',
    logisticsState: 'ok', logisticsCheckedAt: now, logisticsEvents: [{ time: FIXED_NOW - 1000, timePrecision: 'second', description: '已揽收' }] });
  const initial = { orders, shipments: orders.map(shipment) };
  store.importResult(account.id, initial);
  const device = store.redeem(store.createPairing({ accountIds: [account.id] }).code, 'device-a');
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const get = (path, headers) => fetch(origin + path, { headers: { Authorization: `Bearer ${device.token}`, ...headers } });
  const read = async (version = '', delta = true) => {
    const response = await get(`/v1/snapshot?view=compact&dataVersion=${version}`, delta ? { 'X-PickCode-Delta': '1' } : {});
    assert.equal(response.status, 200);
    return response.json();
  };
  const change = (index, description) => {
    const order = orders[index], parcel = shipment(order, index);
    parcel.logisticsEvents.unshift({ time: now, timePrecision: 'second', description });
    store.importResult(account.id, { orders: [order], shipments: [parcel] });
  };
  return { service, device, read, get, change, replay: () => store.importResult(account.id, initial), set: time => { now = time; } };
}

test('compact response sends only the changed waybill with its parent and history, with isolated baselines', async t => {
  const f = await fixture(t);
  const first = await f.read();
  assert.equal(first.shipments.length, 24);
  assert.ok(first.capabilities.includes('hourly_changes_v1'));
  const db = f.service.store.db;
  db.exec('CREATE TEMP TABLE writes (kind TEXT)');
  for (const name of ['shipments', 'orders', 'order_natural_keys']) {
    db.exec(`CREATE TEMP TRIGGER watch_${name} AFTER UPDATE ON ${name} BEGIN INSERT INTO writes VALUES ('${name}'); END`);
  }
  f.replay();
  assert.equal(db.prepare('SELECT count(*) AS n FROM writes').get().n, 0);
  f.set(FIXED_NOW + 60000);
  f.change(3, '快件已到达转运中心');
  const delta = await f.read(first.dataVersion), full = await f.read(first.dataVersion, false);
  assert.equal(full.shipments.length, 24);
  assert.equal(full.delta, undefined);
  assert.equal(full.dataVersion, delta.dataVersion);
  assert.deepEqual(delta.delta, { version: 1, base: first.dataVersion, orders: 1, shipments: 1 });
  assert.equal(delta.orders[0].platformOrderId, 'test-3');
  assert.equal(delta.shipments[0].orderId, delta.orders[0].id);
  assert.deepEqual(delta.shipments[0], full.shipments.find(row => row.id === delta.shipments[0].id));
  assert.equal(delta.shipments[0].logisticsDetails.logisticsEvents[0].description, '快件已到达转运中心');
  assert.ok(delta.shipmentIdentifiers.every(row => row.shipmentId === delta.shipments[0].id));
  assert.equal((await f.read(delta.dataVersion)).metadataOnly, true);
  assert.ok(bytes(delta) < bytes(full) / 3);
  t.diagnostic(`24 waybills, one changed: ${bytes(full)} -> ${bytes(delta)} bytes`);
  const cache = new ShipmentDeltas();
  assert.equal(cache.response('one', first.dataVersion, full).delta, undefined);
  cache.response('one', '', first);
  assert.equal(cache.response('two', first.dataVersion, full).delta, undefined);
  for (const change of [{ familyIds: ['other'] }, { shipmentAliases: [{}] }, { shipments: full.shipments.slice(1) }]) {
    assert.equal(cache.response('one', first.dataVersion, { ...full, ...change }).delta, undefined);
  }
});

test('device route coalesces changes, omits private data and suppresses revoked, night and invalid requests', async t => {
  const f = await fixture(t);
  const first = await f.read();
  const listen = version => f.get('/v1/device/changes', { 'X-PickCode-Version': version });
  assert.equal((await listen('bad')).status, 400);
  const pending = await listen(first.dataVersion);
  assert.equal(pending.status, 200);
  f.set(FIXED_NOW + HOUR);
  f.service.changes.runDue();
  f.change(1, '快件正在转运');
  f.change(2, '运输途中');
  f.service.changes.runDue();
  f.set(FIXED_NOW + 2 * HOUR);
  f.service.changes.runDue();
  assert.deepEqual(await pending.json(), { changed: true });
  const next = await f.read(first.dataVersion);
  assert.equal(next.shipments.length, 2);
  f.set(FIXED_NOW + 14 * HOUR);
  const overnight = await listen(next.dataVersion);
  f.change(1, '到达新站点');
  f.set(FIXED_NOW + 15 * HOUR);
  f.service.changes.runDue();
  assert.deepEqual(await overnight.json(), {});
  assert.equal((await listen(next.dataVersion)).status, 204);
  f.set(FIXED_NOW + 21 * HOUR);
  const revoked = await listen(next.dataVersion);
  f.service.store.revoke(f.device.deviceId || f.device.id);
  f.set(FIXED_NOW + 22 * HOUR);
  f.service.changes.runDue();
  assert.deepEqual(await revoked.json(), {});
});

test('no hourly scan without listeners; no response to unchanged checks; a closed request retires', () => {
  let now = FIXED_NOW, scans = 0;
  const version = 'a'.repeat(64);
  const changes = new DeviceChanges({ now: () => now, devices: () => [{ id: 'd' }], version: () => { scans++; return version; } });
  const res = Object.assign(new EventEmitter(), { writeHead() {}, flushHeaders() {}, end() { assert.fail('unexpected push'); } });
  changes.subscribe('d', version, res);
  changes.runDue();
  now += HOUR;
  changes.runDue();
  changes.runDue();
  assert.equal(scans, 1);
  res.emit('close');
  now += HOUR;
  changes.runDue();
  assert.equal(scans, 1);
});

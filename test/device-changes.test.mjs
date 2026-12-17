import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createService } from '../src/service.mjs';
import { ShipmentDeltas } from '../src/shipment-delta.mjs';
import { DeviceChanges } from '../src/device-changes.mjs';
import { EventEmitter } from 'node:events';

const FIXED_NOW = Date.parse('2026-12-12T09:05:00+08:00');
const HOUR = 3600000;
const bytes = value => Buffer.byteLength(JSON.stringify(value));

async function fixture(t, collector, directory) {
  let now = FIXED_NOW;
  const filename = directory ? join(directory, 'test.sqlite') : ':memory:';
  const service = createService({ filename, encryptionKey: randomBytes(32).toString('hex'),
    adminToken: randomBytes(24).toString('hex'), scheduler: false, fixture: true, now: () => now, collector });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await service.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const store = service.store;
  const account = store.saveAccount({ platform: 'jd', label: 'fixture', cookie: 'SYNTHETIC' }, undefined, true);
  const orders = Array.from({ length: 24 }, (_, i) => ({ platformOrderId: `test-${i}`, title: `测试商品${i}` }));
  const shipment = (order, i) => ({ platformOrderId: order.platformOrderId, waybillNo: `JD12345678${100 + i}`, status: 'transit',
    logisticsState: 'ok', logisticsCheckedAt: now, logisticsEvents: [{ time: FIXED_NOW - 1000, timePrecision: 'second', description: '已揽收' }] });
  const initial = { orders, shipments: orders.map(shipment) };
  store.importResult(account.id, initial);
  const device = store.redeem(store.createPairing({ accountIds: [account.id] }).code, 'device-a');
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const get = (path, headers, phone = device) => fetch(origin + path, { headers: { Authorization: `Bearer ${phone.token}`, ...headers } });
  const read = async (version = '', delta = true, phone) => {
    const response = await get(`/v1/snapshot?view=compact&dataVersion=${version}`, delta ? { 'X-PickCode-Delta': '1' } : {}, phone);
    assert.equal(response.status, 200);
    return response.json();
  };
  const change = (index, description) => {
    const order = orders[index], parcel = shipment(order, index);
    parcel.logisticsEvents.unshift({ time: now, timePrecision: 'second', description });
    store.importResult(account.id, { orders: [order], shipments: [parcel] });
  };
  return { service, device, account, initial, read, get, change, replay: () => store.importResult(account.id, initial), set: time => { now = time; } };
}

test('an unchanged phone bypasses projection but still checks scope, filtering, ETag and revocation', async t => {
  const f = await fixture(t), { store } = f.service;
  const projects = t.mock.method(store, 'projectRows');
  const entry = await f.read(), path = `/v1/snapshot?view=compact&dataVersion=${entry.dataVersion}`;
  const cached = await f.get(path), metadata = await cached.json();
  assert.equal(metadata.metadataOnly, true);
  assert.equal(metadata.capabilities.includes('shipment_delta_v1'), false);
  assert.equal((await f.get(path, { 'If-None-Match': cached.headers.get('etag') })).status, 304);
  assert.equal(projects.mock.callCount(), 1);
  assert.deepEqual(await (await f.get(`${path}&accountId=${f.account.id}`)).json(), metadata);
  assert.equal(projects.mock.callCount(), 2);
  assert.equal((await f.get(`${path}&accountId=missing`)).status, 403);
  store.updateDevice(f.device.deviceId, { accountIds: [] });
  const revokedScope = await f.read(entry.dataVersion);
  assert.deepEqual(revokedScope.shipments, []);
  assert.deepEqual(revokedScope.accounts, []);
  store.revoke(f.device.deviceId);
  assert.equal((await f.get(path)).status, 401);
});

test('alternating phones reuse their own metadata until a device changes scope', async t => {
  const f = await fixture(t), { store } = f.service;
  const other = store.saveAccount({ platform: 'jd', label: 'other', cookie: 'SYNTHETIC' }, undefined, true);
  const phone = store.redeem(store.createPairing([other.id]).code, 'device-b');
  const projects = t.mock.method(store, 'projectRows');
  const first = await f.read(), second = await f.read('', false, phone);
  for (let i = 0; i < 5; i++) {
    const a = await f.read(first.dataVersion), b = await f.read(second.dataVersion, false, phone);
    assert.deepEqual([a.metadataOnly, b.metadataOnly, a.accounts, b.accounts], [true, true, first.accounts, second.accounts]);
  }
  assert.equal(projects.mock.callCount(), 2);
  store.updateDevice(phone.deviceId, { accountIds: [f.account.id] });
  const switched = await f.read(second.dataVersion, false, phone);
  assert.deepEqual(switched.accounts, first.accounts);
  assert.deepEqual(switched.shipments, first.shipments);
});

test('one changed waybill reuses stable projections but order evidence and station rules invalidate them', async t => {
  const f = await fixture(t), { store } = f.service;
  const first = await f.read();
  const projected = t.mock.method(store, 'shipmentView');
  f.set(FIXED_NOW + 60000);
  f.change(3, '包裹已到达测试中转场');
  projected.mock.resetCalls();
  const changed = await f.read(first.dataVersion);
  assert.equal(changed.shipments.length, 1);
  assert.equal(projected.mock.callCount(), 1);
  const order = first.orders.find(row => row.platformOrderId === 'test-1');
  store.db.prepare("UPDATE orders SET data=json_set(data,'$.tradeStatus',?) WHERE id=?").run('已发货', order.id);
  const updated = await f.read(changed.dataVersion);
  assert.equal(updated.orders[0].id, order.id);
  assert.equal(updated.shipments[0].orderId, order.id);
  assert.equal(projected.mock.callCount(), 2);
  const station = { id: 'test-station', name: '合成驿站', aliases: [] };
  store.getStationRules = () => [station];
  const refreshed = await f.read();
  assert.equal(projected.mock.callCount(), 2 + first.shipments.length);
  const before = first.shipments.find(row => row.orderId === order.id);
  const current = refreshed.shipments.find(row => row.id === before.id);
  assert.notEqual(current.platformView.evidenceKey, updated.shipments[0].platformView.evidenceKey);
});

test('a committed change from a second SQLite connection invalidates a phone cursor', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pickcode-snapshot-'));
  const f = await fixture(t, undefined, directory);
  const first = await f.read();
  assert.equal((await f.read(first.dataVersion)).metadataOnly, true);
  const other = new DatabaseSync(join(directory, 'test.sqlite'));
  try {
    other.prepare("UPDATE orders SET data=json_set(data,'$.title',?) WHERE id=?").run('外部更新', first.orders[0].id);
  } finally {
    other.close();
  }
  const changed = await f.read(first.dataVersion);
  assert.equal(changed.serverRevision, first.serverRevision);
  assert.notEqual(changed.dataVersion, first.dataVersion);
  assert.equal(changed.orders[0].title, '外部更新');
});

test('a write without a revision bump and a future JD scan becoming valid both refresh the phone', async t => {
  const f = await fixture(t), { store } = f.service;
  const first = await f.read(), row = store.shipment(first.shipments[0].id);
  const later = FIXED_NOW + HOUR;
  row.logisticsEvents[0].time = later;
  store.db.prepare('UPDATE shipments SET data=? WHERE id=?').run(JSON.stringify(row), row.id);
  const pending = await f.read(first.dataVersion);
  assert.equal(pending.serverRevision, first.serverRevision);
  assert.equal(pending.shipments[0].shippedAt, 0);
  f.set(later);
  const collected = await f.read(pending.dataVersion);
  assert.equal(collected.shipments[0].shippedAt, later);
  f.set(FIXED_NOW);
  assert.equal((await f.read(collected.dataVersion)).shipments[0].shippedAt, 0);
});

test('an unchanged database still archives orders at Beijing midnight on day 31', async t => {
  const f = await fixture(t);
  const midnight = Date.parse('2026-12-12T00:00:00+08:00') + 31 * 24 * HOUR;
  f.set(midnight - 1);
  const entry = await f.read();
  assert.equal(entry.orders[0].archived, false);
  f.set(midnight);
  const archived = await f.read(entry.dataVersion);
  assert.ok(archived.orders.length);
  assert.ok(archived.orders.every(order => order.archived));
});

for (const streamed of [true, false]) {
  test(`dispatch status wakes an authorized subscriber with identical waybill evidence (streamed: ${streamed})`, async t => {
    const f = await fixture(t, async (_account, _cookie, { onProgress }) => {
      const orders = [{ ...f.initial.orders[0], orderStatus: '派送中' }];
      if (streamed) onProgress({ orders });
      return { orders, shipments: [f.initial.shipments[0]] };
    });
    const first = await f.read();
    const pending = await fetch(`http://127.0.0.1:${f.service.server.address().port}/v1/device/changes`, {
      headers: { Authorization: `Bearer ${f.device.token}`, 'X-PickCode-Version': first.dataVersion },
      signal: AbortSignal.timeout(3000)
    });
    await f.service.requestSync(f.account.id);
    assert.deepEqual(await pending.json(), { changed: true });
    const updated = await f.read();
    assert.equal(updated.orders.find(order => order.platformOrderId === 'test-0').orderStatus, '派送中');
    assert.equal(f.service.store.importResult(f.account.id, {
      orders: [{ ...f.initial.orders[0], orderStatus: '派送中' }], shipments: [f.initial.shipments[0]]
    }).changes.length, 0);
  });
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
  await f.service.changes.runDue();
  f.change(1, '快件正在转运');
  f.change(2, '运输途中');
  await f.service.changes.runDue();
  f.set(FIXED_NOW + 2 * HOUR);
  await f.service.changes.runDue();
  assert.deepEqual(await pending.json(), { changed: true });
  const next = await f.read(first.dataVersion);
  assert.equal(next.shipments.length, 2);
  f.set(FIXED_NOW + 14 * HOUR);
  const overnight = await listen(next.dataVersion);
  f.change(1, '到达新站点');
  f.set(FIXED_NOW + 15 * HOUR);
  await f.service.changes.runDue();
  assert.deepEqual(await overnight.json(), {});
  assert.equal((await listen(next.dataVersion)).status, 204);
  f.set(FIXED_NOW + 21 * HOUR);
  const revoked = await listen(next.dataVersion);
  f.service.store.revoke(f.device.deviceId || f.device.id);
  f.set(FIXED_NOW + 22 * HOUR);
  await f.service.changes.runDue();
  assert.deepEqual(await revoked.json(), {});
});

test('urgent sync changes reach the device even when station recognition fails', async t => {
  let now = FIXED_NOW;
  const order = { platformOrderId: 'immediate-order', title: '即时提醒测试' };
  const shipment = description => ({
    platformOrderId: order.platformOrderId, waybillNo: 'JD-IMMEDIATE-001', status: 'transit',
    logisticsState: 'ok', logisticsCheckedAt: now,
    logisticsEvents: [{ time: now, timePrecision: 'second', description }]
  });
  const service = createService({
    encryptionKey: randomBytes(32).toString('hex'),
    adminToken: randomBytes(24).toString('hex'),
    collector: async () => ({ orders: [order], shipments: [shipment('快递员正在为您派件')] }),
    fixture: true,
    now: () => now,
    scheduler: false
  });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const account = service.store.saveAccount({ platform: 'jd', label: 'fixture', cookie: 'SYNTHETIC' }, undefined, true);
  service.store.importResult(account.id, { orders: [order], shipments: [shipment('运输中')] });
  const device = service.store.redeem(service.store.createPairing([account.id]).code, 'fixture');
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const headers = { Authorization: `Bearer ${device.token}` };
  const read = () => fetch(`${origin}/v1/snapshot?view=compact`, { headers }).then(response => response.json());
  const first = await read();
  const waiting = await fetch(`${origin}/v1/device/changes`, {
    headers: { ...headers, 'X-PickCode-Version': first.dataVersion }, signal: AbortSignal.timeout(3000)
  });
  let recognitionAttempted = false;
  service.store.refreshStationRecognition = () => {
    recognitionAttempted = true;
    throw new Error('fixture: station recognition unavailable');
  };
  now++;
  await service.requestSync(account.id);
  assert.equal(recognitionAttempted, true);
  assert.deepEqual(await waiting.json(), { changed: true });
  const updated = await read();
  assert.notEqual(updated.dataVersion, first.dataVersion);
  assert.equal(updated.shipments[0].logisticsDetails.logisticsEvents[0].description, '快递员正在为您派件');
  service.store.updateAccount(account.id, { nextSyncAt: now + HOUR });
  const metadata = await fetch(`${origin}/v1/snapshot?view=compact&dataVersion=${updated.dataVersion}`, { headers }).then(r => r.json());
  assert.equal(metadata.metadataOnly, true);
  assert.equal(metadata.accounts[0].nextSyncAt, now + HOUR);
});

test('no hourly scan without listeners; no response to unchanged checks; a closed request retires', async () => {
  let now = FIXED_NOW, scans = 0;
  const version = 'a'.repeat(64);
  const changes = new DeviceChanges({ now: () => now, devices: () => [{ id: 'd' }], version: () => { scans++; return version; } });
  const res = Object.assign(new EventEmitter(), { writeHead() {}, flushHeaders() {}, end() { assert.fail('unexpected push'); } });
  changes.subscribe('d', version, res);
  await changes.runDue();
  now += HOUR;
  await changes.runDue();
  await changes.runDue();
  assert.equal(scans, 1);
  res.emit('close');
  now += HOUR;
  await changes.runDue();
  assert.equal(scans, 1);
});

test('immediate parcel changes notify only authorized listeners and leave ordinary updates batched', () => {
  let now = FIXED_NOW, scans = 0;
  const version = 'a'.repeat(64);
  const devices = [
    { id: 'allowed', accountIds: ['account-a'], familyIds: [] },
    { id: 'other', accountIds: ['account-b'], familyIds: [] }
  ];
  const changes = new DeviceChanges({
    now: () => now,
    devices: () => devices,
    version: () => { scans++; return version; },
    canRead: (device, record) => device.accountIds.includes(record?.accountId)
  });
  const response = () => Object.assign(new EventEmitter(), {
    headersSent: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    end(body = '') { this.body = body; this.writableEnded = true; }
  });
  const allowed = response(), other = response();
  changes.subscribe('allowed', version, allowed);
  changes.subscribe('other', version, other);
  const transit = { accountId: 'account-a', status: 'transit', logisticsState: 'ok', logisticsEvents: [{ description: '运输中' }] };
  const order = { accountId: 'account-a' };
  assert.equal(changes.notifyImported([{ before: transit, after: { ...transit, updatedAt: now + 1 }, order }]), 0);
  assert.equal(allowed.body, undefined);
  assert.equal(other.body, undefined);
  const dispatched = { ...transit, logisticsEvents: [{ description: '快递员正在为您派件' }] };
  assert.equal(changes.notifyImported([{ before: transit, after: { ...dispatched, accountId: 'account-b' }, order }]), 0);
  assert.equal(changes.notifyImported([{ before: transit, after: { ...dispatched, picked: true, station: '甲站' }, order }]), 0);
  assert.equal(changes.notifyImported([{ before: transit, after: dispatched, order }]), 1);
  assert.equal(allowed.body, '{"changed":true}');
  assert.equal(other.body, undefined);
  assert.equal(scans, 0);
  const code = response();
  changes.subscribe('allowed', version, code);
  assert.equal(changes.notifyImported([{
    before: { ...transit, status: 'arrived', pickupCode: 'A-01', station: '甲站' },
    after: { ...transit, status: 'arrived', pickupCode: 'B-02', station: '乙站' },
    order
  }]), 1);
  assert.equal(code.body, '{"changed":true}');
  for (const after of [
    { ...transit, status: 'arrived', pickupCode: 'A-01' },
    { ...transit, platformView: { deliveryMode: 'doorstep' } },
    { ...transit, status: 'returning' }
  ]) {
    const critical = response();
    changes.subscribe('allowed', version, critical);
    assert.equal(changes.notifyImported([{ before: transit, after, order }]), 1);
    assert.equal(critical.body, '{"changed":true}');
  }
  const quiet = response();
  changes.subscribe('other', version, quiet);
  now += 15 * HOUR;
  assert.equal(changes.notifyImported([{ before: transit, after: dispatched, order }]), 0);
  assert.equal(quiet.body, undefined);
});

test('close signals compatible reconnects, rejects late subscriptions and never revives closed responses', () => {
  const version = 'a'.repeat(64);
  const changes = new DeviceChanges({ now: () => FIXED_NOW, devices: () => [], version: () => version });
  const response = Object.assign(new EventEmitter(), {
    headersSent: false,
    writeHead(status) { this.headersSent = true; this.status = status; },
    flushHeaders() {},
    end(body = '') { this.body = body; this.writableEnded = true; }
  });
  assert.equal(changes.subscribe('d', version, response, 317), true);
  changes.close();
  assert.equal(response.status, 200);
  assert.equal(response.body, '{"reconnect":true}');
  const late = Object.assign(new EventEmitter(), {
    writeHead(status) { this.status = status; },
    end(body = '') { this.body = body; this.writableEnded = true; }
  });
  assert.equal(changes.subscribe('late', version, late, 317), false);
  assert.equal(late.status, 503);
  assert.equal(late.body, '');
  const destroyed = Object.assign(new EventEmitter(), { destroyed: true, writeHead() { assert.fail('write'); } });
  assert.equal(changes.subscribe('destroyed', version, destroyed, 317), false);
});

test('existing compatible subscription wakes on a later valid bundled app version at its hourly check', async () => {
  let now = FIXED_NOW, available = 317;
  const version = 'a'.repeat(64);
  const changes = new DeviceChanges({
    now: () => now,
    devices: () => [{ id: 'd' }],
    version: () => version,
    appVersion: async () => available
  });
  const response = Object.assign(new EventEmitter(), {
    headersSent: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    end(body = '') { this.body = body; this.writableEnded = true; }
  });
  changes.subscribe('d', version, response, 317);
  available = 318;
  now += HOUR;
  await changes.runDue();
  assert.equal(response.body, '{"appVersion":318}');
});

test('an app version check cannot wake a replacement subscription or a now-quiet listener', async () => {
  let now = FIXED_NOW, release;
  const gate = new Promise(resolve => { release = resolve; });
  const version = 'a'.repeat(64);
  const changes = new DeviceChanges({
    now: () => now,
    devices: () => [{ id: 'd' }],
    version: () => version,
    appVersion: () => gate
  });
  const response = () => Object.assign(new EventEmitter(), {
    headersSent: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    end(body = '') { this.body = body; this.writableEnded = true; }
  });
  const first = response();
  changes.subscribe('d', version, first, 317);
  now += HOUR;
  const checking = changes.runDue();
  await new Promise(resolve => setImmediate(resolve));
  const replacement = response();
  changes.subscribe('d', version, replacement, 317);
  release(318);
  await checking;
  assert.equal(first.body, '{}');
  assert.equal(replacement.body, undefined);
  let quietRelease;
  const quietGate = new Promise(resolve => { quietRelease = resolve; });
  const quietChanges = new DeviceChanges({
    now: () => now,
    devices: () => [{ id: 'quiet' }],
    version: () => version,
    appVersion: () => quietGate
  });
  const quiet = response();
  quietChanges.subscribe('quiet', version, quiet, 317);
  now += HOUR;
  const quietChecking = quietChanges.runDue();
  await new Promise(resolve => setImmediate(resolve));
  now += 15 * HOUR;
  quietRelease(318);
  await quietChecking;
  assert.equal(quiet.body, undefined);
});

test('a service closing while app version verification waits cannot register a stale subscription', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const appUpdateHandler = Object.assign(async () => false, {
    versionCode: () => ++calls === 1 ? Promise.resolve(undefined) : gate
  });
  const service = createService({
    encryptionKey: randomBytes(32).toString('hex'),
    adminToken: randomBytes(24).toString('hex'),
    appUpdateHandler,
    fixture: true,
    now: () => FIXED_NOW,
    scheduler: false
  });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const account = service.store.saveAccount({
    platform: 'jd', label: 'fixture', cookie: 'SYNTHETIC'
  }, undefined, true);
  const device = service.store.redeem(service.store.createPairing({
    accountIds: [account.id]
  }).code, 'device-a');
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const snapshot = await fetch(`${origin}/v1/snapshot?view=compact`, {
    headers: { Authorization: `Bearer ${device.token}` }
  });
  const cursor = (await snapshot.json()).dataVersion;
  const pending = fetch(`${origin}/v1/device/changes`, {
    headers: {
      Authorization: `Bearer ${device.token}`,
      'X-PickCode-Version': cursor,
      'X-PickCode-App-Version': '317'
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  service.changes.close();
  release(318);
  assert.equal((await pending).status, 503);
});

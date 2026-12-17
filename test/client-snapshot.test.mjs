import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { Store } from '../src/store.mjs';
import { clientSnapshot, createSnapshotReader, shipmentDetails } from '../src/client-snapshot.mjs';
import { createService } from '../src/service.mjs';

const NOW = Date.parse('2026-11-13T12:00:00+08:00');
const event = (time, description = '运输中') => ({ time, timePrecision: 'second', description });

function snapshotFixture() {
  return {
    schemaVersion: 1,
    serverVersion: '3.1.53',
    serverRevision: 7,
    familyIds: [],
    legacyAccountIds: ['account-a'],
    accounts: [{ id: 'account-a', familyId: '', label: 'fixture' }],
    orders: [{ id: 'order-a', accountId: 'account-a', updatedAt: NOW, dateCheckedAt: NOW }],
    shipments: [{ id: 'shipment-a', accountId: 'account-a', orderId: 'order-a', status: 'transit',
      logisticsState: 'ok', logisticsCheckedAt: NOW, logisticsDetailCheckedAt: NOW, logisticsUpdatedAt: NOW,
      updatedAt: NOW, logisticsEvents: [event(NOW - 1000)] }],
    shipmentIdentifiers: [{ shipmentId: 'shipment-a', waybillNo: 'SYNTHETIC' }],
    shipmentAliases: [],
    hiddenIds: [],
    deletedIds: [],
    events: [{ id: 'arrival-a', shipmentId: 'shipment-a', arrivedAt: 0 }],
    serverLogisticsRules: [{ id: 'private-rule', keywords: ['fixture'] }],
  };
}

test('compact snapshots retain entities on first read and omit them on an unchanged metadata read', () => {
  const first = clientSnapshot(snapshotFixture());
  assert.equal(first.metadataOnly, false);
  assert.equal(first.projectionVersion, 2);
  assert.equal(first.serverLogisticsRules.length, 0);
  assert.equal(first.shipments[0].logisticsEvents.length, 0);
  assert.equal(first.shipments[0].logisticsEventCount, 1);
  assert.equal(first.shipments[0].detailsAvailable, true);

  const second = clientSnapshot({ ...snapshotFixture(), serverRevision: 8 }, first.dataVersion);
  assert.equal(second.metadataOnly, true);
  for (const key of ['orders', 'shipments', 'shipmentIdentifiers', 'shipmentAliases', 'hiddenIds', 'deletedIds', 'events']) {
    assert.equal(Object.hasOwn(second, key), false, key);
  }
  assert.equal(second.serverRevision, 8);
});

test('compact dataVersion ignores collection timestamps but changes for evidence and permission changes', () => {
  const first = clientSnapshot(snapshotFixture());
  const recollected = snapshotFixture();
  recollected.serverRevision = 99;
  recollected.orders[0].updatedAt += 1000;
  recollected.orders[0].dateCheckedAt += 1000;
  Object.assign(recollected.shipments[0], {
    logisticsCheckedAt: NOW + 1000, logisticsDetailCheckedAt: NOW + 1000,
    logisticsUpdatedAt: NOW + 1000, updatedAt: NOW + 1000
  });
  const timestampsOnly = clientSnapshot(recollected, first.dataVersion);
  assert.equal(timestampsOnly.metadataOnly, true);
  assert.equal(timestampsOnly.dataVersion, first.dataVersion);

  const evidenceChanged = snapshotFixture();
  evidenceChanged.shipments[0].status = 'arrived';
  const changed = clientSnapshot(evidenceChanged, first.dataVersion);
  assert.equal(changed.metadataOnly, false);
  assert.notEqual(changed.dataVersion, first.dataVersion);
  assert.ok(changed.shipments);

  const permissionChanged = snapshotFixture();
  permissionChanged.legacyAccountIds = ['account-b'];
  const permission = clientSnapshot(permissionChanged, first.dataVersion);
  assert.equal(permission.metadataOnly, false);
  assert.notEqual(permission.dataVersion, first.dataVersion);
});

test('compact snapshots reject malformed cursors before reading entities', () => {
  assert.throws(() => clientSnapshot(snapshotFixture(), 'bad-cursor'), error => error.code === 'INVALID_CURSOR' && error.status === 400);
});

test('scheduled snapshot preloads saved histories and a subsequent update replaces the local card without a detail request', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { store, account } = detailFixture(t, [event(NOW - 2000, '合成轨迹一')]);
  await import(new URL(existsSync(new URL('../../core/load-core.mjs', import.meta.url))
    ? '../../core/load-core.mjs' : '../app-source/pickcode/core/load-core.mjs', import.meta.url));
  let state = '';
  const call = (action, payload = {}) => {
    const response = JSON.parse(globalThis.PickCodeCore.dispatch(state, JSON.stringify({ action, payload })));
    state = JSON.stringify(response.state); return response.result;
  };
  const savedSnapshot = () => ({ ...store.snapshot([account.id]), serverLogisticsRulesVersion: 0 });
  const first = clientSnapshot(savedSnapshot());
  assert.equal(first.shipments[0].logisticsDetails.logisticsEvents.length, 1);
  call('syncMeta', { bound: true, baseUrl: 'https://fixture.example', deviceId: 'fixture', accounts: first.accounts });
  let result = call('syncImport', { snapshot: first, importVersion: 329 });
  let ship = result.packages[0].shipments[0];
  assert.equal(ship.detailState, 'loaded');
  assert.equal(ship.logisticsEvents[0].description, '合成轨迹一');
  store.importResult(account.id, { orders: [], shipments: [{ platformOrderId: 'order-a', platformPackageKey: 'package-a',
    waybillNo: 'SYNTHETIC-A', status: 'transit', logisticsState: 'ok', logisticsCheckedAt: NOW,
    logisticsEvents: [event(NOW - 1000, '合成轨迹二'), event(NOW - 2000, '合成轨迹一')] }] });
  const second = clientSnapshot(savedSnapshot(), first.dataVersion);
  assert.equal(second.metadataOnly, false);
  result = call('syncImport', { snapshot: second, importVersion: 329 });
  ship = result.packages[0].shipments[0];
  assert.equal(ship.detailState, 'loaded'); assert.equal(ship.logisticsEvents.length, 2);
  assert.equal(ship.logisticsEvents[0].description, '合成轨迹二');
  assert.equal(call('snapshot').packages[0].shipments[0].logisticsEvents.length, 2);
  assert.equal(clientSnapshot(savedSnapshot(), second.dataVersion).metadataOnly, true);
  assert.deepEqual(result.operations, []);
});

test('inline histories stay within a global budget and prioritize unreceived parcels', () => {
  const input = snapshotFixture();
  input.shipments = Array.from({ length: 80 }, (_, i) => ({ ...input.shipments[0], id: 'ship-' + i,
    picked: i < 60, platformView: { evidenceKey: 'e-' + i },
    logisticsEvents: Array.from({ length: 100 }, (_, j) => event(NOW - j * 1000, '合成物流节点'.repeat(20))) }));
  const result = clientSnapshot(input);
  const bundled = result.shipments.filter(s => s.logisticsDetails);
  assert.ok(bundled.length > 0 && bundled.length < input.shipments.length);
  assert.ok(bundled.every(s => !s.picked));
  assert.ok(bundled.reduce((size, s) => size + Buffer.byteLength(JSON.stringify(s.logisticsDetails)), 0) <= 512 * 1024);
  assert.ok(result.shipments.filter(s => !s.logisticsDetails).every(s => s.detailsAvailable));
});

test('compact cards near the Android cap preload active parcels first and keep older histories available on demand', () => {
  const input = snapshotFixture();
  input.shipments = Array.from({ length: 1400 }, (_, i) => ({ ...input.shipments[0], id: `parcel-${i}`, picked: i < 1300,
    platformView: { evidenceKey: 'e'.repeat(64) }, logisticsEvents: [event(NOW - i * 1000)] }));
  input.orders[0].title = '样'.repeat(Math.floor((3780000 - Buffer.byteLength(JSON.stringify(input))) / 3));
  const compact = clientSnapshot(input);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 4000000);
  assert.equal(compact.shipments.length, 1400);
  assert.ok(compact.shipments.slice(-100).every(row => row.logisticsDetails?.logisticsEvents.length === 1));
  assert.ok(compact.shipments.some(row => row.picked && !row.logisticsDetails && row.detailsAvailable));
  assert.ok(input.shipments.every(row => row.logisticsEvents.length === 1));
});

test('an omitted timeline remains eligible for fallback instead of being cached as zero nodes', () => {
  const input = snapshotFixture();
  Object.assign(input.shipments[0], { platformView: { evidenceKey: 'e-budget' }, logisticsEvents: [], logisticsEventCount: 12, detailsAvailable: true });
  const row = clientSnapshot(input).shipments[0];
  assert.equal(row.logisticsDetails, undefined);
  assert.equal(row.detailsAvailable, true);
  assert.equal(row.logisticsEventCount, 12);
});

function detailFixture(t, events, platform = 'pdd') {
  const store = new Store({ key: randomBytes(32), now: () => NOW });
  t.after(() => store.close());
  const account = store.saveAccount({ platform, label: 'fixture', cookie: 'SYNTHETIC' }, 'account-a', true);
  store.importResult(account.id, {
    orders: [{ platformOrderId: 'order-a', orderDate: NOW - 86400000 }],
    shipments: [{ platformOrderId: 'order-a', platformPackageKey: 'package-a', waybillNo: 'SYNTHETIC-A',
      status: 'transit', logisticsState: 'ok', logisticsCheckedAt: NOW, logisticsEvents: events }]
  });
  const device = { accountIds: [account.id], legacyAccountIds: [account.id], familyIds: [] };
  const shipment = store.snapshot([account.id]).shipments[0];
  return { store, account, device, shipment };
}

test('metadata reuse drops the least recently read phone and always refreshes transient fields', t => {
  const { store, device } = detailFixture(t, []);
  const phones = Array.from({ length: 17 }, (_, i) => ({ ...device, id: `phone-${i}` }));
  let state = 'pending';
  const read = createSnapshotReader(store, current => ({ syncJobs: [{ deviceId: current.id, state }] }));
  const projects = t.mock.method(store, 'projectRows');
  const first = read(phones[0], [], true);
  const version = first.dataVersion;
  first.accounts[0].label = 'changed by caller';
  for (const phone of phones.slice(1, 16)) read(phone, [], true);
  state = 'running';
  const fresh = read(phones[0], [], true, version);
  assert.equal(fresh.accounts[0].label, 'fixture');
  assert.deepEqual(fresh.syncJobs, [{ deviceId: phones[0].id, state }]);
  assert.equal(projects.mock.callCount(), 16);
  read(phones[16], [], true);
  assert.equal(read(phones[0], [], true, version).metadataOnly, true);
  assert.equal(projects.mock.callCount(), 17);
  assert.equal(read(phones[1], [], true, version).metadataOnly, true);
  assert.equal(projects.mock.callCount(), 18);
  const narrowed = read({ ...phones[0], accountIds: [], legacyAccountIds: [] }, [], true, version);
  assert.equal(narrowed.metadataOnly, false);
  assert.deepEqual(narrowed.accounts, []);
  assert.deepEqual(narrowed.shipments, []);
});

test('large orders stay outside the metadata budget and oversized metadata falls back to a fresh read', t => {
  const { store, device } = detailFixture(t, []);
  const large = '大'.repeat(45000);
  store.db.prepare("UPDATE orders SET data=json_set(data,'$.title',?)").run(large);
  const read = createSnapshotReader(store, () => ({}));
  const projects = t.mock.method(store, 'projectRows');
  const first = read(device, [], true);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) > 128 * 1024);
  const metadata = read(device, [], true, first.dataVersion);
  assert.equal(metadata.orders, undefined);
  assert.equal(projects.mock.callCount(), 1);
  const snapshot = store.snapshot.bind(store);
  store.snapshot = (...args) => ({ ...snapshot(...args), syncWarnings: [{ message: large }] });
  const big = read(device, [], true);
  assert.deepEqual(read(device, [], true, big.dataVersion).syncWarnings, big.syncWarnings);
  assert.equal(projects.mock.callCount(), 3);
});

function pddCabinetSnapshot(t, { legacy = false, station = '合成驿站', history = {}, siblings = [] } = {}) {
  const { store, account, shipment } = detailFixture(t, [event(NOW - 1000, '待取件')]);
  const cabinet = { pickupCode: '3号柜246810', status: 'arrived', station, stationSource: 'locker',
    arrivalAt: NOW - 1000, arrivalAtSource: 'locker_arrival', arrivalAtPrecision: 'second' };
  if (legacy) {
    const raw = store.shipment(shipment.id);
    store.db.prepare('UPDATE shipments SET data=? WHERE id=?').run(JSON.stringify({ ...raw, ...cabinet, logisticsEvents: [], ...history }), shipment.id);
  } else {
    store.importResult(account.id, { orders: [], shipments: [{ platformOrderId: 'order-a',
      platformPackageKey: 'package-a', waybillNo: 'SYNTHETIC-A', logisticsCheckedAt: NOW, ...cabinet }] });
  }
  if (siblings.length) store.importResult(account.id, { orders: [], shipments: siblings });
  return clientSnapshot({ ...store.snapshot([account.id], undefined, 0, false), serverLogisticsRulesVersion: 0 });
}

async function importCabinetSnapshot(compact) {
  await import(new URL(existsSync(new URL('../../core/load-core.mjs', import.meta.url))
    ? '../../core/load-core.mjs' : '../app-source/pickcode/core/load-core.mjs', import.meta.url));
  let state = '';
  const dispatch = (action, payload) => {
    const result = JSON.parse(globalThis.PickCodeCore.dispatch(state, JSON.stringify({ action, payload })));
    state = JSON.stringify(result.state);
    return result.result;
  };
  dispatch('syncMeta', { bound: true, baseUrl: 'https://fixture.example', deviceId: 'fixture', accounts: compact.accounts });
  return dispatch('syncImport', { snapshot: compact, syncedAt: NOW });
}

for (const legacy of [false, true]) test(`PDD ${legacy ? 'stored legacy' : 'new'} cabinet-prefixed code reaches the App as a pickup card`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const compact = pddCabinetSnapshot(t, { legacy });
  const shipment = compact.shipments[0];
  assert.equal(shipment.pickupCode, '246810');
  assert.match(shipment.station, /3号柜/);
  assert.match(shipment.platformView.station.rawName, /3号柜/);
  const view = await importCabinetSnapshot(compact);
  assert.equal(view.packages[0].shipments[0].displayPickupCode, '246810');
  assert.ok(view.codes.some(item => item.code === '246810'), 'the App creates a pickup card');
});

for (const [status, arrivalAt] of [['signed', NOW - 1000], ['signed', 0], ['arrived', 0]]) {
  test(`PDD picked ${status} with arrival ${!!arrivalAt} keeps its cabinet code in history`, async t => {
    const compact = pddCabinetSnapshot(t, { legacy: true, station: '合成驿站 3号柜', history: {
      status, picked: true, pickupCompletion: { version: 1, manualOverride: 'picked', autoPicked: false }, arrivalAt,
      arrivalAtSource: arrivalAt ? 'locker_arrival' : 'unknown',
    } });
    const saved = compact.shipments[0];
    assert.equal(saved.pickupCode, '246810');
    assert.equal(saved.platformView.station.subLocation, '3号柜');
    assert.equal(saved.platformView.arrivalAt, arrivalAt);
    const view = await importCabinetSnapshot(compact);
    const history = view.packages[0].shipments[0];
    assert.equal(history.picked, true);
    assert.equal(history.pickupCode, '246810');
    assert.equal(history.stationSubLocation, '3号柜');
    assert.equal(view.codes.filter(code => !code.picked).length, 0);
  });
}

test('PDD history keeps unresolved cabinets, and pending parcels still need dated arrival', t => {
  const missing = { arrivalAt: 0, arrivalAtSource: 'unknown' };
  const complete = { picked: true, pickupCompletion: { version: 1, manualOverride: 'picked', autoPicked: false } };
  for (const options of [
    { station: '合成驿站 5号柜', history: { ...complete, ...missing, status: 'signed' } },
    { history: { ...missing, status: 'arrived' } },
    { history: { ...missing, status: 'signed', picked: true, pickupCompletion: { version: 1, manualOverride: 'pending', autoPicked: false } } },
    { history: { ...complete, ...missing, status: 'returned' } },
  ]) {
    const { shipments: [s] } = pddCabinetSnapshot(t, { ...options, legacy: true });
    assert.equal(s.pickupCode, '3号柜246810');
    assert.doesNotMatch(s.platformView.station.subLocation, /3号柜/);
  }
});

test('PDD completed mixed code alone supplies a historical code without changing station identity or delivery mode', async t => {
  const compact = pddCabinetSnapshot(t, { legacy: true, history: {
    status: 'signed', picked: true, pickupCompletion: { version: 1, autoPicked: true, manualOverride: '', completedAt: NOW },
  } });
  const s = compact.shipments[0];
  assert.equal(s.pickupCode, '246810');
  assert.equal(s.station, '合成驿站');
  assert.equal(s.platformView.station.rawName, '合成驿站');
  assert.equal(s.platformView.station.subLocation, '');
  assert.equal(s.platformView.deliveryMode, 'station');
  const view = await importCabinetSnapshot(compact);
  assert.equal(view.packages[0].shipments[0].pickupCode, '246810');
  assert.equal(view.codes.filter(code => !code.picked).length, 0);
});

test('PDD historical code stays on its own waybill alongside an active split parcel', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const compact = pddCabinetSnapshot(t, { legacy: true,
    history: { picked: true, status: 'signed', pickupCompletion: { version: 1, manualOverride: 'picked', autoPicked: false } },
    siblings: [{ platformOrderId: 'order-a', platformPackageKey: 'package-b', waybillNo: 'SYNTHETIC-B',
      status: 'arrived', station: '合成驿站 5号柜', stationSource: 'locker', pickupCode: '5号柜135790',
      arrivalAt: NOW - 500, arrivalAtSource: 'locker_arrival', arrivalAtPrecision: 'second', logisticsCheckedAt: NOW }] });
  const view = await importCabinetSnapshot(compact);
  const ships = view.packages[0].shipments;
  const historical = ships.find(s => s.waybillNo === 'SYNTHETIC-A');
  const active = ships.find(s => s.waybillNo === 'SYNTHETIC-B');
  assert.equal(historical.picked, true);
  assert.equal(historical.pickupCode, '246810');
  assert.equal(historical.stationSubLocation, '');
  assert.equal(active.pickupCode, '135790');
  assert.equal(active.stationSubLocation, '5号柜');
  assert.deepEqual(view.codes.filter(c => !c.picked).map(c => c.code), ['135790']);
});

test('PDD cabinet-prefixed code stays unresolved when the explicit station names another cabinet', t => {
  const { shipments: [shipment] } = pddCabinetSnapshot(t, { legacy: true, station: '合成驿站 5号柜' });
  assert.notEqual(shipment.pickupCode, '246810');
  assert.match(shipment.station, /5号柜/);
  assert.doesNotMatch(shipment.station, /3号柜/);
  assert.match(shipment.platformView.station.rawName, /5号柜/);
});

test('compact cards count saved scans before any response trimming and never preload a partial history', t => {
  const events = Array.from({ length: 60 }, (_, i) => event(NOW - i * 1000, `中转${i}${'运'.repeat(500)}`));
  const { store, device, shipment } = detailFixture(t, events);
  const base = store.snapshot(device);
  base.shipments[0].logisticsEvents = [];
  const padding = 'x'.repeat(3800000 - Buffer.byteLength(JSON.stringify(base)) - 24);
  const read = createSnapshotReader(store, () => ({ padding }));
  const compact = read(device, [], true);
  const row = compact.shipments[0];
  assert.equal(row.logisticsEventCount, events.length);
  assert.equal(row.detailsAvailable, true);
  assert.equal(row.logisticsDetails, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 4000000);
  assert.equal(shipmentDetails(store, device, shipment.id).logisticsEvents.length, events.length);
  const full = read(device, [], false);
  assert.equal(full.shipments[0].logisticsTruncated, true);
  assert.equal(full.shipments[0].logisticsEvents.length, 0);
});

test('merging complementary Taobao status fields keeps the same evidence key on cards and details', t => {
  const { store, device, shipment } = detailFixture(t, [], 'taobao');
  const raw = store.shipment(shipment.id);
  const scan = { ...event(NOW - 1000), timeText: '2026-11-13 11:59:59', location: '合成站', provider: 'taobao' };
  raw.logisticsEvents = [{ ...scan, providerStatusTag: '运输中' }, { ...scan, providerStatus: 'doing' }];
  store.db.prepare('UPDATE shipments SET data=? WHERE id=?').run(JSON.stringify(raw), raw.id);
  const card = store.snapshot(device).shipments[0], detail = shipmentDetails(store, device, shipment.id);
  assert.equal(card.logisticsEvents.length, 1);
  assert.equal(card.logisticsEvents[0].providerStatus, 'doing');
  assert.equal(card.logisticsEvents[0].providerStatusTag, '运输中');
  assert.deepEqual(detail.logisticsEvents, card.logisticsEvents);
  assert.equal(detail.evidenceKey, card.platformView.evidenceKey);
});

test('shipment details resolve aliases, enforce scope, and use the same evidence key as the snapshot', t => {
  const f = detailFixture(t, [event(NOW - 1000, '已到达合成驿站')]);
  const detail = shipmentDetails(f.store, f.device, f.shipment.id);
  assert.equal(detail.shipmentId, f.shipment.id);
  assert.equal(detail.evidenceKey, f.shipment.platformView.evidenceKey);
  assert.equal(detail.logisticsEvents.length, 1);
  assert.equal(detail.logisticsEvents[0].description, '已到达合成驿站');
  assert.equal(detail.logisticsEvents[0].time, NOW - 1000);

  const old = f.store.importResult(f.account.id, {
    orders: [{ platformOrderId: 'order-a' }],
    shipments: [{ platformOrderId: 'order-a', platformPackageKey: 'package-old', waybillNo: 'SYNTHETIC-OLD',
      status: 'transit', logisticsState: 'ok', logisticsCheckedAt: NOW, logisticsEvents: [event(NOW - 2000)] }]
  });
  assert.equal(old.evidenceChanged, true);
  const oldId = f.store.snapshot([f.account.id]).shipments.find(s => s.waybillNo === 'SYNTHETIC-OLD').id;
  f.store.saveShipmentAlias(oldId, f.shipment.id, { reason: 'same parcel', evidence: 'SYNTHETIC' });
  const aliased = shipmentDetails(f.store, f.device, oldId);
  assert.equal(aliased.shipmentId, f.shipment.id);
  assert.equal(aliased.evidenceKey, detail.evidenceKey);

  const outsider = { accountIds: ['other-account'], legacyAccountIds: ['other-account'], familyIds: [] };
  assert.throws(() => shipmentDetails(f.store, outsider, f.shipment.id), error => error.code === 'SCOPE_FORBIDDEN' && error.status === 403);
});

test('shipment details enforce the 1.8 MB history budget and report truncation', t => {
  const events = Array.from({ length: 20000 }, (_, index) => event(NOW - index * 1000, `${index}-${'轨迹'.repeat(80)}`));
  const f = detailFixture(t, events);
  const detail = shipmentDetails(f.store, f.device, f.shipment.id);
  assert.ok(Buffer.byteLength(JSON.stringify(detail), 'utf8') <= 1800000);
  assert.equal(detail.logisticsTruncated, true);
  assert.ok(detail.logisticsEvents.length < events.length);
});

test('compact snapshot route bundles saved logistics history before the card is opened', async t => {
  const service = createService({ encryptionKey: randomBytes(32).toString('hex'),
    adminToken: randomBytes(24).toString('hex'), scheduler: false, fixture: true, now: () => NOW });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const account = service.store.saveAccount({ platform: 'pdd', label: 'fixture', cookie: 'SYNTHETIC' }, undefined, true);
  service.store.importResult(account.id, {
    orders: [{ platformOrderId: 'order-a' }],
    shipments: [{ platformOrderId: 'order-a', waybillNo: 'SYNTHETIC', status: 'transit',
      logisticsState: 'ok', logisticsCheckedAt: NOW, logisticsEvents: [event(NOW - 1000)] }]
  });
  const pairing = service.store.createPairing({ accountIds: [account.id] });
  const device = service.store.redeem(pairing.code, 'fixture-device');
  let args;
  const original = service.store.snapshot.bind(service.store);
  service.store.snapshot = (...values) => { args = values; return original(...values); };
  const response = await fetch(`http://127.0.0.1:${service.server.address().port}/v1/snapshot?view=compact`, {
    headers: { Authorization: `Bearer ${device.token}` }
  });
  assert.equal(response.status, 200);
  assert.notEqual(args[3], false);
  const compact = await response.json();
  assert.equal(compact.shipments[0].logisticsEvents.length, 0);
  assert.equal(compact.shipments[0].logisticsEventCount, 1);
  assert.equal(compact.shipments[0].detailsAvailable, true);
  assert.equal(compact.shipments[0].logisticsDetails.logisticsEvents.length, 1);
});

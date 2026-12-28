import assert from 'node:assert/strict';
import test from 'node:test';
import { hash } from '../src/security.mjs';
import { StationStore } from '../src/stations.mjs';
import { Store } from '../src/store.mjs';
import { createStationPairVerifier, cycleReference, verifyStationPair, waybillReference } from '../src/station-pair-proof.mjs';

const FIXED_NOW = Date.parse('2026-12-28T12:00:00+08:00');
const DAY = 86400000;
const arrival = FIXED_NOW - 3600000;
const shop = '示例海湾4卡店';
const notice = '合成花园4卡2号柜兔喜快递柜';
const code = '123456';
const proof = (shipmentId, value = code) => hash(`station-pair-v1\n${shipmentId}\n${value}`);

function fixture(t, platform = 'pdd') {
  const now = () => FIXED_NOW, key = Buffer.alloc(32, 3);
  const store = new Store({ key, now, getLogisticsRules: () => globalThis.PickCodeLogistics.defaults() });
  t.after(() => store.close());
  const stations = new StationStore({ db: store.db, key, now });
  stations.saveStation('target', { name: shop });
  const account = name => store.saveAccount({ platform: name, label: '合成账号', cookie: 'SYNTHETIC_COOKIE' }, undefined, true);
  const first = account(platform);
  const bind = accounts => store.device(store.redeem(store.createPairing({ accountIds: accounts.map(row => row.id) }).code, '测试设备').token);
  const device = bind([first]);
  let sequence = 0;
  function add(fields = {}, owner = first) {
    const platformOrderId = `order-${++sequence}`;
    const at = fields.arrivalAt ?? arrival;
    const station = fields.station || shop;
    const event = { provider: owner.platform, time: at, timePrecision: 'second', description: `【代收点】您的快件已暂存至【${station}】，请及时领取` };
    const waybillNo = `ZT1234567890${sequence}`;
    const shipment = { platformOrderId, waybillNo, carrier: '中通', status: 'arrived', pickupCode: code, station, stationSource: 'platform_event',
      arrivalAt: at, arrivalAtSource: 'platform_event', arrivalAtPrecision: 'second', logisticsState: 'ok', logisticsCheckedAt: FIXED_NOW,
      logisticsEvents: [event], ...fields };
    store.importResult(owner.id, { orders: [{ platformOrderId, orderDate: at - DAY }], shipments: [shipment] });
    const saved = store.snapshot([owner.id]).shipments.find(item => item.waybillNo === shipment.waybillNo);
    const input = { id: `receipt-${sequence}`, action: 'observe', shipmentId: saved.id, codeProof: proof(saved.id), stationName: notice, smsAt: at };
    const verify = (patch, scope = device) => verifyStationPair({ store, stations, device: scope, now: FIXED_NOW, input: { ...input, ...patch } });
    return { verify, input, shipment, raw: () => store.shipment(saved.id) };
  }
  return { store, stations, first, account, bind, device, add };
}

for (const platform of ['pdd', 'jd', 'taobao']) test(`independent ${platform} arrival proves the complete code without retaining it`, t => {
  const f = fixture(t, platform);
  const row = f.add({ pickupCode: platform === 'pdd' ? `2号柜${code}` : code });
  const result = row.verify({ stationName: '合成花园４卡２号柜兔喜快递柜', smsAt: arrival + 300000 });
  assert.deepEqual(result, { waybillRef: waybillReference(row.raw()), platform, arrivalAt: arrival, stationId: 'target',
    prefix: '合成花园4卡', suffix: '兔喜快递柜', cabinet: true, locker: '2号柜', shipmentId: row.input.shipmentId, cycleRef: cycleReference(row.raw()) });
  assert.match(result.waybillRef, /^[a-f0-9]{64}$/);
  assert.match(result.cycleRef, /^[a-f0-9]{64}$/);
  assert.equal(result.waybillRef, waybillReference({ waybillNo: row.shipment.waybillNo.toLowerCase() }));
  assert.deepEqual(row.verify({ codeProof: proof(row.input.shipmentId, '654321') }), { reason: 'CODE_MISMATCH' });
  assert.deepEqual(row.verify({ smsAt: arrival - 300001 }), { reason: 'STALE' });
  assert.deepEqual(row.verify({ smsAt: arrival + 300001 }), { reason: 'STALE' });
});

test('a stored locker arrival supports an exact alias, a locker creation or catalog-only arrival does not', t => {
  const f = fixture(t);
  const row = f.add({ stationSource: 'locker', arrivalAtSource: 'locker_arrival', logisticsEvents: [] });
  const stationName = '合成花园4卡兔喜快递站';
  const result = row.verify({ stationName });
  assert.equal(result.stationId, 'target');
  assert.equal(result.prefix, stationName);
  assert.equal(result.cabinet, false);
  assert.equal(result.suffix, '');
  assert.equal(result.locker, '');
  const created = f.add({ stationSource: 'locker', arrivalAtSource: 'locker_created', logisticsEvents: [] });
  assert.deepEqual(created.verify(), { reason: 'UNTRUSTED_ARRIVAL' });
  const missing = f.add({ logisticsEvents: [] });
  assert.deepEqual(missing.verify(), { reason: 'UNTRUSTED_ARRIVAL' });
});

test('same code and time on any authorized account vetoes the pair, including a PDD compound code', t => {
  const f = fixture(t, 'jd');
  const other = f.account('pdd'), row = f.add(), second = f.add({ pickupCode: `2号柜${code}` }, other);
  assert.deepEqual(second.verify(), { reason: 'NO_ACCESS' });
  assert.deepEqual(row.verify({ shipmentId: 'missing' }), { reason: 'NO_ACCESS' });
  assert.equal(row.verify().stationId, 'target');
  const verify = createStationPairVerifier({ ...f, now: FIXED_NOW, device: f.bind([f.first, other]) });
  for (const { input } of [row, second]) assert.deepEqual(verify(input), { reason: 'AMBIGUOUS' });
});

test('rejects generic, unsafe, malformed, and conflicting names while preserving unique store and location detail', t => {
  const f = fixture(t);
  const row = f.add({ pickupCode: `2号柜${code}` });
  for (const stationName of [
    '兔喜快递超市', '兔喜快递超市2号柜', '丰巢快递柜', '附近菜鸟驿站', '2号柜', '未知地址', '合成分拣中心', '合成花园运单号123456789',
    '合成花园13800000001兔喜快递柜', '合成花园张先生', '合成花园取件码123456', '合成花园https://example.com', '合成花园2号柜2号柜',
    '南门菜鸟驿站', '合成花园138 000 000 01兔喜快递柜', '合成花园取 件码', '合成花园可能已投递到菜鸟驿站'
  ]) assert.deepEqual(row.verify({ stationName }), { reason: 'INVALID_INPUT' }, stationName);
  for (const patch of [{ rawSms: '原文' }, { codeProof: row.input.codeProof.toUpperCase() }, { action: 'withdraw' }, { smsAt: 'bad' }]) {
    assert.deepEqual(row.verify(patch), { reason: 'INVALID_INPUT' });
  }
  for (const stationName of ['合成花园5卡2号柜兔喜快递柜', '合成花园4卡3号柜兔喜快递柜']) {
    assert.deepEqual(row.verify({ stationName }), { reason: 'LOCATION_CONFLICT' });
  }
  const result = row.verify({ stationName: '合成花园4卡东门1栋2号柜兔喜快递柜' });
  assert.equal(result.prefix, '合成花园4卡东门1栋');
  assert.equal(result.suffix, '兔喜快递柜');
});

test('conflicting station names at the same timestamp have no unique independent arrival', t => {
  const f = fixture(t);
  const logisticsEvents = [shop, '另一花园4卡店'].map(station => ({
    provider: 'pdd', time: arrival, timePrecision: 'second', description: `【代收点】您的快件已暂存至【${station}】，请及时领取`
  }));
  const row = f.add({ logisticsEvents });
  assert.deepEqual(row.verify(), { reason: 'UNTRUSTED_ARRIVAL' });
});

test('only an enabled canonical name can anchor a pair, and an existing SMS alias cannot confirm itself', t => {
  const f = fixture(t), row = f.add();
  assert.deepEqual(row.verify({ stationName: shop }), { reason: 'ALREADY_KNOWN' });
  f.stations.saveStation('target', { aliases: [{ name: notice }] });
  assert.deepEqual(row.verify(), { reason: 'ALREADY_KNOWN' });
  f.stations.saveStation('target', { name: '另一门店4卡店', aliases: [{ name: shop }] });
  assert.deepEqual(row.verify(), { reason: 'NO_ANCHOR' });
  f.stations.saveStation('target', { name: shop, aliases: [], enabled: false });
  assert.deepEqual(row.verify(), { reason: 'NO_ANCHOR' });
  f.stations.saveStation('independent', { name: shop, region: '另一地区' });
  assert.equal(row.verify().stationId, 'independent');
});

test('expired arrivals, unsupported statuses, unverified waybills and an earlier pickup cycle cannot vote', t => {
  const f = fixture(t);
  assert.deepEqual(f.add({ arrivalAt: FIXED_NOW - 15 * DAY - 1 }).verify(), { reason: 'STALE' });
  assert.deepEqual(f.add({ status: 'signed' }).verify(), { reason: 'UNTRUSTED_ARRIVAL' });
  assert.deepEqual(f.add({ waybillNo: '000000000000' }).verify(), { reason: 'UNTRUSTED_ARRIVAL' });
  const row = f.add({ arrivalAt: arrival + 900000 });
  const before = cycleReference(row.raw());
  const reset = { time: arrival + 960000, timePrecision: 'second', description: '包裹已改派，重新派送' };
  const entry = { ...row.shipment.logisticsEvents[0], time: arrival + 1020000 };
  f.store.importResult(f.first.id, { orders: [], shipments: [{ ...row.shipment, arrivalAt: entry.time, logisticsEvents: [entry, reset] }] });
  assert.notEqual(cycleReference(row.raw()), before);
  assert.deepEqual(row.verify(), { reason: 'UNTRUSTED_ARRIVAL' });
  assert.equal(row.verify({ smsAt: entry.time }).stationId, 'target');
});

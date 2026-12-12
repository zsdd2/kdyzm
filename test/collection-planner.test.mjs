import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createSyncJobs } from '../src/sync-jobs.mjs';
import { nextRoutine, parcelPhase, routineMinutes } from '../src/collection-schedule.mjs';

const START = Date.parse('2026-12-10T06:00:00+08:00');
const MINUTE = 60000;

function setup(t, initial) {
  let now = START - 1, jobs, items = initial;
  const store = new Store({ key: Buffer.alloc(32, 4), now: () => now });
  const account = store.saveAccount({ platform: 'jd', cookie: 'synthetic', label: 'fixture' }, 'a', true);
  const calls = [];
  const collector = async (_account, _cookie, { targetOrder }) => {
    calls.push([(now - START) / MINUTE, targetOrder?.platformOrderId || 'list']);
    const orders = [...new Set(items.map(item => item.id))].map(platformOrderId => ({ platformOrderId, orderStatus: '待收货' }));
    const shipments = items.map(({ id, code = '', state = 'transit', text, waybill }) => ({
      platformOrderId: id, waybillNo: waybill || `JD0000000${id}`, carrier: '京东物流', status: state,
      logisticsCheckedAt: now, logisticsState: 'ok', pickupCode: code,
      logisticsEvents: [{ time: START, description: text }],
    }));
    return { orders, shipments };
  };
  const start = () => createSyncJobs({ store, now: () => now, collector });
  jobs = start();
  t.after(async () => { await jobs.close(); store.close(); });
  return {
    store, calls, account: () => store.account(account.id), schedule: () => jobs.schedule(account.id),
    async restart() { await jobs.close(); jobs = start(); },
    async tick(minute, replacement) {
      now = START + minute * MINUTE;
      if (replacement) items = replacement;
      jobs.runDue();
      while (jobs.running.size) await Promise.all([...jobs.running.values()]);
    },
  };
}

const dispatch = { id: '1', text: '快递员正在为您派送，预计今天派送到家' };
const missing = { id: '2', text: '包裹已放入测试驿站，请及时取件', state: 'arrived' };

test('dispatch only uses one detail per order including split packages and merges with hourly list visits', async t => {
  const sample = setup(t, [dispatch, { ...dispatch, waybill: 'JD00000003' }, { ...dispatch, id: '4' }]);
  await sample.tick(0);
  assert.equal(sample.account().intervalMinutes, 60);
  assert.equal(sample.schedule().nextDetailAt, START + 30 * MINUTE);
  for (const minute of [15, 30, 45]) await sample.tick(minute);
  assert.deepEqual(sample.calls.slice(1).sort(), [[30, '1'], [30, '4']]);
  assert.equal(sample.account().nextSyncAt, START + 60 * MINUTE);
  assert.equal(sample.account().lastFullSuccessAt, START);
  await sample.tick(60);
  assert.equal(sample.calls.length, 4);
  assert.deepEqual(sample.calls.at(-1), [60, 'list']);
});

for (const item of [missing, { id: '2', text: '配送异常，派送失败' }]) {
  test(`${item.state || 'exception'}: three automatic detail attempts survive a restart and a new list visit`, async t => {
    const sample = setup(t, [item]);
    for (const minute of [0, 15, 30]) await sample.tick(minute);
    await sample.restart();
    for (let minute = 45; minute <= 240; minute += 15) await sample.tick(minute);
    assert.deepEqual(sample.calls.filter(call => call[1] !== 'list'), [[15, '2'], [30, '2'], [45, '2']]);
    assert.equal(sample.schedule().nextDetailAt, 0);
    assert.equal(sample.schedule().today.targeted, 3);
  });
}

test('a returned code stops acceleration immediately and a picked parcel cancels a pending check', async t => {
  const sample = setup(t, [missing, dispatch]);
  await sample.tick(0);
  await sample.tick(15, [{ ...missing, code: '7-21-4567' }, dispatch]);
  const parcel = sample.store.snapshot(['a']).shipments.find(item => item.waybillNo.endsWith('1'));
  sample.store.db.prepare("UPDATE shipments SET data=json_set(data,'$.picked',1) WHERE id=?").run(parcel.id);
  for (const minute of [30, 45]) await sample.tick(minute);
  assert.deepEqual(sample.calls, [[0, 'list'], [15, '2']]);
  assert.equal(sample.schedule().nextDetailAt, 0);
});

test('picking one split parcel cannot give its unchanged exceptional sibling three more checks', async t => {
  const other = { id: '2', text: '配送异常，派送失败', waybill: 'JD00000004' };
  const sample = setup(t, [missing, other]);
  for (const minute of [0, 15, 30, 45]) await sample.tick(minute);
  const shipments = sample.store.snapshot(['a']).shipments;
  assert.equal(shipments.length, 2);
  const picked = shipments.find(item => item.waybillNo.endsWith('2'));
  sample.store.db.prepare("UPDATE shipments SET data=json_set(data,'$.picked',1) WHERE id=?").run(picked.id);
  await sample.restart();
  for (let minute = 60; minute <= 150; minute += 15) await sample.tick(minute, [other]);
  assert.deepEqual(sample.calls.filter(([, id]) => id !== 'list'), [[15, '2'], [30, '2'], [45, '2']]);
  assert.equal(sample.schedule().nextDetailAt, 0);
});

test('ten due orders read only their own context without building any device snapshots', async t => {
  const sample = setup(t, Array.from({ length: 10 }, (_, index) => ({ ...dispatch, id: String(index + 1) })));
  await sample.tick(0);
  sample.store.snapshot = () => assert.fail('unexpected full snapshot');
  await sample.tick(30);
  assert.equal(new Set(sample.calls.slice(1).map(([, id]) => id)).size, 10);
  assert.equal(sample.schedule().today.targeted, 10);
  assert.equal(sample.schedule().nextDetailAt, START + 60 * MINUTE);
});

test('a routine pass missing an active order keeps its overdue detail check', async t => {
  const sample = setup(t, [dispatch]);
  await sample.tick(0);
  await sample.tick(30);
  await sample.tick(60, []);
  assert.equal(sample.schedule().nextDetailAt, START + 60 * MINUTE);
  await sample.tick(75, [dispatch]);
  assert.deepEqual(sample.calls, [[0, 'list'], [30, '1'], [60, 'list'], [75, '1']]);
});

test('local delivery station gets at most 18 routine visits; no overnight catch-up or counter carryover', async t => {
  const sample = setup(t, [{ id: '3', text: '快件到达测试配送站，等待派送' }]);
  for (let minute = 0; minute < 1440; minute += 5) await sample.tick(minute);
  assert.deepEqual(sample.calls, Array.from({ length: 18 }, (_, index) => [index * 60, 'list']));
  await sample.tick(1440);
  assert.equal(sample.schedule().today.routine, 1);
});

test('transit slows in the evening; late night foreground does not displace the morning round', () => {
  const evening = START + 14 * 60 * MINUTE;
  for (const phase of ['pending', 'transit']) {
    assert.equal(routineMinutes(new Set([phase]), evening - 1), 120);
    assert.equal(routineMinutes(new Set([phase]), evening), 180);
  }
  assert.equal(nextRoutine('taobao', START - 1, 180), START + 10 * MINUTE);
  assert.equal(parcelPhase({ status: 'arrived', deliveryMode: 'doorstep' }), 'arrived');
  assert.equal(parcelPhase({ status: 'arrived', pickupCode: '1234' }), 'arrived');
  assert.equal(parcelPhase({ status: 'transit', logisticsEvents: [{ description: '预计明天派送' }] }), 'transit');
});

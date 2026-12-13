import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createSyncJobs } from '../src/sync-jobs.mjs';

const MINUTE = 60000;
const MORNING = Date.parse('2026-12-13T06:00:00+08:00');
const ARRIVAL = MORNING + 17 * 60 * MINUTE;
const TOMORROW = MORNING + 24 * 60 * MINUTE;

for (const foreground of [false, true]) {
  test(`a restarted quota wait can be upgraded by ${foreground ? 'opening the app at night' : 'a manual refresh'}`, async t => {
    let now = ARRIVAL + 5 * MINUTE;
    const store = new Store({ key: Buffer.alloc(32, 7), now: () => now });
    const { id } = store.saveAccount({ platform: 'jd', label: '京东', cookie: 'synthetic' }, 'jd', true);
    const calls = [];
    const start = () => createSyncJobs({ store, now: () => now, collector: async (_account, _cookie, options) => {
      calls.push([now, options.paced]);
      return { orders: [], shipments: [] };
    } });
    let jobs = start();
    t.after(async () => { await jobs.close(); store.close(); });
    store.db.prepare('INSERT INTO collection_daily VALUES(?,?,18,0)').run(id, Math.floor((now + 8 * 3600000) / 86400000));
    const pending = jobs.request(id, '', { automatic: true });
    assert.equal(pending.job.retryAt, TOMORROW);
    await jobs.close();
    if (foreground) now = TOMORROW - 5 * 60 * MINUTE;
    jobs = start();
    await Promise.resolve();
    const upgraded = jobs.request(id, '', { onlyIfStale: foreground });
    assert.equal(upgraded.job.id, pending.job.id);
    assert.equal(upgraded.job.state, 'running');
    await upgraded.done;
    assert.deepEqual(calls, [[now, foreground]]);
  });
}

test('a plugin request after the 18th JD round leaves the urgent pickup check free and resumes once next morning', async t => {
  let now = MORNING - 1;
  const store = new Store({ key: Buffer.alloc(32, 7), now: () => now });
  const { id } = store.saveAccount({ platform: 'jd', label: '合成京东', cookie: 'synthetic' }, 'jd', true);
  const calls = [];
  const collector = async (_account, _cookie, { targetOrder }) => {
    calls.push([now, targetOrder?.platformOrderId || 'list']);
    const arrived = now >= ARRIVAL;
    const description = arrived ? '包裹已放入测试驿站，请及时取件' : '快件到达测试配送站，等待派送';
    return {
      orders: [{ platformOrderId: 'one', orderStatus: '待收货' }],
      shipments: [{
        platformOrderId: 'one', waybillNo: 'JD00000001', carrier: '京东物流', status: arrived ? 'arrived' : 'transit',
        logisticsState: 'ok', logisticsCheckedAt: now, logisticsEvents: [{ time: arrived ? ARRIVAL : MORNING, description }],
        pickupCode: now >= ARRIVAL + 15 * MINUTE ? '7-21-4567' : '',
      }],
    };
  };
  const jobs = createSyncJobs({ store, now: () => now, collector });
  t.after(async () => { await jobs.close(); store.close(); });
  const today = () => ({ ...jobs.schedule(id).today });
  const tick = async time => {
    now = time;
    jobs.pump(id);
    jobs.runDue();
    while (jobs.running.size) await Promise.all(jobs.running.values());
  };

  for (let time = MORNING; time <= ARRIVAL; time += 5 * MINUTE) await tick(time);
  assert.deepEqual(calls, Array.from({ length: 18 }, (_, hour) => [MORNING + hour * 60 * MINUTE, 'list']));
  assert.deepEqual(today(), { routine: 18, targeted: 0 });
  assert.equal(jobs.schedule(id).nextDetailAt, ARRIVAL + 15 * MINUTE);

  now = ARRIVAL + 5 * MINUTE;
  jobs.request(id, '', { automatic: true });
  for (let time = now; time <= ARRIVAL + 15 * MINUTE; time += 5 * MINUTE) await tick(time);
  assert.deepEqual(calls.slice(18), [[ARRIVAL + 15 * MINUTE, 'one']]);
  assert.deepEqual(today(), { routine: 18, targeted: 1 });
  assert.equal(jobs.schedule(id).nextDetailAt, 0);

  for (let time = now + 5 * MINUTE; time <= TOMORROW + 15 * MINUTE; time += 5 * MINUTE) await tick(time);
  assert.deepEqual(calls.slice(19), [[TOMORROW, 'list']]);
  assert.deepEqual(today(), { routine: 1, targeted: 0 });
});

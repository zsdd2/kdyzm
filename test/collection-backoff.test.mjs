import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createSyncJobs } from '../src/sync-jobs.mjs';
import { createCollector } from '../src/collectors.mjs';
import { createCollectionSpacing } from '../src/collection-spacing.mjs';

const MINUTE = 60000;
const START = Date.parse('2026-12-13T09:00:00+08:00');
const AUTO = { automatic: true };
const OPEN = { onlyIfStale: true };
const settle = async jobs => {
  while (jobs.running.size) await Promise.all(jobs.running.values());
};
const empty = { success: true, data: { orderList: [], totalNum: 0 } };
const save = (store, platform, id = platform) =>
  store.saveAccount({ platform, label: id, cookie: 'thor=SYNTHETIC; pdd_user_id=SYNTHETIC; _m_h5_tk=SYNTHETIC_1' }, id, true);

for (const [status, header, minutes] of [[403, '', 60], [429, '10', 30], [429, '5400', 90]]) {
  test(`HTTP ${status} stops other accounts on this platform for ${minutes} minutes through restart`, async t => {
    let time = START;
    const now = () => time;
    const calls = [], store = new Store({ key: Buffer.alloc(32, 4), now });
    for (const id of ['a', 'b']) save(store, 'jd', id);
    save(store, 'pdd');
    const open = () => createSyncJobs({ store, now, collector: createCollector({
      now, spacing: createCollectionSpacing({ now, wait: async ms => { time += ms; } }),
      fetchImpl: async url => {
        const other = new URL(url).hostname === 'mobile.yangkeduo.com';
        calls.push([other ? 'pdd' : 'jd', time]);
        if (calls.length === 1) return new Response(null, { status, headers: { 'Retry-After': header } });
        return Response.json(other ? { orders: [], has_more: false } : empty);
      },
    }) });
    let jobs = open();
    t.after(async () => { await jobs.close(); store.close(); });
    const first = jobs.request('a', '', AUTO), second = jobs.request('b', '', AUTO);
    await settle(jobs);
    const deadline = START + minutes * MINUTE;
    assert.equal(first.job.state, 'error');
    assert.equal(second.job.state, 'queued');
    assert.equal(second.job.retryCount, 0);
    assert.equal(second.job.retryAt, deadline);
    assert.equal(jobs.schedule('a').pausedUntil, deadline);
    assert.equal(jobs.request('a', '', OPEN), null);
    assert.deepEqual(calls, [['jd', START]]);
    assert.equal(jobs.schedule('a').requests.automatic, 1);
    assert.equal(jobs.schedule('b').requests.total, 0);
    await jobs.close();
    jobs = open();
    time = START + 5 * MINUTE;
    jobs.request('pdd', '', AUTO);
    await settle(jobs);
    assert.deepEqual(calls.slice(1).map(([platform]) => platform), ['pdd', 'pdd']);
    time = deadline - 1;
    jobs.pump('b');
    assert.equal(jobs.schedule('b').pausedUntil, deadline);
    assert.equal(jobs.running.size, 0);
    time++;
    jobs.pump('b');
    await settle(jobs);
    assert.equal(jobs.read(second.job.id).state, 'completed');
    assert.equal(jobs.schedule('b').pausedUntil, 0);
    assert.deepEqual(calls.at(-1), ['jd', deadline]);
  });
}

for (const status of [401, 429]) {
  test(`a JD detail returning HTTP ${status} blocks the next queued parcel before it reaches the network`, async t => {
    let time = START;
    const now = () => time, calls = [];
    const store = new Store({ key: Buffer.alloc(32, 6), now });
    save(store, 'jd');
    const orderList = ['one', 'two', 'three'].map(orderId => ({ orderId, statusInfo: { orderStateName: '待收货' } }));
    const collector = createCollector({ now, spacing: createCollectionSpacing({ now, wait: async ms => { time += ms; } }),
      fetchImpl: async url => {
        const list = new URL(url).searchParams.get('functionId') === 'pcorder_center_list';
        calls.push([list ? 'list' : 'detail', time]);
        if (list) return Response.json({ success: true, data: { orderList, totalNum: 3 } });
        if (calls.length === 2) return new Response(null, { status });
        return Response.json({ code: 0, multiPackageTrackInfoList: [] });
      } });
    const jobs = createSyncJobs({ store, collector, now });
    t.after(async () => { await jobs.close(); store.close(); });
    const record = jobs.request('jd', '', AUTO);
    await settle(jobs);
    assert.deepEqual(calls, [['list', START], ['detail', START + 3000]]);
    assert.equal(jobs.schedule('jd').requests.automatic, 2);
    if (status === 401) {
      assert.equal(record.job.state, 'expired');
      assert.equal(jobs.schedule('jd').pausedUntil, 0);
      assert.equal(jobs.request('jd', store.snapshot(['jd']).orders[0].id, AUTO).job.state, 'expired');
      assert.equal(calls.length, 2);
      return;
    }
    assert.equal(record.job.retryCount, 1);
    assert.equal(record.job.retryAt, time + 30 * MINUTE);
    time += 30 * MINUTE;
    jobs.pump('jd');
    await settle(jobs);
    assert.equal(record.job.state, 'completed');
    assert.equal(calls.length, 6);
    assert.equal(jobs.schedule('jd').today.routine, 1);
  });
}

for (const hour of [1, 9]) {
  test(`a foreground open at ${hour}h staggers stale platforms while manual requests remain distinct`, async t => {
    let time = START + (hour - 9) * 60 * MINUTE;
    const start = time, now = () => time;
    const store = new Store({ key: Buffer.alloc(32, 5), now });
    const calls = [], platforms = ['jd', 'pdd', 'taobao'];
    const jobs = createSyncJobs({ store, now, collector: async (account, _cookie, options) => {
      calls.push([account.platform, time, options.paced]);
      options.onPlatformRequest();
      return { orders: [], shipments: [] };
    } });
    t.after(async () => { await jobs.close(); store.close(); });
    for (const id of platforms) {
      save(store, id);
      store.updateAccount(id, { nextSyncAt: start - 10 * MINUTE });
      if (hour === 1) jobs.request(id, '', AUTO);
      jobs.request(id, '', OPEN);
    }
    await settle(jobs);
    assert.deepEqual(calls, [['jd', start, true]]);
    for (let minute = 1; minute <= 10; minute++) {
      time += MINUTE;
      for (const id of platforms) jobs.pump(id);
      await settle(jobs);
    }
    assert.deepEqual(calls, platforms.map((platform, i) => [platform, start + i * 5 * MINUTE, true]));
    for (const id of platforms) assert.deepEqual(jobs.schedule(id).requests, { automatic: 0, foreground: 1, manual: 0, total: 1 });
    await jobs.request('jd').done;
    assert.deepEqual(calls.at(-1), ['jd', time, false]);
    assert.equal(jobs.schedule('jd').requests.manual, 1);
  });
}

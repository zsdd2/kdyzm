import test from 'node:test';
import assert from 'node:assert/strict';
import { createCollector, platformRequest } from '../src/collectors.mjs';
import { Store } from '../src/store.mjs';
import { createSyncJobs } from '../src/sync-jobs.mjs';

const NOW = Date.parse('2026-11-08T12:00:00+08:00');
const cookie = 'pdd_user_id=SYNTHETIC; _m_h5_tk=SYNTHETIC_1794000000; thor=SYNTHETIC';
const reply = data => new Response(JSON.stringify(data));
const ids = count => Array.from({ length: count }, (_, index) => `order-${index}`);

function network(platform, { count = 27, listed = true, fail, pddFields = {}, tips = {}, jdStatus = {} } = {}) {
  const calls = [], completed = [], accountIds = ids(count);
  let active = 0, maximum = 0;
  return { calls, completed, get maximum() { return maximum; }, fetchImpl: async (url, options) => {
    const target = new URL(url);
    let id, response;
    if (platform === 'pdd') {
      if (target.pathname.includes('order_list_v4')) return reply({ orders: listed && target.searchParams.get('type') === 'unreceived'
        ? accountIds.map(order_sn => ({ order_sn, order_status_text: '待收货', tracking_number: `A-${order_sn}`,
          order_time: NOW / 1000, ...pddFields[order_sn] })) : [], has_more: false });
      if (target.pathname.includes('/cabinet/')) return reply({ result: {} });
      id = target.pathname.split('/').at(-2);
      response = reply({ shipping: { tracking_number: `A-${id}`, traces: [{ info: `运输中 ${id}`, timestamp: NOW / 1000 }] } });
    } else if (platform === 'taobao') {
      if (target.hostname === 'h5api.m.taobao.com') {
        if (!target.searchParams.has('sign')) return reply({ ret: ['FAIL_SYS_TOKEN_EMPTY'] });
        if (options.method === 'POST') return reply({ ret: ['SUCCESS'], data: { data: tips } });
        const page = JSON.parse(target.searchParams.get('data')).page;
        return reply({ ret: ['SUCCESS'], data: { result: { mainOrders: listed && page === '1'
          ? accountIds.map(id => ({ id, createTime: NOW, statusInfo: { text: '待收货' } })) : [] } } });
      }
      id = target.searchParams.get('bizOrderId');
      const time = '2026-11-08 12:00:00';
      if (target.hostname === 'pages-g.m.taobao.com') {
        const fields = { mailNo: `A-${id}`, multiStage: [{ title: '运输中', time, labelDesc: { text: `运输中 ${id}` } }] };
        const data = JSON.stringify({ result: { data: { newLogistics: { fields } } } });
        return new Response(`<script>window['__ICE_SUSPENSE_LOADER__']['undefined'] = ${data};</script>`);
      }
      response = reply({ expressId: `A-${id}`, address: [{ place: `Transit ${id}`, time }] });
    } else {
      if (target.searchParams.get('functionId') === 'pcorder_center_list') return reply({ success: true, data: { totalNum: listed ? count : 0,
        orderList: listed ? accountIds.map(orderId => ({ orderId, dateSubmit: NOW,
          statusInfo: { orderStateName: jdStatus[orderId] || '待收货' }, wareList: [{ name: '离线合成商品' }] })) : [] } });
      id = JSON.parse(target.searchParams.get('body')).orderId;
      response = reply({ code: 0, multiPackageTrackInfoList: [{ carriageInfo: { carriageId: `A-${id}` }, trackGroupInfo: {
        orderTrackShowList: [{ CreationTime: '2026-11-08 12:00:00', Content: `运输中 ${id}` }],
      } }] });
    }
    calls.push(id); active++; maximum = Math.max(maximum, active);
    try {
      const override = await fail?.(id, calls.length);
      await new Promise(resolve => setTimeout(resolve, 1));
      completed.push(id);
      return override || response;
    } finally { active--; }
  } };
}

for (const trigger of ['automatic', 'onlyIfStale']) {
  test(`${trigger} reuses recent details until a manual request during the batch forces one full pass`, async t => {
    let time = NOW, release, entered, fixture = network('jd', { count: 1 });
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    const store = new Store({ key: Buffer.alloc(32, 5), now: () => time });
    const account = store.saveAccount({ platform: 'jd', label: '离线强刷', cookie }, 'refresh', true);
    const collector = createCollector({ now: () => time, fetchImpl: (...args) => fixture.fetchImpl(...args) });
    const jobs = createSyncJobs({ store, collector, now: () => time });
    t.after(async () => { release(); await jobs.close(); store.close(); });
    await jobs.request(account.id).done;
    time += 31 * 60000;
    store.updateAccount(account.id, { nextSyncAt: time - 5 * 60000 });
    fixture = network('jd', { count: 2, fail: async (_id, count) => { if (count === 1) { entered(); await gate; } } });
    jobs.request(account.id, '', { [trigger]: true });
    await started;
    const manual = jobs.request(account.id);
    assert.equal(jobs.request(account.id), manual);
    release(); await jobs.running.get(account.id);
    assert.deepEqual(fixture.calls, ['order-1']);
    assert.equal(jobs.latest(account.id).state, 'queued');
    assert.equal(manual.job.retryAt, time + 300000);
    time += 300000;
    jobs.pump(account.id);
    assert.equal((await manual.done).state, 'completed');
    assert.deepEqual(fixture.calls, ['order-1', 'order-0', 'order-1']);
  });
}

for (const scenario of ['overnight', 'changed', 'unchanged', 'legacy']) {
  test(`automatic ${scenario} continuation validates completed details against time and current list`, async t => {
    const midnight = NOW + 12 * 3600000, overnight = scenario === 'overnight';
    let time = overnight ? midnight - 60000 : NOW;
    const jdStatus = {};
    const fixture = network('jd', { count: 2, jdStatus, fail: (_id, count) => {
      if (overnight && count === 1) time = midnight;
      if (!overnight && count === 2) return new Response('', { status: 503 });
    } });
    const store = new Store({ key: Buffer.alloc(32, 5), now: () => time });
    const account = store.saveAccount({ platform: 'jd', label: '离线续查', cookie }, 'resume', true);
    const collector = createCollector({ now: () => time, fetchImpl: fixture.fetchImpl });
    const open = () => createSyncJobs({ store, collector, now: () => time });
    let jobs = open();
    t.after(async () => { await jobs.close(); store.close(); });
    const record = jobs.request(account.id, '', { automatic: true });
    await jobs.running.get(account.id);
    assert.equal(record.job.state, 'queued');
    assert.deepEqual(fixture.calls, overnight ? ['order-0'] : ids(2));
    await jobs.close();
    if (scenario === 'legacy') store.db.exec('ALTER TABLE sync_logistics_tasks DROP COLUMN checked_at');
    if (scenario === 'changed') jdStatus['order-0'] = '派送中';
    time = overnight ? midnight + 6 * 3600000 : NOW + 15000;
    jobs = open();
    jobs.pump(account.id); await jobs.running.get(account.id);
    assert.equal(jobs.read(record.job.id).state, 'completed');
    assert.equal(fixture.calls.filter(id => id === 'order-0').length, scenario === 'unchanged' ? 1 : 2);
    const first = store.snapshot([account.id]).shipments.find(parcel => parcel.waybillNo === 'A-order-0');
    assert.equal(first.logisticsCheckedAt, scenario === 'unchanged' ? NOW : time);
  });
}

for (const platform of ['taobao', 'pdd', 'jd']) {
  test(`${platform} automatic rounds check the list but reuse unchanged ordinary transit details for two daytime hours`, async t => {
    async function run(automatic) {
      let time = NOW, requests = 0;
      const fixture = network(platform, { count: 3 });
      const store = new Store({ key: Buffer.alloc(32, 5), now: () => time });
      const account = store.saveAccount({ platform, label: '离线采集', cookie }, 'incremental', true);
      const collector = createCollector({ now: () => time, fetchImpl: (...args) => { requests++; return fixture.fetchImpl(...args); } });
      const jobs = createSyncJobs({ store, collector, now: () => time });
      t.after(async () => { await jobs.close(); store.close(); });
      const totals = [];
      for (const minute of [0, 15, 60, 115, 120]) {
        time = NOW + minute * 60000;
        const job = await jobs.request(account.id, '', { automatic }).done;
        assert.equal(job.state, 'completed');
        totals.push(requests);
        const parcels = store.snapshot([account.id]).shipments;
        assert.equal(parcels.length, 3);
        for (const parcel of parcels) {
          assert.equal(parcel.logisticsCheckedAt, automatic && minute < 120 ? NOW : time);
          assert.ok(parcel.logisticsEvents.length);
        }
      }
      if (automatic) {
        time += 5 * 60000;
        await jobs.request(account.id).done;
        assert.equal(fixture.calls.length, 9, 'manual refresh must still query all three parcels');
      }
      return totals;
    }
    const full = await run(false), scheduled = await run(true);
    t.diagnostic(`${platform} requests in four rounds, full ${full[3]}, automatic ${scheduled[3]}`);
    const detailRequests = platform === 'jd' ? 3 : 6;
    assert.equal(scheduled[0], full[0]);
    for (let index = 1; index <= 3; index++) {
      assert.ok(scheduled[index] > scheduled[index - 1], 'each round checks for new orders');
      assert.equal(full[index] - scheduled[index], index * detailRequests);
    }
    assert.equal(scheduled[4] - scheduled[3], full[4] - full[3]);
  });

  test(`${platform} saves independent results before all 27 orders finish`, async t => {
    const store = new Store({ key: Buffer.alloc(32, 5), now: () => NOW }); t.after(() => store.close());
    const account = store.saveAccount({ platform, label: '离线续查', cookie }, 'continuation', true);
    const fixture = network(platform), deltas = [];
    let firstComplete;
    const result = await createCollector({ now: () => NOW, fetchImpl: fixture.fetchImpl })(account, cookie, {
      onProgress(delta) {
        for (const field of ['orders', 'shipments', 'orderUpdates', 'logisticsFailures', 'warnings']) assert.ok(Array.isArray(delta[field]), field);
        assert.ok(!JSON.stringify(delta).includes('SYNTHETIC'));
        store.importResult(account.id, delta); deltas.push(delta);
        if (delta.shipments.some(parcel => parcel.logisticsState === 'ok')) {
          firstComplete ??= fixture.completed.length;
          assert.ok(store.snapshot([account.id]).shipments.some(parcel => parcel.logisticsEvents.length));
          assert.equal(new Set(delta.shipments.map(parcel => parcel.platformOrderId)).size, 1);
          assert.deepEqual(delta.orders, []);
        }
      },
    });
    assert.equal(result.shipments.length, 27);
    assert.equal(new Set(fixture.calls).size, 27);
    assert.ok(firstComplete < 27);
    assert.equal(deltas.reduce((count, delta) => count + delta.orders.length, 0), 27);
    assert.equal(store.snapshot([account.id]).shipments.length, 27);
    assert.equal(fixture.maximum, platform === 'jd' ? 1 : 2);
  });

  test(`${platform} also completes all 27 active orders absent from the current lists`, async () => {
    const fixture = network(platform, { listed: false });
    const knownOrders = ids(27).map(platformOrderId => ({ platformOrderId, orderDateOrigin: 'detail',
      shipments: [{ waybillNo: `A-${platformOrderId}`, status: 'transit' }] }));
    const result = await createCollector({ now: () => NOW, fetchImpl: fixture.fetchImpl })({ platform }, cookie, { knownOrders });
    assert.equal(result.orders.length, 0);
    assert.equal(result.shipments.length, 27);
    assert.equal(new Set(fixture.calls).size, 27);
  });

  test(`${platform} checkpoint replay reapplies complete serializable deltas without refetching logistics`, async () => {
    const fixture = network(platform, { count: 3 }), cache = new Map(), replayed = [];
    const runLogistics = async (items, worker, { stage, concurrency, key, onResult }) => {
      assert.equal(concurrency, platform === 'jd' ? 1 : 2);
      const results = [];
      for (const [index, item] of items.entries()) {
        const identity = `${stage}:${key(item)}`;
        if (!cache.has(identity)) cache.set(identity, JSON.parse(JSON.stringify(await worker(item))));
        const result = structuredClone(cache.get(identity));
        await onResult(result, item, index); results.push(result);
      }
      return results;
    };
    const collect = createCollector({ now: () => NOW, fetchImpl: fixture.fetchImpl });
    const first = await collect({ platform }, cookie, { runLogistics, durableLogistics: true });
    const requestCount = fixture.calls.length;
    const second = await collect({ platform }, cookie, { runLogistics, durableLogistics: true, onProgress: delta => replayed.push(delta) });
    assert.equal(fixture.calls.length, requestCount);
    assert.deepEqual(second, first);
    assert.equal(replayed.filter(delta => delta.shipments.some(parcel => parcel.logisticsState === 'ok')).length, 3);
  });

  for (const failure of [503, 'TimeoutError']) test(`${platform} durable workers expose ${failure} for retry and recover on the next attempt`, async () => {
    let failed = false, retried = 0;
    const fixture = network(platform, { count: 1, fail: () => {
      if (failed) return;
      failed = true;
      if (typeof failure === 'number') return new Response('', { status: failure });
      throw new DOMException('Synthetic timeout', failure);
    } });
    const runLogistics = async (items, worker, { onResult }) => {
      const results = [];
      for (const [index, item] of items.entries()) {
        let result;
        try { result = await worker(item); }
        catch (error) {
          assert.equal(typeof error.code === 'string' ? error.code : error.name, failure === 503 ? 'UPSTREAM_ERROR' : failure);
          retried++; result = await worker(item);
        }
        await onResult(result, item, index); results.push(result);
      }
      return results;
    };
    const result = await createCollector({ now: () => NOW, fetchImpl: fixture.fetchImpl })({ platform }, cookie, { runLogistics, durableLogistics: true });
    assert.equal(retried, 1);
    assert.equal(result.shipments[0].logisticsState, 'ok');
  });
}

const knownTransit = platformOrderId => ({ platformOrderId, orderStatus: '待收货', orderDateOrigin: 'detail', orderDatePrecision: 'second',
  shipments: [{ waybillNo: `A-${platformOrderId}`, status: 'transit', logisticsState: 'ok', logisticsCheckedAt: NOW, logisticsDetailCheckedAt: NOW,
    logisticsEvents: [{ time: NOW, timePrecision: 'second', description: '运输中' }] }] });

test('evening transit reuses complete details for three hours, but does not postpone a pre-evening check', async () => {
  const evening = NOW + 8 * 3600000;
  const knownOrders = ids(2).map(knownTransit);
  for (const [index, order] of knownOrders.entries()) {
    const checked = evening - index * 60000;
    Object.assign(order.shipments[0], { logisticsDetailCheckedAt: checked, logisticsCheckedAt: checked });
  }
  for (const minute of [120, 179, 180]) {
    const fixture = network('jd', { count: 2 });
    const collect = createCollector({ fetchImpl: fixture.fetchImpl, now: () => evening + minute * 60000 });
    await collect({ platform: 'jd' }, cookie, { knownOrders, automatic: true });
    assert.deepEqual(fixture.calls.sort(), minute === 180 ? ids(2) : ['order-1']);
  }
});

test('new, missing, changed, urgent, uncertain or split orders get details even during the reuse window', async () => {
  const knownOrders = ids(11).map(knownTransit);
  const parcel = index => knownOrders[index].shipments[0];
  knownOrders[1].orderStatus = '待发货';
  parcel(2).logisticsEvents[0].description = '快递员正在派送中';
  parcel(3).logisticsState = 'error';
  parcel(4).logisticsTruncated = true;
  parcel(5).logisticsDetailCheckedAt = 0;
  parcel(6).logisticsEvents = [];
  parcel(7).logisticsEvents[0].time = NOW + 1;
  parcel(8).waybillVerification = 'unverified';
  knownOrders[9].shipments.push({ ...parcel(9), waybillNo: 'sibling', arrivalAt: NOW });
  parcel(10).pickupCode = '123456';
  knownOrders.push(knownTransit('outside-list'));
  const fixture = network('jd', { count: 12 });
  const collect = createCollector({ fetchImpl: fixture.fetchImpl, now: () => NOW + 900000 });
  await collect({ platform: 'jd' }, cookie, { knownOrders, automatic: true });
  assert.deepEqual(fixture.calls.sort(), [...ids(12).slice(1), 'outside-list'].sort());
});

test('a Taobao pickup tip overrides a recent transit check for that order alone', async () => {
  const tips = { 'comServiceTips_order-1': { fields: { singleLineRiceText: [{ richStr: '取件码 123456' }] } } };
  const fixture = network('taobao', { count: 2, tips });
  const collect = createCollector({ fetchImpl: fixture.fetchImpl, now: () => NOW + 900000 });
  await collect({ platform: 'taobao' }, cookie, { knownOrders: ids(2).map(knownTransit), automatic: true });
  assert.deepEqual(fixture.calls, ['order-1']);
});

test('PDD detects a changed waybill and delivery notice even when the order state still says 待收货', async () => {
  const pddFields = {
    'order-0': { refund_status: 0 }, 'order-1': { tracking_number: 'NEW-1234' }, 'order-2': { shipping_status_text: '派送中' },
    'order-3': { shipping_list: [{ tracking_number: 'A-order-3', shipping_status_text: '派送中' }] },
  };
  const fixture = network('pdd', { count: 4, pddFields });
  const collect = createCollector({ fetchImpl: fixture.fetchImpl, now: () => NOW + 900000 });
  const knownOrders = ids(4).map(knownTransit);
  knownOrders[0].refundStatus = '0';
  const result = await collect({ platform: 'pdd' }, cookie, { knownOrders, automatic: true });
  assert.deepEqual(fixture.calls.sort(), ids(4).slice(1));
  assert.equal(result.shipments.some(parcel => parcel.platformOrderId === 'order-0'), false);
});

test('Taobao starts PC tracking for a ready order while a peer SSR request is still pending', async () => {
  const fixture = network('taobao', { count: 2 });
  let release, pending = false, pipelined = false;
  const blocked = new Promise(resolve => { release = resolve; });
  const fetchImpl = async (url, options) => {
    const target = new URL(url), id = target.searchParams.get('bizOrderId');
    if (target.hostname === 'pages-g.m.taobao.com' && id === 'order-1') { pending = true; await blocked; pending = false; }
    if (target.hostname === 'buyertrade.taobao.com' && id === 'order-0') { pipelined = pending; release(); }
    return fixture.fetchImpl(url, options);
  };
  await createCollector({ now: () => NOW, fetchImpl })({ platform: 'taobao' }, cookie);
  assert.equal(pipelined, true);
});

test('rate limiting retains a bounded Retry-After delay for seconds and HTTP dates', async () => {
  for (const [header, lower, upper] of [['12', 12000, 12000], ['99999', 900000, 900000], [new Date(Date.now() + 60000).toUTCString(), 58000, 60000]]) {
    await assert.rejects(platformRequest('https://api.m.jd.com/api', cookie, {
      fetchImpl: async () => new Response('', { status: 429, headers: { 'Retry-After': header } }),
    }), error => error.code === 'UPSTREAM_RATE_LIMITED' && error.retryAfterMs >= lower && error.retryAfterMs <= upper);
  }
});

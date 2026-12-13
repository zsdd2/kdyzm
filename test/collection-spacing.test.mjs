import test from 'node:test';
import assert from 'node:assert/strict';
import { createCollectionSpacing } from '../src/collection-spacing.mjs';
import { createCollector } from '../src/collectors.mjs';

const MIDNIGHT = Date.parse('2026-12-14T00:00:00+08:00');
const FIXED_NOW = MIDNIGHT - 12 * 3600000;
const jd = { success: true, data: { orderList: [], totalNum: 0 } };
const fixtures = [
  ['jd', 3000, 'thor=SYNTHETIC', jd],
  ['pdd', 2000, 'pdd_user_id=SYNTHETIC', { orders: [], has_more: false }],
  ['taobao', 2000, '_m_h5_tk=SYNTHETIC_1794300000', { ret: ['SUCCESS'], data: { result: { mainOrders: [] }, data: {} } }],
];

for (const [platform, interval, cookie, body] of fixtures) {
  test(`${platform} spaces automatic requests across concurrent accounts and all pages`, async () => {
    let time = FIXED_NOW;
    const now = () => time;
    const spacing = createCollectionSpacing({ now, wait: async ms => { time += ms; } });
    const starts = [];
    const collect = createCollector({ now, spacing, fetchImpl: async () => {
      starts.push(time);
      return Response.json(body);
    } });
    await Promise.all(['one', 'two', 'three'].map(id => collect({ id, platform }, cookie, { automatic: true })));
    assert.ok(starts.length >= 3);
    assert.deepEqual(starts, starts.map((_, i) => FIXED_NOW + interval * i));
  });
}

test('a slow fetch holds its own platform queue while manual and other platform requests bypass it', async () => {
  let time = FIXED_NOW;
  const now = () => time;
  const spacing = createCollectionSpacing({ now, wait: async ms => { time += ms; } });
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  const calls = [];
  const collect = createCollector({ now, spacing, fetchImpl: async (url, init) => {
    const cookie = init.headers.Cookie;
    calls.push([cookie, time]);
    if (cookie === 'thor=slow') {
      started.resolve();
      await first.promise;
    }
    return Response.json(new URL(url).hostname === 'api.m.jd.com' ? jd : { orders: [], has_more: false });
  } });
  const run = (id, automatic = true) => collect({ platform: 'jd' }, `thor=${id}`, { automatic });
  const slow = run('slow');
  await started.promise;
  const queued = run('queued');
  await run('manual', false);
  await collect({ platform: 'pdd' }, 'pdd_user_id=other', { automatic: true });
  assert.deepEqual(calls.slice(0, 3), [['thor=slow', FIXED_NOW], ['thor=manual', FIXED_NOW], ['pdd_user_id=other', FIXED_NOW]]);
  assert.equal(calls.some(([cookie]) => cookie === 'thor=queued'), false);
  time = FIXED_NOW + 9000;
  first.resolve();
  await Promise.all([slow, queued]);
  assert.deepEqual(calls.at(-1), ['thor=queued', FIXED_NOW + 9000]);
});

for (const code of ['COLLECTION_QUIET', 'ACCOUNT_DISABLED', 'ACCOUNT_CHANGED', 'SERVICE_STOPPING']) {
  test(`waiting for a JD detail rechecks ${code} before network dispatch or accounting`, async () => {
    let time = code === 'COLLECTION_QUIET' ? MIDNIGHT - 1 : FIXED_NOW;
    let blocked = false, requests = 0, counted = 0;
    const now = () => time;
    const spacing = createCollectionSpacing({ now, wait: async ms => { time += ms; blocked = true; } });
    const collect = createCollector({ now, spacing, fetchImpl: async () => {
      requests++;
      return Response.json({ success: true, data: { totalNum: 1, orderList: [{ orderId: 'one', statusInfo: { orderStateName: '待收货' } }] } });
    } });
    await assert.rejects(collect({ platform: 'jd' }, 'thor=SYNTHETIC', {
      automatic: true,
      onPlatformRequest: () => { counted++; },
      beforePlatformRequest: () => {
        if (blocked && code !== 'COLLECTION_QUIET') throw Object.assign(new Error(code), { code });
      },
    }), { code });
    assert.equal(requests, 1);
    assert.equal(counted, 1);
  });
}

test('an unsuccessful attempt reserves the gap but leaves the full HTTP timeout for the next request', async t => {
  let time = FIXED_NOW;
  const now = () => time;
  // The first timer wakes one millisecond early.
  const spacing = createCollectionSpacing({ now, wait: async ms => { time += ms > 1 ? ms - 1 : ms; } });
  const timers = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => { timers.push([time, ms]); return timeout(ms); });
  const collect = createCollector({ now, spacing, fetchImpl: (_url, { signal }) => {
    assert.equal(signal.aborted, false);
    if (time === FIXED_NOW) throw new Error('offline');
    return Response.json(jd);
  } });
  const run = () => collect({ platform: 'jd' }, 'thor=SYNTHETIC', { automatic: true });
  await assert.rejects(run(), /offline/);
  time += 500;
  await run();
  assert.deepEqual(timers, [[FIXED_NOW, 20000], [FIXED_NOW + 3000, 20000]]);
});

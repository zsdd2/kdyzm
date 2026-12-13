import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createCollectionTraffic } from '../src/collection-traffic.mjs';
import { createCollector } from '../src/collectors.mjs';

const MIDNIGHT = Date.parse('2026-12-13T00:00:00+08:00');
const DAY = 86400000;
const FIXED_NOW = MIDNIGHT + DAY / 2;
const empty = { automatic: 0, manual: 0, foreground: 0, total: 0 };

function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return db;
}

test('daily counts survive reinitialization, separate accounts at Beijing midnight and expire after 30 days', t => {
  const db = database(t);
  const traffic = createCollectionTraffic(db);
  const account = 'synthetic-account';
  assert.deepEqual(traffic.summary(account, MIDNIGHT), empty);
  traffic.record(account, MIDNIGHT - 1, 'automatic');
  traffic.record(account, MIDNIGHT, 'manual');
  traffic.record(account, FIXED_NOW, 'foreground');
  traffic.record(account, FIXED_NOW, 'automatic');
  traffic.record(account, FIXED_NOW, 'automatic');
  traffic.record('other', FIXED_NOW, 'manual');
  const reopened = createCollectionTraffic(db);
  assert.deepEqual(reopened.summary(account, MIDNIGHT - 1), { ...empty, automatic: 1, total: 1 });
  assert.deepEqual(reopened.summary('other', MIDNIGHT), { ...empty, manual: 1, total: 1 });
  assert.deepEqual(reopened.summary(account, MIDNIGHT), { automatic: 2, manual: 1, foreground: 1, total: 4 });
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM collection_traffic').all()), /synthetic-account|other/);
  reopened.record('other', MIDNIGHT + 29 * DAY, 'manual');
  assert.deepEqual(reopened.summary(account, MIDNIGHT - 1), empty);
  assert.equal(reopened.summary(account, MIDNIGHT).total, 4);
});

const platforms = {
  jd: { cookie: 'thor=SYNTHETIC', body: { success: true, data: { orderList: [], totalNum: 0 } } },
  pdd: { cookie: 'pdd_user_id=SYNTHETIC', body: { orders: [], has_more: false } },
  taobao: { cookie: '_m_h5_tk=SYNTHETIC_1794300000', body: { ret: ['SUCCESS'], data: { result: { mainOrders: [] }, data: {} } } },
};

for (const [platform, { cookie, body }] of Object.entries(platforms)) {
  test(`${platform} reports each outgoing fetch once, without arguments, and excludes quiet-hour blocks`, async t => {
    const traffic = createCollectionTraffic(database(t));
    let now = MIDNIGHT;
    const observations = [], calls = [];
    const collect = createCollector({ now: () => now, maxPages: 1, fetchImpl: async () => {
      calls.push(traffic.summary(platform, now).total);
      return Response.json(body);
    } });
    const run = automatic => collect({ platform }, cookie, { automatic, onPlatformRequest: (...args) => {
      observations.push(args);
      traffic.record(platform, now, automatic ? 'automatic' : 'manual');
    } });
    await assert.rejects(run(true), { code: 'COLLECTION_QUIET' });
    assert.equal(observations.length, 0);
    assert.equal(calls.length, 0);
    await run(false);
    const manual = calls.length;
    assert.ok(manual > 0);
    now = FIXED_NOW;
    await run(true);
    assert.ok(calls.length > manual);
    assert.deepEqual(calls, calls.map((_, index) => index + 1));
    assert.deepEqual(observations, calls.map(() => []));
    assert.deepEqual(traffic.summary(platform, now), { automatic: calls.length - manual, manual, foreground: 0, total: calls.length });
  });
}

test('rejected fetches and HTTP errors count as attempts, while a broken counter never suppresses collection', async t => {
  const traffic = createCollectionTraffic(database(t));
  let attempts = 0;
  const collect = createCollector({ now: () => FIXED_NOW, fetchImpl: async () => {
    attempts++;
    if (attempts === 1) throw new Error('offline');
    if (attempts === 2) return new Response(null, { status: 429 });
    return Response.json(platforms.jd.body);
  } });
  const run = onPlatformRequest => collect({ platform: 'jd' }, platforms.jd.cookie, { onPlatformRequest });
  const count = () => traffic.record('jd', FIXED_NOW, 'foreground');
  await assert.rejects(run(count), /offline/);
  await assert.rejects(run(count), { code: 'UPSTREAM_RATE_LIMITED' });
  assert.deepEqual(traffic.summary('jd', FIXED_NOW), { ...empty, foreground: 2, total: 2 });
  await run(() => { throw new Error('unavailable'); });
  await run(async () => { throw new Error('unavailable'); });
  assert.equal(attempts, 4);
});

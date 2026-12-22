import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { RecognitionWorkflow } from '../src/recognition-workflow.mjs';
import { createRecognitionApi } from '../src/recognition-api.mjs';
import '../app-source/pickcode/core/load-core.mjs';

const FIXED_NOW = Date.parse('2026-12-21T13:00:00+08:00'), DAY = 86400000;
const ordered = FIXED_NOW - DAY, cutoff = ordered - 15 * DAY;
const device = { id: 'phone', accountIds: ['account'] };
function setup(t, platform = 'pdd') {
  let clock = FIXED_NOW, allowed = true;
  const now = () => clock, store = new Store({ filename: ':memory:', key: Buffer.alloc(32, 1), now });
  const requests = [], reviews = [];
  const workflow = new RecognitionWorkflow({ store, now, automaticEvents: false, authorizeReport: () => allowed,
    requestOrder(accountId, orderId) {
      const job = { id: `job-${requests.length}`, accountId, orderId, state: 'completed', startedAt: now(), finishedAt: now() };
      requests.push(job);
      return { job, done: Promise.resolve(job) };
    },
    async analyze(task) { reviews.push(task.sourceId); return { status: 'review', aiInvoked: false }; } });
  t.after(async () => { await workflow.close(); store.close(); });
  store.saveAccount({ platform, label: '合成账号', cookie: 'SYNTHETIC' }, 'account', true);
  const ids = ['one', 'two'];
  store.importResult('account', {
    orders: ids.map(platformOrderId => ({ platformOrderId, title: '合成', orderDate: ordered, orderDatePrecision: 'second' })),
    shipments: ids.map(platformOrderId => ({ platformOrderId, waybillNo: `bill-${platformOrderId}`, status: 'transit',
      logisticsState: 'ok', logisticsEvents: [] })),
  });
  const [first, second] = store.snapshot(['account']).shipments;
  const order = store.order(first.orderId);
  const api = createRecognitionApi({ store, workflow, now });
  const report = (id, occurredAt = cutoff, patch = {}) => ({ id, revision: 1, kind: 'unmatched_pickup', state: 'unresolved',
    sourceId: `source-${id}`, observedAt: now(), source: { station: '甲站', occurredAt },
    candidateShipmentIds: [first.id], reasonCodes: ['evidence_conflict'], ...patch });
  return { store, workflow, api, first, second, report, requests, reviews, revoke: () => { allowed = false; },
    submit: (...items) => api.submit(device, { schemaVersion: 1, items }),
    orderPatch: patch => store.db.prepare('UPDATE orders SET data=? WHERE id=?').run(JSON.stringify({ ...order, ...patch }), order.id),
    async advance(minutes) { clock += minutes * 60000; workflow.runDue(); await workflow.running; } };
}

test('one current notice survives a batch of 19 unrelated conflicts without charging their retries or reviews', async t => {
  const f = setup(t);
  const old = Array.from({ length: 19 }, (_, i) => f.report(`old-${i}`, ordered - (27 + i) * DAY));
  const batch = [...old, f.report('current', FIXED_NOW - 1000, { reasonCodes: ['insufficient_evidence'] })];
  const result = f.submit(...batch);
  assert.deepEqual(result.accepted, batch.map(({ id, revision }) => ({ id, revision })));
  assert.equal(result.issues.filter(i => i.status === 'ignored' && i.reasonCode === 'SOURCE_BEFORE_ORDER' && !i.nextRetryAt).length, 19);
  assert.deepEqual(f.submit(...batch), result);
  for (const minutes of [5, 10, 15, 0]) await f.advance(minutes);
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.reviews, ['source-current']);
  assert.equal(f.workflow.tasks().reduce((sum, task) => sum + task.retryCount, 0), 3);
});

test('stale proposal is acknowledged without moving a confirmed issue to the new order, even on replay', t => {
  const f = setup(t);
  f.submit(f.report('prior', FIXED_NOW, { candidateShipmentIds: [f.second.id] }));
  f.submit(f.report('prior', FIXED_NOW, { revision: 2, state: 'resolved', candidateShipmentIds: [f.second.id], reasonCodes: [] }));
  const [confirmed] = f.workflow.tasks();
  const stale = f.report('prior', cutoff, { revision: 4 });
  const receipt = f.submit(stale);
  assert.deepEqual(receipt.accepted, [{ id: 'prior', revision: 4 }]);
  assert.equal(receipt.issues[0].status, 'ignored');
  assert.deepEqual(f.submit(f.report('prior', FIXED_NOW, { revision: 3 })), receipt);
  assert.deepEqual(f.api.issues(device), receipt.issues);
  const [{ ignoredReport, ...retained }] = f.workflow.tasks();
  assert.equal(ignoredReport.reportRevision, 4);
  assert.deepEqual(retained, confirmed);
  assert.equal(f.submit(f.report('prior', FIXED_NOW, { revision: 5 })).issues[0].status, 'pending');
  assert.equal(f.workflow.tasks()[0].shipmentId, f.first.id);
});

test('an ignored revision is visible only within the new candidate scope', t => {
  const f = setup(t), both = { ...device, accountIds: ['account', 'other'] };
  f.store.saveAccount({ platform: 'jd', label: '合成乙', cookie: 'SYNTHETIC' }, 'other', true);
  f.store.importResult('other', { orders: [{ platformOrderId: 'three', orderDate: ordered, orderDatePrecision: 'minute' }],
    shipments: [{ platformOrderId: 'three', waybillNo: 'bill-three', status: 'transit' }] });
  const shipment = f.store.snapshot(['other']).shipments[0];
  f.submit(f.report('confirmed', FIXED_NOW));
  f.submit(f.report('confirmed', FIXED_NOW, { state: 'resolved', revision: 2 }));
  const item = f.report('confirmed', cutoff, { revision: 3, candidateShipmentIds: [shipment.id] });
  const receipt = f.api.submit(both, { schemaVersion: 1, items: [item] });
  assert.equal(receipt.issues[0].status, 'ignored');
  assert.deepEqual(f.api.issues(both, ['account']), []);
  assert.deepEqual(f.api.issues(both, ['other']), receipt.issues);
  assert.deepEqual(f.api.issues(device), []);
  assert.throws(() => f.submit(f.report('confirmed', FIXED_NOW, { revision: 4 })), { code: 'SCOPE_FORBIDDEN' });
  const other = { ...device, accountIds: ['other'] };
  assert.throws(() => f.api.submit(other, { schemaVersion: 1, items: [{ ...item, revision: 4 }] }), { code: 'SCOPE_FORBIDDEN' });
  const confirmed = { ...item, revision: 4, state: 'resolved', reasonCodes: [] };
  f.api.submit(both, { schemaVersion: 1, items: [confirmed] });
  assert.equal(f.workflow.tasks()[0].shipmentId, shipment.id);
  assert.equal(f.api.issues(other)[0].reasonCode, 'CLIENT_MATCH_CONFIRMED');
  assert.deepEqual(f.api.issues(device), []);
});

test('the POST receipt includes the newly ignored revision even after a hundred newer issues', t => {
  const f = setup(t);
  f.submit(f.report('first', FIXED_NOW));
  for (let i = 0; i < 5; i++) f.submit(...Array.from({ length: 20 }, (_, n) => f.report(`other-${i}-${n}`)));
  const response = f.submit(f.report('first', cutoff, { revision: 2 }));
  assert.equal(response.issues.length, 100);
  assert.equal(response.issues.find(i => i.id === 'first').status, 'ignored');
});

test('a stale receipt consumes no active slot and cannot bypass a full retry queue on reactivation', t => {
  const f = setup(t);
  f.store.db.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<2000)
    INSERT INTO recognition_tasks SELECT 'queue-' || n, json_object('id','queue-' || n,'status','pending') FROM ids`);
  const receipt = f.submit(f.report('old'));
  assert.equal(receipt.issues[0].status, 'ignored');
  assert.throws(() => f.submit(f.report('old', FIXED_NOW, { revision: 2 })), { code: 'RECOGNITION_QUEUE_FULL' });
  assert.deepEqual(f.api.issues(device), receipt.issues);
});

test('keep explicit conflicts, multiple candidates, missing dates and late uploads in the normal workflow', t => {
  const f = setup(t, 'jd');
  const items = [f.report('near', cutoff + 1), f.report('missing', null), f.report('unknown', 0),
    f.report('multiple', cutoff, { candidateShipmentIds: [f.first.id, f.second.id] }),
    f.report('hard', cutoff, { reasonCodes: ['code_conflict', 'evidence_conflict'] }),
    f.report('time', cutoff, { reasonCodes: ['code_time_conflict'] }), f.report('waybill', cutoff, { reasonCodes: ['code_waybill_conflict'] })];
  assert.ok(f.submit(...items).issues.every(i => i.status === 'pending'));
  for (const [id, patch] of Object.entries({ legacy: { orderDateSource: 'legacy' }, manual: { dateOverride: '2026-12-01' },
    dateOnly: { orderDatePrecision: 'day' }, missingDate: { orderDate: 0 }, longTransit: { orderDate: cutoff - DAY } })) {
    f.orderPatch(patch);
    assert.equal(f.submit(f.report(id)).issues.find(i => i.id === id).status, 'pending');
  }
});

test('recheck queued work before retry and AI; trusted date corrections and stronger evidence reopen an ignored report', async t => {
  const f = setup(t, 'taobao');
  f.orderPatch({ orderDateSource: 'legacy' });
  f.submit(f.report('queued'), f.report('pendingAI'), f.report('newReason'));
  const [, pending] = f.workflow.tasks();
  f.workflow.save({ ...pending, status: 'ai_pending', retryCount: 3 });
  f.orderPatch({ orderDatePrecision: 'minute' });
  assert.equal(f.workflow.allowAutomatic(f.first, 'station_match'), false);
  await f.advance(5);
  assert.equal(f.requests.length + f.reviews.length, 0);
  assert.ok(f.api.issues(device).every(i => i.reasonCode === 'SOURCE_BEFORE_ORDER'));
  f.submit(f.report('newReason', cutoff, { revision: 2, reasonCodes: ['station_mismatch'] }));
  f.orderPatch({ orderDate: cutoff - DAY });
  f.submit(f.report('pendingAI', cutoff, { revision: 2 }));
  assert.equal(f.api.issues(device).filter(i => i.status === 'pending' && i.retryCount === 0).length, 2);
});

test('stale filtering cannot bypass authorization, malformed evidence validation or withdrawal', t => {
  const f = setup(t), item = f.report('stale', cutoff, { reasonCodes: ['insufficient_evidence'] });
  assert.throws(() => f.api.submit({ ...device, accountIds: [] }, { schemaVersion: 1, items: [item] }), { code: 'SCOPE_FORBIDDEN' });
  assert.throws(() => f.submit({ ...item, source: { ...item.source, pickupCode: 42 } }), { code: 'INVALID_RECOGNITION_REPORT' });
  assert.equal(f.submit(item).issues[0].reasonCode, 'SOURCE_BEFORE_ORDER');
  assert.equal(f.submit({ ...item, state: 'withdrawn', revision: 2, candidateShipmentIds: [] }).issues[0].reasonCode, 'SOURCE_WITHDRAWN');
  f.orderPatch({ orderDateSource: 'legacy' });
  f.submit(f.report('queue'));
  f.revoke();
  f.orderPatch({});
  assert.equal(f.workflow.reevaluate(f.workflow.tasks()[1]).reasonCode, 'AUTHORIZATION_CHANGED');
});

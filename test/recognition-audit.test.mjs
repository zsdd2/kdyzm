import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRecognitionAudit, runSavedRecognitionAudit, safeInteraction } from '../scripts/recognition-audit.mjs';
import { Store } from '../src/store.mjs';
import { createDiagnosticApi } from '../src/diagnostic-api.mjs';
import { NOW, ARRIVAL, STATION, WRAPPED, catalog, arrivalEvent } from './fixtures/recognition-reliability.mjs';

const orderId = 'a'.repeat(32), shipmentId = 'b'.repeat(32);

test('audit distinguishes expiry, upstream failure and partial freshness in one safe account snapshot', async () => {
  const base = fixture();
  let reads = 0;
  const get = async path => {
    if (!path.endsWith('/accounts')) return base.get(path);
    reads++;
    return { accounts: [
      { platform: 'jd', status: 'expired', error: '平台登录态已失效，请在后台更新登录信息' },
      { platform: 'pdd', status: 'error', error: '平台接口暂不可用，请稍后重试', lastFullSuccessAt: 100, lastSuccessAt: 900,
        schedule: { pausedUntil: 0, nextDetailAt: 1400, today: { routine: 4, targeted: 0, label: 'private' } } },
      { platform: 'taobao', status: 'ok', warnings: ['private'], lastSuccessAt: 800 },
      { platform: 'pdd', status: 'error', error: '平台接口暂不可用，请稍后重试 private',
        schedule: { pausedUntil: 'private', today: { routine: -1, targeted: 'private' } } }
    ] };
  };
  const result = await runRecognitionAudit({ get, now: 1000 });
  assert.ok(result.report.complete);
  assert.equal(reads, 1);
  const [jd, pdd, tb, unknown] = result.report.accounts;
  assert.equal(jd.errorCode, 'ACCOUNT_EXPIRED');
  assert.equal(pdd.errorCode, 'UPSTREAM_ERROR');
  assert.deepEqual(pdd.schedule, { pausedUntil: 0, nextDetailAt: 1400, today: { routine: 4, targeted: 0 } });
  assert.deepEqual([pdd.freshnessMs, pdd.fullFreshnessMs], [100, 900]);
  assert.deepEqual([tb.hasError, tb.errorCode, tb.fullFreshnessMs, tb.warningCount], [false, 'none', null, 1]);
  assert.equal(tb.schedule, undefined);
  assert.equal(unknown.errorCode, 'unknown');
  assert.equal(unknown.schedule?.today?.routine, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private|平台接口暂不可用|平台登录态已失效/u);
});

test('audit retains fixed learning and review blockers without copying private provider text', async () => {
  const base = fixture();
  const get = async path => {
    const response = await base.get(path);
    if (path.includes('/recognition-review?')) Object.assign(response, {
      learning: { enabled: false, readinessReason: 'LOGISTICS_DISABLED', apiKey: 'private' },
      aiReviews: [{ id: 'r', taskId: 't', target: 'station_match', status: 'review',
        reasonCode: 'STATION_EVIDENCE_MISSING', aiInvoked: false, input: { candidates: [], evidence: ['private-sms'] } },
      { id: 'other', reasonCode: 'PRIVATE_PROVIDER_TEXT' }]
    });
    return response;
  };
  const { report } = await runRecognitionAudit({ get, now: 1000 });
  assert.equal(report.learning.readinessReason, 'LOGISTICS_DISABLED');
  assert.equal(report.aiReviews[0].reasonCode, 'STATION_EVIDENCE_MISSING');
  assert.equal(report.aiReviews[0].aiInvoked, false);
  assert.equal(report.aiReviews[1].reasonCode, undefined);
  assert.doesNotMatch(JSON.stringify(report), /private|PRIVATE_PROVIDER_TEXT/u);
});
function fixture({ evidenceKey = 'e1', status = 'review', version = '3.2.2', fail = '', reset = false } = {}) {
  const paths = [];
  const get = async path => {
    paths.push(path); if (path.includes(fail) && fail) throw Object.assign(new Error('private raw data'), { code: 'HTTP_401' });
    if (path.endsWith('/status')) return { serverVersion: version, scope: 'diagnostics:read' };
    if (path.endsWith('/accounts')) return { accounts: [{ id: 'private-id', platform: 'taobao', status: 'ok', cookie: 'private-cookie' }] };
    if (path.endsWith('/recognition-tasks')) return { tasks: [{ id: 't1', orderId, status, platform: 'taobao', target: 'arrival_time', retryCount: 3, updatedAt: 1000 }] };
    if (path.includes('/recognition-review?')) return { nextCursor: null, rules: { logisticsVersion: 2 }, ai: { enabled: true, autoApply: false, dailyLimit: 20 },
      samples: status === 'ignored' ? [] : [{ orderId, shipmentId, evidenceKey }] };
    if (path.includes('/orders?')) return { orders: [{ id: orderId }], nextCursor: null };
    if (path.endsWith('/orders/' + orderId)) return { order: { id: orderId, platform: 'taobao', title: 'private title' }, shipments: [{ id: shipmentId, station: 'private station', pickupCode: 'private code', logisticsEvents: [{ time: 0, description: 'private body' }] }] };
    if (path.includes('/interactions?')) {
      const params = new URL(path, 'http://local').searchParams;
      if (reset && params.has('windowId') && params.get('windowId') !== 'new-window') return { resetRequired: true };
      const after = Number(params.get('after'));
      return { resetRequired: false, windowId: reset ? 'new-window' : 'window', nextCursor: null,
        window: { firstSeq: 1, lastSeq: 2, dropped: 0, retained: 2 },
        events: after >= 2 ? [] : [{ seq: 1, source: 'device', kind: 'sync_job', result: 'error', operationId: 'c'.repeat(32), failureSummary: true },
          { seq: 2, source: 'device', kind: 'sync_job', result: 'error', operationId: 'c'.repeat(32), failureSummary: true }] };
    }
    throw new Error('unexpected request');
  };
  return { get, paths };
}
test('full audit cannot commit a stale task list after a phone report lands during order reads', async () => {
  const base = fixture(), previous = { version: 1, orders: {} };
  const notice = { id: 'private-task', orderId, shipmentId, status: 'pending', platform: 'pdd', reportRevision: 1,
    target: 'station_match', reasonCode: 'UNMATCHED_PICKUP', updatedAt: NOW, source: { fragment: 'private-text' } };
  let tasks = [];
  const get = async path => {
    if (path.endsWith('/recognition-tasks')) return { tasks };
    if (path.includes('/station-feedback?')) return { items: [], nextCursor: null };
    if (path.endsWith('/orders/' + orderId)) {
      tasks = [notice];
      return { ...await base.get(path), tasks };
    }
    return base.get(path);
  };
  const run = checkpoint => runRecognitionAudit({ get, previous, checkpoint, now: NOW, clock: () => NOW, full: true });
  const stale = await run();
  assert.equal(stale.report.complete, false);
  assert.equal(stale.report.failure, 'TASK_SNAPSHOT_CHANGED');
  assert.deepEqual(stale.cache, previous);
  assert.equal(stale.checkpoint.interactions, undefined);
  assert.doesNotMatch(JSON.stringify(stale), /private-/);
  const stable = await run(stale.checkpoint);
  assert.equal(stable.report.complete, true);
  assert.equal(stable.report.issues[0].disposition, 'open');
  assert.equal(stable.cache.interactions.after, 2);
  tasks = [{ ...notice, reportRevision: 0, orderId: 'c'.repeat(32), updatedAt: 0, status: 'resolved' }];
  assert.equal((await run()).report.failure, 'TASK_SNAPSHOT_CHANGED');
});

test('audit only retains known server recognition conflict reasons for failed requests', () => {
  const event = { source: 'server', phase: 'request', kind: 'recognition', result: 'error', status: 409,
    recognitionConflict: 'RECOGNITION_REPORT_UNKNOWN', count: 2 };
  assert.deepEqual(safeInteraction({ ...event, message: 'discard' }), event);
  for (const change of [{ recognitionConflict: 'private' }, { source: 'device' }, { status: 400 },
    { kind: 'operations' }, { result: 'success' }, { phase: 'import' }, { recognitionConflict: undefined }]) {
    assert.equal('recognitionConflict' in safeInteraction({ ...event, ...change }), false);
  }
});

test('interaction error codes retain the core timeout and interruption allowlist and discard unknown text', () => {
  for (const errorCode of ['core_timeout', 'core_interrupted', 'stage_failed']) {
    assert.deepEqual(safeInteraction({ source: 'device', errorCode, message: 'private detail' }), { source: 'device', errorCode });
  }
  assert.deepEqual(safeInteraction({ source: 'device', errorCode: 'private timeout detail', message: 'private detail' }), { source: 'device' });
});

test('incremental audit reuses unchanged details and interaction cursor; changed evidence rechecks', async () => {
  const first = await runRecognitionAudit({ get: fixture().get, now: 1000 });
  assert.equal(first.report.complete, true); assert.equal(first.report.details.length, 1);
  assert.equal(first.report.interactions.uniqueFailures, 1);
  assert.equal(JSON.stringify(first).includes('private'), false);
  const network = fixture();
  const next = await runRecognitionAudit({ get: network.get, previous: first.cache, now: 2000 });
  assert.equal(next.report.complete, true); assert.equal(next.report.details.length, 0); assert.equal(next.report.reusedOrderDetails, 1);
  assert.equal(next.report.interactions.events.length, 0); assert.equal(network.paths.some(path => path.includes('orders?')), false);
  const changed = await runRecognitionAudit({ get: fixture({ evidenceKey: 'e2' }).get, previous: next.cache, now: 3000 });
  assert.equal(changed.report.details.length, 1);
});

test('station feedback separates current failed candidates across pages from old errors on applied corrections', async () => {
  const base = fixture();
  const candidateRef = 'c'.repeat(24);
  const failed = { status: 'failed', candidateRef, failureCategory: 'AI_INVALID_RESULT', analysisAttemptCount: 1 };
  const get = async path => {
    if (!path.includes('/station-feedback?')) return base.get(path);
    return path.includes('before=0')
      ? { items: [failed, { status: 'applied', candidateRef: 'a'.repeat(24), failureCategory: 'JSON_PARSE' }], nextCursor: '6' }
      : { items: [failed, failed, { ...failed, candidateRef: 'b'.repeat(24), failureCategory: 'JSON_PARSE' },
        { status: 'failed', candidateRef: '' }, { status: 'withdrawn' }], nextCursor: null };
  };
  const { report } = await runRecognitionAudit({ get, now: NOW, full: true });
  assert.ok(report.complete);
  const feedback = report.stationFeedback;
  assert.equal(feedback.total, 7);
  assert.deepEqual(feedback.statusCounts, { failed: 5, applied: 1, withdrawn: 1 });
  assert.deepEqual(feedback.failureCounts, { AI_INVALID_RESULT: 3, JSON_PARSE: 2 });
  assert.deepEqual(feedback.failedCandidates, { total: 2, categories: { AI_INVALID_RESULT: 1, JSON_PARSE: 1 }, unlinkedRows: 1 });
  assert.equal(JSON.stringify(feedback).includes(candidateRef), false);
});

test('daily full audit reads silent recent orders again and keeps private arrival observations across runs', async () => {
  const recentId = 'd'.repeat(32), olderId = 'e'.repeat(32), archiveId = 'f'.repeat(32);
  const recentShipment = 'c'.repeat(32), cutoff = Date.parse('2026-11-04T00:00:00+08:00');
  const run = async (now, previous, arrived = false, fail = false, checkpoint) => {
    const baseline = fixture();
    const calls = [];
    const get = async path => {
      calls.push(path);
      if (path.includes('/station-feedback?')) {
        const before = new URL(path, 'http://local').searchParams.get('before');
        return before === '0'
          ? { nextCursor: '12', items: [{ kind: 'station_correction', reasonCode: 'ANALYSIS_FAILED', failureCategory: 'UNSAFE_TEXT', failureFields: ['alias', 'private-field', 'alias'], rawName: 'private-fragment' }] }
          : { nextCursor: null, items: [{ kind: 'manual_match', reasonCode: 'SHIPMENT_STATION_MISMATCH' }] };
      }
      if (path.includes('/orders?')) return { nextCursor: null, orders: [
        { id: recentId, orderDate: cutoff, archived: true },
        { id: olderId, orderDate: cutoff - 1, archived: false },
        { id: archiveId, orderDate: cutoff - 1, archived: true },
      ] };
      if (path.endsWith('/orders/' + olderId)) return { order: { id: olderId, platform: 'pdd' }, shipments: [] };
      if (path.endsWith('/orders/' + archiveId)) return { order: { id: archiveId, platform: 'pdd' }, shipments: [] };
      if (path.endsWith('/orders/' + recentId)) return {
        order: { id: recentId, platform: 'pdd', title: 'private-title' },
        shipments: [{ id: recentShipment, status: arrived ? 'arrived' : 'transit', carrier: '圆通速递', pickupCode: 'private-code',
          logisticsState: 'ok',
          pickupCycle: { id: 'private-cycle', evidenceKey: 'initial', status: 'active', startedAt: NOW - 3600000 },
          platformView: { status: arrived ? 'arrived' : 'transit', deliveryMode: arrived ? 'station' : 'unknown', station: {},
            quality: { shippedTime: { state: 'known' }, arrivalTime: { state: arrived ? 'known' : 'unknown' } },
            shippedAt: NOW - 3600000, shippedAtSource: 'platform_event', shippedAtPrecision: 'second',
            arrivalAt: arrived ? NOW + 3600000 : 0, arrivalAtSource: 'platform_event', arrivalAtPrecision: 'second' },
        }],
      };
      if (fail && path.includes('/interactions')) throw Object.assign(new Error(), { code: 'HTTP_503' });
      return baseline.get(path);
    };
    return { ...await runRecognitionAudit({ get, now, clock: () => now, previous, checkpoint, full: true }), calls };
  };
  const first = await run(NOW);
  assert.equal(first.report.complete, true);
  assert.equal(first.report.orderScope.expectedDetails, 3);
  assert.equal(first.report.details.length, 3);
  assert.equal(first.report.stationFeedback.total, 2);
  assert.deepEqual(first.report.stationFeedback.failureCounts, { UNSAFE_TEXT: 1 });
  assert.deepEqual(first.report.stationFeedback.failureFieldCounts, { alias: 1 });
  assert.doesNotMatch(JSON.stringify(first.report.stationFeedback), /private-(fragment|field)/);
  assert.equal(first.calls.some(path => path.endsWith('/orders/' + archiveId)), true);
  assert.equal(first.report.orderScope.detailReads, 4);
  assert.equal(first.report.orderScope.outsideWindowClosed, 1);
  assert.ok(first.report.eta);
  const saved = Object.values(first.cache.etaObservations).find(row => row.shippingObservedAt === NOW);
  assert.ok(saved);
  const later = NOW + 7200000;
  const failed = await run(later, first.cache, true, true);
  assert.equal(failed.report.complete, false);
  assert.deepEqual(failed.cache, first.cache);
  const second = await run(later + 1000, first.cache, true, false, failed.checkpoint);
  assert.equal(second.report.complete, true);
  assert.equal(second.report.reusedOrderDetails, 0);
  assert.ok(Object.values(second.cache.etaObservations).some(row => row.shippingObservedAt === NOW && row.arrivalObservedAt === later));
  assert.doesNotMatch(JSON.stringify(second.cache), /private-|private code|private body/);
});

test('full audit classifies every listed detail, includes unresolved archived and shared owners, and excludes closed history', async () => {
  const base = fixture(), old = NOW - 30 * 86400000;
  const ids = [...'123456789abcdef'].map(c => c.repeat(32));
  const order = i => ({ id: ids[i], platform: 'taobao', orderDate: old, archived: true });
  const parcel = { id: 's1', picked: true, waybillNo: 'private-waybill', platformView: { status: 'signed' } };
  const details = ids.map((_, i) => ({ order: order(i), shipments: [], tasks: [] }));
  details[0].shipments = [{ ...parcel, picked: false }];
  details[1].tasks = [{ status: 'ignored' }];
  details[2].tasks = [{ status: 'review' }];
  details[3].shipments = [{ ...parcel, logisticsError: 'private-source' }];
  details[4].shipments = [{ ...parcel, platformView: { quality: { station: { state: 'ambiguous' } } } }];
  details[5].shipments = [{ ...parcel, waybillVerification: 'unverified' }];
  details[6].shipments = [{ ...parcel, platformView: { status: 'arrived', deliveryMode: 'station' } }];
  details[7].shipments = [{ ...parcel, platformView: { status: 'returned' } }];
  details[8].order.sharedShipmentIds = ['shared'];
  details[8].order.archived = false;
  details[9].shipments = [{ ...parcel, id: 'shared' }];
  details[10].tasks = [{ status: 'resolved' }];
  details[11].shipments = [{ ...parcel, platformView: { status: 'arrived', deliveryMode: 'doorstep' } }];
  const get = async path => {
    if (path.includes('/station-feedback?')) return { items: [], nextCursor: null };
    if (path.includes('/recognition-review?')) return { samples: [], rules: {}, nextCursor: null };
    if (path.endsWith('/recognition-tasks')) return { tasks: [] };
    if (path.includes('/orders?')) {
      const more = path.endsWith('after=0');
      return { orders: (more ? details.slice(0, 8) : details.slice(8)).map(d => d.order), nextCursor: more ? 8 : null };
    }
    if (path.includes('/orders/')) return details.find(d => path.endsWith(d.order.id));
    return base.get(path);
  };
  const run = get => runRecognitionAudit({ get, now: NOW, full: true, clock: () => NOW });
  const { report } = await run(get);
  assert.equal(report.complete, true);
  assert.equal(report.orderScope.detailReads, 15);
  assert.equal(report.orderScope.expectedDetails, 10);
  assert.equal(report.orderScope.outsideWindowClosed, 5);
  assert.deepEqual(report.details.flatMap(d => d.scopeReasons).sort(), [
    'shipment_uncollected', 'inactive_unresolved_task', 'open_task', 'logistics_evidence_gap', 'field_conflict',
    'waybill_identity_gap', 'arrived_no_code', 'returned_or_returning', 'unarchived', 'shared_parcel_owner'
  ].sort());
  assert.doesNotMatch(JSON.stringify(report), /private-source|private-waybill/);
  const failure = await run(path => {
    if (path.endsWith('/orders/' + ids[12])) throw Object.assign(new Error(), { code: 'HTTP_503' });
    return get(path);
  });
  assert.equal(failure.report.complete, false);
  assert.equal(failure.report.orderScope.detailReads, 12);
  assert.equal(failure.report.orderScope.outsideWindowClosed, undefined);
  assert.deepEqual(failure.cache, {});
});
test('pre-order notices stay in the ledger without reopening closed orders or hiding current evidence', async () => {
  const base = fixture(), old = NOW - 30 * 86400000;
  const orders = [...'abcd'].map((c, i) => ({ id: c.repeat(32), platform: 'pdd', archived: true, orderDate: i === 1 ? NOW : old }));
  const notice = { status: 'ignored', reasonCode: 'SOURCE_BEFORE_ORDER', updatedAt: NOW, target: 'station_match' };
  const tasks = orders.map(({ id }, i) => ({ ...notice, id: `notice-${i}`, orderId: id }));
  tasks.push({ ...notice, id: 'inactive', orderId: orders[3].id, reasonCode: 'SOURCE_INACTIVE', updatedAt: old });
  const get = async path => {
    if (path.includes('/station-feedback?')) return { items: [], nextCursor: null };
    if (path.includes('/recognition-review?')) return { samples: [], rules: {}, nextCursor: null };
    if (path.endsWith('/recognition-tasks')) return { tasks };
    if (path.includes('/orders?')) return { orders, nextCursor: null };
    if (path.includes('/orders/')) {
      const order = orders.find(o => path.endsWith(o.id));
      const station = { conflict: order === orders[2] };
      const parcel = { id: order.id, picked: true, waybillNo: 'private', platformView: { status: 'signed', station } };
      return { order, shipments: [parcel], tasks: tasks.filter(t => t.orderId === order.id) };
    }
    return base.get(path);
  };
  const { report } = await runRecognitionAudit({ get, now: NOW, full: true, clock: () => NOW });
  assert.equal(report.complete, true);
  assert.equal(report.orderScope.detailReads, 4);
  assert.equal(report.issues.filter(i => i.disposition === 'excluded_before_order').length, 4);
  assert.equal(report.issues.filter(i => i.disposition === 'inactive_unresolved').length, 1);
  assert.equal(report.orderScope.outsideWindowClosed, 1);
  assert.deepEqual(report.details.flatMap(d => d.scopeReasons).sort(),
    ['field_conflict', 'inactive_unresolved_task', 'recent', 'review_or_task_reference']);
});

test('a newer rejected candidate is visible beside the original confirmation without inflating the task ledger', async () => {
  const base = fixture();
  const notice = { id: 'private-task', status: 'ignored', reasonCode: 'SOURCE_BEFORE_ORDER', reportRevision: 3,
    orderId: 'private-order', shipmentId: 'private-parcel', source: { fragment: 'private-notice' }, retryCount: 0, aiAttempts: 0 };
  const prior = { id: notice.id, orderId, status: 'resolved', reasonCode: 'CLIENT_MATCH_CONFIRMED', reportRevision: 2, updatedAt: NOW };
  const direct = { ...notice, id: 'direct', orderId, shipmentId, updatedAt: NOW };
  const run = async ignoredReport => runRecognitionAudit({ now: NOW, get: path => path.endsWith('/recognition-tasks')
    ? { tasks: [{ ...prior, ignoredReport }, direct] } : base.get(path) });
  const { report, cache } = await run(notice);
  assert.ok(report.complete);
  assert.deepEqual(report.issues.map(t => t.disposition), ['verified_resolved', 'excluded_before_order']);
  assert.equal(report.preOrderNotices.total, 2);
  assert.equal(report.preOrderNotices.withPriorConfirmation, 1);
  const [later, other] = report.preOrderNotices.items;
  assert.equal(later.taskRef, report.issues[0].taskRef);
  assert.notEqual(later.orderRef, report.issues[0].orderRef);
  assert.equal(later.revision, 3);
  assert.ok(later.keptConfirmation && !other.keptConfirmation);
  assert.doesNotMatch(JSON.stringify([report, cache]), /private/);
  for (const invalid of [{ reportRevision: 2 }, { id: 'other' }, { reasonCode: 'SOURCE_INACTIVE' }, { status: 'resolved' }]) {
    const next = await run({ ...notice, ...invalid });
    assert.deepEqual(next.report.preOrderNotices.items, [other]);
  }
});

test('inactive issues remain unresolved and version changes recheck recently closed evidence', async () => {
  const first = await runRecognitionAudit({ get: fixture().get, now: 1000 });
  const inactive = await runRecognitionAudit({ get: fixture({ status: 'ignored' }).get, previous: first.cache, now: 2000 });
  assert.equal(inactive.report.activeSamples, 0); assert.equal(inactive.report.issues[0].disposition, 'inactive_unresolved');
  const upgraded = await runRecognitionAudit({ get: fixture({ status: 'ignored', version: '3.2.3' }).get, previous: inactive.cache, now: 3000 });
  assert.equal(upgraded.report.details.length, 1);
  const weekly = await runRecognitionAudit({ get: fixture({ status: 'ignored', version: '3.2.3' }).get, previous: upgraded.cache, now: 8 * 86400000 });
  assert.equal(weekly.report.orderPages, 1); assert.equal(weekly.report.details.length, 0);
});

test('routine detail reads prioritize the last 15 days but preserve active and unresolved older evidence', async () => {
  const day = 86400000, now = Date.parse('2026-11-20T09:30:00+08:00');
  const [old, closed, active, open, boundary, justOutside, newest, fallback, fourth] = [...'123456789'].map(value => value.repeat(32));
  const paths = [];
  const network = fixture();
  const get = async path => {
    paths.push(path);
    if (path.includes('/recognition-review?')) return { nextCursor: null, rules: {}, samples: [{ orderId: active }, {}] };
    if (path.endsWith('/recognition-tasks')) return { tasks: [{ id: 'closed', orderId: closed, status: 'ignored', updatedAt: now - 16 * day },
      { id: 'open', orderId: open, status: 'review', updatedAt: now - 16 * day }] };
    if (path.includes('/orders?')) return { nextCursor: null, orders: [
      { id: old, orderDate: now - 25 * day }, { id: closed, orderDate: now - 16 * day },
      { id: active, orderDate: now - 20 * day }, { id: open, orderDate: now - 20 * day },
      { id: justOutside, orderDate: now - 15 * day - 1 }, { id: boundary, orderDate: now - 15 * day },
      { id: newest, orderDate: now - day }, { id: fallback, firstSeenAt: now - 2 * day }, { id: fourth, orderDate: now - 15 * day }
    ] };
    if (path.includes('/orders/')) return { order: { id: path.split('/').at(-1), platform: 'taobao' }, shipments: [] };
    return network.get(path);
  };
  const { report } = await runRecognitionAudit({ get, now });
  assert.equal(report.complete, true);
  assert.deepEqual(paths.filter(path => path.includes('/orders/')).map(path => path.split('/').at(-1)), [active, open, newest, fallback, boundary]);
  assert.deepEqual(report.orderScope, { recentDays: 15, legacySamplesWithoutOrder: 1, olderClosedTasksSkipped: 1, recentSampleOrders: 3 });
  assert.equal(report.issues.find(issue => issue.status === 'ignored').disposition, 'inactive_unresolved');
});
test('partial audit never advances cache and window reset is explicitly incomplete coverage', async () => {
  const first = await runRecognitionAudit({ get: fixture().get, now: 1000 });
  const failed = await runRecognitionAudit({ get: fixture({ fail: 'interactions' }).get, previous: first.cache, now: 2000 });
  assert.equal(failed.report.complete, false); assert.equal(failed.report.failure, 'HTTP_401'); assert.deepEqual(failed.cache, first.cache);
  assert.equal(JSON.stringify(failed).includes('private'), false);
  const reset = await runRecognitionAudit({ get: fixture({ reset: true }).get, previous: first.cache, now: 3000 });
  assert.equal(reset.report.complete, false); assert.equal(reset.report.interactions.coverageGap, true);
  assert.deepEqual(reset.cache, first.cache);
  assert.deepEqual(reset.checkpoint.interactions, { windowId: 'new-window', after: 2 });
  const network = fixture({ reset: true });
  const next = await runRecognitionAudit({ get: network.get, previous: reset.cache, checkpoint: reset.checkpoint, now: 4000 });
  assert.equal(next.report.complete, true);
  assert.equal(next.report.interactions.resumedAfterGap, true);
  assert.deepEqual(network.paths.filter(path => path.includes('interactions?')), ['/v1/diagnostics/interactions?limit=100&after=2&windowId=new-window']);
});

test('retained gaps include first-time reads; malformed interaction pages cannot advance the recovery cursor', async () => {
  const base = fixture();
  const previous = { interactions: { windowId: 'window', after: 2 } };
  const page = { windowId: 'window', resetRequired: false, window: { firstSeq: 5, lastSeq: 6 }, events: [{ seq: 5 }, { seq: 6 }], nextCursor: null };
  const run = (response, cache) => runRecognitionAudit({
    get: path => path.includes('/interactions?') ? response : base.get(path), previous: cache, now: NOW
  });
  for (const cache of [previous, {}]) {
    const gap = await run(page, cache);
    assert.equal(gap.report.complete, false);
    assert.equal(gap.report.interactions.coverageGap, true);
    assert.deepEqual(gap.cache, cache);
    assert.deepEqual(gap.checkpoint.interactions, { windowId: 'window', after: 6 });
  }
  for (const invalid of [{ events: [{ seq: 5 }] }, { events: [{ seq: 6 }] }, { nextCursor: 99 }, { windowId: 'another' }]) {
    const result = await run({ ...page, ...invalid }, previous);
    assert.equal(result.report.complete, false);
    assert.deepEqual(result.cache, previous);
    assert.equal(result.checkpoint?.interactions, undefined);
  }
});
test('diagnostic redaction only keeps fixed categories, hashes, booleans and numbers', () => {
  assert.deepEqual(safeInteraction({ source: 'device', stage: 'private-message', token: 'secret', operationId: 'customer-order', durationCapped: true }), { source: 'device', durationCapped: true });
});

test('a reset response retains its first batch; a receding last sequence cannot turn a later page into a complete read', async () => {
  const base = fixture(), previous = { interactions: { windowId: 'old', after: 1 } };
  const run = responses => runRecognitionAudit({ previous, now: NOW,
    get: path => path.includes('/interactions?') ? responses.shift() : base.get(path) });
  const page = { resetRequired: true, windowId: 'new', window: { firstSeq: 1, lastSeq: 4 }, nextCursor: 2, events: [{ seq: 1 }, { seq: 2 }] };
  const end = { ...page, resetRequired: false, nextCursor: null, events: [{ seq: 3 }, { seq: 4 }] };
  const completed = await run([page, end]);
  assert.deepEqual(completed.report.interactions.events.map(event => event.seq), [1, 2, 3, 4]);
  assert.deepEqual(completed.checkpoint.interactions, { windowId: 'new', after: 4 });
  const partial = await run([page, { ...end, window: { firstSeq: 1, lastSeq: 3 }, events: [{ seq: 3 }] }]);
  assert.deepEqual(partial.report.interactions.events.map(event => event.seq), [1, 2]);
  assert.equal(partial.report.failure, 'AUDIT_INCOMPLETE');
  assert.equal(partial.checkpoint.interactions, undefined);
});

test('a same-day recovery preserves the failed report and events on disk, then retires the checkpoint', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'recognition-audit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const day = '2026-12-10';
  const run = (now, reset) => runSavedRecognitionAudit({ directory, day, now, get: fixture({ reset }).get });
  const cacheFile = join(directory, 'recognition-audit-cache.json');
  const checkpointFile = join(directory, 'recognition-audit-checkpoint.json');
  await run(NOW);
  const initial = readFileSync(cacheFile, 'utf8');
  const failed = await run(NOW + 1, true);
  assert.equal(failed.report.complete, false);
  assert.equal(initial, readFileSync(cacheFile, 'utf8'));
  assert.doesNotMatch(readFileSync(checkpointFile, 'utf8'), /private|events|issues|orders/);
  const next = await run(NOW + 2, true);
  assert.equal(next.report.complete, true);
  assert.equal(next.report.interactions.events.length, 0);
  const archived = JSON.parse(readFileSync(join(directory, next.report.priorIncompleteReports[0]), 'utf8'));
  assert.equal(archived.interactions.events.length, 2);
  assert.equal(archived.interactions.coverageGap, true);
  assert.equal(existsSync(checkpointFile), false);
  const again = await run(NOW + 3, true);
  assert.deepEqual(again.report.priorIncompleteReports, next.report.priorIncompleteReports);
});

test('a process exiting with the write reservation releases it; concurrent stale runs cannot replace the result', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'recognition-audit-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', [
    "import { DatabaseSync } from 'node:sqlite'",
    'const db = new DatabaseSync(process.argv[1])',
    "db.exec('BEGIN IMMEDIATE')",
    'process.exit(23)'
  ].join(';'), join(directory, 'recognition-audit-lock.sqlite')]);
  assert.equal(child.status, 23);
  const run = now => runSavedRecognitionAudit({ get: fixture().get, directory, day: '2026-12-10', now });
  const [a, b] = await Promise.allSettled([run(NOW), run(NOW + 1)]);
  assert.equal(a.value.report.complete, true);
  assert.match(b.reason.message, /Concurrent audit/);
  assert.equal((await run(NOW + 2)).report.complete, true);
});

test('filtered diagnostic lists may have empty pages; backward cursors and a broken feedback continuation fail the audit', async () => {
  const base = fixture();
  const run = (endpoint, response) => runRecognitionAudit({ previous: {}, now: NOW, full: true, get: path => {
    const url = new URL(path, 'http://local');
    if (url.pathname.endsWith('/' + endpoint)) return response(url.searchParams);
    if (url.pathname.endsWith('/station-feedback')) return { items: [], nextCursor: null };
    return base.get(path);
  } });
  for (const [endpoint, key] of [['orders', 'orders'], ['recognition-review', 'samples']]) {
    const next = { 0: 4, 4: 3, 3: null };
    const partial = await run(endpoint, params => ({ [key]: [], nextCursor: next[params.get('after')] }));
    assert.equal(partial.report.complete, false);
    assert.deepEqual(partial.cache, {});
    const item = key === 'orders' ? { id: orderId } : { orderId, shipmentId };
    const duplicate = await run(endpoint, params => ({ [key]: [item], nextCursor: params.get('after') === '0' ? 1 : null }));
    assert.equal(duplicate.report.complete, false);
    assert.deepEqual(duplicate.cache, {});
  }
  const feedback = (first, second) => run('station-feedback', params => {
    const before = params.get('before');
    if (before === '0') return { items: [], nextCursor: first };
    if (before === first) return second();
    return { items: [], nextCursor: null };
  });
  assert.equal((await feedback('4', () => ({ items: [], nextCursor: '3' }))).report.complete, true);
  assert.equal((await feedback('4', () => ({ items: [], nextCursor: '5' }))).report.complete, false);
  const unavailable = () => { throw Object.assign(new Error('unavailable'), { code: 'HTTP_404' }); };
  assert.equal((await feedback('4', unavailable)).report.failure, 'HTTP_404');
  assert.equal((await run('station-feedback', unavailable)).report.stationFeedback.available, false);
});

test('task aggregate counts remain full while detail coverage explicitly reports the retained limit', async () => {
  const network = fixture(), get = async path => path.endsWith('/recognition-tasks')
    ? { tasks: Array.from({ length: 100 }, (_, index) => ({ id: `t${index}`, status: 'review' })),
      groups: [{ platform: 'jd', contentKind: 'logistics', target: 'arrival_time', methodId: 'jd.arrival', methodVersion: 2, total: 101, states: { review: 101 } }] }
    : network.get(path);
  const { report } = await runRecognitionAudit({ get, now: 1000 });
  assert.equal(report.complete, true); assert.equal(report.taskCounts.review, 101);
  assert.deepEqual(report.taskDetailCoverage, { returned: 100, total: 101, limited: true, ledgerIsFullCurrentState: false });
});

test('real diagnostic projection distinguishes stored zero from effective alias and dispatch times', async t => {
  for (const platform of ['pdd', 'taobao']) {
    let stations = [];
    const store = new Store({ key: Buffer.alloc(32, 8), now: () => NOW, getLogisticsRules: () => globalThis.PickCodeLogistics.defaults(), getStationRules: () => ({ stations }) });
    t.after(() => store.close());
    store.saveAccount({ platform, label: 'synthetic', cookie: 'SYNTHETIC' }, 'fixture', true);
    store.importResult('fixture', { orders: [{ platformOrderId: 'synthetic', orderDate: ARRIVAL - 86400000 }], shipments: [{
      platformOrderId: 'synthetic', waybillNo: 'SYNTHETIC', status: 'arrived', station: WRAPPED, logisticsState: 'ok', logisticsCheckedAt: NOW,
      logisticsEvents: [arrivalEvent(platform), { time: ARRIVAL - 1000, timePrecision: 'second', description: '测试邮政已收取快件' }] }] });
    const row = store.snapshot(['fixture']).shipments[0], stored = store.shipment(row.id);
    Object.assign(stored, { station: WRAPPED, arrivalAt: 0, arrivalAtSource: 'unknown', arrivalAtPrecision: 'unknown', shippedAt: 0, shippedAtSource: 'unknown', shippedAtPrecision: 'unknown' });
    store.db.prepare('UPDATE shipments SET data=? WHERE id=?').run(JSON.stringify(stored), row.id);
    const api = createDiagnosticApi({ store, workflow: { tasks: () => [] } });
    const network = fixture(), get = async path => {
      if (path.includes('/orders?')) return { orders: [], nextCursor: null };
      if (path.includes('/orders/')) return api.order(row.orderId);
      if (path.includes('/recognition-review?')) return { nextCursor: null, rules: {}, samples: [{ orderId: row.orderId, shipmentId: row.id, evidenceKey: 'v1' }] };
      if (path.endsWith('/recognition-tasks')) return { tasks: [] };
      return network.get(path);
    };
    let result = await runRecognitionAudit({ get, now: NOW });
    let audited = result.report.details[0].shipments[0];
    assert.equal(audited.arrivalAt, 0); assert.equal(audited.quality.arrivalTime.reasonCode, 'STATION_CONFLICT');
    stations = catalog;
    result = await runRecognitionAudit({ get, now: NOW }); audited = result.report.details[0].shipments[0];
    assert.equal(audited.arrivalAt, ARRIVAL); assert.equal(audited.arrivalAtSource, 'platform_event');
    assert.equal(audited.storedTimes.arrivalAt, 0); assert.equal(audited.quality.arrivalTime.state, 'known');
    if (platform === 'taobao') {
      assert.equal(audited.shippedAt, ARRIVAL - 1000); assert.equal(audited.storedTimes.shippedAt, 0);
    }
    assert.equal(store.shipment(row.id).arrivalAt, 0, 'diagnostic reads must not write back');
  }
});

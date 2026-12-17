import test from 'node:test';
import assert from 'node:assert/strict';
import { createInteractionDiagnostics } from '../src/interaction-diagnostics.mjs';
import { createService } from '../src/service.mjs';

const KEY = 'ab'.repeat(32);
const ADMIN = 'interaction-diagnostics-admin-token-0123456789';

test('operation summaries distinguish failed collection from available snapshot without inferring success or platform', () => {
  const ring = createInteractionDiagnostics({ capacity: 8 });
  const operationId = 'c'.repeat(32);
  ring.recordClient('first', [
    { kind: 'sync_job', phase: 'sync', result: 'error', errorCode: 'collection_failed', operationId },
    { kind: 'snapshot', phase: 'request', result: 'success', operationId },
    { kind: 'sync_job', stage: 'core_execute', result: 'success', operationId }
  ]);
  ring.recordClient('second', [{ kind: 'snapshot', phase: 'import', result: 'error', errorCode: 'stage_failed', operationId }]);
  const summary = ring.read({ limit: 1 }).operations[0];
  assert.equal(summary.collectionFailed, true);
  assert.equal(summary.snapshotRequestSucceeded, true);
  assert.equal(summary.coreExecuteSucceeded, true);
  assert.equal(summary.importFailed, false);
  assert.equal(summary.platform, 'unknown');
  assert.equal(summary.evidenceScope, 'retained_window');
  assert.deepEqual(summary.errorCodes, ['collection_failed']);
  assert.equal(ring.read().operations[1].importFailed, true);
  assert.equal(ring.read().operations[1].snapshotRequestSucceeded, false);
});

test('correlated diagnostics strictly validate metadata and deduplicate retained failure summaries', () => {
  const ring = createInteractionDiagnostics();
  const summary = { kind: 'sync_job', phase: 'sync', result: 'error', operationId: 'a'.repeat(32), appBuild: 30202,
    dataVersion: 'b'.repeat(64), stage: 'core_execute', errorCode: 'stage_failed', durationMs: 120000, durationCapped: true,
    failureSummary: true, failureCapacity: 16, failureRetained: 1, failureDropped: 0, trigger: 'passive' };
  for (const invalid of [
    { operationId: 'private-message' }, { operationId: 'a'.repeat(33) }, { appBuild: -1 }, { dataVersion: 'private-order' },
    { stage: 'SQLite error with user data' }, { errorCode: 'private error' }, { durationCapped: 'true' },
    { durationCapped: true, durationMs: 1 }, { failureSummary: 'true' }, { result: 'success' }, { errorCode: 'none' },
    { failureCapacity: 0 }, { failureRetained: 129 }, { failureDropped: 10001 }, { message: 'private sms' }
  ]) assert.throws(() => ring.recordClient('device-a', [{ ...summary, ...invalid }]), /无效|字段/);
  assert.deepEqual(ring.recordClient('device-a', [summary, summary]), { accepted: 2 });
  assert.equal(ring.read().events.length, 1);
  assert.deepEqual(ring.recordClient('device-a', [summary]), { accepted: 1 });
  ring.recordClient('device-b', [summary]);
  assert.equal(ring.read().events.length, 2);
  assert.deepEqual(Object.fromEntries(Object.keys(summary).map(key => [key, ring.read().events[0][key]])), summary);
  assert.equal(JSON.stringify(ring.read()).includes('device-a'), false);
  // v1 events remain valid and keep their original shape.
  ring.recordClient('device-a', [{ kind: 'snapshot', phase: 'request', result: 'success', durationMs: 8 }]);
  assert.equal('operationId' in ring.read().events.at(-1), false);
});

test('only server recognition conflicts can carry a fixed reason', () => {
  const ring = createInteractionDiagnostics();
  const event = { phase: 'request', kind: 'recognition', status: 409, result: 'error', recognitionConflict: 'RECOGNITION_REPORT_CONFLICT' };
  assert.throws(() => ring.recordClient('device-a', [event]), /字段/);
  ring.recordServer({ ...event, recognitionConflict: 'unexpected text' });
  ring.recordServer({ ...event, kind: 'operations' });
  ring.recordServer(event);
  assert.deepEqual(ring.read().events.map(row => row.recognitionConflict), [undefined, undefined, 'RECOGNITION_REPORT_CONFLICT']);
});

test('interaction ring validates events, bounds retention, and paginates by sequence', () => {
  let current = 1000;
  const ring = createInteractionDiagnostics({ now: () => current++, capacity: 2 });
  assert.throws(() => ring.recordClient('device-a', [{ kind: 'snapshot', path: '/private' }]), /字段/);
  assert.throws(() => ring.recordClient('device-a', [{ kind: 'snapshot', status: -1 }]), /无效/);
  assert.throws(() => ring.recordClient('device-a', [{ kind: 'snapshot', durationMs: 999999 }]), /无效/);
  assert.throws(() => ring.recordClient('device-a', [{ kind: 'snapshot', phase: 'private-sms' }]), /无效/);
  assert.throws(() => ring.recordClient('device-a', [{ kind: 'sync_job', trigger: 'private-url' }]), /无效/);
  assert.throws(() => ring.recordClient('device-a', [{ kind: 'snapshot', ageMs: 604800001 }]), /无效/);
  assert.throws(() => ring.recordClient('device-a', Array.from({ length: 51 }, () => ({ kind: 'snapshot' }))), /批次/);
  ring.recordClient('device-a', [{ kind: 'snapshot', result: 'metadata_only', status: 200 }]);
  ring.recordClient('device-b', [{ kind: 'operations', result: 'accepted', ackCount: 1 }]);
  ring.recordClient('device-a', [{ kind: 'accounts', result: 'success', phase: 'import', ageMs: 125 }]);
  const first = ring.read({ limit: 1 });
  assert.equal(first.events.length, 1);
  assert.equal(first.window.retained, 2);
  assert.equal(first.window.dropped, 1);
  assert.equal(first.resetRequired, false);
  assert.ok(first.windowId);
  assert.equal(first.events[0].kind, 'operations');
  assert.equal(first.nextCursor, first.events[0].seq);
  const next = ring.read({ limit: 10, after: first.nextCursor });
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0].kind, 'accounts');
  assert.equal(next.events[0].phase, 'import');
  assert.equal(next.events[0].ageMs, 125);
  assert.equal(next.events[0].deviceKey.length, 12);
  assert.equal(JSON.stringify(next), JSON.stringify(ring.read({ limit: 10, cursor: first.nextCursor })));
  assert.equal(ring.read({ after: 500 }).resetRequired, true);
  assert.equal(ring.read({ windowId: 'restarted' }).resetRequired, true);
  assert.doesNotThrow(() => ring.recordServer({ kind: 'snapshot', result: 'not-a-result' }, 'device-a'));
});

function recordSnapshots(ring, count) {
  for (let i = 0; i < count; i++) ring.recordServer({ kind: 'snapshot', phase: 'request', result: 'not_modified', status: 304 });
}

test('the default window keeps all 930 events after the previous audit cursor across ten pages', () => {
  const ring = createInteractionDiagnostics();
  recordSnapshots(ring, 827);
  const { windowId, lastSeq } = ring.stats();
  recordSnapshots(ring, 930);
  let after = lastSeq;
  for (let page = 0; page < 10; page++) {
    const result = ring.read({ windowId, after, limit: 100 });
    assert.equal(result.resetRequired, false);
    assert.equal(result.events[0].seq, after + 1);
    assert.equal(result.events.length, page === 9 ? 30 : 100);
    for (const event of result.events) assert.equal(event.seq, ++after);
    assert.equal(result.nextCursor, page === 9 ? null : after);
  }
  assert.equal(after, 1757);
  assert.equal(ring.stats().dropped, 0);
});

test('the default window forgets a failure retry key only when its summary is evicted', () => {
  const ring = createInteractionDiagnostics();
  const summary = { kind: 'sync_job', phase: 'sync', result: 'error', operationId: 'e'.repeat(32),
    stage: 'request', errorCode: 'network', failureSummary: true };
  ring.recordClient('device-a', [summary]);
  recordSnapshots(ring, 2047);
  assert.deepEqual(ring.recordClient('device-a', [summary]), { accepted: 1 });
  assert.deepEqual(ring.read().window, { firstSeq: 1, lastSeq: 2048, retained: 2048, dropped: 0, total: 2048 });
  recordSnapshots(ring, 1);
  ring.recordClient('device-a', [summary]);
  const page = ring.read({ after: 2049 });
  assert.deepEqual(page.window, { firstSeq: 3, lastSeq: 2050, retained: 2048, dropped: 2, total: 2050 });
  assert.equal(page.events[0].failureSummary, true);
});

async function setup(t) {
  const service = createService({ encryptionKey: KEY, adminToken: ADMIN, scheduler: false, now: () => Date.now(), log() {} });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${service.server.address().port}`;
  t.after(() => service.close());
  const request = async (path, { method = 'GET', token, admin, body, headers = {} } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(admin ? { 'x-admin-token': ADMIN } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const raw = await response.text();
    return { status: response.status, headers: response.headers, data: raw ? JSON.parse(raw) : null };
  };
  const account = service.store.saveAccount({ platform: 'taobao', label: '诊断账号', cookie: 'private-cookie', enabled: true });
  service.store.importResult(account.id, {
    orders: [{ platformOrderId: 'interaction-order', title: '诊断实体订单', orderDate: Date.now() - 60000 }],
    shipments: [{ platformOrderId: 'interaction-order', waybillNo: 'INTERACTION-WAYBILL', carrier: '测试快递', status: 'transit' }],
    warnings: []
  });
  const pairing = service.store.createPairing({ accountIds: [account.id] });
  const device = service.store.redeem(pairing.code, '诊断设备');
  const tokenResult = await request('/v1/admin/diagnostic-tokens', { method: 'POST', admin: true, body: { name: 'interaction-test' } });
  return { service, request, device, diagnosticToken: tokenResult.data.token };
}

test('device upload is isolated from read-only diagnostics and server completions are metadata-only', async t => {
  const f = await setup(t);
  const valid = await f.request('/v1/device/diagnostics', {
    method: 'POST',
    token: f.device.token,
    body: { events: [{ kind: 'snapshot', result: 'metadata_only', status: 200, durationMs: 12, mode: 'compact', count: 1 }] }
  });
  assert.equal(valid.status, 202);
  assert.deepEqual(valid.data, { accepted: 1 });
  assert.equal((await f.request('/v1/device/diagnostics', { method: 'POST', token: f.diagnosticToken, body: { events: [{ kind: 'snapshot' }] } })).status, 401);
  assert.equal((await f.request('/v1/device/diagnostics', { method: 'POST', token: f.device.token, body: { events: [{ kind: 'snapshot', secret: 'sms' }] } })).status, 400);
  assert.equal((await f.request('/v1/device/diagnostics', { method: 'POST', token: f.device.token, body: { events: [{ kind: 'snapshot', status: 600 }] } })).status, 400);
  for (let i = 0; i < 3; i++) assert.equal((await f.request('/v1/device/diagnostics', { method: 'POST', token: f.device.token, body: { events: [{ kind: 'accounts' }] } })).status, 202);
  assert.equal((await f.request('/v1/device/diagnostics', { method: 'POST', token: f.device.token, body: { events: [{ kind: 'accounts' }] } })).status, 429);

  const compact = await f.request('/v1/snapshot?view=compact', { token: f.device.token });
  assert.equal(compact.status, 200);
  assert.equal(compact.data.metadataOnly, false);
  assert.ok(compact.data.capabilities.includes('interaction_diagnostics_v2'));
  assert.ok(compact.data.capabilities.includes('interaction_core_failures_v1'));
  assert.ok(compact.data.orders.length > 0);
  const metadata = await f.request(`/v1/snapshot?view=compact&dataVersion=${compact.data.dataVersion}`, { token: f.device.token });
  assert.equal(metadata.status, 200);
  assert.equal(metadata.data.metadataOnly, true);
  assert.ok(metadata.data.capabilities.includes('interaction_core_failures_v1'));
  assert.equal('orders' in metadata.data, false);
  assert.equal((await f.request('/v1/snapshot?view=compact&dataVersion=' + compact.data.dataVersion, { token: f.device.token, headers: { 'If-None-Match': metadata.headers.get('etag') } })).status, 304);
  const failed = await f.request('/v1/snapshot?accountId=outside', { token: f.device.token });
  assert.equal(failed.status, 403);
  const read = await f.request('/v1/diagnostics/interactions?limit=100', { token: f.diagnosticToken });
  assert.equal(read.status, 200);
  assert.ok(read.data.events.some(event => event.kind === 'snapshot' && event.result === 'metadata_only' && event.mode === 'compact'));
  assert.ok(read.data.events.some(event => event.kind === 'snapshot' && event.result === 'success' && event.metadataOnly === false));
  assert.ok(read.data.events.filter(event => event.source === 'server').every(event => event.phase === 'request'));
  assert.ok(read.data.events.some(event => event.kind === 'snapshot' && event.result === 'not_modified' && event.status === 304));
  assert.ok(read.data.events.some(event => event.kind === 'snapshot' && event.result === 'error' && event.status === 403));
  for (const event of read.data.events) {
    assert.equal('path' in event, false);
    assert.equal('query' in event, false);
    assert.equal('deviceId' in event, false);
    assert.equal('body' in event, false);
  }
  assert.equal((await f.request('/v1/diagnostics/interactions?limit=1&limit=2', { token: f.diagnosticToken })).status, 400);
});

test('device core failures keep their fixed reasons through the HTTP diagnostic window', async t => {
  const f = await setup(t);
  const errors = ['core_timeout', 'core_interrupted', 'stage_failed'];
  const events = errors.map((errorCode, index) => ({
    kind: 'sync_job', result: 'error', stage: 'core_execute', operationId: String(index).repeat(32), errorCode, failureSummary: true
  }));
  const upload = body => f.request('/v1/device/diagnostics', { method: 'POST', token: f.device.token, body: { events: body } });
  assert.equal((await upload([{ ...events[0], errorCode: 'core_timeout private text' }])).status, 400);
  assert.equal((await upload([{ ...events[1], stack: 'private text' }])).status, 400);
  const accepted = await upload(events);
  assert.equal(accepted.status, 202);
  assert.equal(accepted.data.accepted, events.length);
  const read = await f.request('/v1/diagnostics/interactions', { token: f.diagnosticToken });
  assert.deepEqual(read.data.events.filter(item => item.failureSummary).map(item => item.errorCode), errors);
  assert.deepEqual(read.data.operations.map(item => item.errorCodes), errors.map(code => [code]));
});

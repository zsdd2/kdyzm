import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createService } from '../src/service.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const privateNativeActions = new Set([
  'importShipmentDetails', 'ingest', 'matchingFeedbackAck', 'matchingFeedbackAttempt', 'matchingFeedbackBatch', 'matchingFeedbackFailed',
  'onlineOrderTarget', 'recognitionIssueAck', 'recognitionIssueBatch', 'recognitionIssueFailed', 'shipmentDetailTarget', 'stationCandidateAck',
  'stationCandidateBatch', 'stationCandidateFailed', 'stationRuleReceiptAck', 'stationRuleReceiptBatch', 'syncAck', 'syncImport', 'syncMeta', 'syncMetadata'
]);

test('release mirror requires every public core action in the Android bridge allowlist', () => {
  const core = read('../app-source/pickcode/core/pickcode-core.js');
  const activity = read('../app-source/pickcode/android/app/src/main/java/local/pickcode/assistant/MainActivity.java');
  const protocol = read('../PROTOCOL.md');
  const dispatch = core.slice(core.indexOf('  function dispatch('), core.indexOf('\n  return { dispatch'));
  const coreActions = new Set([...dispatch.matchAll(/\baction\s*!?={2,3}\s*["']([^"']+)["']/g)].map(match => match[1]));
  const whitelist = activity.slice(activity.indexOf('CORE_ACTIONS'), activity.indexOf('ONLINE_ACTIONS'));
  const bridge = new Set([...whitelist.matchAll(/"([A-Za-z][A-Za-z0-9_]*)"/g)].map(match => match[1]));
  const omitted = [...coreActions].filter(action => !privateNativeActions.has(action) && !bridge.has(action));
  const extra = [...bridge].filter(action => !coreActions.has(action));
  const exposedPrivate = [...bridge].filter(action => privateNativeActions.has(action));
  assert.deepEqual(omitted, []);
  assert.deepEqual(extra, []);
  assert.deepEqual(exposedPrivate, []);
  assert.match(protocol, /action:'setOrderDate',date,occurredAt/);
  assert.match(protocol, /action:'restoreExpiredOrder',anchorDate,occurredAt/);
});

test('release HTTP loopback acknowledges shipment, date, and expired-order operations', async t => {
  const now = Date.parse('2026-12-09T12:00:00+08:00');
  const service = createService({ encryptionKey: randomBytes(32).toString('hex'), adminToken: randomBytes(32).toString('base64url'),
    fixture: true, scheduler: false, now: () => now });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve)); t.after(() => service.close());
  const account = service.store.saveAccount({ platform: 'jd', label: '契约账号', cookie: 'SYNTHETIC' }, 'contract', true);
  service.store.importResult(account.id, { orders: [
    { platformOrderId: 'recent', title: '当前订单', orderDate: now - 86400000 },
    { platformOrderId: 'expired', title: '过期订单', orderDate: now - 40 * 86400000 }
  ], shipments: [
    { platformOrderId: 'recent', waybillNo: 'PICK-1', status: 'arrived' },
    { platformOrderId: 'expired', waybillNo: 'RESTORE-1', status: 'arrived' }
  ] });
  const device = service.store.redeem(service.store.createPairing([account.id]).code, '契约设备');
  const snapshot = service.store.snapshot([account.id]);
  const recent = snapshot.orders.find(order => order.platformOrderId === 'recent');
  const expired = snapshot.orders.find(order => order.platformOrderId === 'expired');
  const shipment = snapshot.shipments.find(item => item.orderId === recent.id);
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const post = async operation => fetch(base + '/v1/operations', { method: 'POST', headers: {
    Authorization: `Bearer ${device.token}`, 'Content-Type': 'application/json'
  }, body: JSON.stringify({ operations: [operation] }) });
  const operations = [
    { id: 'pick-1', shipmentId: shipment.id, action: 'pick', occurredAt: now },
    { id: 'date-1', orderId: recent.id, action: 'setOrderDate', date: '2026-12-08', occurredAt: now + 1 },
    { id: 'restore-1', orderId: expired.id, action: 'restoreExpiredOrder', anchorDate: '2026-10-30', occurredAt: now + 2 }
  ];
  for (const operation of operations) {
    const response = await post(operation);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).appliedIds, [operation.id]);
  }
});

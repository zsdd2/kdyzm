import test from 'node:test';
import assert from 'node:assert/strict';
import { historyCapacity } from '../src/snapshot-budget.mjs';

const bytes = value => Buffer.byteLength(JSON.stringify(value));
const fixture = fields => ({ orders: [], shipments: [], shipmentAliases: [], shipmentIdentifiers: [], ...fields });

test('full snapshots keep defaults and all available bytes for history until the response overflows', () => {
  const original = fixture({ orders: [{ id: 'a', title: '中文😀"\n', imageUrl: '', dateCheckedAt: 0, dateError: '' }] });
  const snapshot = structuredClone(original);
  assert.equal(historyCapacity(snapshot, bytes(original) + 12), 12);
  assert.deepEqual(snapshot, original);
  const expected = fixture({ orders: [{ id: 'a', title: original.orders[0].title }] });
  assert.equal(historyCapacity(snapshot, bytes(original) - 1), bytes(original) - 1 - bytes(expected));
  assert.deepEqual(snapshot, expected);
});

test('oldest image is omitted first and UTF-8 bytes include escaped characters', () => {
  const recent = { id: 'a', orderDate: 2, imageUrl: '新' }, old = { id: 'b', orderDate: 1 };
  const snapshot = fixture({ orders: [recent, { ...old, imageUrl: '旧😀"\n' }] });
  const expected = fixture({ orders: [{ ...recent }, old] });
  assert.equal(historyCapacity(snapshot, bytes(expected)), 0);
  assert.deepEqual(snapshot, expected);
});

test('alias targets and historical pickup cycles survive trimming and essential data cannot be silently lost', () => {
  const expected = fixture({ shipmentAliases: [{ targetShipmentId: 'a' }], shipments: [
    { id: 'a', pickupCycle: { id: 'required' } },
    { id: 'b', pickupCycle: { id: 'current' }, pickupCycleHistory: [{ id: 'old' }] }, { id: 'c' }
  ] });
  const snapshot = structuredClone(expected);
  snapshot.shipments[2].pickupCycle = { id: undefined };
  assert.equal(historyCapacity(snapshot, bytes(expected)), 0);
  assert.deepEqual(snapshot, expected);
  assert.throws(() => historyCapacity(snapshot, bytes(expected) - 1), { status: 413, code: 'SNAPSHOT_TOO_LARGE' });
});

test('identifiers retain the longest complete prefix even one byte below each boundary', () => {
  const rows = [{ id: '一' }, { id: 'two', note: '😀' }, { id: 'three' }];
  for (let count = 1; count <= rows.length; count++) {
    for (const deficit of [0, 1]) {
      const snapshot = fixture({ shipmentIdentifiers: [...rows] });
      const limit = bytes(fixture({ shipmentIdentifiers: rows.slice(0, count) })) - deficit;
      const expected = fixture({ shipmentIdentifiers: rows.slice(0, count - deficit) });
      assert.equal(historyCapacity(snapshot, limit), limit - bytes(expected));
      assert.deepEqual(snapshot, expected);
    }
  }
});

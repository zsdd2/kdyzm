import assert from 'node:assert/strict';
import test from 'node:test';
import { observeParcelEta, summarizeParcelEta } from '../scripts/parcel-eta-observations.mjs';

const hour = 3600000;
const day = 24 * hour;
const now = Date.parse('2026-11-23T14:00:00+08:00');
const known = { state: 'known' };
const unknown = { state: 'unknown' };
const fixture = (ref, options = {}) => {
  const {
    shipAt = now - 5 * hour,
    arrivesAt = 0,
    status = arrivesAt ? 'arrived' : 'transit',
    cycle = 'cycle-a',
    cycleStartedAt = now - 3 * hour,
    carrier = '圆通速递',
    quality = {},
    detail = {},
    view = {},
  } = options;
  return {
    order: { id: 'private order ' + ref, platform: 'pdd', title: 'private title' },
    shipments: [{
      id: 'private shipment ' + ref, waybillNo: 'private waybill', carrier,
      station: 'private address', pickupCode: 'private pickup code', logisticsCheckedAt: now - day,
      logisticsEvents: [{ description: 'private track text' }], logisticsState: 'ok',
      pickupCycle: { id: cycle, startedAt: cycleStartedAt, status: 'active' },
      platformView: {
        status, deliveryMode: arrivesAt ? 'station' : 'unknown',
        shippedAt: shipAt, shippedAtSource: 'platform_event', shippedAtPrecision: 'second',
        arrivalAt: arrivesAt, arrivalAtSource: 'locker_arrival', arrivalAtPrecision: 'minute',
        quality: { shippedTime: shipAt ? known : unknown, arrivalTime: arrivesAt ? known : unknown, ...quality },
        ...view,
      },
      ...detail,
    }],
  };
};
const rows = observations => Object.values(observations);

// ETA-PICKED-TRANSIT-01: retained tracking can still say transit after pickup, even without a confirmation timestamp.
test('picked parcels without an arrival are evidence gaps, not outstanding deliveries or ETA outcomes', () => {
  const observations = {};
  observeParcelEta(observations, fixture('manual', { detail: { picked: true, pickupConfirmedAt: now - hour } }), now);
  observeParcelEta(observations, fixture('history', { detail: { picked: true } }), now);
  observeParcelEta(observations, fixture('moving', { detail: { picked: false } }), now);
  observeParcelEta(observations, fixture('history', { detail: { logisticsState: 'unavailable' } }), now + hour);
  const report = summarizeParcelEta(observations, now + hour);
  assert.equal(report.captured.inTransit, 1);
  assert.equal(report.captured.arrived, 0);
  assert.deepEqual(report.excluded, { missing_arrival: 2, in_transit: 1 });
  assert.equal(report.eligibleCount, 0);

  observeParcelEta(observations, fixture('manual', { arrivesAt: now - 2 * hour, detail: { picked: true } }), now + 2 * hour);
  observeParcelEta(observations, fixture('history', { detail: { picked: false } }), now + 2 * hour);
  const updated = summarizeParcelEta(observations, now + 2 * hour);
  assert.equal(updated.captured.inTransit, 2);
  assert.equal(updated.captured.arrived, 1);
  assert.equal(updated.excluded.arrival_before_prediction, 1);
  assert.equal(updated.eligibleCount, 0);
});

test('ETA observes trusted times once at the completed audit read, including dispatch preceding initial cycle start', () => {
  const observations = {};
  observeParcelEta(observations, fixture('a'), now);
  observeParcelEta(observations, fixture('a', { arrivesAt: now + hour, carrier: '顺丰速运' }), now + 2 * hour);
  observeParcelEta(observations, fixture('a', { arrivesAt: now + hour, carrier: '顺丰速运' }), now + 3 * hour);
  const [row] = rows(observations);
  assert.equal(row.shippingObservedAt, now);
  assert.equal(row.shippedAt, now - 5 * hour);
  assert.equal(row.arrivalObservedAt, now + 2 * hour);
  assert.equal(row.arrivalAt, now + hour);
  assert.equal(row.carrier, '圆通');
  assert.equal(row.lastObservedAt, now + 3 * hour);
  assert.match(row.orderRef, /^[a-f0-9]{12}$/);
  assert.doesNotMatch(JSON.stringify(observations), /private|圆通速递|顺丰/u);
});

test('historical first sightings can seed only later targets with a pre-arrival audit observation', () => {
  const observations = {};
  for (const ref of ['a', 'b', 'c', 'd', 'e']) {
    observeParcelEta(observations, fixture(ref, { arrivesAt: now - hour }), now);
  }
  const first = summarizeParcelEta(observations, now);
  assert.equal(first.captured.dispatched, 5);
  assert.equal(first.captured.arrived, 5);
  assert.equal(first.excluded.arrival_before_prediction, 5);
  assert.equal(first.overall.sampleCount, 0);

  observeParcelEta(observations, fixture('later'), now + hour);
  const pending = summarizeParcelEta(observations, now + hour);
  assert.equal(pending.captured.inTransit, 1);
  assert.equal(pending.overall.sampleCount, 0);

  observeParcelEta(observations, fixture('later', { arrivesAt: now + 2 * hour }), now + 3 * hour);
  const second = summarizeParcelEta(observations, now + 3 * hour);
  assert.equal(second.overall.sampleCount, 1);
  assert.equal(second.groupPredictionCount, 1);
  assert.equal(second.captured.inTransit, 0);
  assert.equal(Object.hasOwn(second, 'predictions'), false);
});

test('two orders sharing one verified delivery contribute only one outcome and one training row', () => {
  const observations = {};
  const observe = (id, account, waybill, shift, arrival = 0) => {
    const detail = fixture(id, { shipAt: now - hour + shift, arrivesAt: arrival, detail: { waybillNo: waybill } });
    detail.order.accountId = account;
    observeParcelEta(observations, detail, arrival ? now + 3 * hour : now);
  };
  for (const arrival of [0, now + hour]) {
    observe('one', 'private account', 'private waybill', 0, arrival);
    observe('two', 'private account', 'private waybill', 1000, arrival);
    observe('other-account', 'other', 'private waybill', 0, arrival);
    observe('other-waybill', 'private account', 'different', 0, arrival);
    observe('unidentified', 'private account', '', 0, arrival);
    observe('later', 'private account', 'private waybill', 0, arrival && arrival + hour);
  }
  const summary = summarizeParcelEta(observations, now + 3 * hour);
  assert.equal(summary.captured.arrived, 6);
  assert.equal(summary.eligibleCount, 5);
  assert.equal(summary.excluded.shared_delivery, 1);
  assert.doesNotMatch(JSON.stringify(observations), /private|different/);
  const next = fixture('next', { shipAt: now + 3 * hour });
  observeParcelEta(observations, next, now + 4 * hour);
  observeParcelEta(observations, fixture('next', { shipAt: now + 3 * hour, arrivesAt: now + 6 * hour }), now + 7 * hour);
  assert.equal(summarizeParcelEta(observations, now + 7 * hour).overall.sampleCount, 1);
  delete observations[rows(observations).find(row => row.arrivalAt === now + 2 * hour).id];
  assert.equal(summarizeParcelEta(observations, now + 7 * hour).overall.sampleCount, 0);
});

test('future time, fallback locker creation, unknown precision and missing cycle are not valid features or labels', () => {
  const observations = {};
  for (const [ref, options] of [
    ['future', { shipAt: now + hour }],
    ['coarse', { view: { shippedAtPrecision: 'unknown' } }],
    ['no-quality', { quality: { shippedTime: unknown } }],
    ['absent-cycle', { detail: { pickupCycle: null } }],
    ['created', { arrivesAt: now - hour, view: { arrivalAtSource: 'locker_created' } }],
  ]) observeParcelEta(observations, fixture(ref, options), now);
  const summary = summarizeParcelEta(observations, now);
  assert.equal(summary.captured.total, 4);
  assert.equal(summary.captured.dispatched, 1);
  assert.equal(summary.captured.arrived, 0);
});

test('returned, unverified and doorstep shipments are excluded from station ETA', () => {
  const observations = {};
  for (const [ref, options] of [
    ['return', { status: 'returned' }],
    ['door', { status: 'signed', arrivesAt: now - hour, view: { deliveryMode: 'doorstep' } }],
    ['unverified', { detail: { waybillVerification: 'unverified' } }],
  ]) observeParcelEta(observations, fixture(ref, options), now);
  const summary = summarizeParcelEta(observations, now);
  assert.deepEqual(summary.captured.exclusions, { returned: 1, doorstep: 1, unverified_waybill: 1 });
  assert.equal(summary.captured.dispatched, 0);
  assert.equal(summary.overall.sampleCount, 0);
});

test('corrections invalidate a previously accepted milestone without overwriting first visibility', () => {
  const observations = {};
  observeParcelEta(observations, fixture('a'), now);
  observeParcelEta(observations, fixture('a', { shipAt: now - 6 * hour }), now - hour);
  assert.equal(rows(observations)[0].exclusion, undefined);
  observeParcelEta(observations, fixture('a', { shipAt: 0, detail: { logisticsState: 'unavailable' } }), now + hour);
  assert.equal(rows(observations)[0].exclusion, undefined);
  observeParcelEta(observations, fixture('a', { shipAt: now - 6 * hour }), now + 2 * hour);
  const [row] = rows(observations);
  assert.equal(row.exclusion, 'milestone_changed');
  assert.equal(row.shippedAt, now - 5 * hour);
  assert.equal(row.shippingObservedAt, now);
  assert.equal(summarizeParcelEta(observations, now + 2 * hour).inputCount, 0);
});

test('redelivery excludes the preceding cycle and prunes observations older than 90 days', () => {
  const observations = {};
  observeParcelEta(observations, fixture('a', { detail: { picked: true } }), now);
  observeParcelEta(observations, fixture('a', { shipAt: now + 2 * hour, cycle: 'cycle-b', cycleStartedAt: now + hour }), now + 3 * hour);
  observeParcelEta(observations, fixture('a'), now + 4 * hour);
  assert.equal(rows(observations).length, 2);
  assert.equal(rows(observations)[0].exclusion, 'cycle_replaced');
  assert.equal(rows(observations)[1].shippingObservedAt, now + 3 * hour);
  assert.equal(summarizeParcelEta(observations, now + 4 * hour).captured.inTransit, 1);
  assert.equal(summarizeParcelEta(observations, now + 90 * day).captured.pruned, 0);
  assert.equal(summarizeParcelEta(observations, now + 90 * day + 1).captured.pruned, 1);
  assert.equal(summarizeParcelEta(observations, now + 91 * day).captured.pruned, 1);
  assert.equal(rows(observations).length, 0);
});
test('an independently verified waybill is first observed when its evidence becomes safe to use', () => {
  const observations = {};
  observeParcelEta(observations, fixture('a', { detail: { waybillVerification: 'unverified' } }), now);
  observeParcelEta(observations, fixture('a'), now + hour);
  const [row] = rows(observations);
  assert.equal(row.exclusion, undefined);
  assert.equal(row.shippingObservedAt, now + hour);
});

test('a superseded cycle cannot become eligible behind a later excluded cycle', () => {
  const observations = {};
  observeParcelEta(observations, fixture('a', { cycle: 'cycle-b', cycleStartedAt: now - hour, view: { deliveryMode: 'doorstep' } }), now);
  observeParcelEta(observations, fixture('a'), now + hour);
  assert.equal(rows(observations).length, 1);
  assert.equal(rows(observations)[0].exclusion, 'doorstep');
});

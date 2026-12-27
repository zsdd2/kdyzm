import { createHash } from 'node:crypto';
import { assessParcelEta, backtestParcelEta } from './parcel-eta-baseline.mjs';

const retainedMs = 90 * 86400000;
const platformNames = ['jd', 'pdd', 'taobao'];
const statusNames = ['transit', 'arrived', 'signed', 'unknown', 'returning', 'returned'];
const ref = value => createHash('sha256').update(value).digest('hex').slice(0, 12);
const validTime = value => Number.isSafeInteger(value) && value > 0;
const carrierKey = value => /中通|圆通|申通|韵达|极兔|顺丰|邮政|京东/u.exec(String(value || ''))?.[0] || '';

function knownMilestone(view, field, allowedSources, quality, observedAt) {
  const time = view[field];
  const source = view[field + 'Source'];
  const precision = view[field + 'Precision'];
  if (quality?.state !== 'known' || !validTime(time) || time > observedAt
    || !allowedSources.includes(source) || !['minute', 'second'].includes(precision)) return undefined;
  return { time, source, precision };
}

function saveMilestone(row, milestone, field, observedField, observedAt) {
  if (!milestone) return;
  row[field] = milestone.time;
  row[field + 'Source'] = milestone.source;
  row[field + 'Precision'] = milestone.precision;
  row[observedField] = observedAt;
}

function milestoneChanged(row, milestone, field, checked) {
  if (!row[field]) return false;
  if (!milestone) return checked;
  return row[field] !== milestone.time || row[field + 'Source'] !== milestone.source || row[field + 'Precision'] !== milestone.precision;
}

export function observeParcelEta(observations, detail, observedAt) {
  const { id: orderId, platform } = detail.order || {};
  if (!validTime(observedAt) || typeof orderId !== 'string' || !orderId || !platformNames.includes(platform)) return;
  const orderRef = ref(orderId);

  for (const shipment of detail.shipments || []) {
    const cycle = shipment.pickupCycle;
    const view = shipment.platformView;
    if (typeof shipment.id !== 'string' || !shipment.id || typeof cycle?.id !== 'string' || !cycle.id
      || !validTime(cycle.startedAt) || cycle.startedAt > observedAt || !view || !statusNames.includes(view.status)) continue;
    const shipmentRef = ref(shipment.id);
    const cycleRef = ref(cycle.id);
    const id = shipmentRef + ':' + cycleRef;
    const previous = observations[id];
    const newlyVerified = previous?.exclusion === 'unverified_waybill' && !previous.shippingObservedAt && !previous.arrivalObservedAt
      && shipment.waybillVerification !== 'unverified' && shipment.logisticsState === 'ok';
    if (previous && (observedAt <= previous.lastObservedAt || previous.exclusion && !newlyVerified)) continue;

    // Latest observations can close a preceding cycle but can't reopen it.
    const otherCycles = Object.values(observations).filter(row => row.shipmentRef === shipmentRef && row.id !== id);
    if (otherCycles.some(row => row.lastObservedAt >= observedAt || row.cycleStartedAt >= cycle.startedAt)) continue;
    for (const row of otherCycles) row.exclusion ||= 'cycle_replaced';

    const row = previous || { id, shipmentRef, cycleRef, orderRef, platform, cycleStartedAt: cycle.startedAt, sameCycle: true, firstObservedAt: observedAt };
    observations[id] = row;
    if (newlyVerified) delete row.exclusion;
    row.lastObservedAt = observedAt;
    row.status = view.status;
    // Pickup is per cycle. Only an explicit value can change it; it never supplies an arrival timestamp.
    if (typeof shipment.picked === 'boolean') row.picked = shipment.picked;
    row.stationConflict = view.station?.conflict === true || view.quality?.arrivalTime?.reasonCode === 'STATION_CONFLICT';
    if (view.deliveryMode === 'doorstep' || shipment.waybillVerification === 'unverified' || ['returning', 'returned'].includes(view.status)) {
      row.exclusion = view.deliveryMode === 'doorstep' ? 'doorstep'
        : shipment.waybillVerification === 'unverified' ? 'unverified_waybill' : 'returned';
      continue;
    }
    const account = detail.order.accountId;
    const waybill = typeof shipment.waybillNo === 'string' ? shipment.waybillNo.trim() : '';
    if (typeof account === 'string' && account && waybill && shipment.logisticsState === 'ok') {
      const identity = ref(JSON.stringify([platform, account, waybill]));
      if (row.waybillRef && row.waybillRef !== identity) {
        row.exclusion = 'waybill_changed';
        continue;
      }
      row.waybillRef = identity;
    }

    const shipping = knownMilestone(view, 'shippedAt', ['platform_event'], view.quality?.shippedTime, observedAt);
    const arrival = ['station', 'locker'].includes(view.deliveryMode) && !row.stationConflict
      ? knownMilestone(view, 'arrivalAt', ['platform_event', 'locker_arrival'], view.quality?.arrivalTime, observedAt)
      : undefined;
    const checked = shipment.logisticsState === 'ok';
    if (milestoneChanged(row, shipping, 'shippedAt', checked) || milestoneChanged(row, arrival, 'arrivalAt', checked || row.stationConflict)) {
      row.exclusion = 'milestone_changed';
      continue;
    }

    // A carrier discovered after dispatch was first visible is not a prediction input.
    if (!row.shippingObservedAt && shipping) {
      saveMilestone(row, shipping, 'shippedAt', 'shippingObservedAt', observedAt);
      row.carrier = carrierKey(shipment.carrier);
    }
    if (!row.arrivalObservedAt && arrival) saveMilestone(row, arrival, 'arrivalAt', 'arrivalObservedAt', observedAt);
  }
}

export function summarizeParcelEta(observations, now) {
  let pruned = 0;
  for (const [key, row] of Object.entries(observations)) {
    const retainedAt = Math.max(row.firstObservedAt, row.shippingObservedAt || 0, row.arrivalObservedAt || 0);
    if (now - retainedAt > retainedMs) {
      delete observations[key];
      pruned++;
    }
  }

  const rows = Object.values(observations);
  const usable = rows.filter(row => !row.exclusion);
  const { predictions, ...baseline } = backtestParcelEta(usable);
  const captured = {
    total: rows.length,
    dispatched: usable.filter(row => row.shippingObservedAt).length,
    arrived: usable.filter(row => row.arrivalObservedAt).length,
    inTransit: baseline.excluded.in_transit ?? 0,
    pruned,
    exclusions: {},
  };
  for (const row of rows) {
    if (row.exclusion) captured.exclusions[row.exclusion] = (captured.exclusions[row.exclusion] || 0) + 1;
  }
  return { ...baseline, captured, assessment: assessParcelEta(usable, predictions) };
}

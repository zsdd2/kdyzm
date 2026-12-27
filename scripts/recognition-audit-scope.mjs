export function taskDisposition(task) {
  if (task.status === 'resolved') return 'verified_resolved';
  if (task.status !== 'ignored') return 'open';
  return task.reasonCode === 'SOURCE_BEFORE_ORDER' ? 'excluded_before_order' : 'inactive_unresolved';
}

export function fullScopeReasons(detail, { listed, recent, now, followup, pendingEta }) {
  const order = { ...listed, ...detail.order };
  const reasons = new Set();
  const activity = [order.orderDate, order.firstSeenAt].find(value => Number.isSafeInteger(value) && value > 0);
  if (!activity || activity > now) reasons.add('order_activity_unknown');
  else if (recent(activity)) reasons.add('recent');
  if (!order.archived) reasons.add('unarchived');
  if (followup) reasons.add('review_or_task_reference');
  if (pendingEta) reasons.add('pending_eta');
  for (const task of detail.tasks || []) {
    const disposition = taskDisposition(task);
    if (disposition === 'inactive_unresolved') reasons.add('inactive_unresolved_task');
    if (disposition === 'open') reasons.add('open_task');
  }
  for (const shipment of detail.shipments) {
    const view = shipment.platformView || {};
    const status = view.status || shipment.status;
    if (['returning', 'returned'].includes(status)) reasons.add('returned_or_returning');
    else if (!shipment.picked) reasons.add('shipment_uncollected');
    if (shipment.logisticsError || shipment.logisticsTruncated || ['error', 'unavailable'].includes(shipment.logisticsState)) {
      reasons.add('logistics_evidence_gap');
    }
    const conflict = Object.values(view.quality || {}).some(q => q?.state === 'ambiguous' || q?.reasonCode?.includes('CONFLICT'));
    if (view.station?.conflict || conflict) reasons.add('field_conflict');
    if (shipment.waybillVerification === 'unverified' || !shipment.waybillNo) reasons.add('waybill_identity_gap');
    if (status === 'arrived' && view.deliveryMode !== 'doorstep' && !shipment.pickupCode) reasons.add('arrived_no_code');
  }
  return [...reasons];
}

export function includeSharedOwners(rows) {
  const owners = new Map();
  for (const row of rows) for (const shipment of row.detail.shipments) owners.set(shipment.id, row);
  const selected = rows.filter(row => row.reasons.length);
  for (const row of selected) {
    for (const id of row.detail.order.sharedShipmentIds || []) {
      const owner = owners.get(id);
      if (owner && !owner.reasons.length) {
        owner.reasons.push('shared_parcel_owner');
        selected.push(owner);
      }
    }
  }
  return selected;
}

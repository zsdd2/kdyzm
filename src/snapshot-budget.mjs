import { fail } from './security.mjs';

const bytes = value => Buffer.byteLength(JSON.stringify(value));

export function fitHistories(snapshot, histories, mode, limit) {
  let remaining = historyCapacity(snapshot, limit);
  if (!mode) return snapshot;
  // Compact cards need the original count. Their separate inline budget admits only complete saved histories.
  if (mode === 'compact') {
    for (const { shipment, events } of histories) shipment.logisticsEvents = events;
    return snapshot;
  }
  const priority = row => Number(row.shipment.picked || row.shipment.hidden);
  histories.sort((a, b) => priority(a) - priority(b));
  for (const { shipment, events } of histories) {
    for (const event of events) {
      const size = bytes(event) + Number(shipment.logisticsEvents.length > 0);
      if (size > remaining) { shipment.logisticsTruncated = true; continue; }
      shipment.logisticsEvents.push(event);
      remaining -= size;
    }
  }
  return snapshot;
}

// Trim only the response. Each row retains its id, so removing a property also removes exactly one comma.
export function historyCapacity(snapshot, limit) {
  let remaining = limit - bytes(snapshot);
  if (remaining >= 0) return remaining;
  const { orders, shipments, shipmentAliases, shipmentIdentifiers } = snapshot;
  const remove = (row, key) => {
    remaining += bytes(key) + 2 + bytes(row[key]);
    delete row[key];
  };
  for (const order of orders) {
    for (const field of ['dateError', 'tradeStatus', 'orderStatus', 'refundStatus', 'imageUrl']) if (order[field] === '') remove(order, field);
    if (order.dateCheckedAt === 0) remove(order, 'dateCheckedAt');
  }
  if (remaining >= 0) return remaining;
  for (const order of orders.slice().sort((a, b) => (a.orderDate || 0) - (b.orderDate || 0))) {
    if (order.imageUrl) remove(order, 'imageUrl');
    if (remaining >= 0) return remaining;
  }
  const aliasTargets = new Set(shipmentAliases.map(alias => alias.targetShipmentId));
  for (const shipment of shipments) {
    if (!shipment.pickupCycle || shipment.pickupCycleHistory?.length || aliasTargets.has(shipment.id)) continue;
    remove(shipment, 'pickupCycle');
    if (remaining >= 0) return remaining;
  }
  while (remaining < 0 && shipmentIdentifiers.length) {
    remaining += bytes(shipmentIdentifiers.pop()) + Number(shipmentIdentifiers.length > 0);
  }
  if (remaining < 0) fail(413, 'SNAPSHOT_TOO_LARGE', '订单数据超出单次同步容量，已保留本地记录');
  return remaining;
}

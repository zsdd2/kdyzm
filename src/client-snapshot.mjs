import { fail } from './security.mjs';
import { businessHash } from './shipment-delta.mjs';

const entities = ['orders', 'shipments', 'shipmentIdentifiers', 'shipmentAliases', 'hiddenIds', 'deletedIds', 'events'];
const INLINE_HISTORY_BUDGET = 512 * 1024, PER_HISTORY_BUDGET = 64 * 1024;

function inlineHistories(shipments) {
  const bundled = new Map(); let remaining = INLINE_HISTORY_BUDGET;
  // Keep the normal response order; only budget allocation prioritizes parcels still awaiting receipt.
  const priority = shipment => shipment.picked || shipment.hidden || shipment.archived || shipment.pickupCompletion?.autoPicked ? 1 : 0;
  for (const shipment of [...shipments].sort((a, b) => priority(a) - priority(b))) {
    const evidenceKey = shipment.platformView?.evidenceKey;
    if (!evidenceKey || !Array.isArray(shipment.logisticsEvents) || shipment.logisticsEvents.length > 100) continue;
    // A snapshot budget may have omitted nodes; never turn an omitted history into a loaded empty cache.
    if (shipment.logisticsEventCount > shipment.logisticsEvents.length) continue;
    const detail = { evidenceKey, logisticsState: shipment.logisticsState || 'unavailable',
      logisticsEvents: shipment.logisticsEvents, logisticsTruncated: !!shipment.logisticsTruncated };
    const bytes = Buffer.byteLength(JSON.stringify(detail), 'utf8');
    if (bytes > PER_HISTORY_BUDGET || bytes > remaining) continue;
    remaining -= bytes; bundled.set(shipment.id, detail);
  }
  return bundled;
}

// Job progress and collection timestamps must not resend unchanged order histories.
export function clientSnapshot(snapshot, knownVersion = '') {
  if (knownVersion && !/^[a-f0-9]{64}$/.test(knownVersion)) fail(400, 'INVALID_CURSOR', '同步版本无效，请重新同步');
  const histories = inlineHistories(snapshot.shipments);
  const compact = { ...snapshot, projectionVersion: 2, serverLogisticsRules: [],
    shipments: snapshot.shipments.map(shipment => ({ ...shipment, logisticsEvents: [],
      ...(histories.has(shipment.id) ? { logisticsDetails: histories.get(shipment.id) } : {}),
      logisticsEventCount: shipment.logisticsEventCount ?? shipment.logisticsEvents.length,
      detailsAvailable: shipment.detailsAvailable ?? (shipment.logisticsEvents.length > 0 || !!shipment.logisticsTruncated) })) };
  const identity = { serverVersion: snapshot.serverVersion, familyIds: snapshot.familyIds, legacyAccountIds: snapshot.legacyAccountIds,
    accounts: snapshot.accounts.map(({ id, familyId }) => ({ id, familyId })) };
  const dataVersion = businessHash([identity, ...entities.map(key => compact[key])]);
  if (knownVersion !== dataVersion) return { ...compact, dataVersion, metadataOnly: false };
  const metadata = { ...compact, dataVersion, metadataOnly: true };
  for (const key of entities) delete metadata[key];
  return metadata;
}

export function shipmentDetails(store, device, id) {
  if (!/^[a-f0-9]{32}$/.test(id)) fail(400, 'INVALID_SHIPMENT', '运单标识无效');
  let shipment = store.operationShipment(device, id);
  const order = shipment && store.order(shipment.orderId);
  if (!shipment || !store.canRead(device, shipment) || !store.canRead(device, order)) fail(403, 'SCOPE_FORBIDDEN', '运单不在授权范围内');
  shipment = store.normalizedShipment(shipment, order);
  const result = { shipmentId: shipment.id, orderId: shipment.orderId, evidenceKey: store.shipmentView(shipment, order).evidenceKey,
    logisticsState: shipment.logisticsState || 'unavailable', logisticsEvents: [], logisticsTruncated: !!shipment.logisticsTruncated };
  let bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  for (const event of shipment.logisticsEvents || []) {
    const size = Buffer.byteLength(JSON.stringify(event), 'utf8') + 1;
    if (bytes + size > 1800000) { result.logisticsTruncated = true; break; }
    result.logisticsEvents.push(event); bytes += size;
  }
  return result;
}

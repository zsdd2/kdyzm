import { fail } from './security.mjs';
import { businessHash } from './shipment-delta.mjs';
import { SnapshotProjection } from './snapshot-projection.mjs';

const entities = ['orders', 'shipments', 'shipmentIdentifiers', 'shipmentAliases', 'hiddenIds', 'deletedIds', 'events'];
const INLINE_HISTORY_BUDGET = 512 * 1024, PER_HISTORY_BUDGET = 64 * 1024;

function inlineHistories(shipments, compact) {
  // Leave room for dataVersion, metadataOnly, capabilities and the optional delta cursor.
  let capacity = 4000000 - 384 - Buffer.byteLength(JSON.stringify(compact));
  let remaining = INLINE_HISTORY_BUDGET;
  // Keep the normal response order; only budget allocation prioritizes parcels still awaiting receipt.
  const priority = shipment => shipment.picked || shipment.hidden || shipment.archived || shipment.pickupCompletion?.autoPicked ? 1 : 0;
  for (const index of [...shipments.keys()].sort((a, b) => priority(shipments[a]) - priority(shipments[b]))) {
    const shipment = shipments[index];
    const evidenceKey = shipment.platformView?.evidenceKey;
    if (!evidenceKey || !Array.isArray(shipment.logisticsEvents) || shipment.logisticsEvents.length > 100) continue;
    // A snapshot budget may have omitted nodes; never turn an omitted history into a loaded empty cache.
    if (shipment.logisticsEventCount > shipment.logisticsEvents.length) continue;
    const detail = { evidenceKey, logisticsState: shipment.logisticsState || 'unavailable',
      logisticsEvents: shipment.logisticsEvents, logisticsTruncated: !!shipment.logisticsTruncated };
    const bytes = Buffer.byteLength(JSON.stringify(detail), 'utf8');
    const cost = bytes + ',"logisticsDetails":'.length;
    if (bytes > PER_HISTORY_BUDGET || bytes > remaining || cost > capacity) continue;
    capacity -= cost;
    remaining -= bytes;
    compact.shipments[index].logisticsDetails = detail;
  }
}

// Job progress and collection timestamps must not resend unchanged order histories.
export function clientSnapshot(snapshot, knownVersion = '') {
  if (knownVersion && !/^[a-f0-9]{64}$/.test(knownVersion)) fail(400, 'INVALID_CURSOR', '同步版本无效，请重新同步');
  const compact = { ...snapshot, projectionVersion: 2, serverLogisticsRules: [],
    shipments: snapshot.shipments.map(shipment => ({ ...shipment, logisticsEvents: [], logisticsDetails: undefined,
      logisticsEventCount: shipment.logisticsEventCount ?? shipment.logisticsEvents.length,
      detailsAvailable: shipment.detailsAvailable ?? (shipment.logisticsEvents.length > 0 || !!shipment.logisticsTruncated) })) };
  inlineHistories(snapshot.shipments, compact);
  const identity = { serverVersion: snapshot.serverVersion, familyIds: snapshot.familyIds, legacyAccountIds: snapshot.legacyAccountIds,
    accounts: snapshot.accounts.map(({ id, familyId }) => ({ id, familyId })) };
  const dataVersion = businessHash([identity, ...entities.map(key => compact[key])]);
  if (knownVersion !== dataVersion) return { ...compact, dataVersion, metadataOnly: false };
  return metadataOf({ ...compact, dataVersion });
}

function metadataOf(snapshot) {
  const metadata = { ...snapshot, metadataOnly: true };
  for (const key of entities) delete metadata[key];
  return metadata;
}

const beijingDay = time => Math.floor((time + 8 * 3600000) / 86400000);
const MAX_DEVICES = 16, MAX_METADATA_BYTES = 128 * 1024;

// Check the raw rows before the response budget can hide future events.
export function createSnapshotReader(store, extras) {
  const changes = store.db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version');
  const projections = new SnapshotProjection();
  const recent = new Map();
  let generation;
  const invalidate = (local, external) => {
    if (generation?.local === local && generation.external === external) return;
    recent.clear();
    generation = { local, external };
  };
  return (current, requested, compact, known = '') => {
    const filter = requested.length ? requested : undefined;
    const additional = extras(current, filter);
    const bytes = Buffer.byteLength(JSON.stringify(additional));
    const now = store.now();
    const eligible = compact && !filter && !store.db.isTransaction;
    const stamp = eligible && changes.get();
    const scope = eligible && [current.id, current.accountIds, current.legacyAccountIds, current.familyIds, beijingDay(now)];
    const key = eligible && JSON.stringify([scope, bytes, Object.keys(additional), additional.stationRulesVersion, additional.serverLogisticsRulesVersion]);
    if (eligible) {
      invalidate(stamp.local, stamp.external);
      const previous = recent.get(current.id);
      recent.delete(current.id);
      if (previous?.key === key && known === previous.version && now >= previous.at) {
        recent.set(current.id, previous);
        return { ...JSON.parse(previous.metadata), ...additional, serverLogisticsRules: [] };
      }
    }
    let stable = eligible;
    const startProjection = (rows, context) => {
      stable = !rows.some(row => row.arrivalAt > now || row.shippedAt > now || row.logisticsCheckedAt > now
        || row.logisticsDetailCheckedAt > now || row.logisticsEvents?.some(event => event?.time > now));
      return stable ? projections.begin(scope, context) : undefined;
    };
    const snapshot = store.snapshot(current, filter, bytes, compact ? 'compact' : true, eligible ? startProjection : undefined);
    Object.assign(snapshot, additional);
    snapshot.capabilities = [...new Set([...snapshot.capabilities, 'station_rule_receipts_v1', 'recognition_workflow_v1'])];
    if (!compact) return snapshot;
    const result = clientSnapshot(snapshot, known);
    // Retention can write on the same connection before reading the orders. Keep the pre-read stamp for other connections.
    if (stable) {
      invalidate(changes.get().local, stamp.external);
      const metadata = metadataOf(result);
      // Preserve field order for ETags but always supply fresh jobs, rules and receipts on the next read.
      for (const field of Object.keys(additional)) metadata[field] = null;
      const encoded = Buffer.from(JSON.stringify(metadata));
      if (encoded.length <= MAX_METADATA_BYTES) {
        recent.set(current.id, { key, at: now, version: result.dataVersion, metadata: encoded });
        if (recent.size > MAX_DEVICES) recent.delete(recent.keys().next().value);
      }
    }
    return result;
  };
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

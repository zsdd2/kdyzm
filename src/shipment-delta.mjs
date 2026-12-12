import { hash } from './security.mjs';

const clocks = new Set(['logisticsCheckedAt', 'logisticsDetailCheckedAt', 'logisticsUpdatedAt', 'dateCheckedAt', 'updatedAt']);
export const businessHash = value => hash(JSON.stringify(value, (key, field) => clocks.has(key) ? undefined : field));

function indexByShipment(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.shipmentId)) groups.set(row.shipmentId, []);
    groups.get(row.shipmentId).push(row);
  }
  return groups;
}

function baseline(snapshot) {
  const identifiers = indexByShipment(snapshot.shipmentIdentifiers);
  const events = indexByShipment(snapshot.events);
  const scope = businessHash([snapshot.serverVersion, snapshot.familyIds, snapshot.legacyAccountIds,
    snapshot.accounts.map(({ id, familyId }) => [id, familyId]), snapshot.shipmentAliases, snapshot.capabilities,
    snapshot.stationRulesVersion, snapshot.serverLogisticsRulesVersion]);
  return {
    scope,
    orders: new Map(snapshot.orders.map(row => [row.id, businessHash(row)])),
    shipments: new Map(snapshot.shipments.map(row => [row.id, businessHash([row, identifiers.get(row.id), events.get(row.id)])]))
  };
}

function missing(before, after) {
  for (const key of before.keys()) if (!after.has(key)) return true;
  return false;
}

// Retain hashes, never order contents. An evicted cursor or a restarted process simply sends the normal complete response.
export class ShipmentDeltas {
  #versions = new Map();
  response(deviceId, known, snapshot) {
    if (snapshot.metadataOnly) return snapshot;
    const current = baseline(snapshot);
    const previous = this.#versions.get(`${deviceId}:${known}`);
    const key = `${deviceId}:${snapshot.dataVersion}`;
    this.#versions.delete(key);
    this.#versions.set(key, current);
    if (this.#versions.size > 32) this.#versions.delete(this.#versions.keys().next().value);
    if (!previous || previous.scope !== current.scope || missing(previous.orders, current.orders)
        || missing(previous.shipments, current.shipments)) return snapshot;
    const changed = new Set();
    const parents = new Set();
    const shipments = snapshot.shipments.filter(row => {
      if (current.shipments.get(row.id) === previous.shipments.get(row.id)) return false;
      changed.add(row.id);
      parents.add(row.orderId);
      return true;
    });
    const orders = snapshot.orders.filter(row => parents.has(row.id) || current.orders.get(row.id) !== previous.orders.get(row.id));
    if (!orders.length && !shipments.length) return snapshot;
    return {
      ...snapshot, orders, shipments,
      delta: { version: 1, base: known, orders: orders.length, shipments: shipments.length },
      shipmentIdentifiers: snapshot.shipmentIdentifiers.filter(row => changed.has(row.shipmentId)),
      events: snapshot.events.filter(row => changed.has(row.shipmentId))
    };
  }
}

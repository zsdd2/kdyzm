import { hash } from './security.mjs';

// Keep one device's last visible batch, with a hard limit even if the response later exceeds the wire budget.
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_ROWS = 1500;

export class SnapshotProjection {
  #previous;

  begin(scope, { rules, catalog, now }) {
    const key = hash(JSON.stringify([scope, rules, catalog]));
    const previous = this.#previous;
    const reusable = previous?.key === key && previous.now <= now ? previous.rows : undefined;
    const rows = new Map();
    this.#previous = { key, now, rows };
    let remaining = MAX_BYTES;
    return (shipment, order, unverified, project) => {
      if (!order || rows.size >= MAX_ROWS || remaining <= 0) return project();
      // The sibling-derived PDD flag can change even when the parcel and its parent did not.
      const input = hash(JSON.stringify([shipment, order, unverified]));
      const cached = reusable?.get(shipment.id);
      const hit = cached?.input === input;
      // Response trimming mutates nested fields. Never hand a caller references retained across requests.
      const result = hit ? JSON.parse(cached.json) : project();
      const json = hit ? cached.json : JSON.stringify(result);
      const size = hit ? cached.size : Buffer.byteLength(json);
      if (size <= remaining) {
        rows.set(shipment.id, hit ? cached : { input, json, size });
        remaining -= size;
      }
      return result;
    };
  }
}

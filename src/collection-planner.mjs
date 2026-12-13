import { activeKnownParcels, isActiveKnownOrder } from './collector-enrichment.mjs';
import { COLLECTION_COOLDOWN, nextRoutine, parcelPhase, routineMinutes, scheduledSyncAt } from './collection-schedule.mjs';

const MINUTE = 60000;
const day = time => Math.floor((time + 8 * 3600000) / 86400000);
const ROUTINE_LIMIT = 18;

function classify(order, previous, phases = new Set()) {
  if (!isActiveKnownOrder(order)) return;
  const counters = new Map(previous ? JSON.parse(previous.cycle) : []);
  const urgent = [], parcels = activeKnownParcels(order);
  let dispatch = false;
  if (!parcels.length) phases.add('pending');
  for (const parcel of parcels) {
    const phase = parcelPhase(parcel, order);
    phases.add(phase);
    if (phase === 'dispatch') dispatch = true;
    if (phase === 'missing_code' || phase === 'exception') {
      const key = JSON.stringify([parcel.id, parcel.pickupCycle?.id || '', phase]);
      urgent.push([key, counters.get(key) || 0]);
    }
  }
  if (urgent.length || dispatch) return { cycle: JSON.stringify(urgent), urgent: urgent.some(([, count]) => count < 3), dispatch };
}

function nextCheck(platform, time, plan) {
  const minutes = plan.urgent ? 15 : plan.dispatch ? 30 : 0;
  if (!minutes) return 0;
  // Round to the platform's 15-minute grid, tolerating the scheduler's polling delay.
  return scheduledSyncAt(platform, time + (minutes - 15) * MINUTE, 15);
}

export function createCollectionPlanner(store) {
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS collection_details (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    order_id TEXT NOT NULL, cycle TEXT NOT NULL, urgent INTEGER NOT NULL, dispatch INTEGER NOT NULL,
    due INTEGER NOT NULL, PRIMARY KEY(account_id,order_id));
    CREATE INDEX IF NOT EXISTS collection_due ON collection_details(account_id,due);
    CREATE TABLE IF NOT EXISTS collection_pauses (platform TEXT PRIMARY KEY, resume_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS collection_daily (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    day INTEGER NOT NULL, routine INTEGER NOT NULL, targeted INTEGER NOT NULL, PRIMARY KEY(account_id,day))`);
  const remove = db.prepare('DELETE FROM collection_details WHERE account_id=? AND order_id=?');
  const save = db.prepare('INSERT OR REPLACE INTO collection_details VALUES(?,?,?,?,?,?)');
  const read = db.prepare('SELECT * FROM collection_details WHERE account_id=? AND order_id=?');
  const stats = db.prepare('SELECT routine,targeted FROM collection_daily WHERE account_id=? AND day=?');
  const pause = db.prepare('SELECT resume_at FROM collection_pauses WHERE platform=?');
  const lastOther = db.prepare(`SELECT MAX(json_extract(data,'$.lastAttemptAt')) AS time
    FROM accounts WHERE json_extract(data,'$.platform')<>?`);
  const pausedUntil = (platform, time) => {
    const until = pause.get(platform)?.resume_at;
    return until > time ? until : 0;
  };
  const quotaUsed = (id, time) => stats.get(id, day(time))?.routine >= ROUTINE_LIMIT;
  const due = db.prepare(`SELECT order_id FROM collection_details WHERE account_id=? AND due>0 AND due<=?
    ORDER BY due,urgent DESC,order_id LIMIT 25`);
  const write = (account, id, plan, time, retainedDue) => {
    save.run(account.id, id, plan.cycle, +plan.urgent, +plan.dispatch, retainedDue ?? nextCheck(account.platform, time, plan));
  };
  return {
    pausedUntil,
    quotaUsed,
    pauseOnRejection(platform, error, time) {
      const minutes = error.code === 'UPSTREAM_BLOCKED' ? 60 : error.code === 'UPSTREAM_RATE_LIMITED' ? 30 : 0;
      if (!minutes) return 0;
      const retry = Math.min(Number(error.platformRetryAfterMs || error.retryAfterMs) || 0, 86400000);
      const until = time + Math.max(minutes * MINUTE, retry);
      db.prepare(`INSERT INTO collection_pauses VALUES(?,?) ON CONFLICT(platform)
        DO UPDATE SET resume_at=MAX(resume_at,excluded.resume_at)`).run(platform, until);
      return pausedUntil(platform, time);
    },
    automaticAfter(account, job, time) {
      let after = pausedUntil(account.platform, time);
      if (job.automatic && !job.orderId && !job.startedAt && quotaUsed(account.id, time)) {
        const midnight = (day(time) + 1) * 86400000 - 8 * 3600000;
        after = Math.max(after, scheduledSyncAt(account.platform, midnight));
      }
      const latest = lastOther.get(account.platform).time;
      return latest ? Math.max(after, latest + COLLECTION_COOLDOWN) : after;
    },
    summary(id, time) {
      const next = db.prepare('SELECT MIN(due) AS next FROM collection_details WHERE account_id=? AND due>0').get(id);
      return { nextDetailAt: next.next || 0, today: stats.get(id, day(time)) || { routine: 0, targeted: 0 },
        pausedUntil: pausedUntil(store.account(id)?.platform || '', time) };
    },
    routineDue(account, time) {
      return account.nextSyncAt <= time && !quotaUsed(account.id, time);
    },
    targets(account, time) {
      return due.all(account.id, time).map(row => row.order_id);
    },
    stillDue(account, job, order, time) {
      const previous = read.get(account.id, job.orderId);
      const plan = classify(order, previous);
      if (!plan) { remove.run(account.id, job.orderId); return false; }
      if (job.startedAt && job.continuation) return true;
      const sameRate = previous && +plan.urgent === previous.urgent && +plan.dispatch === previous.dispatch;
      write(account, job.orderId, plan, time, sameRate ? previous.due : undefined);
      return sameRate && previous.due > 0 && previous.due <= time;
    },
    start(account, job, time) {
      if (!job.automatic) return;
      const targeted = !!job.orderId;
      store.transaction(() => {
        db.prepare(`INSERT INTO collection_daily VALUES(?,?,?,?) ON CONFLICT(account_id,day) DO UPDATE SET
          routine=routine+excluded.routine,targeted=targeted+excluded.targeted`).run(account.id, day(time), +!targeted, +targeted);
        db.prepare('DELETE FROM collection_daily WHERE day<?').run(day(time) - 30);
        if (!targeted) return;
        const previous = read.get(account.id, job.orderId);
        if (previous) {
          const counts = JSON.parse(previous.cycle).map(([key, count]) => [key, Math.min(3, count + 1)]);
          write(account, job.orderId, { ...previous, cycle: JSON.stringify(counts), urgent: counts.some(([, count]) => count < 3) }, time);
        }
      });
    },
    completed(account, job, orders, time, checked) {
      const phases = new Set();
      store.transaction(() => {
        const rows = job.orderId ? [read.get(account.id, job.orderId)].filter(Boolean)
          : db.prepare('SELECT * FROM collection_details WHERE account_id=?').all(account.id);
        const remaining = new Map(rows.map(row => [row.order_id, row]));
        for (const order of orders) {
          const previous = remaining.get(order.id);
          const plan = classify(order, previous, phases);
          if (!plan) continue;
          // An incomplete list refresh cannot postpone the missing order's scheduled detail check.
          const retain = previous && !checked.has(order.platformOrderId)
            && previous.urgent === +plan.urgent && previous.dispatch === +plan.dispatch;
          write(account, order.id, plan, time, retain ? previous.due : undefined);
          remaining.delete(order.id);
        }
        if (job.orderId) {
          if (remaining.has(job.orderId)) remove.run(account.id, job.orderId);
          return;
        }
        for (const id of remaining.keys()) remove.run(account.id, id);
        const intervalMinutes = routineMinutes(phases, time);
        store.updateAccount(account.id, { lastFullSuccessAt: time, intervalMinutes, nextSyncAt: nextRoutine(account.platform, time, intervalMinutes) });
      });
    },
  };
}

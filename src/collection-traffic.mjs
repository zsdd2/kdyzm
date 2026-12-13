import { hash } from './security.mjs';

const beijingDay = time => Math.floor((time + 8 * 3600000) / 86400000);
const RETENTION_DAYS = 30;

export function createCollectionTraffic(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS collection_traffic (
    day INTEGER NOT NULL, account_hash TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('automatic', 'manual', 'foreground')),
    requests INTEGER NOT NULL, PRIMARY KEY(day, account_hash, kind)
  ) WITHOUT ROWID`);
  const increment = db.prepare(`INSERT INTO collection_traffic (day, account_hash, kind, requests) VALUES (?, ?, ?, 1)
    ON CONFLICT(day, account_hash, kind) DO UPDATE SET requests = requests + 1`);
  const prune = db.prepare('DELETE FROM collection_traffic WHERE day <= ?');
  const read = db.prepare('SELECT kind, requests FROM collection_traffic WHERE day = ? AND account_hash = ?');
  let lastPrunedDay;

  return {
    record(accountId, time, kind) {
      const day = beijingDay(time);
      increment.run(day, hash(accountId), kind);
      if (day !== lastPrunedDay) {
        prune.run(day - RETENTION_DAYS);
        lastPrunedDay = day;
      }
    },
    summary(accountId, time) {
      const counts = { automatic: 0, manual: 0, foreground: 0, total: 0 };
      for (const { kind, requests } of read.all(beijingDay(time), hash(accountId))) {
        counts[kind] = requests;
        counts.total += requests;
      }
      return counts;
    },
  };
}

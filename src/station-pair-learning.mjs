import { createHmac } from 'node:crypto';
import { hash, fail, onlyKeys } from './security.mjs';
import { createStationPairVerifier, cycleReference, waybillReference } from './station-pair-proof.mjs';
import { stationKey } from './station-text.mjs';

const DAY = 86400000;
const day = time => Math.floor((time + 8 * 3600000) / DAY);
const scopeKey = device => hash(JSON.stringify([device.id, ...['familyIds', 'legacyAccountIds', 'accountIds']
  .map(key => [...new Set(device[key] || [])].sort())]));
const keyOf = row => hash(JSON.stringify([row.scope, row.prefix, row.suffix, row.cabinet]));
const idPattern = /^[A-Za-z0-9_-]{1,100}$/;
const emptyStats = () => ({ observations: 0, holdoutPassed: 0, holdoutFailed: 0 });
const emptyDay = () => ({ ...emptyStats(), withdrawn: 0, rejected: 0 });
const bump = (counts, key) => { counts[key] = (counts[key] || 0) + 1; };

// Track changes to the original platform evidence, including code rotation within one pickup cycle.
// Keep neither the low-entropy code nor the transport proof in the learning ledger.
function evidenceVersion(key, ship, arrivalAt) {
  const events = (ship.logisticsEvents || []).filter(event => event.time === arrivalAt)
    .map(event => JSON.stringify([event.description, event.timePrecision, event.provider])).sort();
  const fields = [ship.id, ship.pickupCode, ship.arrivalAt, ship.arrivalAtSource, ship.arrivalAtPrecision, ship.stationSource, events];
  return createHmac('sha256', key).update('station-evidence-v1\n').update(JSON.stringify(fields)).digest('hex');
}

// An observation has to arrive *after* the training threshold was reached. Replaying a backlog cannot validate itself.
function classify(rows, available) {
  const first = rows[0];
  const seen = new Set(), days = new Set(), lockers = new Set(), scores = new Map();
  let readyAt = 0, passed = false, reason = '';
  for (const row of rows) {
    if (row.withdrawnAt) { reason = 'WITHDRAWN'; continue; }
    if (!available(row)) { reason ||= 'REVOKED'; continue; }
    const conflict = row.stationId !== first.stationId || row.anchor !== first.anchor;
    if (conflict) reason ||= 'CONFLICT';
    if (seen.has(row.waybillRef)) continue;
    seen.add(row.waybillRef);
    if (readyAt && row.arrivalAt > readyAt && (!reason || conflict)) {
      scores.set(row.id, conflict ? 'holdoutFailed' : 'holdoutPassed');
      if (!conflict) passed = true;
    }
    if (reason) continue;
    days.add(day(row.arrivalAt));
    if (row.locker) lockers.add(row.locker);
    if (!readyAt && seen.size >= 3 && days.size >= 2 && (!first.cabinet || lockers.size >= 2)) readyAt = row.seenAt;
  }
  if (reason) for (const [id, score] of scores) if (score === 'holdoutPassed') scores.delete(id);
  const status = reason ? 'frozen' : passed ? 'validated' : readyAt ? 'validating' : 'collecting';
  return { status, scores, reason: reason || (passed ? '' : readyAt ? 'NEED_HOLDOUT' : 'INSUFFICIENT') };
}

export class StationPairLearning {
  constructor({ store, stations, now }) {
    this.store = store;
    this.db = store.db;
    this.stations = stations;
    this.now = now;
    this.db.exec(`CREATE TABLE IF NOT EXISTS station_pair_evidence (
      scope TEXT NOT NULL, id TEXT NOT NULL, seen_at INTEGER NOT NULL, withdrawn_at INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL, PRIMARY KEY(scope,id));
      CREATE INDEX IF NOT EXISTS station_pair_age ON station_pair_evidence(seen_at);`);
  }

  rows(scope, now) {
    const sql = 'SELECT id,scope,seen_at,withdrawn_at,data FROM station_pair_evidence WHERE seen_at >= ?';
    const args = [now - 90 * DAY];
    if (scope) args.push(scope);
    return this.db.prepare(sql + (scope ? ' AND scope=?' : '') + ' ORDER BY rowid').all(...args)
      .map(row => ({ id: row.id, scope: row.scope, seenAt: row.seen_at, withdrawnAt: row.withdrawn_at, ...JSON.parse(row.data) }));
  }

  submit(device, batch) {
    onlyKeys(batch, ['items']);
    if (!Array.isArray(batch.items) || batch.items.length > 20) fail(400, 'INVALID_CANDIDATES', '站点学习批次无效');
    const scope = scopeKey(device), now = this.now(), acceptedIds = [];
    const config = this.stations.aiConfig();
    const verify = batch.items.some(item => item?.action === 'observe') && config.enabled
      ? createStationPairVerifier({ store: this.store, stations: this.stations, device, now }) : null;
    return this.stations.transaction(() => {
      this.db.prepare('DELETE FROM station_pair_evidence WHERE seen_at < ?').run(now - 90 * DAY);
      const old = this.db.prepare('SELECT id FROM station_pair_evidence WHERE scope=? AND id=?');
      const insert = this.db.prepare('INSERT INTO station_pair_evidence(scope,id,seen_at,withdrawn_at,data) VALUES(?,?,?,?,?)');
      let size = this.db.prepare('SELECT COUNT(*) AS n FROM station_pair_evidence WHERE scope=?').get(scope).n;
      for (const item of batch.items) {
        if (!item || typeof item.id !== 'string' || !idPattern.test(item.id)) fail(400, 'INVALID_CANDIDATES', '学习记录标识无效');
        const withdraw = item.action === 'withdraw';
        onlyKeys(item, withdraw ? ['id', 'action'] : ['id', 'action', 'shipmentId', 'smsAt', 'stationName', 'codeProof']);
        if (withdraw !== item.id.startsWith('w-') || !withdraw && item.action !== 'observe') fail(400, 'INVALID_CANDIDATES', '学习记录操作无效');
        const id = withdraw ? item.id.slice(2) : item.id;
        if (!idPattern.test(id)) fail(400, 'INVALID_CANDIDATES', '学习记录标识无效');
        if (old.get(scope, id)) {
          if (withdraw) {
            this.db.prepare('UPDATE station_pair_evidence SET withdrawn_at=? WHERE scope=? AND id=? AND withdrawn_at=0').run(now, scope, id);
          }
        } else {
          if (size >= 2000) fail(429, 'STATION_QUEUE_FULL', '站点学习记录达到上限');
          let value = { reason: 'WITHDRAWN' };
          if (!withdraw) {
            if (!verify) continue;
            value = verify(item);
            if (!value.reason) {
              value.anchor = hash(stationKey(this.stations.station(value.stationId).name));
              value.evidenceVersion = evidenceVersion(this.stations.key, this.store.shipment(value.shipmentId), value.arrivalAt);
            }
          }
          insert.run(scope, id, now, withdraw ? now : 0, JSON.stringify(value));
          size++;
        }
        acceptedIds.push(item.id);
      }
      const { rules } = this.evaluate(device, now);
      return { acceptedIds, rules, expiresAt: now + DAY };
    });
  }

  evaluate(device, now = this.now()) {
    const { enabled, autoApply } = this.stations.aiConfig();
    const scopes = new Map((device ? [device] : this.store.devices().filter(d => !d.revokedAt)).map(d => [scopeKey(d), d]));
    const catalog = new Map(this.stations.stationRules().stations.map(s => [s.id, hash(stationKey(s.name))]));
    const available = row => {
      const owner = scopes.get(row.scope);
      if (!owner || catalog.get(row.stationId) !== row.anchor) return false;
      let ship;
      try { ship = this.store.operationShipment(owner, row.shipmentId); }
      catch (err) { if ([403, 404, 409].includes(err.status)) return false; throw err; }
      return this.store.canRead(owner, ship) && ship.id === row.shipmentId && !ship.hidden && !ship.deleted
        && cycleReference(ship) === row.cycleRef && waybillReference(ship) === row.waybillRef
        && hash(stationKey(ship.station)) === row.anchor && !ship.logisticsTruncated && ship.waybillVerification !== 'unverified'
        && evidenceVersion(this.stations.key, ship, row.arrivalAt) === row.evidenceVersion;
    };
    const totals = { ...emptyDay(), distinctWaybills: 0, patterns: 0, collecting: 0, validating: 0, validated: 0, frozen: 0, active: 0 };
    const byPlatform = { taobao: emptyStats(), jd: emptyStats(), pdd: emptyStats() };
    const reasons = {}, today = emptyDay(), groups = new Map(), waybills = new Set(), rules = [];
    const report = { version: 1, asOf: now, enabled, autoApply, totals, byPlatform, reasons, today };
    for (const row of this.rows(device && scopeKey(device), now)) {
      if (row.withdrawnAt) {
        totals.withdrawn++;
        if (day(row.withdrawnAt) === day(now)) today.withdrawn++;
      }
      if (row.reason) {
        if (row.reason !== 'WITHDRAWN') {
          totals.rejected++;
          if (day(row.seenAt) === day(now)) today.rejected++;
        }
        bump(reasons, row.reason);
        continue;
      }
      const key = keyOf(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
      waybills.add(row.waybillRef);
    }
    totals.patterns = groups.size;
    totals.distinctWaybills = waybills.size;
    const activeByScope = new Map();
    for (const rows of groups.values()) {
      const { status, scores, reason } = classify(rows, available);
      totals[status]++;
      if (reason) bump(reasons, reason);
      const seen = new Set();
      for (const row of rows) {
        if (seen.has(row.waybillRef)) { bump(reasons, 'DUPLICATE'); continue; }
        seen.add(row.waybillRef);
        const result = scores.get(row.id);
        for (const stats of [totals, byPlatform[row.platform], ...(day(row.seenAt) === day(now) ? [today] : [])]) {
          stats.observations++;
          if (result) stats[result]++;
        }
      }
      if (status !== 'validated') continue;
      if (!enabled || !autoApply) { bump(reasons, 'DISABLED'); continue; }
      const { scope, stationId, prefix, suffix, cabinet } = rows[0];
      const count = activeByScope.get(scope) || 0;
      if (count >= 100) { bump(reasons, 'CAPACITY'); continue; }
      activeByScope.set(scope, count + 1);
      totals.active++;
      if (device) rules.push({ stationId, prefix, suffix, cabinet });
    }
    return { report, rules };
  }
}

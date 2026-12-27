import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { safeStationValidationFailure } from '../src/station-text.mjs';
import { safeRecognitionConflict } from '../src/interaction-diagnostics.mjs';
import { observeParcelEta, summarizeParcelEta } from './parcel-eta-observations.mjs';
import { fullScopeReasons, includeSharedOwners, taskDisposition } from './recognition-audit-scope.mjs';

const hash = value => createHash('sha256').update(String(value)).digest('hex');
const ref = value => value ? hash(value).slice(0, 12) : '';
const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value || {}, key)).map(key => [key, value[key]]));
const countBy = (items, key) => items.reduce((out, item) => { const name = key(item); out[name] = (out[name] || 0) + 1; return out; }, {});
const DAY = 86400000;
const SHANGHAI_OFFSET = 8 * 60 * 60 * 1000;
const RECENT_DAYS = 15;
const failureCategories = ['JSON_PARSE', 'SCHEMA_FIELDS', 'TYPE_MISMATCH', 'ENUM_MISMATCH', 'CANDIDATE_NOT_FOUND', 'EVIDENCE_NOT_IN_INPUT', 'HARD_CONFLICT'];
const failureFields = ['version', 'target', 'action', 'reasonCode', 'candidateId', 'evidence', 'requiresReview', 'evidence.sourceId', 'evidence.quote'];
const readinessReasons = [
  'READY', 'AI_DISABLED', 'LOGISTICS_DISABLED', 'CHANNEL_MISSING', 'CHANNEL_DISABLED',
  'CREDENTIAL_MISSING', 'CHANNEL_INCOMPLETE', 'SERVICE_STOPPING'
];
const reviewReasons = ['STATION_EVIDENCE_MISSING', 'NO_REVIEW_EVIDENCE', 'AI_REVIEW_REQUIRED', 'AI_INVALID_RESULT', 'SOURCE_CHANGED'];
const safeValidation = value => failureCategories.includes(value?.category)
  ? { category: value.category, fields: (Array.isArray(value.fields) ? value.fields : []).filter(field => failureFields.includes(field)) } : undefined;
const numeric = ['seq', 'time', 'status', 'durationMs', 'count', 'ackCount', 'ageMs', 'appBuild', 'failureCapacity', 'failureRetained', 'failureDropped'];
const enums = {
  source: ['server', 'device'], kind: ['snapshot', 'shipment_detail', 'operations', 'sync_job', 'accounts', 'feedback', 'recognition', 'other_device'],
  result: ['success', 'metadata_only', 'not_modified', 'accepted', 'rejected', 'error'], mode: ['compact', 'full'],
  phase: ['request', 'import', 'sync', 'session'], trigger: ['manual', 'passive', 'order', 'enhancement'],
  ackResult: ['applied', 'already_applied', 'rejected', 'conflict', 'error'],
  stage: ['sync', 'request', 'validation', 'import', 'store_lock', 'database_read', 'upgrade_backup', 'core_init', 'core_execute', 'json', 'projection', 'persistence', 'cursor_commit', 'ack'],
  errorCode: [
    'none', 'network', 'unauthorized', 'invalid_response', 'stale_snapshot', 'core_timeout', 'core_interrupted',
    'stage_failed', 'cursor_failed', 'ack_rejected', 'collection_failed', 'credentials_unavailable', 'unavailable'
  ],
};
export function safeInteraction(event) {
  const safe = {};
  for (const [key, allowed] of Object.entries(enums)) if (allowed.includes(event[key])) safe[key] = event[key];
  const conflict = safeRecognitionConflict(event);
  if (conflict) safe.recognitionConflict = conflict;
  for (const key of numeric) if (Number.isSafeInteger(event[key]) && event[key] >= 0) safe[key] = event[key];
  for (const key of ['metadataOnly', 'durationCapped', 'failureSummary']) if (typeof event[key] === 'boolean') safe[key] = event[key];
  for (const [key, length] of [['operationId', 32], ['dataVersion', 64], ['deviceKey', 12]])
    if (typeof event[key] === 'string' && new RegExp(`^[a-f0-9]{${length}}$`).test(event[key])) safe[key] = event[key];
  return safe;
}
// Older servers expose only the localized sync-jobs message. Never retain unmatched provider text.
const accountErrors = new Map([
  ['平台登录态已失效，请在后台更新登录信息', 'ACCOUNT_EXPIRED'],
  ['平台暂时限流，已保存进度并等待重试', 'UPSTREAM_RATE_LIMITED'],
  ['平台拒绝访问或触发风控，请稍后重试', 'UPSTREAM_BLOCKED'],
  ['平台返回字段暂不可解析，已保留原记录', 'UPSTREAM_FORMAT'],
  ['平台接口暂不可用，请稍后重试', 'UPSTREAM_ERROR']
]);
function safeAccount(account, now) {
  const age = time => Number.isSafeInteger(time) && time > 0 ? Math.max(0, now - time) : null;
  const counts = (source, keys) => pick(source, keys.filter(key => Number.isSafeInteger(source?.[key]) && source[key] >= 0));
  const schedule = counts(account.schedule, ['pausedUntil', 'nextDetailAt']);
  const today = counts(account.schedule?.today, ['routine', 'targeted']);
  if (Object.keys(today).length) schedule.today = today;
  return {
    accountRef: ref(account.id),
    ...pick(account, ['platform', 'status', 'enabled', 'lastSuccessAt', 'lastFullSuccessAt', 'lastAttemptAt', 'nextSyncAt', 'collectionCoverage']),
    hasError: !!account.error,
    errorCode: account.error ? accountErrors.get(account.error) ?? 'unknown' : 'none',
    warningCount: Array.isArray(account.warnings) ? account.warnings.length : null,
    freshnessMs: age(account.lastSuccessAt), fullFreshnessMs: age(account.lastFullSuccessAt),
    ...(Object.keys(schedule).length ? { schedule } : {})
  };
}
// A stale notice can be acknowledged without replacing an earlier confirmed match on the same task.
function preOrderNotices(tasks) {
  const items = [];
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
  for (const task of tasks) {
    const keptConfirmation = task.status === 'resolved';
    const notice = keptConfirmation ? task.ignoredReport : task;
    if (!notice || taskDisposition(notice) !== 'excluded_before_order') continue;
    if (keptConfirmation && (!task.id || notice.id !== task.id || !Number.isSafeInteger(task.reportRevision)
      || !Number.isSafeInteger(notice.reportRevision) || notice.reportRevision <= task.reportRevision)) continue;
    items.push({ taskRef: ref(task.id), orderRef: ref(notice.orderId), shipmentRef: ref(notice.shipmentId), keptConfirmation,
      revision: count(notice.reportRevision), retryCount: count(notice.retryCount), aiAttempts: count(notice.aiAttempts) });
  }
  return { total: items.length, withPriorConfirmation: items.filter(item => item.keptConfirmation).length, items };
}
function safeDetail(detail) {
  const orderTimes = pick(detail.order, ['orderDate', 'orderDateSource', 'orderDatePrecision']);
  return { orderRef: ref(detail.order.id), platform: detail.order.platform,
    ...orderTimes,
    shipments: detail.shipments.map(row => ({ shipmentRef: ref(row.id), cycleRef: ref(row.pickupCycle?.id), ...pick(row, ['status', 'picked', 'pickedAt', 'pickupConfirmedAt', 'logisticsState', 'logisticsTruncated']),
      ...pick({ ...row, ...row.platformView }, ['shippedAt', 'shippedAtSource', 'shippedAtPrecision', 'arrivalAt', 'arrivalAtSource', 'arrivalAtPrecision']),
      storedTimes: pick(row, ['shippedAt', 'shippedAtSource', 'shippedAtPrecision', 'arrivalAt', 'arrivalAtSource', 'arrivalAtPrecision']),
      hasPickupCode: !!row.pickupCode, hasStation: !!row.station, eventCount: row.logisticsEvents?.length || 0,
      station: { ref: ref(row.platformView?.station?.id), hasSubLocation: !!row.platformView?.station?.subLocation, conflict: !!row.platformView?.station?.conflict },
      pickupEvidence: pick(row.pickupCompletion?.evidence, ['kind', 'eventTime', 'timePrecision']),
      unknownEventTimes: (row.logisticsEvents || []).filter(event => !event.time).length,
      quality: row.platformView?.quality,
      arrivalCandidates: (row.platformView?.arrivalEvidence?.candidates || []).map(candidate => pick(candidate, ['time', 'precision', 'source', 'eventRef', 'usableForCurrent'])) })) };
}
async function taskSnapshotChanged(read, initial) {
  // A phone can submit or reassign a notice while the full audit is reading order details.
  // Compare the retained rows and aggregate counts in memory, not the scheduler's running state.
  const latest = await read('/v1/diagnostics/recognition-tasks');
  return !isDeepStrictEqual(initial.tasks, latest.tasks) || !isDeepStrictEqual(initial.groups, latest.groups);
}

async function readInteractions(read, summary, cursor = {}) {
  let { after = 0, windowId } = cursor;
  let resetOnce = false, seenLastSeq = 0;
  for (;;) {
    const windowQuery = windowId ? '&windowId=' + encodeURIComponent(windowId) : '';
    const page = await read(`/v1/diagnostics/interactions?limit=100&after=${after}${windowQuery}`);
    if (page.resetRequired === true) {
      assert.ok(windowId && !resetOnce);
      if (summary.events.length) summary.beforeReset = { windowId, eventCount: summary.events.length };
      resetOnce = true; summary.coverageGap = true;
      after = 0; windowId = undefined; seenLastSeq = 0;
      if (page.events === undefined && page.window === undefined) continue;
    } else assert.equal(page.resetRequired, false);
    assert.match(page.windowId, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.ok(!windowId || windowId === page.windowId);
    const { firstSeq, lastSeq } = page.window;
    assert.ok(Number.isSafeInteger(firstSeq) && firstSeq >= 0 && Number.isSafeInteger(lastSeq) && lastSeq >= firstSeq);
    assert.ok((firstSeq === 0) === (lastSeq === 0) && lastSeq >= Math.max(after, seenLastSeq) && Array.isArray(page.events));
    if (firstSeq > after + 1) summary.coverageGap = true;
    let lastRead = Math.max(after, firstSeq - 1);
    for (const event of page.events) {
      assert.equal(event.seq, lastRead + 1);
      lastRead = event.seq;
    }
    assert.ok(lastRead <= lastSeq);
    if (page.nextCursor === null) assert.equal(lastRead, lastSeq);
    else assert.ok(page.events.length > 0 && page.nextCursor === lastRead && lastRead < lastSeq);
    windowId = page.windowId;
    seenLastSeq = lastSeq;
    summary.window = pick(page.window, ['firstSeq', 'lastSeq', 'retained', 'dropped', 'total']);
    summary.events.push(...page.events.map(safeInteraction));
    if (page.nextCursor === null) return { after: lastRead, windowId };
    after = lastRead;
  }
}

export async function runRecognitionAudit({ get, previous = {}, checkpoint, now = Date.now(), scheduledAt = null, full = false, clock = Date.now }) {
  const report = { schemaVersion: 1, scheduledAt, startedAt: new Date(now).toISOString(), complete: false, requests: 0,
    details: [], interactions: { events: [], coverageGap: false }, limits: ['Retained windows are not full-day traffic.', 'Unverified fields are not accuracy measurements.', 'Inactive issues remain unresolved until verified.'] };
  const cache = structuredClone(previous), read = async path => { assert.match(path, /^\/v1\/diagnostics\//); report.requests++; return get(path); };
  const baseHash = hash(JSON.stringify(previous));
  const recovery = checkpoint?.baseHash === baseHash ? structuredClone(checkpoint) : { baseHash };
  if (recovery.etaObservations) cache.etaObservations = recovery.etaObservations;
  async function pages(path, field) {
    let after = 0, first, count = 0; const items = [], seen = new Set();
    do {
      const page = await read(`${path}?limit=100&after=${after}`); first ||= page;
      assert.ok(Array.isArray(page[field]));
      for (const item of page[field]) {
        const id = field === 'orders' ? item.id : item.shipmentId || item.id;
        if (field === 'orders') assert.match(id, /^[a-f0-9]{32}$/);
        if (id) { assert.ok(!seen.has(id)); seen.add(id); }
        items.push(item);
      }
      count++;
      assert.ok(page.nextCursor === null || Number.isSafeInteger(page.nextCursor) && page.nextCursor > after);
      after = page.nextCursor;
    } while (after !== null);
    return { first, items, pages: count };
  }
  try {
    const status = await read('/v1/diagnostics/status'); report.serverVersion = status.serverVersion;
    assert.equal(status.scope, 'diagnostics:read');
    const accountData = await read('/v1/diagnostics/accounts');
    report.accounts = accountData.accounts.map(account => safeAccount(account, now));
    const taskSummary = await read('/v1/diagnostics/recognition-tasks'), tasks = taskSummary.tasks;
    const review = await pages('/v1/diagnostics/recognition-review', 'samples');
    report.reviewPages = review.pages; report.activeSamples = review.items.length;
    report.rules = review.first.rules; report.ai = review.first.ai;
    report.learning = { enabled: review.first.learning?.enabled, lastRun: review.first.learning?.lastRun ?? null,
      ...(readinessReasons.includes(review.first.learning?.readinessReason) ? { readinessReason: review.first.learning.readinessReason } : {}) };
    report.methodGroups = taskSummary.groups || [];
    report.taskCounts = taskSummary.groups ? taskSummary.groups.reduce((counts, group) => {
      for (const [state, count] of Object.entries(group.states)) counts[state] = (counts[state] || 0) + count;
      return counts;
    }, {}) : countBy(tasks, task => task.status);
    const totalTasks = Object.values(report.taskCounts).reduce((sum, count) => sum + count, 0);
    report.taskDetailCoverage = { returned: tasks.length, total: totalTasks, limited: totalTasks > tasks.length, ledgerIsFullCurrentState: false };
    report.preOrderNotices = preOrderNotices(tasks);
    if (totalTasks > tasks.length) report.limits.push('Task details are truncated; aggregate groups cover all retained tasks. Older ledger entries are historical observations.');
    report.aiReviews = (review.first.aiReviews || []).map(row => ({ reviewRef: ref(row.id), taskRef: ref(row.taskId),
      ...pick(row, ['status', 'target', 'attempts']), validationFailure: safeValidation(row.validationFailure),
      ...(reviewReasons.includes(row.reasonCode) ? { reasonCode: row.reasonCode } : {}),
      ...(typeof row.aiInvoked === 'boolean' ? { aiInvoked: row.aiInvoked } : {}) }));
    const revision = hash(JSON.stringify([status.serverVersion, report.rules]));
    const byOrder = new Map(), forceRead = new Set();
    const cutoff = full ? Math.floor((now + SHANGHAI_OFFSET) / DAY) * DAY - SHANGHAI_OFFSET - (RECENT_DAYS - 1) * DAY
      : now - RECENT_DAYS * DAY;
    const recent = value => Number.isSafeInteger(value) && value > 0 && value >= cutoff && value <= now;
    if (full) {
      const feedback = { available: true, total: 0, kindCounts: {}, reasonCounts: {}, failureCounts: {}, failureFieldCounts: {}, statusCounts: {} };
      const failed = new Map();
      let unlinkedRows = 0;
      report.stationFeedback = feedback;
      feedback.complete = false;
      let before = '0';
      do {
        try {
          const page = await read(`/v1/diagnostics/station-feedback?limit=100&from=${cutoff}&before=${before}`);
          assert.ok(Array.isArray(page.items));
          for (const row of page.items) {
            feedback.total++;
            const state = ['pending', 'review', 'applied', 'failed', 'withdrawn', 'rejected'].includes(row.status) ? row.status : 'unknown';
            feedback.statusCounts[state] = (feedback.statusCounts[state] || 0) + 1;
            // A single candidate can back several corrections. Applied rows can still carry an old failure.
            if (state === 'failed') {
              const id = row.candidateRef;
              if (typeof id !== 'string' || !/^[a-f0-9]{24}$/u.test(id)) unlinkedRows++;
              else {
                const category = /^[A-Z_]{1,64}$/u.test(row.failureCategory) ? row.failureCategory : 'UNKNOWN';
                failed.set(id, failed.has(id) && failed.get(id) !== category ? 'CONFLICT' : category);
              }
            }
            for (const [key, bucket, valid] of [['kind', feedback.kindCounts, /^(station_correction|manual_match)$/],
              ['reasonCode', feedback.reasonCounts, /^[A-Z_]{1,64}$/], ['failureCategory', feedback.failureCounts, /^[A-Z_]{1,64}$/]]) {
              if (typeof row[key] === 'string' && valid.test(row[key])) bucket[row[key]] = (bucket[row[key]] || 0) + 1;
            }
            const validation = safeStationValidationFailure({ category: row.failureCategory, fields: row.failureFields });
            for (const field of validation?.fields || []) feedback.failureFieldCounts[field] = (feedback.failureFieldCounts[field] || 0) + 1;
          }
          if (page.nextCursor !== null) {
            assert.match(page.nextCursor, /^[1-9]\d*$/);
            assert.ok(before === '0' || BigInt(page.nextCursor) < BigInt(before));
          }
          before = page.nextCursor;
        } catch (error) {
          if (before !== '0' || error.code !== 'HTTP_404') throw error;
          feedback.available = false;
          before = null;
        }
      } while (before !== null);
      feedback.complete = feedback.available;
      if (feedback.complete) feedback.failedCandidates = { total: failed.size, categories: countBy([...failed.values()], value => value), unlinkedRows };
    }
    report.orderScope = { recentDays: RECENT_DAYS, legacySamplesWithoutOrder: 0, olderClosedTasksSkipped: 0, recentSampleOrders: 0 };
    const followup = new Set();
    const add = (id, evidence, needsReview = true) => {
      if (!id) return;
      if (needsReview) followup.add(id);
      if (!byOrder.has(id)) byOrder.set(id, []);
      byOrder.get(id).push(evidence);
    };
    for (const sample of review.items) add(sample.orderId, sample.evidenceKey || hash(JSON.stringify(sample)));
    for (const task of tasks) {
      if (!task.orderId) continue;
      const skipClosed = task.status === 'resolved' || !full && task.status === 'ignored';
      if (skipClosed && !recent(task.updatedAt || task.createdAt)) {
        report.orderScope.olderClosedTasksSkipped++;
        continue;
      }
      // Still read the linked order, but a rejected old notice alone is not a reason to reopen it.
      add(task.orderId, [task.id, task.status, task.reasonCode, task.sourceFingerprint, task.evidenceVersion],
        taskDisposition(task) !== 'excluded_before_order');
    }
    const sampleDue = !previous.historyCheckedAt || now - previous.historyCheckedAt >= 7 * DAY;
    report.orderScope.legacySamplesWithoutOrder = review.items.filter(sample => !sample.orderId).length;
    if (report.orderScope.legacySamplesWithoutOrder) report.limits.push('Some active samples lack an order reference. Use targeted platform or order lookup to verify them.');
    const listed = new Map();
    const pendingEta = full && new Set(Object.values(cache.etaObservations || {})
      .filter(row => !row.exclusion && row.shippingObservedAt && !row.arrivalObservedAt).map(row => row.orderRef));
    if (full || sampleDue) {
      const orders = await pages('/v1/diagnostics/orders', 'orders'); report.orderPages = orders.pages;
      const activityDate = order => order.orderDate || order.firstSeenAt;
      const samples = full ? orders.items
        : orders.items.filter(order => !byOrder.has(order.id) && recent(activityDate(order)))
        .sort((a, b) => activityDate(b) - activityDate(a)).slice(0, 3);
      for (const order of samples) {
        if (full) listed.set(order.id, order);
        if (!byOrder.has(order.id)) byOrder.set(order.id, []);
        if (!full) forceRead.add(order.id);
      }
      if (full) {
        Object.assign(report.orderScope, { listedOrders: listed.size, expectedDetailReads: byOrder.size, detailReads: 0, mode: 'full' });
        cache.etaObservations ||= {};
      } else {
        report.orderScope.recentSampleOrders = samples.length;
        cache.historyCheckedAt = now;
      }
    }
    cache.orders ||= {}; report.reusedOrderDetails = 0;
    const fullRows = [];
    try {
      for (const [id, evidence] of byOrder) {
        const orderRef = ref(id), fingerprint = hash(JSON.stringify([revision, evidence]));
        if (!full && !forceRead.has(id) && cache.orders[orderRef]?.fingerprint === fingerprint) { report.reusedOrderDetails++; continue; }
        assert.match(id, /^[a-f0-9]{32}$/);
        const detail = await read(`/v1/diagnostics/orders/${id}`);
        assert.equal(detail.order.id, id);
        const safe = safeDetail(detail);
        if (full) {
          const reasons = fullScopeReasons(detail, { listed: listed.get(id), recent, now, followup: followup.has(id), pendingEta: pendingEta.has(orderRef) });
          if (detail.order.sharedShipmentIds?.length) safe.sharedShipmentRefs = detail.order.sharedShipmentIds.map(ref);
          fullRows.push({ detail, safe, reasons, observedAt: clock() });
          report.orderScope.detailReads++;
        } else report.details.push(safe);
        cache.orders[orderRef] = { fingerprint, checkedAt: now };
      }
    } finally {
      if (full) {
        const selected = includeSharedOwners(fullRows);
        for (const { detail, safe, reasons, observedAt } of selected) {
          report.details.push({ ...safe, scopeReasons: reasons });
          observeParcelEta(cache.etaObservations, detail, observedAt);
        }
        if (fullRows.length === byOrder.size) {
          report.orderScope.expectedDetails = selected.length;
          report.orderScope.outsideWindowClosed = fullRows.length - selected.length;
        }
        fullRows.length = 0;
      }
    }
    cache.issues ||= {};
    for (const task of tasks) {
      const taskRef = ref(task.id), previousIssue = cache.issues[taskRef];
      cache.issues[taskRef] = { taskRef, orderRef: ref(task.orderId), ...pick(task, ['platform', 'target', 'status', 'reasonCode', 'retryCount', 'aiAttempts']),
        disposition: taskDisposition(task),
        firstObservedAt: previousIssue?.firstObservedAt || now, lastObservedAt: now };
    }
    report.issues = Object.values(cache.issues);
    if (recovery.interactions) {
      report.interactions.resumedAfterGap = true;
      report.interactions.recoveryCursor = recovery.interactions;
      report.interactions.priorGapAt = recovery.gapAt;
    }
    cache.interactions = await readInteractions(read, report.interactions, recovery.interactions || previous.interactions);
    const failures = report.interactions.events.filter(event => event.failureSummary);
    report.interactions.uniqueFailures = new Set(failures.map(event => `${event.deviceKey}:${event.operationId}`)).size;
    report.interactions.uncorrelatedErrorRecords = report.interactions.events.filter(event => event.result === 'error' && !event.operationId).length;
    if (full) report.eta = summarizeParcelEta(cache.etaObservations, clock());
    if (report.interactions.coverageGap) {
      recovery.interactions = cache.interactions;
      recovery.gapAt = now;
      report.failure = 'INTERACTION_COVERAGE_GAP';
    } else if (full && await taskSnapshotChanged(read, taskSummary)) {
      report.failure = 'TASK_SNAPSHOT_CHANGED';
    } else {
      report.complete = true; cache.version = 1;
      return { report, cache };
    }
  } catch (error) {
    report.failure = /^HTTP_[0-9]{3}$/.test(error.code || '') ? error.code : 'AUDIT_INCOMPLETE';
  }
  if (full && cache.etaObservations) recovery.etaObservations = cache.etaObservations;
  recovery.failedAt = now;
  recovery.reason = report.failure;
  return { report, cache: previous, checkpoint: recovery };
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function writeJson(path, value) {
  writeFileSync(path + '.tmp', JSON.stringify(value, null, 2) + '\n');
  renameSync(path + '.tmp', path);
}

export async function runSavedRecognitionAudit({ directory, day, ...options }) {
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  const mode = options.full ? 'full' : 'incremental';
  const stem = `recognition-daily-${day}-${mode}`;
  const output = resolve(directory, stem + '.json');
  const cacheFile = resolve(directory, 'recognition-audit-cache.json');
  const checkpointFile = resolve(directory, 'recognition-audit-checkpoint.json');
  const previous = readJson(cacheFile), checkpoint = readJson(checkpointFile);
  const result = await runRecognitionAudit({ ...options, previous, checkpoint, scheduledAt: `${day}T09:30:00+08:00` });
  mkdirSync(directory, { recursive: true });
  // A SQLite write reservation serializes file commits and dies with the process.
  const lock = new DatabaseSync(resolve(directory, 'recognition-audit-lock.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    assert.ok(isDeepStrictEqual(readJson(cacheFile), previous) && isDeepStrictEqual(readJson(checkpointFile), checkpoint),
      'Concurrent audit changed the saved state; retry.');
    const existing = readJson(output);
    const priorReports = existing?.priorIncompleteReports || [];
    if (existing?.complete === false || existing?.interactions?.coverageGap) {
      const archive = `${stem}-incomplete-${Date.parse(existing.startedAt)}-${hash(JSON.stringify(existing)).slice(0, 8)}.json`;
      writeJson(resolve(directory, archive), existing);
      priorReports.push(archive);
    }
    if (priorReports.length) result.report.priorIncompleteReports = priorReports;
    writeJson(output, result.report);
    if (result.report.complete) {
      writeJson(cacheFile, result.cache);
      if (checkpoint) unlinkSync(checkpointFile);
    } else {
      writeJson(checkpointFile, result.checkpoint);
    }
  } finally {
    lock.close();
  }
  return { report: result.report, output };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const day = process.argv[2]; assert.match(day || '', /^\d{4}-\d{2}-\d{2}$/);
  const full = process.argv[3] === '--full';
  assert.ok(process.argv[3] === undefined || full, 'Expected --full or no mode switch');
  const base = process.env.PICKCODE_BASE_URL, token = process.env.PICKCODE_DIAGNOSTIC_TOKEN;
  assert.ok(base && token && !/\s/.test(token), 'Diagnostic configuration missing');
  assert.ok(['http:', 'https:'].includes(new URL(base).protocol));
  let lastRequest = 0;
  const get = async path => {
    const wait = 650 - (Date.now() - lastRequest); if (wait > 0) await new Promise(done => setTimeout(done, wait));
    lastRequest = Date.now();
    const response = await fetch(new URL(path, base), { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw Object.assign(new Error('Diagnostic request failed'), { code: `HTTP_${response.status}` });
    return response.json();
  };
  const { report, output } = await runSavedRecognitionAudit({ get, directory: resolve('artifacts'), full, day });
  console.log(JSON.stringify({ complete: report.complete, serverVersion: report.serverVersion, requests: report.requests, activeSamples: report.activeSamples,
    detailReads: report.orderScope?.detailReads ?? report.details.length, examinedOrders: report.details.length,
    expectedDetailReads: report.orderScope?.expectedDetailReads, expectedDetails: report.orderScope?.expectedDetails,
    reusedOrderDetails: report.reusedOrderDetails,
    uniqueFailures: report.interactions.uniqueFailures, eta: report.eta, failure: report.failure, output }));
  if (!report.complete) process.exitCode = 1;
}

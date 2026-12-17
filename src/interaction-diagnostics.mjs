import { randomBytes } from 'node:crypto';
import { fail, hash, onlyKeys } from './security.mjs';

const DEFAULT_CAPACITY = 2048;
const MAX_BATCH = 50;
const MAX_LIMIT = 100;
const MAX_STATUS = 599;
const MAX_DURATION_MS = 120000;
const MAX_COUNT = 10000;

export const interactionKinds = Object.freeze([
  'snapshot',
  'shipment_detail',
  'operations',
  'sync_job',
  'accounts',
  'feedback',
  'recognition',
  'other_device'
]);
const results = new Set(['success', 'metadata_only', 'not_modified', 'accepted', 'rejected', 'error']);
const modes = new Set(['compact', 'full']);
const ackResults = new Set(['applied', 'already_applied', 'rejected', 'conflict', 'error']);
const phases = new Set(['request', 'import', 'sync', 'session']);
const triggers = new Set(['manual', 'passive', 'order', 'enhancement']);
const stages = new Set(['sync', 'request', 'validation', 'import', 'store_lock', 'database_read', 'upgrade_backup', 'core_init', 'core_execute', 'json', 'projection', 'persistence', 'cursor_commit', 'ack']);
const errorCodes = new Set([
  'none', 'network', 'unauthorized', 'invalid_response', 'stale_snapshot', 'stage_failed', 'core_timeout', 'core_interrupted',
  'cursor_failed', 'ack_rejected', 'collection_failed', 'credentials_unavailable', 'unavailable'
]);
const eventFields = [
  'kind', 'result', 'status', 'durationMs', 'count', 'mode', 'metadataOnly', 'ackCount', 'phase', 'trigger', 'ageMs', 'ackResult',
  'operationId', 'appBuild', 'dataVersion', 'stage', 'errorCode', 'durationCapped', 'failureSummary', 'failureCapacity', 'failureRetained', 'failureDropped'
];
const operationKey = event => `${event.deviceKey}:${event.operationId}`;
const recognitionConflicts = new Set(['RECOGNITION_REPORT_CONFLICT', 'RECOGNITION_REPORT_UNKNOWN', 'RECOGNITION_SOURCE_INACTIVE']);

export function safeRecognitionConflict(event) {
  if (event.source === 'server' && event.kind === 'recognition' && event.phase === 'request'
    && event.result === 'error' && event.status === 409 && recognitionConflicts.has(event.recognitionConflict)) {
    return event.recognitionConflict;
  }
}

export function recordRequestOutcome(diagnostics, context, status, now) {
  if (!context.category) return;
  try {
    const result = status === 304 ? 'not_modified' : status >= 400 ? 'error'
      : (context.operationResult || (context.category === 'snapshot' && context.metadataOnly ? 'metadata_only' : 'success'));
    diagnostics.recordServer({
      kind: context.category, phase: 'request', result, status, durationMs: Math.max(0, now() - context.startedAt),
      mode: context.mode,
      metadataOnly: context.category === 'snapshot' ? context.metadataOnly : undefined,
      count: context.operationAckCount ?? context.reportCount,
      ackCount: context.operationAckCount,
      recognitionConflict: context.recognitionConflict
    }, context.deviceId);
  } catch { /* Diagnostics must never affect the primary request. */ }
}

const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const optionalInteger = (value, min, max) => value === undefined || integer(value, min, max);
const optionalEnum = (value, allowed) => value === undefined || allowed.has(value);

function validateEvent(value, { client = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'INVALID_INPUT', '诊断事件格式不正确');
  if (client) onlyKeys(value, eventFields);
  if (!interactionKinds.includes(value.kind) || !optionalEnum(value.result, results)
    || !optionalInteger(value.status, 100, MAX_STATUS)
    || !optionalInteger(value.durationMs, 0, MAX_DURATION_MS)
    || !optionalInteger(value.count, 0, MAX_COUNT)
    || !optionalEnum(value.mode, modes)
    || (value.metadataOnly !== undefined && typeof value.metadataOnly !== 'boolean')
    || !optionalInteger(value.ackCount, 0, MAX_COUNT)
    || !optionalInteger(value.ageMs, 0, 604800000)
    || !optionalEnum(value.phase, phases)
    || !optionalEnum(value.trigger, triggers)
    || !optionalEnum(value.ackResult, ackResults)
    || (value.operationId !== undefined && (typeof value.operationId !== 'string' || !/^[a-f0-9]{32}$/.test(value.operationId)))
    || !optionalInteger(value.appBuild, 1, 2147483647)
    || (value.dataVersion !== undefined && (typeof value.dataVersion !== 'string' || !/^[a-f0-9]{64}$/.test(value.dataVersion)))
    || !optionalEnum(value.stage, stages) || !optionalEnum(value.errorCode, errorCodes)
    || (value.durationCapped !== undefined && (typeof value.durationCapped !== 'boolean' || value.durationCapped && value.durationMs !== MAX_DURATION_MS))
    || (value.failureSummary !== undefined && (typeof value.failureSummary !== 'boolean' || value.failureSummary && (value.result !== 'error' || !value.operationId || value.kind !== 'sync_job' || !value.stage || !value.errorCode || value.errorCode === 'none')))
    || !optionalInteger(value.failureCapacity, 1, 128)
    || !optionalInteger(value.failureRetained, 0, 128)
    || !optionalInteger(value.failureDropped, 0, MAX_COUNT)) {
    fail(400, 'INVALID_INPUT', '诊断事件包含无效字段');
  }
  const result = {};
  for (const key of eventFields) if (value[key] !== undefined) result[key] = value[key];
  return result;
}

export function createInteractionDiagnostics({ now = Date.now, capacity = DEFAULT_CAPACITY } = {}) {
  if (!integer(capacity, 1, 10000)) throw new Error('interaction diagnostics capacity must be a positive safe integer');
  const salt = randomBytes(16).toString('hex');
  const windowId = randomBytes(12).toString('base64url');
  const events = [];
  let nextSeq = 1;
  let total = 0;
  let dropped = 0;
  const windowStats = () => ({ firstSeq: events[0]?.seq || 0, lastSeq: events.at(-1)?.seq || 0, retained: events.length, dropped, total });
  // This shares the event window's bound; retries never count the same retained operation twice.
  const failureKeys = new Set();

  const deviceKey = deviceId => deviceId ? hash(`${salt}:${deviceId}`).slice(0, 12) : undefined;
  const append = (event, source, deviceId) => {
    try {
      const entry = {
        seq: nextSeq++,
        time: now(),
        source,
        ...event,
        ...(deviceId ? { deviceKey: deviceKey(deviceId) } : {})
      };
      total++;
      if (events.length >= capacity) {
        const removed = events.shift();
        if (removed.failureSummary) failureKeys.delete(operationKey(removed));
        dropped++;
      }
      events.push(entry);
      if (entry.failureSummary) failureKeys.add(operationKey(entry));
      return entry;
    } catch {
      return null;
    }
  };

  return {
    capacity,
    deviceKey,
    recordClient(deviceId, input) {
      if (!Array.isArray(input) || input.length < 1 || input.length > MAX_BATCH) fail(400, 'INVALID_INPUT', '诊断事件批次不正确');
      const normalized = input.map(value => validateEvent(value, { client: true }));
      return { accepted: normalized.filter(event => event.failureSummary && failureKeys.has(`${deviceKey(deviceId)}:${event.operationId}`)
        || append(event, 'device', deviceId)).length };
    },
    recordServer(event, deviceId) {
      try {
        const normalized = validateEvent(event);
        const conflict = safeRecognitionConflict({ ...normalized, source: 'server', recognitionConflict: event.recognitionConflict });
        if (conflict) normalized.recognitionConflict = conflict;
        return append(normalized, 'server', deviceId);
      } catch {
        return null;
      }
    },
    read({ limit = 50, after = 0, cursor, windowId: requestedWindowId } = {}) {
      const effectiveAfter = cursor === undefined ? after : cursor;
      if (!integer(limit, 1, MAX_LIMIT) || !integer(effectiveAfter, 0, Number.MAX_SAFE_INTEGER)) fail(400, 'INVALID_DIAGNOSTIC_QUERY', '诊断游标参数无效');
      if (requestedWindowId !== undefined && (typeof requestedWindowId !== 'string' || requestedWindowId.length < 1 || requestedWindowId.length > 64))
        fail(400, 'INVALID_DIAGNOSTIC_QUERY', '诊断窗口参数无效');
      const window = windowStats();
      const resetRequired = (requestedWindowId !== undefined && requestedWindowId !== windowId) || effectiveAfter > window.lastSeq;
      const selected = (resetRequired ? events : events.filter(event => event.seq > effectiveAfter)).slice(0, limit);
      const nextCursor = selected.length === limit && selected.at(-1)?.seq < window.lastSeq ? selected.at(-1).seq : null;
      const operations = [];
      const keys = new Set(selected.filter(event => event.operationId && event.deviceKey).map(operationKey));
      const groups = keys.size && Map.groupBy(events, operationKey);
      for (const key of keys) {
        const related = groups.get(key), event = related[0];
        operations.push({ operationId: event.operationId, deviceKey: event.deviceKey,
          evidenceScope: 'retained_window', platform: 'unknown',
          collectionFailed: related.some(item => item.errorCode === 'collection_failed'),
          snapshotRequestSucceeded: related.some(item => item.kind === 'snapshot' && item.phase === 'request' && ['success', 'not_modified', 'metadata_only'].includes(item.result)),
          coreExecuteSucceeded: related.some(item => item.stage === 'core_execute' && item.result === 'success'),
          importFailed: related.some(item => item.phase === 'import' && item.result === 'error'),
          errorCodes: [...new Set(related.filter(item => item.result === 'error' && item.errorCode && item.errorCode !== 'none').map(item => item.errorCode))]
        });
      }
      return {
        events: selected.map(event => ({ ...event })),
        operations,
        windowId,
        resetRequired,
        window,
        nextCursor
      };
    },
    stats: () => ({ windowId, ...windowStats() })
  };
}

export const interactionLimits = Object.freeze({ maxBatch: MAX_BATCH, maxLimit: MAX_LIMIT, maxDurationMs: MAX_DURATION_MS, maxCount: MAX_COUNT });

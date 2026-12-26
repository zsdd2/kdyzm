import { randomUUID } from 'node:crypto';
import { fail } from './security.mjs';
import { activeKnownOrders } from './collector-enrichment.mjs';
import { createCollectionPlanner } from './collection-planner.mjs';
import { createCollectionTraffic } from './collection-traffic.mjs';
import { COLLECTION_COOLDOWN, collectionVersion, isCollectionStale, quietUntil, scheduledPlatform, scheduledSyncAt } from './collection-schedule.mjs';
import { createLogisticsQueue } from './sync-logistics.mjs';
import { byOrder, stableId } from './store.mjs';

const INTERVAL = COLLECTION_COOLDOWN;
const active = job => ['queued', 'running'].includes(job.state);
const incremental = job => job.automatic || !!job.onlyIfStale;
const observesQuiet = job => job.automatic || job.onlyIfStale && !job.nightOpen;
const safeError = error => ({ ACCOUNT_EXPIRED: '平台登录态已失效，请在后台更新登录信息',
  UPSTREAM_RATE_LIMITED: '平台暂时限流，已保存进度并等待重试',
  UPSTREAM_BLOCKED: '平台拒绝访问或触发风控，请稍后重试', UPSTREAM_FORMAT: '平台返回字段暂不可解析，已保留原记录',
  UPSTREAM_ERROR: '平台接口暂不可用，请稍后重试' })[error?.code] || '同步未完成，已保留原记录，请稍后重试';
const partialErrors = {
  date: { error: '部分订单日期补查失败，已保留原日期', unavailable: '部分订单暂不支持日期补查，日期仍待确认', empty: '部分订单详情未返回有效下单日期' },
  logistics: { error: '部分运单物流查询失败，已保留原轨迹', unavailable: '平台暂未提供部分运单的物流轨迹', empty: '部分运单本次未返回物流轨迹，已保留原记录' },
};

function fullResult(job, result) {
  const parts = [['date', [...(result.orders || []), ...(result.orderUpdates || [])]],
    ['logistics', [...(result.shipments || []), ...(result.logisticsFailures || []).map(item => ({ logisticsState: item.state }))]]];
  for (const [part, items] of parts) {
    const states = items.map(item => {
      const state = item[`${part}State`];
      return ['error', 'unavailable', 'empty'].includes(state) ? state : item[`${part}Error`] ? 'error' : state;
    });
    const state = ['error', 'unavailable', 'empty', 'ok'].find(value => states.includes(value));
    if (state) Object.assign(job, { [`${part}State`]: state, [`${part}Error`]: partialErrors[part][state] || '' });
  }
}

export function createSyncJobs({ store, collector, now, onImported = () => {}, onCompleted = () => {} }) {
  const records = new Map(), scopes = new Map(), queues = new Map(), timers = new Map(), running = new Map();
  const logistics = createLogisticsQueue({ store, now });
  const planner = createCollectionPlanner(store);
  const traffic = createCollectionTraffic(store.db);
  store.db.exec(`CREATE TABLE IF NOT EXISTS sync_job_summaries (
    account_id TEXT NOT NULL REFERENCES accounts(id), order_id TEXT NOT NULL, account_version INTEGER NOT NULL,
    data TEXT NOT NULL, updated_at INTEGER NOT NULL, active INTEGER NOT NULL,
    PRIMARY KEY(account_id,order_id));`);
  let closed = false;
  const persist = record => {
    // A replaced collector may finish after its successor has already been queued.
    const current = scopes.get(`${record.job.accountId}:${record.job.orderId}`);
    if (current && current !== record) return;
    record.job.updatedAt = Math.max(now(), record.job.createdAt || 0, (record.job.updatedAt || 0) + 1);
    store.transaction(() => {
      store.db.prepare(`INSERT INTO sync_job_summaries VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,order_id)
        DO UPDATE SET account_version=excluded.account_version,data=excluded.data,updated_at=excluded.updated_at,active=excluded.active`)
        .run(record.job.accountId, record.job.orderId, record.accountVersion, JSON.stringify(record.job), record.job.updatedAt, active(record.job) ? 1 : 0);
      // Bound historical scope summaries without discarding an in-flight operation.
      if (!active(record.job)) store.db.exec(`DELETE FROM sync_job_summaries WHERE rowid IN
        (SELECT rowid FROM sync_job_summaries WHERE active=0 ORDER BY updated_at DESC,rowid DESC LIMIT -1 OFFSET 1000)`);
      store.revision();
    });
    if (active(record.job)) for (const follower of records.values()) if (follower.job.parentJobId === record.job.id && active(follower.job)) {
      Object.assign(follower.job, { state: record.job.state, retryAt: record.job.retryAt || 0,
        continuation: !!record.job.continuation, error: record.job.error }); persist(follower);
    }
  };
  const makeRecord = (job, accountVersion) => {
    let resolve;
    const record = { job, accountVersion, createdAt: job.createdAt, done: new Promise(done => { resolve = done; }), resolve: value => resolve(value) };
    records.set(job.id, record); scopes.set(`${job.accountId}:${job.orderId}`, record);
    return record;
  };
  const finish = record => {
    record.job.finishedAt = now(); persist(record); record.resolve(record.job);
    if (!active(record.job)) logistics.clear(record.job.id);
    for (const follower of records.values()) if (follower.job.parentJobId === record.job.id && active(follower.job)) {
      Object.assign(follower.job, { state: record.job.state, retryAt: record.job.retryAt || 0, error: record.job.error,
      });
      if (record.job.state === 'completed') orderOutcome(follower.job);
      if (!active(record.job)) finish(follower); else persist(follower);
    }
  };
  function orderOutcome(job, result = {}) {
    const order = store.order(job.orderId);
    const parcels = store.orderShipments(job.accountId, job.orderId);
    const state = ['error', 'unavailable', 'empty', 'ok'].find(value => parcels.some(s => s.logisticsState === value)
      || result.logisticsFailures?.some(failure => failure.state === value)) || 'unavailable';
    Object.assign(job, { dateState: order?.dateState || 'unknown', dateError: order?.dateError || '',
      logisticsState: state, logisticsError: parcels.find(s => s.logisticsState === state)?.logisticsError || (parcels.length ? '' : '平台尚未提供可查询运单') });
  }
  const saved = (accountId, orderId) => {
    const row = store.db.prepare('SELECT account_version,data FROM sync_job_summaries WHERE account_id=? AND order_id=?').get(accountId, orderId);
    return row && row.account_version === collectionVersion(store.account(accountId)) ? JSON.parse(row.data) : null;
  };
  const context = (accountId, orderId) => {
    const previous = store.collectionRows(accountId, orderId);
    const parcels = byOrder(previous.shipments.map(parcel => ({ ...parcel, hidden: parcel.hidden || parcel.deleted })));
    const knownOrders = previous.orders.map(order => ({ ...order, shipments: parcels.get(order.id) || [] }));
    const trackedOrderIds = activeKnownOrders(knownOrders, new Set(), knownOrders.length).map(o => o.platformOrderId);
    return { knownOrders, trackedOrderIds, ...(orderId ? { targetOrder: knownOrders[0] } : {}) };
  };
  function makeManual(job, account, foreground = false) {
    job.automatic = false;
    // A recovered job that never started has no retry penalty. Drop its automatic slot and daily quota wait.
    const backoff = job.startedAt ? job.resumeAt ?? job.retryAt ?? 0 : 0;
    job.retryAt = Math.max(backoff, account.lastAttemptAt ? account.lastAttemptAt + INTERVAL : 0);
    delete job.onlyIfStale;
    delete job.nightOpen;
    delete job.resumeAt;
    delete job.manualPending;
    delete job.detailBatch;
    if (foreground) {
      job.onlyIfStale = true;
      job.nightOpen = !!quietUntil(now());
      return;
    }
    // A fresh full pass must not replay the incremental pass's completed checkpoints.
    if (!job.orderId && job.startedAt) {
      logistics.clearCompleted(job.id);
      for (const field of ['logisticsProgress', 'firstResultAt', 'dateState', 'dateError', 'logisticsState', 'logisticsError']) delete job[field];
    }
  }
  function renew(record, account) {
    logistics.clear(record.job.id);
    for (const field of ['logisticsProgress', 'retryCount', 'throttled', 'continuation']) delete record.job[field];
    record.accountVersion = collectionVersion(account);
  }
  function replaceSession(previous) {
    const account = store.account(previous.id);
    if (!account || account.familyId !== previous.familyId) return;
    for (const record of records.values()) {
      if (record.job.accountId !== account.id || record.job.state !== 'queued' || record.accountVersion !== collectionVersion(previous)) continue;
      renew(record, account);
      persist(record);
    }
  }
  function waitingForQuota(job, time) {
    return job.automatic && !job.orderId && !job.startedAt && planner.quotaUsed(job.accountId, time);
  }
  function pump(accountId, loginCheck = null) {
    if (closed || running.has(accountId)) return;
    clearTimeout(timers.get(accountId)); timers.delete(accountId);
    const queue = queues.get(accountId) || [];
    if (!queue.length) return;
    if (incremental(queue[0].job)) {
      const manual = queue.findIndex(record => !incremental(record.job));
      if (manual > 0) queue.unshift(...queue.splice(manual, 1));
      else if (queue[0].job.automatic) {
        const foreground = queue.findIndex(record => record.job.onlyIfStale);
        if (foreground > 0) queue.unshift(...queue.splice(foreground, 1));
        else if (queue.length > 1 && waitingForQuota(queue[0].job, now())) queue.push(queue.shift());
      }
    }
    const record = queue[0], account = store.account(accountId);
    if (!account?.enabled) {
      queue.shift(); Object.assign(record.job, { state: 'disabled', retryAt: 0, error: '账号同步已关闭，请先在后台启用' });
      finish(record); pump(accountId); return;
    }
    if (incremental(record.job) && account.status === 'expired' && record !== loginCheck) {
      queue.shift(); Object.assign(record.job, { state: 'expired', retryAt: 0, error: safeError({ code: 'ACCOUNT_EXPIRED' }) });
      finish(record); pump(accountId); return;
    }
    const batch = record.job.detailBatch;
    const inBatch = batch && batch <= account.lastAttemptAt && now() - batch < INTERVAL;
    const cooldown = account.lastAttemptAt && !inBatch ? account.lastAttemptAt + INTERVAL : 0;
    const earliest = incremental(record.job) ? planner.automaticAfter(account, record.job, now()) : 0;
    const due = Math.max(earliest, record.job.continuation ? record.job.retryAt || 0 : cooldown);
    const morning = observesQuiet(record.job) && (quietUntil(now()) || quietUntil(due));
    if (morning && record.job.resumeAt == null) record.job.resumeAt = due;
    const slot = morning ? scheduledSyncAt(account.platform, morning - 1) : 0;
    const retryAt = record.job.resumeAt == null ? due : Math.max(slot, due, cooldown, record.job.retryAt, record.job.resumeAt);
    if (retryAt > now()) {
      if (record.job.retryAt !== retryAt) { record.job.retryAt = retryAt; persist(record); }
      timers.set(accountId, setTimeout(() => pump(accountId), retryAt - now()).unref()); return;
    }
    queue.shift();
    delete record.job.resumeAt;
    if (batch && collectionVersion(account) !== record.accountVersion) {
      Object.assign(record.job, { state: 'disabled', retryAt: 0, error: '订单或账号状态已变化，已取消本次自动查询' });
      finish(record); pump(accountId); return;
    }
    if (record.accountVersion !== collectionVersion(account)) renew(record, account);
    const resumed = !!record.job.startedAt;
    Object.assign(record.job, { state: 'running', retryAt: 0, startedAt: now(), error: '',
      familyId: (record.job.orderId ? store.order(record.job.orderId) : account)?.familyId || '' });
    persist(record);
    store.updateAccount(accountId, { status: 'syncing', lastAttemptAt: now(), error: '',
      ...(!record.job.orderId ? { nextSyncAt: scheduledSyncAt(account.platform, now() + INTERVAL - 1) } : {}) });
    const task = Promise.resolve().then(async () => {
      let continuing = false;
      try {
        const options = context(accountId, record.job.orderId);
        if (batch && !planner.stillDue(account, record.job, options.targetOrder, now())) {
          Object.assign(record.job, { state: 'disabled', retryAt: 0, error: '订单状态已变化，已取消本次自动查询' });
          store.updateAccount(accountId, { status: account.status, lastAttemptAt: account.lastAttemptAt, error: account.error });
          return;
        }
        if (!resumed) planner.start(account, record.job, now());
        const checked = new Set();
        let importedOnce = false;
        if (record.job.orderId && !options.targetOrder) throw new Error('Order removed');
        const valid = () => {
          if (closed) throw Object.assign(new Error('Service stopping'), { code: 'SERVICE_STOPPING' });
          const current = store.account(accountId);
          if (!current?.enabled) throw Object.assign(new Error('Account disabled'), { code: 'ACCOUNT_DISABLED' });
          if (collectionVersion(current) !== collectionVersion(account)) throw Object.assign(new Error('Account changed'), { code: 'ACCOUNT_CHANGED' });
        };
        const importDelta = (data, partial = true) => {
          valid();
          const delta = { ...data, orders: data.orders || [], shipments: data.shipments || [] };
          // A targeted collector must never import unrelated records, including streamed deltas.
          if (options.targetOrder) {
            const matches = item => String(item.platformOrderId) === options.targetOrder.platformOrderId;
            for (const key of ['orders', 'orderUpdates', 'shipments', 'logisticsFailures']) delta[key] = (delta[key] || []).filter(matches);
          }
          const imported = store.importResult(accountId, delta, { partial, reconcile: !importedOnce });
          for (const item of delta.shipments) {
            if (item.logisticsDetailCheckedAt || item.logisticsCheckedAt) checked.add(String(item.platformOrderId));
          }
          for (const item of delta.logisticsFailures || []) checked.add(String(item.platformOrderId));
          importedOnce = true;
          if (!record.job.firstResultAt && delta.shipments.some(shipment => shipment.logisticsEvents?.length)) record.job.firstResultAt = now();
          if (imported?.evidenceChanged !== false || imported.changes?.length) try {
            onImported(accountId, imported?.changedShipmentIds, imported);
          } catch { /* Retry on the next import. */ }
          fullResult(record.job, delta);
        };
        const paced = incremental(record.job);
        const result = await collector(account, store.cookie(accountId), { ...options, durableLogistics: true, automatic: record.job.automatic,
          incremental: paced, paced,
          beforePlatformRequest: () => {
            valid();
            if (paced && planner.pausedUntil(account.platform, now())) {
              throw Object.assign(new Error('Platform paused'), { code: 'COLLECTION_PAUSED' });
            }
            if (observesQuiet(record.job) && quietUntil(now())) throw Object.assign(new Error('Quiet hours'), { code: 'COLLECTION_QUIET' });
          },
          onPlatformRejection: error => { error.pauseUntil = planner.pauseOnRejection(account.platform, error, now()); },
          onPlatformRequest: () => traffic.record(accountId, now(), record.job.automatic ? 'automatic' : record.job.onlyIfStale ? 'foreground' : 'manual'),
          onCookieRefresh: cookie => {
            const current = store.account(accountId);
            if (!current?.enabled || collectionVersion(current) !== collectionVersion(account)) {
              throw Object.assign(new Error('Account changed'), { code: 'ACCOUNT_CHANGED' });
            }
            // Persist session rotation even during shutdown; it must never enter task checkpoints or snapshots.
            store.refreshCookie(accountId, cookie, account.credentialVersion);
          },
          onProgress: delta => importDelta(delta),
          runLogistics: (items, worker, settings) => logistics.run(record, items, worker, settings, { valid,
            relevant: item => {
              if (!item?.platformOrderId) return true;
              const order = store.order(stableId(accountId, account.platform, 'order', String(item.platformOrderId)));
              if (!order || order.archived || order.hidden || order.deleted) return false;
              const parcels = store.orderShipments(accountId, order.id).filter(parcel => !item.waybillNo || parcel.waybillNo === item.waybillNo);
              return !parcels.length || parcels.some(parcel => !parcel.picked && !parcel.hidden && !parcel.deleted);
            },
            changed: progress => { record.job.logisticsProgress = progress; persist(record); } }),
        });
        valid();
        if (result.refreshedCookie) store.refreshCookie(accountId, result.refreshedCookie, account.credentialVersion);
        importDelta(result, false);
        planner.completed(account, record.job, context(accountId, record.job.orderId).knownOrders, now(), checked);
        try { onCompleted(accountId); } catch { /* Cached classification is refreshed on the next sync. */ }
        record.job.state = 'completed';
        if (record.job.orderId) orderOutcome(record.job, result); else fullResult(record.job, result);
      } catch (error) {
        if (collectionVersion(store.account(accountId)) !== collectionVersion(account)) {
          Object.assign(record.job, { state: 'error', error: '账号登录信息已更新，请重新刷新' }); return;
        }
        if (error.code === 'ACCOUNT_DISABLED') {
          Object.assign(record.job, { state: 'disabled', retryAt: 0, error: '账号同步已关闭，请先在后台启用' }); return;
        }
        const deferred = ['COLLECTION_QUIET', 'COLLECTION_PAUSED', 'SERVICE_STOPPING'].includes(error.code);
        const pause = error.pauseUntil ?? planner.pauseOnRejection(account.platform, error, now());
        if (deferred || error.logisticsRetryable && (record.job.retryCount || 0) < 3) {
          const attempt = (record.job.retryCount || 0) + (deferred ? 0 : 1);
          const throttle = ['UPSTREAM_BLOCKED', 'UPSTREAM_RATE_LIMITED'].includes(error.code);
          const delay = Math.min(15 * 60000, Math.max(Number(error.retryAfterMs) || 0, throttle ? INTERVAL : 15000 * 2 ** (attempt - 1)));
          delete record.job.nightOpen;
          Object.assign(record.job, { state: 'queued', continuation: true, retryCount: attempt,
            throttled: record.job.throttled || throttle, retryAt: deferred ? now() : Math.max(now() + delay, incremental(record.job) ? pause : 0),
            error: deferred ? '' : '部分查询暂未完成，已保存进度，将自动继续' });
          continuing = true;
          return;
        }
        const message = safeError(error), expired = error.code === 'ACCOUNT_EXPIRED';
        Object.assign(record.job, { state: expired ? 'expired' : 'error', error: message });
        if (account.platform === 'taobao' && !record.job.orderId
          && ['UPSTREAM_FORMAT', 'UPSTREAM_ERROR', 'UPSTREAM_BLOCKED', 'UPSTREAM_RATE_LIMITED'].includes(error.code)) {
          record.job.loginRetryable = true;
        }
        store.updateAccount(accountId, { status: expired ? 'expired' : 'error', error: message, warnings: [] });
      } finally {
        running.delete(accountId);
        if (record.job.manualPending && (continuing || !record.job.orderId && record.job.state === 'completed')) {
          makeManual(record.job, store.account(accountId));
          record.job.state = 'queued';
          continuing = true;
        }
        delete record.job.manualPending;
        if (continuing) {
          persist(record);
          if (!closed) queues.get(accountId).unshift(record);
          else record.resolve(record.job);
        } else finish(record);
        pump(accountId);
      }
    });
    running.set(accountId, task);
  }
  function loginVerification(account) {
    if (!account?.enabled) return {};
    const record = scopes.get(`${account.id}:`);
    if (record?.accountVersion === collectionVersion(account) && active(record.job)) {
      return { verificationState: record.job.state };
    }
    if (account.platform !== 'taobao') return {};
    const last = account.status === 'error' && saved(account.id, '');
    const retry = last?.loginRetryable && last.state === 'error' && last.finishedAt >= account.lastAttemptAt;
    return account.status === 'expired' || retry ? { recheckLogin: true } : {};
  }
  // This exception belongs only to the immediately admitted job. Never persist it or grant it to a queued job.
  function recheckTaobao(accountId) {
    const account = store.account(accountId);
    if (!loginVerification(account).recheckLogin) return {};
    const time = now();
    const due = Math.max(time, account.lastAttemptAt ? account.lastAttemptAt + INTERVAL : 0,
      planner.automaticAfter(account, { automatic: true }, time));
    const morning = quietUntil(time) || quietUntil(due);
    const retryAt = morning ? Math.max(due, scheduledSyncAt(account.platform, morning - 1)) : due;
    if (retryAt > time) return { retryAt };
    if (running.has(accountId) || queues.get(accountId)?.length) return { retryAt: time + INTERVAL };
    const { job } = enqueue(accountId, '', { automatic: true }, true);
    return { job };
  }
  function request(accountId, orderId = '', options = {}) {
    return enqueue(accountId, orderId, options, false);
  }
  function enqueue(accountId, orderId, { onlyIfStale = false, automatic = false, detailBatch = 0 }, loginCheck) {
    if (closed) fail(503, 'SERVICE_STOPPING', '服务正在重启，请稍后重试');
    const account = store.account(accountId);
    if (!account) fail(404, 'NOT_FOUND', '账号不存在');
    if (orderId && store.order(orderId)?.accountId !== accountId) fail(403, 'SCOPE_FORBIDDEN', '订单不在授权范围内');
    const waiting = queues.get(accountId) || [];
    if (onlyIfStale && (planner.pausedUntil(account.platform, now()) || !isCollectionStale(account, now()) || running.has(accountId)
      || waiting.some(record => !record.job.automatic || !quietUntil(now())))) return null;
    const key = `${accountId}:${orderId}`, existing = scopes.get(key);
    const cooling = account.enabled && existing?.job.state === 'cooldown' && existing.job.retryAt > now();
    if (existing && existing.accountVersion === collectionVersion(account) && (active(existing.job) || cooling)) {
      const job = existing.job;
      if (!automatic && incremental(job) && active(job) && !job.manualPending) {
        // One durable record per scope: a click after candidate selection needs a second pass.
        if (job.state === 'running') job.manualPending = true;
        else makeManual(job, account, onlyIfStale);
        persist(existing);
      }
      if (job.state === 'queued') pump(accountId);
      return existing;
    }
    for (const [id, value] of records) if (!active(value.job) && (now() - value.createdAt > 3600000 || records.size >= 1000)) {
      records.delete(id);
      const scope = `${value.job.accountId}:${value.job.orderId}`;
      if (scopes.get(scope) === value) scopes.delete(scope);
    }
    const queue = queues.get(accountId) || [];
    queues.set(accountId, queue);
    const retryAt = account.lastAttemptAt ? account.lastAttemptAt + INTERVAL : 0;
    const inFlight = running.has(accountId) || queue.length > 0;
    // Keep a single pending request per scope. The account timer starts it at
    // the original cooldown deadline; repeated clicks never extend that time.
    const state = !account.enabled ? 'disabled' : queue.length >= 25 ? 'cooldown' : 'queued';
    const previousTime = store.db.prepare('SELECT updated_at FROM sync_job_summaries WHERE account_id=? AND order_id=?').get(accountId, orderId)?.updated_at || 0;
    const job = { id: randomUUID(), accountId, orderId, resumeVersion: 1, familyId: (orderId ? store.order(orderId) : account)?.familyId || '', state,
      createdAt: Math.max(now(), previousTime + 1), automatic, ...(detailBatch ? { detailBatch } : {}),
      ...(onlyIfStale ? { onlyIfStale: true, nightOpen: !!quietUntil(now()) } : {}),
      retryAt: state !== 'disabled' && (retryAt > now() || inFlight || state === 'cooldown') ? Math.max(retryAt, now() + (queue.length >= 25 ? INTERVAL : 0)) : 0,
      error: state === 'disabled' ? '账号同步已关闭，请先在后台启用' : state === 'cooldown' ? '账号等待任务已满，本次未排队，请稍后重新获取' : '' };
    const record = makeRecord(job, collectionVersion(account));
    const full = scopes.get(`${accountId}:`);
    // Keep the order's own authorization scope while joining a full refresh that covers its active parcels.
    if (account.enabled && orderId && full && !incremental(full.job) && full.accountVersion === collectionVersion(account) && active(full.job)
      && activeKnownOrders(context(accountId, orderId).knownOrders, new Set(), 1).length) {
      Object.assign(job, { parentJobId: full.job.id, state: full.job.state, retryAt: full.job.retryAt || 0 });
      persist(record); return record;
    }
    if (!orderId && !incremental(job) && state === 'queued') {
      const covered = new Set(activeKnownOrders(context(accountId, '').knownOrders, new Set(), Number.MAX_SAFE_INTEGER).map(order => order.id));
      for (let index = queue.length - 1; index >= 0; index--) {
        const pending = queue[index];
        if (pending.accountVersion === collectionVersion(account) && covered.has(pending.job.orderId)) {
          queue.splice(index, 1);
          Object.assign(pending.job, { parentJobId: job.id, retryAt: job.retryAt }); persist(pending);
        }
      }
    }
    persist(record);
    if (state === 'queued') { queue.push(record); pump(accountId, loginCheck ? record : null); } else finish(record);
    return record;
  }
  for (const row of store.db.prepare('SELECT account_version,data FROM sync_job_summaries WHERE active=1 ORDER BY updated_at').all()) {
    const job = JSON.parse(row.data), account = store.account(job.accountId);
    if (job.resumeVersion === 1 && account?.enabled && collectionVersion(account) === row.account_version) {
      // Older summaries cannot distinguish scheduled work from a manual request.
      job.automatic ??= true;
      if (job.manualPending) makeManual(job, account);
      Object.assign(job, { state: 'queued', continuation: true, retryAt: job.retryAt || 0, error: '' });
      const record = makeRecord(job, row.account_version);
      persist(record);
      if (!job.parentJobId) { const queue = queues.get(job.accountId) || []; queue.push(record); queues.set(job.accountId, queue); }
    } else {
      Object.assign(job, { state: 'error', retryAt: 0, finishedAt: now(), error: '服务重启中断了采集，请重新刷新' });
      persist({ job, accountVersion: row.account_version });
      if (collectionVersion(account) === row.account_version) store.updateAccount(job.accountId, { status: 'error', error: job.error });
      logistics.clear(job.id);
    }
  }
  for (const record of records.values()) if (record.job.parentJobId) {
    const parent = records.get(record.job.parentJobId)?.job || (() => {
      const row = store.db.prepare("SELECT data FROM sync_job_summaries WHERE json_extract(data,'$.id')=? AND account_version=?")
        .get(record.job.parentJobId, record.accountVersion);
      return row && JSON.parse(row.data);
    })();
    if (parent && !active(parent)) { Object.assign(record.job, { state: parent.state, error: parent.error, retryAt: 0 }); if (parent.state === 'completed') orderOutcome(record.job); finish(record); }
    else if (!parent) {
      delete record.job.parentJobId;
      const queue = queues.get(record.job.accountId) || []; queue.push(record); queues.set(record.job.accountId, queue); persist(record);
    }
  }
  // Delay recovery until the service has finished constructing its import callbacks.
  queueMicrotask(() => { for (const id of queues.keys()) pump(id); });
  return { running, request, pump: accountId => pump(accountId), replaceSession, recheckTaobao, loginVerification,
    schedule(id) {
      const time = now();
      return { ...planner.summary(id, time), requests: traffic.summary(id, time) };
    },
    runDue() {
      if (closed) return [];
      const time = now();
      if (quietUntil(time)) return [];
      const platform = scheduledPlatform(time), accounts = store.accounts();
      if (planner.pausedUntil(platform, time)) return [];
      // A late timer or restart must not bunch adjacent platforms together.
      if (accounts.some(account => account.platform !== platform && account.lastAttemptAt && time - account.lastAttemptAt < INTERVAL)) return [];
      const started = [];
      for (const account of accounts) {
        if (!account.enabled || account.status === 'expired' || account.platform !== platform || running.has(account.id)
          || queues.get(account.id)?.some(record => !waitingForQuota(record.job, time))
          || account.lastAttemptAt && time - account.lastAttemptAt < INTERVAL) continue;
        if (planner.routineDue(account, time)) {
          started.push(request(account.id, '', { automatic: true }));
          continue;
        }
        const ids = planner.targets(account, time);
        for (const id of ids.slice(0, 25)) started.push(request(account.id, id, { automatic: true, detailBatch: time }));
      }
      return started;
    },
    latest(accountId) {
      return saved(accountId, '');
    },
    snapshot(device, accountFilter) {
      const narrowed = accountFilter && new Set(accountFilter);
      const syncJobs = [];
      for (const row of store.db.prepare('SELECT account_id,account_version,data FROM sync_job_summaries ORDER BY updated_at DESC,rowid DESC').all()) {
        if (narrowed && !narrowed.has(row.account_id)) continue;
        if (row.account_version !== collectionVersion(store.account(row.account_id))) continue;
        const job = JSON.parse(row.data);
        if (job.orderId ? !store.canRead(device, store.order(job.orderId)) : !device.accountIds.includes(job.accountId)) continue;
        syncJobs.push(job);
        if (syncJobs.length === 100) break;
      }
      return { syncJobs };
    },
    read(id) {
      const record = records.get(id);
      const row = record ? { account_id: record.job.accountId, account_version: record.accountVersion, data: JSON.stringify(record.job) }
        : store.db.prepare("SELECT account_id,account_version,data FROM sync_job_summaries WHERE json_extract(data,'$.id')=?").get(id);
      if (!row || row.account_version !== collectionVersion(store.account(row.account_id))) fail(404, 'NOT_FOUND', '同步任务已过期，请重新刷新');
      return JSON.parse(row.data);
    },
    async close() {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      for (const queue of queues.values()) for (const record of queue) {
        Object.assign(record.job, { state: 'queued', continuation: true, error: '' }); persist(record); record.resolve(record.job);
      }
      await Promise.all([...running.values()]);
      for (const record of records.values()) if (active(record.job)) record.resolve(record.job);
    },
  };
}

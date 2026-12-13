const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const PLATFORMS = ['jd', 'pdd', 'taobao'];
export const COLLECTION_COOLDOWN = 5 * MINUTE;
export const collectionVersion = account => account?.collectionVersion ?? account?.credentialVersion;

export function accountSession(old, familyId, replacing, sameSession) {
  const changed = !old || old.familyId !== familyId || replacing;
  const credentialVersion = (old?.credentialVersion || 0) + Number(changed);
  // Browser writes always advance CAS. Only a confirmed, unchanged login may keep in-flight work.
  const keep = !changed || sameSession && old && old.familyId === familyId;
  return {
    credentialVersion, ...(keep && collectionVersion(old) !== credentialVersion ? { collectionVersion: collectionVersion(old) } : {}),
    status: !old || replacing && !keep ? 'configured' : old.status,
    error: replacing && !keep ? '' : old?.error || '',
  };
}

export function quietUntil(now) {
  const elapsed = (now + 8 * HOUR) % (24 * HOUR);
  return elapsed < 6 * HOUR ? now - elapsed + 6 * HOUR : 0;
}

export function scheduledPlatform(now) {
  return PLATFORMS[Math.floor(now / COLLECTION_COOLDOWN) % PLATFORMS.length];
}

export function scheduledSyncAt(platform, after, intervalMinutes = 60) {
  const interval = (intervalMinutes || 60) * MINUTE, offset = PLATFORMS.indexOf(platform) * COLLECTION_COOLDOWN;
  const anchor = 8 * HOUR - offset;
  const slot = (Math.floor((after + anchor) / interval) + 1) * interval - anchor;
  const morning = quietUntil(slot);
  return morning ? morning + offset : slot;
}

export function isCollectionStale(account, now) {
  if (!account?.enabled || account.status === 'expired') return false;
  const due = account.nextSyncAt;
  if (!quietUntil(now) && Number.isSafeInteger(due) && due > 0) return now - due >= COLLECTION_COOLDOWN;
  const time = account.lastFullSuccessAt;
  return !Number.isSafeInteger(time) || time <= 0 || time > now || now - time > HOUR;
}

export function parcelPhase(parcel, order = {}) {
  const view = parcel.platformView || parcel;
  const status = view.status || parcel.status;
  if (order.archived || order.hidden || order.deleted || parcel.picked || parcel.hidden || parcel.deleted || parcel.archived
    || status === 'returned') return 'closed';
  if (view.deliveryMode === 'doorstep' || view.requiresReceiptConfirmation) return 'arrived';
  if (status === 'arrived' || status === 'signed' && ['station', 'locker'].includes(view.deliveryMode)) {
    return parcel.pickupCode?.trim() ? 'arrived' : 'missing_code';
  }
  if (status === 'signed') return 'arrived';
  const latest = parcel.logisticsEvents?.[0] || {};
  const text = [latest.providerStatusTag, latest.providerStatusText, latest.description, order.orderStatus].filter(Boolean).join(' ');
  if (status === 'returning' || /派送失败|派件失败|投递失败|物流异常|配送异常|派送异常|改投|滞留|拒收|拒签/.test(text)) return 'exception';
  if (view.awaitingShipment || /待发货|等待发货|等待出库|准备出库|仓库处理中/.test(text)) return 'pending';
  const actual = text.replace(/(?:尚未|未|预约|等待|准备|预计[^，。；,]{0,12})(?:派送|派件|配送|投递)中?/g, '');
  if (/派送中|派件中|配送中|投递中|正在.{0,10}(?:派送|派件|配送|投递)|正在为您送货|快递员已出发|已安排.{0,12}派送/.test(actual)) return 'dispatch';
  if (/到达(?:了)?(?:本市|目的(?:地|城市)|配送站|派送站|派件网点)|到达.{0,30}(?:配送站|派送站|派件网点)|等待派送|准备派送/.test(text)) return 'local';
  return 'transit';
}

export function transitMinutes(now) {
  const evening = (now + 8 * HOUR) % (24 * HOUR) >= 20 * HOUR;
  return evening ? 180 : 120;
}

export function routineMinutes(phases, now) {
  if (phases.has('dispatch') || phases.has('local') || phases.has('exception')) return 60;
  if (phases.has('pending') || phases.has('transit')) return transitMinutes(now);
  return 180;
}

export function nextRoutine(platform, now, minutes) {
  // Keep the five-minute platform offset even when a manual refresh or a late timer falls between slots.
  if (quietUntil(now)) return scheduledSyncAt(platform, now);
  return scheduledSyncAt(platform, now + (minutes - 60) * MINUTE + COLLECTION_COOLDOWN - 1, 60);
}

export function accountSchedule(platform, now, old, reset) {
  const keep = old && !reset;
  return { collectionScheduleVersion: 2, intervalMinutes: keep ? old.intervalMinutes : 60,
    lastFullSuccessAt: old?.lastFullSuccessAt || 0,
    lastAttemptAt: keep ? old.lastAttemptAt || 0 : 0,
    nextSyncAt: keep ? old.nextSyncAt : scheduledSyncAt(platform, now) };
}

export function migrateSchedule(account, now) {
  const after = Math.max(now, (account.lastAttemptAt || 0) + COLLECTION_COOLDOWN - 1);
  return { ...accountSchedule(account.platform, after, account, true), lastAttemptAt: account.lastAttemptAt || 0 };
}

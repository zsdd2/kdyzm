const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const PLATFORMS = ['jd', 'pdd', 'taobao'];
export const COLLECTION_COOLDOWN = 5 * MINUTE;

export function quietUntil(now) {
  const elapsed = (now + 8 * HOUR) % (24 * HOUR);
  return elapsed < 6 * HOUR ? now - elapsed + 6 * HOUR : 0;
}

export function scheduledPlatform(now) {
  return PLATFORMS[Math.floor(now / COLLECTION_COOLDOWN) % PLATFORMS.length];
}

export function scheduledSyncAt(platform, after, intervalMinutes = 15) {
  const interval = intervalMinutes * MINUTE, offset = PLATFORMS.indexOf(platform) * COLLECTION_COOLDOWN;
  const slot = (Math.floor((after - offset) / interval) + 1) * interval + offset;
  const morning = quietUntil(slot);
  return morning ? morning + offset : slot;
}

export function isCollectionStale(account, now) {
  if (!account?.enabled || account.status === 'expired') return false;
  const time = account.lastFullSuccessAt;
  return !Number.isSafeInteger(time) || time <= 0 || time > now || now - time > 30 * MINUTE;
}

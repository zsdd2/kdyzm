import { setTimeout as delay } from 'node:timers/promises';
import { quietUntil } from './collection-schedule.mjs';

const intervals = { jd: 3000, pdd: 2000, taobao: 2000 };

export class CollectorError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function rejection(response, now = Date.now) {
  if (response.status === 401) return new CollectorError('ACCOUNT_EXPIRED', '平台登录态已失效，请在后台更新 Cookie');
  if (response.status !== 403 && response.status !== 429) return;
  const error = response.status === 403
    ? new CollectorError('UPSTREAM_BLOCKED', '平台拒绝访问或触发风控，请稍后重试')
    : new CollectorError('UPSTREAM_RATE_LIMITED', '平台请求频率受限，请稍后重试');
  const header = response.headers?.get?.('retry-after') || '';
  const ms = /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now();
  if (Number.isFinite(ms) && ms > 0) {
    error.retryAfterMs = Math.min(ms, 15 * 60000);
    error.platformRetryAfterMs = Math.min(ms, 24 * 3600000);
  }
  return error;
}

export function collectionFetch({ fetchImpl, now, platform, automatic, paced, spacing, beforePlatformRequest, onPlatformRequest, onPlatformRejection }) {
  if (!paced && !onPlatformRequest && !beforePlatformRequest && !onPlatformRejection) return fetchImpl;
  let stopped;
  const check = () => {
    if (stopped) throw stopped;
    if (automatic && quietUntil(now())) throw new CollectorError('COLLECTION_QUIET', '夜间暂停自动采集');
    beforePlatformRequest?.();
  };
  const send = async (...args) => {
    if (onPlatformRequest) {
      // Count attempts without passing the request or letting diagnostics affect collection.
      try { Promise.resolve(onPlatformRequest()).catch(() => {}); } catch {}
    }
    const response = await fetchImpl(...args);
    const error = rejection(response, now);
    if (error) {
      // Block queued peers before releasing the platform's turn.
      stopped = error;
      onPlatformRejection?.(error);
      throw error;
    }
    return response;
  };
  return (...args) => {
    if (paced && spacing) return spacing(platform, check, () => send(...args));
    check();
    return send(...args);
  };
}

export function createCollectionSpacing({ now = Date.now, wait = delay } = {}) {
  const platforms = new Map();
  return (platform, check, send) => {
    const interval = intervals[platform];
    const queue = platforms.get(platform) || { tail: Promise.resolve(), next: 0 };
    platforms.set(platform, queue);
    const request = queue.tail.then(async () => {
      check();
      let time = now();
      const due = Math.min(time + interval, queue.next);
      while (time < due) {
        await wait(due - time);
        check();
        const after = now();
        // Retry an early timer, but never loop on a frozen or backwards clock.
        if (after <= time) break;
        time = after;
      }
      // Reserve from dispatch, even if fetch throws synchronously. Rejected checks consume no slot.
      try { return send(); }
      finally { queue.next = now() + interval; }
    });
    // A failed request belongs to its caller and must not break the next account's turn.
    queue.tail = request.then(() => {}, () => {});
    return request;
  };
}

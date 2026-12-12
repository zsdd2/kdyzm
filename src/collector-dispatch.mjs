import { activeKnownParcels, logisticsEventTimeIssue, pickupCycleReset } from './collector-enrichment.mjs';
import { parcelPhase, transitMinutes } from './collection-schedule.mjs';

export const DETAIL_INTERVAL = 60 * 60000;
const urgent = /派送|派件|配送中|签收|待取|自提|入柜|入站|驿站|取件码|异常|失败|改投|退回|退货|退款/;

export function pddShippingAlert(order) {
  const list = order.shipping_list || order.express_list || order.package_list;
  return urgent.test(order.shipping_status_text) || Array.isArray(list) && list.some(item => urgent.test(item?.shipping_status_text));
}

function recentTransit(parcel, now, platform) {
  const checked = platform === 'pdd' ? parcel.logisticsCheckedAt : parcel.logisticsDetailCheckedAt;
  if (!Number.isSafeInteger(checked) || checked <= 0 || checked > now || now - checked >= transitMinutes(checked) * 60000) return false;
  if (parcelPhase(parcel) !== 'transit') return false;
  if (parcel.status !== 'transit' || parcel.pickupCode || parcel.arrivalAt || parcel.waybillVerification === 'unverified'
    || parcel.logisticsState !== 'ok' || parcel.logisticsTruncated || parcel.logisticsError) return false;
  const latest = parcel.logisticsEvents?.[0];
  return !!latest?.time && latest.time <= checked && !logisticsEventTimeIssue(latest, checked)
    && !urgent.test(`${latest.description} ${latest.providerStatusTag || ''} ${latest.providerStatusText || ''}`)
    && !pickupCycleReset(latest.description || '');
}

// A detail endpoint can return multiple waybills. Recheck the whole order when any sibling needs attention.
export function detailCandidates(items, { platform, known, orders, incremental, now, pickupCodes = {}, orderUpdates = [] }) {
  const listed = new Map(orders.map(order => [order.platformOrderId, order]));
  for (const order of orderUpdates) if (order.orderStatus && !listed.has(order.platformOrderId)) listed.set(order.platformOrderId, order);
  const lastChecks = new Map();
  return items.filter(item => {
    const id = item.platformOrderId, previous = known.get(id), order = listed.get(id);
    // Checkpoints are keyed by order, but list signals can change during the retry delay.
    if (order) item.listSignal = JSON.stringify([order.orderStatus, order.tradeStatus, order.refundStatus, pickupCodes[id], item.shippingAlert,
      item.parcels?.map(parcel => [parcel.waybillNo, parcel.carrier, parcel.status])]);
    const parcels = activeKnownParcels(previous);
    const lastCheck = parcel => platform === 'taobao' ? parcel.logisticsDetailCheckedAt : parcel.logisticsCheckedAt;
    const fallback = platform === 'jd' ? previous?.dateCheckedAt || 0 : 0;
    lastChecks.set(id, parcels.length ? Math.min(...parcels.map(parcel => lastCheck(parcel) || 0)) : fallback);
    if (!incremental || !order || !parcels.length || pickupCodes[id] || urgent.test(order.orderStatus) || item.shippingAlert
      || !order.orderStatus && !order.tradeStatus || (order.refundStatus || '') !== (previous.refundStatus || '')
      || order.refundStatus && order.refundStatus !== '0'
      || order.orderStatus !== previous.orderStatus || (order.tradeStatus || '') !== (previous.tradeStatus || '')) return true;
    if (platform === 'pdd') {
      const byWaybill = new Map(parcels.map(parcel => [parcel.waybillNo, parcel]));
      if (item.parcels.length !== byWaybill.size || item.parcels.some(parcel => {
        const saved = byWaybill.get(parcel.waybillNo);
        return !saved || saved.status !== parcel.status || parcel.carrier && saved.carrier !== parcel.carrier;
      })) return true;
    }
    return !parcels.every(parcel => recentTransit(parcel, now, platform));
  }).sort((a, b) => lastChecks.get(a.platformOrderId) - lastChecks.get(b.platformOrderId));
}

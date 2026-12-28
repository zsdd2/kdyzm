import { equal, hash, onlyKeys } from './security.mjs';
import { logisticsPublicText } from './logistics-ai-template.mjs';
import { stationKey, stationText } from './station-text.mjs';
import { stationLocationConflict } from './station-automation.mjs';
import { normalizeCabinetPickupCode, validCode } from './taobao-pickup-code.mjs';
import { effectivePicked } from './pickup-completion.mjs';

const logistics = globalThis.PickCodeLogistics;
const MAX_AGE = 15 * 86400000;
const MAX_DELTA = 300000;
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const timestamp = value => Number.isSafeInteger(value) && value > 0;
const recent = (at, now) => timestamp(at) && at <= now && now - at <= MAX_AGE;

export function cycleReference(ship) {
  const cycle = ship?.pickupCycle;
  return cycle?.status === 'active' && validId(cycle.id) ? hash(cycle.id) : '';
}

export function waybillReference(ship) {
  const key = typeof ship?.waybillNo === 'string' ? ship.waybillNo.normalize('NFKC').trim().toUpperCase() : '';
  // The same physical parcel imported from two platforms still supplies just one vote.
  return /^[A-Z0-9]{10,30}$/u.test(key) && /\d/u.test(key) && /[1-9A-Z]/u.test(key) ? hash(key) : '';
}

function specificName(name) {
  const key = stationKey(name);
  if (!key || !logisticsPublicText(name) || logistics.pickupAddressPlaceholder(key)) return false;
  const stem = key.replace(/附近的?|未知(?:地址|站点)?|菜鸟(?:裹裹)?|兔喜(?:生活)?|丰巢|中邮速递易|妈妈|极兔|京东|顺丰|递管家/gu, '')
    .replace(/[东南西北正侧后]{1,2}大?门|\d+(?:号楼|栋|幢)|快递|代收|自提|服务|智能|取件|超市|驿站|柜机|[\d号柜站点店卡]/gu, '');
  return /\p{L}{2}/u.test(stem);
}

function stationParts(name) {
  const compact = name.replace(/[ ()【】·_-]+/gu, '');
  if (!/^[\p{L}\p{N} ()【】·_-]+$/u.test(name) || !specificName(name) || !logisticsPublicText(compact)
    || logistics.uncertainSmsArrival(name) || logistics.pickupCycleReset(name)
    || /先生|女士|小姐|姓名|手机|联系|单号|身份证|银行卡|单元|\d室|开柜码|提货码|取货码|领取码|凭码|短信|包裹|已到达/u.test(compact)) return null;
  const matches = [...name.matchAll(/\d+号柜/gu)];
  if (!matches.length) return { prefix: name, suffix: '', cabinet: false, locker: '' };
  const [{ index, 0: locker }] = matches;
  const prefix = name.slice(0, index);
  // Change only a complete numeric locker. The branch, building, gate and notification suffix stay literal.
  if (matches.length !== 1 || !/^[1-9]\d{0,2}号柜$/u.test(locker) || !specificName(prefix.trim())
    || logistics.cabinetSuffix(prefix + locker) !== locker) return null;
  return { prefix, suffix: name.slice(index + locker.length), cabinet: true, locker };
}

function currentArrival(ship, projected, order, smsAt, now, rules) {
  const { arrivalAt, arrivalAtSource, arrivalAtPrecision, platformView: view } = projected;
  const cycle = ship.pickupCycle;
  if (!cycleReference(ship) || !timestamp(cycle.startedAt) || cycle.startedAt > now
    || cycle.evidenceKey !== 'initial' && Math.min(smsAt, arrivalAt) <= cycle.startedAt
    || (order.orderDateSource === 'platform' || order.orderDateOrigin === 'detail') && order.orderDate > Math.min(smsAt, arrivalAt)
    || ship.logisticsTruncated || ship.archived || ship.hidden || ship.deleted || order.archived || order.retention?.archived
    || ship.picked || effectivePicked(projected.pickupCompletion) || projected.status !== 'arrived'
    || !['station', 'locker'].includes(view.deliveryMode) || !['second', 'minute'].includes(arrivalAtPrecision)
    || view.quality.arrivalTime.state !== 'known' || view.quality.station.state !== 'known' || view.station.conflict) return '';
  const events = ship.logisticsEvents || [];
  if (events.some(event => logistics.pickupCycleReset(event.description)
    && (!event.time || event.time >= Math.min(smsAt, arrivalAt) && event.time <= now))) return '';
  const candidate = view.arrivalEvidence.candidates[0];
  if (candidate && !candidate.usableForCurrent) return '';
  if (arrivalAtSource === 'locker_arrival' && ship.stationSource === 'locker' && ship.arrivalAt === arrivalAt) return ship.station;
  // Replay a saved scan without station rules. A saved timestamp alone may have been backfilled by an alias.
  if (arrivalAtSource !== 'platform_event' || candidate?.time !== arrivalAt || !['second', 'minute'].includes(candidate.precision)
    || !stationKey(candidate.station) || stationKey(candidate.station) !== stationKey(ship.station)) return '';
  for (const event of events) {
    if (event.time !== arrivalAt) continue;
    const station = logistics.pickupEvidence([event], rules).station;
    if (logistics.eventTimeIssue(event, now) || event.provider && event.provider !== order.platform
      || station && !logistics.genericPickupStation(station) && stationKey(station) !== stationKey(candidate.station)) return '';
  }
  return candidate.station;
}

function anchor(stations, platformName, name, view) {
  const catalog = stations.stationRules().stations;
  const anchors = catalog.filter(row => stationKey(row.name) === stationKey(platformName));
  if (anchors.length !== 1 || !specificName(platformName)) return { reason: 'NO_ANCHOR' };
  const [target] = anchors;
  const source = logistics.catalogStation(name, catalog);
  if (source.ambiguous || source.id && source.id !== target.id
    || stationLocationConflict(name, target.name, platformName, view.station.rawName, view.station.subLocation)) return { reason: 'LOCATION_CONFLICT' };
  return source.id ? { reason: 'ALREADY_KNOWN' } : { stationId: target.id };
}

// One scoped lookup per submission batch. The index is a prefilter only. Reproject each potential rival
// before deciding, since a stored PDD value can contain a cabinet label as well as the code.
function codeIndex(store, device) {
  const byCode = new Map();
  const query = store.db.prepare(`SELECT id, account_id AS accountId, json_extract(data,'$.familyId') AS familyId,
    json_extract(data,'$.pickupCode') AS pickupCode FROM shipments
    WHERE json_extract(data,'$.pickupCode') <> '' AND NOT EXISTS (SELECT 1 FROM shipment_aliases WHERE old_shipment_id=shipments.id)`);
  for (const row of query.iterate()) {
    if (!store.canRead(device, row)) continue;
    const { pickupCode } = normalizeCabinetPickupCode(row);
    if (!byCode.has(pickupCode)) byCode.set(pickupCode, []);
    byCode.get(pickupCode).push(row.id);
  }
  return byCode;
}

export function createStationPairVerifier({ store, stations, device, now }) {
  let index;
  let context;
  const projections = new Map();
  function project(ship, order) {
    if (!projections.has(ship.id)) {
      context ??= { now, catalog: [], rules: store.getLogisticsRules?.() };
      projections.set(ship.id, store.projectShipment(ship, order, false, context));
    }
    return projections.get(ship.id);
  }
  function rivalExists(shipmentId, pickupCode, smsAt) {
    index ??= codeIndex(store, device);
    return (index.get(pickupCode) || []).some(id => {
      if (id === shipmentId) return false;
      const ship = store.shipment(id), order = store.order(ship.orderId);
      if (!store.canRead(device, ship) || !store.canRead(device, order)) return false;
      const rival = project(ship, order);
      return !ship.deleted && !ship.hidden && rival.pickupCode === pickupCode && ['arrived', 'signed'].includes(rival.status)
        && Math.abs(rival.arrivalAt - smsAt) <= MAX_DELTA;
    });
  }
  return input => {
    try {
      onlyKeys(input, ['id', 'action', 'shipmentId', 'stationName', 'smsAt', 'codeProof']);
      const { shipmentId, smsAt, codeProof } = input;
      if (!timestamp(now) || !timestamp(smsAt) || input.action !== 'observe' || !validId(input.id) || !validId(shipmentId)
        || typeof codeProof !== 'string' || !/^[a-f0-9]{64}$/u.test(codeProof)) return { reason: 'INVALID_INPUT' };
      const name = stationText(input.stationName, '站名');
      const parts = stationParts(name);
      if (!parts) return { reason: 'INVALID_INPUT' };
      if (!recent(smsAt, now)) return { reason: 'STALE' };
      let ship;
      try { ship = store.operationShipment(device, shipmentId); }
      catch { return { reason: 'NO_ACCESS' }; }
      const order = store.order(ship.orderId);
      if (ship.id !== shipmentId || !store.canRead(device, ship) || !store.canRead(device, order)
        || ship.accountId !== order.accountId) return { reason: 'NO_ACCESS' };
      const platform = order.platform, waybillRef = waybillReference(ship);
      if (!waybillRef || !['taobao', 'pdd', 'jd'].includes(platform) || store.account(ship.accountId)?.platform !== platform
        || ship.waybillVerification === 'unverified') return { reason: 'UNTRUSTED_ARRIVAL' };
      const projected = project(ship, order), { pickupCode, arrivalAt } = projected;
      const platformName = currentArrival(ship, projected, order, smsAt, now, context.rules);
      if (!platformName) return { reason: 'UNTRUSTED_ARRIVAL' };
      if (!recent(arrivalAt, now) || Math.abs(arrivalAt - smsAt) > MAX_DELTA) return { reason: 'STALE' };
      if (typeof pickupCode !== 'string' || !validCode(pickupCode)
        || !equal(codeProof, hash(`station-pair-v1\n${shipmentId}\n${pickupCode}`))) return { reason: 'CODE_MISMATCH' };
      if (name.includes(pickupCode)) return { reason: 'INVALID_INPUT' };
      const target = anchor(stations, platformName, name, projected.platformView);
      if (target.reason) return target;
      if (rivalExists(shipmentId, pickupCode, smsAt)) return { reason: 'AMBIGUOUS' };
      return { waybillRef, platform, arrivalAt, ...target, ...parts, shipmentId, cycleRef: cycleReference(ship) };
    } catch {
      return { reason: 'INVALID_INPUT' };
    }
  };
}

export function verifyStationPair(options) {
  return createStationPairVerifier(options ?? {})(options?.input);
}

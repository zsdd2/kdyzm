const hourMs = 60 * 60 * 1000;
const knownPrecision = value => value === 'minute' || value === 'second';
const knownTime = value => Number.isSafeInteger(value) && value > 0;
const knownLabel = value => typeof value === 'string' && value.trim() !== '' && value !== 'unknown';

function exclusionReason(row, idCounts) {
  if (!row || !knownLabel(row.id)) return 'missing_identity';
  if (idCounts.get(row.id) > 1) return 'duplicate_identity';
  if (['returning', 'returned'].includes(row.status)) return 'returned';
  if (row.sameCycle === false) return 'cycle_conflict';
  if (row.sameCycle !== true) return 'unknown_cycle';
  if (row.stationConflict) return 'station_conflict';
  if (!knownTime(row.shippedAt)) return 'missing_shipping';
  if (!knownTime(row.arrivalAt)) return row.status === 'transit' && row.picked !== true ? 'in_transit' : 'missing_arrival';
  if (row.shippedAtSource !== 'platform_event' || !['platform_event', 'locker_arrival'].includes(row.arrivalAtSource))
    return 'unknown_time_source';
  if (!knownPrecision(row.shippedAtPrecision) || !knownPrecision(row.arrivalAtPrecision))
    return 'unknown_time_precision';
  if (row.arrivalAt < row.shippedAt) return 'event_time_conflict';
  if (!knownTime(row.shippingObservedAt) || !knownTime(row.arrivalObservedAt)) return 'missing_observation';
  if (row.shippingObservedAt < row.shippedAt || row.arrivalObservedAt < row.arrivalAt)
    return 'observation_time_conflict';
  return null;
}

function quantile(ordered, fraction) {
  const index = (ordered.length - 1) * fraction;
  const left = Math.floor(index);
  return ordered[left] + (ordered[Math.ceil(index)] - ordered[left]) * (index - left);
}

function predict(row, history) {
  const durations = history.map(item => item.arrivalAt - item.shippedAt).sort((a, b) => a - b);
  const at = fraction => Math.max(row.shippingObservedAt, row.shippedAt + quantile(durations, fraction));
  return { historyCount: history.length, predictedAt: at(0.5), lowerAt: at(0.1), upperAt: at(0.9) };
}

function metrics(predictions, method) {
  let totalError = 0;
  let totalWidth = 0;
  let hits = 0;
  for (const row of predictions) {
    const { predictedAt, lowerAt, upperAt } = row[method];
    totalError += Math.abs(predictedAt - row.actualArrivalAt);
    totalWidth += upperAt - lowerAt;
    if (lowerAt <= row.actualArrivalAt && row.actualArrivalAt <= upperAt) hits++;
  }
  const sampleCount = predictions.length;
  return {
    sampleCount,
    maeHours: sampleCount ? totalError / sampleCount / hourMs : null,
    intervalWidthHours: sampleCount ? totalWidth / sampleCount / hourMs : null,
    intervalCoverage: sampleCount ? hits / sampleCount : null
  };
}

// One delivery can be saved under multiple orders. Keep the first visible outcome for both scoring and history.
function independentDeliveries(rows, excluded) {
  const seen = new Map();
  const visibleAt = row => Math.max(row.arrivalObservedAt, row.shippingObservedAt);
  return rows.sort((a, b) => visibleAt(a) - visibleAt(b) || a.shippingObservedAt - b.shippingObservedAt || a.id.localeCompare(b.id))
    .filter(row => {
      if (!row.waybillRef || !row.carrier || !row.orderRef) return true;
      const key = JSON.stringify([row.platform, row.carrier, row.waybillRef, row.arrivalAt]);
      const group = seen.get(key) || [];
      if (group.some(first => first.orderRef !== row.orderRef && Math.abs(first.shippedAt - row.shippedAt) <= 1000)) {
        excluded.shared_delivery = (excluded.shared_delivery || 0) + 1;
        return false;
      }
      group.push(row);
      seen.set(key, group);
      return true;
    });
}

// One row per shipment-cycle. Timestamps are epoch milliseconds with first visibility for each fact.
// Platform and carrier are the labels available at shippingObservedAt.
export function backtestParcelEta(rows, { minHistory = 5, minGroupHistory = 5 } = {}) {
  if (!Number.isInteger(minHistory) || minHistory < 1 || !Number.isInteger(minGroupHistory) || minGroupHistory < 1)
    throw new RangeError('History thresholds must be positive integers');

  const idCounts = new Map();
  for (const row of rows) {
    if (knownLabel(row?.id)) idCounts.set(row.id, (idCounts.get(row.id) || 0) + 1);
  }
  const excluded = {};
  const valid = rows.filter(row => {
    const reason = exclusionReason(row, idCounts);
    if (reason) excluded[reason] = (excluded[reason] || 0) + 1;
    return !reason;
  });
  const historyRows = independentDeliveries(valid, excluded);
  const eligible = historyRows.filter(row => {
    if (row.arrivalAt > row.shippingObservedAt) return true;
    excluded.arrival_before_prediction = (excluded.arrival_before_prediction || 0) + 1;
    return false;
  }).sort((a, b) => a.shippingObservedAt - b.shippingObservedAt);

  const predictions = [];
  let groupPredictionCount = 0;
  for (const row of eligible) {
    // shortcut: small local corpora scan history per row, index by first visibility as samples grow.
    const history = historyRows.filter(item => Math.max(item.arrivalObservedAt, item.shippingObservedAt) < row.shippingObservedAt);
    if (history.length < minHistory) continue;
    const group = knownLabel(row.platform) && knownLabel(row.carrier)
      ? history.filter(item => item.platform === row.platform && item.carrier === row.carrier) : [];
    const overall = predict(row, history);
    const usedGroup = group.length >= minGroupHistory;
    if (usedGroup) groupPredictionCount++;
    predictions.push({
      id: row.id,
      originAt: row.shippingObservedAt,
      actualArrivalAt: row.arrivalAt,
      overall,
      grouped: { ...(usedGroup ? predict(row, group) : overall), usedGroup }
    });
  }
  return {
    inputCount: rows.length,
    eligibleCount: eligible.length,
    excluded,
    unpredictedCount: eligible.length - predictions.length,
    predictableFraction: eligible.length ? predictions.length / eligible.length : null,
    groupPredictionCount,
    overall: metrics(predictions, 'overall'),
    grouped: metrics(predictions, 'grouped'),
    predictions
  };
}

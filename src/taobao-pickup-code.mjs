const DASHES = /[－—–−﹘﹣]/g;

function normalizeWidth(value) {
  return String(value ?? '')
    .replace(/[！-～]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/　/g, ' ')
    .replace(DASHES, '-');
}

export function validCode(code) {
  return /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(code)
    && /\d/.test(code)
    && code.length >= 3
    && code.length <= 12
    && !/^\d{9,}$/.test(code)
    && !/^(?:JT|YT|SF|JD|ZTO|STO|YTO)\d{8,}$/i.test(code);
}

function cabinetLabels(value) {
  const text = normalizeWidth(value);
  return new Set((text.match(/[A-Za-z0-9]+(?:\s*-\s*[A-Za-z0-9]+)?\s*号\s*柜/g) || [])
    .map(label => label.replace(/\s+/g, '')));
}

function structuredCode(value) {
  const text = normalizeWidth(value).trim();
  const match = /^([A-Za-z0-9]+(?:\s*-\s*[A-Za-z0-9]+)?\s*号\s*柜)\s*[-:]?\s*([A-Za-z0-9]+(?:\s*[-]\s*[A-Za-z0-9]+)*)$/.exec(text);
  if (!match) return null;
  const cabinet = match[1].replace(/\s+/g, '');
  const code = match[2].replace(/\s+/g, '').replace(DASHES, '-');
  return validCode(code) ? { cabinet, code } : null;
}

export function normalizeCabinetPickupCode(parcel) {
  if (!parcel || typeof parcel !== 'object' || Array.isArray(parcel)) return parcel;
  const parsed = structuredCode(parcel.pickupCode);
  if (!parsed) return { ...parcel };
  const labels = cabinetLabels(parcel.station);
  if (labels.size && (labels.size !== 1 || !labels.has(parsed.cabinet))) return { ...parcel };
  const station = String(parcel.station ?? '').trim();
  return { ...parcel, pickupCode: parsed.code, station: labels.has(parsed.cabinet) ? station : station ? `${station} ${parsed.cabinet}` : parsed.cabinet };
}

export const normalizeTaobaoPickupCode = normalizeCabinetPickupCode;

export function projectPddCabinetPickupCode(pickupCode, view, pickedHistory) {
  const station = view.station;
  const arrived = view.status === 'arrived' && view.arrivalAt;
  if (!pickupCode || station.conflict || view.deliveryMode === 'doorstep' || view.quality?.station?.reasonCode === 'STATION_CONFLICT') return pickupCode;
  if (pickedHistory) {
    if (!['signed', 'arrived'].includes(view.status) || !['station', 'locker'].includes(view.deliveryMode)) return pickupCode;
    const parsed = structuredCode(pickupCode);
    if (!parsed) return pickupCode;
    const labels = cabinetLabels([station.rawName, station.subLocation, station.name].join(' '));
    // A saved code belongs to this completed shipment. Only separate station evidence can supply its cabinet location.
    if (!labels.size) return parsed.code;
    if (labels.size !== 1 || !labels.has(parsed.cabinet)) return pickupCode;
  } else if (!arrived) return pickupCode;
  const formatted = normalizeCabinetPickupCode({ pickupCode, station: station.rawName });
  if (formatted.pickupCode === pickupCode) return pickupCode;
  const location = normalizeCabinetPickupCode({ pickupCode, station: station.subLocation });
  if (location.pickupCode !== formatted.pickupCode) return pickupCode;
  station.rawName = formatted.station;
  station.subLocation = location.station;
  if (!station.id) station.displayName = formatted.station;
  view.deliveryMode = 'locker';
  return formatted.pickupCode;
}

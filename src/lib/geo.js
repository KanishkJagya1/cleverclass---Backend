import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

let _pins = null;

// Loads the pincode table ({ pin: [lat, lng, district, state] }) on first use.
function pins() {
  if (!_pins) {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'pincodes.json');
    _pins = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return _pins;
}

/** Looks up a 6-digit pincode, or null when unknown. */
export function lookupPincode(pin) {
  const p = String(pin || '').trim();
  const row = /^\d{6}$/.test(p) ? pins()[p] : null;
  return row ? { pincode: p, lat: row[0], lng: row[1], district: row[2], state: row[3] } : null;
}

/** Great-circle distance in km between two points. */
export function distanceKm(aLat, aLng, bLat, bLng) {
  const rad = (x) => (x * Math.PI) / 180;
  const h = Math.sin(rad(bLat - aLat) / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** True when a point is a plausible location inside India. */
export function inIndia(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= 6 && lat <= 37.5 && lng >= 68 && lng <= 97.5;
}

/** The pincode whose centre is nearest to a point, or null. */
export function nearestPincode(lat, lng) {
  if (!inIndia(lat, lng)) return null;
  let best = null;
  let bestKm = Infinity;
  for (const [pin, row] of Object.entries(pins())) {
    const km = distanceKm(lat, lng, row[0], row[1]);
    if (km < bestKm) {
      bestKm = km;
      best = pin;
    }
  }
  return best ? { ...lookupPincode(best), distanceKm: Math.round(bestKm * 10) / 10 } : null;
}

/** The customer's point: their GPS when given and plausible, else their pincode's centre. */
export function customerPoint({ pincode, lat, lng }) {
  if (inIndia(lat, lng)) return { lat, lng, source: 'GPS' };
  const hit = lookupPincode(pincode);
  return hit ? { lat: hit.lat, lng: hit.lng, source: 'PINCODE' } : null;
}

/** Picks a store: one listing the pincode, else the nearest within its radius, else the fallback. */
export function pickStore(stores, { pincode, point }, fallback) {
  const pin = String(pincode || '').trim();
  const listed = stores.filter((s) => (s.servicePincodes || []).includes(pin));
  const withKm = (s) => (point && s.lat != null && s.lng != null ? distanceKm(point.lat, point.lng, s.lat, s.lng) : null);
  if (listed.length) {
    const ranked = listed.map((s) => ({ s, km: withKm(s) })).sort((a, b) => (a.km ?? Infinity) - (b.km ?? Infinity));
    return { store: ranked[0].s, method: 'PINCODE_LIST', distanceKm: round1(ranked[0].km) };
  }
  if (point) {
    const inRange = stores
      .map((s) => ({ s, km: withKm(s) }))
      .filter((x) => x.km != null && x.km <= (x.s.serviceRadiusKm ?? 0))
      .sort((a, b) => a.km - b.km);
    if (inRange.length) return { store: inRange[0].s, method: 'NEAREST', distanceKm: round1(inRange[0].km) };
  }
  return { store: fallback, method: 'FALLBACK', distanceKm: fallback ? round1(withKm(fallback)) : null };
}

const round1 = (km) => (km == null ? null : Math.round(km * 10) / 10);

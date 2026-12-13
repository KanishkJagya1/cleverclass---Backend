// Builds src/data/pincodes.json from the GeoNames India postal-code file (https://download.geonames.org/export/zip/IN.zip, CC-BY 4.0).
// Usage: node scripts/buildPincodes.js /path/to/IN.txt
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const src = process.argv[2];
if (!src) {
  console.error('Usage: node scripts/buildPincodes.js /path/to/IN.txt');
  process.exit(1);
}

// Returns the median of a list of numbers.
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Returns the most common string in a list.
const mode = (xs) => {
  const c = new Map();
  for (const x of xs) if (x) c.set(x, (c.get(x) || 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
};

const byPin = new Map();
for (const line of fs.readFileSync(src, 'utf8').split('\n')) {
  const f = line.split('\t');
  if (f.length < 11 || !/^\d{6}$/.test(f[1])) continue;
  const lat = Number(f[9]);
  const lng = Number(f[10]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
  const row = { lat, lng, district: f[5].trim(), state: f[3].trim(), acc: Number(f[11]) || 0 };
  if (!byPin.has(f[1])) byPin.set(f[1], []);
  byPin.get(f[1]).push(row);
}

const out = {};
for (const [pin, rows] of [...byPin.entries()].sort()) {
  const best = rows.filter((r) => r.acc >= 3);
  const use = best.length ? best : rows;
  out[pin] = [
    Math.round(median(use.map((r) => r.lat)) * 10000) / 10000,
    Math.round(median(use.map((r) => r.lng)) * 10000) / 10000,
    mode(rows.map((r) => r.district)),
    mode(rows.map((r) => r.state)),
  ];
}

const dest = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data', 'pincodes.json');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, JSON.stringify(out));
console.log(`Wrote ${Object.keys(out).length} pincodes to ${dest}`);

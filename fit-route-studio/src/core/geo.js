// Geography helpers: distances, route densification, loop closing, GCJ-02 <-> WGS-84.

export const EARTH_RADIUS = 6371008.8; // mean Earth radius, metres
const DEG = Math.PI / 180;

/** Great-circle distance in metres between two {lat,lng} points. */
export function haversine(a, b) {
  const lat1 = a.lat * DEG;
  const lat2 = b.lat * DEG;
  const dLat = (b.lat - a.lat) * DEG;
  const dLng = (b.lng - a.lng) * DEG;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Alias kept for readability in callers. */
export const distance = haversine;

export function assertPoint(point, label = 'point') {
  if (!point || typeof point.lat !== 'number' || typeof point.lng !== 'number') {
    throw new TypeError(`${label} must be {lat:number, lng:number}`);
  }
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) {
    throw new TypeError(`${label} has non-finite coordinates`);
  }
  if (Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) {
    throw new RangeError(`${label} is out of range: ${point.lat},${point.lng}`);
  }
}

/** Append the first point when the route is not already closed. */
export function closeLoop(points, tolerance = 2) {
  if (!Array.isArray(points) || points.length < 2) throw new Error('route needs at least 2 points');
  points.forEach((p, i) => assertPoint(p, `route[${i}]`));
  const first = points[0];
  const last = points[points.length - 1];
  if (haversine(first, last) <= tolerance) return points.slice();
  return [...points, { lat: first.lat, lng: first.lng }];
}

/**
 * Resample a polyline so that no segment is longer than `step` metres.
 * Returns a new array including both endpoints (and the closing point if closed).
 */
export function densify(points, step = 4) {
  if (!Array.isArray(points) || points.length < 2) throw new Error('route needs at least 2 points');
  if (!(step > 0)) throw new RangeError('step must be positive');
  const out = [{ lat: points[0].lat, lng: points[0].lng }];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    const d = haversine(a, b);
    const n = Math.max(1, Math.ceil(d / step));
    for (let k = 1; k <= n; k += 1) {
      const f = k / n;
      out.push({ lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f });
    }
  }
  return out;
}

/** Move a point by `metres` along a compass bearing (radians). */
export function offsetPoint(point, metres, bearingRad) {
  const dLat = ((metres * Math.cos(bearingRad)) / EARTH_RADIUS) / DEG;
  const dLng = ((metres * Math.sin(bearingRad)) / (EARTH_RADIUS * Math.cos(point.lat * DEG))) / DEG;
  return { lat: point.lat + dLat, lng: point.lng + dLng };
}

/* ------------------------------------------------------------------ */
/* GCJ-02 (Chinese "Mars" datum) <-> WGS-84                            */
/* ------------------------------------------------------------------ */

const GCJ_A = 6378245.0;
const GCJ_EE = 0.00669342162296594323;

function outOfChina(lat, lng) {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x, y) {
  let ret = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  ret += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  ret += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return ret;
}

function transformLng(x, y) {
  let ret = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  ret += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  ret += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return ret;
}

/** WGS-84 -> GCJ-02, for drawing on Chinese map providers (Amap, Tencent, Baidu tiles). */
export function wgs84ToGcj02(lat, lng) {
  if (outOfChina(lat, lng)) return [lat, lng];
  let dLat = transformLat(lng - 105, lat - 35);
  let dLng = transformLng(lng - 105, lat - 35);
  const radLat = lat * DEG;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / (((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180) / ((GCJ_A / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return [lat + dLat, lng + dLng];
}

/** GCJ-02 -> WGS-84 (inverse by fixed-point iteration, accurate to <1e-6 deg). */
export function gcj02ToWgs84(lat, lng) {
  if (outOfChina(lat, lng)) return [lat, lng];
  let wgsLat = lat;
  let wgsLng = lng;
  for (let i = 0; i < 8; i += 1) {
    const [gLat, gLng] = wgs84ToGcj02(wgsLat, wgsLng);
    wgsLat += lat - gLat;
    wgsLng += lng - gLng;
  }
  return [wgsLat, wgsLng];
}

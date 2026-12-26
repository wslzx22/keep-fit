// Activity simulation: turn a route + a few physiological parameters into a
// time series of records that look like a real ride/run (timestamps, speed,
// heart rate, cadence, altitude).

import { closeLoop, densify, distance, offsetPoint, smoothRing } from './geo.js';
import { optionalMetric, validateProfile, valueAt } from './profile.js';

export const MODES = {
  run: { label: '跑步', sport: 1, speed: 2.78, cadence: 172, hrFactor: 0.62, kcalPerKgKm: 1.0 },
  walk: { label: '步行', sport: 11, speed: 1.45, cadence: 112, hrFactor: 0.4, kcalPerKgKm: 0.55 },
  hike: { label: '徒步', sport: 17, speed: 1.15, cadence: 104, hrFactor: 0.5, kcalPerKgKm: 0.75 },
  ride: { label: '骑行', sport: 2, speed: 6.4, cadence: 84, hrFactor: 0.5, kcalPerKgKm: 0.3 },
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Deterministic PRNG (mulberry32) so a seed reproduces a file exactly. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toUnixSeconds(value) {
  if (value === undefined || value === null) return Date.now() / 1000;
  if (value instanceof Date) return value.getTime() / 1000;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) throw new TypeError(`invalid start time: ${value}`);
    return ms / 1000;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('invalid start time');
    return value > 1e11 ? value / 1000 : value; // ms vs seconds
  }
  throw new TypeError('invalid start time');
}

function summarise(records, weight, kcalPerKgKm) {
  const first = records[0];
  const last = records[records.length - 1];
  const distanceM = last.distance - first.distance;
  const timerTime = last.timestamp - first.timestamp;
  let ascent = 0;
  let descent = 0;
  let heartIntegral = 0;
  for (let i = 1; i < records.length; i += 1) {
    const dt = records[i].timestamp - records[i - 1].timestamp;
    heartIntegral += dt * (records[i].heartRate + records[i - 1].heartRate) / 2;
    const delta = records[i].altitude - records[i - 1].altitude;
    if (delta > 0) ascent += delta;
    else descent -= delta;
  }
  const avg = (key) => records.reduce((s, r) => s + r[key], 0) / records.length;
  const max = (key) => records.reduce((value, record) => Math.max(value, record[key]), -Infinity);
  return {
    startTime: first.timestamp,
    endTime: last.timestamp,
    elapsedTime: last.timestamp - first.timestamp,
    timerTime,
    distance: distanceM,
    calories: Math.round(weight * kcalPerKgKm * (distanceM / 1000)),
    avgSpeed: timerTime > 0 ? distanceM / timerTime : 0,
    maxSpeed: max('speed'),
    avgHeartRate: Math.round(timerTime > 0 ? heartIntegral / timerTime : avg('heartRate')),
    maxHeartRate: max('heartRate'),
    avgCadence: Math.round(avg('cadence')),
    maxCadence: max('cadence'),
    ascent: Math.round(ascent),
    descent: Math.round(descent),
    startLat: first.lat,
    startLng: first.lng,
    endLat: last.lat,
    endLng: last.lng,
  };
}

// Keep the drawn route intact and insert missing control times between GPS
// records. A sharp peak must survive even when two GPS samples straddle it.
function applyTimeline(records, duration, profile) {
  const start = records[0].timestamp;
  const scale = duration / (records.at(-1).timestamp - start);
  const knots = [...new Set([...(profile.hr || []), ...(profile.alt || [])].map(([t]) => t))].sort((a, b) => a - b);
  let next = 0;
  const result = [];
  function add(record, t) {
    record.timestamp = start + t;
    if (profile.hr) record.heartRate = Math.round(valueAt(profile.hr, t));
    if (profile.alt) record.altitude = Math.round(valueAt(profile.alt, t) * 5) / 5;
    result.push(record);
  }
  for (const record of records) {
    const t = Math.round((record.timestamp - start) * scale);
    record.speed /= scale;
    while (next < knots.length && knots[next] < t) {
      const mid = knots[next++];
      const last = result.at(-1);
      const prev = last.timestamp - start;
      const fraction = (mid - prev) / (t - prev);
      const sample = { ...record };
      for (const key of ['lat', 'lng', 'distance', 'speed', 'heartRate', 'altitude']) {
        sample[key] = last[key] + fraction * (record[key] - last[key]);
      }
      add(sample, mid);
    }
    if (knots[next] === t) next++;
    add(record, t);
  }
  return result;
}

/**
 * @param {object} options
 * @param {Array<{lat:number,lng:number}>} options.route
 * @param {'run'|'walk'|'hike'|'ride'} [options.mode]
 * @param {number} [options.hrRest] resting heart rate, bpm
 * @param {number} [options.hrMax] max heart rate, bpm
 * @param {number} [options.weight] body weight, kg
 * @param {Date|string|number} [options.startTime]
 * @param {number} [options.loopCount] how many times the loop is repeated
 * @param {number} [options.jitterMeters] per-lap offset, metres
 * @param {'off'|'auto'|'manual'} [options.jitterMode]
 *   off    -> every lap is exactly the same line
 *   auto   -> each lap gets a random 0..jitterMeters offset
 *   manual -> each lap gets exactly jitterMeters
 * @param {Array<boolean|number>} [options.lapOffsets]
 *   Per-lap override, indexed by lap (0 = first lap, which never moves because
 *   the first point has to match the route). `false`/`0` disables the offset
 *   for that lap, `true` uses the mode's default, a number pins that lap to an
 *   exact offset in metres.
 * @param {number} [options.seed] PRNG seed for reproducible output
 */
export function simulate(options = {}) {
  const route = options.route;
  if (!Array.isArray(route) || route.length < 2) throw new Error('route needs at least 2 points');
  const mode = options.mode ?? 'run';
  const spec = MODES[mode];
  if (!spec) throw new Error(`unknown mode: ${mode} (expected one of ${Object.keys(MODES).join(', ')})`);

  const hrRest = clamp(Math.round(options.hrRest ?? 60), 30, 120);
  const hrMax = clamp(Math.round(options.hrMax ?? 180), 100, 230);
  if (!options.profile?.hr && hrMax - hrRest < 20) throw new RangeError('最大心率至少要比静息心率高 20');
  const weight = clamp(Number(options.weight ?? 70), 25, 250);
  const loopCount = clamp(Math.round(options.loopCount ?? 1), 1, 50);
  const jitterMeters = clamp(Number(options.jitterMeters ?? 0), 0, 100);
  const jitterMode = ['off', 'auto', 'manual'].includes(options.jitterMode)
    ? options.jitterMode
    : jitterMeters > 0
      ? 'auto'
      : 'off';
  const lapOffsets = Array.isArray(options.lapOffsets) ? options.lapOffsets : [];
  const rand = mulberry32((options.seed ?? Math.floor(Math.random() * 0xffffffff)) >>> 0);
  const start = toUnixSeconds(options.startTime);
  const baseAltitude = Number(options.baseAltitude ?? 30);

  /**
   * How far lap `lap` is shifted from the drawn line, and in which direction.
   * Lap 0 is pinned to the route; the rest follow the mode, with per-lap
   * overrides from `lapOffsets`.
   */
  const lapPlan = [];
  for (let lap = 0; lap < loopCount; lap += 1) {
    const override = lap === 0 ? false : lapOffsets[lap];
    let metres = 0;
    if (lap > 0 && jitterMode !== 'off' && override !== false && override !== 0) {
      if (typeof override === 'number') metres = clamp(override, 0, 100);
      else if (jitterMode === 'manual') metres = jitterMeters;
      else metres = jitterMeters > 0 ? rand() * jitterMeters : 0;
    }
    const bearing = rand() * Math.PI * 2;
    lapPlan.push({ lap, metres, bearing });
  }

  // How head and tail are joined:
  //   'smooth' -> a spline that follows the ring (no straight chord across the
  //               last stretch the user did not click),
  //   'line'   -> the historical straight closure,
  //   'none'   -> keep the route open (out-and-back).
  const closeMode = ['smooth', 'line', 'none'].includes(options.closeMode) ? options.closeMode : 'line';
  let baseLoop;
  if (closeMode === 'none') baseLoop = densify(route, 4);
  else if (closeMode === 'smooth') baseLoop = smoothRing(route, 4);
  else baseLoop = densify(closeLoop(route), 4);
  const loopDistance = baseLoop.reduce((sum, p, i) => (i === 0 ? 0 : sum + distance(baseLoop[i - 1], p)), 0);
  if (loopDistance < 20) throw new RangeError('路线太短，请至少绘制 20 米。');

  const duration = optionalMetric(options.duration, '时长（秒）', 1, 604800, true);
  const profile = validateProfile(options.profile, duration);
  let records = [];
  let t = start;
  let totalDistance = 0;
  const expectedTotal = loopDistance * loopCount;
  let pointIndex = 0;

  for (let lap = 0; lap < loopCount; lap += 1) {
    const plan = lapPlan[lap];
    let points = baseLoop;
    if (plan.metres > 0) {
      points = baseLoop.map((p) => offsetPoint(p, plan.metres, plan.bearing));
    }
    let previous = lap > 0 ? points[0] : null;
    const skipFirst = lap > 0;
    for (let i = skipFirst ? 1 : 0; i < points.length; i += 1) {
      const point = points[i];
      const ds = previous ? distance(previous, point) : 0;
      let dt = 0;
      let speed = spec.speed;
      if (ds > 0) {
        speed = spec.speed * (1 + 0.05 * Math.sin(pointIndex / 60) + (rand() - 0.5) * 0.04);
        dt = ds / speed;
        t += dt;
        totalDistance += ds;
      }
      const progress = expectedTotal > 0 ? Math.min(1, totalDistance / expectedTotal) : 0;
      const warm = Math.min(1, totalDistance / 300);
      const target = hrRest + spec.hrFactor * (hrMax - hrRest);
      let heartRate = hrRest + 6 + (target - hrRest - 6) * warm;
      heartRate += 2.5 * Math.sin(t / 35) + 0.03 * target * progress;
      heartRate = clamp(heartRate + (rand() - 0.5) * 2, hrRest, hrMax - 2);
      const cadence = clamp(Math.round(spec.cadence + 3 * Math.sin(pointIndex / 25) + (rand() - 0.5) * 3), 30, 220);
      const altitude = baseAltitude + 8 * Math.sin(totalDistance / 280) + (rand() - 0.5) * 1.2;
      const record = {
        lat: point.lat,
        lng: point.lng,
        timestamp: t,
        distance: totalDistance,
        speed: Math.min(25, Math.max(0.5, speed)),
        heartRate,
        cadence,
        altitude,
        temperature: Math.round(20 + 2 * Math.sin(t / 900) + (rand() - 0.5)),
        lapIndex: lap,
      };
      records.push(record);
      previous = point;
      pointIndex += 1;
    }
  }

  if (duration != null) records = applyTimeline(records, duration, profile);
  const byLap = Array.from({ length: loopCount }, () => []);
  for (const record of records) byLap[record.lapIndex].push(record);
  const laps = byLap.map((points, lapIndex) => {
    if (lapIndex) points.unshift(byLap[lapIndex - 1].at(-1));
    return { ...summarise(points, weight, spec.kcalPerKgKm), lapIndex };
  });
  const session = summarise(records, weight, spec.kcalPerKgKm);
  session.feel = optionalMetric(options.feel, '感受', 1, 30, true);
  session.trainingLoad = optionalMetric(options.trainingLoad, '运动负载', 0, 32767);
  session.sport = spec.sport;
  session.numLaps = laps.length;
  session.firstLapIndex = 0;

  return {
    records,
    laps,
    session,
    meta: {
      mode,
      modeLabel: spec.label,
      sport: spec.sport,
      loopDistance,
      totalDistance: session.distance,
      recordCount: records.length,
      startTime: session.startTime,
      endTime: session.endTime,
      jitterMode,
      closeMode,
      lapPlan: lapPlan.map((p) => ({
        lap: p.lap,
        metres: Number(p.metres.toFixed(1)),
        bearingDeg: Number(((p.bearing * 180) / Math.PI).toFixed(1)),
      })),
    },
  };
}

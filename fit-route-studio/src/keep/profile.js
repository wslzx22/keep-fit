// The source payload may carry opaque series. Preserve them verbatim unless
// editing the corresponding channel or resizing a decodable timeline.
import { gzipSync, gunzipSync } from 'node:zlib';
import { optionalMetric, validateProfile, valueAt } from '../core/profile.js';

const ALT_KEYS = ['altitudePoints', 'altitudes', 'altitude', 'elevationPoints'];
const LOAD_KEYS = ['trainingLoad', 'exerciseLoad', 'sportLoad'];
const EXTRA = [...ALT_KEYS, ...LOAD_KEYS, 'minAltitude', 'maxAltitude', 'totalAscent', 'totalDescent'];
export const extraFields = model => Object.fromEntries(EXTRA.filter(key => model[key] != null).map(key => [key, model[key]]));

function unpack(raw, key, duration) {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(gunzipSync(Buffer.from(raw, 'base64'), { maxOutputLength: 12 * 1024 * 1024 }).toString());
    } catch { return []; }
  }
  if (!Array.isArray(raw) || raw.length > 100000) return [];
  const samples = new Map();
  for (const row of raw) {
    const t = Number(Array.isArray(row) ? row[0] : row?.timeAxis ?? row?.timestamp);
    const y = Array.isArray(row) ? row[1] : row?.[key] ?? row?.value;
    const [min, max] = key === 'altitude' ? [-500, 12606.8] : [1, 254];
    if (t >= 0 && t <= duration && y != null && Number(y) >= min && Number(y) <= max) {
      samples.set(t, Number(y));
    }
  }
  return [...samples].sort((a, b) => a[0] - b[0]);
}

function source(draft, channel) {
  if (channel === 'hr') return unpack(draft.heartRate?.heartRates ?? draft.heartRate, 'beatsPerMinute', draft.duration);
  for (const key of ALT_KEYS) {
    const raw = draft[key];
    const points = unpack(raw?.altitudes ?? raw?.points ?? raw, 'altitude', draft.duration);
    if (points.length) return points;
  }
  const splits = Array.isArray(draft.crossKmPoints) ? draft.crossKmPoints : [];
  return unpack(splits.map(s => [s?.totalDuration ?? s?.timestamp / 1000, s?.altitude]), 'altitude', draft.duration);
}

export function profilePreview(draft) {
  const preview = { duration: draft.duration, trainingLoad: LOAD_KEYS.map(k => draft[k]).find(Number.isFinite) };
  for (const key of ['hr', 'alt']) {
    const points = source(draft, key).map(([t, v]) => [t, key === 'hr' ? Math.round(v) : Math.round(v * 10) / 10]);
    if (points.length <= 512) { preview[key] = points; continue; }
    // Preserve sharp hills and short intervals while keeping SVG bounded.
    const stride = Math.ceil((points.length - 2) / 255);
    const result = [points[0]];
    for (let i = 1; i < points.length - 1; i += stride) {
      const slice = points.slice(i, Math.min(i + stride, points.length - 1));
      const min = slice.reduce((a, b) => a[1] < b[1] ? a : b);
      const max = slice.reduce((a, b) => a[1] > b[1] ? a : b);
      if (min === max) result.push(min);
      else result.push(...[min, max].sort((a, b) => a[0] - b[0]));
    }
    preview[key] = result.concat([points.at(-1)]);
  }
  return preview;
}

function sample(points, duration, round) {
  const times = new Set(points.map(p => p[0]));
  const step = Math.max(1, Math.ceil(duration / 3600));
  for (let t = 0; t < duration; t += step) times.add(t);
  return [...times].sort((a, b) => a - b).map(t => [t, round(valueAt(points, t))]);
}

const metres = n => Math.round(n * 1000) / 1000;

function mean(points, from, to) {
  if (to <= from) return valueAt(points, to);
  let x = from;
  let y = valueAt(points, from);
  let area = 0;
  for (const [t, v] of points) {
    if (t <= from) continue;
    if (t >= to) break;
    area += (t - x) * (v + y) / 2;
    x = t;
    y = v;
  }
  area += (to - x) * (valueAt(points, to) + y) / 2;
  return area / (to - from);
}

export function applyProfile(out, draft, fields) {
  const { duration } = out;
  const profile = validateProfile(fields.profile, duration);
  const resized = duration !== draft.duration;
  const resize = points => points.map(([t, y]) => [metres(t * duration / draft.duration), y]);
  const hr = profile.hr ? sample(profile.hr, duration, Math.round) :
    resized && out.heartRate === draft.heartRate ? resize(source(draft, 'hr')) : [];
  const alt = profile.alt ? sample(profile.alt, duration, metres) :
    resized ? resize(source(draft, 'alt')) : [];
  if (hr.length) {
    const samples = hr.map(([timeAxis, beatsPerMinute]) => ({ timestamp: timeAxis, timeAxis, beatsPerMinute }));
    out.heartRate = {
      ...(!Array.isArray(draft.heartRate) && typeof draft.heartRate === 'object' ? draft.heartRate : {}),
      heartRates: gzipSync(JSON.stringify(samples)).toString('base64'),
      averageHeartRate: Math.round(mean(hr, 0, duration) * 10) / 10,
      maxHeartRate: hr.reduce((v, p) => Math.max(v, p[1]), 0),
    };
  }
  if (alt.length) {
    for (const key of ALT_KEYS) delete out[key];
    out.altitudePoints = alt.map(([timeAxis, altitude]) => ({ timestamp: timeAxis, timeAxis, altitude }));
    out.maxAltitude = out.minAltitude = alt[0][1];
    let ascent = 0, descent = 0;
    alt.forEach(([, v], i) => {
      out.maxAltitude = Math.max(out.maxAltitude, v);
      out.minAltitude = Math.min(out.minAltitude, v);
      if (i > 0) {
        const delta = v - alt[i - 1][1];
        if (delta > 0) ascent += delta;
        else descent -= delta;
      }
    });
    out.totalAscent = metres(ascent);
    out.totalDescent = metres(descent);
  }
  const load = optionalMetric(fields.trainingLoad, '运动负载', 0, 32767);
  if (load != null) {
    for (const key of LOAD_KEYS) delete out[key];
    out.trainingLoad = load;
  }
  const changed = out.crossKmPoints !== draft.crossKmPoints;
  if (!Array.isArray(out.crossKmPoints) || !(changed || hr.length || alt.length || out.heartRate !== draft.heartRate)) return;
  const heights = alt.length ? alt : changed ? source(draft, 'alt') : [];
  const heart = hr.length ? hr : changed || out.heartRate !== draft.heartRate ? source(out, 'hr') : [];
  let from = 0;
  out.crossKmPoints = out.crossKmPoints.map((row, i, splits) => {
    const to = row.totalDuration ?? (i + 1) * duration / splits.length;
    const split = { ...row };
    if (heights.length) split.altitude = metres(valueAt(heights, to));
    if (heart.length) split.averageHeartRate = Math.round(mean(heart, from, to));
    from = to;
    return split;
  });
}

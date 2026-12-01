// Turning a real Keep running log into a *writable* payload, and editing the
// numbers a user cares about without losing the track.
//
// Why this exists: `POST /pd/v5/sportlog` accepts a fully formed record, and
// whether it renders as "Keep App" is decided by the `vendor` object alone
// (`{source:'keep', genre:'App', deviceModel:'Keep'}`). The track itself lives
// in `geoPoints`, an opaque (compressed/encrypted) blob that cannot be built
// from latitudes and longitudes — it can only be copied from a record Keep
// itself produced. Everything else (heart-rate curve, per-kilometre splits) is
// ours to synthesise, which is what `applyFields` does.

import { gzipSync } from 'node:zlib';

const TZ = 'Asia/Shanghai';
const CONSTANT_VERSION = '130.41';

const num = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

/** Build the write payload out of a `/pd/v3/runninglog/{id}` model. */
export function buildClonePayload(model, shiftSec = 0) {
  if (!model || typeof model !== 'object') throw new Error('源记录为空');
  const duration = Math.round(num(model.duration, 0)); // seconds
  const startTime = Math.round(num(model.startTime, 0) + Number(shiftSec || 0) * 1000);
  if (!startTime) throw new Error('源记录没有开始时间');
  if (duration <= 0) throw new Error('源记录没有时长');

  return {
    trainingType: 'running',
    dataType: model.dataType || 'outdoorRunning',
    startTime,
    endTime: startTime + duration * 1000,
    duration,
    distance: num(model.distance, 0),
    calorie: num(model.calorie, 0),
    averagePace: num(model.averagePace, 0),
    averageSpeed: num(model.averageSpeed, 0),
    totalSteps: num(model.totalSteps, 0),
    averageStepFrequency: num(model.averageStepFrequency, 0),
    timezone: TZ,
    region: model.region ?? undefined,
    geoPoints: model.geoPoints || '',
    crossKmPoints: model.crossKmPoints ?? [],
    heartRate: model.heartRate ?? undefined,
    flags: Array.isArray(model.flags) ? model.flags : [],
    status: 20,
    constantVersion: model.constantVersion || CONSTANT_VERSION,
    feel: num(model.feel, -1),
    skinId: '',
    specialDistancePoints: [],
    hasSurpriseEvent: true,
    vendor: { source: 'keep', genre: 'App', deviceModel: 'Keep' },
  };
}

/**
 * Synthesise a believable heart-rate curve with a warm-up ramp, a steady
 * middle and a finishing push, then nudge the middle so the mean lands on
 * `avg` and the last sample is exactly `max`.
 */
export function synthHeartRate(avg, max, durationSec) {
  const mean = Math.max(60, Math.min(220, Math.round(num(avg, 150))));
  const peak = Math.max(mean + 1, Math.min(230, Math.round(num(max, mean + 15))));
  const duration = Math.max(30, Math.round(num(durationSec, 600)));
  const step = Math.max(1, Math.round(duration / 115));
  const total = Math.max(2, Math.floor(duration / step));

  const points = [];
  for (let i = 0; i <= total; i += 1) {
    const t = Math.min(duration, i * step);
    const frac = t / duration;
    let value;
    if (frac < 0.12) {
      value = mean - 35 + (frac / 0.12) * 30; // warm-up
    } else if (frac < 0.88) {
      value = mean + Math.sin(frac * 7.5) * 3 + Math.sin(frac * 21) * 1.4; // steady
    } else {
      value = mean + 4 + ((frac - 0.88) / 0.12) * Math.max(2, peak - mean - 4); // finish
    }
    points.push({ timestamp: t, timeAxis: t, beatsPerMinute: Math.round(Math.min(mean + 30, Math.max(45, value))) });
  }

  // Pull the middle towards the requested average.
  for (let pass = 0; pass < 6; pass += 1) {
    const body = points.slice(1, -1);
    const current = body.reduce((sum, p) => sum + p.beatsPerMinute, 0) / Math.max(1, body.length);
    const delta = mean - current;
    body.forEach((p) => {
      p.beatsPerMinute = Math.round(Math.min(peak, Math.max(45, p.beatsPerMinute + delta * 0.9)));
    });
  }
  points[points.length - 1].beatsPerMinute = peak;
  points[0].beatsPerMinute = Math.min(points[0].beatsPerMinute, mean);

  return {
    heartRates: gzipSync(Buffer.from(JSON.stringify(points), 'utf8')).toString('base64'),
    averageHeartRate: Math.round(points.reduce((s, p) => s + p.beatsPerMinute, 0) / points.length),
    maxHeartRate: peak,
  };
}

/** Per-kilometre splits, rebuilt from distance / duration / cadence. */
export function synthCrossKmPoints({ distanceM, durationSec, cadence, hrAvg, region }) {
  const km = Math.max(0, num(distanceM, 0)) / 1000;
  if (km <= 0) return [];
  const laps = Math.max(1, Math.ceil(km));
  const pace = Math.round(num(durationSec, 0) / km); // seconds per km
  const startLat = num(region && (region.latitude ?? region.startLatitude), 0);
  const startLng = num(region && (region.longitude ?? region.startLongitude), 0);
  const perKmSteps = Math.round(num(cadence, 0) * (pace / 60));

  const points = [];
  for (let i = 1; i <= laps; i += 1) {
    const covered = Math.min(km, i);
    points.push({
      kmNO: i,
      kmPace: pace,
      timestamp: Math.round(covered * pace),
      totalDistance: Math.round(covered * 1000),
      totalDuration: Math.round(covered * pace),
      totalSteps: perKmSteps * i,
      averageHeartRate: Math.round(num(hrAvg, 150)),
      latitude: startLat,
      longitude: startLng,
    });
  }
  return points;
}

/**
 * Apply user-editable fields onto a cloned draft.
 *
 * Supported: startTime (ms), duration (s), distanceKm, calorie, cadence,
 * hrAvg, hrMax, laps, feel. Anything left empty keeps the source record's value.
 * `geoPoints` is never touched.
 */
export function applyFields(draft, fields = {}) {
  const out = { ...draft };
  const has = (key) => fields[key] !== undefined && fields[key] !== null && fields[key] !== '';

  if (has('duration')) {
    const duration = Math.max(1, Math.round(num(fields.duration, out.duration)));
    out.duration = duration;
    out.endTime = out.startTime + duration * 1000;
  }
  if (has('startTime')) out.startTime = Math.round(num(fields.startTime, out.startTime));
  if (has('startTime') || has('duration')) out.endTime = out.startTime + out.duration * 1000;

  if (has('distanceKm')) out.distance = Math.round(Math.max(0.01, num(fields.distanceKm, 0)) * 1000);

  const km = out.distance / 1000;
  if (km > 0 && out.duration > 0) {
    out.averagePace = Math.round(out.duration / km);
    out.averageSpeed = Number((km / (out.duration / 3600)).toFixed(2));
  }

  if (has('calorie')) out.calorie = Math.round(num(fields.calorie, out.calorie));

  if (has('cadence')) {
    out.averageStepFrequency = num(fields.cadence, out.averageStepFrequency);
    out.totalSteps = Math.round(out.averageStepFrequency * (out.duration / 60));
  } else if (out.averageStepFrequency > 0) {
    out.totalSteps = Math.round(out.averageStepFrequency * (out.duration / 60));
  }

  if (has('hrAvg') || has('hrMax')) {
    const avg = has('hrAvg') ? num(fields.hrAvg, 150) : num(out.heartRate && out.heartRate.averageHeartRate, 150);
    const max = has('hrMax') ? num(fields.hrMax, avg + 15) : num(out.heartRate && out.heartRate.maxHeartRate, avg + 15);
    out.heartRate = synthHeartRate(avg, max, out.duration);
  }

  if (has('laps')) {
    const laps = Math.round(num(fields.laps, 0));
    if (laps > 0) {
      // Asking for more laps than kilometres still works: keep the total and
      // split it evenly, which is what a user expects from "分段".
      const pace = out.duration / (out.distance / 1000);
      const perLapSeconds = Math.round(out.duration / laps);
      const perLapMeters = Math.round(out.distance / laps);
      out.crossKmPoints = Array.from({ length: laps }, (_, i) => ({
        kmNO: i + 1,
        kmPace: Math.round(pace),
        timestamp: perLapSeconds * (i + 1),
        totalDistance: perLapMeters * (i + 1),
        totalDuration: perLapSeconds * (i + 1),
        totalSteps: Math.round((out.averageStepFrequency || 0) * ((perLapSeconds * (i + 1)) / 60)),
        averageHeartRate: Math.round(num(out.heartRate && out.heartRate.averageHeartRate, 150)),
        latitude: num(out.region && (out.region.latitude ?? out.region.startLatitude), 0),
        longitude: num(out.region && (out.region.longitude ?? out.region.startLongitude), 0),
      }));
    }
  } else if (km > 0 && Array.isArray(out.crossKmPoints) && out.crossKmPoints.length) {
    // Keep splits consistent with a changed distance/duration.
    out.crossKmPoints = synthCrossKmPoints({
      distanceM: out.distance,
      durationSec: out.duration,
      cadence: out.averageStepFrequency,
      hrAvg: num(out.heartRate && out.heartRate.averageHeartRate, 150),
      region: out.region,
    });
  }

  if (has('feel')) out.feel = Math.round(num(fields.feel, -1));

  return out;
}

/** Compact human summary used in the UI and in logs. */
export function summarise(payload) {
  const km = payload.distance / 1000;
  const pace = payload.averagePace;
  const paceText = `${Math.floor(pace / 60)}'${String(Math.round(pace % 60)).padStart(2, '0')}"`;
  const when = new Date(payload.startTime).toLocaleString('zh-CN', { hour12: false });
  const hr = payload.heartRate ? `心率 ${payload.heartRate.averageHeartRate}/${payload.heartRate.maxHeartRate}` : '无心率';
  const laps = Array.isArray(payload.crossKmPoints) ? payload.crossKmPoints.length : 0;
  return {
    startTime: payload.startTime,
    duration: payload.duration,
    km: Number(km.toFixed(2)),
    pace: paceText,
    speed: payload.averageSpeed,
    steps: payload.totalSteps,
    cadence: payload.averageStepFrequency,
    calorie: payload.calorie,
    heartRate: payload.heartRate
      ? { avg: payload.heartRate.averageHeartRate, max: payload.heartRate.maxHeartRate }
      : null,
    laps,
    geoLen: (payload.geoPoints || '').length,
    vendor: payload.vendor,
    // 一句话版本，前端直接显示
    line: `${when} · ${km.toFixed(2)} 公里 · ${payload.duration} 秒 · 配速 ${paceText} · 步频 ${payload.averageStepFrequency} · ${hr} · ${laps} 段 · ${payload.calorie} 千卡${(payload.geoPoints || '').length > 1000 ? ' · 带轨迹' : ' · 无轨迹'}`,
  };
}


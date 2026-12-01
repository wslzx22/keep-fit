// Tests for the Keep clone payload builder. No network: every case runs on a
// synthetic record model shaped like GET /pd/v3/runninglog/{id}.

import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { buildClonePayload, applyFields, synthHeartRate, summarise } from '../src/keep/clone.js';

const TRACK_B64 = Buffer.from('A'.repeat(2048)).toString('base64');

function recordModel() {
  return {
    id: 'uid_1_rn',
    startTime: 1_795_500_000_000,
    endTime: 1_795_500_749_000,
    duration: 749,
    distance: 2081.54,
    calorie: 162,
    averagePace: 359,
    averageSpeed: 2.78,
    totalSteps: 2148,
    averageStepFrequency: 172,
    region: { latitude: 29.95753, longitude: 113.9613, country: '中国' },
    geoPoints: TRACK_B64,
    crossKmPoints: [{ kmNO: 1, kmPace: 360 }],
    heartRate: { averageHeartRate: 160, maxHeartRate: 175, heartRates: 'x' },
    flags: [],
    status: 20,
    feel: -1,
    dataType: 'outdoorRunning',
  };
}

test('clone payload keeps the track and stamps Keep App as the source', () => {
  const draft = buildClonePayload(recordModel(), 0);
  assert.equal(draft.trainingType, 'running');
  assert.equal(draft.geoPoints, TRACK_B64);
  assert.deepEqual(draft.vendor, { source: 'keep', genre: 'App', deviceModel: 'Keep' });
  assert.equal(draft.status, 20);
  assert.equal(draft.constantVersion, '130.41');
  assert.equal(draft.timezone, 'Asia/Shanghai');
  assert.equal(draft.startTime, 1_795_500_000_000);
  assert.equal(draft.duration, 749);
});

test('shiftSec moves start and end together', () => {
  const draft = buildClonePayload(recordModel(), 160_380);
  assert.equal(draft.startTime, 1_795_660_380_000);
  assert.equal(draft.endTime, 1_795_661_129_000);
});

test('fields override geometry and recompute pace, speed and steps', () => {
  const draft = applyFields(buildClonePayload(recordModel(), 0), {
    duration: 1000,
    distanceKm: 3,
    cadence: 182,
    calorie: 240,
    feel: 7,
    laps: 3,
  });
  assert.equal(draft.duration, 1000);
  assert.equal(draft.distance, 3000);
  assert.equal(draft.averagePace, 333);
  assert.equal(draft.averageSpeed, 10.8);
  assert.equal(draft.totalSteps, 3033);
  assert.equal(draft.averageStepFrequency, 182);
  assert.equal(draft.calorie, 240);
  assert.equal(draft.feel, 7);
  assert.equal(draft.crossKmPoints.length, 3);
  // The track must survive untouched: it is the only thing that draws the map.
  assert.equal(draft.geoPoints, TRACK_B64);
});

test('heart rate curve is a gzip of the JSON sample array', () => {
  const draft = applyFields(buildClonePayload(recordModel(), 0), { duration: 900, hrAvg: 155, hrMax: 178 });
  const samples = JSON.parse(gunzipSync(Buffer.from(draft.heartRate.heartRates, 'base64')).toString('utf8'));
  assert.ok(Array.isArray(samples) && samples.length > 10);
  const values = samples.map((s) => s.beatsPerMinute);
  assert.equal(Math.max(...values), 178);
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  assert.ok(Math.abs(avg - 155) < 3, `average was ${avg}`);
  assert.equal(draft.heartRate.maxHeartRate, 178);
});

test('asking for more laps than kilometres splits the distance evenly', () => {
  const draft = applyFields(buildClonePayload(recordModel(), 0), { duration: 600, distanceKm: 2, laps: 5 });
  assert.equal(draft.crossKmPoints.length, 5);
  assert.equal(draft.crossKmPoints.at(-1).totalDistance, 2000);
  assert.equal(draft.crossKmPoints.at(-1).totalDuration, 600);
  assert.equal(draft.geoPoints, TRACK_B64);
});

test('summary is a single human-readable line', () => {
  const summary = summarise(applyFields(buildClonePayload(recordModel(), 0), { duration: 900, distanceKm: 3 }));
  assert.match(summary.line, /3\.00 公里/);
  assert.match(summary.line, /带轨迹/);
  assert.equal(summary.geoLen, TRACK_B64.length);
});

test('synthHeartRate peaks at the requested maximum', () => {
  const result = synthHeartRate(150, 180, 600);
  const values = JSON.parse(gunzipSync(Buffer.from(result.heartRates, 'base64')).toString('utf8')).map(
    (s) => s.beatsPerMinute,
  );
  assert.equal(Math.max(...values), 180);
  assert.equal(result.maxHeartRate, 180);
  assert.ok(Math.min(...values) >= 40);
  assert.ok(Math.abs(result.averageHeartRate - 150) < 12, `average was ${result.averageHeartRate}`);
});

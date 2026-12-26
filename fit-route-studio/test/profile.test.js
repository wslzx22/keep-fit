import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../src/core/simulate.js';
import { buildFit } from '../src/core/build.js';
import { decodeFit, messagesOf } from '../src/fit/decoder.js';
import { applyFields, buildClonePayload } from '../src/keep/clone.js';
import { profilePreview } from '../src/keep/profile.js';

const route = [{ lat: 30.48, lng: 114.3 }, { lat: 30.481, lng: 114.3 }];
const profile = { hr: [[0, 90], [73, 171], [600, 111]], alt: [[0, -5], [129, 40], [600, 0]] };
const activity = { route, startTime: 1750000000, seed: 3, duration: 600, loopCount: 2, profile, trainingLoad: 123.5, feel: 21 };

test('FIT keeps exact knots between GPS samples, timestamps, session and lap totals', () => {
  const decoded = decodeFit(buildFit(simulate(activity)));
  const records = messagesOf(decoded, 20).map(m => m.values);
  const session = messagesOf(decoded, 18)[0].values;
  const laps = messagesOf(decoded, 19).map(m => m.values);
  const sampleAt = seconds => records.find(r => r[253] === session[2] + seconds);
  for (const [t, expected] of profile.hr) assert.equal(sampleAt(t)[3], expected);
  for (const [t, expected] of profile.alt) assert.equal(sampleAt(t)[2] / 5 - 500, expected);
  assert.equal(session[253] - session[2], 600);
  assert.equal(session[8], 600000);
  assert.equal(session[17], 171);
  assert.equal(session[22], 45);
  assert.equal(session[23], 40);
  assert.equal(session[168] / 65536, 123.5);
  assert.equal(session[193], 70);
  assert.equal(laps[0][8] + laps[1][8], session[8]);
  assert.equal(Math.max(...laps.map(l => l[16])), 171);
  assert.equal(laps[0][21] + laps[1][21], 45);
});

test('all 30 Keep feel levels round-trip through RPE, including a zero load', () => {
  for (let feel = 1; feel <= 30; feel++) {
    const decoded = decodeFit(buildFit(simulate({ ...activity, feel, trainingLoad: 0 })));
    const session = messagesOf(decoded, 18)[0].values;
    assert.equal(Math.round(session[193] * 0.3), feel);
    assert.equal(session[168], 0);
  }
});

test('missing load and feel use FIT invalid values, not explicit zero', () => {
  const decoded = decodeFit(buildFit(simulate({ route })));
  const session = messagesOf(decoded, 18)[0].values;
  assert.equal(session[168], 0x7fffffff);
  assert.equal(session[193], 0xff);
});

test('invalid nodes, missing endpoints and out-of-range metrics are rejected', () => {
  for (const hr of [[[0, 82], [12, 100], [12, 105], [600, 110]], [[0, 90], [600, 255]], [[0, 100], [599, 90]]]) {
    assert.throws(() => simulate({ ...activity, profile: { hr } }), /心率/);
  }
  assert.throws(() => simulate({ ...activity, profile: { alt: [[0, -501], [600, 10]] } }), /海拔/);
  assert.throws(() => simulate({ ...activity, trainingLoad: -1 }), /负载/);
  assert.throws(() => simulate({ ...activity, feel: 31 }), /感受/);
});

const original = {
  startTime: 1750000000000, duration: 600, distance: 2050, geoPoints: 'track', feel: 13,
  heartRate: { heartRates: 'unrecognised', wearableDevices: ['watch'] },
  altitudePoints: [{ timeAxis: 0, altitude: -2 }, { timeAxis: 600, altitude: 42 }],
  crossKmPoints: [{ kmNO: 1, totalDuration: 300, altitude: 20 }, { kmNO: 2, totalDuration: 600, altitude: 42 }],
  exerciseLoad: 83,
};

test('time shift keeps source metrics, opaque samples and split metadata intact', () => {
  const draft = applyFields(buildClonePayload(original), { startTime: original.startTime + 100000 });
  for (const key of ['heartRate', 'altitudePoints', 'exerciseLoad', 'feel', 'crossKmPoints', 'geoPoints']) {
    assert.deepEqual(draft[key], original[key]);
  }
  assert.equal(profilePreview(draft).trainingLoad, 83);
});

test('custom channel overrides scalar HR, preserves track and rescales with duration', () => {
  const draft = applyFields(buildClonePayload(original), { profile, hrAvg: 120, trainingLoad: 0, feel: 30, laps: 3 });
  assert.equal(draft.trainingLoad, 0);
  assert.equal(draft.exerciseLoad, undefined);
  assert.equal(draft.feel, 30);
  assert.equal(draft.heartRate.maxHeartRate, 171);
  assert.equal(draft.geoPoints, original.geoPoints);
  assert.equal(draft.totalAscent, 45);
  assert.equal(draft.totalDescent, 40);
  assert.equal(draft.crossKmPoints.at(-1).altitude, 0);
  assert.equal(draft.crossKmPoints.at(-1).timestamp, 600000);
  assert.equal(draft.crossKmPoints.at(-1).totalDistance, 2050);
  const scaled = applyFields(draft, { duration: 900 });
  const preview = profilePreview(scaled);
  assert.deepEqual(preview.hr.at(-1), [900, 111]);
  assert.deepEqual(preview.alt.at(-1), [900, 0]);
  assert.equal(scaled.altitudePoints.find(p => p.timeAxis === 193.5).altitude, 40);
  assert.deepEqual(scaled.heartRate.wearableDevices, ['watch']);
});

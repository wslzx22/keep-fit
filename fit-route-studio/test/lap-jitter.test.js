// Per-lap track offset: off / auto / manual, plus the per-lap switch.

import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../src/core/simulate.js';

// ~220 m square in Wuhan; big enough for the "route is too short" guard.
const ROUTE = [
  { lat: 30.483, lng: 114.305 },
  { lat: 30.483, lng: 114.307 },
  { lat: 30.485, lng: 114.307 },
  { lat: 30.485, lng: 114.305 },
];

const options = (extra) => ({
  route: ROUTE,
  mode: 'run',
  hrRest: 60,
  hrMax: 180,
  weight: 70,
  loopCount: 3,
  startTime: '2026-12-01T07:30:00+08:00',
  seed: 7,
  ...extra,
});

test('jitter off keeps every lap on exactly the same line', () => {
  const { records, meta } = simulate(options({ jitterMode: 'off', jitterMeters: 8 }));
  assert.equal(meta.jitterMode, 'off');
  for (const plan of meta.lapPlan) assert.equal(plan.metres, 0);
  const perLap = records.filter((r) => r.lapIndex === 0).map((r) => `${r.lat.toFixed(6)},${r.lng.toFixed(6)}`);
  for (let lap = 1; lap < 3; lap += 1) {
    const other = records.filter((r) => r.lapIndex === lap).map((r) => `${r.lat.toFixed(6)},${r.lng.toFixed(6)}`);
    // Lap 1+ skips the duplicated first point, so compare the overlap.
    assert.deepEqual(other, perLap.slice(1));
  }
});

test('manual mode shifts every lap after the first by exactly N metres', () => {
  const { meta } = simulate(options({ jitterMode: 'manual', jitterMeters: 12 }));
  assert.equal(meta.jitterMode, 'manual');
  assert.equal(meta.lapPlan[0].metres, 0);
  assert.equal(meta.lapPlan[1].metres, 12);
  assert.equal(meta.lapPlan[2].metres, 12);
});

test('auto mode keeps each lap inside 0..N metres', () => {
  const { meta } = simulate(options({ jitterMode: 'auto', jitterMeters: 10 }));
  assert.equal(meta.jitterMode, 'auto');
  assert.equal(meta.lapPlan[0].metres, 0);
  for (const plan of meta.lapPlan.slice(1)) {
    assert.ok(plan.metres >= 0 && plan.metres <= 10, `lap ${plan.lap} was ${plan.metres} m`);
  }
});

test('a per-lap switch turns the offset off for that lap only', () => {
  // lapOffsets is indexed by lap: [lap 1, lap 2, lap 3]; lap 1 never moves.
  const { meta } = simulate(options({ jitterMode: 'manual', jitterMeters: 15, lapOffsets: [false, true, false] }));
  assert.equal(meta.lapPlan[1].metres, 15, 'lap 2 uses the manual offset');
  assert.equal(meta.lapPlan[2].metres, 0, 'lap 3 was switched off');
  assert.equal(meta.lapPlan[0].metres, 0, 'lap 1 always tracks the drawn line');
});

test('a per-lap number pins that lap to an exact distance', () => {
  const { meta } = simulate(options({ jitterMode: 'manual', jitterMeters: 20, lapOffsets: [false, 4, 9] }));
  assert.equal(meta.lapPlan[1].metres, 4);
  assert.equal(meta.lapPlan[2].metres, 9);
});

test('auto mode is reproducible for a given seed', () => {
  const a = simulate(options({ jitterMode: 'auto', jitterMeters: 10, seed: 99 })).meta.lapPlan;
  const b = simulate(options({ jitterMode: 'auto', jitterMeters: 10, seed: 99 })).meta.lapPlan;
  assert.deepEqual(a, b);
});

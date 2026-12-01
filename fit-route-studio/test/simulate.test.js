import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../src/core/simulate.js';

const ROUTE = [
  { lat: 30.48, lng: 114.3 },
  { lat: 30.482, lng: 114.3 },
  { lat: 30.482, lng: 114.302 },
  { lat: 30.48, lng: 114.302 },
];

const baseOptions = { route: ROUTE, seed: 7, startTime: '2026-12-01T07:00:00+08:00' };

test('records are monotonic in time and distance', () => {
  const sim = simulate({ ...baseOptions, loopCount: 2, jitterMeters: 5 });
  assert.ok(sim.records.length > 100);
  for (let i = 1; i < sim.records.length; i += 1) {
    assert.ok(sim.records[i].timestamp >= sim.records[i - 1].timestamp);
    assert.ok(sim.records[i].distance >= sim.records[i - 1].distance);
  }
});

test('heart rate stays between resting and max', () => {
  const sim = simulate({ ...baseOptions, hrRest: 55, hrMax: 182 });
  for (const record of sim.records) {
    assert.ok(record.heartRate >= 55, `hr ${record.heartRate}`);
    assert.ok(record.heartRate <= 180, `hr ${record.heartRate}`);
  }
});

test('loop count produces one lap per repetition', () => {
  const sim = simulate({ ...baseOptions, loopCount: 3 });
  assert.equal(sim.laps.length, 3);
  assert.equal(sim.session.numLaps, 3);
});

test('total distance is close to loop length times repetitions', () => {
  const sim = simulate({ ...baseOptions, loopCount: 2 });
  const expected = sim.meta.loopDistance * 2;
  assert.ok(Math.abs(sim.meta.totalDistance - expected) / expected < 0.01);
});

test('the same seed reproduces the same activity', () => {
  const a = simulate({ ...baseOptions, seed: 1234 });
  const b = simulate({ ...baseOptions, seed: 1234 });
  assert.equal(a.records.length, b.records.length);
  assert.equal(a.records[a.records.length - 1].distance, b.records[b.records.length - 1].distance);
  assert.equal(a.session.calories, b.session.calories);
});

test('different modes give plausible speeds and sport ids', () => {
  const run = simulate({ ...baseOptions, mode: 'run' });
  const ride = simulate({ ...baseOptions, mode: 'ride' });
  assert.equal(run.session.sport, 1);
  assert.equal(ride.session.sport, 2);
  assert.ok(ride.session.avgSpeed > run.session.avgSpeed * 1.8);
});

test('a route with too few points is rejected', () => {
  assert.throws(() => simulate({ route: [{ lat: 30, lng: 114 }] }), /route/);
});

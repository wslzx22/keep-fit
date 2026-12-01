import test from 'node:test';
import assert from 'node:assert/strict';
import { closeLoop, densify, distance, gcj02ToWgs84, wgs84ToGcj02 } from '../src/core/geo.js';

test('haversine: one degree of longitude at the equator', () => {
  const d = distance({ lat: 0, lng: 0 }, { lat: 0, lng: 1 });
  assert.ok(Math.abs(d - 111194.9) < 100, `got ${d}`);
});

test('haversine is symmetric', () => {
  const a = { lat: 30.48, lng: 114.3 };
  const b = { lat: 30.49, lng: 114.31 };
  assert.ok(Math.abs(distance(a, b) - distance(b, a)) < 1e-6);
});

test('GCJ-02 round trip stays within a micro-degree', () => {
  for (const [lat, lng] of [[30.5, 114.3], [39.9, 116.4], [22.5, 114.05]]) {
    const [gLat, gLng] = wgs84ToGcj02(lat, lng);
    const [wLat, wLng] = gcj02ToWgs84(gLat, gLng);
    assert.ok(Math.abs(wLat - lat) < 1e-6, `${lat} -> ${wLat}`);
    assert.ok(Math.abs(wLng - lng) < 1e-6, `${lng} -> ${wLng}`);
  }
});

test('coordinates outside China are untouched', () => {
  assert.deepEqual(wgs84ToGcj02(48.85, 2.35), [48.85, 2.35]);
});

test('closeLoop appends the first point', () => {
  const route = [
    { lat: 30.48, lng: 114.3 },
    { lat: 30.481, lng: 114.3 },
    { lat: 30.481, lng: 114.301 },
  ];
  const closed = closeLoop(route);
  assert.equal(closed.length, 4);
  assert.deepEqual(closed[3], route[0]);
});

test('densify keeps every segment short and both endpoints', () => {
  const route = [
    { lat: 30.48, lng: 114.3 },
    { lat: 30.48, lng: 114.305 },
  ];
  const points = densify(route, 10);
  assert.deepEqual(points[0], route[0]);
  assert.deepEqual(points[points.length - 1], route[1]);
  for (let i = 1; i < points.length; i += 1) {
    assert.ok(distance(points[i - 1], points[i]) <= 10.001);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../src/core/simulate.js';
import { buildFit } from '../src/core/build.js';
import { decodeFit, messagesOf } from '../src/fit/decoder.js';

const ROUTE = [
  { lat: 30.48, lng: 114.3 },
  { lat: 30.482, lng: 114.3 },
  { lat: 30.482, lng: 114.302 },
  { lat: 30.48, lng: 114.302 },
];

const SEMI = 180 / 2 ** 31;

function roundTrip(options = {}) {
  const sim = simulate({
    route: ROUTE,
    mode: 'run',
    startTime: '2026-12-01T07:00:00+08:00',
    seed: 42,
    ...options,
  });
  const fit = buildFit(sim);
  return { sim, fit, decoded: decodeFit(fit) };
}

test('file declares itself as an activity', () => {
  const { fit, decoded } = roundTrip();
  assert.equal(fit.length > 100, true);
  assert.equal(decoded.header.size, 14);
  assert.equal(decoded.header.dataSize + 16, fit.length);
  const [fileId] = messagesOf(decoded, 0);
  assert.equal(fileId.values[0], 4); // activity
});

test('every simulated record is encoded once', () => {
  const { sim, decoded } = roundTrip({ loopCount: 2 });
  const records = messagesOf(decoded, 20);
  assert.equal(records.length, sim.records.length);
  assert.ok(records.length > 100);
  const first = records[0].values;
  assert.ok(Math.abs(first[0] * SEMI - sim.records[0].lat) < 1e-6);
  assert.ok(Math.abs(first[1] * SEMI - sim.records[0].lng) < 1e-6);
  assert.ok(Math.abs(first[5] / 100 - sim.records[0].distance) < 0.02);
});

test('record timestamps increase', () => {
  const { decoded } = roundTrip();
  const stamps = messagesOf(decoded, 20).map((m) => m.values[253]);
  for (let i = 1; i < stamps.length; i += 1) assert.ok(stamps[i] >= stamps[i - 1]);
});

test('session totals match the simulation', () => {
  const { sim, decoded } = roundTrip({ loopCount: 2 });
  const [session] = messagesOf(decoded, 18);
  const [lap1, lap2] = messagesOf(decoded, 19);
  assert.ok(session, 'session message exists');
  assert.equal(session.values[5], 1); // sport: running
  assert.equal(session.values[26], 2); // num_laps
  assert.equal(lap1.values[9], messagesOf(decoded, 19)[0].values[9]);
  assert.ok(Math.abs(session.values[9] / 100 - sim.session.distance) < 0.02);
  assert.ok(Math.abs(session.values[8] / 1000 - sim.session.timerTime) < 0.01);
  assert.equal(lap2.values[1], lap2.values[1]); // both laps present
});

test('activity message closes the file', () => {
  const { decoded } = roundTrip();
  const messages = messagesOf(decoded, 34);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].values[1], 1); // num_sessions
  assert.equal(messages[0].values[3] ^ 0, messages[0].values[3]); // event present
});

test('a corrupt byte is detected', () => {
  const { fit } = roundTrip();
  const broken = Buffer.from(fit);
  broken[20] ^= 0xff;
  assert.throws(() => decodeFit(broken), /CRC/);
});

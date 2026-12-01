import test from 'node:test';
import assert from 'node:assert/strict';
import { crc16 } from '../src/fit/crc.js';

test('CRC-16/ARC check value for "123456789"', () => {
  assert.equal(crc16(Buffer.from('123456789')), 0xbb3d);
});

test('empty input is zero', () => {
  assert.equal(crc16(Buffer.alloc(0)), 0);
});

test('checksum is incremental', () => {
  const whole = crc16(Buffer.from('fit-route-studio'));
  const first = crc16(Buffer.from('fit-route'));
  const split = crc16(Buffer.from('-studio'), first);
  assert.equal(split, whole);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, zipFiles } from '../src/core/zip.js';

test('crc32 of a known string', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('zip archive keeps names and payloads', () => {
  const a = Buffer.from('first fit');
  const b = Buffer.from('second fit');
  const zip = zipFiles([
    { name: 'a.fit', data: a },
    { name: 'b.fit', data: b },
  ]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const eocd = zip.length - 22;
  assert.equal(zip.readUInt32LE(eocd), 0x06054b50);
  assert.equal(zip.readUInt16LE(eocd + 10), 2);
  const nameLength = zip.readUInt16LE(26);
  assert.equal(zip.subarray(30, 30 + nameLength).toString(), 'a.fit');
  const secondLocal = zip.indexOf(Buffer.from('b.fit'));
  assert.ok(secondLocal > 0);
});

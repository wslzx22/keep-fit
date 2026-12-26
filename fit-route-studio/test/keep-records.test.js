import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanToken } from '../src/keep/accounts.js';
import { listRecords, recordDetail } from '../src/keep/records.js';
import { request } from '../src/keep/api.js';

const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

test('selecting an account only needs one read, handles grouped and flat records', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_, options) => {
    assert.equal(options.headers.Authorization, 'Bearer example');
    return json({ ok: true, data: { records: [
      { logs: [{ stats: { id: 'one', startTime: 1 } }, { logId: 'two', startTime: 4 }] },
      { stats: { id: 'one', startTime: 1 } },
      { id: 'other', startTime: 3 },
    ] } });
  });
  const rows = await listRecords(cleanToken(' Authorization: bEaReR example '));
  assert.deepEqual(rows.map(r => r.id), ['two', 'other', 'one']);
  assert.equal(rows[0].hasTrack, null);
  assert.equal(fetch.mock.callCount(), 1);
});

test('a transient read error retries once, write failures never retry', async t => {
  let reads = 0;
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    if (options.method === 'POST') { writes++; throw new Error('timeout'); }
    if (++reads === 1) return json({}, 503);
    return json({ data: { logs: [] } });
  });
  assert.deepEqual(await listRecords('example'), []);
  assert.equal(reads, 2);
  await assert.rejects(request('/pd/v5/sportlog', { token: 'example', method: 'POST' }), /核对记录/);
  assert.equal(writes, 1);
});

test('invalid data, account expiry and mismatched details never become empty lists', async t => {
  const responses = [
    json({ ok: false, errorCode: '100010' }),
    json({ data: { records: [{ invalid: true }] } }),
    json({ data: { id: 'other', duration: 82, startTime: 1750000000 } }),
    json({}, 429),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await assert.rejects(listRecords('example'), /失效/);
  await assert.rejects(listRecords('example'), /记录 ID/);
  await assert.rejects(recordDetail('example', 'record'), /不匹配/);
  await assert.rejects(listRecords('example'), /频繁/);
  assert.equal(responses.length, 0);
});

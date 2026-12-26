// Exercise only the account/list UI with a fake DOM, storage and local endpoints.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const script = readFileSync(join(__dirname, '..', 'records.js'), 'utf8');

class Element {
  constructor() {
    this.value = '';
    this.children = [];
    this.classList = { add() {} };
  }
  addEventListener(event, handler) { this['on' + event] = handler; }
  append(...children) { this.children.push(...children); }
  add(child) { this.append(child); }
  replaceChildren(...children) { this.children = children; this.textContent = ''; }
}

async function setup() {
  const elements = {};
  const el = id => (elements[id] ??= new Element());
  el('token').value = 'from-file';
  const stored = new Map([['keep_token', 'account-b']]);
  const requests = [];
  const clones = [];
  const accounts = [{ name: 'A', token: 'account-a' }, { name: 'B', token: 'account-b' }];
  const ctx = {
    document: { getElementById: el, createElement: () => new Element() },
    localStorage: {
      getItem: key => stored.get(key),
      setItem: (key, value) => stored.set(key, value),
      removeItem: key => stored.delete(key),
    },
    Option: class {},
    fetch: async () => ({ json: async () => ({ ok: true, accounts }) }),
    api: (path, params) => new Promise(resolve => requests.push({ path, params, resolve })),
    cloneRead: () => clones.push([ctx.getToken(), el('c_logId').value]),
    setFormDate() {}, log() {}, toast() {},
  };
  ctx.window = ctx;
  vm.runInNewContext(script, ctx);
  await ctx.loadAccounts();
  return { ctx, el, stored, requests, clones };
}

test('a slow response for the previous account cannot replace the selected list or draft', async () => {
  const { ctx, el, stored, requests, clones } = await setup();
  assert.equal(el('accSel').value, '1');
  const first = ctx.loadRecordsList();
  ctx.pickAccount('0');
  const second = ctx.loadRecordsList();
  const verification = ctx.verify();
  assert.deepEqual(requests.map(r => r.params.token), ['account-b', 'account-a']);
  assert.equal(stored.get('keep_token'), 'account-a');
  requests[1].resolve({ ok: true, records: [{ id: 'A1' }] });
  await Promise.all([second, verification]);
  requests[0].resolve({ ok: true, records: [{ id: 'B1' }] });
  await first;
  assert.equal(ctx.LAST_RECORDS[0].id, 'A1');
  assert.equal(requests.length, 2); // No speculative per-record requests.
  el('c_list').children[0].children[0].onclick();
  assert.deepEqual(clones, [['account-a', 'A1']]);
  ctx.LAST_DRAFT = { id: 'A1' };
  const rev = ctx.recordRevision();
  ctx.pickAccount('1');
  assert.notEqual(ctx.recordRevision(), rev);
  assert.equal(ctx.LAST_DRAFT, null);
  assert.equal(el('c_logId').value, '');
  assert.equal(ctx.LAST_RECORDS.length, 0);
});

test('manual token and record changes invalidate pending requests and respect remember setting', async () => {
  const { ctx, el, stored, requests } = await setup();
  const pending = ctx.fetchToken();
  el('remember').checked = false;
  el('remember').onchange();
  el('token').value = 'Authorization: bearer new-account';
  el('token').oninput();
  requests[0].resolve({ ok: true, token: 'old-account' });
  await pending;
  assert.equal(ctx.getToken(), 'new-account');
  assert.equal(el('accSel').value, '');
  assert.equal(stored.has('keep_token'), false);
  const rev = ctx.recordRevision();
  el('c_logId').value = 'new-record';
  el('c_logId').oninput();
  assert.notEqual(ctx.recordRevision(), rev);
  assert.equal(el('c_logId').value, 'new-record');
});

test('a manually entered ID takes precedence over a pending list for the same account', async () => {
  const { ctx, el, requests } = await setup();
  const list = ctx.loadRecordsList();
  const verify = ctx.verify();
  el('c_logId').value = 'typed-id';
  el('c_logId').oninput();
  requests[0].resolve({ ok: true, records: [{ id: 'older' }] });
  await Promise.all([list, verify]);
  assert.equal(el('c_logId').value, 'typed-id');
  assert.equal(el('c_list').children.length, 0);
  assert.match(el('tokenState').textContent, /验证通过/);
});

test('checking a track is explicit, bounded and allows retry after an error', async () => {
  const { ctx, el, requests } = await setup();
  const pending = ctx.loadRecordsList();
  requests[0].resolve({ ok: true, records: [{ id: 'a' }, { id: 'b' }] });
  await pending;
  const [a, b] = el('c_list').children.map(item => item.children[1]);
  const first = a.onclick();
  await b.onclick();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].path, '/api/record');
  assert.equal(requests[1].params.logId, 'a');
  requests[1].resolve({ error: 'rate limited' });
  await first;
  assert.equal(a.disabled, false);
  const retry = a.onclick();
  requests[2].resolve({ ok: true, hasMap: true });
  await retry;
  assert.equal(ctx.LAST_RECORDS[0].hasMap, true);
});

// Keep synchronization panel: accounts, record cloning, phone import.
// Everything here talks to this project's own /api/keep/* endpoints.

const $ = (id) => document.getElementById(id);

const state = {
  token: '',
  records: [],
  selected: null,
  accounts: [],
  accountVersion: 0,
  selectionVersion: 0,
  baseline: {},
  busy: false,
};

async function api(path, body) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error('本地服务异常（HTTP ' + response.status + '）');
  const json = await response.json();
  if (json.error) throw new Error(json.error);
  return json;
}

const say = (message, kind = '') => {
  const el = $('kWriteMsg');
  if (!el) return;
  el.textContent = message || '';
  el.dataset.kind = kind;
};

const pad2 = (n) => String(n).padStart(2, '0');

function setDateTime(ms) {
  const d = new Date(ms);
  $('kDate').value = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  $('kTime').value = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formMs() {
  const date = $('kDate').value;
  const time = $('kTime').value || '00:00:00';
  if (!date) return null;
  const parsed = new Date(`${date}T${time.length === 5 ? `${time}:00` : time}`);
  return Number.isFinite(parsed.getTime()) ? parsed.getTime() : null;
}

function shift(seconds) {
  const ms = formMs();
  if (ms == null) return;
  setDateTime(ms + seconds * 1000);
}

let profile;
const clean = value => String(value || '').trim().replace(/^Authorization\s*:\s*/i, '').replace(/^Bearer\s+/i, '');

function resetSelection() {
  state.selectionVersion++;
  state.selected = null;
  state.baseline = {};
  $('kDraft').value = '';
  for (const id of ['kDate', 'kTime', 'kDur', 'kKm', 'kKcal', 'kCad', 'kHrAvg', 'kHrMax', 'kFeel', 'kLoad', 'kLaps']) $(id).value = '';
  profile.load({});
  say('');
}

function setToken(token, note, typing = false) {
  const value = clean(token);
  if (state.token !== value) {
    state.token = value;
    state.accountVersion++;
    state.records = [];
    $('kRecordList').replaceChildren();
    $('kImportMsg').textContent = '';
    resetSelection();
  }
  if (!typing) $('kToken').value = state.token;
  $('kTokenMsg').textContent = note || '';
  const index = state.accounts.findIndex(account => clean(account.token) === value);
  $('kAccount').value = index < 0 ? '' : String(index);
}

let accountRequest = 0;
async function loadAccounts(initial = false) {
  const version = state.accountVersion;
  const request = ++accountRequest;
  try {
    const data = await api('/api/keep/accounts');
    if (request !== accountRequest) return;
    state.accounts = data.accounts || [];
    const select = $('kAccount');
    select.replaceChildren(new Option('— 已存账号 —', ''));
    state.accounts.forEach((account, index) => select.add(new Option(account.name, index)));
    if (initial && version === state.accountVersion && !state.token && data.savedToken) {
      setToken(data.savedToken, '已从本机文件载入 token');
    } else {
      setToken(state.token, $('kTokenMsg').textContent, true);
    }
  } catch (error) {
    if (version === state.accountVersion) $('kTokenMsg').textContent = `读账号失败：${error.message}`;
  }
}

async function saveAccount() {
  const version = state.accountVersion;
  try {
    const data = await api('/api/keep/accounts', { token: state.token, name: $('kAccName').value.trim() });
    if (version === state.accountVersion) $('kTokenMsg').textContent = `已保存为「${data.name}」`;
    await loadAccounts();
  } catch (error) {
    if (version === state.accountVersion) $('kTokenMsg').textContent = error.message;
  }
}

async function deleteAccount() {
  const index = $('kAccount').value;
  if (index === '') return;
  const version = state.accountVersion;
  try {
    await api('/api/keep/accounts/delete', { index: Number(index), token: state.token });
    if (version === state.accountVersion) setToken('', '已删除该账号');
    await loadAccounts();
  } catch (error) {
    if (version === state.accountVersion) $('kTokenMsg').textContent = error.message;
  }
}

async function verify() {
  const version = state.accountVersion;
  $('kTokenMsg').textContent = '验证中…';
  try {
    const data = await api('/api/keep/token/verify', { token: state.token });
    if (version !== state.accountVersion) return;
    $('kTokenMsg').textContent = data.ok ? `token 可用（${data.name || '已登录'}）` : data.message;
  } catch (error) {
    if (version === state.accountVersion) $('kTokenMsg').textContent = error.message;
  }
}

async function fetchToken() {
  const version = state.accountVersion;
  $('kFetch').disabled = true;
  $('kTokenMsg').textContent = '正在从模拟器读取…';
  try {
    const data = await api('/api/keep/token/fetch', {});
    if (version !== state.accountVersion) return;
    setToken(data.token, data.info?.ok ? `已获取 ${data.info.name} 的 token` : `验证失败：${data.info?.message}`);
  } catch (error) {
    if (version === state.accountVersion) $('kTokenMsg').textContent = error.message;
  } finally {
    $('kFetch').disabled = false;
  }
}

function recordTitle(record) {
  const km = ((Number(record.distance) || 0) / 1000).toFixed(2);
  const when = record.startTime ? new Date(Number(record.startTime)).toLocaleString('zh-CN', { hour12: false }) : '时间未知';
  const tag = record.hasTrack == null ? '查看详情' : record.hasTrack ? '有轨迹' : '无轨迹';
  return `${when} · ${km} km · ${tag}`;
}

async function pullRecords() {
  if (!state.token) { $('kTokenMsg').textContent = '请先选择账号或输入 token。'; return; }
  resetSelection();
  const version = state.selectionVersion;
  const list = $('kRecordList');
  list.textContent = '读取中…';
  try {
    const data = await api('/api/keep/records', { token: state.token });
    if (version !== state.selectionVersion) return;
    state.records = data.records || [];
    list.replaceChildren();
    if (!state.records.length) list.textContent = '这个账号还没有跑步记录';
    for (const record of state.records) {
      const button = document.createElement('button');
      button.className = 'rec';
      button.type = 'button';
      button.textContent = recordTitle(record);
      button.onclick = () => pickRecord(record, button);
      list.append(button);
    }
  } catch (error) {
    if (version === state.selectionVersion) list.textContent = error.message;
  }
}

async function pickRecord(record, button) {
  resetSelection();
  const version = state.selectionVersion;
  $('kRecordList').querySelectorAll('.rec').forEach(el => {
    el.classList.toggle('on', el === button);
    el.textContent = el.dataset.title || el.textContent;
  });
  button.dataset.title = recordTitle(record);
  button.textContent = '正在读取原记录…';
  try {
    const data = await api('/api/keep/clone', { token: state.token, logId: record.id, write: false });
    if (version !== state.selectionVersion) return;
    const { draft } = data;
    record.hasTrack = Boolean(draft.geoPoints);
    button.textContent = button.dataset.title = recordTitle(record);
    state.selected = record;
    setDateTime(draft.startTime);
    $('kDur').value = draft.duration;
    $('kKm').value = draft.distance / 1000;
    $('kKcal').value = draft.calorie ?? '';
    $('kCad').value = draft.averageStepFrequency || '';
    $('kHrAvg').value = draft.heartRate?.averageHeartRate || '';
    $('kHrMax').value = draft.heartRate?.maxHeartRate || '';
    $('kFeel').value = draft.feel > 0 ? draft.feel : '';
    $('kLoad').value = data.profile?.trainingLoad ?? '';
    profile.load(data.profile || {});
    state.baseline = formValues();
    $('kDraft').value = JSON.stringify(draft, null, 2);
    say(record.hasTrack ? '已载入源记录。' : '源记录无轨迹，克隆后也没有地图。', record.hasTrack ? 'ok' : 'warn');
  } catch (error) {
    if (version === state.selectionVersion) {
      button.textContent = '读取失败，点击重试';
      say(error.message, 'err');
    }
  }
}

function formValues() {
  const number = id => $(id).value === '' ? null : Number($(id).value);
  return {
    startTime: formMs(), duration: number('kDur'), distanceKm: number('kKm'),
    calorie: number('kKcal'), cadence: number('kCad'), hrAvg: number('kHrAvg'),
    hrMax: number('kHrMax'), laps: number('kLaps'), feel: number('kFeel'), trainingLoad: number('kLoad'),
  };
}

async function clone(write) {
  if (state.busy) return;
  if (!state.selected) {
    say('先拉取并选择一条记录。', 'warn');
    return;
  }
  const version = state.selectionVersion;
  state.busy = true;
  $('kWrite').disabled = $('kPreview').disabled = true;
  say(write ? '写入中…' : '生成中…');
  try {
    // A populated average is only a label until the user edits it. Sending
    // it unconditionally would replace the original samples on every clone.
    const fields = Object.fromEntries(Object.entries(formValues()).filter(([key, value]) => value != null && value !== state.baseline[key]));
    fields.profile = profile.value();
    const data = await api('/api/keep/clone', { token: state.token, logId: state.selected.id, fields, write });
    if (version !== state.selectionVersion) return;
    $('kDraft').value = JSON.stringify(data.draft, null, 2);
    if (!write) {
      say(`已生成草稿 · ${data.summary.line}`, 'ok');
      return;
    }
    say(data.explain, data.existed ? 'warn' : data.ok ? 'ok' : 'err');
  } catch (error) {
    if (version === state.selectionVersion) say(error.message, 'err');
  } finally {
    state.busy = false;
    $('kWrite').disabled = $('kPreview').disabled = false;
  }
}

async function readFitInput() {
  const input = $('kFit');
  const file = input.files && input.files[0];
  if (!file) return null;
  const buffer = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < buffer.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, buffer.subarray(i, i + 0x8000));
  }
  return { name: file.name, base64: btoa(binary) };
}

async function prepareImport() {
  const version = state.accountVersion;
  $('kImportMsg').textContent = '正在推文件并打开选择器…';
  try {
    const fit = await readFitInput();
    if (version !== state.accountVersion) return;
    if (!fit) {
      $('kImportMsg').textContent = '请先选择一个 FIT 文件。';
      return;
    }
    const data = await api('/api/keep/import', { mode: 'prepare', name: fit.name, data: fit.base64, token: state.token });
    if (version !== state.accountVersion) return;
    $('kImportMsg').textContent = data.msg || (data.ok ? '已准备好' : '准备失败');
  } catch (error) {
    if (version === state.accountVersion) $('kImportMsg').textContent = `✗ ${error.message}`;
  }
}

async function finishImport() {
  const version = state.accountVersion;
  const startTime = formMs();
  if (!startTime) {
    $('kImportMsg').textContent = '先选好开始时间（和 FIT 里的一致），我用它去核对是否导入成功。';
    return;
  }
  $('kImportMsg').textContent = '等待 Keep 处理（最多 5 分钟）…';
  try {
    const data = await api('/api/keep/import', { mode: 'finish', token: state.token, startTime, timeout: 300000 });
    if (version !== state.accountVersion) return;
    $('kImportMsg').textContent = data.msg;
    if (data.ok) await pullRecords();
  } catch (error) {
    if (version === state.accountVersion) $('kImportMsg').textContent = `✗ ${error.message}`;
  }
}

export function initKeep() {
  if (!$('kToken')) return;
  setDateTime(Date.now() - 3600_000);

  profile = new window.ProfileEditor($('keepProfile'), {
    duration: () => Number($('kDur').value) || state.baseline.duration,
    onChange: () => { $('kDraft').value = ''; },
  });
  $('kDur').addEventListener('input', () => profile.refresh());
  for (const id of ['kDur', 'kDate', 'kTime', 'kKm', 'kKcal', 'kCad', 'kHrAvg', 'kHrMax', 'kFeel', 'kLoad', 'kLaps']) {
    $(id).addEventListener('input', () => { $('kDraft').value = ''; });
  }
  $('kToken').addEventListener('input', event => setToken(event.target.value, '', true));
  $('kAccount').addEventListener('change', event => {
    const index = event.target.value;
    const account = index !== '' && state.accounts[Number(index)];
    if (account) setToken(account.token, `已切到「${account.name}」`);
    else setToken('', '');
  });

  $('kFetch').addEventListener('click', fetchToken);
  $('kSaveAcc').addEventListener('click', saveAccount);
  $('kDelAcc').addEventListener('click', deleteAccount);
  $('kVerify').addEventListener('click', verify);
  $('kPull').addEventListener('click', pullRecords);
  $('kPreview').addEventListener('click', () => clone(false));
  $('kWrite').addEventListener('click', () => clone(true));
  $('kImportPrep').addEventListener('click', prepareImport);
  $('kImportDone').addEventListener('click', finishImport);

  document.querySelectorAll('[data-shift]').forEach((button) => {
    button.addEventListener('click', () => {
      const value = button.dataset.shift;
      $('kDraft').value = '';
      if (value === 'now') setDateTime(Date.now());
      else shift(Number(value));
    });
  });

  loadAccounts(true);
}

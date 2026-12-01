// Keep synchronization panel: accounts, record cloning, phone import.
// Everything here talks to this project's own /api/keep/* endpoints.

const $ = (id) => document.getElementById(id);

const state = {
  token: '',
  records: [],
  selected: null,
  lastFit: null,
  lastFitName: '',
};

async function api(path, body) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json().catch(() => ({}));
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

function setToken(token, note) {
  state.token = token || '';
  $('kToken').value = state.token;
  $('kTokenMsg').textContent = note || '';
}

async function loadAccounts() {
  try {
    const data = await api('/api/keep/accounts');
    const select = $('kAccount');
    select.innerHTML = '<option value="">— 已存账号 —</option>';
    (data.accounts || []).forEach((account, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = account.name;
      select.append(option);
    });
    if (data.savedToken) setToken(data.savedToken, '✓ 已从本机文件载入 token');
  } catch (error) {
    $('kTokenMsg').textContent = `读账号失败：${error.message}`;
  }
}

async function saveAccount() {
  try {
    const data = await api('/api/keep/accounts', { token: state.token, name: $('kAccName')?.value || '' });
    $('kTokenMsg').textContent = `✓ 已保存为「${data.account.name}」`;
    await loadAccounts();
  } catch (error) {
    $('kTokenMsg').textContent = `✗ ${error.message}`;
  }
}

async function deleteAccount() {
  const index = $('kAccount').value;
  if (index === '') return;
  try {
    await api('/api/keep/accounts/delete', { index: Number(index) });
    await loadAccounts();
    $('kTokenMsg').textContent = '已删除该账号';
  } catch (error) {
    $('kTokenMsg').textContent = `✗ ${error.message}`;
  }
}

async function verify() {
  $('kTokenMsg').textContent = '验证中…';
  try {
    const data = await api('/api/keep/token/verify', { token: state.token });
    $('kTokenMsg').textContent = data.ok ? `✓ token 可用（${data.name || '已登录'}）` : `✗ ${data.message}`;
  } catch (error) {
    $('kTokenMsg').textContent = `✗ ${error.message}`;
  }
}

async function fetchToken() {
  $('kTokenMsg').textContent = '正在从模拟器读取…（要 MuMu 开着、Keep 已登录）';
  try {
    const data = await api('/api/keep/token/fetch', {});
    setToken(data.token, data.info && data.info.ok ? `✓ 已获取 ${data.info.name} 的 token` : `⚠ 拿到 token，但验证失败：${data.info && data.info.message}`);
  } catch (error) {
    $('kTokenMsg').textContent = `✗ ${error.message}`;
  }
}

async function pullRecords() {
  $('kRecordList').innerHTML = '读取中…';
  try {
    const data = await api('/api/keep/records', { token: state.token });
    state.records = data.records || [];
    const rows = state.records.map((record, index) => {
      const km = ((record.distance || 0) / 1000).toFixed(2);
      const when = new Date(record.startTime).toLocaleString('zh-CN', { hour12: false });
      const mark = record.hasTrack ? '🗺' : '⚠️';
      const tag = record.hasTrack ? '有轨迹' : '无轨迹';
      return `<button type="button" class="rec" data-index="${index}">${mark} ${when} · ${km} km · ${tag}</button>`;
    });
    $('kRecordList').innerHTML = rows.join('') || '这个账号还没有跑步记录';
    state.records.forEach((record, index) => {
      $('kRecordList').querySelector(`[data-index="${index}"]`)?.addEventListener('click', () => pickRecord(index));
    });
  } catch (error) {
    $('kRecordList').innerHTML = `<span class="err">${error.message}</span>`;
  }
}

function pickRecord(index) {
  const record = state.records[index];
  if (!record) return;
  state.selected = record;
  $('kRecordList').querySelectorAll('.rec').forEach((el) => el.classList.toggle('on', Number(el.dataset.index) === index));
  if (!record.hasTrack) {
    say('⚠ 这条没有轨迹，克隆出来也没有地图。先用「手机端导入」把带轨迹的记录导进 Keep。', 'warn');
  } else {
    say('');
  }
  setDateTime(record.startTime);
  $('kDur').value = String(Math.round((record.duration || 0) / 1000) || '');
  $('kKm').value = ((record.distance || 0) / 1000).toFixed(2);
  $('kKcal').value = String(record.calorie || '');
}

function fields() {
  const numberOrNull = (id) => {
    const raw = $(id).value.trim();
    return raw === '' ? null : Number(raw);
  };
  return {
    startTime: formMs(),
    duration: numberOrNull('kDur'),
    distanceKm: numberOrNull('kKm'),
    calorie: numberOrNull('kKcal'),
    cadence: numberOrNull('kCad'),
    hrAvg: numberOrNull('kHrAvg'),
    hrMax: numberOrNull('kHrMax'),
    laps: numberOrNull('kLaps'),
    feel: numberOrNull('kFeel'),
  };
}

async function clone(write) {
  if (!state.selected) {
    say('先在「拉取我的记录」里选一条当模板。', 'warn');
    return;
  }
  say(write ? '写入中…' : '生成中…');
  try {
    const shiftSec = Math.round(((formMs() || state.selected.startTime) - state.selected.startTime) / 1000);
    const data = await api('/api/keep/clone', {
      token: state.token,
      logId: state.selected.id,
      shiftSec,
      fields: fields(),
      write,
    });
    $('kDraft').value = JSON.stringify(data.draft, null, 2);
    if (!write) {
      say(`草稿已生成：${data.summary.line || JSON.stringify(data.summary)}（还没写入）`, 'ok');
      return;
    }
    say(`${data.existed ? '⚠ ' : ''}${data.explain}`, data.existed ? 'warn' : 'ok');
  } catch (error) {
    say(`✗ ${error.message}`, 'err');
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
  $('kImportMsg').textContent = '正在推文件并打开选择器…';
  try {
    const fit = await readFitInput();
    if (!fit) {
      $('kImportMsg').textContent = '先在「写入 Keep」里选一个 FIT 文件（或先在上面导出一份）。';
      return;
    }
    state.lastFit = fit;
    const data = await api('/api/keep/import', { mode: 'prepare', name: fit.name, data: fit.base64, token: state.token });
    $('kImportMsg').textContent = data.msg || (data.ok ? '已准备好' : '准备失败');
  } catch (error) {
    $('kImportMsg').textContent = `✗ ${error.message}`;
  }
}

async function finishImport() {
  const startTime = formMs();
  if (!startTime) {
    $('kImportMsg').textContent = '先选好开始时间（和 FIT 里的一致），我用它去核对是否导入成功。';
    return;
  }
  $('kImportMsg').textContent = '等待 Keep 处理（最多 5 分钟）…';
  try {
    const data = await api('/api/keep/import', { mode: 'finish', token: state.token, startTime, timeout: 300000 });
    $('kImportMsg').textContent = data.msg;
    if (data.ok) await pullRecords();
  } catch (error) {
    $('kImportMsg').textContent = `✗ ${error.message}`;
  }
}

export function initKeep() {
  if (!$('kToken')) return;
  setDateTime(Date.now() - 3600_000);

  $('kAccount').addEventListener('change', (event) => {
    const index = event.target.value;
    if (index === '') return;
    api('/api/keep/accounts').then((data) => {
      const account = (data.accounts || [])[Number(index)];
      if (account) setToken(account.token, `已切到「${account.name}」`);
    });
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
      if (value === 'now') setDateTime(Date.now());
      else shift(Number(value));
    });
  });

  loadAccounts();
}

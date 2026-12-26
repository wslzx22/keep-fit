// 账号和源记录必须一起切换。revision 也供主页面的异步克隆流程检查。
(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const tokenInput = el('token');
  const remember = el('remember');
  const selector = el('accSel');
  const list = el('c_list');
  const source = el('c_logId');
  let accounts = [];
  let accountRevision = 0;
  let revision = 0;
  let accountLoad = 0;
  let fetching = false;
  let pendingRows = null;
  let checkingTrack = false;

  function tokenStatus(message, style = '') {
    el('tokenState').textContent = message;
    el('tokenState').className = 'hint ' + style;
  }

  function clean(value) {
    return String(value || '').trim().replace(/^Authorization[ \t]*:[ \t]*/i, '')
      .replace(/^Bearer(?:[ \t]+|$)/i, '');
  }

  function getToken() {
    const token = clean(tokenInput.value);
    if (!token) {
      tokenStatus('请选择账号或填写 token。', 'bad');
      log('请选择账号或填写 token。', 'bad');
      return null;
    }
    return token;
  }

  // 上次在浏览器选中的账号优先于模拟器留在磁盘上的旧账号。
  try {
    const preference = localStorage.getItem('keep_remember');
    remember.checked = preference !== 'no';
    const stored = localStorage.getItem('keep_token');
    // 明确清空/删除账号后，刷新页面也不要再用旧文件自动补回。
    const fallback = preference === null ? tokenInput.value : '';
    tokenInput.value = remember.checked ? clean(stored || fallback) : '';
  } catch { /* 禁用浏览器存储时，仍允许使用本次会话。 */ }
  if (tokenInput.value) tokenStatus('已载入本机 token，可点「验证 token」确认登录状态。');

  function persist() {
    try {
      localStorage.setItem('keep_remember', remember.checked ? 'yes' : 'no');
      const token = clean(tokenInput.value);
      if (remember.checked && token) localStorage.setItem('keep_token', token);
      else localStorage.removeItem('keep_token');
    } catch { tokenStatus('浏览器不允许保存，本次仍可使用。', 'warn'); }
  }

  function resetSource(id) {
    revision++;
    window.LAST_DRAFT = null;
    window.resetCloneSource?.();
    source.value = id;
    if (pendingRows) list.replaceChildren();
  }

  function matchAccount() {
    const token = clean(tokenInput.value);
    const i = token ? accounts.findIndex(a => clean(a.token) === token) : -1;
    selector.value = i < 0 ? '' : String(i);
  }

  function switchToken(message = '') {
    accountRevision++;
    resetSource('');
    window.LAST_RECORDS = [];
    list.replaceChildren();
    // 操作结果可能仍有上一个账号的记录、设备或记录 ID。
    log('等待查询或导入当前账号的记录');
    el('importOut').textContent = '';
    matchAccount();
    tokenStatus(message);
    persist();
  }

  remember.addEventListener('change', persist);
  tokenInput.addEventListener('input', () => switchToken());
  source.addEventListener('input', () => {
    resetSource(source.value);
    list.replaceChildren();
  });

  async function post(path, params) {
    const response = await api(path, params);
    if (!response?.ok) throw new Error(response?.error || '本地服务没有返回有效结果，请重试。');
    return response;
  }

  async function loadAccounts() {
    const request = ++accountLoad;
    try {
      const data = await fetch('/api/tokens', {cache: 'no-store'}).then(r => r.json());
      if (request !== accountLoad) return;
      if (!data.ok || !Array.isArray(data.accounts)) throw new Error('无法读取已保存的账号。');
      accounts = data.accounts.filter(a => a?.name && typeof a.token === 'string' && clean(a.token));
      selector.replaceChildren(new Option('已存账号（' + accounts.length + '）', ''));
      accounts.forEach((a, i) => selector.add(new Option(a.name, String(i))));
      matchAccount();
    } catch (e) {
      if (request === accountLoad) tokenStatus('加载账号失败，请刷新页面。' + e.message, 'bad');
    }
  }

  function pickAccount(idx) {
    const account = idx === '' ? null : accounts[Number(idx)];
    tokenInput.value = clean(account?.token);
    switchToken(account ? '已切换到 ' + account.name : '账号已取消选择。');
    if (account) selector.value = String(idx);
  }

  async function fetchToken() {
    if (fetching) return;
    fetching = true;
    const rev = accountRevision;
    tokenStatus('正在读取模拟器的登录状态…');
    try {
      const data = await post('/api/token/fetch', {});
      if (rev !== accountRevision) return;
      if (!clean(data.token)) throw new Error('模拟器未返回 token。');
      tokenInput.value = clean(data.token);
      switchToken('已获取 ' + (data.name || 'Keep 账号') + ' 的 token。');
    } catch (e) {
      if (rev === accountRevision) tokenStatus(e.message, 'bad');
    } finally {
      fetching = false;
    }
  }

  async function saveAccount() {
    const token = getToken();
    if (!token) return;
    const name = prompt('给账号起个名字', '账号' + (accounts.length + 1))?.trim();
    if (!name) return;
    const rev = accountRevision;
    try {
      await post('/api/tokens/save', {name, token});
      if (rev === accountRevision) tokenStatus('已保存账号 ' + name, 'ok');
      await loadAccounts();
    } catch (e) {
      if (rev === accountRevision) tokenStatus(e.message, 'bad');
    }
  }

  async function deleteAccount() {
    const idx = selector.value;
    const account = idx === '' ? null : accounts[Number(idx)];
    if (!account) return tokenStatus('请先选择要删除的账号。');
    if (!confirm('删除账号 ' + account.name + '？')) return;
    const rev = accountRevision;
    try {
      await post('/api/tokens/delete', {name: account.name});
      if (rev === accountRevision) {
        tokenInput.value = '';
        switchToken('已删除 ' + account.name);
      }
      await loadAccounts();
    } catch (e) {
      if (rev === accountRevision) tokenStatus(e.message, 'bad');
    }
  }

  function describe(row) {
    const date = row.startTime ? new Date(row.startTime).toLocaleString('zh-CN') : '时间未知';
    const km = row.distance == null ? '距离未知' : (row.distance / 1000).toFixed(2) + ' km';
    const vendor = row.vendor || {};
    return [date, km, [vendor.source, vendor.genre, vendor.deviceModel].filter(Boolean).join(' / ')]
      .filter(Boolean).join(' · ');
  }

  // 每次最多一条按需检查，避免打开列表就同时请求几十条详情。
  async function checkTrack(row, button) {
    if (checkingTrack) return toast('正在检查另一条轨迹，请稍候。');
    const token = getToken();
    if (!token) return;
    const rev = revision;
    checkingTrack = true;
    button.disabled = true;
    button.textContent = '检查中…';
    try {
      const data = await post('/api/record', {token, logId: row.id});
      if (rev !== revision) return;
      row.hasMap = data.hasMap;
      button.textContent = row.hasMap ? '有轨迹' : '无轨迹';
      button.classList.add(row.hasMap ? 'ok' : 'warn');
    } catch (e) {
      if (rev !== revision) return;
      button.disabled = false;
      button.textContent = '重新检查';
      toast(e.message);
    } finally {
      checkingTrack = false;
    }
  }

  function renderRows(rows) {
    list.replaceChildren();
    if (!rows.length) {
      list.textContent = '这个账号目前没有跑步记录。';
      return;
    }
    for (const row of rows) {
      const item = document.createElement('div');
      item.className = 'row record-row';
      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'ghost record-pick';
      pick.textContent = describe(row);
      pick.title = row.id;
      pick.onclick = () => pickRecord(row.id);
      const track = document.createElement('button');
      track.type = 'button';
      track.className = 'ghost record-track';
      track.textContent = row.hasMap == null ? '检查轨迹' : row.hasMap ? '有轨迹' : '无轨迹';
      track.disabled = row.hasMap != null;
      track.onclick = () => checkTrack(row, track);
      item.append(pick, track);
      list.append(item);
    }
  }

  function pickRecord(id) {
    const row = window.LAST_RECORDS?.find(r => r.id === id);
    if (!row) return;
    resetSource(id);
    if (row.startTime) setFormDate(new Date(row.startTime));
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'ghost';
    again.textContent = '重新选择';
    again.onclick = () => renderRows(window.LAST_RECORDS);
    list.replaceChildren('已选中 ' + describe(row) + ' ', again);
    return window.cloneRead?.();
  }

  async function requestRows(mode) {
    const token = getToken();
    if (!token) return;
    const rev = accountRevision;
    const sourceRev = revision;
    if (mode === 'list') list.textContent = '正在拉取跑步记录…';
    if (mode === 'verify') tokenStatus('正在验证…');
    if (mode === 'query') log('正在查询跑步记录…');
    // 同一账号正在拉取时，验证、查询和克隆列表共用这次请求。
    if (pendingRows?.rev !== rev) pendingRows = {rev, promise: post('/api/records', {token})};
    const request = pendingRows;
    try {
      const {records} = await request.promise;
      if (rev !== accountRevision) return;
      if (!Array.isArray(records)) throw new Error('无法读取跑步记录。');
      tokenStatus('账号验证通过，本次返回 ' + records.length + ' 条跑步记录。', 'ok');
      if (mode === 'list' && sourceRev === revision) {
        window.LAST_RECORDS = records;
        renderRows(records);
      } else if (mode === 'query') {
        log(records.map(row => describe(row) + '\n' + row.id).join('\n\n')
          || '这个账号目前没有跑步记录。', 'ok');
      }
    } catch (e) {
      if (rev !== accountRevision) return;
      tokenStatus(e.message, 'bad');
      if (mode === 'list' && sourceRev === revision) list.textContent = e.message;
      if (mode === 'query') log(e.message, 'bad');
    } finally {
      if (pendingRows === request) pendingRows = null;
    }
  }

  Object.assign(window, {
    getToken, loadAccounts, pickAccount, fetchToken, saveAccount, deleteAccount, pickRecord,
    recordRevision: () => revision,
    verify: () => requestRows('verify'),
    loadRecordsList: () => requestRows('list'),
    queryRecords: () => requestRows('query'),
  });
})();

// HTTP surface for the Keep integration. Mounted from src/server.js.
//
//   GET  /api/keep/accounts            saved accounts (token included — local only)
//   POST /api/keep/accounts            { name?, token }        save / update
//   POST /api/keep/accounts/delete     { index }
//   POST /api/keep/token/fetch         pull the token out of the running emulator
//   POST /api/keep/token/verify        { token }
//   POST /api/keep/records             { token } -> records + whether they have a track
//   POST /api/keep/clone               { token, logId, shiftSec, fields, write }
//   POST /api/keep/import              { mode: 'prepare' | 'finish', ... }

import { request, explain, success } from './api.js';
import { buildClonePayload, applyFields, summarise } from './clone.js';
import { profilePreview } from './profile.js';
import { listAccounts, saveAccount, deleteAccount, readSavedToken, tokenInfo, looksLikeToken, cleanToken } from './accounts.js';
import { listRecords, waitRecord, recordDetail } from './records.js';
import * as adb from './adb.js';

const MAX_BODY = 40 * 1024 * 1024;
const MAX_BASE64 = 30 * 1024 * 1024;

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

const needToken = (token) => {
  const value = cleanToken(token);
  if (!looksLikeToken(value)) throw new Error('先填一个 Keep token（以 eyJ 开头）。');
  return value;
};

async function verifyToken(token) {
  try {
    const records = await listRecords(token);
    const info = tokenInfo(token);
    return { ok: true, name: info.username || info._id || '', count: records.length };
  } catch (error) {
    return { ok: false, message: error.message };
  }
}

async function cloneRecord({ token, logId, shiftSec = 0, fields = {}, write = false }) {
  const model = await recordDetail(token, logId);
  const draft = applyFields(buildClonePayload(model, shiftSec), fields || {});
  const summary = summarise(draft);
  if (!write) {
    return { draft, summary, profile: profilePreview(draft), status: null, body: '', explain: '' };
  }
  const result = await request('/pd/v5/sportlog', { token, method: 'POST', body: draft });
  const data = (result.json && result.json.data) || {};
  const existed = data.uploadStatus === 'EXISTED';
  const ok = success(result) && (result.json.ok === true || !!data.logId || result.json.success === true);
  return {
    ok,
    draft,
    summary,
    status: result.status,
    body: result.text.slice(0, 600),
    logId: data.logId || '',
    existed,
    explain: existed
      ? '这个开始时间已经有记录了（Keep 按开始时间判重，来源是 Keep 原生/文件导入时会新建一条同时间副本，来源是本工具写的则会拒绝）。换个时间再写。'
      : ok
        ? '写入成功，来源显示为 Keep App。'
        : explain(result),
  };
}

async function handleImport({ mode, token, name, data, startTime, timeout }) {
  if (mode === 'prepare') {
    if (!data) throw new Error('没有收到 FIT 内容');
    if (String(data).length > MAX_BASE64) throw new Error('FIT 太大（上限 30MB base64）');
    const buffer = Buffer.from(String(data), 'base64');
    if (buffer.length < 12) throw new Error('FIT 文件为空或损坏');
    const result = await adb.prepareImport(buffer, name || 'keep.fit');
    return { ok: true, ...result };
  }
  if (mode === 'finish') {
    const startMs = Number(startTime);
    if (!Number.isFinite(startMs) || startMs <= 0) throw new Error('缺少开始时间，先在「从 FIT 解析」里选一次文件');
    const record = await waitRecord(needToken(token), startMs, { timeout: Number(timeout) || 300_000 });
    if (!record) {
      return {
        ok: false,
        msg: '还没看到新记录。可能是 Keep 拒了（被删过的开始时间不允许再导入，看 App 内「站内信 → 系统通知」），或者文件还没点。',
      };
    }
    return {
      ok: true,
      record: {
        id: record.id,
        startTime: record.startTime,
        km: Number(((record.distance || 0) / 1000).toFixed(2)),
        hasTrack: Boolean(record.hasTrack),
        doubtful: Boolean(record.doubtful),
        source: record.vendor && record.vendor.source,
      },
      msg: `导入完成：${((record.distance || 0) / 1000).toFixed(2)} 公里${record.hasTrack ? '，带地图轨迹' : ''}。现在可以「拉取我的记录」选它，再克隆成 Keep App。`,
    };
  }
  throw new Error(`未知的 mode：${mode}`);
}

/** Returns true when the request was handled here. */
export async function handleKeep(req, res, url) {
  const { pathname } = url;
  if (!pathname.startsWith('/api/keep')) return false;

  try {
    if (req.method === 'GET' && pathname === '/api/keep/accounts') {
      sendJson(res, 200, { accounts: await listAccounts(), savedToken: await readSavedToken() });
      return true;
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }

    const body = await readJson(req);

    switch (pathname) {
      case '/api/keep/accounts':
        sendJson(res, 200, await saveAccount({ name: body.name, token: needToken(body.token) }));
        return true;
      case '/api/keep/accounts/delete':
        sendJson(res, 200, await deleteAccount(body.index, needToken(body.token)));
        return true;
      case '/api/keep/token/fetch': {
        const token = await adb.fetchTokenFromApp();
        const info = await verifyToken(token);
        sendJson(res, 200, { ok: true, token, info });
        return true;
      }
      case '/api/keep/token/verify':
        sendJson(res, 200, await verifyToken(needToken(body.token)));
        return true;
      case '/api/keep/records':
        sendJson(res, 200, { records: await listRecords(needToken(body.token)) });
        return true;
      case '/api/keep/clone':
        sendJson(res, 200, await cloneRecord({ ...body, token: needToken(body.token) }));
        return true;
      case '/api/keep/import':
        sendJson(res, 200, await handleImport(body));
        return true;
      default:
        sendJson(res, 404, { error: 'unknown keep endpoint' });
        return true;
    }
  } catch (error) {
    sendJson(res, 200, { ok: false, error: error.message || String(error) });
    return true;
  }
}

// Minimal client for api.gotokeep.com.
//
// Everything goes through one entry point so the token header, the (GBK)
// response decoding and the error shape stay in one place. Only `/pd/*` is
// used: those endpoints authenticate with the plain `Authorization: Bearer`
// header and do NOT require the request signature that `/account/*` enforces.

const BASE = 'https://api.gotokeep.com';
const UA = 'Keep/9.1.140 (Android 12; MuMu)';

// Keep answers some endpoints in GBK; TextDecoder handles that when the runtime
// was built with full ICU (Node 20 default). Fall back to UTF-8 otherwise.
function decode(buffer, contentType = '') {
  const utf8 = new TextDecoder('utf-8');
  const text = utf8.decode(buffer);
  // A UTF-8 decode of GBK bytes produces replacement characters; retry as GBK.
  if (text.includes('\uFFFD') || /charset=gbk|charset=gb2312/i.test(contentType)) {
    try {
      return new TextDecoder('gbk').decode(buffer);
    } catch {
      return text;
    }
  }
  return text;
}

async function request(pathname, { token, method = 'GET', body, timeout = 15000 } = {}) {
  const url = BASE + pathname;
  const headers = { 'User-Agent': UA, Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
  const read = method === 'GET';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        method, headers, redirect: 'error',
        body: body == null ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(read ? timeout : 40000),
      });
      const raw = Buffer.from(await response.arrayBuffer());
      const text = decode(raw, response.headers.get('content-type') || '');
      let json = null;
      try { json = JSON.parse(text); } catch { /* HTTP error pages may be HTML */ }
      if (!read || attempt || ![408, 500, 502, 503, 504].includes(response.status)) {
        return { status: response.status, text, json };
      }
    } catch {
      if (!read) throw new Error('未收到写入结果，请先在 Keep 中核对记录，以免重复写入。');
      if (attempt) throw new Error('读取 Keep 超时或连接失败，请检查网络后重试。');
    }
    await new Promise(resolve => setTimeout(resolve, 350));
  }
}

export function success({ status, json }) {
  return status === 200 && !!json && json.ok !== false && json.success !== false &&
    [0, 200].includes(Number(json.errorCode || json.code || 0));
}

/** Explain the errors we actually hit, in words a user can act on. */
function explain(result) {
  const { status, json } = result;
  const code = Number(json?.errorCode || json?.code);
  if (status === 401 || code === 401 || code === 100010) {
    return 'token 失效或账号在别处重新登录了：去 Keep App 里确认已登录，然后重新「一键获取」。';
  }
  if (status === 429 || code === 429) return '请求过于频繁，请稍后重试。';
  if (status === 403 || code === 403 || code === 100059) return 'Keep 拒绝访问，请检查当前账号的权限和登录状态。';
  if (code === 404409) return '缺少「来源」字段：写入时必须带 vendor。';
  if (code === 404423) return '时长超过上限：duration 的单位是秒。';
  if (code === 100100) return '参数不正确：字段名或类型不对。';
  if (status === 200 && !json) return 'Keep 返回的数据无法解析，请稍后再试。';
  return code ? `Keep 返回错误码 ${code}` : `请求失败（HTTP ${status}）`;
}

export { request, explain };

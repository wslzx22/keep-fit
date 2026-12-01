// Minimal client for api.gotokeep.com.
//
// Everything goes through one entry point so the token header, the (GBK)
// response decoding and the error shape stay in one place. Only `/pd/*` is
// used: those endpoints authenticate with the plain `Authorization: Bearer`
// header and do NOT require the request signature that `/account/*` enforces.

const BASE = 'https://api.gotokeep.com';
const UA = 'Keep/9.1.140 (Android 12; MuMu)';

class KeepError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

// Keep answers some endpoints in GBK; TextDecoder handles that when the runtime
// was built with full ICU (Node 20 default). Fall back to UTF-8 otherwise.
function decode(buffer, contentType = '') {
  const utf8 = new TextDecoder('utf-8');
  const text = utf8.decode(buffer);
  // A UTF-8 decode of GBK bytes produces replacement characters; retry as GBK.
  if (text.includes('\uFFFD') && /charset=gbk|charset=gb2312/i.test(contentType) === false) {
    try {
      return new TextDecoder('gbk').decode(buffer);
    } catch {
      return text;
    }
  }
  return text;
}

async function request(pathname, { token, method = 'GET', body, timeout = 30000 } = {}) {
  const url = pathname.startsWith('http') ? pathname : BASE + pathname;
  const headers = { 'User-Agent': UA, Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined || body === null ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const raw = Buffer.from(await response.arrayBuffer());
  const text = decode(raw, response.headers.get('content-type') || '');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, text, json };
}

/** Explain the errors we actually hit, in words a user can act on. */
function explain(result) {
  const { status, json } = result;
  const code = json && json.errorCode;
  if (status === 401 || code === 100010) {
    return 'token 失效或账号在别处重新登录了：去 Keep App 里确认已登录，然后重新「一键获取」。';
  }
  if (code === 100059) return '这个接口在 App 的签名墙后面，PC 直连不通（本工具不使用它）。';
  if (code === 404409) return '缺少「来源」字段：写入时必须带 vendor。';
  if (code === 404423) return '时长超过上限：duration 的单位是秒。';
  if (code === 100100) return '参数不正确：字段名或类型不对。';
  if (json && json.text) return json.text;
  return `HTTP ${status}`;
}

export { request, explain, KeepError, BASE };

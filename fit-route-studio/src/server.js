// Zero-dependency HTTP server: static UI + one JSON API for generating FIT files.
//
//   npm start            -> http://localhost:3000
//   PORT=3456 npm start  -> http://localhost:3456

import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { MODES, simulate } from './core/simulate.js';
import { buildFit, suggestFileName } from './core/build.js';
import { zipFiles } from './core/zip.js';
import { handleKeep } from './keep/routes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 3000);
const MAX_BODY = 20 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

class BadRequest extends Error {}

const clampInt = (value, lo, hi, fallback) => {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) throw new BadRequest('数值参数无效');
  return Math.min(hi, Math.max(lo, Math.round(n)));
};

function normalizeRoute(input) {
  if (!Array.isArray(input) || input.length < 2) throw new BadRequest('请至少绘制 2 个路线点');
  if (input.length > 5000) throw new BadRequest('路线点过多（上限 5000）');
  return input.map((raw, i) => {
    const point = Array.isArray(raw) ? { lat: Number(raw[0]), lng: Number(raw[1]) } : raw;
    if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) {
      throw new BadRequest(`第 ${i + 1} 个路线点坐标无效`);
    }
    if (Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) {
      throw new BadRequest(`第 ${i + 1} 个路线点超出范围`);
    }
    return { lat: point.lat, lng: point.lng };
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new BadRequest('请求体过大'));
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
        reject(new BadRequest('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendFile(res, name, buffer, type) {
  // 自定义文件名可能是中文：filename 留 ASCII 兜底，真名走 RFC 5987 的 filename*
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': buffer.length,
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'no-store',
  });
  res.end(buffer);
}

async function handleGenerate(req, res) {
  const body = await readJson(req);
  const route = normalizeRoute(body.route);
  const mode = String(body.mode ?? 'run');
  if (!MODES[mode]) throw new BadRequest(`未知运动类型：${mode}`);
  const hrRest = clampInt(body.hrRest, 30, 120, 60);
  const hrMax = clampInt(body.hrMax, 100, 230, 180);
  const weight = clampInt(body.weight, 25, 250, 70);
  const loopCount = clampInt(body.loopCount, 1, 50, 1);
  const jitterMeters = clampInt(body.jitterMeters, 0, 100, 0);
  const jitterMode = ['off', 'auto', 'manual'].includes(body.jitterMode)
    ? body.jitterMode
    : jitterMeters > 0
      ? 'auto'
      : 'off';
  const closeMode = ['smooth', 'line', 'none'].includes(body.closeMode) ? body.closeMode : 'smooth';
  // Per-lap override: true/false, or an exact distance in metres.
  const lapOffsets = Array.isArray(body.lapOffsets)
    ? body.lapOffsets.slice(0, loopCount).map((value) => {
        if (typeof value === 'number') {
          if (!Number.isFinite(value)) throw new BadRequest('圈间偏移数值无效');
          return Math.min(100, Math.max(0, Math.round(value)));
        }
        return Boolean(value);
      })
    : [];
  const count = clampInt(body.count, 1, 10, 1);
  const base = body.startTime ? new Date(body.startTime) : new Date();
  if (Number.isNaN(base.getTime())) throw new BadRequest('开始时间无效');
  const seed = Number.isFinite(body.seed) ? body.seed >>> 0 : (Date.now() & 0x7fffffff) >>> 0;
  // 自定义文件名：留空就用「路线-运动类型-开始时间」的默认名
  const wanted = String(body.fileName ?? '')
    .trim()
    .replace(/\.fit$/i, '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .slice(0, 60)
    .trim();

  const files = [];
  for (let i = 0; i < count; i += 1) {
    const sim = simulate({
      route,
      mode,
      hrRest,
      hrMax,
      weight,
      loopCount,
      jitterMeters,
      jitterMode,
      closeMode,
      lapOffsets,
      duration: body.duration,
      profile: body.profile,
      feel: body.feel,
      trainingLoad: body.trainingLoad,
      startTime: new Date(base.getTime() + i * 60_000),
      seed: (seed + i * 7919) >>> 0,
    });
    let name = wanted ? `${wanted}.fit` : suggestFileName(sim);
    if (count > 1) name = name.replace(/\.fit$/, `-${String(i + 1).padStart(2, '0')}.fit`);
    files.push({ name, data: buildFit(sim) });
  }

  if (count === 1) {
    sendFile(res, files[0].name, files[0].data, 'application/vnd.garmin.fit');
    return;
  }
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  sendFile(res, `${wanted || `route-fit-${stamp}`}.zip`, zipFiles(files), 'application/zip');
}

async function serveStatic(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  const srcRequest = pathname.startsWith('/src/');
  const base = srcRequest ? path.join(ROOT, 'src') : PUBLIC_DIR;
  const relative = srcRequest ? pathname.slice('/src'.length) : pathname;
  const filePath = path.resolve(base, `.${relative}`);
  if (!filePath.startsWith(base + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const data = await readFile(filePath);
    const type = MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    // Always revalidate: this tool is edited and reloaded constantly, and a
    // cached app.js/styles.css is the classic "my fix isn't there" trap.
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': data.length,
      'Cache-Control': 'no-store, must-revalidate',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const port = req.socket.localPort;
    const host = req.headers.host;
    if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`)) {
      sendJson(res, 403, { error: '仅接受本机请求' });
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/api/generate') {
      await handleGenerate(req, res);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      sendJson(res, 200, { ok: true, app: 'fit-route-studio', profileVersion: 1, version: '0.3.0', modes: Object.keys(MODES) });
      return;
    }
    if (await handleKeep(req, res, url)) return;
    if (req.method === 'GET' || req.method === 'HEAD') {
      await serveStatic(req, res);
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
  } catch (error) {
    if (error instanceof BadRequest || error instanceof RangeError) {
      sendJson(res, 400, { error: error.message });
    } else {
      console.error('[fit-route-studio]', error);
      sendJson(res, 500, { error: '生成失败，请查看服务端日志' });
    }
  }
});

function openBrowser(url) {
  const platform = process.platform;
  const [command, args] =
    platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  } catch {
    // Opening a browser is a convenience; the URL is printed either way.
  }
}

const wantsBrowser = process.argv.includes('--open') || process.env.OPEN_BROWSER === '1';
const explicitPort = Boolean(process.env.PORT);
const portBase = PORT;
let portTries = 0;
let started = false;

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE' && !started) {
    if (explicitPort || portTries >= 10) {
      console.error(`端口 ${portBase + portTries} 已被占用。换一个端口再试，例如：PORT=3001 npm start`);
      process.exit(1);
    }
    portTries += 1;
    const next = portBase + portTries;
    console.warn(`端口 ${next - 1} 已被占用，改用 ${next} ...`);
    server.listen(next, '127.0.0.1');
    return;
  }
  throw error;
});

server.listen(portBase, '127.0.0.1', () => {
  started = true;
  const actualPort = server.address().port;
  const url = `http://127.0.0.1:${actualPort}`;
  console.log(`Fit Route Studio 已启动： ${url}`);
  console.log('按 Ctrl+C 停止。');
  if (wantsBrowser) openBrowser(url);
});

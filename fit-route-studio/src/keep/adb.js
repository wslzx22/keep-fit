// adb helpers for the one thing the HTTP API cannot do: make *Keep itself*
// import a FIT file, so the server computes the track (that is what gives a
// record a map; `geoPoints` cannot be synthesised).
//
// Everything here spawns adb with `windowsHide: true` — adb.exe is a console
// program, and without that flag Windows opens a black window for every call
// (which looked like the tool "spamming command prompts").

import { execFile } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { writeFile, unlink, mkdtemp } from 'node:fs/promises';

const ADB_EXE_CANDIDATES = [
  process.env.FIT_ADB,
  process.env.ADB_EXE,
  'D:\\模拟器\\MuMu12\\shell\\adb.exe',
  'C:\\Program Files\\Netease\\MuMuPlayer-12.0\\shell\\adb.exe',
  'adb',
].filter(Boolean);

const DEVICE_CANDIDATES = String(process.env.FIT_ADB_DEVICES || '127.0.0.1:7555,127.0.0.1:16384')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

export const PACKAGE = 'com.gotokeep.keep';
const ACTIVITY = `${PACKAGE}/.splash.SplashActivity`;
const TOKEN_FILE = '/data/data/com.gotokeep.keep/files/mmkv/user_info';

const cache = { device: '', okAt: 0, failAt: 0, failMsg: '' };
const DEVICE_TTL = 30_000;
const FAIL_COOLDOWN = 10_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function adbExe() {
  return ADB_EXE_CANDIDATES[0];
}

function run(args, timeout = 40000) {
  return new Promise((resolve) => {
    execFile(
      adbExe(),
      args,
      { timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer' },
      (error, stdout, stderr) => {
        const out = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout || '');
        const err = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');
        resolve({ ok: !error, code: error ? (error.code ?? -1) : 0, out, err: err || (error ? error.message : '') });
      },
    );
  });
}

function portOpen(host, port, timeout = 400) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function probeDevice() {
  const { out } = await run(['devices'], 10000);
  for (const line of out.split(/\r?\n/)) {
    const match = /^(\S+)\tdevice\b/.exec(line.trim());
    if (match) return match[1];
  }
  return '';
}

/** Pick a usable device, with a short cache and a cooldown after failures. */
export async function device({ force = false } = {}) {
  const now = Date.now();
  if (!force && cache.device && now - cache.okAt < DEVICE_TTL) return cache.device;
  if (!force && cache.failAt && now - cache.failAt < FAIL_COOLDOWN) throw new Error(cache.failMsg);

  let found = await probeDevice();
  if (!found) {
    for (const candidate of DEVICE_CANDIDATES) {
      const [host, port] = candidate.split(':');
      // Skip dead ports instead of waiting for adb's own 2s timeout each.
      if (port && !(await portOpen(host, Number(port)))) continue;
      const { out } = await run(['connect', candidate], 6000);
      if (/connected to|already connected/i.test(out)) {
        found = candidate;
        break;
      }
    }
  }
  if (found) {
    cache.device = found;
    cache.okAt = Date.now();
    cache.failAt = 0;
    return found;
  }
  cache.device = '';
  cache.failAt = Date.now();
  cache.failMsg = '没连上模拟器：先启动 MuMu 并进到 Android 桌面，同时确认 Keep 里已经登录。';
  throw new Error(cache.failMsg);
}

export async function sh(...args) {
  const target = await device();
  return run(['-s', target, ...args]);
}

/* ------------------------------- screen ------------------------------- */

async function screenSize() {
  const { out } = await sh('shell', 'wm', 'size');
  const match = /(\d+)x(\d+)/.exec(out);
  return match ? { w: Number(match[1]), h: Number(match[2]) } : { w: 720, h: 1280 };
}

export async function tap(x, y) {
  await sh('shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y)));
}

export async function key(code) {
  await sh('shell', 'input', 'keyevent', String(code));
}

/**
 * Dump the accessibility tree. Returns [{text, desc, x1, y1, x2, y2}] — bounds
 * are absolute screen pixels, so taps land where the screen actually is
 * regardless of resolution.
 */
export async function dumpNodes({ tries = 3 } = {}) {
  const remote = '/sdcard/_frs_ui.xml';
  for (let attempt = 0; attempt < tries; attempt += 1) {
    await sh('shell', `rm -f ${remote}`);
    const dump = await sh('shell', `uiautomator dump ${remote}`);
    if (!/dumped to|UI hierchary/i.test(dump.out + dump.err)) {
      await sleep(600);
      continue;
    }
    const dir = await mkdtemp(path.join(os.tmpdir(), 'frs-'));
    const local = path.join(dir, 'ui.xml');
    const pulled = await sh('pull', remote, local);
    if (!pulled.ok) {
      await sleep(600);
      continue;
    }
    try {
      const { readFile } = await import('node:fs/promises');
      const xml = await readFile(local, 'utf8');
      await unlink(local).catch(() => {});
      const nodes = [];
      const nodeRe = /<node\b([^>]*)\/?>/g;
      let match;
      while ((match = nodeRe.exec(xml))) {
        const attrs = match[1];
        const get = (name) => {
          const found = new RegExp(`${name}="([^"]*)"`).exec(attrs);
          return found
            ? found[1]
                .replace(/&quot;/g, '"')
                .replace(/&amp;/g, '&')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
            : '';
        };
        const bounds = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(get('bounds'));
        if (!bounds) continue;
        nodes.push({
          text: get('text'),
          desc: get('content-desc'),
          clickable: get('clickable') === 'true',
          x1: Number(bounds[1]),
          y1: Number(bounds[2]),
          x2: Number(bounds[3]),
          y2: Number(bounds[4]),
        });
      }
      if (nodes.length) return nodes;
    } catch {
      // fall through to retry
    }
    await sleep(600);
  }
  return [];
}

function findNode(nodes, needles, { exact = false, where = null } = {}) {
  const list = Array.isArray(needles) ? needles : [needles];
  for (const node of nodes) {
    const hay = `${node.text || ''} ${node.desc || ''}`;
    const hit = list.some((needle) => (exact ? hay.trim() === needle : hay.includes(needle)));
    if (hit && (!where || where(node))) return node;
  }
  return null;
}

export async function waitText(needles, { timeout = 12000, where = null } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const node = findNode(await dumpNodes({ tries: 2 }), needles, { where });
    if (node) return node;
    await sleep(700);
  }
  return null;
}

/** Tap the first node containing one of `needles`. */
export async function tapText(needles, { timeout = 12000, where = null } = {}) {
  const node = await waitText(needles, { timeout, where });
  if (!node) return false;
  await tap((node.x1 + node.x2) / 2, (node.y1 + node.y2) / 2);
  return true;
}

/* ---------------------------- token from app ---------------------------- */

export async function fetchTokenFromApp() {
  await device();
  await sh('root').catch(() => {});
  await sleep(2500);
  try {
    const { out } = await sh('shell', `su -c "cat ${TOKEN_FILE}"`).then((r) =>
      r.ok && r.out ? r : sh('shell', `cat ${TOKEN_FILE}`),
    );
    const text = out.toString('utf8');
    const matches = text.match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g) || [];
    const tokens = matches.filter((token) => token.length > 200);
    if (tokens.length) {
      // Prefer the long-lived token (it carries `username` in the payload).
      const withUser = tokens.find((token) => {
        try {
          const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
          return Boolean(payload.username || payload._id);
        } catch {
          return false;
        }
      });
      return withUser || tokens[0];
    }
    throw new Error('在模拟器里没找到 token：确认 Keep 已登录，并且 adb root 可用。');
  } finally {
    await sh('unroot').catch(() => {});
  }
}

/* --------------------------- import automation --------------------------- */

export async function pushFile(buffer, name) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'frs-fit-'));
  const local = path.join(dir, name);
  await writeFile(local, buffer);
  const remote = `/sdcard/Download/${name}`;
  const pushed = await sh('push', local, remote);
  await unlink(local).catch(() => {});
  if (!pushed.ok) throw new Error(`推送文件失败：${pushed.err || 'adb push 出错'}`);
  await sh('shell', `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${remote}`);
  return remote;
}

const ME_TAB = ['我的'];
const ALL_DATA = ['全部数据'];
const SYNC_ROW = ['运动数据同步'];
const UPLOAD = ['去上传'];
const PICK = ['选择文件'];

async function skipSplash() {
  await sleep(2500);
  await tapText(['跳过'], { timeout: 4000 });
}

/**
 * Walk to 「数据文件导入」 and open the system file picker.
 * Layout-independent: every step is a text tap on the accessibility tree, and
 * the only pixel-derived coordinates are ratios of the real screen size.
 */
export async function openImportPicker() {
  const { h } = await screenSize();
  await sh('shell', 'am', 'start', '-n', ACTIVITY);
  await skipSplash();
  if (!(await tapText(ME_TAB, { timeout: 12000, where: (n) => n.y1 > h * 0.8 }))) {
    throw new Error('没找到「我的」标签页，确认 Keep 已开屏并登录。');
  }
  await sleep(1200);
  if (!(await tapText(ALL_DATA, { timeout: 9000 }))) throw new Error('没找到「全部数据」');
  await sleep(1200);
  if (!(await tapText(SYNC_ROW, { timeout: 9000 }))) throw new Error('没找到「运动数据同步」');
  await sleep(1500);
  if (!(await tapText(UPLOAD, { timeout: 9000 }))) throw new Error('没找到「去上传」');
  await sleep(1500);
  if (!(await tapText(PICK, { timeout: 9000 }))) throw new Error('没找到「选择文件」按钮');
  await sleep(1200);
  // First run: Keep shows its own 「开启存储权限 / 同意」 sheet, then Android's.
  await tapText(['同意'], { timeout: 2500 });
  await sleep(800);
  await tapText(['允许'], { timeout: 2000 });
  await sleep(1500);
}

/** Point the system picker at 「下载」 so the pushed file is on screen. */
async function gotoDownloads() {
  const { w, h } = await screenSize();
  const nodes = await dumpNodes();
  const alreadyThere = findNode(nodes, ['.fit']) && nodes.some((n) => n.text === '下载' && n.y1 < h * 0.15);
  if (!alreadyThere) {
    // Open the navigation drawer (hamburger, top-left) and pick 下载.
    await tap(w * 0.055, h * 0.057);
    await sleep(1200);
    const item = await waitText(['下载'], { timeout: 8000, where: (n) => n.x1 < w * 0.45 && n.y1 > h * 0.1 });
    if (item) {
      await tap((item.x1 + item.x2) / 2, (item.y1 + item.y2) / 2);
      await sleep(1500);
    }
  }
}

/**
 * Everything up to the one tap that cannot be automated reliably: pressing the
 * file inside the system picker (its node tree is cached/stale, so a synthetic
 * tap often lands on an empty cell).
 */
export async function prepareImport(buffer, name) {
  const safe = String(name || 'keep.fit').replace(/[^\w.-]/g, '_');
  await pushFile(buffer, safe);
  await openImportPicker();
  await gotoDownloads();
  const nodes = await dumpNodes();
  const visible = findNode(nodes, [safe]);
  return {
    fileName: safe,
    visible: Boolean(visible),
    msg: visible
      ? `已把 ${safe} 推进手机，文件选择器已停在「下载」，请点一下该文件，然后回来点「② 我已点好文件」。`
      : `已把 ${safe} 推进手机。如果选择器里看不到它，手动进「下载」目录点一下，再回来点「② 我已点好文件」。`,
  };
}

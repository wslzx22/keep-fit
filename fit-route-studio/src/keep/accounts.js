// Saved Keep accounts. One JSON file next to the project (git-ignored), so the
// UI can switch between accounts without copy-pasting tokens every time.

import path from 'node:path';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DATA_DIR = path.join(ROOT, 'data');
const ACCOUNTS = path.join(DATA_DIR, 'accounts.json');

/** Decode a Keep JWT payload (no verification — we only want the label). */
export function tokenInfo(token) {
  try {
    const part = String(token).split('.')[1] || '';
    const padded = part + '='.repeat((4 - (part.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

export function looksLikeToken(value) {
  return typeof value === 'string' && /^eyJ[\w.-]+$/.test(value);
}

export function cleanToken(value) {
  return String(value ?? '').trim().replace(/^Authorization\s*:\s*/i, '').replace(/^Bearer\s+/i, '');
}

async function readAll() {
  try {
    const raw = await readFile(ACCOUNTS, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeAll(items) {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(ACCOUNTS, JSON.stringify(items, null, 2), 'utf8');
}

export async function listAccounts() {
  const items = await readAll();
  return items.map((item, index) => {
    const info = tokenInfo(item.token);
    return {
      index,
      name: item.name || info.username || info._id || `账号 ${index + 1}`,
      uid: info._id || info.uid || '',
      addedAt: item.addedAt || null,
      token: item.token,
    };
  });
}

export async function saveAccount({ name, token }) {
  if (!looksLikeToken(token)) throw new Error('请填写以 eyJ 开头的 Keep token');
  const info = tokenInfo(token);
  const items = await readAll();
  const uid = info._id || info.uid || '';
  const label = name || info.username || uid || '未命名';
  const existing = items.findIndex((item) => item.token === token || (uid && (tokenInfo(item.token)._id === uid)));
  const entry = { name: label, token, addedAt: new Date().toISOString() };
  if (existing >= 0) items[existing] = entry;
  else items.push(entry);
  await writeAll(items);
  return { ok: true, count: items.length, name: label, uid };
}

export async function deleteAccount(index, expectedToken) {
  const items = await readAll();
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= items.length) throw new Error('账号序号无效');
  if (!expectedToken || cleanToken(items[i].token) !== expectedToken) throw new Error('账号列表已变化，请刷新后重新选择。');
  const [removed] = items.splice(i, 1);
  await writeAll(items);
  return { ok: true, removed: removed && removed.name, count: items.length };
}

/** The token file shared with the Python toolbox, when it exists. */
export async function readSavedToken() {
  const candidates = [
    path.join(ROOT, 'data', 'token.txt'),
    path.resolve(ROOT, '..', 'keep-tool', 'token.txt'),
    path.resolve(ROOT, '..', 'keep_token_local.txt'),
  ];
  for (const file of candidates) {
    try {
      const text = await readFile(file, 'utf8');
      const token = text
        .split(/\r?\n/)
        .map(cleanToken)
        .find(looksLikeToken);
      if (token) return token;
    } catch {
      // try the next location
    }
  }
  return '';
}

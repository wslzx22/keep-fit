// Reading side of the Keep API: what is in the account, and what a single
// record contains (that is where `geoPoints` — the track — lives).

import { request, explain, success } from './api.js';

const validId = /^[A-Za-z0-9_-]{1,128}$/;

/** Flat list of running records, newest first. */
export async function listRecords(token) {
  const result = await request('/pd/v3/stats/detail?dateUnit=all&type=running&lastDate=0', { token });
  if (!success(result)) throw new Error(explain(result));
  const data = result.json.data;
  const groups = data?.records ?? data?.logs ?? data;
  if (!Array.isArray(groups)) throw new Error('无法识别 Keep 跑步记录格式，请稍后重试。');
  const rows = new Map();
  let malformed = false;
  for (const group of groups) {
    const entries = group?.logs ?? [group];
    if (!Array.isArray(entries)) { malformed = true; continue; }
    for (const log of entries) {
      const stats = log?.stats || log;
      const id = String(stats?.id || stats?.logId || log?.logId || log?.id || '');
      if (!validId.test(id)) { malformed = true; continue; }
      rows.set(id, {
        id,
        startTime: stats.startTime,
        endTime: stats.endTime,
        distance: stats.distance,
        duration: stats.duration,
        calorie: stats.calorie,
        vendor: stats.vendor || null,
        hasTrack: typeof stats.geoPoints === 'string' ? !!stats.geoPoints : null,
      });
    }
  }
  if (!rows.size && malformed) throw new Error('Keep 返回的数据中没有可用的记录 ID。');
  return [...rows.values()].sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
}

export async function recordDetail(token, logId) {
  if (!logId || !validId.test(String(logId))) throw new Error('请重新选择有效的跑步记录。');
  const result = await request(`/pd/v3/runninglog/${encodeURIComponent(logId)}`, { token });
  if (!success(result)) throw new Error(explain(result));
  const model = result.json.data;
  const id = model?.logId || model?.id;
  if (id && String(id) !== String(logId)) throw new Error('源记录 ID 不匹配，请刷新列表。');
  if (!(model?.startTime > 0 && model?.duration > 0)) throw new Error('记录缺少开始时间或时长，请重新选择。');
  return model;
}

/** Poll until a record starting at `startMs` shows up (the import is async). */
export async function waitRecord(token, startMs, { timeout = 300_000, interval = 5000 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const rows = await listRecords(token);
    const hit = rows.find((row) => Math.abs((row.startTime || 0) - startMs) < 5000);
    if (hit) {
      const detail = await recordDetail(token, hit.id).catch(() => null);
      return {
        ...hit,
        hasTrack: Boolean(detail?.geoPoints),
        vendor: (detail && detail.vendor) || hit.vendor,
        doubtful: Boolean(detail && detail.doubtful),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return null;
}

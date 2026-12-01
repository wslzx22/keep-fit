// Reading side of the Keep API: what is in the account, and what a single
// record contains (that is where `geoPoints` — the track — lives).

import { request, explain } from './api.js';

/** Flat list of running records, newest first. */
export async function listRecords(token) {
  const result = await request('/pd/v3/stats/detail?dateUnit=all&type=running&lastDate=0', { token });
  if (!result.json || !result.json.ok) {
    throw new Error(explain(result));
  }
  const rows = [];
  for (const group of result.json.data.records || []) {
    for (const log of group.logs || []) {
      const stats = log.stats || {};
      rows.push({
        id: stats.id,
        startTime: stats.startTime,
        endTime: stats.endTime,
        distance: stats.distance,
        duration: stats.duration,
        calorie: stats.calorie,
        vendor: stats.vendor || null,
      });
    }
  }
  rows.sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
  return rows;
}

export async function recordDetail(token, logId) {
  const result = await request(`/pd/v3/runninglog/${encodeURIComponent(logId)}`, { token });
  if (!result.json || !result.json.ok) throw new Error(explain(result));
  return result.json.data;
}

/**
 * Attach the track size to each record so the UI can mark which ones are
 * clonable (a record without `geoPoints` produces a record without a map).
 */
export async function listRecordsWithTrack(token, { limit = 12 } = {}) {
  const rows = await listRecords(token);
  const head = rows.slice(0, limit);
  const enriched = await Promise.all(
    head.map(async (row) => {
      try {
        const detail = await recordDetail(token, row.id);
        return { ...row, geoPoints: detail.geoPoints || '', hasTrack: (detail.geoPoints || '').length > 1000, doubtful: Boolean(detail.doubtful) };
      } catch {
        return { ...row, hasTrack: false, doubtful: false };
      }
    }),
  );
  return enriched.concat(rows.slice(limit).map((row) => ({ ...row, hasTrack: false })));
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
        hasTrack: Boolean(detail && (detail.geoPoints || '').length > 1000),
        vendor: (detail && detail.vendor) || hit.vendor,
        doubtful: Boolean(detail && detail.doubtful),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return null;
}

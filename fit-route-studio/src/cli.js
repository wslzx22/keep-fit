#!/usr/bin/env node
// Command line interface, useful for scripting and for verifying the encoder
// without opening a browser.
//
//   node src/cli.js --route "30.4815,114.3150;30.4822,114.3192;..." --out out/run.fit
//   node src/cli.js --gpx route.gpx --mode ride --laps 3 --jitter 8 --out out/ride.fit

import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MODES, simulate } from './core/simulate.js';
import { buildFit, suggestFileName } from './core/build.js';

const USAGE = `用法:
  node src/cli.js --route "lat,lng;lat,lng;..." [选项]
  node src/cli.js --gpx route.gpx [选项]

选项:
  --route, -r   分号分隔的坐标串
  --gpx         读取 GPX 轨迹文件（取 trkpt / rtept）
  --mode         run | walk | hike | ride（默认 run）
  --laps         圈数（默认 1）
  --jitter       每圈随机偏移上限，米（默认 0）
  --hr-rest      静息心率（默认 60）
  --hr-max       最大心率（默认 180）
  --weight       体重 kg（默认 70）
  --start        开始时间，ISO 字符串（默认现在）
  --seed         随机种子，用于复现
  --out          输出路径（默认 out/<自动命名>.fit）
  --count        导出份数（默认 1，多份写多个文件）
`;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('-')) continue;
    const key = token.replace(/^-+/, '');
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = value;
      i += 1;
    }
  }
  return args;
}

function parseRouteString(text) {
  return text
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part, i) => {
      const [lat, lng] = part.split(',').map(Number);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error(`坐标格式错误（第 ${i + 1} 个）: ${part}`);
      return { lat, lng };
    });
}

function parseGpx(text) {
  const points = [];
  const re = /<(trkpt|rtept)\b[^>]*\blat="([^"]+)"[^>]*\blon="([^"]+)"/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    points.push({ lat: Number(match[2]), lng: Number(match[3]) });
  }
  if (points.length < 2) throw new Error('GPX 中没有找到轨迹点');
  return points;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    console.log(USAGE);
    return;
  }

  let route;
  if (args.route || args.r) route = parseRouteString(String(args.route || args.r));
  else if (args.gpx) route = parseGpx(await readFile(String(args.gpx), 'utf8'));
  else {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const mode = String(args.mode ?? 'run');
  if (!MODES[mode]) throw new Error(`未知运动类型：${mode}`);
  const count = Math.max(1, Math.min(10, Number(args.count ?? 1) || 1));
  const seed = args.seed !== undefined ? Number(args.seed) : undefined;
  const start = args.start ? new Date(String(args.start)) : new Date();
  if (Number.isNaN(start.getTime())) throw new Error('--start 时间无效');

  await mkdir(path.join(process.cwd(), 'out'), { recursive: true });

  for (let i = 0; i < count; i += 1) {
    const sim = simulate({
      route,
      mode,
      hrRest: Number(args['hr-rest'] ?? 60),
      hrMax: Number(args['hr-max'] ?? 180),
      weight: Number(args.weight ?? 70),
      loopCount: Number(args.laps ?? 1),
      jitterMeters: Number(args.jitter ?? 0),
      startTime: new Date(start.getTime() + i * 60_000),
      seed: seed === undefined ? undefined : (seed + i * 7919) >>> 0,
    });
    const fit = buildFit(sim);
    const out = args.out
      ? String(args.out).replace(/\.fit$/i, count > 1 ? `-${i + 1}.fit` : '.fit')
      : path.join('out', suggestFileName(sim));
    await writeFile(out, fit);
    console.log(
      `${out}  ${sim.meta.modeLabel}  ${(sim.meta.totalDistance / 1000).toFixed(2)} km  ` +
        `${sim.records.length} 条记录  ${(sim.session.timerTime / 60).toFixed(1)} 分钟  ${(fit.length / 1024).toFixed(1)} KB`,
    );
  }
}

main().catch((error) => {
  console.error('错误:', error.message);
  process.exitCode = 1;
});

#!/usr/bin/env node
// Optional independent verification: decode a generated file with the official
// Garmin FIT SDK. The SDK is NOT bundled or required by this project (its
// licence forbids redistribution), so this script looks for an existing copy.
//
//   node scripts/verify-fitsdk.mjs out/demo.fit
//   FITSDK_PATH=/path/to/fitsdk node scripts/verify-fitsdk.mjs out/demo.fit

import path from 'node:path';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';

const require = createRequire(import.meta.url);

// Only relative / env-based lookups: an absolute path to somebody's home
// directory would leak a local layout and is useless to anyone else.
const CANDIDATES = [
  process.env.FITSDK_PATH,
  path.resolve('node_modules/@garmin/fitsdk'),
  path.resolve('../node_modules/@garmin/fitsdk'),
].filter(Boolean);

const sdkRoot = CANDIDATES.find((candidate) => existsSync(candidate));
if (!sdkRoot) {
  console.log('未找到 @garmin/fitsdk，跳过外部校验。');
  console.log('安装方式：npm install --no-save @garmin/fitsdk，或设置 FITSDK_PATH。');
  process.exit(0);
}

const { Decoder, Stream } = require(sdkRoot);
const target = process.argv[2] || 'out/demo.fit';
const buffer = require('node:fs').readFileSync(target);

const stream = Stream.fromBuffer(buffer);
const decoder = new Decoder(stream);
if (!decoder.isFIT()) {
  console.error('不是合法的 FIT 文件');
  process.exit(1);
}

const { messages, errors } = decoder.read();
if (errors && errors.length) {
  console.error('SDK 报错:', errors);
  process.exit(1);
}

const count = (name) => (messages[name] ? messages[name].length : 0);
const session = messages.sessionMesgs && messages.sessionMesgs[0];
const records = messages.recordMesgs || [];

if (!session) {
  console.error('SDK 没有解出 session 消息');
  process.exit(1);
}

console.log(`SDK 校验通过：${sdkRoot}`);
console.log(`文件: ${target} (${buffer.length} 字节)`);
console.log(
  `消息: fileId=${count('fileIdMesgs')} record=${count('recordMesgs')} ` +
    `lap=${count('lapMesgs')} session=${count('sessionMesgs')} activity=${count('activityMesgs')}`,
);
console.log(
  `session: sport=${session.sport} distance=${session.totalDistance?.toFixed?.(2)} m ` +
    `timer=${session.totalTimerTime?.toFixed?.(1)} s hr=${session.avgHeartRate}/${session.maxHeartRate} ` +
    `cal=${session.totalCalories} laps=${session.numLaps}`,
);
if (records.length) {
  // The SDK's profile keeps position_lat/long in semicircles (scale = 1), so
  // convert them here the same way Garmin apps do.
  const toDegrees = (semicircles) => (semicircles * 180) / 2 ** 31;
  const first = records[0];
  const last = records[records.length - 1];
  console.log(
    `record[0] t=${first.timestamp?.toISOString?.()} ` +
      `lat=${toDegrees(first.positionLat).toFixed(6)} lng=${toDegrees(first.positionLong).toFixed(6)} ` +
      `hr=${first.heartRate}`,
  );
  console.log(`record[last] t=${last.timestamp?.toISOString?.()} dist=${last.distance?.toFixed?.(1)}`);
}

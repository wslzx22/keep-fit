// Turn a simulation result into a FIT buffer.

import { FitEncoder } from '../fit/encoder.js';

export function buildFit(sim, options = {}) {
  const session = sim.session;
  const encoder = new FitEncoder();
  encoder.fileId({
    timeCreated: session.startTime,
    serialNumber: options.serialNumber ?? 0x51f17e2d,
  });
  encoder.event({ timestamp: session.startTime });
  for (const point of sim.records) encoder.record(point);
  encoder.event({ timestamp: session.endTime, eventType: 4 });
  for (const lap of sim.laps) encoder.lap(lap);
  encoder.session(session);
  encoder.activity({
    timestamp: session.endTime,
    totalTimerTime: session.timerTime,
    numSessions: 1,
  });
  return encoder.finish();
}

function pad(value) {
  return String(value).padStart(2, '0');
}

/** e.g. route-run-20261201-1905.fit (local time of the activity start). */
export function suggestFileName(sim, prefix = 'route') {
  const d = new Date((sim.session.startTime + 0) * 1000);
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `${prefix}-${sim.meta.mode}-${stamp}.fit`;
}

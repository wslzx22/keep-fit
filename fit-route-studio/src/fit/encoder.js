// Minimal FIT file writer: enough of the protocol to produce activity files
// that Garmin Connect / Strava / Coros accept.
//
// Layout: 14-byte header, definition + data messages, trailing CRC.
// Only little-endian files are produced.

import { BASE_TYPES, EVENT, EVENT_TYPE, FILE_TYPE_ACTIVITY, FIT_EPOCH, MESG, SEMICIRCLE } from './constants.js';
import { crc16 } from './crc.js';

/** Convert Date | ISO string | unix seconds | unix ms | FIT seconds to FIT seconds. */
export function toFitSeconds(value) {
  let unixMs;
  if (value === undefined || value === null) unixMs = Date.now();
  else if (value instanceof Date) unixMs = value.getTime();
  else if (typeof value === 'string') unixMs = Date.parse(value);
  else if (typeof value === 'number') {
    if (value > 1e11) unixMs = value; // unix milliseconds
    else if (value > 1e9) unixMs = value * 1000; // unix seconds
    else return Math.round(value); // already FIT seconds
  } else throw new TypeError(`unsupported time value: ${value}`);
  if (!Number.isFinite(unixMs)) throw new TypeError(`invalid time value: ${value}`);
  return Math.floor(unixMs / 1000) - FIT_EPOCH;
}

const MESSAGES = {
  fileId: {
    global: MESG.FILE_ID,
    fields: [
      { num: 0, type: 'enum' },
      { num: 1, type: 'uint16' },
      { num: 2, type: 'uint16' },
      { num: 3, type: 'uint32z' },
      { num: 4, type: 'uint32' },
    ],
  },
  event: {
    global: MESG.EVENT,
    fields: [
      { num: 253, type: 'uint32' },
      { num: 0, type: 'enum' },
      { num: 1, type: 'enum' },
      { num: 3, type: 'uint32' },
    ],
  },
  record: {
    global: MESG.RECORD,
    fields: [
      { num: 253, type: 'uint32' },
      { num: 0, type: 'sint32' },
      { num: 1, type: 'sint32' },
      { num: 2, type: 'uint16' },
      { num: 3, type: 'uint8' },
      { num: 4, type: 'uint8' },
      { num: 5, type: 'uint32' },
      { num: 6, type: 'uint16' },
      { num: 13, type: 'sint8' },
    ],
  },
  lap: {
    global: MESG.LAP,
    fields: [
      { num: 253, type: 'uint32' },
      { num: 2, type: 'uint32' },
      { num: 3, type: 'sint32' },
      { num: 4, type: 'sint32' },
      { num: 5, type: 'sint32' },
      { num: 6, type: 'sint32' },
      { num: 7, type: 'uint32' },
      { num: 8, type: 'uint32' },
      { num: 9, type: 'uint32' },
      { num: 11, type: 'uint16' },
      { num: 13, type: 'uint16' },
      { num: 14, type: 'uint16' },
      { num: 15, type: 'uint8' },
      { num: 16, type: 'uint8' },
      { num: 17, type: 'uint8' },
      { num: 18, type: 'uint8' },
      { num: 21, type: 'uint16' },
      { num: 22, type: 'uint16' },
    ],
  },
  session: {
    global: MESG.SESSION,
    fields: [
      { num: 253, type: 'uint32' },
      { num: 2, type: 'uint32' },
      { num: 3, type: 'sint32' },
      { num: 4, type: 'sint32' },
      { num: 5, type: 'enum' },
      { num: 6, type: 'enum' },
      { num: 7, type: 'uint32' },
      { num: 8, type: 'uint32' },
      { num: 9, type: 'uint32' },
      { num: 11, type: 'uint16' },
      { num: 14, type: 'uint16' },
      { num: 15, type: 'uint16' },
      { num: 16, type: 'uint8' },
      { num: 17, type: 'uint8' },
      { num: 18, type: 'uint8' },
      { num: 19, type: 'uint8' },
      { num: 22, type: 'uint16' },
      { num: 23, type: 'uint16' },
      { num: 25, type: 'uint16' },
      { num: 26, type: 'uint16' },
      { num: 168, type: 'sint32' }, // training_load_peak, scale 65536
      { num: 193, type: 'uint8' }, // workout_rpe, 0–100
    ],
  },
  activity: {
    global: MESG.ACTIVITY,
    fields: [
      { num: 253, type: 'uint32' },
      { num: 0, type: 'uint32' },
      { num: 1, type: 'uint16' },
      { num: 2, type: 'enum' },
      { num: 3, type: 'enum' },
      { num: 4, type: 'enum' },
    ],
  },
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export class FitEncoder {
  constructor(options = {}) {
    this.protocolVersion = options.protocolVersion ?? 0x10;
    this.profileVersion = options.profileVersion ?? 21178;
    this.parts = [];
    this.dataLength = 0;
    this.definitions = new Map();
    this.nextLocal = 0;
  }

  #push(buf) {
    this.parts.push(buf);
    this.dataLength += buf.length;
  }

  #write(buf, offset, type, value) {
    const spec = BASE_TYPES[type];
    if (!spec) throw new Error(`unknown base type: ${type}`);
    let v = value;
    if (v === null || v === undefined || Number.isNaN(v)) v = spec.invalid;
    switch (type) {
      case 'enum':
      case 'uint8':
      case 'uint8z':
        buf.writeUInt8(clamp(Math.round(v), 0, 255), offset);
        break;
      case 'sint8':
        buf.writeInt8(clamp(Math.round(v), -128, 127), offset);
        break;
      case 'uint16':
        buf.writeUInt16LE(clamp(Math.round(v), 0, 65535), offset);
        break;
      case 'uint32':
      case 'uint32z':
        buf.writeUInt32LE(clamp(Math.round(v), 0, 0xffffffff), offset);
        break;
      case 'sint32':
        buf.writeInt32LE(clamp(Math.round(v), -0x80000000, 0x7fffffff) | 0, offset);
        break;
      default:
        buf.writeUInt8(clamp(Math.round(v), 0, 255), offset);
    }
  }

  #define(key) {
    const cached = this.definitions.get(key);
    if (cached) return cached;
    const spec = MESSAGES[key];
    if (this.nextLocal > 15) throw new Error('too many local message types');
    const local = this.nextLocal;
    this.nextLocal += 1;
    const header = Buffer.alloc(6 + spec.fields.length * 3);
    header.writeUInt8(0x40 | local, 0);
    header.writeUInt8(0, 1); // reserved
    header.writeUInt8(0, 2); // little-endian
    header.writeUInt16LE(spec.global, 3);
    header.writeUInt8(spec.fields.length, 5);
    spec.fields.forEach((field, i) => {
      const base = BASE_TYPES[field.type];
      header.writeUInt8(field.num, 6 + i * 3);
      header.writeUInt8(base.size, 7 + i * 3);
      header.writeUInt8(base.code, 8 + i * 3);
    });
    this.#push(header);
    const definition = { ...spec, local };
    this.definitions.set(key, definition);
    return definition;
  }

  #emit(key, values) {
    const definition = this.#define(key);
    const size = 1 + definition.fields.reduce((sum, f) => sum + BASE_TYPES[f.type].size, 0);
    const data = Buffer.alloc(size);
    data.writeUInt8(definition.local, 0);
    let offset = 1;
    definition.fields.forEach((field, i) => {
      this.#write(data, offset, field.type, values[i]);
      offset += BASE_TYPES[field.type].size;
    });
    this.#push(data);
  }

  fileId({ timeCreated, manufacturer = 255, product = 1, serialNumber = 0x51f17e2d }) {
    this.#emit('fileId', [FILE_TYPE_ACTIVITY, manufacturer, product, serialNumber, toFitSeconds(timeCreated)]);
    return this;
  }

  event({ timestamp, event = EVENT.timer, eventType = EVENT_TYPE.start, data = 0 }) {
    this.#emit('event', [toFitSeconds(timestamp), event, eventType, data]);
    return this;
  }

  record(point) {
    this.#emit('record', [
      toFitSeconds(point.timestamp),
      Math.round(point.lat * SEMICIRCLE),
      Math.round(point.lng * SEMICIRCLE),
      Math.round((point.altitude + 500) * 5),
      Math.round(point.heartRate ?? 0),
      Math.round(point.cadence ?? 0),
      Math.round((point.distance ?? 0) * 100),
      Math.round((point.speed ?? 0) * 1000),
      Math.round(point.temperature ?? 0),
    ]);
    return this;
  }

  lap(lap) {
    this.#emit('lap', [
      toFitSeconds(lap.endTime),
      toFitSeconds(lap.startTime),
      Math.round(lap.startLat * SEMICIRCLE),
      Math.round(lap.startLng * SEMICIRCLE),
      Math.round(lap.endLat * SEMICIRCLE),
      Math.round(lap.endLng * SEMICIRCLE),
      Math.round(lap.elapsedTime * 1000),
      Math.round(lap.timerTime * 1000),
      Math.round(lap.distance * 100),
      Math.round(lap.calories ?? 0),
      Math.round((lap.avgSpeed ?? 0) * 1000),
      Math.round((lap.maxSpeed ?? 0) * 1000),
      Math.round(lap.avgHeartRate ?? 0),
      Math.round(lap.maxHeartRate ?? 0),
      Math.round(lap.avgCadence ?? 0),
      Math.round(lap.maxCadence ?? 0),
      Math.round(lap.ascent ?? 0),
      Math.round(lap.descent ?? 0),
    ]);
    return this;
  }

  session(session) {
    this.#emit('session', [
      toFitSeconds(session.endTime),
      toFitSeconds(session.startTime),
      Math.round(session.startLat * SEMICIRCLE),
      Math.round(session.startLng * SEMICIRCLE),
      session.sport,
      0, // sub_sport: generic
      Math.round(session.elapsedTime * 1000),
      Math.round(session.timerTime * 1000),
      Math.round(session.distance * 100),
      Math.round(session.calories ?? 0),
      Math.round((session.avgSpeed ?? 0) * 1000),
      Math.round((session.maxSpeed ?? 0) * 1000),
      Math.round(session.avgHeartRate ?? 0),
      Math.round(session.maxHeartRate ?? 0),
      Math.round(session.avgCadence ?? 0),
      Math.round(session.maxCadence ?? 0),
      Math.round(session.ascent ?? 0),
      Math.round(session.descent ?? 0),
      session.firstLapIndex ?? 0,
      session.numLaps ?? 1,
      session.trainingLoad == null ? undefined : Math.round(session.trainingLoad * 65536),
      session.feel == null ? undefined : Math.round(session.feel * 100 / 30),
    ]);
    return this;
  }

  activity({ timestamp, totalTimerTime, numSessions = 1, type = 0 }) {
    this.#emit('activity', [
      toFitSeconds(timestamp),
      Math.round(totalTimerTime * 1000),
      numSessions,
      type,
      EVENT.activity,
      EVENT_TYPE.stop_all,
    ]);
    return this;
  }

  finish() {
    const data = Buffer.concat(this.parts, this.dataLength);
    const header = Buffer.alloc(14);
    header.writeUInt8(14, 0);
    header.writeUInt8(this.protocolVersion, 1);
    header.writeUInt16LE(this.profileVersion, 2);
    header.writeUInt32LE(data.length, 4);
    header.write('.FIT', 8, 'latin1');
    header.writeUInt16LE(crc16(header.subarray(0, 12)), 12);

    const withoutCrc = Buffer.concat([header, data]);
    const out = Buffer.alloc(withoutCrc.length + 2);
    withoutCrc.copy(out, 0);
    out.writeUInt16LE(crc16(withoutCrc), withoutCrc.length);
    return out;
  }
}

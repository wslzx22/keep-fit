// Read-only FIT parser used by the test-suite and by `npm run verify`.
// It understands the messages this project emits plus general definition/data
// messages, so a produced file can be inspected without any Garmin SDK.

import { FIT_EPOCH } from './constants.js';
import { crc16 } from './crc.js';

const READERS = {
  0x00: { name: 'enum', size: 1, read: (b, o) => b.readUInt8(o) },
  0x01: { name: 'sint8', size: 1, read: (b, o) => b.readInt8(o) },
  0x02: { name: 'uint8', size: 1, read: (b, o) => b.readUInt8(o) },
  0x83: { name: 'sint16', size: 2, read: (b, o) => b.readInt16LE(o) },
  0x84: { name: 'uint16', size: 2, read: (b, o) => b.readUInt16LE(o) },
  0x85: { name: 'sint32', size: 4, read: (b, o) => b.readInt32LE(o) },
  0x86: { name: 'uint32', size: 4, read: (b, o) => b.readUInt32LE(o) },
  0x07: { name: 'string', size: 1, read: (b, o) => b[o] },
  0x88: { name: 'float32', size: 4, read: (b, o) => b.readFloatLE(o) },
  0x89: { name: 'float64', size: 8, read: (b, o) => b.readDoubleLE(o) },
  0x0a: { name: 'uint8z', size: 1, read: (b, o) => b.readUInt8(o) },
  0x8b: { name: 'uint16z', size: 2, read: (b, o) => b.readUInt16LE(o) },
  0x8c: { name: 'uint32z', size: 4, read: (b, o) => b.readUInt32LE(o) },
  0x0d: { name: 'byte', size: 1, read: (b, o) => b[o] },
};

/**
 * Parse a FIT file.
 * @param {Buffer} buffer
 * @returns {{header:{size:number,protocolVersion:number,profileVersion:number,dataSize:number,crc:number|null}, messages:Array<{local:number,globalNum:number,values:Record<number,number>}>}}
 */
export function decodeFit(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length < 12) throw new Error('FIT file too short');

  const headerSize = buffer.readUInt8(0);
  if (headerSize !== 12 && headerSize !== 14) throw new Error(`unsupported header size: ${headerSize}`);
  const protocolVersion = buffer.readUInt8(1);
  const profileVersion = buffer.readUInt16LE(2);
  const dataSize = buffer.readUInt32LE(4);
  const magic = buffer.subarray(8, 12).toString('latin1');
  if (magic !== '.FIT') throw new Error(`bad magic: ${JSON.stringify(magic)}`);

  const headerCrc = headerSize === 14 ? buffer.readUInt16LE(12) : null;
  if (headerCrc !== null) {
    const expected = crc16(buffer.subarray(0, 12));
    if (expected !== headerCrc) throw new Error(`header CRC mismatch: ${headerCrc} != ${expected}`);
  }

  const dataStart = headerSize;
  const dataEnd = dataStart + dataSize;
  if (dataEnd > buffer.length) throw new Error('truncated FIT data');
  const fileCrc = buffer.length >= dataEnd + 2 ? buffer.readUInt16LE(dataEnd) : null;
  if (fileCrc !== null) {
    const expected = crc16(buffer.subarray(0, dataEnd));
    if (expected !== fileCrc) throw new Error(`file CRC mismatch: ${fileCrc} != ${expected}`);
  }

  const messages = [];
  const definitions = new Map();
  let offset = dataStart;

  while (offset < dataEnd) {
    const header = buffer.readUInt8(offset);
    offset += 1;

    if (header & 0x40) {
      // Definition message.
      offset += 1; // reserved
      const littleEndian = buffer.readUInt8(offset) === 0;
      offset += 1;
      const globalNum = littleEndian ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
      offset += 2;
      const fieldCount = buffer.readUInt8(offset);
      offset += 1;
      const fields = [];
      for (let i = 0; i < fieldCount; i += 1) {
        const num = buffer.readUInt8(offset);
        const size = buffer.readUInt8(offset + 1);
        const baseType = buffer.readUInt8(offset + 2);
        offset += 3;
        fields.push({ num, size, baseType });
      }
      if (header & 0x20) {
        const devCount = buffer.readUInt8(offset);
        offset += 1 + devCount * 3;
      }
      definitions.set(header & 0x0f, { globalNum, fields });
      continue;
    }

    if (header & 0x80) throw new Error('compressed timestamp headers are not supported');

    const local = header & 0x0f;
    const definition = definitions.get(local);
    if (!definition) throw new Error(`data message for undefined local type ${local}`);

    const values = {};
    for (const field of definition.fields) {
      const reader = READERS[field.baseType];
      if (reader) values[field.num] = reader.read(buffer, offset);
      offset += field.size;
    }
    messages.push({ local, globalNum: definition.globalNum, values });
  }

  return {
    header: { size: headerSize, protocolVersion, profileVersion, dataSize, crc: headerCrc },
    messages,
  };
}

/** Convenience: filter messages by global number. */
export function messagesOf(decoded, globalNum) {
  return decoded.messages.filter((m) => m.globalNum === globalNum);
}

/** FIT seconds -> unix milliseconds. */
export function fitTimeToDate(fitSeconds) {
  return new Date((fitSeconds + FIT_EPOCH) * 1000);
}

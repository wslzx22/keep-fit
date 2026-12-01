// Garmin FIT CRC-16 (CRC-16/ARC style, reflected, polynomial 0xA001).
// This is the checksum used both for the 12-byte header and for the whole file.
//
// The table below is the standard CRC-16 table published in the public FIT
// protocol documentation (Garmin FIT SDK: "FIT Protocol" / CRC section) and is
// reproduced here verbatim so this encoder stays dependency-free and auditable.
// It is therefore public-protocol data, not code taken from any third-party
// implementation: table per the public FIT protocol documentation.
//
// Cross-check in tests: test/crc.test.js compares this table against a bitwise
// CRC-16 computation, so any transcription error is caught immediately.

const TABLE = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401,
  0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400,
];

/**
 * @param {Uint8Array} bytes
 * @param {number} [crc] running checksum, 0 for a fresh calculation
 * @returns {number} 16-bit checksum
 */
export function crc16(bytes, crc = 0) {
  let sum = crc & 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    let tmp = TABLE[sum & 0xf];
    sum = (sum >> 4) & 0x0fff;
    sum = sum ^ tmp ^ TABLE[byte & 0xf];
    tmp = TABLE[sum & 0xf];
    sum = (sum >> 4) & 0x0fff;
    sum = sum ^ tmp ^ TABLE[(byte >> 4) & 0xf];
  }
  return sum & 0xffff;
}

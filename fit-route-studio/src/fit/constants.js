// FIT protocol constants used by this project.
// Values come from the public FIT profile documentation; only the subset this
// project writes is listed.

// Seconds between the Unix epoch (1970-01-01) and the FIT epoch (1989-12-31).
export const FIT_EPOCH = 631065600;

// Degrees <-> semicircles: deg * 2^31 / 180.
export const SEMICIRCLE = (2 ** 31) / 180;

export const BASE_TYPES = {
  enum: { code: 0x00, size: 1, invalid: 0xff },
  sint8: { code: 0x01, size: 1, invalid: 0x7f },
  uint8: { code: 0x02, size: 1, invalid: 0xff },
  uint16: { code: 0x84, size: 2, invalid: 0xffff },
  sint32: { code: 0x85, size: 4, invalid: 0x7fffffff },
  uint32: { code: 0x86, size: 4, invalid: 0xffffffff },
  uint8z: { code: 0x0a, size: 1, invalid: 0 },
  uint32z: { code: 0x8c, size: 4, invalid: 0 },
};

// Global message numbers.
export const MESG = {
  FILE_ID: 0,
  SESSION: 18,
  LAP: 19,
  RECORD: 20,
  EVENT: 21,
  ACTIVITY: 34,
};

// Sport enum values.
export const SPORTS = {
  generic: 0,
  running: 1,
  cycling: 2,
  walking: 11,
  hiking: 17,
  e_biking: 21,
};

// Event enum values.
export const EVENT = {
  timer: 0,
  session: 8,
  lap: 9,
  activity: 26,
};

// Event type enum values.
export const EVENT_TYPE = {
  start: 0,
  stop: 1,
  stop_all: 4,
};

// File type enum value for activity files.
export const FILE_TYPE_ACTIVITY = 4;

'use strict';

/**
 * Inverse of src/encoder.js — decodes the binary forward-payload back to
 * { meta, records } JSON. Walks the buffer with a cursor; throws on any
 * length / checksum / magic mismatch so corruption is caught early.
 */

const {
  CONSTRAINTS,
  GENDER,
  SAMPLE_TEMPERATURE,
  REGISTRATION_METHOD,
  REGISTRATION_TYPE,
  REPORT_STATUS,
  PAYLOAD_FORMAT,
} = require('./constraints');

const GENDER_REV = invert(GENDER);
const SAMPLE_TEMPERATURE_REV = invert(SAMPLE_TEMPERATURE);
const REGISTRATION_METHOD_REV = invert(REGISTRATION_METHOD);
const REGISTRATION_TYPE_REV = invert(REGISTRATION_TYPE);
const REPORT_STATUS_REV = invert(REPORT_STATUS);

function invert(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[v] = k;
  return out;
}

function bcdDecode(buf) {
  let out = '';
  for (const b of buf) {
    const hi = (b >> 4) & 0xf;
    const lo = b & 0xf;
    if (hi !== 0xf) out += String(hi);
    if (lo !== 0xf) out += String(lo);
  }
  return out;
}

function bitmaskDecode(buf, maxBits) {
  const out = [];
  for (let bit = 0; bit < maxBits; bit++) {
    const byte = buf[bit >> 3];
    if (byte === undefined) break;
    if (byte & (1 << (bit & 7))) out.push(bit);
  }
  return out;
}

function unpackEnumByte(byte) {
  const g = (byte >> 6) & 0x3;
  const t = (byte >> 2) & 0xf;
  const m = (byte >> 1) & 0x1;
  const r = byte & 0x1;
  return {
    gender: GENDER_REV[g] ?? 'Unknown',
    sampleTemperature: SAMPLE_TEMPERATURE_REV[t] ?? `Unknown(${t})`,
    registrationMethod: REGISTRATION_METHOD_REV[m] ?? `Unknown(${m})`,
    registrationType: REGISTRATION_TYPE_REV[r] ?? `Unknown(${r})`,
  };
}

function xorChecksum(buf) {
  let chk = 0;
  for (const x of buf) chk ^= x;
  return chk & 0xff;
}

function isoDateFromDays(days) {
  const ms = Date.UTC(1900, 0, 1) + days * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

function isoFromEpochSeconds(sec) {
  return new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function decodeHeader(buf) {
  if (buf.length < 22) throw new Error(`header too short: ${buf.length} B`);
  const magic = buf.readUInt16LE(0);
  if (magic !== PAYLOAD_FORMAT.MAGIC) {
    throw new Error(`bad magic 0x${magic.toString(16)} (expected 0x${PAYLOAD_FORMAT.MAGIC.toString(16)})`);
  }
  const expectedChk = xorChecksum(buf.subarray(0, 21));
  if (expectedChk !== buf[21]) {
    throw new Error(`header checksum mismatch: got ${buf[21]}, expected ${expectedChk}`);
  }
  const direction = buf.readUInt8(2);
  const recordCount = buf.readUInt8(3);
  const labId = buf.readUInt16LE(4);
  const tenantId = buf.readUInt16LE(6);
  const templateId = buf.readUInt16LE(8);
  const reportStatusCode = buf.readUInt8(10);
  const dictionaryVersions = Array.from(buf.subarray(11, 17));
  const trayTimestamp = buf.readUInt32LE(17);
  return {
    magic,
    direction: direction === PAYLOAD_FORMAT.DIRECTION_FORWARD ? 'forward'
      : direction === PAYLOAD_FORMAT.DIRECTION_REVERSE ? 'reverse'
      : `unknown(${direction})`,
    recordCount,
    labId,
    tenantId,
    templateId,
    reportStatus: REPORT_STATUS_REV[reportStatusCode] ?? `Unknown(${reportStatusCode})`,
    reportStatusCode,
    dictionaryVersions,
    trayTimestamp,
    trayTimestampIso: isoFromEpochSeconds(trayTimestamp),
  };
}

function decodeRecord(buf, startOffset) {
  let o = startOffset;
  const recordLen = buf.readUInt8(o); o += 1;
  const bodyStart = o;
  const bodyEnd = bodyStart + recordLen - 1; // last byte of body is the checksum
  if (bodyEnd > buf.length) throw new Error(`record overruns buffer at offset ${startOffset}`);

  const nameLen = buf.readUInt8(o); o += 1;
  const name = buf.subarray(o, o + nameLen).toString('ascii'); o += nameLen;

  const phone = bcdDecode(buf.subarray(o, o + 5)); o += 5;
  const sampleId = bcdDecode(buf.subarray(o, o + 4)); o += 4;
  const patientId = bcdDecode(buf.subarray(o, o + 4)); o += 4;
  const visitId = bcdDecode(buf.subarray(o, o + 4)); o += 4;

  const uhidLen = buf.readUInt8(o); o += 1;
  const uhid = bcdDecode(buf.subarray(o, o + uhidLen)); o += uhidLen;

  const abhaId = bcdDecode(buf.subarray(o, o + 7)); o += 7;

  const abhaNumberLen = buf.readUInt8(o); o += 1;
  const abhaNumber = buf.subarray(o, o + abhaNumberLen).toString('ascii'); o += abhaNumberLen;

  const crNoLen = buf.readUInt8(o); o += 1;
  const crNo = bcdDecode(buf.subarray(o, o + crNoLen)); o += crNoLen;

  const dobDays = buf.readUInt16LE(o); o += 2;
  const enumByte = buf.readUInt8(o); o += 1;
  const collectedOnSec = buf.readUInt32LE(o); o += 4;
  const processedAt = buf.readUInt16LE(o); o += 2;
  const collectedAt = buf.readUInt16LE(o); o += 2;
  o += 2; // encoder's `fixed` buffer is allocated 13 B but only writes 11 — skip the 2 padding bytes

  const tests = bitmaskDecode(buf.subarray(o, o + 2), CONSTRAINTS.MAX_TESTS); o += 2;
  const parameters = bitmaskDecode(buf.subarray(o, o + 16), CONSTRAINTS.MAX_PARAMETERS); o += 16;

  const storedChecksum = buf.readUInt8(o); o += 1;
  const computed = xorChecksum(buf.subarray(bodyStart, bodyEnd));
  if (computed !== storedChecksum) {
    throw new Error(`record checksum mismatch at offset ${startOffset}: got ${storedChecksum}, expected ${computed}`);
  }
  if (o - bodyStart !== recordLen) {
    throw new Error(`record length mismatch at offset ${startOffset}: declared ${recordLen}, consumed ${o - bodyStart}`);
  }

  return {
    record: {
      name,
      phone,
      sampleId,
      patientId,
      visitId,
      uhid,
      abhaId,
      abhaNumber,
      crNo,
      dob: isoDateFromDays(dobDays),
      ...unpackEnumByte(enumByte),
      collectedOn: isoFromEpochSeconds(collectedOnSec),
      processedAt,
      collectedAt,
      tests,
      parameters,
    },
    nextOffset: o,
  };
}

function decodePayload(buf) {
  const meta = decodeHeader(buf.subarray(0, 22));
  const records = [];
  let offset = 22;
  for (let i = 0; i < meta.recordCount; i++) {
    const { record, nextOffset } = decodeRecord(buf, offset);
    records.push(record);
    offset = nextOffset;
  }
  if (offset !== buf.length) {
    throw new Error(`trailing ${buf.length - offset} B after ${records.length} records`);
  }
  return { meta, records };
}

module.exports = {
  bcdDecode,
  bitmaskDecode,
  unpackEnumByte,
  decodeHeader,
  decodeRecord,
  decodePayload,
};

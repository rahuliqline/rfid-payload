'use strict';

/**
 * Inverse of src/encoder.js — decodes the binary forward-payload back to
 * { meta, records } JSON. Walks the buffer with a cursor; throws on any
 * length / checksum / magic mismatch so corruption is caught early.
 */

const {
  CONSTRAINTS,
  SALUTATION,
  GENDER,
  REGISTRATION_METHOD,
  REGISTRATION_TYPE,
  REPORT_STATUS,
  PAYLOAD_FORMAT,
} = require('./constraints');

const SALUTATION_REV = invert(SALUTATION);
const GENDER_REV = invert(GENDER);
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
  if (buf.length < 23) throw new Error(`header too short: ${buf.length} B`);
  const magic = buf.readUInt16LE(0);
  if (magic !== PAYLOAD_FORMAT.MAGIC) {
    throw new Error(`bad magic 0x${magic.toString(16)} (expected 0x${PAYLOAD_FORMAT.MAGIC.toString(16)})`);
  }
  const expectedChk = xorChecksum(buf.subarray(0, 22));
  if (expectedChk !== buf[22]) {
    throw new Error(`header checksum mismatch: got ${buf[22]}, expected ${expectedChk}`);
  }
  const direction = buf.readUInt8(2);
  const recordCount = buf.readUInt8(3);
  const labId = buf.readUInt16LE(4);
  const tenantId = Number(bcdDecode(buf.subarray(6, 9))); // 3 B BCD
  const templateId = buf.readUInt16LE(9);
  const reportStatusCode = buf.readUInt8(11);
  const dictionaryVersions = Array.from(buf.subarray(12, 18));
  const trayTimestamp = buf.readUInt32LE(18);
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

  const salutationCode = buf.readUInt8(o); o += 1;
  const genderCode = buf.readUInt8(o); o += 1;

  const phone = bcdDecode(buf.subarray(o, o + 5)); o += 5;
  const sampleId = bcdDecode(buf.subarray(o, o + 4)); o += 4;
  const patientId = bcdDecode(buf.subarray(o, o + 4)); o += 4;
  const visitId = bcdDecode(buf.subarray(o, o + 4)); o += 4;
  const uhid = bcdDecode(buf.subarray(o, o + 10)); o += 10;

  const dobDays = buf.readUInt16LE(o); o += 2;

  const registrationMethodCode = buf.readUInt8(o); o += 1;
  const registrationTypeCode = buf.readUInt8(o); o += 1;

  const doctor = bcdDecode(buf.subarray(o, o + 5)); o += 5;

  const collectedOnSec = buf.readUInt32LE(o); o += 4;
  const processedAt = buf.readUInt16LE(o); o += 2;
  const collectedAt = buf.readUInt16LE(o); o += 2;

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
      salutation: SALUTATION_REV[salutationCode] ?? `Unknown(${salutationCode})`,
      gender: GENDER_REV[genderCode] ?? 'Unknown',
      phone,
      sampleId,
      patientId,
      visitId,
      uhid,
      dob: isoDateFromDays(dobDays),
      registrationMethod: REGISTRATION_METHOD_REV[registrationMethodCode] ?? `Unknown(${registrationMethodCode})`,
      registrationType: REGISTRATION_TYPE_REV[registrationTypeCode] ?? `Unknown(${registrationTypeCode})`,
      doctor,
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
  const meta = decodeHeader(buf.subarray(0, 23));
  const records = [];
  let offset = 23;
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
  decodeHeader,
  decodeRecord,
  decodePayload,
};

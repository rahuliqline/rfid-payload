'use strict';

/**
 * Binary encoder for the forward (source -> destination) RFID payload.
 *
 * Layout
 * ------
 * Header (22 bytes, written once per tray):
 *   magic(2) direction(1) recordCount(1) labId(2) tenantId(2) templateId(2)
 *   reportStatus(1) dictVersions(6) trayTimestamp(4) headerChecksum(1)
 *
 * Per-sample record (variable length, x48):
 *   recordLength(1)
 *   nameLen(1) name(ascii)
 *   phone(5 BCD)
 *   sampleId(4 BCD) patientId(4 BCD) visitId(4 BCD)
 *   uhidLen(1) uhid(BCD)
 *   abhaId(7 BCD)
 *   abhaNumberLen(1) abhaNumber(ascii)
 *   crNoLen(1) crNo(BCD)
 *   dob(2)  enumByte(1)  collectedOn(4)  processedAt(2)  collectedAt(2)
 *   testBitmask(2)  parameterBitmask(16)
 *   recordChecksum(1)
 */

const {
  CONSTRAINTS,
  GENDER,
  SAMPLE_TEMPERATURE,
  REGISTRATION_METHOD,
  REGISTRATION_TYPE,
  DICTIONARY_VERSIONS,
  PAYLOAD_FORMAT,
} = require('./constraints');

/** Pack a string of decimal digits into BCD (4 bits per digit). Odd length padded with 0xF. */
function bcdEncode(digits) {
  const d = String(digits);
  const padded = d.length % 2 ? d + 'F' : d;
  const out = Buffer.alloc(padded.length / 2);
  for (let i = 0; i < padded.length; i += 2) {
    const hi = padded[i] === 'F' ? 0xf : Number(padded[i]);
    const lo = padded[i + 1] === 'F' ? 0xf : Number(padded[i + 1]);
    out[i / 2] = (hi << 4) | lo;
  }
  return out;
}

/** Build a little-endian bit-field buffer of `byteLen` bytes from an array of set bit indices. */
function bitmask(setBits, byteLen) {
  const buf = Buffer.alloc(byteLen);
  for (const bit of setBits) {
    const byteIndex = bit >> 3;
    const bitIndex = bit & 7;
    if (byteIndex < byteLen) buf[byteIndex] |= 1 << bitIndex;
  }
  return buf;
}

/** Pack the four small enums into one byte. */
function packEnumByte({ gender, sampleTemperature, registrationMethod, registrationType }) {
  const g = GENDER[gender] ?? GENDER.Unknown; // 2 bits
  const t = SAMPLE_TEMPERATURE[sampleTemperature] ?? 0; // 4 bits
  const m = REGISTRATION_METHOD[registrationMethod] ?? 0; // 1 bit
  const r = REGISTRATION_TYPE[registrationType] ?? 0; // 1 bit
  return ((g & 0x3) << 6) | ((t & 0xf) << 2) | ((m & 0x1) << 1) | (r & 0x1);
}

/** XOR checksum across a buffer. */
function xorChecksum(buf) {
  let chk = 0;
  for (const x of buf) chk ^= x;
  return chk & 0xff;
}

/** Days from 1900-01-01 to a YYYY-MM-DD string (fits uint16 through year 2079). */
function daysSince1900(isoDate) {
  const epoch = Date.UTC(1900, 0, 1);
  const d = new Date(isoDate + 'T00:00:00Z').getTime();
  return Math.max(0, Math.floor((d - epoch) / 86400000));
}

/** Unix epoch seconds from an ISO datetime string. */
function epochSeconds(isoDateTime) {
  return Math.floor(new Date(isoDateTime).getTime() / 1000) >>> 0;
}

function encodeRecord(rec) {
  const parts = [];

  const name = Buffer.from(rec.name.slice(0, CONSTRAINTS.NAME_MAX_CHARS), 'ascii');
  parts.push(Buffer.from([name.length]), name);

  parts.push(bcdEncode(rec.phone)); // 5
  parts.push(bcdEncode(rec.sampleId)); // 4
  parts.push(bcdEncode(rec.patientId)); // 4
  parts.push(bcdEncode(rec.visitId)); // 4

  const uhid = bcdEncode(rec.uhid);
  parts.push(Buffer.from([uhid.length]), uhid);

  parts.push(bcdEncode(rec.abhaId)); // 7

  const abhaNumber = Buffer.from(rec.abhaNumber.slice(0, CONSTRAINTS.ABHA_NUMBER_MAX_CHARS), 'ascii');
  parts.push(Buffer.from([abhaNumber.length]), abhaNumber);

  const crNo = bcdEncode(rec.crNo);
  parts.push(Buffer.from([crNo.length]), crNo);

  const fixed = Buffer.alloc(2 + 1 + 4 + 2 + 2 + 2);
  let o = 0;
  fixed.writeUInt16LE(daysSince1900(rec.dob), o); o += 2;
  fixed.writeUInt8(packEnumByte(rec), o); o += 1;
  fixed.writeUInt32LE(epochSeconds(rec.collectedOn), o); o += 4;
  fixed.writeUInt16LE(rec.processedAt, o); o += 2;
  fixed.writeUInt16LE(rec.collectedAt, o); o += 2;
  parts.push(fixed);

  parts.push(bitmask(rec.tests, 2)); // 12-bit test bitmask -> 2 bytes
  parts.push(bitmask(rec.parameters, 16)); // 127-bit parameter bitmask -> 16 bytes

  const body = Buffer.concat(parts);
  const withChecksum = Buffer.concat([body, Buffer.from([xorChecksum(body)])]);
  // prefix with record length (length of everything after this byte)
  return Buffer.concat([Buffer.from([withChecksum.length]), withChecksum]);
}

function encodeHeader(meta) {
  const h = Buffer.alloc(22);
  let o = 0;
  h.writeUInt16LE(PAYLOAD_FORMAT.MAGIC, o); o += 2;
  h.writeUInt8(PAYLOAD_FORMAT.DIRECTION_FORWARD, o); o += 1;
  h.writeUInt8(meta.recordCount, o); o += 1;
  h.writeUInt16LE(meta.labId, o); o += 2;
  h.writeUInt16LE(meta.tenantId, o); o += 2;
  h.writeUInt16LE(meta.templateId, o); o += 2;
  h.writeUInt8(meta.reportStatus, o); o += 1;
  for (const v of DICTIONARY_VERSIONS) { h.writeUInt8(v, o); o += 1; } // 6 bytes
  h.writeUInt32LE(meta.trayTimestamp, o); o += 4;
  h.writeUInt8(xorChecksum(h.subarray(0, 21)), 21);
  return h;
}

/** Serialize the full forward payload: header + 48 records. */
function encodePayload(records, meta) {
  const header = encodeHeader({ ...meta, recordCount: records.length });
  const recordBuffers = records.map(encodeRecord);
  return Buffer.concat([header, ...recordBuffers]);
}

module.exports = {
  bcdEncode,
  bitmask,
  packEnumByte,
  xorChecksum,
  daysSince1900,
  epochSeconds,
  encodeRecord,
  encodeHeader,
  encodePayload,
};

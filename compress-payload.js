'use strict';

/**
 * compress-payload.js
 * -------------------
 * Builds a forward (source -> destination) RFID tray payload, encodes it into the
 * compact binary format, compresses it with several algorithms, and reports actual
 * byte counts against the 3.5 KB chip limit. Also demonstrates AES-256-GCM encryption
 * overhead (compress THEN encrypt).
 *
 * Usage:
 *   node compress-payload.js                       # default: max-size, uniform panels
 *   node compress-payload.js --scenario=typical    # realistic field lengths
 *   node compress-payload.js --scenario=max --panels=mixed
 *   node compress-payload.js --scenario=max --out=payload.bin   # write compressed+encrypted blob
 *
 * Built-in compressors only (Node `zlib`): DEFLATE, GZIP, Brotli. No external deps.
 */

const zlib = require('zlib');
const crypto = require('crypto');
const fs = require('fs');

const { encodePayload } = require('./src/encoder');
const { makeTray } = require('./src/sample-data');
const { CHIP_LIMIT_BYTES } = require('./src/constraints');

// ----- parse args -----
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  })
);
const scenario = args.scenario === 'typical' ? 'typical' : 'max';
const uniformPanel = args.panels !== 'mixed';

// ----- build + encode -----
const { records, meta } = makeTray({ scenario, uniformPanel });
const raw = encodePayload(records, meta);

// ----- compressors -----
const deflate = zlib.deflateRawSync(raw, { level: 9 });
const gzip = zlib.gzipSync(raw, { level: 9 });
const brotli = zlib.brotliCompressSync(raw, {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
  },
});

// ----- pick the smallest that fits, then encrypt -----
const candidates = [
  ['DEFLATE (raw, level 9)', deflate],
  ['GZIP (level 9)', gzip],
  ['Brotli (quality 11)', brotli],
];
candidates.sort((a, b) => a[1].length - b[1].length);
const [bestName, bestBuf] = candidates[0];

// AES-256-GCM: compress THEN encrypt. Overhead = 12-byte IV + 16-byte tag = 28 bytes.
const key = crypto.randomBytes(32);
const iv = crypto.randomBytes(12);
const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
const ciphertext = Buffer.concat([cipher.update(bestBuf), cipher.final()]);
const tag = cipher.getAuthTag();
const encryptedBlob = Buffer.concat([iv, tag, ciphertext]); // what you'd write to the chip

// ----- report -----
const fits = (n) => (n <= CHIP_LIMIT_BYTES ? 'FITS' : `${n - CHIP_LIMIT_BYTES} B OVER`);
const pct = (n) => `${(100 * (1 - n / raw.length)).toFixed(1)}%`;
const pad = (s, n) => String(s).padEnd(n);
const padNum = (s, n) => String(s).padStart(n);

console.log('');
console.log('RFID Forward Payload — Build & Compress');
console.log('='.repeat(64));
console.log(`Scenario        : ${scenario === 'max' ? 'MAX size (all fields at constraint maximum)' : 'TYPICAL field lengths'}`);
console.log(`Panels          : ${uniformPanel ? 'uniform (same tests/params across 48 samples)' : 'mixed (different per sample)'}`);
console.log(`Samples         : ${records.length}`);
console.log(`Chip limit      : ${CHIP_LIMIT_BYTES} bytes (3.5 KB)`);
console.log('');
console.log(`${pad('Method', 26)}${padNum('Bytes', 8)}${padNum('Reduction', 12)}${padNum('vs chip', 12)}`);
console.log('-'.repeat(64));
console.log(`${pad('Raw (uncompressed)', 26)}${padNum(raw.length, 8)}${padNum('—', 12)}${padNum(fits(raw.length), 12)}`);
for (const [name, buf] of candidates) {
  console.log(`${pad(name, 26)}${padNum(buf.length, 8)}${padNum(pct(buf.length), 12)}${padNum(fits(buf.length), 12)}`);
}
console.log('-'.repeat(64));
console.log(`Best fit        : ${bestName} -> ${bestBuf.length} B`);
console.log('');
console.log('Encryption (AES-256-GCM, applied AFTER compression):');
console.log(`  compressed     : ${bestBuf.length} B`);
console.log(`  + IV (12) + tag (16) overhead = 28 B`);
console.log(`  encrypted blob : ${encryptedBlob.length} B  ${fits(encryptedBlob.length)}`);
console.log('');

// ----- sanity: decompress + decrypt round-trip -----
const decipher = crypto.createDecipheriv('aes-256-gcm', key, encryptedBlob.subarray(0, 12));
decipher.setAuthTag(encryptedBlob.subarray(12, 28));
const decrypted = Buffer.concat([decipher.update(encryptedBlob.subarray(28)), decipher.final()]);
let restored;
if (bestName.startsWith('DEFLATE')) restored = zlib.inflateRawSync(decrypted);
else if (bestName.startsWith('GZIP')) restored = zlib.gunzipSync(decrypted);
else restored = zlib.brotliDecompressSync(decrypted);
const roundTripOk = restored.equals(raw);
console.log(`Round-trip (decrypt + decompress) restores original : ${roundTripOk ? 'OK' : 'FAILED'}`);

// ----- per-field raw size breakdown of one record -----
console.log('');
console.log('First record raw size breakdown:');
const r0 = require('./src/encoder').encodeRecord(records[0]);
console.log(`  encoded record length : ${r0.length} B`);
console.log(`  header length         : 22 B`);
console.log('');

// ----- optional write -----
if (args.out) {
  const outPath = String(args.out);
  fs.writeFileSync(outPath, encryptedBlob);
  fs.writeFileSync(outPath + '.raw', raw);
  console.log(`Wrote encrypted blob -> ${outPath} (${encryptedBlob.length} B)`);
  console.log(`Wrote raw payload   -> ${outPath}.raw (${raw.length} B)`);
  console.log('');
}

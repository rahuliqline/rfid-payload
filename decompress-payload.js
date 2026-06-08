'use strict';

/**
 * decompress-payload.js
 * ---------------------
 * Inverse of compress-payload.js (the compress + decode half — decryption of the
 * .bin blob would require the per-run AES key, which compress-payload does not
 * persist).
 *
 * Reads a compressed payload from ./exports (auto-detects .br / .deflate / .gz)
 * or a raw .raw / .bin.raw file, runs the matching decompressor, then decodes
 * the binary into { meta, records } and writes the JSON next to the input.
 *
 * Usage:
 *   node decompress-payload.js                              # defaults to exports/payload-max.bin.br
 *   node decompress-payload.js --in=exports/payload-max.bin.br
 *   node decompress-payload.js --in=exports/payload-max.bin.raw
 *   node decompress-payload.js --in=exports/payload-max.bin.br --out=decoded.json
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const { decodePayload } = require('./src/decoder');

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  })
);

const inPath = path.resolve(
  String(args.in || path.join(__dirname, 'exports', 'payload-max.bin.br'))
);
if (!fs.existsSync(inPath)) {
  console.error(`input not found: ${inPath}`);
  process.exit(1);
}

const buf = fs.readFileSync(inPath);
const ext = path.extname(inPath).toLowerCase();

let raw;
let method;
if (ext === '.br') {
  raw = zlib.brotliDecompressSync(buf);
  method = 'Brotli';
} else if (ext === '.deflate') {
  raw = zlib.inflateRawSync(buf);
  method = 'DEFLATE (raw)';
} else if (ext === '.gz') {
  raw = zlib.gunzipSync(buf);
  method = 'GZIP';
} else if (ext === '.raw' || inPath.endsWith('.bin.raw')) {
  raw = buf;
  method = 'none (already raw)';
} else if (ext === '.bin') {
  console.error(
    `${path.basename(inPath)} is the AES-256-GCM encrypted blob.\n` +
    `compress-payload.js generates a fresh random key per run and does not persist it,\n` +
    `so this file cannot be decrypted standalone. Point --in at the matching .br / .deflate / .gz instead.`
  );
  process.exit(2);
} else {
  console.error(`unknown extension "${ext}" — expected .br / .deflate / .gz / .raw`);
  process.exit(1);
}

const decoded = decodePayload(raw);

const outPath = args.out
  ? (path.isAbsolute(String(args.out)) ? String(args.out) : path.join(__dirname, String(args.out)))
  : inPath.replace(/\.(br|deflate|gz|raw)$/i, '') + '.decoded.json';

fs.mkdirSync(path.dirname(outPath), { recursive: true });

const out = {
  source: path.relative(process.cwd(), inPath),
  decompressedFrom: method,
  compressedBytes: buf.length,
  rawBytes: raw.length,
  decodedAt: new Date().toISOString(),
  meta: decoded.meta,
  records: decoded.records,
};
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));

console.log('');
console.log('RFID Forward Payload — Decompress & Decode');
console.log('='.repeat(64));
console.log(`Source         : ${path.relative(process.cwd(), inPath)}`);
console.log(`Decompressor   : ${method}`);
console.log(`Compressed     : ${buf.length} B`);
console.log(`Raw (decoded)  : ${raw.length} B`);
console.log(`Records        : ${decoded.records.length}  (header says ${decoded.meta.recordCount})`);
console.log(`Direction      : ${decoded.meta.direction}`);
console.log(`Lab / Tenant   : ${decoded.meta.labId} / ${decoded.meta.tenantId}`);
console.log(`Tray timestamp : ${decoded.meta.trayTimestampIso}`);
console.log(`Wrote JSON     -> ${path.relative(process.cwd(), outPath)} (${fs.statSync(outPath).size} B)`);
console.log('');

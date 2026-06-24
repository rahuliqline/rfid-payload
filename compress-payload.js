'use strict';

/**
 * compress-payload.js
 * -------------------
 * Builds a forward (source -> destination) RFID tray payload, encodes it into the
 * compact binary format, compresses it with several algorithms, and reports actual
 * byte counts against the 3.5 KB chip limit. Also demonstrates AES-256-GCM encryption
 * overhead (compress THEN encrypt).
 *
 * By default it runs BOTH halves: compress (build -> encode -> compress -> encrypt) and
 * decompress (decrypt -> decompress -> decode). Use the flags to run only one half:
 *
 *   --compress     only build/encode/compress/encrypt; write inputs/ + outputs/ JSON
 *   --decompress   only read outputs/output-<stem>.json and decrypt/decompress/decode it
 *                  (self-contained: needs a prior --compress run for that stem)
 *
 * Usage:
 *   node compress-payload.js                       # default: max-size, uniform panels, both halves
 *   node compress-payload.js --compress            # compress half only
 *   node compress-payload.js --decompress          # decompress half only
 *   node compress-payload.js --scenario=typical
 *   node compress-payload.js --scenario=max --panels=mixed
 *   node compress-payload.js --scenario=max --out=payload.bin   # also write compressed+encrypted blob
 *
 * Built-in compressors only (Node `zlib`): DEFLATE, GZIP, Brotli. No external deps.
 */

const zlib = require('zlib');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { encodePayload, encodeRecord } = require('./src/encoder');
const { decodePayload } = require('./src/decoder');
const { makeTray } = require('./src/sample-data');
const { CHIP_LIMIT_BYTES } = require('./src/constraints');
const { fragmentPayload, reconstructPayload, methodCode, methodName } = require('./src/fragment');

// ----- parse args -----
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  })
);
const scenario = args.scenario === 'typical' ? 'typical' : 'max';
const uniformPanel = args.panels !== 'mixed';

// ----- MCU chunk alignment: --align=32|64 (default 64), optional --frame=<bytes> -----
const alignment = args.align === '32' || args.align === 32 ? 32 : 64;
const frameSize = args.frame ? Number(args.frame) : undefined; // undefined -> module default

// ----- Provisioned AES key (shared secret, deterministic on both sides) -----
// In a real deployment the source lab and the destination reader are provisioned
// with the SAME key out-of-band. The key is resolved identically on compress and
// decompress, so the same data is recovered without ever transmitting the key:
//
//   1. --key=<base64>            an explicit 32-byte raw key
//   2. --passphrase=<text>       (or RFID_AES_PASSPHRASE) -> scrypt -> 32-byte key
//   3. built-in demo passphrase  so the demo round-trips out of the box
//
// scrypt + a fixed app salt makes the passphrase -> key mapping deterministic,
// so both labs derive the identical key from the same passphrase.
const KEY_KDF_SALT = Buffer.from('rfid-payload/aes-256-gcm/v1'); // fixed provisioning salt
const DEMO_PASSPHRASE = 'rfid-demo-shared-key'; // stand-in for a provisioned secret

function provisionKey() {
  const b64 = args.key || process.env.RFID_AES_KEY;
  if (b64) {
    const k = Buffer.from(String(b64), 'base64');
    if (k.length !== 32) {
      console.error(`AES key must be 32 bytes (base64); got ${k.length} bytes.`);
      process.exit(1);
    }
    return { key: k, source: 'raw key (--key / RFID_AES_KEY)' };
  }
  const pass = args.passphrase || process.env.RFID_AES_PASSPHRASE;
  if (pass) {
    return { key: crypto.scryptSync(String(pass), KEY_KDF_SALT, 32), source: 'passphrase (scrypt)' };
  }
  return { key: crypto.scryptSync(DEMO_PASSPHRASE, KEY_KDF_SALT, 32), source: 'built-in demo passphrase' };
}

// Short, non-secret fingerprint of a key so both halves can be eyeballed as equal
// without ever printing the key itself.
const keyFingerprint = (key) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);

// ----- mode: default runs both halves; --compress / --decompress isolate one -----
const onlyCompress = Boolean(args.compress) && !args.decompress;
const onlyDecompress = Boolean(args.decompress) && !args.compress;
const doCompress = !onlyDecompress;
const doDecompress = !onlyCompress;

// ----- shared paths (same stem ties input/output/decoded files together) -----
const stem = `${scenario}-${uniformPanel ? 'uniform' : 'mixed'}`;
const inputsDir = path.join(__dirname, 'exports', 'inputs');
const outputsDir = path.join(__dirname, 'exports', 'outputs');
const inputPath = path.join(inputsDir, `input-${stem}.json`);
const outputPath = path.join(outputsDir, `output-${stem}.json`);
const decodedPath = path.join(outputsDir, `decoded-${stem}.json`);
const chunksDir = path.join(__dirname, 'exports', 'chunks', stem);

const rel = (p) => path.relative(process.cwd(), p);
const fits = (n) => (n <= CHIP_LIMIT_BYTES ? 'FITS' : `${n - CHIP_LIMIT_BYTES} B OVER`);
const decompressByMethod = (name, buf) =>
  name.startsWith('DEFLATE') ? zlib.inflateRawSync(buf)
    : name.startsWith('GZIP') ? zlib.gunzipSync(buf)
    : zlib.brotliDecompressSync(buf);

if (doCompress) runCompress();
if (doDecompress) runDecompress();

function runCompress() {
  // ----- build + encode -----
  const { records, meta } = makeTray({ scenario, uniformPanel });

  // ----- persist the pre-encode input as JSON -----
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.writeFileSync(inputPath, JSON.stringify({ scenario, uniformPanel, meta, records }, null, 2));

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

  // decompress the best buffer back to verify and report the restored (decompressed) size
  const decompressedBytes = decompressByMethod(bestName, bestBuf).length;

  // AES-256-GCM: compress THEN encrypt. Overhead = 12-byte IV + 16-byte tag = 28 bytes.
  const { key, source: keySource } = provisionKey(); // shared provisioned key (deterministic)
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(bestBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  const encryptedBlob = Buffer.concat([iv, tag, ciphertext]); // what you'd write to the chip

  // ----- report -----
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
  console.log(`Decompressed    : ${decompressedBytes} B (best buffer inflated back to original raw)`);
  console.log('');
  console.log('Encryption (AES-256-GCM, applied AFTER compression):');
  console.log(`  compressed     : ${bestBuf.length} B`);
  console.log(`  + IV (12) + tag (16) overhead = 28 B`);
  console.log(`  encrypted blob : ${encryptedBlob.length} B  ${fits(encryptedBlob.length)}`);
  console.log('');

  // ----- persist the outputs as JSON (same stem as the input) -----
  fs.mkdirSync(outputsDir, { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify({
    scenario,
    uniformPanel,
    inputFile: path.relative(__dirname, inputPath),
    chipLimitBytes: CHIP_LIMIT_BYTES,
    raw: { bytes: raw.length, fitsChip: raw.length <= CHIP_LIMIT_BYTES, base64: raw.toString('base64') },
    compression: candidates.map(([name, buf]) => ({
      method: name,
      bytes: buf.length,
      reductionPct: Number((100 * (1 - buf.length / raw.length)).toFixed(1)),
      fitsChip: buf.length <= CHIP_LIMIT_BYTES,
      base64: buf.toString('base64'),
    })),
    best: { method: bestName, bytes: bestBuf.length },
    decompressed: { bytes: decompressedBytes, matchesRaw: decompressedBytes === raw.length },
    // The key is a PROVISIONED shared secret — deliberately NOT persisted. Only the
    // provisioning source + a non-secret fingerprint are recorded; --decompress
    // re-derives the same key from --key/--passphrase (or the demo default).
    encryption: {
      algorithm: 'aes-256-gcm',
      keySource,
      keyFingerprint: keyFingerprint(key),
      ivBase64: iv.toString('base64'),
      tagBase64: tag.toString('base64'),
      blobBytes: encryptedBlob.length,
      fitsChip: encryptedBlob.length <= CHIP_LIMIT_BYTES,
      blobBase64: encryptedBlob.toString('base64'),
    },
  }, null, 2));

  // ----- persist the on-chip RFID payload (compressed + encrypted blob) on every run -----
  const compressDir = path.join(__dirname, 'exports', 'compress');
  fs.mkdirSync(compressDir, { recursive: true });
  const chipPath = path.join(compressDir, `${stem}.bin`);
  fs.writeFileSync(chipPath, encryptedBlob);

  console.log(`Input JSON saved   -> ${rel(inputPath)} (${fs.statSync(inputPath).size} B)`);
  console.log(`Output JSON saved  -> ${rel(outputPath)} (${fs.statSync(outputPath).size} B)`);
  console.log(`Chip image saved   -> ${rel(chipPath)} (${encryptedBlob.length} B)  [RFID payload: compressed + AES-256-GCM]`);

  // ----- fragment the on-chip blob into MCU-aligned chunks, then verify reconstruction -----
  const frag = fragmentPayload(encryptedBlob, { alignment, frameSize, method: methodCode(bestName) });
  const reassembled = reconstructPayload(frag.frames);
  const fragOk = reassembled.blob.equals(encryptedBlob) && methodName(reassembled.method) === bestName.split(' ')[0];

  // write each chunk + a concatenated stream the host can replay to the MCU
  fs.rmSync(chunksDir, { recursive: true, force: true });
  fs.mkdirSync(chunksDir, { recursive: true });
  frag.frames.forEach((frame, i) => {
    const name = `chunk-${String(i).padStart(3, '0')}.bin`;
    fs.writeFileSync(path.join(chunksDir, name), frame);
  });
  const streamPath = path.join(chunksDir, 'stream.bin');
  fs.writeFileSync(streamPath, Buffer.concat(frag.frames));

  console.log('');
  console.log(`Fragmentation (MCU-aligned chunks):`);
  console.log(`  alignment        : ${frag.alignment} B`);
  console.log(`  frame size       : ${frag.frameSize} B (${frag.payloadCapacity} B payload + 16 B header)`);
  console.log(`  blob -> chunks   : ${frag.totalLen} B -> ${frag.chunkCount} chunks`);
  console.log(`  method (header)  : ${methodName(frag.method)} (code ${frag.method})`);
  console.log(`  reconstruction   : ${fragOk ? 'OK (reassembled == blob)' : 'FAILED'}`);
  console.log(`  chunks saved     -> ${rel(chunksDir)}/chunk-NNN.bin`);
  console.log(`  stream saved     -> ${rel(streamPath)} (${frag.chunkCount * frag.frameSize} B)`);
  console.log('');
  console.log(`AES key (provisioned shared secret — not stored, not transmitted):`);
  console.log(`  source         : ${keySource}`);
  console.log(`  fingerprint    : ${keyFingerprint(key)}  (decompress must match)`);

  // ----- per-field raw size breakdown of one record -----
  console.log('');
  console.log('First record raw size breakdown:');
  const r0 = encodeRecord(records[0]);
  console.log(`  encoded record length : ${r0.length} B`);
  console.log(`  header length         : 22 B`);
  console.log('');

  // ----- optional write -----
  if (args.out) {
    const outPath = path.isAbsolute(String(args.out))
      ? String(args.out)
      : path.join(__dirname, String(args.out));
    const outDir = path.dirname(outPath);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const compressedExt = bestName.startsWith('DEFLATE') ? '.deflate'
      : bestName.startsWith('GZIP') ? '.gz'
      : '.br';
    const compressedPath = outPath + compressedExt;

    fs.writeFileSync(outPath, encryptedBlob);
    fs.writeFileSync(outPath + '.raw', raw);
    fs.writeFileSync(compressedPath, bestBuf);
    console.log(`Wrote encrypted blob   -> ${rel(outPath)} (${encryptedBlob.length} B)`);
    console.log(`Wrote raw payload      -> ${rel(outPath)}.raw (${raw.length} B)`);
    console.log(`Wrote compressed (${bestName.split(' ')[0]}) -> ${rel(compressedPath)} (${bestBuf.length} B)`);
    console.log('');
  }
}

function runDecompress() {
  if (!fs.existsSync(chunksDir)) {
    const hint = `--compress${scenario === 'typical' ? ' --scenario=typical' : ''}${!uniformPanel ? ' --panels=mixed' : ''}`;
    console.error('');
    console.error(`Decompress: no chunk directory at ${rel(chunksDir)}.`);
    console.error(`Run the compress half first, e.g.  node compress-payload.js ${hint}`);
    process.exitCode = 1;
    return;
  }

  // The decode side reads ONLY the chunk files + the provisioned shared key.
  // The compression method travels inside the chunk headers; nothing else
  // (no output JSON) is consulted to rebuild/decrypt/decompress the payload.
  const { key, source: keySource } = provisionKey();

  // ----- reconstruct the encrypted blob from the chunk frames ONLY -----
  const chunkFiles = fs
    .readdirSync(chunksDir)
    .filter((f) => /^chunk-\d+\.bin$/.test(f))
    .sort();
  if (chunkFiles.length === 0) {
    console.error(`Decompress: no chunk-NNN.bin files in ${rel(chunksDir)}.`);
    process.exitCode = 1;
    return;
  }
  const frames = chunkFiles.map((f) => fs.readFileSync(path.join(chunksDir, f)));
  const { blob, method } = reconstructPayload(frames); // throws on missing / CRC / length errors
  const bestName = methodName(method); // method carried in the chunk header

  // ----- decrypt -> decompress (IV = first 12 B, tag = next 16 B of the blob) -----
  // A wrong provisioned key fails the GCM auth-tag check (decipher.final throws).
  let restored;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
    decipher.setAuthTag(blob.subarray(12, 28));
    const decrypted = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
    restored = decompressByMethod(bestName, decrypted);
  } catch (e) {
    console.error('');
    console.error(`Decompress: decryption failed (${e.message}).`);
    console.error(`The provisioned key does not match the one used to encrypt these chunks.`);
    console.error(`Key in use: ${keySource} (fingerprint ${keyFingerprint(key)}).`);
    console.error(`Supply the matching --key=<base64> or --passphrase=<text>.`);
    process.exitCode = 1;
    return;
  }

  // ----- decode + persist decoded JSON (same shape as the input file) -----
  const rt = decodePayload(restored);
  const decoded = {
    scenario,
    uniformPanel,
    meta: {
      labId: rt.meta.labId,
      tenantId: rt.meta.tenantId,
      templateId: rt.meta.templateId,
      reportStatus: rt.meta.reportStatusCode, // back to the numeric code the input uses
      trayTimestamp: rt.meta.trayTimestamp,
    },
    records: rt.records,
  };
  fs.mkdirSync(outputsDir, { recursive: true });
  fs.writeFileSync(decodedPath, JSON.stringify(decoded, null, 2));

  // ----- end-to-end check: decoded output (via chunks) === original input -----
  let inputMatch = null; // null = input file not present to compare against
  if (fs.existsSync(inputPath)) {
    const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
    // compare the same canonical shape the decoded file uses
    const inputCanon = {
      scenario: input.scenario,
      uniformPanel: input.uniformPanel,
      meta: {
        labId: input.meta.labId,
        tenantId: input.meta.tenantId,
        templateId: input.meta.templateId,
        reportStatus: input.meta.reportStatus,
        trayTimestamp: input.meta.trayTimestamp,
      },
      records: input.records,
    };
    inputMatch = JSON.stringify(inputCanon) === JSON.stringify(decoded);
  }

  console.log('');
  console.log('RFID Forward Payload — Reconstruct, Decrypt & Decompress');
  console.log('='.repeat(64));
  console.log(`Chunks         : ${rel(chunksDir)} (${frames.length} frames)`);
  console.log(`Key            : ${keySource} (fingerprint ${keyFingerprint(key)})`);
  console.log(`Method (header): ${bestName} (code ${method})`);
  console.log(`Encrypted blob : ${blob.length} B (reassembled from chunks)`);
  console.log(`Raw (restored) : ${restored.length} B`);
  console.log(`Records        : ${rt.records.length}`);
  console.log(`Input == Output: ${inputMatch === null ? 'n/a (no input file)' : inputMatch ? 'PASS (decoded == input, via chunks)' : 'FAIL'}`);
  console.log(`Decoded JSON saved -> ${rel(decodedPath)} (${fs.statSync(decodedPath).size} B)`);
  console.log('');

  if (inputMatch === false) process.exitCode = 1;
}

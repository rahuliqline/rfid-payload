'use strict';

/**
 * Fragmentation + reconstruction for the on-chip RFID blob (compressed + encrypted).
 *
 * The hardware (MCU) receives the payload in fixed-size chunks, so the host PC
 * slices the blob into frames and the host PC reassembles them. Every frame is
 * padded to a fixed size that is a multiple of the MCU alignment (32 or 64 bytes)
 * so the firmware can DMA each frame straight into an aligned buffer with no
 * partial-word handling.
 *
 * Frame layout (frameSize bytes total, frameSize % alignment === 0):
 *
 *   Header (16 bytes, 16-byte aligned):
 *     magic       (2)  0xF1D0  — "fragment" marker, lets the MCU reject junk
 *     version     (1)  format version (2)
 *     alignment   (1)  32 or 64 — the boundary every frame is padded to
 *     method      (1)  compression method code (0 DEFLATE, 1 GZIP, 2 Brotli)
 *     reserved    (1)  0
 *     chunkIndex  (2 LE) 0-based index of this frame
 *     chunkCount  (2 LE) total number of frames in the message
 *     payloadLen  (2 LE) meaningful bytes in THIS frame (last frame may be < cap)
 *     totalLen    (2 LE) total blob length across all frames (reassembly guard)
 *     crc16       (2 LE) CRC16-CCITT over the payloadLen meaningful bytes
 *
 *   Payload (frameSize - 16 bytes):
 *     payloadLen meaningful bytes, then zero padding up to (frameSize - 16).
 *
 * Header capacity per frame = frameSize - 16. With frameSize 32 -> 16 B payload,
 * 64 -> 48 B payload, 128 -> 112 B payload, etc.
 *
 * `method` is carried in the header so the decode side can reconstruct, decrypt
 * and decompress from the chunks ALONE (the AES key is supplied out-of-band).
 */

const FRAGMENT_MAGIC = 0xf1d0;
const FRAGMENT_VERSION = 2; // v2: added method + reserved, totalLen 4B -> 2B
const HEADER_BYTES = 16;
const VALID_ALIGNMENTS = [32, 64];

// Compression method codes carried in the frame header.
const COMPRESSION_METHODS = { DEFLATE: 0, GZIP: 1, BROTLI: 2 };
const METHOD_NAMES = ['DEFLATE', 'GZIP', 'Brotli'];

/** Map a human method label (e.g. "Brotli (quality 11)") to its header code. */
function methodCode(name) {
  if (name.startsWith('DEFLATE')) return COMPRESSION_METHODS.DEFLATE;
  if (name.startsWith('GZIP')) return COMPRESSION_METHODS.GZIP;
  if (name.startsWith('Brotli')) return COMPRESSION_METHODS.BROTLI;
  throw new RangeError(`unknown compression method "${name}"`);
}

/** Map a header method code back to a canonical name. */
function methodName(code) {
  const n = METHOD_NAMES[code];
  if (!n) throw new RangeError(`unknown method code ${code}`);
  return n;
}

/** CRC16-CCITT (XModem: poly 0x1021, init 0x0000). Cheap to mirror in C on the MCU. */
function crc16(buf) {
  let crc = 0x0000;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] << 8;
    for (let b = 0; b < 8; b++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

/**
 * Slice a blob into fixed-size aligned frames.
 *
 * @param {Buffer} blob              the compressed+encrypted on-chip payload
 * @param {object} [opts]
 * @param {number} [opts.frameSize]  total bytes per frame; must be a multiple of
 *                                   `alignment` and > HEADER_BYTES. Defaults to
 *                                   the smallest multiple of alignment that holds
 *                                   the header plus some payload (alignment * 1
 *                                   when that already exceeds the header).
 * @param {32|64} [opts.alignment]   MCU alignment boundary (default 64)
 * @param {number} [opts.method]     compression method code (default 0 DEFLATE)
 * @returns {{ frames: Buffer[], frameSize: number, alignment: number,
 *             chunkCount: number, payloadCapacity: number, totalLen: number }}
 */
function fragmentPayload(blob, opts = {}) {
  if (!Buffer.isBuffer(blob)) throw new TypeError('fragmentPayload: blob must be a Buffer');

  const alignment = opts.alignment ?? 64;
  if (!VALID_ALIGNMENTS.includes(alignment)) {
    throw new RangeError(`alignment must be one of ${VALID_ALIGNMENTS.join('/')} (got ${alignment})`);
  }

  const method = opts.method ?? COMPRESSION_METHODS.DEFLATE;
  if (method < 0 || method > 0xff) throw new RangeError(`method code out of range (${method})`);

  // Default frame size: smallest multiple of `alignment` that leaves room for payload.
  const frameSize = opts.frameSize ?? Math.max(alignment, ceilTo(HEADER_BYTES + 1, alignment));
  if (frameSize % alignment !== 0) {
    throw new RangeError(`frameSize (${frameSize}) must be a multiple of alignment (${alignment})`);
  }
  if (frameSize <= HEADER_BYTES) {
    throw new RangeError(`frameSize (${frameSize}) must exceed header size (${HEADER_BYTES})`);
  }

  const payloadCapacity = frameSize - HEADER_BYTES;
  const totalLen = blob.length;
  if (totalLen > 0xffff) {
    throw new RangeError(`blob too large (${totalLen} B); totalLen header field is uint16 (max 65535)`);
  }
  const chunkCount = Math.max(1, Math.ceil(totalLen / payloadCapacity));
  if (chunkCount > 0xffff) {
    throw new RangeError(`too many chunks (${chunkCount}); raise frameSize or alignment`);
  }

  const frames = [];
  for (let i = 0; i < chunkCount; i++) {
    const start = i * payloadCapacity;
    const slice = blob.subarray(start, start + payloadCapacity);
    const frame = Buffer.alloc(frameSize); // zero-filled -> payload tail is padding

    frame.writeUInt16BE(FRAGMENT_MAGIC, 0);
    frame.writeUInt8(FRAGMENT_VERSION, 2);
    frame.writeUInt8(alignment, 3);
    frame.writeUInt8(method, 4);
    frame.writeUInt8(0, 5); // reserved
    frame.writeUInt16LE(i, 6);
    frame.writeUInt16LE(chunkCount, 8);
    frame.writeUInt16LE(slice.length, 10);
    frame.writeUInt16LE(totalLen, 12);
    frame.writeUInt16LE(crc16(slice), 14);

    slice.copy(frame, HEADER_BYTES);
    frames.push(frame);
  }

  return { frames, frameSize, alignment, method, chunkCount, payloadCapacity, totalLen };
}

/**
 * Parse a single frame back into its header fields and meaningful payload.
 * Verifies magic, version, and the per-frame CRC.
 *
 * @param {Buffer} frame
 * @returns {{ version, alignment, chunkIndex, chunkCount, payloadLen, totalLen,
 *             crc16, payload: Buffer }}
 */
function parseFrame(frame) {
  if (!Buffer.isBuffer(frame) || frame.length < HEADER_BYTES) {
    throw new Error('parseFrame: frame too small to hold a header');
  }
  const magic = frame.readUInt16BE(0);
  if (magic !== FRAGMENT_MAGIC) {
    throw new Error(`parseFrame: bad magic 0x${magic.toString(16)} (expected 0x${FRAGMENT_MAGIC.toString(16)})`);
  }
  const version = frame.readUInt8(2);
  if (version !== FRAGMENT_VERSION) {
    throw new Error(`parseFrame: unsupported version ${version}`);
  }
  const alignment = frame.readUInt8(3);
  const method = frame.readUInt8(4);
  const chunkIndex = frame.readUInt16LE(6);
  const chunkCount = frame.readUInt16LE(8);
  const payloadLen = frame.readUInt16LE(10);
  const totalLen = frame.readUInt16LE(12);
  const storedCrc = frame.readUInt16LE(14);

  if (HEADER_BYTES + payloadLen > frame.length) {
    throw new Error(`parseFrame: payloadLen ${payloadLen} exceeds frame body`);
  }
  const payload = frame.subarray(HEADER_BYTES, HEADER_BYTES + payloadLen);
  const computedCrc = crc16(payload);
  if (computedCrc !== storedCrc) {
    throw new Error(`parseFrame: CRC mismatch on chunk ${chunkIndex} (got 0x${computedCrc.toString(16)}, expected 0x${storedCrc.toString(16)})`);
  }

  return { version, alignment, method, chunkIndex, chunkCount, payloadLen, totalLen, crc16: storedCrc, payload };
}

/**
 * Reassemble the original blob from a set of frames. Frames may arrive in any
 * order and with duplicates; ordering is restored from chunkIndex. Throws if any
 * chunk is missing, the CRC fails, or the reconstructed length disagrees with
 * the totalLen advertised in the headers.
 *
 * @param {Buffer[]} frames
 * @returns {{ blob: Buffer, method: number, alignment: number, chunkCount: number,
 *             totalLen: number }} the original blob plus message-level header fields
 */
function reconstructPayload(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('reconstructPayload: need at least one frame');
  }

  const parsed = frames.map(parseFrame);

  const { chunkCount, totalLen, method, alignment } = parsed[0];

  const slots = new Array(chunkCount);
  for (const f of parsed) {
    if (f.chunkCount !== chunkCount || f.totalLen !== totalLen || f.method !== method) {
      throw new Error('reconstructPayload: frames belong to different messages');
    }
    if (f.chunkIndex >= chunkCount) {
      throw new Error(`reconstructPayload: chunkIndex ${f.chunkIndex} out of range (count ${chunkCount})`);
    }
    slots[f.chunkIndex] = f.payload; // idempotent for duplicates
  }

  const missing = [];
  for (let i = 0; i < chunkCount; i++) if (!slots[i]) missing.push(i);
  if (missing.length) {
    throw new Error(`reconstructPayload: missing chunk(s) ${missing.join(', ')}`);
  }

  const blob = Buffer.concat(slots);
  if (blob.length !== totalLen) {
    throw new Error(`reconstructPayload: reassembled ${blob.length} B but headers expect ${totalLen} B`);
  }
  return { blob, method, alignment, chunkCount, totalLen };
}

/** Round up `n` to the next multiple of `step`. */
function ceilTo(n, step) {
  return Math.ceil(n / step) * step;
}

module.exports = {
  fragmentPayload,
  reconstructPayload,
  parseFrame,
  crc16,
  methodCode,
  methodName,
  COMPRESSION_METHODS,
  FRAGMENT_MAGIC,
  FRAGMENT_VERSION,
  HEADER_BYTES,
  VALID_ALIGNMENTS,
};

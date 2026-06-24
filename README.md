# RFID Payload Encoder & Compressor

Encodes a **forward (source → destination)** RFID tray payload for a LIMS workflow and
compresses it to fit a **3.5 KB (3,584-byte)** RFID chip.

- 48 blood samples per tray, one unique patient per sample
- Up to 12 tests and 127 diagnostic parameters per sample (EDTA)
- Compact binary encoding (BCD, one-byte enums, test/parameter bitmasks, lookup IDs)
- DEFLATE / GZIP / Brotli compression (Node built-in `zlib`, no external dependencies)
- AES-256-GCM encryption applied **after** compression, with a round-trip verification
- Fragmentation into fixed-size, **MCU-aligned (32/64-byte)** chunks for chunked transfer to the hardware, and host-side reconstruction

## Run

```bash
node compress-payload.js                      # default: max-size payload, uniform panels (both halves)
node compress-payload.js --compress           # compress half only (build → encode → compress → encrypt)
node compress-payload.js --decompress         # decompress half only (decrypt → decompress → decode)
node compress-payload.js --scenario=typical   # realistic field lengths
node compress-payload.js --scenario=max --panels=mixed
node compress-payload.js --scenario=max --out=payload.bin   # also writes the encrypted blob
node compress-payload.js --compress --align=32              # fragment to 32-byte-aligned chunks
node compress-payload.js --compress --align=64 --frame=256  # 64-byte alignment, 256-byte frames
node compress-payload.js --compress --passphrase=<text>     # derive the shared key from a passphrase
node compress-payload.js --decompress --passphrase=<text>   # decode using the same passphrase
node compress-payload.js --decompress --key=<base64>        # ...or an explicit 32-byte raw key
```

`--align` (32 or 64, default **64**) sets the MCU padding boundary every chunk is aligned to;
`--frame=<bytes>` overrides the frame size (must be a multiple of `--align`, default is one
alignment unit).

### Provisioned shared key

Encryption uses a **provisioned, deterministic key** — the same key is derived on both the
compress and decompress sides, mirroring how a source lab and a destination reader are
provisioned with the same secret out-of-band. The key is **never stored or transmitted**;
only a non-secret fingerprint is reported so the two sides can be eyeballed as equal.

**Where the key is assigned.** A single `provisionKey()` function in `compress-payload.js`
is the only place the AES key is produced, and it is called at exactly two points:

- the **compress** half assigns it just before encrypting — `[3] ENCRYPT` in the flow:
  ```js
  const { key, source: keySource } = provisionKey();   // before createCipheriv('aes-256-gcm', key, iv)
  ```
- the **decompress** half assigns it just before decrypting — `[3'] DECRYPT`:
  ```js
  const { key, source: keySource } = provisionKey();   // before createDecipheriv('aes-256-gcm', key, iv)
  ```

`provisionKey()` resolves the key in this order (first match wins):

1. `--key=<base64>` / `RFID_AES_KEY` — an explicit 32-byte raw key (used verbatim)
2. `--passphrase=<text>` / `RFID_AES_PASSPHRASE` — derived to 32 bytes via
   `crypto.scryptSync(passphrase, KEY_KDF_SALT, 32)` with a fixed app salt
3. a **built-in demo passphrase** (`DEMO_PASSPHRASE`) run through the same scrypt derivation —
   so the demo round-trips out of the box

Because steps 2–3 use scrypt with a fixed salt, the passphrase → key mapping is deterministic:
both labs derive the identical key from the same passphrase without exchanging the key itself.
A raw `--key` (32 bytes, base64) bypasses the KDF. Both halves must resolve to the **same**
key; a mismatch fails at the AES-GCM auth-tag check with a clear error (no silent garbage).

> The built-in demo passphrase is **not secret** (it is in the source). For real use, drop
> the fallback and require `--key`/`--passphrase` from a genuine provisioning channel.

Or via npm scripts:

```bash
npm start                  # default run (both halves)
npm run start:compress     # compress half only
npm run start:decompress   # decompress half only
npm run typical            # typical field lengths
npm run max                # explicit max-size run, writes exports/payload-max.bin
npm run write              # build max-size payload and write payload.bin + payload.bin.raw
npm run decompress         # standalone file decompressor (reads exports/*.br|.gz|.deflate|.raw)
```

## End-to-end flow

Everything except the chunk transfer runs **on the host PC**. The hardware (MCU) only
receives and stores/forwards the chunks — it does no crypto or decompression.

```
Host PC — encode side (--compress)
  LIMS data (48 samples)
    │ makeTray() → { records, meta }
    ▼
  [1] ENCODE      src/encoder.js → encodePayload()   JSON → compact binary (BCD, bitmasks, header)
    ▼ raw blob
  [2] COMPRESS    zlib DEFLATE / GZIP / Brotli, smallest wins
    ▼ compressed blob
  [3] ENCRYPT     AES-256-GCM → [IV(12) | tag(16) | ciphertext]
    ▼ encrypted blob  ("chip image")          → exports/compress/<stem>.bin
  [4] FRAGMENT    src/fragment.js → fragmentPayload(blob, { alignment })
    ▼ N aligned frames (16-B header + payload, padded to 32/64)
        → exports/chunks/<stem>/chunk-000.bin … chunk-NNN.bin
        → exports/chunks/<stem>/stream.bin   (all frames concatenated)

         ── chunked transfer ──>  MCU verifies magic + per-frame CRC, DMAs aligned
                                  payload, tracks chunkIndex / chunkCount, stores/forwards

Host PC — decode side (--decompress)
  collected frames (any order, duplicates OK)
    │ reconstructPayload(frames)   validates CRC, ordering, totalLen
    ▼ encrypted blob (identical to [3])
  [3'] DECRYPT    AES-256-GCM with the provisioned shared key (IV/tag from the blob)
    ▼ compressed blob
  [2'] DECOMPRESS matching inflate (DEFLATE / GZIP / Brotli)
    ▼ raw blob
  [1'] DECODE     src/decoder.js → decodePayload()   binary → { meta, records }
    ▼ → exports/outputs/decoded-<stem>.json
```

The `--compress` run also fragments the blob and immediately reconstructs it as a
self-check (`reconstruction: OK` in the report). The `--decompress` run rebuilds the
encrypted blob **from the chunk files only** (`exports/chunks/<stem>/chunk-*.bin`), reading
the compression method from the chunk headers and taking the AES key out-of-band — it
consults no other artifact, so the round-trip genuinely goes through the chunk-by-chunk path.

## Verifying input == output (chunk-by-chunk)

Both sides use the provisioned shared key (the built-in demo passphrase by default), so the
round-trip works with no extra flags:

```bash
# encode → compress → encrypt → fragment to chunks
node compress-payload.js --compress
#   AES key (provisioned shared secret — not stored, not transmitted):
#     source      : built-in demo passphrase
#     fingerprint : 1a6629e955fb

# reconstruct FROM CHUNKS + provisioned key → decrypt → decompress → decode
node compress-payload.js --decompress
#   or, with an explicit shared secret:
node compress-payload.js --compress   --passphrase="lab-A-to-lab-B"
node compress-payload.js --decompress --passphrase="lab-A-to-lab-B"
```

The `--decompress` report prints the check:

```
Input == Output: PASS (decoded == input, via chunks)
```

It is computed in code by comparing the reconstructed-and-decoded JSON against the original
`input-<stem>.json`; a mismatch (or any failed/missing/CRC-bad chunk) sets a non-zero exit
code. The decode side reads **only** the chunks plus the provisioned key — a key that does
not match the encrypting side fails at the AES-GCM auth-tag check with a clear error. You can
also diff the files directly:

```bash
diff exports/inputs/input-<stem>.json exports/outputs/decoded-<stem>.json && echo "identical"
```

Because the blob is reassembled solely from the chunk frames, this proves the full path —
every per-frame CRC, ordering, and completeness check must pass first. A corrupted chunk
fails with `CRC mismatch on chunk N`; a missing chunk fails with `missing chunk(s) N`.

### Chunk frame format

Each frame is `frameSize` bytes (a multiple of the 32/64 alignment): a 16-byte header
plus payload, zero-padded to the frame size. The whole frame and the payload start (offset
16) are both 16-byte aligned, so firmware can DMA straight into an aligned buffer.

| Field | Bytes | Notes |
|---|---|---|
| Magic | 2 | `0xF1D0` — lets the MCU reject junk frames |
| Version | 1 | frame format version (2) |
| Alignment | 1 | 32 or 64 |
| Method | 1 | compression code: 0 DEFLATE, 1 GZIP, 2 Brotli |
| Reserved | 1 | 0 |
| Chunk index | 2 (LE) | 0-based, restores ordering |
| Chunk count | 2 (LE) | total frames in the message |
| Payload length | 2 (LE) | meaningful bytes in this frame (last < capacity) |
| Total length | 2 (LE) | full blob length, reassembly guard (≤ 65,535 B) |
| CRC16 | 2 (LE) | CRC16-CCITT over this frame's payload |
| Payload | frameSize − 16 | meaningful bytes, then zero padding |

Payload capacity per frame = `frameSize − 16` (16 B at align 32, 48 B at align 64).
The **compression method travels in the header**, so the decode side can reconstruct,
decrypt and decompress from the chunks alone. `reconstructPayload()` is order-independent,
tolerates duplicate frames, and throws on a missing chunk, CRC failure, method
disagreement, or length mismatch.

### Generated artifacts (`./exports`)

Every run writes a matching input/output pair, keyed by a shared `<scenario>-<panels>` stem:

```
exports/
├── inputs/input-<stem>.json      # the meta + records source, BEFORE encode/compress/encrypt
├── compress/<stem>.bin           # the on-chip blob (compressed + AES-256-GCM)
├── chunks/<stem>/
│   ├── chunk-000.bin … chunk-NNN.bin   # MCU-aligned frames
│   └── stream.bin                       # all frames concatenated (replay to the MCU)
└── outputs/
    ├── output-<stem>.json        # raw / compressed / encrypted artifacts (base64) + sizes + key fingerprint (no key)
    └── decoded-<stem>.json       # data AFTER decrypt → decompress → decode, same shape as the input
```

`diff exports/inputs/input-<stem>.json exports/outputs/decoded-<stem>.json` is an apple-to-apple
round-trip check (identical when the round-trip is lossless).

## Project layout

```
rfid-payload/
├── package.json
├── README.md
├── compress-payload.js         # entry point: compress and/or decompress halves + reports
├── decompress-payload.js       # standalone file decompressor (.br / .gz / .deflate / .raw)
├── generate-sample-payload.js  # dump synthetic tray data to exports/ as JSON
└── src/
    ├── constraints.js          # field limits, enum codes, lookup IDs, dictionary versions
    ├── encoder.js              # binary serialization (BCD, bitmask, header, record)
    ├── decoder.js              # inverse of encoder.js (binary → { meta, records })
    ├── fragment.js             # blob → MCU-aligned chunks + reconstruction (CRC16)
    └── sample-data.js          # synthetic tray generator (max / typical, uniform / mixed)
```

## Field sheet

Maximum bytes per tray (48 samples), field data only — excludes per-record framing
(record-length byte + checksum) and the tray header.

| # | Entity | Field | Type | Limit | Bytes (max) | Notes |
|---|---|---|---|---|---|---|
| 1 | Patient | Name | ASCII | ≤30 chars | 1440 | 30 B × 48 |
| 2 | Patient | PatientId | Numeric | 8 digits | 192 | 4 B BCD × 48 |
| 3 | Patient | VisitID | Numeric | 8 digits | 192 | 4 B BCD × 48 |
| 4 | Patient | UHID | Numeric | ≤20 digits | 480 | 10 B BCD × 48 |
| 5 | Patient | Phone | Numeric | 10 digits | 240 | 5 B BCD × 48 |
| 6 | Patient | DoB | Date | 1900–2079 | 96 | 2 B × 48 (days since 1900-01-01, uint16) |
| 7 | Patient | Gender | Enum | M / F / O | 48 | 1 B × 48 |
| 8 | Patient | Salutation | Enum | Mr/Mrs/Ms/Dr/Master/Miss | 48 | 1 B × 48 |
| 9 | Patient | RegistrationMethod | Enum | LIMS / HIMS | 48 | 1 B × 48 |
| 10 | Patient | RegistrationType | Enum | Normal / STAT | 48 | 1 B × 48 |
| 11 | Sample | SampleId | Numeric | 8 digits | 192 | 4 B BCD × 48 |
| 12 | Sample | CollectedOn | Datetime | 1970–2106 UTC | 192 | 4 B × 48 (epoch seconds, uint32) |
| 13 | Sample | ProcessedAt | Lab lookup | uint16 | 96 | 2 B × 48 |
| 14 | Sample | CollectedAt | Lab lookup | uint16 | 96 | 2 B × 48 |
| 15 | Tests | Tests ordered | Bitmask | ≤12 / sample | 96 | 12-bit bitmask = 2 B × 48 |
| 16 | Parameters | Parameters ordered | Bitmask | ≤127 / sample | 768 | 127-bit bitmask = 16 B × 48 |
| 17 | Doctor | Doctor | Doctor lookup | ≤5 / lab | 240 | 5 B BCD × 48 |
| 18 | Lab | LabId | Lookup | uint16 | 2 | source lab, one per tray |
| 19 | Lab | TenantId | Numeric | 5 digits | 3 | 3 B BCD, one per tray |
| 20 | Template | TemplateId | Lookup | uint16 | 2 | one per tray |
| 21 | Report | Status | Enum | 4 values | 1 | 1 B, one per tray |
| | | | | **GRAND TOTAL** | **4520** | max field bytes per tray |

> `CrNo` and `SampleTemperature` are **not required** and are not encoded. `AbhaId` / `AbhaNumber`
> are not part of this payload.

## Binary format

### Tray header — 23 bytes, written once

| Field | Bytes | Notes |
|---|---|---|
| Magic + Version | 2 | payload format id |
| Direction flag | 1 | 0x01 forward, 0x02 reverse |
| Record count | 1 | up to 48 |
| LabId | 2 | lookup id (source lab) |
| TenantId | 3 | BCD, 5 digits |
| TemplateId | 2 | lookup id |
| Report Status | 1 | Draft / Preliminary / Final / Amended |
| Dictionary versions | 6 | Lab, Hospital, Doctor, Test, Parameter, Method+Unit |
| Tray timestamp | 4 | Unix epoch seconds |
| Header checksum | 1 | XOR of preceding bytes |

### Per-sample record — variable length, ×48

| Field | Encoding | Notes |
|---|---|---|
| Record length | uint8 | length of the rest of the record |
| Name | len(1) + ASCII | ≤30 chars |
| Salutation | uint8 enum | Mr / Mrs / Ms / Dr / Master / Miss |
| Gender | uint8 enum | Male / Female / Other |
| Phone | 5 B BCD | 10 digits |
| Sample ID | 4 B BCD | 8 digits |
| Patient ID | 4 B BCD | 8 digits |
| Visit ID | 4 B BCD | 8 digits |
| UHID | 10 B BCD (fixed) | ≤20 digits, spare nibbles 0xF-padded |
| DoB | uint16 | days since 1900-01-01 |
| RegistrationMethod | uint8 enum | LIMS / HIMS |
| RegistrationType | uint8 enum | Normal / STAT |
| Doctor | 5 B BCD (fixed) | 10-digit lookup id, ≤5 doctors per lab |
| CollectedOn | uint32 | Unix epoch seconds |
| ProcessedAt | uint16 | lab lookup |
| CollectedAt | uint16 | lab lookup |
| Test bitmask | 2 B | 12 bits, 1 = test ordered |
| Parameter bitmask | 16 B | 127 bits, 1 = parameter included |
| Record checksum | uint8 | XOR of record body |

Each enum occupies its own byte (matching the field sheet); they are not bit-packed.

## Measured results (this machine)

| Scenario | Raw | Brotli | DEFLATE | Fits 3,584 B? |
|---|---|---|---|---|
| Max size + uniform panels | 4,679 | 2,048 | 2,186 | Yes |
| Max size + mixed panels | 4,679 | 2,048 | 2,186 | Yes (max sets all 127 params → bitmask is all-1s) |
| Typical + uniform panels | 3,762 | 1,951 | 2,067 | Yes |
| Typical + mixed panels | 3,754 | 2,784 | 2,919 | Yes |

**Takeaways**

- Brotli (built into Node) consistently beats DEFLATE by ~100–135 B; every scenario now fits.
- The hardest case for *fitting* is **typical lengths + mixed panels** — different
  test/parameter selections per patient prevent the bitmasks from deduplicating — but it
  still clears the limit with headroom.
- Encryption adds a fixed **28 bytes** (12-byte IV + 16-byte GCM tag). Always
  **compress first, then encrypt** — encrypting first destroys compressibility.

## Production note

The encoder should enforce a **size guard**: after compression, if the payload exceeds
3,584 bytes, split the tray into a smaller batch (e.g., 40 samples) and write a second
tray rather than truncating data. Switching to ZSTD with a dictionary trained on real
trays gives a further ~250–300 B of headroom if needed.

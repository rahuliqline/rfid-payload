# RFID Payload Encoder & Compressor

Encodes a **forward (source → destination)** RFID tray payload for a LIMS workflow and
compresses it to fit a **3.5 KB (3,584-byte)** RFID chip.

- 48 blood samples per tray, one unique patient per sample
- Up to 12 tests and 127 diagnostic parameters per sample (EDTA)
- Compact binary encoding (BCD, one-byte enums, test/parameter bitmasks, lookup IDs)
- DEFLATE / GZIP / Brotli compression (Node built-in `zlib`, no external dependencies)
- AES-256-GCM encryption applied **after** compression, with a round-trip verification

## Run

```bash
node compress-payload.js                      # default: max-size payload, uniform panels (both halves)
node compress-payload.js --compress           # compress half only (build → encode → compress → encrypt)
node compress-payload.js --decompress         # decompress half only (decrypt → decompress → decode)
node compress-payload.js --scenario=typical   # realistic field lengths
node compress-payload.js --scenario=max --panels=mixed
node compress-payload.js --scenario=max --out=payload.bin   # also writes the encrypted blob
```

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

### Generated artifacts (`./exports`)

Every run writes a matching input/output pair, keyed by a shared `<scenario>-<panels>` stem:

```
exports/
├── inputs/input-<stem>.json      # the meta + records source, BEFORE encode/compress/encrypt
└── outputs/
    ├── output-<stem>.json        # raw / compressed / encrypted artifacts (base64) + sizes + AES key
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

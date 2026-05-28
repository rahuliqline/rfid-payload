# RFID Payload Encoder & Compressor

Encodes a **forward (source → destination)** RFID tray payload for a LIMS workflow and
compresses it to fit a **3.5 KB (3,584-byte)** RFID chip.

- 48 blood samples per tray, one unique patient per sample
- Up to 12 tests and 127 diagnostic parameters per sample (EDTA)
- Compact binary encoding (BCD, bit-packed enums, test/parameter bitmasks, lookup IDs)
- DEFLATE / GZIP / Brotli compression (Node built-in `zlib`, no external dependencies)
- AES-256-GCM encryption applied **after** compression, with a round-trip verification

## Run

```bash
node compress-payload.js                      # default: max-size payload, uniform panels
node compress-payload.js --scenario=typical   # realistic field lengths
node compress-payload.js --scenario=max --panels=mixed
node compress-payload.js --scenario=max --out=payload.bin   # also writes the encrypted blob
```

Or via npm scripts:

```bash
npm start          # default run
npm run typical    # typical field lengths
npm run max        # explicit max-size run
npm run write      # build max-size payload and write payload.bin + payload.bin.raw
```

## Project layout

```
rfid-payload/
├── package.json
├── README.md
├── compress-payload.js      # entry point: build → encode → compress → encrypt → report
└── src/
    ├── constraints.js       # field limits, enum codes, lookup IDs, dictionary versions
    ├── encoder.js           # binary serialization (BCD, bitmask, header, record)
    └── sample-data.js       # synthetic tray generator (max / typical, uniform / mixed)
```

## Payload format

### Tray header — 22 bytes, written once

| Field | Bytes | Notes |
|---|---|---|
| Magic + Version | 2 | payload format id |
| Direction flag | 1 | 0x01 forward, 0x02 reverse |
| Record count | 1 | up to 48 |
| LabId | 2 | lookup id (source lab) |
| TenantId | 2 | numeric |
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
| Phone | 5 B BCD | 10 digits |
| Sample ID | 4 B BCD | 8 digits |
| Patient ID | 4 B BCD | 8 digits |
| Visit ID | 4 B BCD | 8 digits |
| UHID | len(1) + BCD | ≤20 digits |
| AbhaId | 7 B BCD | 14 digits |
| AbhaNumber | len(1) + ASCII | ≤20 chars |
| CrNo | len(1) + BCD | ≤20 digits |
| DoB | uint16 | days since 1900-01-01 |
| Enum byte | uint8 | Gender(2b) + SampleTemp(4b) + RegMethod(1b) + RegType(1b) |
| CollectedOn | uint32 | Unix epoch seconds |
| ProcessedAt | uint16 | lab lookup |
| CollectedAt | uint16 | lab lookup |
| Test bitmask | 2 B | 12 bits, 1 = test ordered |
| Parameter bitmask | 16 B | 127 bits, 1 = parameter included |
| Record checksum | uint8 | XOR of record body |

## Measured results (this machine)

| Scenario | Raw | Brotli | DEFLATE | Fits 3,584 B? |
|---|---|---|---|---|
| Max size + uniform panels | 6,310 | 2,964 | 3,068 | Yes |
| Max size + mixed panels | 6,310 | 2,964 | 3,068 | Yes (max sets all 127 params → bitmask is all-1s, compresses well) |
| Typical + uniform panels | 4,727 | 2,630 | 2,736 | Yes |
| Typical + mixed panels | 4,731 | 3,501 | 3,603 | Brotli yes; DEFLATE 19 B over |

**Takeaways**

- Brotli (built into Node) consistently beats DEFLATE by ~100 B and fits every scenario.
- The hardest case for *fitting* is **typical lengths + mixed panels** — different
  test/parameter selections per patient prevent the bitmasks from deduplicating.
  Brotli handles it; DEFLATE goes slightly over.
- Encryption adds a fixed **28 bytes** (12-byte IV + 16-byte GCM tag). Always
  **compress first, then encrypt** — encrypting first destroys compressibility.

## Production note

The encoder should enforce a **size guard**: after compression, if the payload exceeds
3,584 bytes, split the tray into a smaller batch (e.g., 40 samples) and write a second
tray rather than truncating data. Switching to ZSTD with a dictionary trained on real
trays gives a further ~250–300 B of headroom if needed.

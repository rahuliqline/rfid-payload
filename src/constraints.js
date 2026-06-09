'use strict';

/**
 * Field constraints (from the agreed field sheet) and shared lookup dictionaries.
 *
 * In a real LIMS these dictionaries are synced between source and destination
 * labs while online. On the chip we store only the small numeric lookup IDs;
 * the destination resolves them back to full values from its local copy.
 */

const CHIP_LIMIT_BYTES = 3584; // 3.5 KB usable RFID storage

const CONSTRAINTS = {
  MAX_SAMPLES: 48,
  NAME_MAX_CHARS: 30,
  UHID_MAX_DIGITS: 20, // 10 B BCD
  PHONE_DIGITS: 10, // 5 B BCD
  SAMPLE_ID_DIGITS: 8, // 4 B BCD
  PATIENT_ID_DIGITS: 8, // 4 B BCD
  VISIT_ID_DIGITS: 8, // 4 B BCD
  TENANT_ID_DIGITS: 5, // 3 B BCD (tray-level)
  DOCTOR_DIGITS: 10, // 5 B BCD lookup id, max 5 doctors per lab
  MAX_DOCTORS_PER_LAB: 5,
  MAX_TESTS: 12, // 12-bit test bitmask -> 2 B
  MAX_PARAMETERS: 127, // 127-bit parameter bitmask -> 16 B
};

// Per-sample enums — each stored in its OWN byte (one byte per enum).
const SALUTATION = { Mr: 0, Mrs: 1, Ms: 2, Dr: 3, Master: 4, Miss: 5, Unknown: 7 };
const GENDER = { Male: 0, Female: 1, Other: 2, Unknown: 3 };
const REGISTRATION_METHOD = { LIMS: 0, HIMS: 1 };
const REGISTRATION_TYPE = { Normal: 0, STAT: 1 };
const REPORT_STATUS = { Draft: 0, Preliminary: 1, Final: 2, Amended: 3 };

// Tray-level lookup IDs (would come from the synced Lab / Template dictionaries)
const LOOKUPS = {
  LAB_ID: 0x0042, // source lab
  TENANT_ID: 10000,
  TEMPLATE_ID: 0x0007,
};

// Dictionary version manifest (6 bytes): Lab, Hospital, Doctor, Test, Parameter, Method+Unit
const DICTIONARY_VERSIONS = [1, 1, 1, 1, 1, 1];

const PAYLOAD_FORMAT = {
  MAGIC: 0x01f0, // payload format magic
  VERSION: 0x02, // bumped: dropped Abha*/CrNo/SampleTemp, added Salutation + Doctor
  DIRECTION_FORWARD: 0x01,
  DIRECTION_REVERSE: 0x02,
};

module.exports = {
  CHIP_LIMIT_BYTES,
  CONSTRAINTS,
  SALUTATION,
  GENDER,
  REGISTRATION_METHOD,
  REGISTRATION_TYPE,
  REPORT_STATUS,
  LOOKUPS,
  DICTIONARY_VERSIONS,
  PAYLOAD_FORMAT,
};

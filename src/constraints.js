'use strict';

/**
 * Field constraints (from the agreed sheet) and shared lookup dictionaries.
 *
 * In a real LIMS these dictionaries are synced between source and destination
 * labs while online. On the chip we store only the small numeric lookup IDs;
 * the destination resolves them back to full values from its local copy.
 */

const CHIP_LIMIT_BYTES = 3584; // 3.5 KB usable RFID storage

const CONSTRAINTS = {
  MAX_SAMPLES: 48,
  NAME_MAX_CHARS: 30,
  ABHA_NUMBER_MAX_CHARS: 20,
  UHID_MAX_DIGITS: 20,
  CRNO_MAX_DIGITS: 20,
  ABHA_ID_DIGITS: 14,
  PHONE_DIGITS: 10,
  SAMPLE_ID_DIGITS: 8,
  PATIENT_ID_DIGITS: 8,
  VISIT_ID_DIGITS: 8,
  TENANT_ID_DIGITS: 5,
  MAX_TESTS: 12, // 12-bit test bitmask
  MAX_PARAMETERS: 127, // 127-bit parameter bitmask
};

// Enum encodings (packed into a single "enum byte" per record)
const GENDER = { Male: 0, Female: 1, Other: 2, Unknown: 3 }; // 2 bits
const SAMPLE_TEMPERATURE = { Maintained: 0 }; // 4 bits (more values TBD)
const REGISTRATION_METHOD = { LIMS: 0, HIMS: 1 }; // 1 bit
const REGISTRATION_TYPE = { Normal: 0, STAT: 1 }; // 1 bit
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
  VERSION: 0x01,
  DIRECTION_FORWARD: 0x01,
  DIRECTION_REVERSE: 0x02,
};

module.exports = {
  CHIP_LIMIT_BYTES,
  CONSTRAINTS,
  GENDER,
  SAMPLE_TEMPERATURE,
  REGISTRATION_METHOD,
  REGISTRATION_TYPE,
  REPORT_STATUS,
  LOOKUPS,
  DICTIONARY_VERSIONS,
  PAYLOAD_FORMAT,
};

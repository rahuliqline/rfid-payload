'use strict';

/**
 * Generates sample tray data for the forward flow.
 *
 *  - "max":     every variable field filled to its constraint maximum
 *               (Name 30 chars, UHID 20 digits, all 12 tests + all 127 parameters set).
 *               This is the worst-case payload size.
 *  - "typical": realistic field lengths seen in normal operation.
 *
 * The "panels" option controls whether all 48 samples share the same test/parameter
 * selection (uniform, compresses well) or each differs (mixed, compresses poorly).
 */

const { CONSTRAINTS, LOOKUPS, REPORT_STATUS } = require('./constraints');

const FIRST = ['Aarav', 'Vivaan', 'Aditya', 'Arjun', 'Priya', 'Ananya', 'Rahul', 'Sunita', 'Ravi', 'Neha'];
const LAST = ['Sharma', 'Verma', 'Gupta', 'Singh', 'Patel', 'Reddy', 'Nair', 'Iyer', 'Mehta', 'Rao'];
const SALUTATIONS = ['Mr', 'Mrs', 'Ms', 'Dr', 'Master', 'Miss'];
// Up to MAX_DOCTORS_PER_LAB distinct doctor lookup ids (10-digit -> 5 B BCD)
const DOCTORS = ['9000000001', '9000000002', '9000000003', '9000000004', '9000000005']
  .slice(0, CONSTRAINTS.MAX_DOCTORS_PER_LAB);

let seed = 42;
function rand() {
  // deterministic LCG so output is reproducible
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
function pick(arr) { return arr[Math.floor(rand() * arr.length)]; }
function digits(n) { let s = ''; for (let i = 0; i < n; i++) s += Math.floor(rand() * 10); return s; }
function padTo(str, len, padChar) { return (str + padChar.repeat(len)).slice(0, len); }

function makeRecord(index, { scenario, uniformPanel, sharedTests, sharedParams }) {
  const max = scenario === 'max';

  const name = max
    ? padTo(`${pick(FIRST)}${pick(LAST)}${pick(FIRST)}`, CONSTRAINTS.NAME_MAX_CHARS, 'x')
    : `${pick(FIRST)} ${pick(LAST)}`;

  const uhid = max ? digits(CONSTRAINTS.UHID_MAX_DIGITS) : digits(15);

  // Test / parameter selection
  let tests, parameters;
  if (max) {
    tests = Array.from({ length: CONSTRAINTS.MAX_TESTS }, (_, i) => i); // all 12
    parameters = Array.from({ length: CONSTRAINTS.MAX_PARAMETERS }, (_, i) => i); // all 127
  } else if (uniformPanel) {
    tests = sharedTests;
    parameters = sharedParams;
  } else {
    tests = randomBits(CONSTRAINTS.MAX_TESTS, 0.5);
    parameters = randomBits(CONSTRAINTS.MAX_PARAMETERS, 0.4);
  }

  return {
    name,
    salutation: pick(SALUTATIONS),
    gender: pick(['Male', 'Female', 'Other']),
    phone: digits(CONSTRAINTS.PHONE_DIGITS),
    sampleId: digits(CONSTRAINTS.SAMPLE_ID_DIGITS),
    patientId: digits(CONSTRAINTS.PATIENT_ID_DIGITS),
    visitId: digits(CONSTRAINTS.VISIT_ID_DIGITS),
    uhid,
    dob: `19${50 + Math.floor(rand() * 49)}-${pad2(1 + Math.floor(rand() * 12))}-${pad2(1 + Math.floor(rand() * 28))}`,
    registrationMethod: pick(['LIMS', 'HIMS']),
    registrationType: pick(['Normal', 'STAT']),
    doctor: pick(DOCTORS),
    collectedOn: `2026-03-07T${pad2(8 + Math.floor(rand() * 8))}:${pad2(Math.floor(rand() * 60))}:00Z`,
    processedAt: LOOKUPS.LAB_ID, // same lab across the tray
    collectedAt: LOOKUPS.LAB_ID,
    tests,
    parameters,
  };
}

function pad2(n) { return String(n).padStart(2, '0'); }
function randomBits(count, prob) {
  const out = [];
  for (let i = 0; i < count; i++) if (rand() < prob) out.push(i);
  return out;
}

function makeTray({ scenario = 'max', uniformPanel = true } = {}) {
  seed = 42; // reset for reproducibility
  const sharedTests = randomBits(CONSTRAINTS.MAX_TESTS, 0.6);
  const sharedParams = randomBits(CONSTRAINTS.MAX_PARAMETERS, 0.5);
  const records = [];
  for (let i = 0; i < CONSTRAINTS.MAX_SAMPLES; i++) {
    records.push(makeRecord(i, { scenario, uniformPanel, sharedTests, sharedParams }));
  }
  const meta = {
    labId: LOOKUPS.LAB_ID,
    tenantId: LOOKUPS.TENANT_ID,
    templateId: LOOKUPS.TEMPLATE_ID,
    reportStatus: REPORT_STATUS.Final,
    trayTimestamp: Math.floor(Date.UTC(2026, 2, 7, 12, 0, 0) / 1000),
  };
  return { records, meta };
}

module.exports = { makeTray };

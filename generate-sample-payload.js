'use strict';

/**
 * generate-sample-payload.js
 * --------------------------
 * Generates a sample tray payload (records + meta) using the same synthetic data
 * generator that drives compress-payload.js, and writes it to ./exports as JSON.
 *
 * Usage:
 *   node generate-sample-payload.js                          # max + uniform, default name
 *   node generate-sample-payload.js --scenario=typical       # realistic field lengths
 *   node generate-sample-payload.js --panels=mixed
 *   node generate-sample-payload.js --out=my-payload.json
 */

const fs = require('fs');
const path = require('path');

const { makeTray } = require('./src/sample-data');

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  })
);

const scenario = args.scenario === 'typical' ? 'typical' : 'max';
const uniformPanel = args.panels !== 'mixed';

const { records, meta } = makeTray({ scenario, uniformPanel });

const exportsDir = path.join(__dirname, 'exports');
if (!fs.existsSync(exportsDir)) fs.mkdirSync(exportsDir, { recursive: true });

const defaultName = `sample-payload-${scenario}-${uniformPanel ? 'uniform' : 'mixed'}.json`;
const outPath = path.join(exportsDir, String(args.out || defaultName));

const payload = {
  generatedAt: new Date().toISOString(),
  scenario,
  panels: uniformPanel ? 'uniform' : 'mixed',
  sampleCount: records.length,
  meta,
  records,
};

fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));

console.log(`Wrote sample payload -> ${path.relative(process.cwd(), outPath)}`);
console.log(`  scenario      : ${scenario}`);
console.log(`  panels        : ${uniformPanel ? 'uniform' : 'mixed'}`);
console.log(`  samples       : ${records.length}`);
console.log(`  size on disk  : ${fs.statSync(outPath).size} B`);

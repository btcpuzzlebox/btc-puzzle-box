'use strict';
// Static checks on how the page wires the dynamic fee (the logic is tested in claim-fee.test.mjs).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const SRC = path.join(__dirname, '..', 'app', 'src');
const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const orch = fs.readFileSync(path.join(SRC, 'claim-orchestrator.js'), 'utf8');

test('the hit path decides the fee before orchestrating and passes it on', () => {
  const d = main.indexOf('await decideClaimFee('), o = main.indexOf('await orchestrateClaim(');
  assert.ok(d > 0 && o > d, 'decideClaimFee must run before orchestrateClaim');
  assert.match(main, /feeRateSatPerVb: feeDecision\.rate/);
  assert.match(main, /terminalLog\(`claim \$\{feeDecision\.reason\}`\)/);
});
test('the tracker starts with the search and stops in its finally block', () => {
  assert.match(main, /feeTracker\.start\(\);\s*try \{\s*await coordinator\.start\(/);
  assert.match(main, /\} finally \{\s*feeTracker\.stop\(\);/);
});
test('the orchestrator forwards the rate only when given (default stays 69)', () => {
  assert.match(orch, /feeRateSatPerVb === undefined \? \{\} : \{ feeRateSatPerVb \}/);
});
test('the Shield variant is untouched by the dynamic fee', () => {
  assert.doesNotMatch(orch.slice(orch.indexOf('buildShield(')), /feeRateSatPerVb/);
});

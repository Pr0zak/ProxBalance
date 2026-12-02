// Unit tests for the shared node condition rules (nodeCondition.js).
// Run: node tests/js/node-condition.mjs
import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const out = await build({
  entryPoints: ['src/utils/nodeCondition.js'],
  bundle: true, format: 'esm', write: false,
});
const N = await import('data:text/javascript,' + encodeURIComponent(out.outputFiles[0].text));

const T = { cpu: 80, mem: 80, iowait: 20 };

test('over thresholds: what the Nodes table and Needs you both flag', () => {
  assert.deepEqual(N.overThresholds({ cpu_percent: 99, mem_percent: 48, metrics: { current_iowait: 0.1 } }, T),
    [{ label: 'CPU', value: 99, threshold: 80 }]);
  assert.deepEqual(N.overThresholds({ cpu_percent: 10, mem_percent: 10 }, T), []);
  // The threshold itself counts as over, as in the table.
  assert.equal(N.overThresholds({ cpu_percent: 80 }, T).length, 1);
});

test('IOWait is not a condition on io-exempt nodes', () => {
  const node = { cpu_percent: 5, mem_percent: 5, metrics: { current_iowait: 55 } };
  assert.equal(N.overThresholds(node, T)[0].label, 'IOWait');
  assert.deepEqual(N.overThresholds({ ...node, iowait_exempt: true }, T), []);
});

test('no node or no thresholds: nothing over', () => {
  assert.deepEqual(N.overThresholds(null, T), []);
  assert.deepEqual(N.overThresholds({ cpu_percent: 99 }, null), []);
});

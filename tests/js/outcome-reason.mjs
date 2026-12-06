// Checks moveKind/matchHistory (outcomeReason.js): which metric a move is judged on.
// Run: node tests/js/outcome-reason.mjs
import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const out = await build({ entryPoints: ['src/components/insights/outcomeReason.js'], bundle: true, format: 'esm', write: false });
const M = await import('data:text/javascript,' + encodeURIComponent(out.outputFiles[0].text));

test('reason text to kind', () => {
  assert.equal(M.moveKind('web01 should move to vega because orion has elevated CPU usage (71% CPU, 50% mem)'), 'cpu');
  assert.equal(M.moveKind('elastic-1 should move to lyra because orion is running low on memory (49% used)'), 'mem');
  assert.equal(M.moveKind('x should move to y because z has elevated memory usage (20% CPU, 88% mem)'), 'mem');
  assert.equal(M.moveKind('Balance Memory load (src: 80, target: 40)'), 'mem');
  assert.equal(M.moveKind('Balance CPU load (src: 80, target: 40)'), 'cpu');
  assert.equal(M.moveKind('x should move to y because z has moderate I/O wait (25% with an upward trend)'), 'iowait');
  assert.equal(M.moveKind('dns2 should move to cygnus because orion also runs another exclude_dns guest (anti-affinity)'), 'rule');
  assert.equal(M.moveKind('⚖️ DISTRIBUTION BALANCING: pve4 (20 guests) → pve6 (8 guests)'), 'rule');
  assert.equal(M.moveKind('Stays with web-01 (VM 100) in affinity group affinity_web'), 'rule');
  assert.equal(M.moveKind('Evens out guest counts: pve4 has 20 guests, pve6 has 8'), 'rule');
  assert.equal(M.moveKind('lyra at 80% memory and 41% CPU; cygnus at 11% CPU and 16% memory'), 'mem');
  assert.equal(M.moveKind('draco at 72% CPU and 56% memory; vega at 15% CPU and 37% memory'), 'cpu');
  assert.equal(M.moveKind('vega IOWait 25%; orion at 20% CPU and 30% memory'), 'iowait');
  assert.equal(M.moveKind(''), 'cpu');
});

test('history match: same guest and nodes, nearest within 14 h', () => {
  const when = new Date('2026-12-01T10:00:00Z');
  const o = { vmid: 5, source_node: 'a', target_node: 'b' };
  const hist = [
    { vmid: 5, source_node: 'a', target_node: 'b', timestamp: '2026-11-30T09:40:00Z', reason: 'a day before' },
    { vmid: 5, source_node: 'a', target_node: 'b', timestamp: '2026-12-01T10:02:00Z', reason: 'near' },
    { vmid: 5, source_node: 'a', target_node: 'c', timestamp: '2026-12-01T10:00:00Z', reason: 'other target' },
  ];
  assert.equal(M.matchHistory(o, hist, when).reason, 'near');
  assert.equal(M.matchHistory(o, [hist[0]], when), null);
  // Six hours off (a local time stored without its zone) still matches.
  assert.equal(M.matchHistory(o, [{ ...hist[1], timestamp: '2026-12-01T16:06:00Z' }], when).reason, 'near');
  assert.equal(M.matchHistory(o, null, when), null);
});

test('moves by hand are not judged on load', () => {
  assert.equal(M.moveKind('Moved by hand from the dashboard.'), 'manual');
  assert.equal(M.notJudged('manual'), true);
  assert.equal(M.notJudged('rule'), true);
  assert.equal(M.notJudged('mem'), false);
  assert.equal(M.shownMetric('manual'), 'cpu');
  assert.equal(M.shownMetric('iowait'), 'iowait');
  assert.equal(M.KIND_LABEL.manual, 'manual');
});

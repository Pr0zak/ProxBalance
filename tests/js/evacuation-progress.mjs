import assert from 'node:assert';
import { evacuationSummary, evacuationProblems } from '../../src/utils/evacuationProgress.js';
import { pollWhileVisible } from '../../src/utils/polling.js';

const guests = { 101: { name: 'web01' } };
const running = { completed: false, progress: { current_guest: { vmid: 101, index: 2, total: 5 } }, results: [{ vmid: 100, success: true }] };
assert.deepEqual(evacuationSummary(running, 'orion', guests),
  { tone: 'info', text: 'Evacuating orion: web01 (101), 2 of 5 · 1 moved' });

const done = { completed: true, status: 'completed', results: [
  { vmid: 100, success: true }, { vmid: 102, success: true, action: 'ignored' },
  { vmid: 103, success: true, action: 'started' },
  { vmid: 101, success: false, target: 'vega', error: 'storage full' }] };
assert.deepEqual(evacuationSummary(done, 'orion', guests), { tone: 'warn',
  text: "Evacuation of orion finished · 1 moved · ProxBalance's own move started · 1 left in place · 1 failed" });
assert.deepEqual(evacuationProblems(done, guests), [{ vmid: 101, label: 'web01 (101) to vega', reason: 'storage full' }]);
assert.equal(evacuationSummary({ completed: true, status: 'completed', results: [] }, 'orion').tone, 'success');
assert.match(evacuationSummary({ completed: true, status: 'failed', error: 'Stopped.', results: [] }, 'orion').text, /ended early: Stopped · 0 moved/);

// Hidden tabs skip their turn, then catch up once.
let listener; let calls = 0;
const doc = { visibilityState: 'hidden', addEventListener: (_, fn) => { listener = fn; }, removeEventListener: () => { listener = null; } };
const stop = pollWhileVisible(() => { calls += 1; }, 5, doc);
await new Promise(r => setTimeout(r, 40));
assert.equal(calls, 0);
doc.visibilityState = 'visible';
listener(); listener();
assert.equal(calls, 1);
stop();
assert.equal(listener, null);
console.log('evacuation-progress ok');

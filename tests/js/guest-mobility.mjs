// Checks guestMobility (src/components/dashboard/guestMobility.js): the Guests
// table tooltip reads the numbers out of the engine's skip detail
// (proxbalance/recommendations.py), so the two must keep the same wording.
// Run: node tests/js/guest-mobility.mjs
import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const out = await build({ entryPoints: ['src/components/dashboard/guestMobility.js'], bundle: true, format: 'esm', write: false });
const { guestMobility } = await import('data:text/javascript,' + encodeURIComponent(out.outputFiles[0].text));

const g = (o = {}) => ({ vmid: 101, name: 'web01', type: 'VM', status: 'running', node: 'pve3', ...o });

test('under the move limits: numbers from the engine detail', () => {
  const skipped = { reason: 'source_memory_healthy', node: 'pve3',
    detail: 'pve3 memory 42% (moves start at 65%), CPU 18% (moves start at 60%).' };
  const m = guestMobility(g(), null, skipped);
  assert.equal(m.key, 'movable');
  assert.equal(m.detail, 'Not suggested: pve3 is under its move limits (memory 42%, moves start at 65%; CPU 18%, moves start at 60%).');
});

test('unmovable guests: the share comes from the engine detail', () => {
  const skipped = { reason: 'source_load_anchored', node: 'pve3',
    detail: 'pve3 CPU 45% (moves start at 40%), but 30% of it is unmovable guests (nas 25%); the movable rest is 20% of the capacity left.' };
  assert.equal(guestMobility(g(), null, skipped).hint, "Not suggested: 30% of pve3's load is unmovable guests");
});

test('no other node can take it', () => {
  const skipped = { reason: 'no_suitable_target', node: 'pve3', detail: 'No other node can take it: pve4: missing storage' };
  assert.equal(guestMobility(g(), null, skipped).hint, 'Not suggested: no other node can take it');
});

test('movable without a hint keeps the generic line', () => {
  assert.equal(guestMobility(g(), null, null).detail, 'ProxBalance can move it when its node needs relief.');
});

test('ignored guests stay during maintenance too', () => {
  const m = guestMobility(g({ tags: { has_ignore: true } }), null, null);
  assert.equal(m.key, 'ignored');
  assert.equal(m.detail, "Not moved automatically: it has the 'ignore' tag.\nIt stays on this node during maintenance too.");
});

test('HA-managed: hint plus the engine fact, or the hint alone', () => {
  const ha = g({ ha_managed: true });
  assert.equal(guestMobility(ha, null, null).detail, 'Proxmox HA decides where it runs, not ProxBalance.');
  const skipped = { reason: 'ha_managed', node: 'pve3', detail: 'Proxmox CRS mode: static.' };
  assert.equal(guestMobility(ha, null, skipped).detail, 'Proxmox HA decides where it runs, not ProxBalance.\nProxmox CRS mode: static.');
});

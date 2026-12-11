// Unit tests for the live migration checks (liveMove.js); same cases as
// tests/test_live_move.py so the page and the server agree.
// Run: node tests/js/live-move.mjs
import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const out = await build({ entryPoints: ['src/utils/liveMove.js'], bundle: true, format: 'esm', write: false });
const { liveMoveProblem, versionGroups, describeGroups, strandedVms, parseVersion, compareVersions, machineVersion } =
  await import('data:text/javascript,' + encodeURIComponent(out.outputFiles[0].text));

const node = (name, qemu = '11.0.0-3', pve = '9.2.2', cpu = 'CPU A', status = 'online') =>
  ({ name, status, versions: { pve, qemu, cpu_model: cpu } });
const vm = (o = {}) => ({ type: 'VM', status: 'running', node: 'n1', name: 'web-01',
  running_machine: 'pc-q35-11.1+pve0', cpu_type: 'x86-64-v2-AES', ...o });

test('versions compare as numbers', () => {
  assert.ok(compareVersions(parseVersion('9.2.21'), parseVersion('9.2.2')) > 0);
  assert.deepEqual(machineVersion('pc-q35-11.1+pve0'), [11, 1]);
  assert.equal(machineVersion('q35'), null);
});

test('newer machine than target QEMU is blocked', () => {
  const p = liveMoveProblem(vm(), node('n1', '11.1.3-4'), node('n2'));
  assert.match(p, /QEMU 11\.0\.0-3/);
  // Same text as proxbalance/live_move.py (tests/test_live_move.py).
  assert.equal(p, "QEMU 11.0.0-3; this VM's machine type pc-q35-11.1 requires QEMU 11.1 or newer");
});

test('VM started on the old QEMU can still move', () => {
  assert.equal(liveMoveProblem(vm({ running_machine: 'pc-q35-11.0+pve0' }), node('n1', '11.1.3-4'), node('n2')), null);
});

test('stopped VMs, containers and missing data are never blocked', () => {
  assert.equal(liveMoveProblem(vm({ status: 'stopped' }), node('n1', '11.1.3-4'), node('n2')), null);
  assert.equal(liveMoveProblem(vm({ type: 'CT' }), node('n1', '11.1.3-4'), node('n2')), null);
  assert.equal(liveMoveProblem(vm({ running_machine: null }), node('n1'), node('n2')), null);
});

test('CPU type host needs the same CPU', () => {
  const v = vm({ cpu_type: 'host', running_machine: 'pc-q35-11.0' });
  assert.equal(liveMoveProblem(v, node('n1'), node('n2', undefined, undefined, 'CPU B')),
    'CPU type host and a different CPU (CPU B instead of CPU A)');
  assert.equal(liveMoveProblem(v, node('n1'), node('n3')), null);
});

test('version groups and stranded VMs', () => {
  const nodes = { n1: node('n1', '11.1.3-4', '9.3.1'), n2: node('n2'), n3: node('n3', '11.0.0-3', '9.2.21') };
  const g = versionGroups(nodes);
  assert.equal(describeGroups(g), '9.3.1: n1 · 9.2.21: n3 · 9.2.2: n2');
  const s = strandedVms({ 101: vm() }, nodes);
  assert.equal(s.length, 1);
  assert.equal(s[0].vmid, '101');
  assert.match(s[0].reason, /^n2: QEMU .*; n3: QEMU /);
  assert.equal(strandedVms({ 101: vm({ running_machine: 'pc-q35-11.0' }) }, nodes).length, 0);
});

const { bindMountProblem, moveProblem } =
  await import('data:text/javascript,' + encodeURIComponent(out.outputFiles[0].text));
const st = (storage, path, active = true) => ({ storage, type: 'dir', path, active });
const ct = (source = '/nfs/DATA/ZILO') => ({ type: 'CT', status: 'running', node: 'n1', name: 'zilo',
  mount_points: { mount_points: [{ key: 'mp0', is_bind_mount: true, source, is_shared: true }] } });
const snode = (name, storage) => ({ ...node(name), storage });

test('bind mount needs active storage on target (same text as Python)', () => {
  const src = snode('n1', [st('local', '/var/lib/vz'), st('nfs-data', '/nfs/DATA')]);
  assert.equal(bindMountProblem(ct(), src, snode('n2', [st('nfs-data', '/nfs/DATA')])), null);
  assert.equal(bindMountProblem(ct(), src, snode('n3', [st('nfs-data', '/nfs/DATA', false)])),
    'bind mount /nfs/DATA/ZILO needs storage nfs-data, which is inactive on this node');
  assert.equal(bindMountProblem(ct(), src, snode('n4', [st('local', '/var/lib/vz')])),
    'bind mount /nfs/DATA/ZILO needs storage nfs-data, which is not set up on this node');
  assert.ok(moveProblem(ct(), src, snode('n3', [st('nfs-data', '/nfs/DATA', false)])));
  assert.equal(bindMountProblem(ct('/srv/x'), src, snode('n2', [])), null);
});

const { uncheckedBindMounts, uncheckedNote } =
  await import('data:text/javascript,' + encodeURIComponent(out.outputFiles[0].text));
test('unchecked bind mounts are named (same text as Python)', () => {
  const g = ct();
  g.mount_points.mount_points.push({ key: 'mp1', is_bind_mount: true, source: '/srv/media/', is_shared: true });
  assert.deepEqual(uncheckedBindMounts(g, snode('n1', [st('nfs-data', '/nfs/DATA')])), ['/srv/media']);
  assert.equal(uncheckedNote(['/srv/media']), 'Bind mount /srv/media not checked: no Proxmox storage covers it');
  assert.equal(uncheckedNote([]), null);
});

test('snapshot on local LVM blocks every move (mirror of snapshot_problem)', async () => {
  const { snapshotProblem, moveProblem } =
    await import('data:text/javascript,' + encodeURIComponent(out.outputFiles[0].text));
  const src = (type = 'lvmthin', shared = false) =>
    ({ name: 'pve3', storage: [{ storage: 'local-lvm-2t', type, shared }] });
  const ct = (snapshot = 'pre-ha') => ({ type: 'CT', status: 'running', snapshot,
    disks: [{ key: 'rootfs', storage: 'local-lvm-2t', volume: 'vm-127-disk-0' }] });
  const expected = "snapshot pre-ha on local-lvm-2t (lvmthin); Proxmox can't move a disk with snapshots on this storage type";
  assert.equal(snapshotProblem(ct(), src()), expected);
  assert.equal(moveProblem(ct(), src(), { name: 'pve5', storage: [] }), expected);
  assert.equal(snapshotProblem(ct(), src('zfspool')), null);
  assert.equal(snapshotProblem(ct(), src('rbd', true)), null);
  assert.equal(snapshotProblem(ct(null), src()), null);
  assert.equal(snapshotProblem(ct(), null), null);
});

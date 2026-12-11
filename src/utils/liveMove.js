// Will a live migration of this VM to that node work? Same rules as the
// server's proxbalance/live_move.py (which also enforces them on migrate):
//  - a running VM's machine type (e.g. pc-q35-11.1) needs a QEMU at least
//    that new on the target;
//  - a VM with CPU type "host" only live-migrates between identical CPUs.
// Containers and stopped VMs don't move live, so they are never blocked.
// Missing data never blocks.

export function parseVersion(text) {
  const m = /^\s*(\d+(?:\.\d+)*)/.exec(String(text ?? ''));
  return m ? m[1].split('.').map(Number) : null;
}

export function compareVersions(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export function machineVersion(machine) {
  const m = /-(\d+)\.(\d+)/.exec(String(machine ?? ''));
  return m ? [Number(m[1]), Number(m[2])] : null;
}

const isVm = g => ['VM', 'qemu'].includes(g?.type);

export function liveMoveProblem(guest, source, target) {
  if (!isVm(guest) || guest?.status !== 'running' || !target) return null;
  const tv = target.versions || {};
  const mv = machineVersion(guest.running_machine);
  const tq = parseVersion(tv.qemu);
  if (mv && tq && compareVersions(mv, tq.slice(0, 2)) > 0) {
    return `QEMU ${tv.qemu}; this VM's machine type ${String(guest.running_machine).split('+')[0]} requires QEMU ${mv[0]}.${mv[1]} or newer`;
  }
  if (guest.cpu_type === 'host') {
    const sm = source?.versions?.cpu_model;
    const tm = tv.cpu_model;
    if (sm && tm && sm.trim() !== tm.trim()) {
      return `CPU type host and a different CPU (${tm} instead of ${sm})`;
    }
  }
  return null;
}

// The storage on `node` whose path is the longest prefix of `path`.
function coveringStorage(path, node) {
  let best = null;
  (node?.storage || []).forEach(st => {
    const sp = String(st?.path || '').replace(/\/+$/, '');
    if (sp && (path === sp || path.startsWith(`${sp}/`)) && (!best || sp.length > String(best.path).replace(/\/+$/, '').length)) best = st;
  });
  return best;
}

// Mirrors proxbalance/live_move.py bind_mount_problem: a container's bind
// mount needs the storage that covers it on the source to be active on the target.
export function bindMountProblem(guest, source, target) {
  if (!['CT', 'lxc'].includes(guest?.type) || !target || !source) return null;
  const mounts = guest?.mount_points?.mount_points || [];
  const onTarget = Object.fromEntries((target.storage || []).map(st => [st.storage, st]));
  for (const mp of mounts) {
    if (!mp?.is_bind_mount) continue;
    const path = String(mp.source || '').replace(/\/+$/, '');
    const cov = coveringStorage(path, source);
    if (!cov) continue;
    const t = onTarget[cov.storage];
    if (!t) return `bind mount ${path} needs storage ${cov.storage}, which is not set up on this node`;
    if (!t.active) return `bind mount ${path} needs storage ${cov.storage}, which is inactive on this node`;
  }
  return null;
}

// Bind-mount sources of a container that no storage on `source` covers
// (mirrors unchecked_bind_mounts in live_move.py).
export function uncheckedBindMounts(guest, source) {
  if (!['CT', 'lxc'].includes(guest?.type)) return [];
  return (guest?.mount_points?.mount_points || [])
    .filter(mp => mp?.is_bind_mount)
    .map(mp => String(mp.source || '').replace(/\/+$/, ''))
    .filter(path => !coveringStorage(path, source));
}

export function uncheckedNote(paths) {
  if (!paths?.length) return null;
  return paths.length === 1
    ? `Bind mount ${paths[0]} not checked: no Proxmox storage covers it`
    : `Bind mounts ${paths.join(', ')} not checked: no Proxmox storage covers them`;
}

// Mirror of live_move.snapshot_problem: Proxmox can't move a local LVM
// volume that has snapshots, to any node.
const NO_SNAPSHOT_MOVE_TYPES = ['lvmthin', 'lvm'];

export function snapshotProblem(guest, source) {
  const snap = guest?.snapshot;
  if (!snap || !source) return null;
  const storages = {};
  (source.storage || []).forEach(st => { storages[st?.storage] = st; });
  for (const disk of guest?.disks || []) {
    const st = storages[disk?.storage];
    if (st && !st.shared && NO_SNAPSHOT_MOVE_TYPES.includes(st.type)) {
      return `snapshot ${snap} on ${st.storage} (${st.type}); Proxmox can't move a disk with snapshots on this storage type`;
    }
  }
  return null;
}

// Snapshot on local LVM, live-move limit (running VMs) or missing
// bind-mount storage (containers).
export function moveProblem(guest, source, target) {
  return snapshotProblem(guest, source)
    || liveMoveProblem(guest, source, target)
    || bindMountProblem(guest, source, target);
}

// Online nodes grouped by Proxmox version, newest first: [[version, [names]], ...].
export function versionGroups(nodes, key = 'pve') {
  const groups = {};
  Object.values(nodes || {}).forEach(n => {
    const v = n?.status === 'online' ? n.versions?.[key] : null;
    if (v) (groups[v] = groups[v] || []).push(n.name);
  });
  return Object.entries(groups)
    .map(([v, names]) => [v, names.sort()])
    .sort((a, b) => compareVersions(parseVersion(b[0]) || [], parseVersion(a[0]) || []));
}

export const describeGroups = groups => groups.map(([v, names]) => `${v}: ${names.join(', ')}`).join(' · ');

// Running VMs no other online node can take live (pinned VMs left out).
export function strandedVms(guests, nodes) {
  const online = Object.values(nodes || {}).filter(n => n.status === 'online');
  if (online.length < 2) return [];
  const out = [];
  Object.entries(guests || {}).forEach(([vmid, g]) => {
    if (!isVm(g) || g.status !== 'running' || g.template || g.local_disks?.is_pinned) return;
    const others = online.filter(n => n.name !== g.node);
    const reasons = others.map(n => liveMoveProblem(g, nodes[g.node], n));
    if (others.length && reasons.every(Boolean)) {
      out.push({ vmid, name: g.name || `VM ${vmid}`, node: g.node, reason: others.map((n, i) => `${n.name}: ${reasons[i]}`).join('; ') });
    }
  });
  return out;
}

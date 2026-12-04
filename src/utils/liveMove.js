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
    return `${target.name} has QEMU ${tv.qemu}; this VM runs machine type ${String(guest.running_machine).split('+')[0]}, which needs QEMU ${mv[0]}.${mv[1]} or newer. Update ${target.name}, or stop the VM before moving it`;
  }
  if (guest.cpu_type === 'host') {
    const sm = source?.versions?.cpu_model;
    const tm = tv.cpu_model;
    if (sm && tm && sm.trim() !== tm.trim()) {
      return `This VM uses CPU type host and ${target.name} has a different CPU (${tm} instead of ${sm}); a live move can fail or crash it. Use a generic CPU type such as x86-64-v2-AES, or stop the VM before moving it`;
    }
  }
  return null;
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
      out.push({ vmid, name: g.name || `VM ${vmid}`, node: g.node, reason: reasons[0] });
    }
  });
  return out;
}

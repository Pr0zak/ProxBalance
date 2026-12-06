// Pure helpers for the Cluster Map: find-on-map matching, bubble sizing and
// the drag/tap "move preview" projections. No React in here.

import { failedDisks } from '../../utils/diskHealth.js';
import { liveMoveProblem } from '../../utils/liveMove.js';

// Quick filters for the find bar — each one is a guest predicate.
export const QUICK_FILTERS = [
  { id: 'blocked',  label: "Can't migrate",  test: g => !!(g.local_disks?.is_pinned || g.mount_points?.has_unshared_bind_mount) },
  { id: 'ignored',  label: 'Ignore tag',     test: g => !!g.tags?.has_ignore },
  { id: 'affinity', label: 'Affinity rules', test: g => (g.tags?.exclude_groups || []).length > 0 || (g.tags?.affinity_groups || []).length > 0 },
  { id: 'ha',       label: 'HA-managed',     test: g => !!g.ha_managed },
  { id: 'mounts',   label: 'Mount points',   test: g => !!g.mount_points?.has_mount_points },
];

// Free-text match on VMID, name, or any Proxmox tag. IPs are matched through
// tags because that is where this cluster (and most helper-script installs)
// records a guest's address — the collector has no other IP source.
export const matchesQuery = (g, q) => {
  if (!q) return true;
  if (String(g.vmid).includes(q)) return true;
  if ((g.name || '').toLowerCase().includes(q)) return true;
  return (g.tags?.all_tags || []).some(t => String(t).toLowerCase().includes(q));
};

// Value a guest bubble is sized by, for the active "View by" mode.
export const guestMetric = (g, mode) => {
  if (mode === 'memory') return g.mem_max_gb > 0 ? ((g.mem_used_gb || 0) / g.mem_max_gb) * 100 : 0;
  if (mode === 'allocated') return (g.cpu_cores || 0) + (g.mem_max_gb || 0);
  if (mode === 'disk_io') return ((g.disk_read_bps || 0) + (g.disk_write_bps || 0)) / (1024 * 1024);
  if (mode === 'network') return ((g.net_in_bps || 0) + (g.net_out_bps || 0)) / (1024 * 1024);
  return g.cpu_current || 0;
};

export const isVmType = (g) => {
  const t = (g.type || '').toUpperCase();
  return t === 'VM' || t === 'QEMU';
};

// ---------------------------------------------------------------------------
// Move preview
// ---------------------------------------------------------------------------

// Rough effect of one guest on a node's live load, from current usage only.
// Proxmox reports guest CPU relative to its own vCPUs, so convert to host cores.
export const guestLoad = (g) => {
  const running = g.status === 'running';
  return {
    cores: running ? (g.cpu_current || 0) / 100 * (g.cpu_cores || 0) : 0,
    memGb: running ? (g.mem_used_gb || 0) : 0,
    committedGb: running ? (g.mem_max_gb || 0) : 0,
  };
};

// Node load after adding (sign=+1) or removing (sign=-1) that guest load.
export const projectNode = (node, load, sign) => {
  const total = node.total_mem_gb || 0;
  const committed = node.committed_mem_gb != null
    ? Math.max(0, node.committed_mem_gb + sign * load.committedGb)
    : null;
  return {
    cpu: Math.max(0, (node.cpu_percent || 0) + sign * load.cores / (node.cpu_cores || 1) * 100),
    mem: total > 0 ? Math.max(0, (node.mem_percent || 0) + sign * load.memGb / total * 100) : (node.mem_percent || 0),
    committedPct: committed != null && total > 0 ? committed / total * 100 : null,
  };
};

export const CPU_WARN = 80;
export const MEM_WARN = 85;

// Proxmox HA rule verdicts for moving `guest` to `targetName`, as move checks.
// The collector stores them per target on constrained guests (guest.ha_placement);
// guests no HA rule mentions have none. The server re-checks live on migrate.
export const haPlacementChecks = (guest, targetName) => {
  const v = guest?.ha_placement?.[targetName];
  if (!v) return [];
  return [
    ...(v.blocks || []).map(text => ({ level: 'block', text })),
    ...(v.warnings || []).map(text => ({ level: 'warn', text })),
  ];
};

// Things the operator should know before moving `guest` onto `target`.
// level: 'block' (drop refused) | 'warn' | 'info'
export const moveChecks = (guest, target, proj, allGuests, maintenanceNodes, sourceNode = null) => {
  const out = [];
  if (!guest || !target) return out;
  if (target.status !== 'online') out.push({ level: 'block', text: `${target.name} is offline` });
  if (maintenanceNodes && maintenanceNodes.has(target.name)) out.push({ level: 'block', text: `${target.name} is in maintenance mode` });
  if (guest.local_disks?.is_pinned) out.push({ level: 'block', text: `Pinned to its host: ${guest.local_disks.pinned_reason || 'local/passthrough disk'}` });
  haPlacementChecks(guest, target.name).forEach(c => out.push(c));
  const live = liveMoveProblem(guest, sourceNode, target);
  if (live) out.push({ level: 'block', text: `Can't move it live: ${live}` });
  const badDisks = failedDisks(target.disks);
  if (badDisks.length) out.push({ level: 'warn', text: `${target.name} has a disk that failed SMART (${badDisks.join(', ')})` });

  const excl = guest.tags?.exclude_groups || [];
  const aff = guest.tags?.affinity_groups || [];
  allGuests.forEach(o => {
    if (o.vmid === guest.vmid) return;
    if (o.node === target.name) {
      const shared = (o.tags?.exclude_groups || []).filter(x => excl.includes(x));
      if (shared.length) out.push({ level: 'warn', text: `Anti-affinity: ${o.vmid} ${o.name || ''} (${shared.join(', ')}) already runs on ${target.name}` });
    } else if (o.node === guest.node) {
      const shared = (o.tags?.affinity_groups || []).filter(x => aff.includes(x));
      if (shared.length) out.push({ level: 'warn', text: `Affinity: splits it from ${o.vmid} ${o.name || ''} (${shared.join(', ')}), which stays on ${guest.node}` });
    }
  });

  if (proj) {
    if (proj.cpu > CPU_WARN) out.push({ level: 'warn', text: `CPU would reach about ${Math.round(proj.cpu)}% (over ${CPU_WARN}%)` });
    if (proj.mem > MEM_WARN) out.push({ level: 'warn', text: `Memory would reach about ${Math.round(proj.mem)}% (over ${MEM_WARN}%)` });
    if (proj.committedPct != null && proj.committedPct > 100) {
      out.push({ level: 'warn', text: `Overcommit: ${Math.round(proj.committedPct)}% of RAM would be allocated to running guests` });
    }
  }
  // Proxmox refuses to migrate a container with an unshared bind mount, so
  // this blocks the move (it used to be a warning that the move then failed on).
  if (guest.mount_points?.has_unshared_bind_mount && !isVmType(guest)) {
    out.push({ level: 'block', text: "Host folder mount: Proxmox won't migrate it until the mount is shared" });
  }
  if (guest.tags?.has_ignore) out.push({ level: 'info', text: 'Tagged "ignore": excluded from automation' });
  if (guest.ha_managed) out.push({ level: 'info', text: 'HA-managed: Proxmox CRS may rebalance it again later' });
  if (guest.status !== 'running') out.push({ level: 'info', text: 'Powered off: moves config and disks only, no live load' });
  return out;
};

// Everything the UI needs to render one node during a preview.
export const nodePreview = (node, guest, maintenanceNodes, allGuests, sourceNode = null) => {
  if (!guest) return null;
  const load = guestLoad(guest);
  if (node.name === guest.node) {
    return { role: 'source', ...projectNode(node, load, -1), checks: [], blocked: false, warn: false };
  }
  const proj = projectNode(node, load, +1);
  const checks = moveChecks(guest, node, proj, allGuests, maintenanceNodes, sourceNode);
  return {
    role: 'target',
    ...proj,
    checks,
    blocked: checks.some(c => c.level === 'block'),
    warn: checks.some(c => c.level === 'warn'),
  };
};

// Payload for the existing Confirm Migration dialog (same shape as a recommendation).
export const toConfirmMigration = (guest, targetNode) => ({
  vmid: guest.vmid,
  name: guest.name || `Guest ${guest.vmid}`,
  type: isVmType(guest) ? 'VM' : 'CT',
  source_node: guest.node,
  target_node: targetNode,
  mem_gb: guest.mem_max_gb ?? null,
  reason: 'Manual move planned on the Cluster Map',
});

/**
 * The placement rules (GET /api/placement-rules) a guest belongs to, for the
 * map's hover: `partners` maps each other member's vmid to 'affinity' or
 * 'anti-affinity' (anti wins if a guest is in both), and `rules` lists each
 * rule with every other member and whether that pairing holds now: an
 * affinity partner holds on the same node, an anti-affinity one on another.
 */
export function ruleLinks(rules, vmid, nodeOf) {
  const id = String(vmid);
  const partners = new Map();
  const out = [];
  for (const r of rules || []) {
    const members = r.members || [];
    if (!members.some(m => String(m.vmid) === id)) continue;
    const anti = r.kind === 'anti-affinity';
    const self = nodeOf(id);
    const others = members.filter(m => String(m.vmid) !== id).map(m => {
      const node = nodeOf(String(m.vmid)) ?? m.node;
      return { vmid: m.vmid, name: m.name || `guest ${m.vmid}`, node, ok: anti ? node !== self : node === self };
    });
    if (!others.length) continue;
    others.forEach(o => {
      const k = String(o.vmid);
      if (anti || !partners.has(k)) partners.set(k, anti ? 'anti-affinity' : 'affinity');
    });
    out.push({ id: r.id, name: r.name, kind: r.kind, hard: !!r.hard, source: r.source, others });
  }
  return { partners, rules: out };
}

// /api/node-scores gives offline and maintenance nodes (and per-guest options
// that are ruled out) suitability_rating 0 with score 999999 or disqualified:
// that 0 is not a headroom reading. Returns the rating, or null when the node
// is not eligible or has no score.
export const isIneligible = (ns) => !!ns && (!!ns.disqualified || (typeof ns.score === 'number' && ns.score >= 999999));
export const headroomOf = (ns) => (ns && !isIneligible(ns) && typeof ns.suitability_rating === 'number') ? ns.suitability_rating : null;

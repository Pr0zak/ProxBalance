"""
Will a live migration of this VM to that node work?

Two Proxmox limits that storage and capacity checks don't see:

* **QEMU version.** A running VM uses a versioned machine type (for example
  ``pc-q35-11.1``), fixed when it started. A node whose QEMU is older than
  that machine version can't receive it: Proxmox aborts the migration. The
  check uses the VM's *running* machine, not the source node's QEMU package,
  because a VM started before its node was upgraded still runs the old
  machine and can move to a node with the old QEMU.
* **CPU type ``host``.** A VM with ``cpu: host`` sees the exact CPU of the
  node it started on. Proxmox supports live migration of such a VM only
  between nodes with the same CPU model; elsewhere it fails or the VM
  crashes when it uses a missing instruction.

Containers and stopped VMs are not affected: they don't move live.

Missing data (an older collector, a token that can't read a value) never
blocks a move; it only means the check could not run.
"""

import re
from collections import defaultdict
from typing import Any, Dict, List, Optional, Tuple

_MACHINE_RE = re.compile(r"-(\d+)\.(\d+)")


def parse_version(text: Any) -> Optional[Tuple[int, ...]]:
    """Leading numeric version as a tuple: '9.2.21' -> (9, 2, 21), '11.0.0-3' -> (11, 0, 0).

    Compared as numbers, so 9.2.21 is newer than 9.2.2.
    """
    if not text:
        return None
    m = re.match(r"\s*(\d+(?:\.\d+)*)", str(text))
    if not m:
        return None
    return tuple(int(p) for p in m.group(1).split("."))


def pve_version_from_status(pveversion: Any) -> Optional[str]:
    """'pve-manager/9.3.1/4cbab7...' -> '9.3.1'."""
    if not pveversion:
        return None
    parts = str(pveversion).split("/")
    return parts[1] if len(parts) > 1 and parse_version(parts[1]) else None


def machine_version(machine: Any) -> Optional[Tuple[int, int]]:
    """'pc-q35-11.1+pve0' -> (11, 1); None when the machine type carries no version."""
    if not machine:
        return None
    m = _MACHINE_RE.search(str(machine))
    return (int(m.group(1)), int(m.group(2))) if m else None


def cpu_type(config: Dict[str, Any]) -> str:
    """The VM's CPU type from its config ('host', 'x86-64-v2-AES', ...)."""
    raw = str(config.get("cpu") or "").strip()
    if not raw:
        return ""
    for part in raw.split(","):
        if "=" not in part:
            return part.strip()
        key, _, value = part.partition("=")
        if key.strip() == "cputype":
            return value.strip()
    return ""


_KERNEL_RE = re.compile(r"(\d+)\.(\d+)\.(\d+)-(\d+)")
_KERNEL_PKG_RE = re.compile(r"^(?:proxmox|pve)-kernel-(\d+\.\d+\.\d+-\d+)-pve(?:-signed)?$")


def kernel_version(text: Any) -> Optional[Tuple[int, int, int, int]]:
    """'7.0.2-6-pve' or '7.0.14-32' -> (7, 0, 2, 6); the build number counts."""
    m = _KERNEL_RE.search(str(text or ""))
    return tuple(int(p) for p in m.groups()) if m else None  # type: ignore[return-value]


def pending_kernel(packages: List[Dict[str, Any]], running: Any) -> Optional[str]:
    """A newer build of the running kernel series that is installed, or None.

    That kernel loads on the next reboot, so the node is waiting for one.
    Only the series the node runs (7.0 for 7.0.2-6) counts: a node pinned to
    an older series on purpose (a driver that doesn't build on the new one)
    is not flagged for the newer series it also has installed.

    Args:
        packages: ``/nodes/{node}/apt/versions`` entries.
        running: the running kernel release, e.g. '7.0.2-6-pve'.
    """
    run = kernel_version(running)
    if not run:
        return None
    best: Optional[Tuple[int, int, int, int]] = None
    best_text = None
    for pkg in packages or []:
        m = _KERNEL_PKG_RE.match(str(pkg.get("Package") or ""))
        if not m or (pkg.get("CurrentState") not in (None, "Installed")):
            continue
        v = kernel_version(m.group(1))
        if v and v[:2] == run[:2] and v > run and (best is None or v > best):
            best, best_text = v, m.group(1)
    return best_text


def _versions(node: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    return (node or {}).get("versions") or {}


def live_move_problem(guest: Dict[str, Any], source: Optional[Dict[str, Any]],
                      target: Optional[Dict[str, Any]]) -> Optional[str]:
    """Why a live migration of ``guest`` to ``target`` would fail, or None.

    The text does not name the target node; callers that show it put
    ``<node>: `` or ``to <node>`` in front.

    Args:
        guest: guest entry from cluster_cache.json.
        source: the node the guest is on (cache entry), or None.
        target: the target node (cache entry), or None.
    """
    if guest.get("type") not in ("VM", "qemu") or guest.get("status") != "running" or not target:
        return None
    tv = _versions(target)

    machine = guest.get("running_machine")
    mv = machine_version(machine)
    tq = parse_version(tv.get("qemu"))
    if mv and tq and mv > tq[:2]:
        return (f"QEMU {tv.get('qemu')}; this VM's machine type "
                f"{str(machine).split('+')[0]} requires QEMU {mv[0]}.{mv[1]} or newer")

    if guest.get("cpu_type") == "host":
        sm = _versions(source).get("cpu_model")
        tm = tv.get("cpu_model")
        if sm and tm and sm.strip() != tm.strip():
            return (f"CPU type host and a different CPU "
                    f"({tm} instead of {sm})")
    return None


def _covering_storage(path: str, node: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The storage on ``node`` whose path is the longest prefix of ``path``."""
    best = None
    for st in (node or {}).get("storage") or []:
        sp = str(st.get("path") or "").rstrip("/")
        if sp and (path == sp or path.startswith(sp + "/")):
            if best is None or len(sp) > len(str(best.get("path")).rstrip("/")):
                best = st
    return best


def bind_mount_problem(guest: Dict[str, Any], source: Optional[Dict[str, Any]],
                       target: Optional[Dict[str, Any]]) -> Optional[str]:
    """Why ``guest`` (a container) would not start on ``target`` because of a bind mount, or None.

    Proxmox cannot see host mounts, so a bind-mount source is checked through
    the path-based storage that covers it on the source node (for example a
    ``dir`` storage at /nfs/DATA for a bind mount of /nfs/DATA/ZILO). The
    target must have the same storage, active. A source path that no storage
    covers is not checked. The text does not name the target node.
    """
    if guest.get("type") not in ("CT", "lxc") or not target or not source:
        return None
    mounts = ((guest.get("mount_points") or {}).get("mount_points")) or []
    target_storage = {st.get("storage"): st for st in target.get("storage") or []}
    for mp in mounts:
        if not mp.get("is_bind_mount"):
            continue
        path = str(mp.get("source") or "").rstrip("/")
        covering = _covering_storage(path, source)
        if not covering:
            continue
        sid = covering.get("storage")
        on_target = target_storage.get(sid)
        if on_target is None:
            return f"bind mount {path} needs storage {sid}, which is not set up on this node"
        if not on_target.get("active"):
            return f"bind mount {path} needs storage {sid}, which is inactive on this node"
    return None


def unchecked_bind_mounts(guest: Dict[str, Any], source: Optional[Dict[str, Any]]) -> List[str]:
    """Bind-mount sources of a container that no storage on ``source`` covers.

    bind_mount_problem can't check these: a move goes ahead as if the path
    existed on every node.
    """
    if guest.get("type") not in ("CT", "lxc"):
        return []
    mounts = ((guest.get("mount_points") or {}).get("mount_points")) or []
    return [str(mp.get("source") or "").rstrip("/") for mp in mounts
            if mp.get("is_bind_mount")
            and not _covering_storage(str(mp.get("source") or "").rstrip("/"), source)]


def unchecked_note(paths: List[str]) -> Optional[str]:
    """'Bind mount /nfs/X not checked: no Proxmox storage covers it', or None."""
    if not paths:
        return None
    if len(paths) == 1:
        return f"Bind mount {paths[0]} not checked: no Proxmox storage covers it"
    return f"Bind mounts {', '.join(paths)} not checked: no Proxmox storage covers them"


# Local storage types whose volumes Proxmox can't copy with their snapshots:
# a move of a guest with a snapshot on one aborts with "non-migratable snapshot
# exists". ZFS and Btrfs export snapshots; shared storages are not copied.
_NO_SNAPSHOT_MOVE_TYPES = ("lvmthin", "lvm")


def snapshot_problem(guest: Dict[str, Any], source: Optional[Dict[str, Any]]) -> Optional[str]:
    """Why ``guest`` can't move from ``source`` at all because of a snapshot, or None.

    Proxmox refuses to move a local LVM volume that has snapshots, to any
    node, after it has already stopped a running container. Unknown data
    (no snapshot field, no storage list) never blocks a move.
    """
    snap = guest.get("snapshot")
    if not snap or not source:
        return None
    storages = {st.get("storage"): st for st in source.get("storage") or []}
    for disk in guest.get("disks") or []:
        st = storages.get(disk.get("storage"))
        if st and not st.get("shared") and st.get("type") in _NO_SNAPSHOT_MOVE_TYPES:
            return (f"snapshot {snap} on {st.get('storage')} ({st.get('type')}); "
                    f"Proxmox can't move a disk with snapshots on this storage type")
    return None


def move_problem(guest: Dict[str, Any], source: Optional[Dict[str, Any]],
                 target: Optional[Dict[str, Any]]) -> Optional[str]:
    """Why moving ``guest`` to ``target`` would fail: a snapshot on local LVM
    storage, a live-move limit (running VMs) or a bind mount the target lacks
    (containers). None when none applies."""
    return (snapshot_problem(guest, source)
            or live_move_problem(guest, source, target)
            or bind_mount_problem(guest, source, target))


def version_groups(nodes: Dict[str, Dict[str, Any]], key: str = "pve") -> Dict[str, List[str]]:
    """Online nodes grouped by a version field, e.g. {'9.3.1': ['n3'], '9.2.2': ['n1', 'n2']}."""
    groups: Dict[str, List[str]] = defaultdict(list)
    for name, node in sorted(nodes.items()):
        if node.get("status") != "online":
            continue
        value = _versions(node).get(key)
        if value:
            groups[str(value)].append(name)
    return dict(groups)


def describe_groups(groups: Dict[str, List[str]]) -> str:
    """'9.3.1: n3 · 9.2.2: n1, n2', newest first."""
    order = sorted(groups, key=lambda v: parse_version(v) or (), reverse=True)
    return " · ".join(f"{v}: {', '.join(groups[v])}" for v in order)


def live_targets(guest: Dict[str, Any], nodes: Dict[str, Dict[str, Any]]) -> Tuple[List[str], Dict[str, str]]:
    """Online nodes this running VM could live-migrate to, and why each other one can't."""
    source = nodes.get(guest.get("node") or "")
    ok: List[str] = []
    blocked: Dict[str, str] = {}
    for name, node in sorted(nodes.items()):
        if name == guest.get("node") or node.get("status") != "online":
            continue
        problem = live_move_problem(guest, source, node)
        if problem:
            blocked[name] = problem
        else:
            ok.append(name)
    return ok, blocked


def stranded_vms(guests: Dict[str, Dict[str, Any]], nodes: Dict[str, Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Running VMs that no other online node can take live, with the reasons.

    Pinned VMs (local disks, passthrough) are left out: they can't move
    live anyway, for a reason the owner already sees.
    """
    out: List[Dict[str, Any]] = []
    online = [n for n, v in nodes.items() if v.get("status") == "online"]
    if len(online) < 2:
        return out
    for vmid, g in sorted(guests.items(), key=lambda kv: str(kv[0])):
        if g.get("type") not in ("VM", "qemu") or g.get("status") != "running" or g.get("template"):
            continue
        if (g.get("local_disks") or {}).get("is_pinned"):
            continue
        ok, blocked = live_targets(g, nodes)
        if not ok and blocked:
            out.append({"vmid": str(vmid), "name": g.get("name") or f"VM {vmid}",
                        "node": g.get("node"), "blocked": blocked})
    return out


def annotate_nodes(nodes: Dict[str, Dict[str, Any]]) -> None:
    """Mark each node's version as behind the newest in the cluster (``versions.behind``)."""
    newest_pve = max((parse_version(_versions(n).get("pve")) or () for n in nodes.values()), default=())
    newest_qemu = max((parse_version(_versions(n).get("qemu")) or () for n in nodes.values()), default=())
    for node in nodes.values():
        v = node.get("versions")
        if not v:
            continue
        behind = []
        if newest_pve and (parse_version(v.get("pve")) or newest_pve) < newest_pve:
            behind.append("pve")
        if newest_qemu and (parse_version(v.get("qemu")) or newest_qemu) < newest_qemu:
            behind.append("qemu")
        v["behind"] = behind

"""
Node evacuation, session management, and storage verification for ProxBalance.

Provides file-based session tracking for evacuation operations, storage
compatibility verification across nodes, and the background execution logic
that migrates (or powers off / ignores) every guest on a source node to
the remaining available nodes.
"""

import json
import os
import sys
import re
import tempfile
import time
import threading
import traceback
import uuid
from typing import Any, Dict, List, Optional, Set, Tuple

from proxbalance.live_move import bind_mount_problem, live_move_problem, snapshot_problem
from proxbalance.placement_rules import anti_affinity_conflict, build_rules
from proxbalance.start_recovery import guest_state, recover_failed_start, task_succeeded
from proxbalance.config_manager import (
    SESSIONS_DIR,
    CACHE_FILE,
    DISK_PREFIXES,
    load_config,
    trigger_collection,
)
from proxbalance.pve_client import submit_migration
from proxbalance.pve_errors import describe_pve_error
from proxbalance.rolling_update import find_self_guest
from proxbalance.storage import (
    get_node_storage,
    verify_storage_availability,
)
from proxbalance.ha_rules import HA_PREFERENCE_PENALTY, check_ha_placement, fetch_ha_data



# Longest wait for one move, the same as automation's default. A large
# container copied over the network takes far longer than ten minutes.
MIGRATION_MAX_WAIT = 7200


class EvacuationStopped(Exception):
    """The evacuation ended early; guests after this one were not moved."""


def _app_config() -> Dict[str, Any]:
    """config.json, or {} when it can't be read."""
    config = load_config()
    return {} if config.get("error") else config


def split_pve_tags(raw: Optional[str]) -> List[str]:
    """Split a Proxmox ``tags`` config value into tags.

    Proxmox stores tags separated by ``;`` (and accepts ``,`` and spaces), so
    ``"claude;ignore"`` is two tags.
    """
    return [t for t in re.split(r"[;,\s]+", raw or "") if t]

def _ha_verdicts(
    vmid: Any,
    candidates: List[Dict[str, Any]],
    ha_data: Optional[Dict[str, Any]],
    guests: Optional[Dict[str, Any]],
    pending_moves: Optional[Dict[str, str]],
) -> Dict[str, Dict[str, Any]]:
    """Proxmox HA rule verdict for each candidate node (empty without HA data).

    Args:
        vmid: Guest ID.
        candidates: Dicts with a 'node' key.
        ha_data: Compact HA snapshot (see proxbalance.ha_rules).
        guests: Cluster cache guests, for peer names and statuses.
        pending_moves: vmid (str) -> node for guests already placed this run.

    Returns:
        Node name -> check_ha_placement() result.
    """
    if not ha_data:
        return {}
    online = [n['node'] for n in candidates]
    return {
        n['node']: check_ha_placement(vmid, n['node'], ha_data, guests or {},
                                      pending_moves=pending_moves, online_nodes=online)
        for n in candidates
    }


def _live_blocked(vmid: Any, guest_type: str, status: str, cluster_guests: Dict[str, Any],
                  nodes: Dict[str, Any], source_node: str, candidates: List[str]) -> Dict[str, str]:
    """Candidate nodes this guest can't move to, with the reason (see live_move).

    A running VM: live-migration limits. A container: bind mounts whose
    storage the candidate lacks. Any guest: a snapshot on local LVM
    storage blocks every candidate.
    """
    guest = dict(cluster_guests.get(str(vmid)) or {})
    snap = snapshot_problem(guest, nodes.get(source_node))
    if snap:
        return {name: snap for name in candidates}
    if guest_type == "lxc":
        guest["type"] = "CT"
        check = bind_mount_problem
    elif guest_type == "qemu" and status == "running":
        guest.update({"type": "VM", "status": "running"})
        check = live_move_problem
    else:
        return {}
    out = {}
    for name in candidates:
        problem = check(guest, nodes.get(source_node), nodes.get(name))
        if problem:
            out[name] = problem
    return out


def _rule_blocked(vmid: Any, tags: List[str], candidates: List[str], cluster_guests: Dict[str, Any],
                  pending: Dict[str, str], config: Dict[str, Any], pools_available: Optional[bool]) -> Dict[str, str]:
    """Candidate nodes an anti-affinity rule (``exclude_*`` tag or pool rule)
    forbids for this guest, with the reason.

    Args:
        vmid: Guest ID.
        tags: The guest's tags, read live.
        candidates: Node names to judge.
        cluster_guests: Cluster cache guests.
        pending: vmid (str) -> node for guests already placed by this evacuation.
        config: The app config, for pool rules.
        pools_available: False when the collector could not read the pools.
    """
    guests = {}
    for key, guest in (cluster_guests or {}).items():
        vid = str(guest.get("vmid", key))
        guests[vid] = {**guest, "node": pending[vid]} if vid in pending else guest
    vid = str(vmid)
    # Live tags win over the cache: a tag may have been added since the last collection.
    guests[vid] = {**guests.get(vid, {}), "vmid": vmid, "tags": ";".join(tags)}
    rules_cfg = ((config or {}).get("automated_migrations") or {}).get("rules") or {}
    rules = build_rules(guests, rules_cfg, pools_available)
    out = {}
    for name in candidates:
        conflict = anti_affinity_conflict(vid, name, rules, guests)
        if conflict:
            out[name] = conflict
    return out


def _self_last(guest_vmids: List[Any], self_vmid: Optional[str]) -> List[Any]:
    """The same guests with ProxBalance's own container at the end.

    Moving it restarts this process, so everything else has to be done first.
    """
    return ([v for v in guest_vmids if str(v) != self_vmid]
            + [v for v in guest_vmids if str(v) == self_vmid])


def _ha_none_allowed(verdicts: Dict[str, Dict[str, Any]]) -> str:
    """Reason string when HA rules leave no candidate node."""
    parts = [f"{node}: {v['blocks'][0]}" for node, v in sorted(verdicts.items()) if v['blocks']]
    return "No target node allowed: " + "; ".join(parts)


# ---------------------------------------------------------------------------
# Session file helpers
# ---------------------------------------------------------------------------

def _get_session_file(session_id: str) -> str:
    """Get the file path for a session"""
    return os.path.join(SESSIONS_DIR, f"{session_id}.json")

def _process_mark(pid: Optional[int] = None) -> Optional[str]:
    """Identity of a running process: boot, PID and start time. None when gone.

    A PID alone is not enough: after the container restarts, the number can
    belong to something else.
    """
    pid = pid or os.getpid()
    try:
        with open(f"/proc/{pid}/stat") as f:
            started = f.read().rsplit(")", 1)[1].split()[19]
        with open("/proc/sys/kernel/random/boot_id") as f:
            boot = f.read().strip()
    except (OSError, IndexError):
        return None
    return f"{boot}:{pid}:{started}"


def _owner_gone(session: Dict[str, Any]) -> bool:
    """True when the process that ran this unfinished session no longer exists."""
    owner = session.get("owner")
    if not owner:
        return False
    try:
        return _process_mark(int(owner.split(":")[1])) != owner
    except (IndexError, ValueError):
        return False


def _read_session(session_id: str) -> Optional[Dict[str, Any]]:
    """Read session from file.

    A session whose process is gone is reported as failed: the evacuation
    runs in the API process, so a restart ends it.
    """
    session_file = _get_session_file(session_id)
    if os.path.exists(session_file):
        try:
            with open(session_file, 'r') as f:
                session = json.load(f)
        except Exception as e:
            print(f"Error reading session {session_id}: {e}", file=sys.stderr)
            return None
        if not session.get("completed") and _owner_gone(session):
            session["status"] = "failed"
            session["completed"] = True
            session["error"] = "ProxBalance restarted before the evacuation finished. Guests not listed were not moved."
        return session
    return None


def _write_session(session_id: str, session_data: Dict[str, Any]) -> None:
    """Write session to file (atomically: the page polls it while it changes)."""
    session_file = _get_session_file(session_id)
    try:
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(session_file), suffix=".tmp")
        with os.fdopen(fd, 'w') as f:
            json.dump(session_data, f)
        os.replace(tmp, session_file)
    except Exception as e:
        print(f"Error writing session {session_id}: {e}", file=sys.stderr)


def running_evacuation() -> Optional[Dict[str, Any]]:
    """``{"session_id", "node"}`` of an evacuation still running, or None."""
    try:
        names = os.listdir(SESSIONS_DIR)
    except OSError:
        return None
    for name in names:
        if not name.endswith(".json"):
            continue
        session = _read_session(name[:-5])
        # Sessions written before owners were recorded can't be judged; skip them.
        if session and session.get("owner") and not session.get("completed"):
            return {"session_id": name[:-5], "node": session.get("node")}
    return None


# ---------------------------------------------------------------------------
# Evacuation progress helpers
# ---------------------------------------------------------------------------

def _update_evacuation_progress(session_id: str, processed: int, successful: int, failed: int, result: Dict[str, Any]) -> None:
    """Helper to update evacuation session progress"""
    session = _read_session(session_id)
    if session:
        session["progress"]["processed"] = processed
        session["progress"]["successful"] = successful
        session["progress"]["failed"] = failed
        session["results"].append(result)
        _write_session(session_id, session)


# ---------------------------------------------------------------------------
# Evacuation status query
# ---------------------------------------------------------------------------

def get_evacuation_status(session_id: str) -> Tuple[Dict[str, Any], int]:
    """Get the status of an ongoing evacuation.

    Args:
        session_id: UUID string identifying the evacuation session.

    Returns:
        Tuple of (result_dict, http_status_code).
    """
    session = _read_session(session_id)
    if not session:
        return {"success": False, "error": "Session not found"}, 404

    # Return session data
    return {
        "success": True,
        "session_id": session_id,
        "status": session.get("status"),
        "progress": session.get("progress", {}),
        "results": session.get("results", []),
        "error": session.get("error"),
        "completed": session.get("completed", False)
    }, 200


# ---------------------------------------------------------------------------
# Main evacuation orchestration
# ---------------------------------------------------------------------------

def evacuate_node(proxmox: Any, source_node: str, maintenance_nodes: Optional[List[str]] = None, confirm: bool = False,
                  guest_actions: Optional[Dict[str, str]] = None, target_node: Optional[str] = None, guest_targets: Optional[Dict[str, str]] = None) -> Tuple[Dict[str, Any], int]:
    """Plan and optionally execute evacuation of all guests from a node.

    When *confirm* is ``False`` (the default), only the migration plan is
    returned for review.  When ``True``, the evacuation is started in a
    background thread and a session ID is returned for progress polling.

    Args:
        proxmox: ProxmoxAPI client instance.
        source_node: Name of the node to evacuate.
        maintenance_nodes: Set/list of node names to exclude as targets.
        confirm: If True, execute the evacuation; otherwise return the plan.
        guest_actions: Dict mapping vmid (str) to action ('migrate'/'ignore'/'poweroff').
        target_node: Optional forced target node for all migrations.
        guest_targets: Optional dict mapping vmid (str) to per-guest target node.

    Returns:
        Tuple of (result_dict, http_status_code).
    """
    try:
        if maintenance_nodes is None:
            maintenance_nodes = set()
        else:
            maintenance_nodes = set(maintenance_nodes)
        if guest_actions is None:
            guest_actions = {}
        if guest_targets is None:
            guest_targets = {}

        if not source_node:
            return {"success": False, "error": "Missing node parameter"}, 400

        # Load cluster data to find guests on the node
        if not os.path.exists(CACHE_FILE):
            return {"success": False, "error": "No cluster data available"}, 500

        with open(CACHE_FILE, 'r') as f:
            cluster_data = json.load(f)

        # Access nodes as dictionary
        nodes = cluster_data.get('nodes', {})

        if source_node not in nodes:
            return {"success": False, "error": f"Node {source_node} not found"}, 404

        source_node_data = nodes[source_node]
        guest_vmids = source_node_data.get('guests', [])

        if not guest_vmids:
            return {"success": False, "error": f"No guests found on node {source_node}"}, 400

        if confirm:
            busy = running_evacuation()
            if busy:
                return {"success": False, "error": f"An evacuation of {busy['node']} is still running"}, 409

        app_config = _app_config()
        self_vmid = find_self_guest(cluster_data.get('guests', {}), app_config)
        guest_vmids = _self_last(guest_vmids, self_vmid)

        print(f"Found {len(guest_vmids)} guests on {source_node}: {guest_vmids}", file=sys.stderr)

        # Get available target nodes (excluding source and maintenance nodes)
        available_nodes = []
        for node_name, node_data in nodes.items():
            if (node_name != source_node and
                node_data.get('status') == 'online' and
                node_name not in maintenance_nodes):
                available_nodes.append({
                    'node': node_name,
                    'cpu': node_data.get('cpu_percent', 0),
                    'mem': node_data.get('mem_percent', 0)
                })

        if not available_nodes:
            return {"success": False, "error": "No available target nodes for evacuation"}, 400

        # If target_node is specified, validate it's in available_nodes
        if target_node:
            if target_node not in [n['node'] for n in available_nodes]:
                return {
                    "success": False,
                    "error": f"{target_node} is offline, in maintenance or the source node"
                }, 400
            print(f"Using forced target node: {target_node}", file=sys.stderr)
        else:
            print(f"Available target nodes: {[n['node'] for n in available_nodes]}", file=sys.stderr)

        # Generate migration plan first
        migration_plan = []

        # Proxmox HA rules, read live (cache fallback); guests placed earlier in
        # the plan count as already moved.
        ha_data = fetch_ha_data(proxmox) or cluster_data.get('ha_rules')
        cluster_guests = cluster_data.get('guests', {})
        ha_pending: Dict[str, str] = {}

        # Track pending assignments to distribute load evenly
        pending_counts = {n['node']: 0 for n in available_nodes}

        # Get storage info for all available target nodes
        target_storage_map = {}
        for node_info in available_nodes:
            node = node_info['node']
            try:
                storage_list = proxmox.nodes(node).storage.get()
                # Create set of available storage IDs
                available_storage = set()
                for storage in storage_list:
                    if storage.get('enabled', 1) and storage.get('active', 0):
                        available_storage.add(storage.get('storage'))
                target_storage_map[node] = available_storage
            except Exception as e:
                print(f"Warning: Could not get storage for {node}: {e}", file=sys.stderr)
                target_storage_map[node] = set()

        for idx, vmid in enumerate(guest_vmids):
            try:
                # Determine guest type and get config
                guest_type = None
                guest_config = None
                guest_status = None

                try:
                    guest_config = proxmox.nodes(source_node).qemu(vmid).config.get()
                    guest_status = proxmox.nodes(source_node).qemu(vmid).status.current.get()
                    guest_type = "qemu"
                except Exception:
                    try:
                        guest_config = proxmox.nodes(source_node).lxc(vmid).config.get()
                        guest_status = proxmox.nodes(source_node).lxc(vmid).status.current.get()
                        guest_type = "lxc"
                    except Exception as e:
                        migration_plan.append({
                            "vmid": vmid,
                            "name": f"Unknown-{vmid}",
                            "type": "unknown",
                            "status": "unknown",
                            "target": None,
                            "will_restart": False,
                            "skipped": True,
                            "skip_reason": f"Could not read the guest type: {str(e)}"
                        })
                        continue

                # Get guest details - for LXC prefer hostname, for QEMU prefer name
                if guest_type == "lxc":
                    guest_name = (
                        guest_config.get('hostname') or
                        guest_config.get('name') or
                        guest_config.get('description') or
                        f'CT-{vmid}'
                    )
                else:  # qemu
                    guest_name = (
                        guest_config.get('name') or
                        guest_config.get('description') or
                        f'VM-{vmid}'
                    )

                # Clean up description if it has newlines (use first line only)
                if '\n' in str(guest_name):
                    guest_name = str(guest_name).split('\n')[0].strip()
                current_status = guest_status.get('status', 'unknown')

                # Check for 'ignore' tag
                tags = split_pve_tags(guest_config.get('tags'))
                if 'ignore' in [t.strip().lower() for t in tags]:
                    migration_plan.append({
                        "vmid": vmid,
                        "name": guest_name,
                        "type": guest_type,
                        "status": current_status,
                        "target": None,
                        "will_restart": False,
                        "skipped": True,
                        "skip_reason": "Has the 'ignore' tag; stays on this node during maintenance.",
                        "storage_volumes": [],
                        "storage_compatible": True
                    })
                    continue

                # Extract storage requirements for this guest
                storage_volumes = set()
                for key, value in guest_config.items():
                    # Disk keys like scsi0, ide0, virtio0, mp0, rootfs
                    if key.startswith(DISK_PREFIXES):
                        # Value format is typically "storage:vm-disk-id" or "storage:subvol-id"
                        if isinstance(value, str) and ':' in value:
                            storage_id = value.split(':')[0]
                            storage_volumes.add(storage_id)

                # Filter available nodes to only those with compatible storage
                compatible_nodes = []
                for node_info in available_nodes:
                    node = node_info['node']
                    node_storage = target_storage_map.get(node, set())
                    missing_storage = storage_volumes - node_storage

                    if not missing_storage:
                        compatible_nodes.append(node_info)

                # Check if any compatible nodes exist
                if not compatible_nodes:
                    # No compatible targets - mark as skipped
                    missing_on_all = storage_volumes - set.intersection(*[target_storage_map.get(n['node'], set()) for n in available_nodes]) if available_nodes else storage_volumes
                    migration_plan.append({
                        "vmid": vmid,
                        "name": guest_name,
                        "type": guest_type,
                        "status": current_status,
                        "target": None,
                        "will_restart": False,
                        "skipped": True,
                        "skip_reason": f"No target has storage {', '.join(sorted(missing_on_all))}",
                        "storage_volumes": list(storage_volumes),
                        "storage_compatible": False
                    })
                    continue

                candidate_names = [n['node'] for n in compatible_nodes]
                live_only = _live_blocked(vmid, guest_type, current_status, cluster_guests, nodes,
                                          source_node, candidate_names)
                live_blocked = {**_rule_blocked(vmid, tags, candidate_names, cluster_guests, ha_pending,
                                                app_config, cluster_data.get('pools_available')),
                                **live_only}
                requested_live = guest_targets.get(str(vmid)) or target_node
                if live_blocked and (requested_live in live_blocked
                                     or all(n['node'] in live_blocked for n in compatible_nodes)):
                    live_node = requested_live if requested_live in live_blocked else next(iter(live_blocked))
                    reason = live_blocked[live_node]
                    migration_plan.append({
                        "vmid": vmid,
                        "name": guest_name,
                        "type": guest_type,
                        "status": current_status,
                        "target": None,
                        "will_restart": False,
                        "skipped": True,
                        "skip_reason": f"Can't move to {live_node}: {reason}",
                        "live_move_blocked": live_node in live_only,
                        "storage_volumes": list(storage_volumes),
                        "storage_compatible": True
                    })
                    continue
                compatible_nodes = [n for n in compatible_nodes if n['node'] not in live_blocked]

                ha_by_node = _ha_verdicts(vmid, compatible_nodes, ha_data, cluster_guests, ha_pending)
                ha_skip = None

                # Find best target node - priority: guest_targets > target_node > auto-select
                vmid_str = str(vmid)
                if vmid_str in guest_targets:
                    # Use per-guest target override
                    requested_target = guest_targets[vmid_str]
                    if requested_target not in [n['node'] for n in compatible_nodes]:
                        # Requested target not compatible - skip this guest
                        missing_storage = storage_volumes - target_storage_map.get(requested_target, set())
                        migration_plan.append({
                            "vmid": vmid,
                            "name": guest_name,
                            "type": guest_type,
                            "status": current_status,
                            "target": None,
                            "will_restart": False,
                            "skipped": True,
                            "skip_reason": f"{requested_target} is missing storage {', '.join(sorted(missing_storage))}",
                            "storage_volumes": list(storage_volumes),
                            "storage_compatible": False
                        })
                        continue
                    selected_target = requested_target
                    if ha_by_node.get(selected_target, {}).get('blocks'):
                        ha_skip = f"{selected_target}: {ha_by_node[selected_target]['blocks'][0]}"
                elif target_node:
                    # Check if forced target_node is compatible with this guest's storage
                    if target_node not in [n['node'] for n in compatible_nodes]:
                        # Forced target not compatible - skip this guest
                        migration_plan.append({
                            "vmid": vmid,
                            "name": guest_name,
                            "type": guest_type,
                            "status": current_status,
                            "target": None,
                            "will_restart": False,
                            "skipped": True,
                            "skip_reason": f"{target_node} is missing storage {', '.join(sorted(storage_volumes - target_storage_map.get(target_node, set())))}",
                            "storage_volumes": list(storage_volumes),
                            "storage_compatible": False
                        })
                        continue
                    selected_target = target_node
                    if ha_by_node.get(selected_target, {}).get('blocks'):
                        ha_skip = f"{selected_target}: {ha_by_node[selected_target]['blocks'][0]}"
                else:
                    # Auto-select best target based on load, among nodes HA rules allow
                    ha_allowed = [n for n in compatible_nodes if not ha_by_node.get(n['node'], {}).get('blocks')]
                    if ha_allowed:
                        selected_target = min(ha_allowed, key=lambda n: (
                            n['cpu'] + n['mem'] + (pending_counts[n['node']] * 10)
                            + (HA_PREFERENCE_PENALTY if ha_by_node.get(n['node'], {}).get('lower_preference') else 0)
                        ))['node']
                    else:
                        selected_target = None
                        ha_skip = _ha_none_allowed(ha_by_node)
                if ha_skip:
                    migration_plan.append({
                        "vmid": vmid,
                        "name": guest_name,
                        "type": guest_type,
                        "status": current_status,
                        "target": None,
                        "will_restart": False,
                        "skipped": True,
                        "skip_reason": ha_skip,
                        "storage_volumes": list(storage_volumes),
                        "storage_compatible": True
                    })
                    continue
                pending_counts[selected_target] += 1
                ha_pending[vmid_str] = selected_target

                # Determine if will restart
                will_restart = False
                if guest_type == "qemu":
                    # QEMU VMs use online migration, no restart if running
                    will_restart = (current_status != "running")
                else:  # lxc
                    # LXC containers restart during migration
                    will_restart = (current_status == "running")

                migration_plan.append({
                    "vmid": vmid,
                    "name": guest_name,
                    "type": guest_type,
                    "status": current_status,
                    "target": selected_target,
                    "will_restart": will_restart,
                    "skipped": False,
                    "skip_reason": None,
                    "storage_volumes": list(storage_volumes),
                    "storage_compatible": True,
                    "ha_warnings": ha_by_node.get(selected_target, {}).get('warnings', []),
                    # node -> reason; picking one of these in the plan would fail
                    "blocked_targets": live_blocked,
                    "is_self": vmid_str == self_vmid,
                })

            except Exception as e:
                migration_plan.append({
                    "vmid": vmid,
                    "name": f"Unknown-{vmid}",
                    "type": "unknown",
                    "status": "unknown",
                    "target": None,
                    "will_restart": False,
                    "skipped": True,
                    "skip_reason": str(e),
                    "storage_volumes": [],
                    "storage_compatible": False
                })

        # If not confirmed, return the plan for review
        if not confirm:
            return {
                "success": True,
                "plan": migration_plan,
                "source_node": source_node,
                "available_targets": [n['node'] for n in available_nodes],
                "total_guests": len(migration_plan),
                "will_migrate": len([p for p in migration_plan if not p['skipped']]),
                "will_skip": len([p for p in migration_plan if p['skipped']])
            }, 200

        # Execute evacuation if confirmed - start in background thread
        session_id = str(uuid.uuid4())
        print(f"Starting confirmed evacuation of node {source_node} (session: {session_id})", file=sys.stderr)

        # Initialize session
        session_data = {
            "status": "starting",
            "node": source_node,
            "progress": {
                "total": len(guest_vmids),
                "processed": 0,
                "successful": 0,
                "failed": 0,
                "current_guest": None,
                "remaining": len(guest_vmids)
            },
            "results": [],
            "completed": False,
            "error": None,
            "owner": _process_mark()
        }
        _write_session(session_id, session_data)

        # Start evacuation in background thread
        def run_evacuation():
            _execute_evacuation(session_id, source_node, guest_vmids, available_nodes, guest_actions, proxmox,
                                guest_targets=guest_targets, target_node=target_node, self_vmid=self_vmid)

        thread = threading.Thread(target=run_evacuation, daemon=True)
        thread.start()

        # Return session ID immediately
        return {
            "success": True,
            "session_id": session_id,
            "message": "Evacuation started in background",
            "total_guests": len(guest_vmids)
        }, 200

    except Exception as e:
        traceback.print_exc()
        return {"success": False, "error": str(e)}, 500


# ---------------------------------------------------------------------------
# Background evacuation execution
# ---------------------------------------------------------------------------

def _pick_evacuation_target(
    vmid: Any,
    storage_volumes: Set[str],
    available_nodes: List[Dict[str, Any]],
    target_storage_map: Dict[str, Set[str]],
    pending_counts: Dict[str, int],
    guest_targets: Optional[Dict[str, str]] = None,
    target_node: Optional[str] = None,
    ha_data: Optional[Dict[str, Any]] = None,
    guests: Optional[Dict[str, Any]] = None,
    ha_pending: Optional[Dict[str, str]] = None,
    live_blocked: Optional[Dict[str, str]] = None,
) -> Tuple[Optional[str], Optional[str]]:
    """Choose the node a guest migrates to during an evacuation.

    Priority is the operator's per-guest pick (*guest_targets*), then a forced
    *target_node* for the whole evacuation, then the least-loaded node that has
    every storage the guest uses. An explicit pick is never silently replaced:
    if it is unavailable or lacks the guest's storage, an error is returned so
    the caller records a per-guest failure instead of moving the guest
    somewhere the operator did not choose.

    Args:
        vmid: Guest ID (int or str).
        storage_volumes: Storage IDs the guest's disks live on.
        available_nodes: Dicts with 'node', 'cpu', 'mem' keys.
        target_storage_map: Node name -> set of active storage IDs.
        pending_counts: Node name -> guests already assigned this run.
        guest_targets: Optional vmid (str) -> chosen target node.
        target_node: Optional forced target for every guest.
        ha_data: Optional Proxmox HA snapshot. Nodes an HA rule forbids are
            never chosen (an explicit pick of one is an error), and nodes a
            non-strict rule ranks lower are less preferred.
        guests: Cluster cache guests, for HA peer lookups.
        ha_pending: vmid (str) -> node for guests already moved this run.
        live_blocked: node -> reason a running VM can't live-migrate there.

    Returns:
        Tuple of (target node or None, error message or None).
    """
    live_blocked = live_blocked or {}
    picked = (guest_targets or {}).get(str(vmid))
    requested = picked or target_node
    if requested:
        if requested not in [n['node'] for n in available_nodes]:
            return None, f"{requested} is offline, in maintenance or the source node"
        missing = storage_volumes - target_storage_map.get(requested, set())
        if missing:
            return None, f"{requested} is missing storage {', '.join(sorted(missing))}"
        if requested in live_blocked:
            return None, f"{requested}: {live_blocked[requested]}"
        verdict = _ha_verdicts(vmid, [{'node': requested}], ha_data, guests, ha_pending).get(requested)
        if verdict and verdict['blocks']:
            return None, f"{requested}: {verdict['blocks'][0]}"
        return requested, None

    compatible = [n for n in available_nodes
                  if not (storage_volumes - target_storage_map.get(n['node'], set()))]
    if not compatible:
        if available_nodes:
            common = set.intersection(*[target_storage_map.get(n['node'], set()) for n in available_nodes])
            missing_on_all = storage_volumes - common
        else:
            missing_on_all = storage_volumes
        return None, f"No target has storage {', '.join(sorted(missing_on_all))}"
    if live_blocked and all(n['node'] in live_blocked for n in compatible):
        live_node, live_reason = next(iter(live_blocked.items()))
        return None, f"Can't move to {live_node}: {live_reason}"
    compatible = [n for n in compatible if n['node'] not in live_blocked]
    verdicts = _ha_verdicts(vmid, compatible, ha_data, guests, ha_pending)
    allowed = [n for n in compatible if not verdicts.get(n['node'], {}).get('blocks')]
    if not allowed:
        return None, _ha_none_allowed(verdicts)
    best = min(allowed, key=lambda n: (
        n['cpu'] + n['mem'] + (pending_counts.get(n['node'], 0) * 10)
        + (HA_PREFERENCE_PENALTY if verdicts.get(n['node'], {}).get('lower_preference') else 0)
    ))
    return best['node'], None


def _execute_evacuation(session_id: str, source_node: str, guest_vmids: List[int], available_nodes: List[Dict[str, Any]], guest_actions: Dict[str, str], proxmox: Any,
                        guest_targets: Optional[Dict[str, str]] = None, target_node: Optional[str] = None,
                        self_vmid: Optional[str] = None) -> None:
    """Execute evacuation in background thread.

    Iterates over all guests on the source node, determines their type and
    storage requirements, and migrates (or powers off / ignores) each one
    according to *guest_actions*.  Progress is persisted to the session file
    after every guest so that callers can poll status.

    Args:
        session_id: UUID string for the evacuation session.
        source_node: Name of the node being evacuated.
        guest_vmids: List of VM/CT IDs on the source node.
        available_nodes: List of dicts with 'node', 'cpu', 'mem' keys.
        guest_actions: Dict mapping vmid (str) to action string.
        proxmox: ProxmoxAPI client instance.
        guest_targets: Optional dict mapping vmid (str) to the target node the
            operator picked in the plan. Honoured exactly; a pick that cannot
            take the guest is recorded as that guest's failure.
        target_node: Optional forced target node for every guest.
        self_vmid: ProxBalance's own container, moved last. Its move restarts
            this process, so the session is closed before the restart.
    """
    guest_vmids = _self_last(guest_vmids, self_vmid)
    app_config = _app_config()
    guest_targets = {str(k): v for k, v in (guest_targets or {}).items() if v}
    try:
        print(f"[{session_id}] Executing evacuation of {len(guest_vmids)} guests from {source_node}", file=sys.stderr)
        results = []
        successful = 0
        failed = 0

        # Send evacuation started notification
        try:
            from proxbalance.config_manager import load_config as _load_cfg
            from notifications import send_notification
            _evac_config = _load_cfg()
            if not _evac_config.get("error"):
                send_notification(_evac_config, "evacuation", {
                    "node": source_node,
                    "status": "started",
                    "guest_count": len(guest_vmids),
                })
        except Exception as _ne:
            print(f"Warning: Could not send evacuation start notification: {_ne}", file=sys.stderr)

        # Update session status
        session = _read_session(session_id)
        if session:
            session["status"] = "running"
            _write_session(session_id, session)

        # Track pending assignments during execution to distribute load evenly
        execution_pending_counts = {n['node']: 0 for n in available_nodes}

        # Proxmox HA rules, re-read live at execution time (cache fallback)
        cached = {}
        try:
            with open(CACHE_FILE, 'r') as f:
                cached = json.load(f)
        except Exception:
            pass
        ha_data = fetch_ha_data(proxmox) or cached.get('ha_rules')
        cluster_guests = cached.get('guests', {})
        ha_pending: Dict[str, str] = {}

        # Get storage info for all available target nodes
        target_storage_map = {}
        for node_info in available_nodes:
            node = node_info['node']
            try:
                storage_list = proxmox.nodes(node).storage.get()
                # Create set of available storage IDs
                available_storage = set()
                for storage in storage_list:
                    if storage.get('enabled', 1) and storage.get('active', 0):
                        available_storage.add(storage.get('storage'))
                target_storage_map[node] = available_storage
            except Exception as e:
                print(f"Warning: Could not get storage for {node}: {e}", file=sys.stderr)
                target_storage_map[node] = set()

        for idx, vmid in enumerate(guest_vmids):
            # Update current guest in progress
            session = _read_session(session_id)
            if session:
                session["progress"]["current_guest"] = {
                    "vmid": vmid,
                    "index": idx + 1,
                    "total": len(guest_vmids)
                }
                session["progress"]["remaining"] = len(guest_vmids) - idx
                _write_session(session_id, session)
            try:
                print(f"[{idx+1}/{len(guest_vmids)}] Processing VM/CT {vmid}", file=sys.stderr)

                # Determine guest type by trying to fetch from qemu first, then lxc
                guest_type = None
                guest_config = None

                try:
                    guest_config = proxmox.nodes(source_node).qemu(vmid).config.get()
                    guest_type = "qemu"
                except Exception:
                    try:
                        guest_config = proxmox.nodes(source_node).lxc(vmid).config.get()
                        guest_type = "lxc"
                    except Exception as e:
                        print(f"  \u2717 Cannot determine type for {vmid}: {str(e)}", file=sys.stderr)
                        result = {
                            "vmid": vmid,
                            "success": False,
                            "error": f"Cannot determine guest type: {str(e)}"
                        }
                        results.append(result)
                        failed += 1
                        _update_evacuation_progress(session_id, idx + 1, successful, failed, result)
                        continue

                # Check for 'ignore' tag
                tags = split_pve_tags(guest_config.get('tags'))
                if 'ignore' in [t.strip().lower() for t in tags]:
                    print(f"  \u2298 Skipping {guest_type} {vmid} (has 'ignore' tag)", file=sys.stderr)
                    # A deliberate skip, reported like a guest the user chose to ignore.
                    result = {
                        "vmid": vmid,
                        "success": True,
                        "action": "ignored",
                        "message": "Has the 'ignore' tag; stays on this node during maintenance."
                    }
                    results.append(result)
                    successful += 1
                    _update_evacuation_progress(session_id, idx + 1, successful, failed, result)
                    continue

                # Check user-selected action for this guest
                action = guest_actions.get(str(vmid), 'migrate')

                if action == 'ignore':
                    print(f"  \u2298 Ignoring {guest_type} {vmid} (user selected)", file=sys.stderr)
                    result = {
                        "vmid": vmid,
                        "success": True,
                        "action": "ignored",
                        "message": "Ignored by user selection"
                    }
                    results.append(result)
                    successful += 1
                    _update_evacuation_progress(session_id, idx + 1, successful, failed, result)
                    continue

                if action == 'poweroff':
                    print(f"  \u23fb Powering off {guest_type} {vmid}", file=sys.stderr)
                    try:
                        if guest_type == "qemu":
                            proxmox.nodes(source_node).qemu(vmid).status.stop.post()
                        else:  # lxc
                            proxmox.nodes(source_node).lxc(vmid).status.stop.post()

                        result = {
                            "vmid": vmid,
                            "success": True,
                            "action": "powered_off",
                            "message": "Powered off successfully"
                        }
                        results.append(result)
                        successful += 1
                        _update_evacuation_progress(session_id, idx + 1, successful, failed, result)
                    except Exception as poweroff_error:
                        result = {
                            "vmid": vmid,
                            "success": False,
                            "error": f"Failed to power off: {str(poweroff_error)}"
                        }
                        results.append(result)
                        failed += 1
                        _update_evacuation_progress(session_id, idx + 1, successful, failed, result)
                    continue

                # Extract storage requirements for this guest
                storage_volumes = set()
                for key, value in guest_config.items():
                    # Disk keys like scsi0, ide0, virtio0, mp0, rootfs
                    if key.startswith(DISK_PREFIXES):
                        # Value format is typically "storage:vm-disk-id" or "storage:subvol-id"
                        if isinstance(value, str) and ':' in value:
                            storage_id = value.split(':')[0]
                            storage_volumes.add(storage_id)

                # Pick the target: operator's per-guest choice > forced node > least loaded
                target_node_for_guest, pick_error = _pick_evacuation_target(
                    vmid, storage_volumes, available_nodes, target_storage_map,
                    execution_pending_counts, guest_targets, target_node,
                    ha_data=ha_data, guests=cluster_guests, ha_pending=ha_pending,
                    live_blocked={
                        **_rule_blocked(vmid, tags, [n['node'] for n in available_nodes], cluster_guests,
                                        ha_pending, app_config, cached.get('pools_available')),
                        **_live_blocked(vmid, guest_type,
                                        (cluster_guests.get(str(vmid)) or {}).get('status', ''),
                                        cluster_guests, cached.get('nodes', {}), source_node,
                                        [n['node'] for n in available_nodes]),
                    },
                )
                if pick_error:
                    print(f"  \u2717 {pick_error}", file=sys.stderr)
                    result = {
                        "vmid": vmid,
                        "success": False,
                        "error": pick_error
                    }
                    results.append(result)
                    failed += 1
                    _update_evacuation_progress(session_id, idx + 1, successful, failed, result)
                    continue
                execution_pending_counts[target_node_for_guest] = execution_pending_counts.get(target_node_for_guest, 0) + 1
                ha_pending[str(vmid)] = target_node_for_guest

                print(f"  \u2192 Migrating {guest_type.upper()} {vmid} to {target_node_for_guest} (storage: {', '.join(sorted(storage_volumes)) if storage_volumes else 'none'})", file=sys.stderr)

                # Execute migration. One POST, never retried: Proxmox keeps
                # applying a request we stopped waiting for, so a resend could
                # migrate the guest twice. If the answer is lost,
                # submit_migration looks up the started task instead, or
                # raises MigrationOutcomeUnknown (recorded as a failure below).
                ct_was_running = False
                if guest_type == "lxc":
                    state = guest_state(proxmox, vmid)
                    ct_was_running = bool(state and state[1] == "running")
                if guest_type == "qemu":
                    task_id = submit_migration(proxmox, source_node, vmid, "VM",
                                               {"target": target_node_for_guest, "online": 1,
                                                "with-local-disks": 1})
                else:  # lxc
                    task_id = submit_migration(proxmox, source_node, vmid, "CT",
                                               {"target": target_node_for_guest, "restart": 1})

                print(f"  \u2713 Migration started. Task ID: {task_id}", file=sys.stderr)

                if str(vmid) == self_vmid:
                    # This process stops with its container in a few seconds.
                    # Record the move as started; nothing here can see it end.
                    result = {
                        "vmid": vmid, "target": target_node_for_guest, "success": True,
                        "action": "started", "task_id": task_id,
                        "message": "ProxBalance's own container. It restarts on the target node.",
                    }
                    results.append(result)
                    successful += 1
                    _update_evacuation_progress(session_id, idx + 1, successful, failed, result)
                    continue

                # Wait for migration to complete (poll task status)
                max_wait = MIGRATION_MAX_WAIT
                poll_interval = 5  # Check every 5 seconds
                elapsed = 0
                poll_errors = 0
                task_status = None
                migration_success = False
                migration_error = None

                while elapsed < max_wait:
                    try:
                        task_status = proxmox.nodes(source_node).tasks(task_id).status.get()
                        status = task_status.get('status')
                        poll_errors = 0

                        if status == 'stopped':
                            exitstatus = task_status.get('exitstatus')

                            # Check for successful completion
                            if task_succeeded(exitstatus):
                                print(f"  \u2713 Migration completed successfully", file=sys.stderr)
                                migration_success = True
                                break
                            else:
                                # Migration failed - get detailed error
                                # Read task log to get actual error message
                                try:
                                    task_log = proxmox.nodes(source_node).tasks(task_id).log.get(limit=50)
                                    # Get last few log lines that might contain error info
                                    error_lines = [line.get('t', '') for line in task_log[-10:] if line.get('t')]
                                    error_detail = '\n'.join(error_lines) if error_lines else f"exitstatus: {exitstatus}"

                                    # Check for common abort/cancel patterns
                                    if 'abort' in error_detail.lower():
                                        migration_error = f"Migration aborted: {exitstatus}"
                                    elif 'cancel' in error_detail.lower():
                                        migration_error = f"Migration cancelled: {exitstatus}"
                                    elif exitstatus == 'ABORT':
                                        migration_error = "Migration was aborted"
                                    else:
                                        migration_error = f"Migration failed (exitstatus: {exitstatus})"

                                    print(f"  \u2717 Migration failed. Exit status: {exitstatus}", file=sys.stderr)
                                    print(f"  \u2717 Error detail: {error_detail}", file=sys.stderr)
                                except Exception as log_error:
                                    migration_error = f"Migration failed with exitstatus: {exitstatus}"
                                    print(f"  \u2717 Could not read task log: {str(log_error)}", file=sys.stderr)

                                break

                        time.sleep(poll_interval)
                        elapsed += poll_interval

                    except Exception as poll_error:
                        # Polling the task status is a GET, so repeating it is
                        # safe. Stop on a vanished task, or a node that stays
                        # unreachable (595); otherwise keep polling.
                        error_str = describe_pve_error(poll_error)
                        poll_errors += 1
                        if 'task not found' in error_str.lower() or ('595' in error_str and poll_errors >= 12):
                            migration_error = f"Task disappeared or node unreachable: {error_str}"
                            print(f"  \u2717 {migration_error}", file=sys.stderr)
                            break
                        else:
                            # Temporary connection issue, retry
                            print(f"  \u26a0 Task poll error (retrying): {error_str}", file=sys.stderr)
                            time.sleep(poll_interval)
                            elapsed += poll_interval

                # Check if migration timed out
                if elapsed >= max_wait and not migration_success and not migration_error:
                    # The task still runs. Recovery would act on a guest that
                    # is mid-move, and a second move would run beside it, so
                    # the evacuation stops here.
                    result = {
                        "vmid": vmid, "target": target_node_for_guest, "success": False, "task_id": task_id,
                        "error": f"Still moving after {max_wait // 60} minutes; check the task in Proxmox",
                    }
                    results.append(result)
                    failed += 1
                    _update_evacuation_progress(session_id, idx + 1, successful, failed, result)
                    raise EvacuationStopped(f"Stopped: the move of {vmid} did not finish in {max_wait // 60} minutes")

                # A container that was running and didn't start on the target
                # is moved back and started (proxbalance/start_recovery.py).
                # A move that ended OK started it on the target.
                if ct_was_running and not migration_success:
                    rec = recover_failed_start(proxmox, vmid, source_node, target_node_for_guest)
                    if rec is not None:
                        migration_success = False
                        migration_error = rec["detail"][:1].upper() + rec["detail"][1:]
                        print(f"  \u2717 {migration_error}", file=sys.stderr)

                # Record result based on actual outcome
                if migration_success:
                    result = {
                        "vmid": vmid,
                        "target": target_node_for_guest,
                        "success": True,
                        "task_id": task_id
                    }
                    results.append(result)
                    successful += 1
                    _update_evacuation_progress(session_id, idx + 1, successful, failed, result)
                else:
                    # The guest did not end up on the target, so the rules
                    # must keep counting it where it was.
                    ha_pending.pop(str(vmid), None)
                    result = {
                        "vmid": vmid,
                        "target": target_node_for_guest,
                        "success": False,
                        "error": migration_error or "Unknown migration failure",
                        "task_id": task_id
                    }
                    results.append(result)
                    failed += 1
                    _update_evacuation_progress(session_id, idx + 1, successful, failed, result)

            except EvacuationStopped:
                raise
            except Exception as e:
                ha_pending.pop(str(vmid), None)
                error_msg = str(e)
                result = {
                    "vmid": vmid,
                    "success": False,
                    "error": error_msg
                }
                results.append(result)
                failed += 1
                _update_evacuation_progress(session_id, idx + 1, successful, failed, result)
                print(f"  \u2717 Failed: {error_msg}", file=sys.stderr)

        # Trigger collection after evacuation
        trigger_collection()

        # Mark session as completed
        session = _read_session(session_id)
        if session:
            session["status"] = "completed"
            session["completed"] = True
            session["progress"]["current_guest"] = None
            _write_session(session_id, session)

        print(f"[{session_id}] Evacuation completed: {successful} successful, {failed} failed", file=sys.stderr)
        from proxbalance import audit_log
        audit_log.record("evacuation.done",
                         f"Evacuation of {source_node} finished: {successful} moved, {failed} failed",
                         source="user", subject=source_node,
                         details={"session_id": session_id, "successful": successful, "failed": failed})

        # Send evacuation completed notification
        try:
            from proxbalance.config_manager import load_config as _load_cfg
            from notifications import send_notification
            _evac_config = _load_cfg()
            if not _evac_config.get("error"):
                send_notification(_evac_config, "evacuation", {
                    "node": source_node,
                    "status": "completed",
                    "migrated": successful,
                    "failed": failed,
                })
        except Exception as _ne:
            print(f"Warning: Could not send evacuation complete notification: {_ne}", file=sys.stderr)

    except Exception as e:
        print(f"[{session_id}] Evacuation error: {str(e)}", file=sys.stderr)
        traceback.print_exc()
        from proxbalance import audit_log
        audit_log.record("evacuation.failed", f"Evacuation of {source_node} failed: {e}",
                         source="user", subject=source_node, details={"session_id": session_id})

        # Mark session as failed
        session = _read_session(session_id)
        if session:
            session["status"] = "failed"
            session["completed"] = True
            session["error"] = str(e)
            _write_session(session_id, session)

        # Send evacuation failed notification
        try:
            from proxbalance.config_manager import load_config as _load_cfg
            from notifications import send_notification
            _evac_config = _load_cfg()
            if not _evac_config.get("error"):
                send_notification(_evac_config, "evacuation", {
                    "node": source_node,
                    "status": "failed",
                    "error": str(e),
                })
        except Exception as _ne:
            print(f"Warning: Could not send evacuation failure notification: {_ne}", file=sys.stderr)

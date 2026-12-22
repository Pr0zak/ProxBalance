"""
Migration execution logic for ProxBalance.

Provides functions to execute single and batch VM/CT migrations
via the Proxmox API, as well as migration task cancellation and
pre-migration validation checks.
"""

import os
import sys
import json
import traceback
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Union

import requests

from proxbalance.live_move import bind_mount_problem, move_problem, snapshot_problem
from proxbalance.config_manager import (
    trigger_collection, BASE_PATH, CACHE_FILE, DISK_PREFIXES,
    load_config, read_cache_file,
)
from proxbalance.pve_client import MigrationOutcomeUnknown, submit_migration
from proxbalance.pve_errors import classify_pve_error, describe_pve_error

# Re-exports for backwards compatibility (moved to proxbalance.outcomes)
from proxbalance.outcomes import (  # noqa: E402, F401
    _load_migration_outcomes,
    capture_pre_migration_snapshot,
    record_migration_outcome,
    update_post_migration_metrics,
    get_migration_outcomes,
    OUTCOMES_FILE,
    MAX_OUTCOME_ENTRIES,
    POST_CAPTURE_DELAY_SECONDS,
)


def live_move_block(proxmox: Any, vmid: Union[int, str], source: str, target: str, guest_type: str,
                    cache_data: Optional[Dict[str, Any]] = None) -> Optional[str]:
    """Why moving this guest to ``target`` would fail, or None (see live_move).

    VMs: live-migration limits. Reads the VM's state and machine type live
    when it can, so a VM started or stopped since the last collection is
    judged as it is now. Containers: bind mounts whose storage the target
    lacks (bind_mount_problem). Both: a snapshot on local LVM storage
    (snapshot_problem).
    """
    if cache_data is None:
        cache_data = read_cache_file() or {}
    nodes = cache_data.get("nodes", {})
    guest = dict((cache_data.get("guests") or {}).get(str(vmid)) or {})
    if guest_type not in ("VM", "qemu"):
        guest["type"] = "CT"
        return (snapshot_problem(guest, nodes.get(source))
                or bind_mount_problem(guest, nodes.get(source), nodes.get(target)))
    guest["type"] = "VM"
    if proxmox:
        try:
            cur = proxmox.nodes(source).qemu(vmid).status.current.get()
            guest["status"] = cur.get("status", guest.get("status"))
            guest["running_machine"] = cur.get("running-machine") or guest.get("running_machine")
        except Exception:
            pass
    return move_problem(guest, nodes.get(source), nodes.get(target))


def execute_migration(proxmox: Any, vmid: Union[int, str], target: str, source: str, guest_type: str) -> Tuple[Dict[str, Any], int]:
    """Execute a single migration using Proxmox API.

    Args:
        proxmox: ProxmoxAPI client instance.
        vmid: VM/CT ID to migrate.
        target: Target node name.
        source: Source node name.
        guest_type: 'VM' or 'CT'.

    Returns:
        Tuple of (result_dict, http_status_code).
    """
    try:
        if not vmid or not target:
            return {"success": False, "error": "Missing vmid or target_node"}, 400

        if not source:
            return {"success": False, "error": "Missing source_node"}, 400

        blocked = live_move_block(proxmox, vmid, source, target, guest_type)
        if blocked:
            return {"success": False, "error": f"Can't move to {target}: {blocked}"}, 409

        # Execute migration via API. submit_migration sends the POST exactly
        # once and never retries it: Proxmox keeps applying a request we
        # stopped waiting for, so a resend could migrate the guest twice.
        if guest_type == "VM":
            # Hyphenated parameter name for the Proxmox API
            params = {"target": target, "online": 1,
                      "with-local-disks": 1}  # Allow migration of VMs with local disks
        else:  # CT
            params = {"target": target, "restart": 1}
        result = submit_migration(proxmox, source, vmid, guest_type, params)

        trigger_collection()

        return {
            "success": True,
            "message": f"Migration of {guest_type} {vmid} from {source} to {target} started. Task ID: {result}",
            "task_id": result,
            "source_node": source,
            "target_node": target,
            "vmid": vmid,
            "type": guest_type
        }, 200

    except MigrationOutcomeUnknown as e:
        print(f"Migration outcome unknown for {guest_type} {vmid}: {e}", file=sys.stderr)
        return {"success": False, "outcome_unknown": True, "error": str(e)}, 504

    except Exception as e:
        error_trace = traceback.format_exc()
        print(f"Migration error for VM {vmid}: {describe_pve_error(e)}\n{error_trace}", file=sys.stderr)
        return {"success": False, "error": str(e), "error_kind": classify_pve_error(e)}, 500


def execute_batch_migration(proxmox: Any, migrations: List[Dict[str, Any]]) -> Tuple[Dict[str, Any], int]:
    """Execute multiple migrations via Proxmox API.

    Args:
        proxmox: ProxmoxAPI client instance.
        migrations: List of dicts, each with keys 'vmid', 'target_node',
                    'source_node', and 'type'.

    Returns:
        Tuple of (result_dict, http_status_code).
    """
    try:
        if not migrations:
            return {"success": False, "error": "No migrations provided"}, 400

        print(f"Starting batch migration of {len(migrations)} guests via API", file=sys.stderr)

        # HA rules: read once, then judge each move with the earlier ones applied.
        from proxbalance.ha_rules import check_move_live, fetch_ha_data
        cache_data = None
        try:
            with open(CACHE_FILE, 'r') as f:
                cache_data = json.load(f)
        except Exception:
            pass
        live_ha = fetch_ha_data(proxmox)
        ha_pending: Dict[str, str] = {}

        results = []
        for idx, mig in enumerate(migrations):
            try:
                vmid = mig.get("vmid")
                target = mig.get("target_node")
                source = mig.get("source_node")
                guest_type = mig.get("type")

                if not all([vmid, target, source, guest_type]):
                    results.append({
                        "vmid": vmid,
                        "success": False,
                        "error": "Missing required fields"
                    })
                    continue

                ha = check_move_live(None, vmid, target, cache_data,
                                     pending_moves=ha_pending, ha_data=live_ha)
                if ha["blocks"]:
                    results.append({
                        "vmid": vmid,
                        "success": False,
                        "error": '; '.join(ha['blocks']),
                    })
                    continue
                blocked = live_move_block(proxmox, vmid, source, target, guest_type, cache_data or {})
                if blocked:
                    results.append({"vmid": vmid, "success": False, "error": f"Can't move to {target}: {blocked}"})
                    continue

                print(f"[{idx+1}/{len(migrations)}] Starting migration of {guest_type} {vmid} from {source} to {target}", file=sys.stderr)

                # Execute migration via API: one POST, never retried (see
                # submit_migration for why).
                if guest_type == "VM":
                    params = {"target": target, "online": 1, "with-local-disks": 1}
                else:  # CT
                    params = {"target": target, "restart": 1}
                task_id = submit_migration(proxmox, source, vmid, guest_type, params)

                ha_pending[str(vmid)] = target
                results.append({
                    "vmid": vmid,
                    "success": True,
                    "task_id": task_id,
                    "message": "Migration started"
                })
                print(f"  \u2713 Migration of {vmid} started. Task ID: {task_id}", file=sys.stderr)

            except Exception as e:
                results.append({
                    "vmid": vmid,
                    "success": False,
                    "error": str(e),
                    "outcome_unknown": isinstance(e, MigrationOutcomeUnknown),
                })
                print(f"  \u2717 Failed to start migration of {vmid}: {describe_pve_error(e)}", file=sys.stderr)

        # Trigger collection after batch completes
        trigger_collection()

        succeeded = sum(1 for r in results if r["success"])
        print(f"Batch migration initiated: {succeeded}/{len(migrations)} started", file=sys.stderr)

        return {
            "success": True,
            "results": results,
            "total": len(migrations),
            "succeeded": succeeded,
            "message": f"{succeeded} migration(s) started."
        }, 200

    except Exception as e:
        print(f"Batch migration error: {str(e)}", file=sys.stderr)
        traceback.print_exc()
        return {"success": False, "error": str(e)}, 500


def cancel_migration(config: Dict[str, Any], task_id: str) -> Tuple[Dict[str, Any], int]:
    """Cancel a running migration by stopping the Proxmox task.

    Args:
        config: Configuration dict with Proxmox connection details.
        task_id: Proxmox UPID string identifying the task.

    Returns:
        Tuple of (result_dict, http_status_code).
    """
    try:
        from proxbalance.pve_client import pick_proxmox_host
        proxmox_host = pick_proxmox_host(config)
        proxmox_port = config.get('proxmox_port', 8006)
        token_id = config.get('proxmox_api_token_id', '')
        token_secret = config.get('proxmox_api_token_secret', '')
        verify_ssl = config.get('proxmox_verify_ssl', False)

        # Parse UPID to extract node: UPID:node:pid:pstart:starttime:type:vmid:user
        parts = task_id.split(':')
        if len(parts) < 2:
            return {"success": False, "error": "Invalid task ID format"}, 400

        node = parts[1]

        # Stop the task via Proxmox API
        url = f"https://{proxmox_host}:{proxmox_port}/api2/json/nodes/{node}/tasks/{task_id}"
        headers = {
            'Authorization': f'PVEAPIToken={token_id}={token_secret}'
        }

        response = requests.delete(url, headers=headers, verify=verify_ssl, timeout=10)

        if response.status_code == 200:
            return {"success": True, "message": "Migration cancelled"}, 200
        else:
            return {"success": False, "error": f"Failed to cancel: HTTP {response.status_code}"}, response.status_code

    except Exception as e:
        print(f"Cancel migration error: {str(e)}", file=sys.stderr)
        return {"success": False, "error": str(e)}, 500


# ---------------------------------------------------------------------------
# Pre-migration validation
# ---------------------------------------------------------------------------

def validate_migration(proxmox: Any, vmid: int, source_node: str, target_node: str,
                       guest_type: str = "VM", cache_data: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """
    Run pre-migration validation checks before executing a migration.

    Checks:
    1. Staleness — is cached data still fresh?
    2. Guest state — is the guest still running on the expected node?
    3. Resource availability — does the target have headroom?
    4. Storage re-verification — does target have required storage?
    5. Lock/snapshot check — any active locks blocking migration?
    6. Affinity validation — would migration violate anti-affinity rules?

    Returns a dict with 'passed' (bool, over the checks that ran), 'checks'
    (list; a check that could not run has ``passed: None`` and
    ``not_checked: True``), 'warnings' (list) and 'not_checked' (check names).
    """
    checks = []
    warnings = []

    # 1. Staleness check — is cache data recent?
    try:
        cache_file = Path(BASE_PATH) / "cluster_cache.json"
        if cache_file.exists():
            import os
            cache_age_seconds = (datetime.now(timezone.utc) - datetime.fromtimestamp(os.path.getmtime(cache_file), tz=timezone.utc)).total_seconds()
            cache_age_minutes = cache_age_seconds / 60

            if cache_age_minutes > 30:
                checks.append({
                    "check": "staleness",
                    "passed": False,
                    "detail": f"Cache data is {cache_age_minutes:.0f} minutes old (>30 min)."
                })
            elif cache_age_minutes > 15:
                checks.append({
                    "check": "staleness",
                    "passed": True,
                    "detail": f"Cache data is {cache_age_minutes:.0f} minutes old"
                })
                warnings.append({
                    "check": "staleness",
                    "detail": f"Cache data is {cache_age_minutes:.0f} minutes old."
                })
            else:
                checks.append({
                    "check": "staleness",
                    "passed": True,
                    "detail": f"Cache data is {cache_age_minutes:.0f} minutes old"
                })
        else:
            checks.append({
                "check": "staleness",
                "passed": False,
                "detail": "No cache file found"
            })
    except Exception as e:
        checks.append({"check": "staleness", "passed": None, "not_checked": True, "detail": f"Not checked: {e}"})

    # 2. Guest state check — verify guest is running on expected node
    try:
        if proxmox:
            if guest_type == "VM":
                status_resp = proxmox.nodes(source_node).qemu(vmid).status.current.get()
            else:
                status_resp = proxmox.nodes(source_node).lxc(vmid).status.current.get()

            guest_status = status_resp.get("status", "unknown")
            if guest_status == "running":
                checks.append({
                    "check": "guest_state",
                    "passed": True,
                    "detail": f"Guest is running on {source_node}"
                })
            elif guest_status == "stopped":
                checks.append({
                    "check": "guest_state",
                    "passed": False,
                    "detail": f"Guest is stopped on {source_node}"
                })
            else:
                checks.append({
                    "check": "guest_state",
                    "passed": False,
                    "detail": f"Guest status is '{guest_status}' on {source_node}"
                })
        else:
            checks.append({"check": "guest_state", "passed": None, "not_checked": True, "detail": "Not checked: no Proxmox connection"})
    except Exception as e:
        # If we get an error, the guest may have already moved
        checks.append({
            "check": "guest_state",
            "passed": False,
            "detail": f"Could not verify guest on {source_node}: {e}"
        })

    # 3. Resource availability on target
    try:
        if proxmox:
            target_status = proxmox.nodes(target_node).status.get()
            if target_status:
                # `or`: a value Proxmox sent as NaN arrives as None.
                memory = target_status.get("memory") or {}
                cpu_pct = (target_status.get("cpu") or 0) * 100
                mem_total = memory.get("total") or 0
                mem_used = memory.get("used") or 0
                mem_pct = (mem_used / mem_total * 100) if mem_total > 0 else 0

                if cpu_pct > 90 or mem_pct > 95:
                    checks.append({
                        "check": "resources",
                        "passed": False,
                        "detail": f"{target_node} CPU {cpu_pct:.0f}%, memory {mem_pct:.0f}% (over 90% CPU or 95% memory)"
                    })
                elif cpu_pct > 80 or mem_pct > 85:
                    checks.append({
                        "check": "resources",
                        "passed": True,
                        "detail": f"{target_node} CPU {cpu_pct:.0f}%, memory {mem_pct:.0f}% (over 80% CPU or 85% memory)"
                    })
                    warnings.append({
                        "check": "resources",
                        "detail": f"{target_node} CPU {cpu_pct:.0f}%, memory {mem_pct:.0f}% (over 80% CPU or 85% memory)"
                    })
                else:
                    cpu_headroom = 100 - cpu_pct
                    mem_headroom = 100 - mem_pct
                    checks.append({
                        "check": "resources",
                        "passed": True,
                        "detail": f"Target has {cpu_headroom:.0f}% CPU and {mem_headroom:.0f}% memory headroom"
                    })
            else:
                checks.append({"check": "resources", "passed": None, "not_checked": True, "detail": "Not checked: no target status"})
        else:
            checks.append({"check": "resources", "passed": None, "not_checked": True, "detail": "Not checked: no Proxmox connection"})
    except Exception as e:
        checks.append({"check": "resources", "passed": None, "not_checked": True, "detail": f"Not checked: {e}"})

    # 4. Storage re-verification
    try:
        if proxmox:
            # Get guest config to find required storage
            if guest_type == "VM":
                guest_config = proxmox.nodes(source_node).qemu(vmid).config.get()
            else:
                guest_config = proxmox.nodes(source_node).lxc(vmid).config.get()

            required_storage = set()
            for key, value in guest_config.items():
                if key.startswith(DISK_PREFIXES):
                    if isinstance(value, str) and ':' in value:
                        required_storage.add(value.split(':')[0])

            if required_storage:
                target_storage_list = proxmox.nodes(target_node).storage.get()
                available = {s.get('storage') for s in target_storage_list
                            if s.get('enabled', 1) and s.get('active', 0)}
                missing = required_storage - available

                if missing:
                    checks.append({
                        "check": "storage",
                        "passed": False,
                        "detail": f"Target missing required storage: {', '.join(missing)}"
                    })
                else:
                    checks.append({
                        "check": "storage",
                        "passed": True,
                        "detail": f"Target has all required storage ({', '.join(required_storage)})"
                    })
            else:
                checks.append({"check": "storage", "passed": True, "detail": "No specific storage requirements"})
        else:
            checks.append({"check": "storage", "passed": None, "not_checked": True, "detail": "Not checked: no Proxmox connection"})
    except Exception as e:
        checks.append({"check": "storage", "passed": None, "not_checked": True, "detail": f"Not checked: {e}"})

    # 5. Lock check
    try:
        if proxmox:
            if guest_type == "VM":
                config = proxmox.nodes(source_node).qemu(vmid).config.get()
            else:
                config = proxmox.nodes(source_node).lxc(vmid).config.get()

            lock_value = config.get("lock", "")
            if lock_value:
                checks.append({
                    "check": "locks",
                    "passed": False,
                    "detail": f"Guest has active lock: '{lock_value}'"
                })
            else:
                checks.append({
                    "check": "locks",
                    "passed": True,
                    "detail": "No active locks"
                })
        else:
            checks.append({"check": "locks", "passed": None, "not_checked": True, "detail": "Not checked: no Proxmox connection"})
    except Exception as e:
        checks.append({"check": "locks", "passed": None, "not_checked": True, "detail": f"Not checked: {e}"})

    # 6. Affinity validation (using cache_data if provided)
    try:
        if cache_data:
            guests = cache_data.get("guests", {})
            nodes = cache_data.get("nodes", {})
            from proxbalance.config_manager import load_config as _load_config
            from proxbalance.placement_rules import (
                KIND_ANTI_AFFINITY, anti_affinity_conflict, build_rules, rules_for_guest,
            )
            placement = build_rules(guests, _load_config().get("automated_migrations", {}).get("rules", {}),
                                    cache_data.get("pools_available"))
            if rules_for_guest(vmid, placement, kind=KIND_ANTI_AFFINITY):
                hit = anti_affinity_conflict(vmid, target_node, placement, guests,
                                             node_guests=nodes.get(target_node, {}).get("guests", []))
                if hit:
                    checks.append({"check": "affinity", "passed": False,
                                   "detail": f"{target_node}: {hit}"})
                else:
                    checks.append({"check": "affinity", "passed": True, "detail": "No affinity conflicts"})
            else:
                checks.append({"check": "affinity", "passed": True, "detail": "No affinity rules"})
        else:
            checks.append({"check": "affinity", "passed": None, "not_checked": True, "detail": "Not checked: no cluster data"})
    except Exception as e:
        checks.append({"check": "affinity", "passed": None, "not_checked": True, "detail": f"Not checked: {e}"})

    # 7. Proxmox HA rules (PVE 9 resource/node affinity, PVE 8 restricted groups)
    try:
        from proxbalance.ha_rules import check_move_live
        ha = check_move_live(proxmox, vmid, target_node, cache_data)
        if ha["blocks"]:
            checks.append({"check": "ha_rules", "passed": False, "detail": "; ".join(ha["blocks"])})
        elif ha["source"] == "none":
            checks.append({"check": "ha_rules", "passed": None, "not_checked": True, "detail": "Not checked: HA rules not read"})
        else:
            checks.append({"check": "ha_rules", "passed": True, "detail": "No HA rule conflicts"})
        for w in ha["warnings"]:
            warnings.append({"check": "ha_rules", "detail": w})
    except Exception as e:
        checks.append({"check": "ha_rules", "passed": None, "not_checked": True, "detail": f"Not checked: {e}"})

    # 8. Live migration limits: QEMU version and CPU type host (see live_move)
    try:
        blocked = live_move_block(proxmox, vmid, source_node, target_node, guest_type, cache_data)
        if blocked:
            checks.append({"check": "live_move", "passed": False, "detail": blocked})
        elif guest_type in ("VM", "qemu"):
            checks.append({"check": "live_move", "passed": True,
                           "detail": "Target can run this VM (QEMU version and CPU type)"})
    except Exception as e:
        checks.append({"check": "live_move", "passed": None, "not_checked": True, "detail": f"Not checked: {e}"})

    # A check that could not run is "not checked" (passed None), never a pass;
    # the overall verdict is over the checks that ran.
    all_passed = all(c["passed"] for c in checks if c["passed"] is not None)

    return {
        "passed": all_passed,
        "checks": checks,
        "warnings": warnings,
        "not_checked": [c["check"] for c in checks if c["passed"] is None],
    }


# ---------------------------------------------------------------------------
# Rollback awareness
# ---------------------------------------------------------------------------

def _load_migration_history() -> Dict[str, Any]:
    """Load migration history from SQLite (backward-compat wrapper).

    Returns:
        dict with 'migrations' list (may be empty).
    """
    from proxbalance import migration_db
    return {
        "migrations": migration_db.get_all_migrations(limit=2000),
        "state": migration_db.get_all_automation_state(),
    }


def _save_migration_history(history: Dict[str, Any]) -> bool:
    """Persist migration records and automation state via migration_db.

    Iterates over the 'migrations' list in *history* and writes any new
    records to SQLite using :func:`migration_db.record_migration`.  Also
    updates automation state if present.

    Args:
        history: Dict with optional 'migrations' list and 'state' dict.

    Returns:
        True on success, False on error.
    """
    from proxbalance import migration_db

    try:
        # Persist each migration record that has not yet been written.
        # Records coming from the rollback flow include an 'id' key that
        # doubles as the migration_id — pass it through so record_migration
        # can use it.
        for record in history.get("migrations", []):
            # Only write records that have an 'id' but no 'migration_id'
            # (i.e. freshly created by the rollback handler).  Records that
            # already have 'migration_id' were read from the DB and should
            # not be re-inserted.
            if record.get("id") and not record.get("migration_id"):
                migration_db.record_migration(record)

        # Persist automation state if provided
        state = history.get("state")
        if state and isinstance(state, dict):
            migration_db.set_automation_state_bulk(state)

        return True
    except Exception as e:
        import sys
        print(f"Error saving migration history: {e}", file=sys.stderr)
        return False


def get_rollback_info(vmid: int, config: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Return rollback availability information for a guest.

    Checks migration history for the most recent successful migration of
    *vmid* and determines whether a rollback (reverse migration) is safe
    to perform.

    Args:
        vmid: The VM/CT ID to look up.
        config: Application config dict.  If *None* it will be loaded from
            disk via :func:`load_config`.

    Returns:
        A dict describing rollback availability::

            {
                "available": bool,
                "original_node": str or None,
                "current_node": str or None,
                "migration_timestamp": str or None,
                "time_since_migration_minutes": float or None,
                "original_node_online": bool,
                "rollback_safe": bool,
                "detail": str,
            }
    """
    if config is None:
        config = load_config()

    rollback_window_hours = config.get("rollback_window_hours", 2)

    # Default response — rollback not available
    info: Dict[str, Any] = {
        "available": False,
        "original_node": None,
        "current_node": None,
        "migration_timestamp": None,
        "time_since_migration_minutes": None,
        "original_node_online": False,
        "rollback_safe": False,
        "detail": "",
    }

    # --- find the most recent successful migration for this vmid ----------
    from proxbalance.db import get_connection
    conn = get_connection()
    row = conn.execute(
        "SELECT * FROM migration_history WHERE vmid = ? AND status IN ('success', 'completed') "
        "ORDER BY timestamp DESC LIMIT 1",
        (vmid,),
    ).fetchone()

    last_migration = None
    if row:
        from proxbalance import migration_db
        last_migration = migration_db._row_to_migration(dict(row))

    if last_migration is None:
        info["detail"] = f"no successful migration found for guest {vmid}"
        return info

    # --- check whether migration is within the rollback window ------------
    try:
        ts_str = last_migration.get("timestamp", "")
        # Handle both ISO formats with and without trailing 'Z'
        migration_time = datetime.fromisoformat(ts_str.rstrip("Z"))
    except (ValueError, TypeError):
        info["detail"] = "Could not parse migration timestamp"
        return info

    now = datetime.now(timezone.utc)
    # Ensure migration_time is timezone-aware for comparison
    if migration_time.tzinfo is None:
        migration_time = migration_time.replace(tzinfo=timezone.utc)
    elapsed = now - migration_time
    elapsed_minutes = elapsed.total_seconds() / 60.0

    if elapsed_minutes > rollback_window_hours * 60:
        info["detail"] = (
            f"migrated {elapsed_minutes:.0f} minutes ago, "
            f"outside the {rollback_window_hours} h rollback window"
        )
        return info

    original_node = last_migration.get("source_node")
    current_node = last_migration.get("target_node")

    if not original_node or not current_node:
        info["detail"] = "Migration record missing source or target node"
        return info

    info["original_node"] = original_node
    info["current_node"] = current_node
    info["migration_timestamp"] = ts_str
    info["time_since_migration_minutes"] = round(elapsed_minutes, 1)

    # --- check that the original node is online ---------------------------
    cache_data = read_cache_file()
    if cache_data is None:
        info["detail"] = "Cluster cache unavailable — cannot verify original node"
        return info

    nodes = cache_data.get("nodes", {})
    original_node_data = nodes.get(original_node)

    if original_node_data is None:
        info["detail"] = f"{original_node} is not in the cluster"
        return info

    node_status = original_node_data.get("status", "unknown")
    is_online = node_status == "online"
    info["original_node_online"] = is_online

    if not is_online:
        info["detail"] = f"{original_node} is {node_status}"
        return info

    # --- basic capacity check on the original node ------------------------
    try:
        # The cache key is mem_percent (memory_percent does not exist). A
        # missing reading is unknown, not 0%.
        cpu_pct = original_node_data.get("cpu_percent")
        mem_pct = original_node_data.get("mem_percent")
        if cpu_pct is None or mem_pct is None:
            missing = " and ".join(
                n for n, v in (("CPU", cpu_pct), ("memory", mem_pct)) if v is None
            )
            info["available"] = True
            info["rollback_safe"] = False
            info["detail"] = (
                f"Capacity on {original_node} could not be checked: no {missing} reading"
            )
            return info
        cpu_pct = float(cpu_pct)
        mem_pct = float(mem_pct)

        if cpu_pct > 90 or mem_pct > 95:
            info["available"] = True
            info["rollback_safe"] = False
            info["detail"] = (
                f"{original_node} CPU {cpu_pct:.0f}%, memory {mem_pct:.0f}% "
                f"(over 90% CPU or 95% memory)"
            )
            return info

        if cpu_pct > 80 or mem_pct > 85:
            info["available"] = True
            info["rollback_safe"] = True
            info["detail"] = (
                f"{original_node} CPU {cpu_pct:.0f}%, memory {mem_pct:.0f}% "
                f"(over 80% CPU or 85% memory)"
            )
            return info

        info["available"] = True
        info["rollback_safe"] = True
        info["detail"] = (
            f"{original_node} CPU {cpu_pct:.0f}%, memory {mem_pct:.0f}%"
        )
    except Exception as e:
        # Capacity unknown: rollback is possible but not verified as safe.
        info["available"] = True
        info["rollback_safe"] = False
        info["detail"] = f"Capacity on {original_node} could not be checked: {e}"

    return info

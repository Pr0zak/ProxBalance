#!/usr/bin/env python3
"""
ProxBalance Automated Migration System

Automatically executes VM migrations based on recommendations, schedules, and safety rules.
"""

import sys
import os
import json
import fcntl
import logging
from logging.handlers import RotatingFileHandler
import time as time_module
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from typing import Optional, Tuple, Dict, List, Any

from proxbalance.live_move import move_problem
from proxbalance.start_recovery import guest_state, recover_failed_start, task_succeeded
from proxbalance.pve_client import pick_proxmox_host
import uuid
import pytz
import requests

# Constants
MIGRATION_TASK_TYPES = ('qmigrate', 'vzmigrate')
MAX_RUN_HISTORY = 50
DEFAULT_CYCLE_WINDOW_HOURS = 72
DEFAULT_LOOKBACK_HOURS = 168  # 7 days
MAX_ACTIVITY_LOG_ENTRIES = 50
DEFAULT_MIGRATION_POLL_TIMEOUT = 7200  # 2 hours

# Paths
BASE_DIR = Path(__file__).parent
CONFIG_FILE = BASE_DIR / "config.json"
CACHE_FILE = BASE_DIR / "cluster_cache.json"
LOCK_FILE = BASE_DIR / "automigrate.lock"

# SQLite modules
from proxbalance.config_manager import config_lock, write_config_file
from proxbalance.attention import data_age_problem
from proxbalance.db import init_db, close_all as db_close_all
from proxbalance import audit_log, migration_db
from proxbalance.forecasting import get_score_history
from proxbalance.outcomes import capture_pre_migration_snapshot, record_migration_outcome
from proxbalance.scoring import recent_cpu
from proxbalance.rec_observation import same_target_streak
from proxbalance.inflow_cap import (
    get_target_inflow_cap, is_target_capped, inflow_cap_reason,
    SKIP_CODE as TARGET_INFLOW_SKIP_CODE,
)
from proxbalance.ha_rules import check_ha_placement, check_move_live
from proxbalance.placement_rules import (
    KIND_AFFINITY,
    KIND_ANTI_AFFINITY,
    build_rules as build_placement_rules,
    rules_for_guest,
)
from proxbalance.semi_auto import (
    MODE_SEMI, get_mode, get_approval_ttl_hours, split_for_approval,
)
from proxbalance.storage_projection import (
    LEVEL_CRITICAL, LEVEL_WONT_FIT, entries_at_least, format_storage_line,
    project_target_storage, SKIP_CODE as TARGET_STORAGE_SKIP_CODE,
)

# Logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    handlers=[
        logging.StreamHandler(sys.stdout),
        RotatingFileHandler(BASE_DIR / "automigrate.log", maxBytes=5 * 1024 * 1024, backupCount=2)
    ]
)
logger = logging.getLogger(__name__)


class AutomigrateLock:
    """Context manager for automigrate file lock.

    Ensures the lock is always released, even on unhandled exceptions.

    Usage:
        with AutomigrateLock() as lock:
            # do work while holding the lock
            pass
    """

    def __init__(self):
        self._lock_fd: Optional[Any] = None

    def __enter__(self) -> 'AutomigrateLock':
        self._lock_fd = _acquire_lock()
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> bool:
        if self._lock_fd:
            _release_lock(self._lock_fd)
            self._lock_fd = None
        return False  # Do not suppress exceptions


def _parse_iso_utc(value: str) -> datetime:
    """
    Parse an ISO-8601 timestamp string and return a UTC-aware datetime.

    Stored timestamps in this project are mixed: some columns/files write naive
    isoformat (no timezone), others write `+00:00` or `Z`. Comparing aware vs
    naive datetimes raises TypeError, so always normalize to UTC-aware.
    """
    dt = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _acquire_lock() -> Any:
    """
    Prevent concurrent runs using file lock.

    Internal function — use AutomigrateLock context manager instead.

    Returns:
        File object for the lock file

    Raises:
        SystemExit: If another instance is already running
    """
    try:
        lock_fd = open(LOCK_FILE, 'w')
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock_fd.write(str(os.getpid()))
        lock_fd.flush()
        return lock_fd
    except IOError:
        logger.error("Another automigrate instance is running")
        sys.exit(1)


def _release_lock(lock_fd: Any):
    """Release the file lock. Internal — use AutomigrateLock context manager."""
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_UN)
        lock_fd.close()
    finally:
        if LOCK_FILE.exists():
            LOCK_FILE.unlink()


def load_config() -> Dict[str, Any]:
    """Load configuration from config.json."""
    if not CONFIG_FILE.exists():
        logger.error(f"Configuration file not found: {CONFIG_FILE}")
        sys.exit(1)

    with open(CONFIG_FILE, 'r') as f:
        return json.load(f)


def pause_automation_after_failure(vmid: Any, name: Optional[str], error: Optional[str],
                                   config_file: Optional[Path] = None) -> bool:
    """Turn automation off after a failed migration (``safety_checks.pause_on_failure``).

    Re-reads config.json so settings saved since this run started are kept,
    sets ``automated_migrations.enabled`` to false, writes it atomically and
    records one audit event saying why. The user turns it back on.

    Returns:
        True when the config was written.
    """
    path = Path(config_file) if config_file else CONFIG_FILE
    try:
        with config_lock(str(path)):
            with open(path, 'r') as f:
                raw = json.load(f)
            raw.setdefault('automated_migrations', {})['enabled'] = False
            write_config_file(raw, str(path))
    except Exception as e:
        logger.error(f"Could not turn automation off after the failed move of {vmid}: {e}")
        return False
    label = f"{vmid} ({name})" if name else str(vmid)
    audit_log.record('automation.disable', f"Automation turned off: the move of {label} failed",
                     source='automation', subject='automation',
                     details={'enabled': False, 'reason': 'pause_on_failure', 'vmid': vmid,
                              **({'error': str(error)[:300]} if error else {})})
    logger.warning(f"Automation turned off because the move of {label} failed (pause_on_failure)")
    return True


def read_cache() -> Dict[str, Any]:
    """Read data from cache.json."""
    if not CACHE_FILE.exists():
        logger.error(f"Cache file not found: {CACHE_FILE}")
        sys.exit(1)

    with open(CACHE_FILE, 'r') as f:
        return json.load(f)


def load_history() -> Dict[str, Any]:
    """Load migration history from SQLite (backward-compat wrapper).

    Returns a dict with 'migrations', 'state', and 'run_history' keys
    matching the legacy JSON format.
    """
    return {
        "migrations": migration_db.get_all_migrations(limit=2000),
        "state": migration_db.get_all_automation_state(),
        "run_history": migration_db.get_run_history(limit=MAX_RUN_HISTORY),
    }


def save_history(history: Dict[str, Any]):
    """Save automation state to SQLite (backward-compat wrapper).

    Only persists the 'state' dict — migrations and run_history
    are written individually via migration_db calls.
    """
    state = history.get('state', {})
    migration_db.set_automation_state_bulk(state)


def _window_matches(window: Dict[str, Any], now: datetime) -> bool:
    """
    Whether a schedule window covers the wall-clock time `now`.

    A window's `days` are the days it starts on. A same-day window
    (start <= end) matches on a listed day between start and end, both
    inclusive. An overnight window (start > end, e.g. Fri 22:00-06:00)
    matches from start to midnight on a listed day, and from midnight to
    end on the day after a listed day, so "Fri 22:00-06:00" covers Friday
    night into Saturday morning, not Friday morning.

    Args:
        window: Window dict with 'days', 'start_time' and 'end_time' ("HH:MM")
        now: Timezone-aware datetime in the window's timezone

    Returns:
        True when the window covers `now`
    """
    window_days = [d.lower() for d in window.get('days', [])]
    today = now.strftime('%A').lower()
    yesterday = (now - timedelta(days=1)).strftime('%A').lower()
    start = datetime.strptime(window['start_time'], '%H:%M').time()
    end = datetime.strptime(window['end_time'], '%H:%M').time()
    current = now.time()
    if start <= end:
        return today in window_days and start <= current <= end
    return (today in window_days and current >= start) or (yesterday in window_days and current <= end)


def _check_time_window(config, window_key, window_label, default_when_empty):
    """
    Check if current time falls within any of the configured time windows.

    Args:
        config: Configuration dictionary
        window_key: Key in schedule dict ('migration_windows' or 'blackout_windows')
        window_label: Label for logging ('window' or 'blackout')
        default_when_empty: Tuple to return when no windows defined

    Returns:
        Tuple of (in_window, message)
    """
    schedule = config.get('automated_migrations', {}).get('schedule', {})
    windows = schedule.get(window_key, [])

    if not windows:
        return default_when_empty

    global_tz = schedule.get('timezone', 'UTC')

    for window in windows:
        if not window.get('enabled', True):
            continue
        try:
            tz = pytz.timezone(window.get('timezone', global_tz))
            now = datetime.now(tz)
            if _window_matches(window, now):
                logger.info(f"In {window_label}: {window['name']} ({tz} time: {now.strftime('%H:%M')})")
                return True, f"In {window_label}: {window['name']} ({tz} time: {now.strftime('%H:%M')})"
        except Exception as e:
            logger.error(f"Error checking {window_label} {window.get('name', 'unknown')}: {e}")
            continue

    try:
        tz = pytz.timezone(global_tz)
        now = datetime.now(tz)
        return False, f"Outside the {window_label}s ({now.strftime('%A')} {now.strftime('%H:%M')} {global_tz})"
    except Exception:
        return False, f"Outside the {window_label}s"


def is_in_migration_window(config: Dict[str, Any]) -> Tuple[bool, str]:
    """
    Check if current time is in allowed migration window.

    Args:
        config: Configuration dictionary

    Returns:
        Tuple of (in_window, message)
    """
    return _check_time_window(config, 'migration_windows', 'migration window',
                               (True, "No windows defined (always allowed)"))


def is_in_blackout_window(config: Dict[str, Any]) -> Tuple[bool, str]:
    """
    Check if current time is in a blackout window.

    Args:
        config: Configuration dictionary

    Returns:
        Tuple of (in_blackout, message)
    """
    return _check_time_window(config, 'blackout_windows', 'blackout',
                               (False, "No blackout windows defined"))


def _extract_tags(tags_raw):
    """Extract tag list from raw tags (handles both dict and string formats)."""
    if isinstance(tags_raw, dict):
        return [str(t).strip().lower() for t in tags_raw.get('all_tags', [])]
    elif isinstance(tags_raw, str):
        return [t.strip().lower() for t in tags_raw.split(';') if t.strip()]
    return []


def _extract_exclude_groups(tags_raw):
    """Extract exclude groups from raw tags (handles both dict and string formats)."""
    if isinstance(tags_raw, dict):
        return tags_raw.get('exclude_groups', [])
    elif isinstance(tags_raw, str):
        tags = [t.strip().lower() for t in tags_raw.split(';') if t.strip()]
        return [t for t in tags if t.startswith('exclude_')]
    return []


def _extract_affinity_groups(tags_raw):
    """Extract affinity groups from raw tags (handles both dict and string formats)."""
    if isinstance(tags_raw, dict):
        return tags_raw.get('affinity_groups', [])
    elif isinstance(tags_raw, str):
        tags = [t.strip().lower() for t in tags_raw.split(';') if t.strip()]
        return [t for t in tags if t.startswith('affinity_')]
    return []


def can_auto_migrate(guest: Dict[str, Any], rules: Dict[str, Any]) -> Tuple[bool, str]:
    """
    Check if guest can be auto-migrated based on tags.

    Args:
        guest: Guest information dictionary
        rules: Automation rules

    Returns:
        Tuple of (can_migrate, reason)
    """
    # Handle tags - can be string or dict
    tags_raw = guest.get('tags', '')

    # Check ignore flag (dict format has dedicated flag, string format checks tag list)
    if rules.get('respect_ignore_tags', True):
        if isinstance(tags_raw, dict) and tags_raw.get('has_ignore', False):
            return False, "Has the 'ignore' tag"
        elif isinstance(tags_raw, str):
            quick_tags = [t.strip().lower() for t in tags_raw.split(';') if t.strip()]
            if 'ignore' in quick_tags:
                return False, "Has the 'ignore' tag"

    # NOTE: exclude tags are handled by check_exclude_group_affinity() per-target-node
    # They don't prevent migration entirely, only migration to nodes with same tag

    # Get all tags for other checks
    tags = _extract_tags(tags_raw)

    # Check no-auto-migrate tag (new)
    if 'no-auto-migrate' in tags:
        return False, "Has 'no-auto-migrate' tag"

    # Check whitelist requirement (new, optional)
    # The UI tags guests 'auto_migrate_ok'; older docs used 'auto-migrate-ok'. Accept both.
    if rules.get('require_auto_migrate_ok_tag', False):
        if 'auto-migrate-ok' not in tags and 'auto_migrate_ok' not in tags:
            return False, "Missing 'auto_migrate_ok' tag"

    # Check for bind mounts on containers (LXC only)
    # Only block if container has UNSHARED bind mounts
    # Shared bind mounts (shared=1) can be migrated automatically
    if guest.get('type') == 'CT':
        mount_info = guest.get('mount_points', {})
        if mount_info.get('has_unshared_bind_mount', False):
            mount_count = len([mp for mp in mount_info.get('mount_points', [])
                              if mp.get('is_bind_mount', False) and not mp.get('is_shared', False)])
            return False, f"Container has {mount_count} unshared bind mount{'' if mount_count == 1 else 's'}"
        # A running container can't live-migrate: Proxmox stops it, moves it
        # and starts it again. Off only when the user switched it off;
        # missing means allowed, as before the setting was honoured.
        if guest.get('status') == 'running' and rules.get('allow_container_restarts', True) is False:
            return False, "Container restarts are off"

    return True, "OK"


def check_exclude_group_affinity(
    guest: Dict[str, Any],
    target_node: str,
    cache_data: Dict[str, Any],
    rules: Dict[str, Any]
) -> Tuple[bool, str]:
    """
    Prevent VMs with same exclude_* tag from clustering on same node.
    Leverages existing exclude_* tag system for anti-affinity behavior.

    Args:
        guest: Guest to migrate
        target_node: Target node name
        cache_data: Current cluster data
        rules: Automation rules

    Returns:
        Tuple of (ok, reason)
    """
    if not rules.get('respect_exclude_affinity', True):
        return True, "Exclude affinity checks disabled"

    guests = cache_data.get('guests', {})
    placement = build_placement_rules(guests, rules, cache_data.get('pools_available'))
    groups = rules_for_guest(guest.get('vmid'), placement, kind=KIND_ANTI_AFFINITY)
    if not groups:
        return True, "No exclude groups"

    # Count members per node per anti-affinity rule (exclude_* tags and
    # anti-affinity pools).
    guest_vmid = str(guest.get('vmid'))
    for rule in groups:
        target_count = 0
        other_nodes_counts = {}
        for member in rule['members']:
            if member == guest_vmid:
                continue
            node = (guests.get(member) or {}).get('node')
            if node == target_node:
                target_count += 1
            elif node:
                other_nodes_counts[node] = other_nodes_counts.get(node, 0) + 1

        # Don't migrate if it would create or worsen clustering
        min_other_count = min(other_nodes_counts.values()) if other_nodes_counts else 0
        if target_count + 1 > min_other_count + 1:
            return False, f"{target_node} would have more {rule['name']} guests than another node"

    return True, "No exclude group clustering"


def get_affinity_companions(
    guest: Dict[str, Any],
    target_node: str,
    cache_data: Dict[str, Any],
    rules: Dict[str, Any]
) -> List[Dict[str, Any]]:
    """
    Find affinity group companions that should move with this guest.

    When a guest with affinity_* tags is migrated, all other guests sharing
    the same affinity_* tag should be migrated to the same target node.

    Args:
        guest: Guest being migrated
        target_node: Target node for migration
        cache_data: Current cluster data
        rules: Automation rules

    Returns:
        List of companion guests that need to move to maintain affinity
    """
    if not rules.get('respect_affinity_rules', True):
        return []

    guests = cache_data.get('guests', {})
    placement = build_placement_rules(guests, rules, cache_data.get('pools_available'))
    # Only required groups move together; soft groups were priced into the
    # recommendation score instead.
    groups = rules_for_guest(guest.get('vmid', ''), placement, kind=KIND_AFFINITY, required=True)
    if not groups:
        return []

    companions = []
    seen_vmids = set()
    guest_vmid = str(guest.get('vmid', ''))

    for rule in groups:
        for vmid_str in rule['members']:
            if vmid_str == guest_vmid or vmid_str in seen_vmids:
                continue
            other_guest = guests.get(vmid_str)
            if not other_guest:
                continue

            other_node = other_guest.get('node')
            if other_node == target_node:
                continue  # Already on the target node

            # Skip guests that can't be migrated
            other_tags = _extract_tags(other_guest.get('tags', ''))
            if 'ignore' in other_tags:
                continue
            if other_guest.get('status') != 'running':
                continue
            if other_guest.get('local_disks', {}).get('is_pinned', False):
                continue

            seen_vmids.add(vmid_str)
            companions.append({
                'vmid': other_guest.get('vmid', vmid_str),
                'name': other_guest.get('name', f'VM-{vmid_str}'),
                'type': other_guest.get('type', 'Unknown'),
                'node': other_node,
                'affinity_group': rule['name'],
                'guest_data': other_guest
            })

    return companions


def perform_safety_checks(config: Dict[str, Any], cache_data: Dict[str, Any]) -> Tuple[bool, str]:
    """
    Perform cluster health and safety checks (quorum only).

    Node-level safety checks are now performed per-migration to allow
    evacuating VMs from overloaded nodes.

    Args:
        config: Configuration dictionary
        cache_data: Current cluster data

    Returns:
        Tuple of (safe, message)
    """
    safety = config.get('automated_migrations', {}).get('safety_checks', {})

    if not safety.get('check_cluster_health', True):
        return True, "Health checks disabled"

    # Check quorum only (cluster-wide safety)
    if safety.get('require_quorum', True):
        quorate = cache_data.get('cluster_health', {}).get('quorate', False)
        if quorate is None:
            # The collector could not read cluster status (API timeout), so
            # quorum is unknown rather than lost. Don't migrate, but don't
            # report a failure either; the next collection usually has it.
            logger.warning("Cluster quorum unknown: last collection could not read cluster status")
            return False, "Cluster status unknown; the last collection could not read it"
        if not quorate:
            logger.warning("Cluster not quorate")
            return False, "Cluster not quorate"

    return True, "Cluster safety checks passed"


def check_ha_rules_for_move(
    vmid: int,
    target_node: str,
    cache_data: Dict[str, Any],
    config: Optional[Dict[str, Any]] = None,
    live: bool = False,
) -> Tuple[bool, str]:
    """Check a planned move against Proxmox HA rules.

    With *live* the rules and HA state are re-read from Proxmox right before
    executing (falling back to the cache when that fails); otherwise the
    collector's cached snapshot is used.

    Args:
        vmid: Guest ID.
        target_node: Planned target node.
        cache_data: Cluster cache.
        config: Configuration (Proxmox credentials), needed for *live*.
        live: Re-read the HA rules from Proxmox.

    Returns:
        Tuple of (allowed, message). The message names the blocking rule, or
        lists HA warnings when the move is allowed.
    """
    try:
        if live:
            proxmox = None
            try:
                from proxbalance.config_manager import get_proxmox_client
                proxmox = get_proxmox_client(config or {})
            except Exception as e:
                logger.warning(f"HA rule re-check: no Proxmox client ({e}); using cached rules")
            verdict = check_move_live(proxmox, vmid, target_node, cache_data)
        else:
            ha_data = cache_data.get('ha_rules')
            if not ha_data:
                return True, "No HA rules known"
            nodes = cache_data.get('nodes', {})
            verdict = check_ha_placement(
                vmid, target_node, ha_data, cache_data.get('guests', {}),
                online_nodes=[n for n, d in nodes.items() if d.get('status') == 'online'],
            )
        if verdict['blocks']:
            return False, '; '.join(verdict['blocks'])
        if verdict['warnings']:
            return True, f"HA rules: {'; '.join(verdict['warnings'])}"
        return True, "No HA rule conflicts"
    except Exception as e:
        logger.warning(f"HA rule check failed for {vmid} -> {target_node}: {e}")
        return True, "HA rule check failed, proceeding"


def check_target_node_safety(target_node: str, config: Dict[str, Any], cache_data: Dict[str, Any]) -> Tuple[bool, str]:
    """
    Check if a target node is safe to receive migrations.

    This allows migrations FROM overloaded nodes (evacuation) while
    preventing migrations TO overloaded nodes.

    Args:
        target_node: Node to check
        config: Configuration dictionary
        cache_data: Current cluster data

    Returns:
        Tuple of (safe, message)
    """
    safety = config.get('automated_migrations', {}).get('safety_checks', {})

    if not safety.get('check_cluster_health', True):
        return True, "Health checks disabled"

    nodes = cache_data.get('nodes', {})
    if target_node not in nodes:
        return False, f"Target node {target_node} not found"

    node_data = nodes[target_node]
    if node_data.get('history_unavailable'):
        return False, f"{target_node} load history can't be read"
    # ~15-minute CPU average rather than the single collection sample.
    cpu_pct = recent_cpu(node_data.get('metrics', {})) if node_data.get('metrics') else node_data.get('cpu_percent', 0)
    # The cache key is mem_percent; this used to read memory_percent, which doesn't
    # exist, so the memory limit never fired.
    mem_pct = node_data.get('mem_percent', 0)

    max_cpu = safety.get('max_node_cpu_percent', 85)
    max_mem = safety.get('max_node_memory_percent', 90)

    if cpu_pct > max_cpu:
        return False, f"{target_node} CPU {cpu_pct:.1f}% (limit {max_cpu:g}%)"

    if mem_pct > max_mem:
        return False, f"{target_node} memory {mem_pct:.1f}% (limit {max_mem:g}%)"

    return True, "Target node is within CPU and memory limits"


def check_target_storage_for_move(
    guest: Dict[str, Any],
    target_node: str,
    cache_data: Dict[str, Any],
    already_moved: Optional[List[Dict[str, Any]]] = None,
) -> Tuple[bool, str, Optional[str]]:
    """
    Check whether the target's local storage can hold the guest's disks.

    Uses the same projection as the recommendation engine, counting guests
    this run has already moved onto the target (the cache doesn't show them
    yet). Shared storage is never counted.

    Args:
        guest: The guest's collector record.
        target_node: Node the guest would move to.
        cache_data: Current cluster data.
        already_moved: Guests migrated onto ``target_node`` earlier this run.

    Returns:
        Tuple of (ok, message, warning). ``ok`` is False when a disk won't fit
        (the move must be skipped); ``warning`` is a line for any storage that
        would end above 90%, else None.
    """
    try:
        entries = project_target_storage(guest, target_node, cache_data.get('nodes', {}), already_moved or [])
    except Exception as e:
        logger.warning(f"Target storage projection failed for {guest.get('vmid')} -> {target_node}: {e}")
        return True, "Target storage check failed, proceeding", None
    full = entries_at_least(entries, LEVEL_WONT_FIT)
    if full:
        return False, f"Target storage full: {format_storage_line(full[0])}", None
    critical = entries_at_least(entries, LEVEL_CRITICAL)
    if critical:
        return True, "Target storage OK", "Target storage nearly full: " + "; ".join(format_storage_line(e) for e in critical)
    return True, "Target storage OK", None


def get_recommendations(config: Dict[str, Any]) -> Dict[str, Any]:
    """
    Get migration recommendations from the API.

    Args:
        config: Configuration dictionary

    Returns:
        Recommendations data
    """
    try:
        thresholds = config.get('recommendation_thresholds', {})
        automigrate_config = config.get('automated_migrations', {})
        payload = {
            'cpu_threshold': thresholds.get('cpu_threshold', 60),
            'mem_threshold': thresholds.get('mem_threshold', 70),
            'iowait_threshold': thresholds.get('iowait_threshold', 30),
            'maintenance_nodes': automigrate_config.get('maintenance_nodes', [])
        }

        # Call local API (POST request)
        response = requests.post(
            'http://127.0.0.1:5000/api/recommendations',
            json=payload,
            timeout=30
        )
        response.raise_for_status()
        return response.json()

    except Exception as e:
        logger.error(f"Failed to get recommendations: {e}")
        return {"success": False, "recommendations": []}


def execute_migration(
    vmid: int,
    target_node: str,
    source_node: str,
    guest_type: str,
    config: Dict[str, Any],
    dry_run: bool = True
) -> Dict[str, Any]:
    """
    Execute a VM migration.

    Args:
        vmid: VM ID to migrate
        target_node: Target node name
        source_node: Source node name
        config: Configuration dictionary
        dry_run: If True, don't actually migrate

    Returns:
        Result dictionary with success status
    """
    if dry_run:
        logger.info(f"[DRY RUN] Would migrate VM {vmid} from {source_node} to {target_node}")
        return {"success": True, "dry_run": True}

    # A running container moves with a restart; if it doesn't start on the
    # target it is moved back and started (proxbalance/start_recovery.py).
    pve = None
    ct_was_running = False
    if guest_type in ('CT', 'lxc'):
        try:
            from proxbalance.config_manager import get_proxmox_client
            pve = get_proxmox_client(config)
            state = guest_state(pve, vmid)
            ct_was_running = bool(state and state[1] == 'running')
        except Exception as e:
            logger.warning(f"Could not read the state of CT {vmid} before the move: {e}")

    def check_started(res: Dict[str, Any]) -> Dict[str, Any]:
        # A move that ended OK started the container on the target.
        if not ct_was_running or pve is None or res.get("success"):
            return res
        rec = recover_failed_start(pve, vmid, source_node, target_node)
        if rec is None:
            return res
        logger.error(f"CT {vmid} {rec['detail']}")
        out = dict(res)
        out.update({"success": False, "status": "failed", "start_failed": True,
                    "recovered": rec["recovered"], "error": rec["detail"][:1].upper() + rec["detail"][1:]})
        return out

    try:
        start_time = time_module.time()

        # Call migration API endpoint. Sent once and never retried, even on a
        # timeout: Proxmox keeps applying a migrate request we stopped waiting
        # for, so a resend could migrate the guest twice. The next run's
        # is_migration_in_progress() check sees a migration that did start.
        response = requests.post(
            'http://127.0.0.1:5000/api/migrate',
            json={
                'vmid': vmid,
                'target_node': target_node,
                'source_node': source_node,
                'type': guest_type,
                # automigrate records the outcome itself once the task completes
                'record_outcome': False,
                # ...and its own audit event (the API skips the user one)
                'initiated_by': 'automation',
            },
            timeout=300
        )
        response.raise_for_status()
        result = response.json()

        if not result.get('success'):
            logger.error(f"Failed to start migration for VM {vmid}: {result.get('error', 'Unknown error')}")
            return result

        task_id = result.get('task_id')
        if not task_id:
            logger.warning(f"Migration started for VM {vmid} but no task_id returned")
            return result

        logger.info(f"Migration started for VM {vmid}, task_id: {task_id}. Polling for completion...")

        # Poll task status until completion or configurable max timeout (default 2 hours)
        poll_interval = 5  # Check every 5 seconds
        auto_config = config.get('automated_migrations', {})
        max_poll_timeout = auto_config.get('migration_poll_timeout_seconds', DEFAULT_MIGRATION_POLL_TIMEOUT)

        while True:
            time_module.sleep(poll_interval)

            elapsed = time_module.time() - start_time
            if elapsed > max_poll_timeout:
                logger.warning(
                    f"Migration poll timeout for VM {vmid} after {int(elapsed)}s "
                    f"(max {max_poll_timeout}s). Task {task_id} may still be running on Proxmox."
                )
                return {
                    "success": False,
                    "task_id": task_id,
                    "duration": int(elapsed),
                    "status": "timeout",
                    "error": f"Migration poll timed out after {max_poll_timeout}s"
                }

            try:
                # Check task status
                task_response = requests.get(
                    f'http://127.0.0.1:5000/api/tasks/{source_node}/{task_id}',
                    timeout=10
                )

                if task_response.status_code == 200:
                    task_status = task_response.json()

                    if task_status.get('success') and task_status.get('status'):
                        status = task_status['status']

                        # Check if task is complete
                        if status == 'stopped':
                            exitstatus = task_status.get('exitstatus', 'unknown')
                            duration = int(time_module.time() - start_time)

                            if task_succeeded(exitstatus):
                                logger.info(f"Migration completed successfully for VM {vmid} (duration: {duration}s)")
                                return check_started({
                                    "success": True,
                                    "task_id": task_id,
                                    "duration": duration,
                                    "status": "completed"
                                })
                            else:
                                logger.error(f"Migration failed for VM {vmid}: {exitstatus}")
                                return check_started({
                                    "success": False,
                                    "task_id": task_id,
                                    "duration": duration,
                                    "status": "failed",
                                    "error": f"Task failed with status: {exitstatus}"
                                })
            except Exception as poll_err:
                logger.warning(f"Error polling task status for VM {vmid}: {poll_err}")
                continue

    except requests.exceptions.HTTPError as e:
        error_msg = str(e)
        # Try to extract more details from response
        if hasattr(e, 'response') and e.response is not None:
            try:
                error_detail = e.response.json().get('error', str(e))
                error_msg = f"{error_msg}: {error_detail}"
            except Exception:
                pass
        logger.error(f"Error migrating VM {vmid}: {error_msg}")
        return {"success": False, "error": error_msg}
    except Exception as e:
        logger.error(f"Error migrating VM {vmid}: {e}")
        return {"success": False, "error": str(e)}


def is_migration_in_progress(vmid: int, source_node: str, config: Dict[str, Any]) -> bool:
    """
    Check if a migration is currently in progress for this VM by querying Proxmox cluster tasks.

    Args:
        vmid: VM ID to check
        source_node: Source node name
        config: Configuration dictionary with Proxmox credentials

    Returns:
        True if migration is in progress, False otherwise
    """
    try:
        # Query Proxmox cluster tasks API
        proxmox_host = pick_proxmox_host(config)
        proxmox_port = config.get('proxmox_port', 8006)
        token_id = config.get('proxmox_api_token_id', '')
        token_secret = config.get('proxmox_api_token_secret', '')
        verify_ssl = config.get('proxmox_verify_ssl', False)

        if not token_id or not token_secret:
            logger.warning("Missing Proxmox API credentials, cannot check migration status")
            return False

        url = f"https://{proxmox_host}:{proxmox_port}/api2/json/cluster/tasks"
        headers = {
            'Authorization': f'PVEAPIToken={token_id}={token_secret}'
        }

        response = requests.get(url, headers=headers, verify=verify_ssl, timeout=10)

        if response.status_code == 200:
            tasks_data = response.json().get('data', [])

            # Check for running migration tasks for this VM (running tasks have a 'pid')
            for task in tasks_data:
                if (task.get('type') in MIGRATION_TASK_TYPES and
                    str(task.get('id')) == str(vmid) and
                    task.get('pid') is not None):  # Running tasks have pid
                    logger.info(f"Found active migration task for VM {vmid}: {task.get('upid')}")
                    return True

        return False
    except Exception as e:
        logger.warning(f"Could not check migration status for VM {vmid}: {e}")
        # If we can't check, assume no migration in progress (fail open)
        return False


def verify_guest_on_node(vmid: int, expected_node: str, config: Dict[str, Any]) -> Tuple[bool, str]:
    """
    Verify a guest is actually on the expected source node by querying Proxmox directly.

    Prevents stale-cache migration attempts where the cache shows a guest on a node
    it has already been migrated away from.

    Args:
        vmid: VM ID to verify
        expected_node: Node where the guest is expected to be
        config: Configuration dictionary with Proxmox credentials

    Returns:
        Tuple of (verified, message)
    """
    try:
        proxmox_host = pick_proxmox_host(config)
        proxmox_port = config.get('proxmox_port', 8006)
        token_id = config.get('proxmox_api_token_id', '')
        token_secret = config.get('proxmox_api_token_secret', '')
        verify_ssl = config.get('proxmox_verify_ssl', False)

        if not token_id or not token_secret:
            logger.warning("Missing Proxmox API credentials, skipping guest location verification")
            return True, "Credentials unavailable, skipping verification"

        url = f"https://{proxmox_host}:{proxmox_port}/api2/json/cluster/resources"
        headers = {
            'Authorization': f'PVEAPIToken={token_id}={token_secret}'
        }
        params = {'type': 'vm'}

        response = requests.get(url, headers=headers, verify=verify_ssl, timeout=10, params=params)

        if response.status_code == 200:
            resources = response.json().get('data', [])
            for resource in resources:
                if resource.get('vmid') == vmid:
                    actual_node = resource.get('node')
                    if actual_node == expected_node:
                        return True, f"Guest {vmid} confirmed on {expected_node}"
                    else:
                        return False, f"Guest {vmid} is on {actual_node}, not {expected_node} (stale cache)"
            return False, f"Guest {vmid} not found in cluster resources"

        logger.warning(f"Proxmox API returned status {response.status_code}")
        return True, "Could not verify, proceeding with caution"
    except Exception as e:
        logger.warning(f"Could not verify guest {vmid} location: {e}")
        return True, "Verification failed, proceeding with caution"


def _count_recent_migrations(vmid: int, lookback_hours: int = DEFAULT_LOOKBACK_HOURS) -> int:
    """
    Count how many times a VM has been successfully migrated within the
    lookback window (default 7 days). Used for escalating cooldowns on
    VMs that keep getting shuffled around.
    """
    from proxbalance.db import get_connection
    conn = get_connection()
    cutoff = (datetime.now(timezone.utc) - timedelta(hours=lookback_hours)).isoformat()
    row = conn.execute(
        "SELECT COUNT(*) as cnt FROM migration_history "
        "WHERE vmid = ? AND timestamp >= ? AND dry_run = 0 AND status != 'failed'",
        (vmid, cutoff[:19]),
    ).fetchone()
    return row["cnt"] if row else 0


def is_vm_in_cooldown(vmid: int, cooldown_minutes: int, cooldown_reset_at: str = None) -> bool:
    """
    Check if a VM was recently migrated and is still in cooldown period.

    Uses exponential cooldown scaling for repeat movers: VMs that have been
    migrated multiple times within 7 days get progressively longer cooldowns
    to break ping-pong cycles that slip past cycle detection.

    Args:
        vmid: VM ID to check
        cooldown_minutes: Base cooldown period in minutes
        cooldown_reset_at: ISO timestamp; migrations before this time are ignored

    Returns:
        True if VM is in cooldown, False otherwise
    """
    if cooldown_minutes <= 0:
        return False

    # Parse cooldown reset timestamp if provided.
    reset_time = None
    if cooldown_reset_at:
        try:
            reset_time = _parse_iso_utc(cooldown_reset_at)
        except (ValueError, TypeError):
            pass

    # Escalate cooldown for VMs that have been migrated multiple times recently
    recent_count = _count_recent_migrations(vmid, lookback_hours=168)
    if recent_count > 1:
        multiplier = min(8, 2 ** (recent_count - 1))
        effective_cooldown = cooldown_minutes * multiplier
        logger.info(f"VM {vmid} escalated cooldown: {cooldown_minutes}min * {multiplier}x = {effective_cooldown}min ({recent_count} migrations in 7 days)")
    else:
        effective_cooldown = cooldown_minutes

    # Check most recent non-dry-run, non-failed migration for this VM
    from proxbalance.db import get_connection
    conn = get_connection()
    row = conn.execute(
        "SELECT timestamp FROM migration_history "
        "WHERE vmid = ? AND dry_run = 0 AND status != 'failed' "
        "ORDER BY timestamp DESC LIMIT 1",
        (vmid,),
    ).fetchone()

    if not row:
        return False

    try:
        migration_time = _parse_iso_utc(row["timestamp"])
    except (ValueError, TypeError):
        return False

    # Skip migrations before cooldown reset
    if reset_time and migration_time < reset_time:
        return False

    now = datetime.now(timezone.utc)
    cooldown_threshold = now - timedelta(minutes=effective_cooldown)

    if migration_time > cooldown_threshold:
        logger.info(f"VM {vmid} is in cooldown period (last migrated {migration_time.isoformat()}, effective cooldown {effective_cooldown}min)")
        return True

    return False



def record_migration(migration_record: Dict[str, Any]):
    """
    Record a migration to the database.

    Args:
        migration_record: Migration details dictionary
    """
    # Map legacy field names
    record = dict(migration_record)
    if 'id' in record and 'migration_id' not in record:
        record['migration_id'] = record.pop('id')
    if 'type' in record and 'guest_type' not in record:
        record['guest_type'] = record.get('type')

    migration_db.record_migration(record)
    audit_log.record_migration(record, source='automation')

    # Update automation state
    migration_db.set_automation_state('last_run', datetime.now(timezone.utc).isoformat())
    migration_db.set_automation_state('in_progress', False)
    if migration_record.get('window_name'):
        migration_db.set_automation_state('current_window', migration_record['window_name'])


# ---------------------------------------------------------------------------
# Intelligent Migration Functions
# ---------------------------------------------------------------------------

def load_tracking() -> Dict[str, Any]:
    """Load recommendation tracking data from SQLite."""
    tracked = migration_db.get_all_tracking()
    return {"version": 1, "last_updated": None, "tracked": tracked}


def save_tracking(tracking: Dict[str, Any]):
    """Save recommendation tracking data to SQLite."""
    tracked = tracking.get("tracked", {})
    for key, data in tracked.items():
        migration_db.upsert_tracking(key, data)
    # Remove keys that are no longer in the tracked dict
    existing_keys = set(migration_db.get_all_tracking().keys())
    for key in existing_keys - set(tracked.keys()):
        migration_db.delete_tracking(key)


def make_tracking_key(vmid: int, source_node: str = "") -> str:
    """Create a tracking key for a recommendation.

    Uses only the VMID so that bounce-back migrations (A->B then B->A)
    are recognized as repeated recommendations for the same guest.
    """
    return str(vmid)


def update_recommendation_tracking(
    tracking: Dict[str, Any],
    recommendations: List[Dict[str, Any]],
    intelligent_config: Dict[str, Any]
) -> Tuple[Dict[str, Any], List[Dict[str, Any]], List[Dict[str, Any]]]:
    """
    Update tracking data with current recommendations and classify as ready/observing.

    Returns:
        (updated_tracking, ready_recommendations, observing_recommendations)
    """
    observation_periods = intelligent_config.get('observation_periods') or 3
    observation_window_hours = intelligent_config.get('observation_window_hours') or 1
    min_data_hours = intelligent_config.get('minimum_data_collection_hours') or 0
    now = datetime.now(timezone.utc)
    window_cutoff = now - timedelta(hours=observation_window_hours)

    # Build set of current recommendation keys
    current_keys = {}
    for r in recommendations:
        key = make_tracking_key(r.get('vmid'), r.get('source_node'))
        current_keys[key] = r

    tracked = tracking.get("tracked", {})

    # Mark entries not in current set as stale; only delete after grace period
    stale_retention_hours = intelligent_config.get('stale_retention_hours') or 48
    stale_cutoff = now - timedelta(hours=stale_retention_hours)
    stale_keys = [k for k in tracked if k not in current_keys]
    keys_to_delete = []
    for k in stale_keys:
        entry = tracked[k]
        if 'stale_since' not in entry:
            # Just went stale — mark it, reset consecutive count
            entry['stale_since'] = now.isoformat()
            entry['consecutive_count'] = 0
            entry['target_streak'] = 0
            entry['status'] = 'stale'
        else:
            # Already stale — check retention period
            stale_since = _parse_iso_utc(entry['stale_since'])
            if stale_since < stale_cutoff:
                keys_to_delete.append(k)
    for k in keys_to_delete:
        del tracked[k]

    ready = []
    observing = []

    for key, rec in current_keys.items():
        vmid = rec.get('vmid')
        source_node = rec.get('source_node')
        target_node = rec.get('target_node')
        confidence = rec.get('confidence_score', 0)
        score_improvement = rec.get('score_improvement', 0)
        guest_name = rec.get('name', f'VM-{vmid}')

        observation = {
            "timestamp": now.isoformat(),
            "confidence": confidence,
            "score_improvement": score_improvement,
            "target_node": target_node
        }

        if key in tracked:
            entry = tracked[key]
            if 'stale_since' in entry:
                # Recommendation reappeared — clear stale marker, restart consecutive chain
                del entry['stale_since']
                entry['consecutive_count'] = 0
            # target_streak counts consecutive runs naming the same target. It is
            # informational (shown in the UI); gating still uses consecutive_count,
            # which is per guest and survives a change of target.
            if entry['consecutive_count'] <= 0 or entry.get('last_target_node') != target_node:
                entry['target_streak'] = 1
            else:
                prior = entry.get('target_streak')
                if not isinstance(prior, int):
                    prior = same_target_streak(entry, target_node) or 0
                entry['target_streak'] = prior + 1
            entry["consecutive_count"] += 1
            entry["last_seen"] = now.isoformat()
            entry["source_node"] = source_node  # Keep current source updated
            entry["last_target_node"] = target_node
            entry["observations"].append(observation)
        else:
            entry = {
                "vmid": vmid,
                "guest_name": guest_name,
                "source_node": source_node,
                "last_target_node": target_node,
                "first_seen": now.isoformat(),
                "last_seen": now.isoformat(),
                "consecutive_count": 1,
                "target_streak": 1,
                "observations": [observation]
            }
            tracked[key] = entry

        # Prune observations older than window
        entry["observations"] = [
            obs for obs in entry["observations"]
            if _parse_iso_utc(obs["timestamp"]) > window_cutoff
        ]

        # Recalculate averages
        if entry["observations"]:
            entry["avg_confidence"] = round(
                sum(o["confidence"] for o in entry["observations"]) / len(entry["observations"]), 1
            )
            entry["avg_score_improvement"] = round(
                sum(o["score_improvement"] for o in entry["observations"]) / len(entry["observations"]), 1
            )

        # Classify as ready or observing
        count_met = entry["consecutive_count"] >= observation_periods
        time_met = True
        if min_data_hours > 0:
            first_seen = _parse_iso_utc(entry["first_seen"])
            hours_tracked = (now - first_seen).total_seconds() / 3600
            time_met = hours_tracked >= min_data_hours

        if count_met and time_met:
            entry["status"] = "ready"
            ready.append(rec)
        else:
            entry["status"] = "observing"
            observing.append(rec)

    tracking["tracked"] = tracked
    return tracking, ready, observing


def record_run_without_candidates(intelligent_config: Dict[str, Any]) -> None:
    """Record an automation run that produced no observable recommendations.

    Without this, a run with an empty recommendation list never touched the
    tracking table, so a guest recommended in runs 1 and 3 but not 2 kept
    counting as if it had been seen "consecutively". Passing an empty list
    marks every tracked entry stale, which restarts its chain.

    Args:
        intelligent_config: The ``intelligent_migrations`` rules section.
    """
    # A forced dry-run (/api/automigrate/test) must not count as an observation.
    if os.environ.get('PROXBALANCE_FORCE_DRY_RUN') == '1':
        return
    tracking = load_tracking()
    if not tracking.get("tracked"):
        return
    tracking, _, _ = update_recommendation_tracking(tracking, [], intelligent_config)
    save_tracking(tracking)


def is_cycle_migration(vmid: int, target_node: str, cycle_window_hours: int = DEFAULT_CYCLE_WINDOW_HOURS) -> Tuple[bool, str]:
    """
    Detect migration cycling by checking if the VM has recently been on the
    proposed target node. Catches both simple rollbacks (A->B->A) and multi-hop
    cycles (A->B->C->A) by tracking all nodes the VM has visited.
    """
    if cycle_window_hours <= 0:
        return False, ""

    from proxbalance.db import get_connection
    conn = get_connection()
    cutoff = (datetime.now(timezone.utc) - timedelta(hours=cycle_window_hours)).isoformat()

    rows = conn.execute(
        "SELECT source_node, target_node FROM migration_history "
        "WHERE vmid = ? AND timestamp >= ? AND dry_run = 0 "
        "AND status IN ('success', 'completed') ORDER BY timestamp DESC",
        (vmid, cutoff[:19]),
    ).fetchall()

    visited_nodes = set()
    for r in rows:
        if r["source_node"]:
            visited_nodes.add(r["source_node"])
        if r["target_node"]:
            visited_nodes.add(r["target_node"])

    if target_node in visited_nodes:
        return True, f"Was on {target_node} in the last {cycle_window_hours} h"

    return False, ""


FAILURE_PARK_COUNT = 2          # failures to one target that park the move
FAILURE_LOOKBACK_DAYS = 30
FAILURE_BACKOFF_BASE_HOURS = 24  # doubles with each failure in the last week
FAILURE_BACKOFF_MAX_HOURS = 168
RETURN_WINDOW_DAYS = 14          # going back to a node left this recently needs more confidence
RETURN_EXTRA_CONFIDENCE = 10


def _history_rows(vmid: int, since: datetime, statuses: Tuple[str, ...]) -> List[Dict[str, Any]]:
    from proxbalance.db import get_connection
    conn = get_connection()
    marks = ",".join("?" * len(statuses))
    rows = conn.execute(
        "SELECT source_node, target_node, timestamp, status FROM migration_history "
        f"WHERE vmid = ? AND dry_run = 0 AND status IN ({marks}) ORDER BY timestamp DESC",
        (vmid, *statuses),
    ).fetchall()
    out = []
    for r in rows:
        try:
            ts = _parse_iso_utc(r["timestamp"])
        except (ValueError, TypeError):
            continue
        if ts >= since:
            out.append({"source_node": r["source_node"], "target_node": r["target_node"], "ts": ts})
    return out


def failed_move_block(vmid: int, target_node: str, now: Optional[datetime] = None) -> Optional[str]:
    """Why a guest shouldn't be tried again yet after failed moves, or None.

    A failed migration didn't count toward cooldown, so the same move was
    retried at once (and a container restarted each time). Now: after a
    failure the guest waits 24 h, doubling with each failure in the last week
    (at most 7 days); two failures to the same target in 30 days park that
    move until fewer than two remain inside the 30 days.
    """
    now = now or datetime.now(timezone.utc)
    failed = _history_rows(vmid, now - timedelta(days=FAILURE_LOOKBACK_DAYS), ("failed",))
    if not failed:
        return None
    to_target = [f for f in failed if f["target_node"] == target_node]
    if len(to_target) >= FAILURE_PARK_COUNT:
        return (f"Moving to {target_node} failed {len(to_target)} times in {FAILURE_LOOKBACK_DAYS} days; "
                f"skipping automatic retries")
    week = [f for f in failed if f["ts"] >= now - timedelta(days=7)]
    if not week:
        return None
    hours = min(FAILURE_BACKOFF_MAX_HOURS, FAILURE_BACKOFF_BASE_HOURS * 2 ** (len(week) - 1))
    if now - week[0]["ts"] < timedelta(hours=hours):
        return f"Last move failed; waiting {hours} h before trying again"
    return None


def recently_left(vmid: int, target_node: str, days: int = RETURN_WINDOW_DAYS,
                  now: Optional[datetime] = None) -> bool:
    """True when the guest left target_node within ``days`` (a move back would be a return)."""
    now = now or datetime.now(timezone.utc)
    rows = _history_rows(vmid, now - timedelta(days=days), ("success", "completed"))
    return any(r["source_node"] == target_node for r in rows)


def get_node_pair_outcome_stats(source_node: str, target_node: str) -> Dict[str, Any]:
    """
    How moves from source_node to target_node have turned out, from the
    windowed 24 h verdicts only (see outcomes.window_verdict).

    The 5-minute deltas used before included the migration's own traffic, and
    some "24 h" readings were taken weeks late, so this gate blocked useful
    paths on noise. Inconclusive verdicts (too old, too small to measure) are
    left out, as are outcomes older than 90 days.
    """
    try:
        from proxbalance.outcomes import get_migration_outcomes
        outcomes = get_migration_outcomes()
    except Exception:
        return {"has_data": False}

    cutoff = datetime.now(timezone.utc) - timedelta(days=90)
    judged = []
    for o in outcomes:
        if o.get('source_node') != source_node or o.get('target_node') != target_node:
            continue
        if o.get('status') != 'completed' or o.get('verdict') in (None, 'inconclusive'):
            continue
        window = (o.get('sustained_improvement') or {}).get('window') or {}
        if window.get('method') != 'window_v2':
            continue
        try:
            when = datetime.strptime((o.get('pre_migration') or {}).get('timestamp', ''), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        except (ValueError, TypeError):
            continue
        if when >= cutoff:
            judged.append(o)

    if not judged:
        return {"has_data": False}

    harmful = sum(1 for o in judged if o.get('verdict') == 'harmful')
    accuracies = [o['accuracy_pct'] for o in judged if o.get('accuracy_pct') is not None]
    return {
        "has_data": True,
        "count": len(judged),
        "avg_accuracy": round(sum(accuracies) / len(accuracies), 1) if accuracies else None,
        "negative_outcome_rate": harmful / len(judged),
    }


def is_in_known_peak_period(source_node: str) -> Tuple[bool, str]:
    """
    Check if the source node's current state matches a known recurring
    load peak that historically always recovers.
    """
    try:
        from proxbalance.patterns import analyze_workload_patterns

        score_history = get_score_history(limit=720)

        if not score_history or len(score_history) < 12:
            return False, ""

        patterns = analyze_workload_patterns(score_history, source_node)
        daily = patterns.get('daily_pattern')

        if not daily or daily.get('pattern_confidence') not in ('high', 'medium'):
            return False, ""

        current_hour = datetime.now(timezone.utc).hour
        peak_hours = daily.get('peak_hours', [])
        spread = daily.get('spread', 0)

        if current_hour in peak_hours and spread > 15:
            return True, (
                f"{source_node} is in its daily peak hours "
                f"({', '.join(f'{int(h):02d}:00' for h in peak_hours)} UTC; {spread:.0f}% spread)"
            )

        return False, ""
    except Exception as e:
        logger.debug(f"Pattern check failed for {source_node}: {e}")
        return False, ""


def _resolve_intelligence_level(intelligent_config: Dict[str, Any]) -> Dict[str, bool]:
    """
    Resolve which intelligent migration features are active based on either:
    1. The new 'intelligence_level' field (basic/standard/full), OR
    2. Legacy individual boolean toggles (backward compatibility)
    """
    LEVELS = {
        'basic': {
            'cycle_detection': True,
            'cost_benefit': False,
            'outcome_learning': False,
            'guest_success_tracking': False,
            'trend_awareness': False,
            'pattern_suppression': False,
            'risk_gating': False,
        },
        'standard': {
            'cycle_detection': True,
            'cost_benefit': True,
            'outcome_learning': True,
            'guest_success_tracking': True,
            'trend_awareness': False,
            'pattern_suppression': False,
            'risk_gating': False,
        },
        'full': {
            'cycle_detection': True,
            'cost_benefit': True,
            'outcome_learning': True,
            'guest_success_tracking': True,
            'trend_awareness': True,
            'pattern_suppression': True,
            'risk_gating': True,
        },
    }
    level = intelligent_config.get('intelligence_level')
    if level and level in LEVELS:
        return LEVELS[level]
    # Legacy: read individual booleans for backward compatibility
    return {
        'cycle_detection': intelligent_config.get('cycle_detection_enabled', True),
        'cost_benefit': intelligent_config.get('cost_benefit_enabled', False),
        'outcome_learning': intelligent_config.get('outcome_learning_enabled', False),
        'guest_success_tracking': intelligent_config.get('guest_success_tracking_enabled', False),
        'trend_awareness': intelligent_config.get('trend_awareness_enabled', False),
        'pattern_suppression': intelligent_config.get('pattern_suppression_enabled', False),
        'risk_gating': intelligent_config.get('risk_gating_enabled', False),
    }


def _note_move_in_cache(cache_data: Dict[str, Any], vmid: Any, source: str, target: str) -> None:
    """Put a moved guest on its new node in this run's copy of the cluster snapshot."""
    guest = cache_data.get('guests', {}).get(str(vmid))
    if guest:
        guest['node'] = target
    nodes = cache_data.get('nodes', {})
    for name in (source, target):
        members = (nodes.get(name) or {}).get('guests')
        if isinstance(members, list):
            nodes[name]['guests'] = [v for v in members if str(v) != str(vmid)] + ([vmid] if name == target else [])


def observe_safety_alert(config: Dict[str, Any], failed: bool, reason: str) -> None:
    """Report this run's safety-check result as a condition alert.

    The 'failure' notification goes out once when checks start failing and
    not again until they have passed alert_resolve_collections runs in a row
    (fingerprint ``failure:safety_checks``). Notification only; the run's
    decision is unchanged.
    """
    if os.environ.get('PROXBALANCE_FORCE_DRY_RUN') == '1':
        return  # a /api/automigrate/test run must not notify or change alert state
    try:
        from notifications import notify_condition
        notify_condition(config, 'failure', 'safety_checks', failed, {'reason': reason},
                         label=f"Safety check failing: {reason}"[:200] if failed else None)
    except Exception as e:
        logger.error(f"Failed to record safety-check alert: {e}")


def send_notification(config: Dict[str, Any], event_type: str, data: Dict[str, Any]):
    """
    Send notification via configured providers.

    Delegates to the notifications module which supports Pushover, Email,
    Telegram, Discord, Slack, and generic webhooks. Also maintains backward
    compatibility with the legacy webhook_url-only config.

    Args:
        config: Full application configuration dictionary
        event_type: Type of event (start, complete, failure)
        data: Event data
    """
    if os.environ.get('PROXBALANCE_FORCE_DRY_RUN') == '1':
        return  # a /api/automigrate/test run must not notify anyone
    try:
        from notifications import NotificationManager
        manager = NotificationManager(config)
        manager.notify(event_type, data)
    except Exception as e:
        logger.error(f"Failed to send notification: {e}")


def _hold_for_approval(
    filtered: List[Dict[str, Any]],
    maintenance_nodes: List[str],
    config: Dict[str, Any],
    cache_data: Dict[str, Any],
    approved_moves: Dict[int, str],
    queued_this_run: set,
    slots_left: int,
    approval_ttl: int,
    dry_run: bool,
    create_decision: Any,
    last_run_summary: Dict[str, Any],
) -> List[Dict[str, Any]]:
    """Semi-automatic mode: queue the moves that need approval.

    *filtered* has already passed every automation rule. Evacuations, moves
    off a node over its critical limits and approved moves are returned to run
    as usual; the others are queued for approval, at most as many as this run
    still had slots for (the moves it would have executed). The rest are
    recorded as lower priority, as automatic mode does. Each guest gets one
    decision per run. A dry run records 'queued' decisions but never writes
    the queue.

    Returns:
        The recommendations that may run now, in their original order.
    """
    runnable, held = split_for_approval(filtered, maintenance_nodes, config, cache_data, approved_moves)
    for idx, r in enumerate(held, start=1):
        vmid = r['vmid']
        if vmid in queued_this_run:
            continue
        queued_this_run.add(vmid)
        guest = cache_data.get('guests', {}).get(str(vmid), {})
        source = r.get('source_node', r.get('current_node'))
        queued_count = sum(1 for d in last_run_summary['decisions'] if d.get('action') == 'queued')
        if queued_count >= slots_left:
            decision = create_decision(vmid, guest, source, r['target_node'], 'skipped',
                                       f"Ranked {idx} of {len(held)}; no free slot this run", r)
            decision['priority_rank'] = idx
            decision['total_candidates'] = len(held)
            last_run_summary['decisions'].append(decision)
            continue

        queue_status = 'new'
        if not dry_run:
            try:
                queue_status = migration_db.queue_for_approval({
                    'vmid': vmid,
                    'name': guest.get('name', r.get('name', f'VM-{vmid}')),
                    'type': guest.get('type', r.get('type')),
                    'source_node': source,
                    'target_node': r['target_node'],
                    'reason': r.get('reason'),
                    'confidence': r.get('confidence_score'),
                    'score_improvement': r.get('score_improvement'),
                    'distribution_balancing': r.get('distribution_balancing', False),
                }, approval_ttl)
            except Exception as e:
                logger.error(f"Could not queue VM {vmid} for approval: {e}")
                queue_status = 'error'

        if queue_status == 'dismissed':
            last_run_summary['decisions'].append(create_decision(
                vmid, guest, source, r['target_node'], 'filtered', "Dismissed from the approval queue", r))
            continue

        decision = create_decision(vmid, guest, source, r['target_node'], 'queued', r.get('reason', ''), r)
        decision['distribution_balancing'] = r.get('distribution_balancing', False)
        if queue_status == 'error':
            decision['error'] = 'Could not write the approval queue'
        last_run_summary['decisions'].append(decision)
        logger.info(f"Queued {vmid} ({decision['name']}) {source} -> {r['target_node']} for approval")

        if queue_status == 'new' and not dry_run:
            # Once per guest and target: a re-queued move doesn't notify again.
            send_notification(config, 'queued', {
                'vmid': vmid,
                'name': decision['name'],
                'type': decision.get('type'),
                'source_node': source,
                'target_node': r['target_node'],
                'reason': r.get('reason', ''),
            })
    return runnable


def main():
    """Main automation logic."""
    activity_log = []  # Initialize activity log at function level
    run_start_time = time_module.time()  # Track run duration

    # Initialize last_run summary object
    last_run_summary = {
        'timestamp': datetime.now(timezone.utc).isoformat(),
        'status': 'running',  # Will be updated at the end
        'migrations_executed': 0,
        'migrations_successful': 0,
        'duration_seconds': 0,
        'mode': 'unknown',
        'decisions': [],
        'safety_checks': {
            'migration_window': 'Unknown',
            'cluster_health': 'Unknown',
            'running_migrations': 0
        }
    }

    with AutomigrateLock():
      try:
        logger.info("Starting automated migration check")

        # Initialize SQLite database
        init_db()

        # Update last_run immediately at start of check (so UI knows we're running)
        try:
            history = load_history()
            history.setdefault('state', {})['last_run'] = last_run_summary
            save_history(history)
        except Exception as e:
            logger.error(f"Failed to update last_run at start: {e}")

        # 1. Load configuration
        config = load_config()
        auto_config = config.get('automated_migrations', {})

        # 2. Check if enabled
        if not auto_config.get('enabled', False):
            logger.info("Automated migrations disabled in config")
            last_run_summary['status'] = 'disabled'
            last_run_summary['mode'] = 'disabled'
            return 0

        # 3. Check migration window
        in_window, window_msg = is_in_migration_window(config)
        last_run_summary['safety_checks']['migration_window'] = window_msg
        if not in_window:
            logger.info(f"Not in migration window: {window_msg}")
            last_run_summary['status'] = 'skipped'
            return 0

        # 4. Check blackout window
        in_blackout, blackout_msg = is_in_blackout_window(config)
        if in_blackout:
            logger.info(f"In blackout window: {blackout_msg}")
            last_run_summary['status'] = 'skipped'
            last_run_summary['safety_checks']['migration_window'] = blackout_msg
            return 0

        # 5. Safety checks
        cache_data = read_cache()
        # Guests, tags and load may all have changed since: don't move on old data.
        stale = data_age_problem(cache_data, config, min_age_s=30 * 60)
        if stale:
            stale = f"{stale}; no moves until a collection succeeds"
            logger.warning(stale)
            observe_safety_alert(config, True, stale)
            last_run_summary['safety_checks']['cluster_health'] = stale
            last_run_summary['status'] = 'skipped'
            return 0
        safe, safety_msg = perform_safety_checks(config, cache_data)
        last_run_summary['safety_checks']['cluster_health'] = safety_msg
        if not safe:
            if safety_msg.startswith("Cluster status unknown"):
                logger.info(f"Skipping run: {safety_msg}")
                last_run_summary['status'] = 'skipped'
                return 0
            logger.warning(f"Safety check failed: {safety_msg}")
            observe_safety_alert(config, True, safety_msg)
            last_run_summary['status'] = 'failed'
            return 1

        logger.info(f"Safety checks passed: {safety_msg}")
        observe_safety_alert(config, False, safety_msg)

        # 6. Setup migration parameters
        rules = auto_config.get('rules', {})
        maintenance_nodes = auto_config.get('maintenance_nodes', [])
        cooldown_minutes = rules.get('cooldown_minutes', 30)
        cooldown_reset_at = rules.get('cooldown_reset_at')  # Timestamp when cooldown was last reset via settings change
        max_migrations_per_run = rules.get('max_migrations_per_run', 3)
        max_concurrent = rules.get('max_concurrent_migrations', 3)
        grace_period_seconds = rules.get('grace_period_seconds', 30)  # Default 30 seconds between migrations
        # Most migrations one target node may receive in this run (0 = no limit).
        target_inflow_cap = get_target_inflow_cap(rules)
        target_inflow: Dict[str, int] = {}  # target node -> migrations sent there this run

        # Count currently running migrations across the entire cluster
        running_count = 0
        try:
            proxmox_host = pick_proxmox_host(config)
            proxmox_port = config.get('proxmox_port', 8006)
            token_id = config.get('proxmox_api_token_id', '')
            token_secret = config.get('proxmox_api_token_secret', '')
            verify_ssl = config.get('proxmox_verify_ssl', False)

            if token_id and token_secret:
                url = f"https://{proxmox_host}:{proxmox_port}/api2/json/cluster/tasks"
                headers = {'Authorization': f'PVEAPIToken={token_id}={token_secret}'}
                response = requests.get(url, headers=headers, verify=verify_ssl, timeout=10)

                if response.status_code == 200:
                    tasks_data = response.json().get('data', [])
                    # Count running migration tasks
                    for task in tasks_data:
                        if (task.get('type') in MIGRATION_TASK_TYPES and
                            task.get('pid') is not None):
                            running_count += 1
        except Exception as e:
            logger.warning(f"Could not check running migrations: {e}")

        logger.info(f"Currently {running_count} migrations running cluster-wide")
        last_run_summary['safety_checks']['running_migrations'] = running_count
        last_run_summary['safety_checks']['target_inflow_cap'] = target_inflow_cap

        # Calculate how many new migrations we can start
        available_slots = max(0, max_concurrent - running_count)
        max_new_migrations = min(max_migrations_per_run, available_slots)

        if available_slots == 0:
            logger.info(f"Maximum concurrent migrations ({max_concurrent}) already running, skipping this run")
            last_run_summary['status'] = 'skipped'
            return 0

        dry_run = auto_config.get('dry_run', True)
        # /api/automigrate/test sets this so a "test" run can never migrate for real.
        if os.environ.get('PROXBALANCE_FORCE_DRY_RUN') == '1':
            dry_run = True
        last_run_summary['mode'] = 'dry_run' if dry_run else 'live'

        # Semi-automatic mode (D5): evacuations, moves off a node over its
        # critical limits and approved moves run; the rest wait for approval.
        # Automatic mode skips every semi_auto branch below.
        semi_auto = get_mode(auto_config) == MODE_SEMI
        if semi_auto:
            last_run_summary['automation_mode'] = MODE_SEMI
            approval_ttl = get_approval_ttl_hours(auto_config)
            # Dry run never writes the queue or acts on approvals.
            approved_moves = {} if dry_run else migration_db.get_approved_moves()
            queued_this_run = set()   # vmids queued (or noted) in this run
            current_rec_vmids = None  # guests recommended at the start of the run
            logger.info(f"Semi-automatic mode: {len(approved_moves)} approved move(s) waiting")

        logger.info(f"Will attempt up to {max_new_migrations} migrations (dry_run={dry_run}, max_concurrent={max_concurrent}, available_slots={available_slots})")

        send_notification(config, 'start', {
            'migration_count': max_new_migrations,
            'dry_run': dry_run,
            'window': window_msg
        })

        success_count = 0
        migrations_attempted = 0
        batch_migrated_guests = {}  # Phase 2f: Track in-flight migrations for this batch
        # Guests this run already tried. Recommendations are regenerated after
        # every move, and a guest whose move failed is usually still
        # recommended, so without this a failure was retried until
        # max_migrations_per_run when abort_on_failure is off.
        tried_this_run = set()
        # Why guests were held back; reset per iteration below, but set here
        # so the observation-window summary on the first pass can be kept.
        filtered_reasons = []

        # Migrate one at a time, regenerating recommendations after each
        for _ in range(max_new_migrations):
            # Regenerate recommendations to reflect current cluster state
            logger.info(f"Regenerating recommendations (migration {migrations_attempted + 1}/{max_new_migrations})")
            rec_data = get_recommendations(config)
            if not rec_data.get('success', False):
                logger.error("Failed to get recommendations")
                break

            recommendations = rec_data.get('recommendations', [])
            if semi_auto and current_rec_vmids is None:
                current_rec_vmids = [r.get('vmid') for r in recommendations if r.get('vmid') is not None]
            recommendations = [r for r in recommendations if r.get('vmid') not in tried_this_run]
            if not recommendations:
                logger.info("No more recommendations available")
                im_cfg = rules.get('intelligent_migrations', {})
                if im_cfg.get('enabled', False) and migrations_attempted == 0:
                    record_run_without_candidates(im_cfg)
                break

            # --- Intelligent Migration: Persistence Filter (Phase 1) ---
            intelligent_config = rules.get('intelligent_migrations', {})
            intelligent_enabled = intelligent_config.get('enabled', False)
            resolved_features = _resolve_intelligence_level(intelligent_config)

            if intelligent_enabled and migrations_attempted == 0:
                # First iteration: update tracking with current recommendations
                tracking = load_tracking()
                # Bypass for maintenance evacuations and distribution balancing —
                # distribution balancing triggers on guest headcount, which is
                # structurally stable, so the observation window adds latency
                # without buying safety. Consistent with other intelligent gates
                # below (cycle, confidence, risk, trend, outcome, pattern) which
                # all bypass for is_distribution_balancing.
                bypass_recs = [r for r in recommendations
                               if r.get('source_node') in maintenance_nodes
                               or r.get('distribution_balancing', False)]
                non_maint_recs = [r for r in recommendations
                                  if r.get('source_node') not in maintenance_nodes
                                  and not r.get('distribution_balancing', False)]

                if non_maint_recs:
                    tracking, ready_recs, observing_recs = update_recommendation_tracking(
                        tracking, non_maint_recs, intelligent_config
                    )
                    # A forced dry-run (/api/automigrate/test) must not count as an
                    # observation, or repeated tests would make guests eligible sooner.
                    if os.environ.get('PROXBALANCE_FORCE_DRY_RUN') != '1':
                        save_tracking(tracking)

                    # Log observing items
                    obs_periods = intelligent_config.get('observation_periods') or 3
                    for obs_rec in observing_recs:
                        obs_key = make_tracking_key(obs_rec.get('vmid'), obs_rec.get('source_node'))
                        entry = tracking.get('tracked', {}).get(obs_key, {})
                        count = entry.get('consecutive_count', 1)
                        min_hours = intelligent_config.get('minimum_data_collection_hours') or 0
                        if min_hours > 0 and count >= obs_periods:
                            first_seen = _parse_iso_utc(entry.get('first_seen', ''))
                            hours_tracked = (datetime.now(timezone.utc) - first_seen).total_seconds() / 3600
                            obs_msg = f"observing {count}/{obs_periods}, waiting for {min_hours}h data (seen for {hours_tracked:.1f}h)"
                        else:
                            obs_msg = f"observing {count}/{obs_periods}"
                        logger.info(f"[Intelligent] VM {obs_rec.get('vmid')} ({obs_rec.get('name')}): {obs_msg}")

                    # Add observing decisions to last_run_summary
                    for obs_rec in observing_recs:
                        obs_key = make_tracking_key(obs_rec.get('vmid'), obs_rec.get('source_node'))
                        entry = tracking.get('tracked', {}).get(obs_key, {})
                        count = entry.get('consecutive_count', 1)
                        guest = cache_data.get('guests', {}).get(str(obs_rec.get('vmid')), {})
                        last_run_summary['decisions'].append({
                            'vmid': obs_rec.get('vmid'),
                            'name': obs_rec.get('name', guest.get('name', '')),
                            'type': guest.get('type', 'Unknown'),
                            'source_node': obs_rec.get('source_node'),
                            'target_node': obs_rec.get('target_node'),
                            'target_node_score': obs_rec.get('target_node_score'),
                            'action': 'observing',
                            'reason': f"Observing {count}/{obs_periods} consecutive runs",
                            'confidence_score': obs_rec.get('confidence_score'),
                            'tags': guest.get('tags', {}).get('all_tags', []),
                            'ha_managed': guest.get('ha_managed', False),
                        })

                    # Replace recommendations with only ready + bypass (maintenance + distribution) recs
                    recommendations = ready_recs + bypass_recs
                    if not recommendations:
                        logger.info("[Intelligent] No recommendations ready yet (all still observing)")
                        # Surface the gating reason so the UI doesn't claim
                        # the cluster is "balanced" when it actually has
                        # candidate migrations awaiting their observation
                        # window. Single summary line beats N per-VM lines.
                        obs_count = len(observing_recs)
                        if obs_count:
                            obs_periods = intelligent_config.get('observation_periods') or 3
                            min_hours = intelligent_config.get('minimum_data_collection_hours') or 0
                            detail = f"{obs_count} candidate{'s' if obs_count != 1 else ''} in observation window"
                            if min_hours > 0:
                                detail += f" (need {obs_periods} consecutive runs and {min_hours}h of data)"
                            else:
                                detail += f" (need {obs_periods} consecutive runs)"
                            filtered_reasons.append(detail)
                        break
                else:
                    # Only bypass (maintenance / distribution) recs this run:
                    # nothing was observed, so every tracked chain is broken.
                    record_run_without_candidates(intelligent_config)

            elif intelligent_enabled and migrations_attempted > 0:
                # Subsequent iterations: filter against saved tracking (read-only)
                tracking = load_tracking()
                tracked = tracking.get('tracked', {})
                filtered_by_tracking = []
                for r in recommendations:
                    # Bypass for maintenance evacuations and distribution balancing
                    if r.get('source_node') in maintenance_nodes or r.get('distribution_balancing', False):
                        filtered_by_tracking.append(r)
                        continue
                    key = make_tracking_key(r.get('vmid'), r.get('source_node'))
                    entry = tracked.get(key, {})
                    if entry.get('status') == 'ready':
                        filtered_by_tracking.append(r)
                recommendations = filtered_by_tracking

                if not recommendations:
                    logger.info("[Intelligent] No tracked recommendations ready after re-filter")
                    break

            # Helper function to create decision entry with full metadata + reasoning
            def create_decision(vmid, guest, source_node, target_node, action, reason, recommendation):
                decision = {
                    'vmid': vmid,
                    'name': guest.get('name', f'VM-{vmid}'),
                    'type': guest.get('type', 'Unknown'),
                    'source_node': source_node,
                    'target_node': target_node,
                    'target_node_score': recommendation.get('target_node_score'),
                    'action': action,
                    'reason': reason,
                    'confidence_score': recommendation.get('confidence_score'),
                    'tags': guest.get('tags', {}).get('all_tags', []),
                    'ha_managed': guest.get('ha_managed', False),
                    'has_bind_mount': guest.get('mount_points', {}).get('has_bind_mount', False),
                    'has_unshared_bind_mount': guest.get('mount_points', {}).get('has_unshared_bind_mount', False),
                    'has_passthrough': guest.get('local_disks', {}).get('has_passthrough', False),
                    'reasoning': {
                        'score_improvement': recommendation.get('score_improvement'),
                        'confidence_score': recommendation.get('confidence_score'),
                        'cost_benefit': recommendation.get('cost_benefit', {}).get('ratio') if recommendation.get('cost_benefit') else None,
                        'risk_score': recommendation.get('risk_score'),
                        'has_conflict': recommendation.get('has_conflict', False),
                    },
                }
                if recommendation.get('storage_warning'):
                    decision['storage_warning'] = recommendation['storage_warning']
                return decision

            # Re-filter recommendations with current cooldown/confidence/tag rules
            filtered = []
            filtered_reasons = []  # Track why VMs were filtered out
            # The guest ProxBalance itself runs in: moving it restarts this very
            # process mid-run (a container) and loses the run's records.
            try:
                from proxbalance.rolling_update import find_self_guest
                self_vmid = find_self_guest(cache_data.get('guests', {}), config)
            except Exception:
                self_vmid = None
            for r in recommendations:
                vmid = r.get('vmid')
                source_node = r.get('source_node')
                target_node = r.get('target_node')
                is_maintenance_evac = source_node in maintenance_nodes

                # Get guest info
                guest = cache_data.get('guests', {}).get(str(vmid))
                if not guest:
                    continue

                vm_name = guest.get('name', f'VM-{vmid}')

                if self_vmid is not None and str(vmid) == str(self_vmid) and not is_maintenance_evac:
                    reason = "ProxBalance runs in this guest; it does not move itself"
                    filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                    last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', reason, r))
                    continue

                # Proxmox HA rules (always active, maintenance evacuations included)
                ha_ok, ha_msg = check_ha_rules_for_move(vmid, target_node, cache_data)
                if not ha_ok:
                    filtered_reasons.append(f"{vm_name} ({vmid}): {ha_msg}")
                    last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', ha_msg, r))
                    continue

                # Target storage: skip a move whose disks can't fit on the target's
                # local storage (counting moves already made this run); flag 90%+.
                # Applies to every move, maintenance evacuations included.
                storage_ok, storage_msg, storage_warning = check_target_storage_for_move(
                    guest, target_node, cache_data, batch_migrated_guests.get(target_node, [])
                )
                if storage_warning:
                    r['storage_warning'] = storage_warning
                else:
                    r.pop('storage_warning', None)
                if not storage_ok:
                    logger.info(f"Skipping VM {vmid}: {storage_msg}")
                    filtered_reasons.append(f"{vm_name} ({vmid}): {storage_msg}")
                    decision = create_decision(vmid, guest, source_node, target_node, 'skipped', storage_msg, r)
                    decision['skip_code'] = TARGET_STORAGE_SKIP_CODE
                    last_run_summary['decisions'].append(decision)
                    continue

                # Live migration limits: a running VM can't go to an older QEMU
                # or, with CPU type host, to a different CPU (see live_move).
                live_problem = move_problem(guest, cache_data.get('nodes', {}).get(source_node),
                                                 cache_data.get('nodes', {}).get(target_node))
                if live_problem:
                    reason = f"Can't move to {target_node}: {live_problem}"
                    logger.info(f"Skipping VM {vmid}: {reason}")
                    filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                    last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'skipped', reason, r))
                    continue

                # Check cooldown
                if not is_maintenance_evac and is_vm_in_cooldown(vmid, cooldown_minutes, cooldown_reset_at):
                    reason = "In cooldown period"
                    filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                    last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', reason, r))
                    continue

                # Failed moves back off, and a move that keeps failing is parked
                if not is_maintenance_evac:
                    blocked = failed_move_block(vmid, target_node)
                    if blocked:
                        filtered_reasons.append(f"{vm_name} ({vmid}): {blocked}")
                        last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', blocked, r))
                        continue

                is_distribution_balancing = r.get('distribution_balancing', False)

                # Cycle detection (catches both A->B->A rollbacks and A->B->C->A cycles)
                cycle_detection_enabled = resolved_features['cycle_detection']
                cycle_window = intelligent_config.get('cycle_window_hours') or 72
                # Guest-count moves are always checked: they restart containers for
                # no load benefit, so sending one back is never worth it.
                if is_distribution_balancing and not is_maintenance_evac and recently_left(vmid, target_node):
                    reason = f"Left {target_node} in the last {RETURN_WINDOW_DAYS} days"
                    filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                    last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', reason, r))
                    continue
                if not is_maintenance_evac and cycle_detection_enabled:
                    is_cycle, cycle_msg = is_cycle_migration(vmid, target_node, cycle_window)
                    if is_cycle:
                        reason = cycle_msg
                        filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                        last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', reason, r))
                        continue

                # Check confidence threshold (bypass for distribution balancing and maintenance evacuations)
                confidence = r.get('confidence_score', 0)
                min_confidence = rules.get('min_confidence_score', 75)
                # Going back to a node it left in the last two weeks needs more
                # confidence: such returns were 20% of moves and mostly pointless
                # restarts once the cycle window had passed.
                if not is_maintenance_evac and recently_left(vmid, target_node):
                    min_confidence = min(99, min_confidence + RETURN_EXTRA_CONFIDENCE)
                if not is_maintenance_evac and not is_distribution_balancing and confidence < min_confidence:
                    reason = (f"Confidence {confidence}% below the {min_confidence}% needed to move it back to {target_node}, which it left recently"
                              if min_confidence != rules.get('min_confidence_score', 75)
                              else f"Confidence {confidence}% below minimum {min_confidence}%")
                    filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                    last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', reason, r))
                    continue

                # Phase 2a: Conflict detection (always active, no toggle needed)
                if not is_maintenance_evac and r.get('has_conflict', False):
                    conflict_target = r.get('conflict_target', 'unknown')
                    reason = f"Planned moves together would put {conflict_target} over its thresholds"
                    filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                    last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', reason, r))
                    continue

                # Risk-adjusted confidence
                risk_gating_enabled = resolved_features['risk_gating']
                if not is_maintenance_evac and not is_distribution_balancing and risk_gating_enabled:
                    risk_score = r.get('risk_score', 0)
                    risk_multiplier = intelligent_config.get('risk_confidence_multiplier') or 1.2
                    if risk_score > 50:
                        adjusted_min = min(100, min_confidence * risk_multiplier)
                        if confidence < adjusted_min:
                            reason = f"Risk {risk_score}: needs {adjusted_min:.0f}% confidence, has {confidence}%"
                            filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                            last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', reason, r))
                            continue

                # Trend-aware filtering
                trend_awareness_enabled = resolved_features['trend_awareness']
                if not is_maintenance_evac and not is_distribution_balancing and trend_awareness_enabled:
                    score_details = r.get('score_details', {})
                    source_metrics = score_details.get('source', {}).get('metrics', {})
                    src_cpu_trend = source_metrics.get('cpu_trend', 'stable')
                    src_mem_trend = source_metrics.get('mem_trend', 'stable')
                    if src_cpu_trend == 'falling' and src_mem_trend != 'rising':
                        reason = f"{source_node} CPU falling"
                        filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                        last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'deferred', reason, r))
                        continue

                # Outcome-based learning
                outcome_learning_enabled = resolved_features['outcome_learning']
                if not is_maintenance_evac and not is_distribution_balancing and outcome_learning_enabled:
                    pair_stats = get_node_pair_outcome_stats(source_node, target_node)
                    if pair_stats.get('has_data') and pair_stats.get('count', 0) >= 5:
                        neg_rate = pair_stats.get('negative_outcome_rate', 0)
                        if neg_rate > 0.5:
                            adjusted_min = min(100, min_confidence * 1.3)
                            if confidence < adjusted_min:
                                reason = f"Past {source_node} → {target_node} moves {neg_rate:.0%} negative: needs {adjusted_min:.0f}% confidence"
                                filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                                last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', reason, r))
                                continue

                # Workload pattern suppression
                pattern_suppression_enabled = resolved_features['pattern_suppression']
                if not is_maintenance_evac and not is_distribution_balancing and pattern_suppression_enabled:
                    in_peak, peak_msg = is_in_known_peak_period(source_node)
                    if in_peak:
                        filtered_reasons.append(f"{vm_name} ({vmid}): {peak_msg}")
                        last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'deferred', peak_msg, r))
                        continue

                # For maintenance evacuations, bypass tag checks
                if not is_maintenance_evac:
                    # Check tags
                    can_migrate, tag_reason = can_auto_migrate(guest, rules)
                    if not can_migrate:
                        filtered_reasons.append(f"{vm_name} ({vmid}): {tag_reason}")
                        last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', tag_reason, r))
                        continue

                    # Check exclude group affinity
                    ok, affinity_reason = check_exclude_group_affinity(
                        guest, r['target_node'], cache_data, rules
                    )
                    if not ok:
                        filtered_reasons.append(f"{vm_name} ({vmid}): {affinity_reason}")
                        last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', affinity_reason, r))
                        continue

                    # Cost-benefit ratio check
                    cost_benefit_enabled = resolved_features['cost_benefit']
                    min_cb_ratio = intelligent_config.get('min_cost_benefit_ratio') or 1.0
                    if cost_benefit_enabled:
                        cb = r.get('cost_benefit', {})
                        cb_ratio = cb.get('ratio', float('inf'))
                        if cb_ratio < min_cb_ratio:
                            reason = f"Cost-benefit {cb_ratio:.1f}, needs {min_cb_ratio:.1f}"
                            filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                            last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', reason, r))
                            continue

                    # Per-guest migration success rate
                    guest_success_enabled = resolved_features['guest_success_tracking']
                    if guest_success_enabled:
                        try:
                            from proxbalance.outcomes import get_migration_outcomes
                            outcomes = get_migration_outcomes()
                            guest_outcomes = [o for o in outcomes if str(o.get('vmid')) == str(vmid) and o.get('status') == 'completed']
                            if len(guest_outcomes) >= 2:
                                positive = sum(1 for o in guest_outcomes
                                             if o.get('actual_improvement', {}).get('source_cpu_delta', 0) > 0)
                                success_rate = positive / len(guest_outcomes)
                                if success_rate < 0.3:
                                    reason = f"Earlier moves of this guest: {positive} of {len(guest_outcomes)} positive"
                                    filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                                    last_run_summary['decisions'].append(create_decision(vmid, guest, source_node, target_node, 'filtered', reason, r))
                                    continue
                        except Exception as e:
                            logger.debug(f"Guest success rate check failed: {e}")

                # Target inflow cap: don't flood one node within a single run.
                # Applies to every move, maintenance evacuations included.
                if is_target_capped(target_node, target_inflow, target_inflow_cap):
                    reason = inflow_cap_reason(target_node, target_inflow.get(target_node, 0), target_inflow_cap)
                    logger.info(f"Skipping VM {vmid}: {reason}")
                    filtered_reasons.append(f"{vm_name} ({vmid}): {reason}")
                    decision = create_decision(vmid, guest, source_node, target_node, 'skipped', reason, r)
                    decision['skip_code'] = TARGET_INFLOW_SKIP_CODE
                    last_run_summary['decisions'].append(decision)
                    continue

                filtered.append(r)

            # Derive activity_log entries from decisions (all filtered/deferred/skipped/observing)
            for d in last_run_summary['decisions']:
                if d.get('action') in ('filtered', 'deferred', 'skipped', 'observing'):
                    # Avoid duplicates from previous iterations
                    if not any(a.get('vmid') == d.get('vmid') and a.get('reason') == d.get('reason') for a in activity_log):
                        activity_log.append({
                            'timestamp': datetime.now(timezone.utc).isoformat(),
                            'vmid': d.get('vmid'),
                            'name': d.get('name', f"VM-{d.get('vmid')}"),
                            'action': d.get('action', 'filtered'),
                            'reason': d.get('reason', 'Filtered')
                        })

            # Always save filter state so the UI can see decisions and activity log
            try:
                history = load_history()
                run_state = history.setdefault('state', {})
                run_state['last_filter_reasons'] = filtered_reasons
                run_state['activity_log'] = activity_log[-50:]
                run_state['last_run'] = last_run_summary
                save_history(history)
            except Exception as e:
                logger.error(f"Failed to save filter state: {e}")

            if not filtered:
                logger.info("No recommendations passed filters")

                # Log all original recommendations as "skipped" or "filtered" for visibility
                for r in recommendations:
                    guest = cache_data.get('guests', {}).get(str(r.get('vmid')), {})
                    # Check if this was already logged as filtered
                    already_logged = any(d.get('vmid') == r.get('vmid') for d in last_run_summary['decisions'])
                    if not already_logged:
                        last_run_summary['decisions'].append(create_decision(
                            r['vmid'],
                            guest,
                            r.get('source_node', r.get('current_node')),
                            r['target_node'],
                            'skipped',
                            "Not selected (all recommendations filtered)",
                            r
                        ))

                # Re-save with the additional "not selected" decisions
                try:
                    history = load_history()
                    history.setdefault('state', {})['last_run'] = last_run_summary
                    save_history(history)
                except Exception as e:
                    logger.error(f"Failed to save decisions: {e}")

                break

            if semi_auto:
                filtered = _hold_for_approval(
                    filtered, maintenance_nodes, config, cache_data, approved_moves,
                    queued_this_run, max_new_migrations - migrations_attempted,
                    approval_ttl, dry_run, create_decision, last_run_summary,
                )
                if not filtered:
                    logger.info("Semi-automatic: every remaining move waits for approval")
                    try:
                        history = load_history()
                        history.setdefault('state', {})['last_run'] = last_run_summary
                        save_history(history)
                    except Exception as e:
                        logger.error(f"Failed to save decisions: {e}")
                    break

            # Pick the best recommendation
            rec = filtered[0]
            vmid = rec['vmid']
            target = rec['target_node']
            source = rec.get('source_node', rec.get('current_node'))  # Support both field names
            guest_type = rec.get('type', 'VM')  # Default to VM if type not specified

            # One attempt per guest and run, also when a check below refuses it:
            # otherwise it stays the top suggestion and uses up the whole run.
            tried_this_run.add(vmid)

            # Check if target node is safe (allows evacuation from overloaded source nodes)
            target_safe, target_msg = check_target_node_safety(target, config, cache_data)
            if not target_safe:
                logger.info(f"Skipping migration of VM {vmid} to {target}: {target_msg}")
                guest = cache_data.get('guests', {}).get(str(vmid), {})
                activity_log.append({
                    'timestamp': datetime.now(timezone.utc).isoformat(),
                    'vmid': vmid,
                    'name': guest.get('name', f'VM-{vmid}'),
                    'action': 'skipped',
                    'reason': target_msg
                })
                # Add to decisions for last_run summary
                last_run_summary['decisions'].append({
                    'vmid': vmid,
                    'name': guest.get('name', f'VM-{vmid}'),
                    'source_node': source,
                    'target_node': target,
                    'target_node_score': rec.get('target_node_score'),
                    'action': 'skipped',
                    'reason': target_msg,
                    'confidence_score': rec.get('confidence_score')
                })
                continue

            # Check if this VM already has a migration in progress
            if is_migration_in_progress(vmid, source, config):
                logger.info(f"VM {vmid} already has a migration in progress, skipping")
                guest = cache_data.get('guests', {}).get(str(vmid), {})
                activity_log.append({
                    'timestamp': datetime.now(timezone.utc).isoformat(),
                    'vmid': vmid,
                    'name': guest.get('name', f'VM-{vmid}'),
                    'action': 'skipped',
                    'reason': 'Migration already in progress'
                })
                # Add to decisions for last_run summary
                last_run_summary['decisions'].append({
                    'vmid': vmid,
                    'name': guest.get('name', f'VM-{vmid}'),
                    'source_node': source,
                    'target_node': target,
                    'target_node_score': rec.get('target_node_score'),
                    'action': 'skipped',
                    'reason': 'Migration already in progress',
                    'confidence_score': rec.get('confidence_score')
                })
                continue

            # Verify guest is actually on the expected source node (prevents stale-cache failures)
            safety = config.get('automated_migrations', {}).get('safety_checks', {})
            if not dry_run and safety.get('verify_before_migrate', True):
                verified, verify_msg = verify_guest_on_node(vmid, source, config)
                if not verified:
                    logger.warning(f"Skipping VM {vmid}: {verify_msg}")
                    guest = cache_data.get('guests', {}).get(str(vmid), {})
                    activity_log.append({
                        'timestamp': datetime.now(timezone.utc).isoformat(),
                        'vmid': vmid,
                        'name': guest.get('name', f'VM-{vmid}'),
                        'action': 'skipped',
                        'reason': verify_msg
                    })
                    last_run_summary['decisions'].append({
                        'vmid': vmid,
                        'name': guest.get('name', f'VM-{vmid}'),
                        'source_node': source,
                        'target_node': target,
                        'target_node_score': rec.get('target_node_score'),
                        'action': 'skipped',
                        'reason': verify_msg,
                        'confidence_score': rec.get('confidence_score')
                    })
                    continue

            # Re-check Proxmox HA rules live: rules or peer placement may have
            # changed since the last collection.
            if not dry_run:
                ha_ok, ha_msg = check_ha_rules_for_move(vmid, target, cache_data, config, live=True)
                if not ha_ok:
                    logger.warning(f"Skipping VM {vmid}: {ha_msg}")
                    guest = cache_data.get('guests', {}).get(str(vmid), {})
                    activity_log.append({
                        'timestamp': datetime.now(timezone.utc).isoformat(),
                        'vmid': vmid,
                        'name': guest.get('name', f'VM-{vmid}'),
                        'action': 'skipped',
                        'reason': ha_msg
                    })
                    last_run_summary['decisions'].append({
                        'vmid': vmid,
                        'name': guest.get('name', f'VM-{vmid}'),
                        'source_node': source,
                        'target_node': target,
                        'target_node_score': rec.get('target_node_score'),
                        'action': 'skipped',
                        'reason': ha_msg,
                        'confidence_score': rec.get('confidence_score')
                    })
                    continue
                if ha_msg.startswith("HA rules:"):
                    logger.info(f"VM {vmid} -> {target}: {ha_msg}")

            target_score = rec.get('target_node_score', 'N/A')
            logger.info(f"Migrating {guest_type} {vmid} ({rec['name']}) from {source} to {target} (score: {target_score}) - {rec['reason']}")

            # Populate ALL decisions BEFORE migration starts so UI can see them immediately
            # 1. Add the decision for the migration we're about to execute (with 'pending' status)
            guest_info = cache_data.get('guests', {}).get(str(vmid), {})
            pending_decision = {
                'vmid': vmid,
                'name': rec['name'],
                'type': guest_info.get('type', 'Unknown'),
                'source_node': rec.get('source_node') or rec.get('current_node'),
                'target_node': target,
                'target_node_score': rec.get('target_node_score'),
                'action': 'pending',  # Will be updated to executed/failed after migration
                'reason': rec['reason'],
                'confidence_score': rec['confidence_score'],
                'status': 'pending',
                'priority_rank': 1,  # This is the highest priority recommendation
                'total_candidates': len(filtered),
                'selected_reason': f'Selected (#1 of {len(filtered)})',
                'tags': guest_info.get('tags', {}).get('all_tags', []),
                'ha_managed': guest_info.get('ha_managed', False),
                'has_bind_mount': guest_info.get('mount_points', {}).get('has_bind_mount', False),
                'has_unshared_bind_mount': guest_info.get('mount_points', {}).get('has_unshared_bind_mount', False),
                'has_passthrough': guest_info.get('local_disks', {}).get('has_passthrough', False),
                'distribution_balancing': rec.get('distribution_balancing', False)
            }
            if rec.get('storage_warning'):
                pending_decision['storage_warning'] = rec['storage_warning']
                logger.warning(f"VM {vmid} -> {target}: {rec['storage_warning']}")
            if semi_auto:
                pending_decision['auto_run'] = rec.get('_auto_run')
                pending_decision['auto_run_detail'] = rec.get('_auto_run_detail')
            last_run_summary['decisions'].append(pending_decision)

            # 2. Add all remaining recommendations as "skipped" (lower priority)
            for idx, r in enumerate(filtered, start=1):
                if r['vmid'] != vmid:  # Skip the one we're executing
                    guest = cache_data.get('guests', {}).get(str(r['vmid']), {})
                    decision = create_decision(
                        r['vmid'],
                        guest,
                        r.get('source_node', r.get('current_node')),
                        r['target_node'],
                        'skipped',
                        f"Ranked {idx} of {len(filtered)}; no free slot this run",
                        r
                    )
                    decision['priority_rank'] = idx
                    decision['total_candidates'] = len(filtered)
                    decision['distribution_balancing'] = r.get('distribution_balancing', False)
                    last_run_summary['decisions'].append(decision)

            # 3. Save decisions BEFORE migration starts so UI can see them immediately
            try:
                history = load_history()
                history.setdefault('state', {})['last_run'] = last_run_summary
                save_history(history)
                logger.info(f"Saved {len(last_run_summary['decisions'])} decisions before migration starts")
            except Exception as e:
                logger.error(f"Failed to save decisions before migration: {e}")

            # Snapshot node metrics first so the outcome tracker can compare
            # before/after (it captures the 5 min / 1 h / 24 h side later).
            pre_snapshot = None
            if not dry_run:
                try:
                    pre_snapshot = capture_pre_migration_snapshot(vmid, source, target)
                except Exception as e:
                    logger.warning(f"Could not capture pre-migration snapshot for {vmid}: {e}")

            result = execute_migration(vmid, target, source, guest_type, config, dry_run=dry_run)
            if result.get('success') and not dry_run:
                # The snapshot is from before the move; the rule checks for
                # the next guest must see this one on its new node.
                _note_move_in_cache(cache_data, vmid, source, target)

            if not dry_run and result.get('success') and pre_snapshot:
                try:
                    record_migration_outcome(
                        vmid, source, target, guest_type, pre_snapshot,
                        # Points of source CPU the guest's load can free: the same
                        # unit the 24 h verdict measures (score points were not).
                        predicted_improvement=pre_snapshot.get('expected_cpu_relief'),
                        trend_evidence=rec.get('trend_evidence'),
                    )
                except Exception as e:
                    logger.warning(f"Could not record migration outcome for {vmid}: {e}")

            # Track decision outcome
            migrations_attempted += 1
            last_run_summary['migrations_executed'] = migrations_attempted

            # Determine status based on result
            if result.get('success'):
                status = result.get('status', 'completed')  # Use task status if available
            else:
                status = 'failed'

            # Record migration with task_id if available
            migration_record = {
                'id': str(uuid.uuid4()),
                'timestamp': datetime.now(timezone.utc).isoformat(),
                'vmid': vmid,
                'name': rec['name'],
                'source_node': rec.get('source_node') or rec.get('current_node'),
                'target_node': target,
                'target_node_score': rec.get('target_node_score'),  # Include node score
                'suitability_rating': rec.get('suitability_rating'),
                'source_suitability_rating': rec.get('source_suitability_rating'),
                'reason': rec['reason'],
                'confidence_score': rec['confidence_score'],
                'status': status,
                'duration_seconds': result.get('duration', 0),
                'initiated_by': 'automated',
                'dry_run': dry_run,
                'window_name': window_msg,
                'reasoning': {
                    'score_improvement': rec.get('score_improvement'),
                    'confidence_score': rec.get('confidence_score'),
                    'cost_benefit': rec.get('cost_benefit', {}).get('ratio') if rec.get('cost_benefit') else None,
                    'risk_score': rec.get('risk_score'),
                    'has_conflict': rec.get('has_conflict', False),
                },
            }

            # Add task_id if present
            if result.get('task_id'):
                migration_record['task_id'] = result['task_id']

            # Add error message if present
            if result.get('error'):
                migration_record['error'] = result['error']

            record_migration(migration_record)

            if semi_auto and not dry_run:
                # The move ran (or failed): its approval is used up.
                try:
                    migration_db.remove_from_queue(vmid)
                except Exception as e:
                    logger.warning(f"Could not remove VM {vmid} from the approval queue: {e}")
                approved_moves.pop(vmid, None)

            # UPDATE the pending decision with execution results
            # Find the pending decision we added before migration started
            for decision in last_run_summary['decisions']:
                if decision['vmid'] == vmid and decision.get('action') == 'pending':
                    # Update the pending decision with results
                    decision['action'] = 'executed' if result.get('success') else 'failed'
                    decision['status'] = status
                    if result.get('error'):
                        decision['error'] = result['error']
                    logger.info(f"Updated decision for VM {vmid} from 'pending' to '{decision['action']}'")
                    break

            # Send per-migration action notification
            action_data = {
                'vmid': vmid,
                'name': rec['name'],
                'type': guest_type,
                'source_node': source,
                'target_node': target,
                'reason': rec['reason'],
                'dry_run': dry_run,
            }
            if result.get('success'):
                action_data['status'] = 'success'
                action_data['duration'] = result.get('duration', 0)
            else:
                action_data['status'] = 'failed'
                action_data['error'] = result.get('error', 'Unknown error')
            send_notification(config, 'action', action_data)

            if result.get('success'):
                success_count += 1
                last_run_summary['migrations_successful'] = success_count

                target_inflow[target] = target_inflow.get(target, 0) + 1

                # Phase 2f: Track in-flight migration for batch awareness
                guest_for_tracking = cache_data.get('guests', {}).get(str(vmid), {})
                if target not in batch_migrated_guests:
                    batch_migrated_guests[target] = []
                batch_migrated_guests[target].append(guest_for_tracking)

                # Affinity companion migrations: if this VM has affinity groups,
                # migrate companions to the same target node
                try:
                    guest_info = cache_data.get('guests', {}).get(str(vmid), {})
                    companions = get_affinity_companions(guest_info, target, cache_data, rules)
                    if companions:
                        logger.info(f"Affinity rules: {len(companions)} companion(s) need to follow VM {vmid} to {target}")
                        for companion in companions:
                            comp_vmid = companion['vmid']
                            comp_source = companion['node']
                            comp_type = companion['type']
                            comp_name = companion['name']
                            ag = companion['affinity_group']

                            logger.info(f"Migrating affinity companion {comp_type} {comp_vmid} ({comp_name}) "
                                       f"from {comp_source} to {target} (group: {ag})")

                            leader_label = guest_type if guest_type in ("VM", "CT") else "guest"
                            comp_reason = f"Stays with {rec.get('name') or vmid} ({leader_label} {vmid}) in affinity group {ag}"
                            # Add companion decision
                            comp_decision = {
                                'vmid': comp_vmid,
                                'name': comp_name,
                                'type': comp_type,
                                'source_node': comp_source,
                                'target_node': target,
                                'action': 'pending',
                                'reason': comp_reason,
                                'affinity_group': ag,
                                'affinity_leader_vmid': vmid
                            }
                            comp_guest = cache_data.get('guests', {}).get(str(comp_vmid), {})
                            comp_ok, comp_storage_msg, comp_storage_warning = check_target_storage_for_move(
                                comp_guest, target, cache_data, batch_migrated_guests.get(target, [])
                            )
                            if not comp_ok:
                                logger.info(f"Skipping affinity companion {comp_vmid}: {comp_storage_msg}")
                                comp_decision.update({'action': 'skipped', 'reason': comp_storage_msg,
                                                      'skip_code': TARGET_STORAGE_SKIP_CODE})
                                last_run_summary['decisions'].append(comp_decision)
                                continue
                            comp_live = move_problem(comp_guest, cache_data.get('nodes', {}).get(comp_source),
                                                          cache_data.get('nodes', {}).get(target))
                            if comp_live:
                                logger.info(f"Skipping affinity companion {comp_vmid}: {comp_live}")
                                comp_decision.update({'action': 'skipped', 'reason': f"Can't move to {target}: {comp_live}"})
                                last_run_summary['decisions'].append(comp_decision)
                                continue
                            if comp_storage_warning:
                                comp_decision['storage_warning'] = comp_storage_warning
                            last_run_summary['decisions'].append(comp_decision)

                            comp_pre = None
                            if not dry_run:
                                try:
                                    comp_pre = capture_pre_migration_snapshot(comp_vmid, comp_source, target)
                                except Exception as e:
                                    logger.warning(f"Could not capture pre-migration snapshot for {comp_vmid}: {e}")

                            comp_result = execute_migration(comp_vmid, target, comp_source, comp_type, config, dry_run=dry_run)

                            if not dry_run and comp_result.get('success') and comp_pre:
                                try:
                                    record_migration_outcome(comp_vmid, comp_source, target, comp_type, comp_pre)
                                except Exception as e:
                                    logger.warning(f"Could not record migration outcome for {comp_vmid}: {e}")

                            migrations_attempted += 1
                            last_run_summary['migrations_executed'] = migrations_attempted

                            # Send per-migration action notification for companion
                            comp_action_data = {
                                'vmid': comp_vmid,
                                'name': comp_name,
                                'type': comp_type,
                                'source_node': comp_source,
                                'target_node': target,
                                'reason': comp_reason,
                                'dry_run': dry_run,
                            }
                            if comp_result.get('success'):
                                comp_action_data['status'] = 'success'
                                comp_action_data['duration'] = comp_result.get('duration', 0)
                            else:
                                comp_action_data['status'] = 'failed'
                                comp_action_data['error'] = comp_result.get('error', 'Unknown error')
                            send_notification(config, 'action', comp_action_data)

                            if comp_result.get('success'):
                                comp_status = comp_result.get('status', 'completed')
                                comp_decision['action'] = 'executed'
                                comp_decision['status'] = comp_status
                                # Companions land on the same node, so they use up its inflow
                                # allowance too (they are never held back by it).
                                target_inflow[target] = target_inflow.get(target, 0) + 1
                                batch_migrated_guests.setdefault(target, []).append(comp_guest)
                                success_count += 1
                                last_run_summary['migrations_successful'] = success_count
                                logger.info(f"Affinity companion {comp_vmid} migrated successfully")

                                # Record companion migration
                                record_migration({
                                    'id': str(uuid.uuid4()),
                                    'timestamp': datetime.now(timezone.utc).isoformat(),
                                    'vmid': comp_vmid,
                                    'name': comp_name,
                                    'source_node': comp_source,
                                    'target_node': target,
                                    'reason': comp_reason,
                                    'status': comp_status,
                                    'duration_seconds': comp_result.get('duration', 0),
                                    'initiated_by': 'automated',
                                    'dry_run': dry_run,
                                    'affinity_group': ag,
                                    'affinity_leader_vmid': vmid
                                })
                            else:
                                comp_decision['action'] = 'failed'
                                comp_decision['status'] = 'failed'
                                if comp_result.get('error'):
                                    comp_decision['error'] = comp_result['error']
                                logger.error(f"Affinity companion {comp_vmid} migration failed: {comp_result.get('error')}")

                                record_migration({
                                    'id': str(uuid.uuid4()),
                                    'timestamp': datetime.now(timezone.utc).isoformat(),
                                    'vmid': comp_vmid,
                                    'name': comp_name,
                                    'source_node': comp_source,
                                    'target_node': target,
                                    'reason': comp_reason,
                                    'status': 'failed',
                                    'error': comp_result.get('error'),
                                    'initiated_by': 'automated',
                                    'dry_run': dry_run,
                                    'affinity_group': ag,
                                    'affinity_leader_vmid': vmid
                                })

                            # Save decisions after each companion
                            try:
                                history = load_history()
                                history.setdefault('state', {})['last_run'] = last_run_summary
                                save_history(history)
                            except Exception as e:
                                logger.error(f"Failed to save companion decisions: {e}")

                except Exception as e:
                    logger.error(f"Error processing affinity companions for VM {vmid}: {e}")

                # Grace period: wait for cluster to settle before next migration
                # Skip grace period if this is the last migration or if it's a dry run
                if migrations_attempted < max_new_migrations and not dry_run and grace_period_seconds > 0:
                    logger.info(f"Grace period: waiting {grace_period_seconds}s for cluster to settle")
                    time_module.sleep(grace_period_seconds)
            else:
                if not dry_run and auto_config.get('safety_checks', {}).get('pause_on_failure', False):
                    pause_automation_after_failure(vmid, rec.get('name'), result.get('error'))
                    last_run_summary['paused_after_failure'] = True
                    break
                if auto_config.get('safety_checks', {}).get('abort_on_failure', True):
                    logger.error("Migration failed, aborting remaining migrations")
                    break

        if semi_auto and not dry_run:
            # Expire entries past their time, and those whose guest no longer
            # has a recommendation (when this run could read them).
            try:
                removed = migration_db.expire_approval_queue(current_rec_vmids)
                if removed:
                    logger.info(f"Approval queue: removed {removed} expired or no longer recommended move(s)")
            except Exception as e:
                logger.warning(f"Could not expire the approval queue: {e}")

        logger.info(f"Completed: {success_count}/{migrations_attempted} successful")

        # Determine final status
        if migrations_attempted == 0:
            last_run_summary['status'] = 'no_action'
        elif success_count == migrations_attempted:
            last_run_summary['status'] = 'success'
        elif success_count > 0:
            last_run_summary['status'] = 'partial'
        else:
            last_run_summary['status'] = 'failed'

        send_notification(config, 'complete', {
            'total': migrations_attempted,
            'successful': success_count,
            'failed': migrations_attempted - success_count,
            'dry_run': dry_run
        })

        # Update state with activity log (keep only last 50 entries)
        try:
            history = load_history()
            run_state = history.setdefault('state', {})
            run_state['activity_log'] = activity_log[-50:]
            # Also covers a run that stopped while candidates were still
            # observing, which leaves the loop before the filter state is saved.
            run_state['last_filter_reasons'] = filtered_reasons
            save_history(history)
        except Exception as e:
            logger.error(f"Failed to save activity log: {e}")

        return 0

      except Exception as e:
        logger.exception(f"Unexpected error in automigrate: {e}")
        last_run_summary['status'] = 'error'
        audit_log.record('automation.error', f"Automation run failed: {e}", source='automation',
                         subject='automation', details={'run_id': last_run_summary.get('run_id')})
        return 1

      finally:
        # Calculate total run duration
        last_run_summary['duration_seconds'] = int(time_module.time() - run_start_time)

        # Always save last_run summary (even if exited early)
        try:
            migration_db.set_automation_state('last_run', last_run_summary)
            migration_db.set_automation_state('activity_log', activity_log[-50:])

            # Archive completed run to run_history
            if last_run_summary.get('status') in ['success', 'partial', 'failed', 'no_action']:
                migration_db.archive_run(last_run_summary.copy())
                logger.info("Archived run to history")
        except Exception as e:
            logger.error(f"Failed to update last_run summary: {e}")

        # Clean up database connections
        try:
            db_close_all()
        except Exception:
            pass

        logger.info("Automated migration check complete")


if __name__ == '__main__':
    sys.exit(main())

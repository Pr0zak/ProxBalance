"""
ProxBalance Distribution Balancing

Provides guest count analysis and candidate selection for distributing
guests evenly across cluster nodes. Used by the recommendation engine
to suggest migrations that balance guest counts.
"""

import sys
from typing import Any, Collection, Dict, List, Optional


def calculate_node_guest_counts(nodes: Dict[str, Any], guests: Dict[str, Any]) -> Dict[str, int]:
    """
    Calculate the number of running guests on each node.

    Args:
        nodes: Dictionary of node data
        guests: Dictionary of guest data

    Returns:
        Dictionary mapping node names to running guest counts
    """
    guest_counts: Dict[str, int] = {}

    # Initialize all nodes with 0 counts
    for node_name in nodes.keys():
        guest_counts[node_name] = 0

    # Count running guests per node
    for guest_id, guest in guests.items():
        if guest.get('status') == 'running':
            node = guest.get('node')
            if node in guest_counts:
                guest_counts[node] += 1

    return guest_counts


# Smallest difference in guest counts worth a move. At 2, a move swaps which
# node has one more guest than the other, and the next change starts another.
MIN_GUEST_COUNT_GAP = 3
# Days a guest rests after any move before balancing may move it again, and
# days during which balancing won't send it back to a node it left.
REST_DAYS = 7
RETURN_DAYS = 14


def recent_move_limits(days_rest: int = REST_DAYS, days_return: int = RETURN_DAYS) -> Dict[str, Any]:
    """What recent moves rule out for balancing.

    Returns:
        ``{"resting": {vmid}, "left": {(vmid, node)}}`` with vmids as strings.
        Both empty when the history can't be read.
    """
    resting, left = set(), set()
    try:
        from datetime import datetime, timedelta, timezone
        from proxbalance.migration_db import get_recent_migrations
        cutoff = datetime.now(timezone.utc) - timedelta(days=days_rest)
        for row in get_recent_migrations(days=days_return, limit=5000):
            if row.get("dry_run") or row.get("status") not in ("success", "completed"):
                continue
            vmid = str(row.get("vmid"))
            left.add((vmid, row.get("source_node")))
            when = datetime.fromisoformat(str(row.get("timestamp")).replace("Z", "+00:00"))
            if when.tzinfo is None:
                when = when.replace(tzinfo=timezone.utc)
            if when >= cutoff:
                resting.add(vmid)
    except Exception as e:
        print(f"Warning: could not read recent moves for balancing: {e}", file=sys.stderr)
    return {"resting": resting, "left": left}


def find_distribution_candidates(
    nodes: Dict[str, Any],
    guests: Dict[str, Any],
    guest_count_threshold: int = MIN_GUEST_COUNT_GAP,
    max_cpu_cores: int = 2,
    max_memory_gb: int = 4,
    maintenance_nodes: Collection[str] = (),
    cpu_limit: float = 100.0,
    mem_limit: float = 95.0,
    recent_moves: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """
    Find small guests on the fullest nodes that could move to the emptiest ones.

    Nodes that are offline, in maintenance or without load history take no
    part, neither as source nor as target.

    Args:
        nodes: Dictionary of node data
        guests: Dictionary of guest data
        guest_count_threshold: Minimum difference in guest counts to trigger
            balancing; values under ``MIN_GUEST_COUNT_GAP`` count as that.
        max_cpu_cores: Maximum CPU cores for a guest to be considered (0 = no limit)
        max_memory_gb: Maximum memory in GB for a guest to be considered (0 = no limit)
        maintenance_nodes: Nodes in maintenance.
        cpu_limit: Skip targets at or over this CPU percentage.
        mem_limit: Skip targets that would end over this memory percentage.
        recent_moves: ``recent_move_limits()``.

    Returns:
        List of candidate dictionaries with guest and migration details
    """
    from proxbalance.scoring import recent_cpu

    usable = {name: n for name, n in nodes.items()
              if n.get("status", "online") == "online" and name not in maintenance_nodes
              and not n.get("history_unavailable")}
    guest_counts = calculate_node_guest_counts(usable, guests)
    if not guest_counts:
        return []

    max_count = max(guest_counts.values())
    min_count = min(guest_counts.values())
    if (max_count - min_count) < max(MIN_GUEST_COUNT_GAP, guest_count_threshold):
        return []

    overloaded_nodes = [node for node, count in guest_counts.items() if count == max_count]
    underloaded_nodes = [node for node, count in guest_counts.items() if count == min_count]
    resting = (recent_moves or {}).get("resting") or set()
    left = (recent_moves or {}).get("left") or set()

    candidates: List[Dict[str, Any]] = []
    for guest_id, guest in guests.items():
        if guest.get('status') != 'running':
            continue
        current_node = guest.get('node')
        if current_node not in overloaded_nodes:
            continue

        tags = guest.get('tags', {})
        if isinstance(tags, dict) and tags.get('has_ignore', False):
            continue
        if (guest.get('local_disks') or {}).get('is_pinned') or str(guest_id) in resting:
            continue

        # Try both field names for compatibility with different cache formats
        cpu_cores = guest.get('cpu_cores', guest.get('maxcpu', 0))
        memory_gb = guest.get('mem_max_gb', 0)
        if memory_gb == 0:
            memory_bytes = guest.get('maxmem', 0)
            memory_gb = memory_bytes / (1024**3) if memory_bytes > 0 else 0

        # Apply size filters (0 means no limit)
        if max_cpu_cores > 0 and cpu_cores > max_cpu_cores:
            continue
        if max_memory_gb > 0 and memory_gb > max_memory_gb:
            continue

        for target_node in underloaded_nodes:
            if (str(guest_id), target_node) in left:
                continue
            target = usable[target_node]
            target_metrics = target.get("metrics") or {}
            cpu = recent_cpu(target_metrics) if target_metrics else target.get("cpu_percent", 0)
            total_gb = target.get("total_mem_gb") or 0
            mem_after = (target.get("mem_percent") or 0) + (memory_gb / total_gb * 100 if total_gb else 0)
            if cpu >= cpu_limit or mem_after > mem_limit:
                continue

            candidates.append({
                'guest_id': guest_id,
                'guest_name': guest.get('name', f'VM {guest_id}'),
                'guest_type': guest.get('type', 'unknown'),
                'source_node': current_node,
                'target_node': target_node,
                'source_count': guest_counts[current_node],
                'target_count': guest_counts[target_node],
                'cpu_cores': cpu_cores,
                'memory_gb': round(memory_gb, 2),
                'reason': f"Evens out guest counts: {current_node} has {guest_counts[current_node]} guests, {target_node} has {guest_counts[target_node]}"
            })

    return candidates

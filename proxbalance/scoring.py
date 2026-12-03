"""
Penalty-based scoring engine for ProxBalance.

Provides the core scoring algorithm used to evaluate node health,
predict post-migration load, rank target nodes for migration suitability,
and suggest intelligent thresholds based on cluster characteristics.

Scoring philosophy:
  - Penalties are applied for undesirable conditions (high CPU, memory
    pressure, IOWait, rising trends, spikes).
  - Three time-period weights blend immediate, 24-hour, and 7-day metrics.
  - Suitability ratings are normalised to 0-100 (lower is better/healthier).
  - All penalty weights are configurable via DEFAULT_PENALTY_CONFIG or by
    passing a custom ``penalty_config`` dict to each function.
"""

import sys
from typing import Any, Dict, List, Optional, Tuple, Union

# Lazy import to avoid circular dependency — used only when trend data is available
_trend_analysis = None


def _get_trend_analysis():
    """Lazy import of trend_analysis module."""
    global _trend_analysis
    if _trend_analysis is None:
        try:
            from proxbalance import trend_analysis as ta
            _trend_analysis = ta
        except Exception:
            pass
    return _trend_analysis


# ---------------------------------------------------------------------------
# Default penalty scoring configuration
# These values can be customized via the settings UI
# ---------------------------------------------------------------------------

DEFAULT_PENALTY_CONFIG = {
    # Current load penalties (immediate state)
    # CPU is the primary resource that fluctuates — penalize heavily.
    # Memory is mostly static in Proxmox (fixed VM/CT allocations) — only
    # penalize when approaching host capacity or exceeding thresholds.
    "cpu_high_penalty": 20,           # Penalty when CPU > threshold
    "cpu_very_high_penalty": 50,      # Penalty when CPU > threshold+10
    "cpu_extreme_penalty": 100,       # Penalty when CPU > threshold+20
    "mem_high_penalty": 8,            # Penalty when Memory > threshold
    "mem_very_high_penalty": 20,      # Penalty when Memory > threshold+10
    "mem_extreme_penalty": 50,        # Penalty when Memory > threshold+20

    # Sustained load penalties (7-day averages)
    "cpu_sustained_high": 40,         # Penalty when 7d avg CPU > 70%
    "cpu_sustained_very_high": 80,    # Penalty when 7d avg CPU > 80%
    "cpu_sustained_critical": 150,    # Penalty when 7d avg CPU > 90%
    "mem_sustained_high": 10,         # Penalty when 7d avg Memory > 80%
    "mem_sustained_very_high": 25,    # Penalty when 7d avg Memory > 90%
    "mem_sustained_critical": 60,     # Penalty when 7d avg Memory > 95%

    # IOWait penalties
    "iowait_high_penalty": 20,        # Penalty when immediate IOWait > 10%
    "iowait_very_high_penalty": 40,   # Penalty when immediate IOWait > 20%
    "iowait_extreme_penalty": 80,     # Penalty when immediate IOWait > 30%
    "iowait_sustained_elevated": 15,  # Penalty when 7d avg IOWait > 10%
    "iowait_sustained_high": 30,      # Penalty when 7d avg IOWait > 15%
    "iowait_sustained_critical": 60,  # Penalty when 7d avg IOWait > 20%

    # IO pressure (Linux PSI "some": share of time at least one task waited on disk).
    # An IOWait companion: IOWait only counts idle CPU time, so a busy node can hide
    # disk stalls. Only the 7-day average counts, so short bursts never matter.
    # Proxmox VE 8 has no PSI in its RRD data: then nothing here applies.
    "io_pressure_sustained_high": 10,      # Penalty when 7d avg IO pressure > 30%
    "io_pressure_sustained_critical": 25,  # Penalty when 7d avg IO pressure > 50%

    # Trend penalties
    "cpu_trend_rising_penalty": 15,   # Penalty for rising CPU trend
    "mem_trend_rising_penalty": 0,    # Memory trends reflect migration history, not workload changes — disabled

    # Spike penalties (max values in week)
    "cpu_spike_moderate": 5,          # Penalty when max CPU > 70%
    "cpu_spike_high": 10,             # Penalty when max CPU > 80%
    "cpu_spike_very_high": 20,        # Penalty when max CPU > 90%
    "cpu_spike_extreme": 30,          # Penalty when max CPU > 95%
    "mem_spike_moderate": 2,          # Penalty when max Memory > 85%
    "mem_spike_high": 5,              # Penalty when max Memory > 90%
    "mem_spike_very_high": 10,        # Penalty when max Memory > 95%
    "mem_spike_extreme": 20,          # Penalty when max Memory > 98%

    # Predicted post-migration penalties
    "predicted_cpu_over_penalty": 25,        # Penalty when predicted CPU > threshold
    "predicted_cpu_high_penalty": 50,        # Penalty when predicted CPU > threshold+10
    "predicted_cpu_extreme_penalty": 100,    # Penalty when predicted CPU > threshold+20
    "predicted_mem_over_penalty": 10,        # Penalty when predicted Memory > threshold
    "predicted_mem_high_penalty": 25,        # Penalty when predicted Memory > threshold+10
    "predicted_mem_extreme_penalty": 50,     # Penalty when predicted Memory > threshold+20

    # Memory overcommit penalties (running guests' allocated memory > physical RAM)
    # Proxmox commonly overcommits memory via ballooning, so only penalize
    # above 1.2x.  Penalty scales linearly from min → max between 1.2x and 2.0x.
    "mem_overcommit_penalty": 8,             # Min penalty at overcommit ratio 1.2
    "mem_overcommit_high_penalty": 25,       # Max penalty at overcommit ratio >= 2.0

    # Threshold offsets
    "cpu_threshold_offset_1": 10,     # First threshold offset (used for +10 calculations)
    "cpu_threshold_offset_2": 20,     # Second threshold offset (used for +20 calculations)
    "mem_threshold_offset_1": 10,     # First threshold offset (used for +10 calculations)
    "mem_threshold_offset_2": 20,     # Second threshold offset (used for +20 calculations)

    # Score improvement requirements
    "min_score_improvement": 15,      # Minimum score improvement to recommend migration
    "maintenance_score_boost": 100,   # Extra score added to maintenance nodes for evacuation priority
    "iowait_score_boost": 30,        # Extra score added to IOWait-stressed nodes to trigger migrations
    "iowait_exempt_enabled": True,   # Honor node iowait-exemption (passthrough/io_exempt guests). Set False to score iowait normally everywhere.

    # Source memory migration floor: don't recommend migrating guests off a node
    # when its memory is below this % (unless CPU or IOWait is also high).
    # Prevents score-differential churn between nodes that are all healthy.
    "source_mem_migration_floor": 65,

    # Time period weighting (for historical data)
    "weight_current": 0.5,            # Weight for current/immediate metrics (50%)
    "weight_24h": 0.3,                # Weight for 24-hour average metrics (30%)
    "weight_7d": 0.2,                 # Weight for 7-day average metrics (20%)

    # Intelligent migration: cluster convergence
    "cluster_convergence_threshold": 8.0,  # Suppress recommendations when node spread < this %

    # Intelligent migration: seasonal baseline
    "seasonal_baseline": {
        "enabled": False,
        "sigma_threshold": 2.0,       # Only flag overload if > N sigma above seasonal baseline
    },
}


# Storage types that live off-node (network/shared). Their fullness is the same from
# every node and says nothing about a node's load, so node scoring ignores them.
SHARED_STORAGE_TYPES = {"pbs", "cifs", "nfs", "cephfs", "rbd", "glusterfs", "iscsi", "iscsidirect", "esxi"}

# Cap on how much of a node's CPU anchored guests may claim when normalising load.
# Keeps the movable-capacity divisor away from zero on a node a single guest saturates.
MAX_ANCHORED_CPU = 90.0


def _with_defaults(penalty_config: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Overlay a (possibly partial) penalty config on the defaults.

    Every ``.get(key, fallback)`` below then reads the same value the Settings UI shows,
    instead of a hard-coded fallback that had drifted from DEFAULT_PENALTY_CONFIG.
    """
    if not penalty_config:
        return DEFAULT_PENALTY_CONFIG
    return {**DEFAULT_PENALTY_CONFIG, **penalty_config}


def recent_cpu(metrics: Dict[str, Any]) -> float:
    """Node CPU over the last ~15 minutes, falling back to the instantaneous reading.

    The collector samples the node once per run. A single sample that lands on a short
    burst (a NAS scrub, a transcode) used to trigger the full "current load" penalties,
    so scoring and triggers use this short average instead.
    """
    return metrics.get("recent_cpu", metrics.get("current_cpu", 0))


def recent_iowait(metrics: Dict[str, Any]) -> float:
    """Node IOWait over the last ~15 minutes, falling back to the latest sample."""
    return metrics.get("recent_iowait", metrics.get("current_iowait", 0))


def weighted_cpu(metrics: Dict[str, Any], penalty_config: Optional[Dict[str, Any]] = None) -> float:
    """Blend recent, 24-hour and 7-day CPU using the configured time weights."""
    cfg = _with_defaults(penalty_config)
    if not metrics.get("has_historical"):
        return recent_cpu(metrics)
    return (recent_cpu(metrics) * cfg["weight_current"]
            + metrics.get("avg_cpu", 0) * cfg["weight_24h"]
            + metrics.get("avg_cpu_week", 0) * cfg["weight_7d"])


def sustained_io_pressure(metrics: Dict[str, Any]) -> Optional[float]:
    """Node IO pressure (PSI "some", %) averaged over 7 days, or None without PSI data."""
    value = metrics.get("avg_io_pressure_week")
    return float(value) if isinstance(value, (int, float)) else None


def weighted_iowait(metrics: Dict[str, Any], penalty_config: Optional[Dict[str, Any]] = None) -> float:
    """Blend recent, 24-hour and 7-day IOWait using the configured time weights."""
    cfg = _with_defaults(penalty_config)
    if not metrics.get("has_historical"):
        return recent_iowait(metrics)
    return (recent_iowait(metrics) * cfg["weight_current"]
            + metrics.get("avg_iowait", 0) * cfg["weight_24h"]
            + metrics.get("avg_iowait_week", 0) * cfg["weight_7d"])


def local_storage_usage(storage_list: List[Dict[str, Any]]) -> float:
    """Average usage % of a node's active, node-local storage (shared storage excluded)."""
    usages = [
        s.get("usage_pct", 0) for s in storage_list or []
        if s.get("active", False)
        and not s.get("shared")
        and s.get("type") not in SHARED_STORAGE_TYPES
    ]
    return sum(usages) / len(usages) if usages else 0


# ---------------------------------------------------------------------------
# Anchored load
#
# Some guests can never be moved by ProxBalance: they carry the 'ignore' tag or are
# pinned by passthrough disks (a NAS VM, a camera recorder). Their CPU is a fixed
# baseline on their host. Counting it as load ProxBalance could relieve made the host
# look permanently overloaded, and the engine responded by moving every other guest
# off it, which never brought the CPU down. Anchored load is still real when the node
# is a migration *target* (the new guest will contend with it), so it is only taken
# out when deciding whether a node needs relief and how much a move gives.
# ---------------------------------------------------------------------------

def is_anchored(guest: Dict[str, Any]) -> bool:
    """True for a running guest that ProxBalance will not migrate under normal operation."""
    if guest.get("status") != "running":
        return False
    return bool(guest.get("tags", {}).get("has_ignore", False)
                or guest.get("local_disks", {}).get("is_pinned", False))


def guest_node_cpu_share(guest: Dict[str, Any], node: Dict[str, Any]) -> float:
    """Guest CPU expressed as a percentage of the host node's total CPU.

    Prefers the guest's last-hour average over its instantaneous reading.
    """
    guest_cpu = guest.get("cpu_avg_hour", guest.get("cpu_current", 0)) or 0
    guest_cores = guest.get("cpu_cores", 1) or 1
    node_cores = node.get("cpu_cores", 1) or 1
    return guest_cpu * guest_cores / node_cores


# Host CPU below this is normal overhead (the hypervisor, monitoring, and the
# gap between node and guest averages) and is left out of anchored load; above
# it, something on the host itself is busy. Same level as the attention alert.
HOST_CPU_MIN = 15.0


def annotate_anchored_load(nodes: Dict[str, Any], guests: Dict[str, Any]) -> None:
    """Set ``anchored_cpu`` (% of node CPU) and ``anchored_guests`` on every node in place."""
    for node_name, node in nodes.items():
        total = 0.0
        anchored = []
        for guest in guests.values():
            if guest.get("node") != node_name or not is_anchored(guest):
                continue
            share = guest_node_cpu_share(guest, node)
            total += share
            if share >= 1.0:
                anchored.append({"vmid": guest.get("vmid"), "name": guest.get("name"),
                                 "cpu_share": round(share, 1)})
        # Host load: CPU the node uses that no guest accounts for (a busy host
        # daemon, ZFS, backups). No migration can move it, so above a small
        # margin it counts as anchored too. Without this a host process
        # spinning at 90% of a core looked like guest load, and moves of small
        # guests were suggested that couldn't help.
        guest_total = sum(guest_node_cpu_share(g, node) for g in guests.values()
                          if g.get("node") == node_name and g.get("status") == "running")
        nm = node.get("metrics") or {}
        node_cpu = nm.get("hour_cpu", recent_cpu(nm)) or node.get("cpu_percent") or 0
        host_cpu = max(0.0, float(node_cpu) - guest_total)
        node["host_cpu"] = round(host_cpu, 1)
        if host_cpu >= HOST_CPU_MIN:
            total += host_cpu
        node["anchored_cpu"] = round(min(total, MAX_ANCHORED_CPU), 1)
        node["anchored_guests"] = sorted(anchored, key=lambda g: -g["cpu_share"])


def movable_cpu_share(cpu: float, anchored_cpu: float) -> float:
    """Re-express node CPU as a share of the capacity anchored guests leave free.

    With 50% of a node held by an anchored NAS, a node reading 60% has 10 of its
    50 free points in use, i.e. 20% movable load. Equal to ``cpu`` when nothing is anchored.
    """
    anchored = min(max(anchored_cpu, 0.0), MAX_ANCHORED_CPU)
    if anchored <= 0:
        return cpu
    return max(0.0, cpu - anchored) / (100.0 - anchored) * 100.0


def _anchor_normalized(node: Dict[str, Any]) -> Dict[str, Any]:
    """Copy of ``node`` whose CPU figures count only the capacity anchored guests leave free.

    Used when scoring a node as a migration *source*. Core count shrinks in proportion,
    so a guest's predicted CPU relief scales the same way.
    """
    anchored = min(node.get("anchored_cpu", 0) or 0, MAX_ANCHORED_CPU)
    if anchored <= 0:
        return node
    m = dict(node.get("metrics", {}))
    for key in ("current_cpu", "recent_cpu", "avg_cpu", "avg_cpu_week", "max_cpu", "max_cpu_week"):
        if key in m:
            m[key] = movable_cpu_share(m[key], anchored)
    out = dict(node)
    out["metrics"] = m
    out["cpu_cores"] = (node.get("cpu_cores", 1) or 1) * (100.0 - anchored) / 100.0
    out["anchored_cpu"] = 0
    return out


# ---------------------------------------------------------------------------
# Scoring functions
# ---------------------------------------------------------------------------

def calculate_node_health_score(node: Dict[str, Any], metrics: Dict[str, Any], penalty_config: Optional[Dict[str, Any]] = None) -> float:
    """
    Calculate comprehensive health score for a node (0-100, lower is better/healthier).
    Considers CPU, Memory, IOWait, Load Average, and Storage pressure.
    Uses configured time period weights.
    """
    penalty_config = _with_defaults(penalty_config)

    # CPU and IOWait benefit from time-weighted smoothing (transient spikes).
    # Memory is a step-function resource in Proxmox (fixed VM/CT allocations)
    # — it only changes when guests are migrated/started/stopped.  Blending
    # with historical averages creates stale phantom values after migrations:
    # nodes that received VMs appear to have *less* memory than reality,
    # and nodes that lost VMs appear to have *more*.  Use current reading.
    cpu = weighted_cpu(metrics, penalty_config)
    mem = metrics.get("current_mem", 0)
    iowait = weighted_iowait(metrics, penalty_config)

    # IOWait exemption: if this node's iowait is structurally driven by a guest on
    # dedicated/passthrough storage (flagged by the collector — e.g. a NAS VM doing a
    # RAID resync), don't let it inflate the health score. Migration can't relieve it,
    # so counting it just produces churn-inducing false "unhealthy" readings.
    if penalty_config.get("iowait_exempt_enabled", True) and node.get("iowait_exempt"):
        iowait = 0

    load = metrics.get("avg_load", 0)
    cores = node.get("cpu_cores", 1)

    # Normalize load average by core count (load per core), capped at 100 so a
    # deep run queue can't outweigh the other components on its own.
    load_per_core = min((load / cores) * 100 if cores > 0 else 0, 100)
    # Linux load average also counts tasks blocked on disk. On an iowait-exempt
    # node those are the exempt guest's (e.g. a NAS on its own disks), so only
    # the part of load that CPU use accounts for is scored there.
    if penalty_config.get("iowait_exempt_enabled", True) and node.get("iowait_exempt"):
        load_per_core = min(load_per_core, cpu)

    # Storage pressure: node-local storage only (shared storage reads the same everywhere)
    storage_pressure = local_storage_usage(node.get("storage", []))

    # Weighted health score
    # CPU dominates because it fluctuates with workload.
    # Memory is mostly static in Proxmox (fixed VM/CT allocations) so it
    # matters mainly for capacity (can-it-fit), not for migration triggers.
    # CPU: 40%, Memory: 15%, IOWait: 25%, Load: 10%, Storage: 10%
    health_score = (
        cpu * 0.40 +
        mem * 0.15 +
        iowait * 0.25 +
        load_per_core * 0.10 +
        storage_pressure * 0.10
    )

    return health_score


def predict_post_migration_load(node: Dict[str, Any], guest: Dict[str, Any], adding: bool = True, penalty_config: Optional[Dict[str, Any]] = None, guest_profile: Optional[Dict[str, Any]] = None) -> Dict[str, float]:
    """
    Predict node load after adding or removing a guest.
    Returns predicted CPU%, Memory%, and IOWait%.
    Uses configured time period weights.
    """
    penalty_config = _with_defaults(penalty_config)

    metrics = node.get("metrics", {})

    # Weighted current state. Memory uses the current value — see note in
    # calculate_node_health_score.
    current_cpu = weighted_cpu(metrics, penalty_config)
    current_mem = metrics.get("current_mem", 0)
    current_iowait = weighted_iowait(metrics, penalty_config)

    # Guest resource usage: % of the guest's allocated CPUs, last-hour average when known
    guest_cpu = guest.get("cpu_avg_hour", guest.get("cpu_current", 0)) or 0
    guest_mem_gb = guest.get("mem_used_gb", 0)
    guest_disk_io = (guest.get("disk_read_bps", 0) + guest.get("disk_write_bps", 0)) / (1024**2)  # MB/s

    # Node capacity
    node_total_mem_gb = node.get("total_mem_gb", 1)
    node_cores = node.get("cpu_cores", 1)

    # Estimate guest's contribution to node CPU (guest uses X% of its cores)
    guest_cpu_cores = guest.get("cpu_cores", 1)
    guest_cpu_impact = (guest_cpu * guest_cpu_cores / node_cores) if node_cores > 0 else 0

    # Phase 3c: Profile-based adjustments for better load prediction
    if guest_profile and guest_profile.get('behavior') != 'unknown':
        behavior = guest_profile['behavior']
        peak_mult = guest_profile.get('peak_multiplier', 1.0)
        growth_rate = guest_profile.get('growth_rate_per_day', 0)

        if behavior == 'bursty':
            # Use p95 load for bursty guests instead of current snapshot
            guest_cpu_impact *= max(1.0, peak_mult * 0.8)  # Dampen slightly
        elif behavior == 'growing':
            # Project 48 hours of growth
            growth_factor = 1.0 + (growth_rate * 2 / 100)
            guest_cpu_impact *= min(2.0, max(1.0, growth_factor))  # Cap at 2x

    # Estimate guest's memory impact
    guest_mem_impact = (guest_mem_gb / node_total_mem_gb * 100) if node_total_mem_gb > 0 else 0

    # Estimate IOWait impact (rough heuristic: high disk I/O contributes to IOWait)
    # Assume 100 MB/s disk I/O = ~5% IOWait contribution
    guest_iowait_impact = min(guest_disk_io / 100 * 5, 20)  # Cap at 20%

    # Calculate predicted load
    if adding:
        predicted_cpu = current_cpu + guest_cpu_impact
        predicted_mem = current_mem + guest_mem_impact
        predicted_iowait = current_iowait + guest_iowait_impact
    else:
        predicted_cpu = max(0, current_cpu - guest_cpu_impact)
        predicted_mem = max(0, current_mem - guest_mem_impact)
        predicted_iowait = max(0, current_iowait - guest_iowait_impact)

    return {
        "cpu": min(predicted_cpu, 100),
        "mem": min(predicted_mem, 100),
        "iowait": min(predicted_iowait, 100)
    }


def calculate_target_node_score(target_node: Dict[str, Any], guest: Dict[str, Any], pending_target_guests: Dict[str, List[Dict[str, Any]]], cpu_threshold: float, mem_threshold: float, penalty_config: Optional[Dict[str, Any]] = None, return_details: bool = False, guest_profile: Optional[Dict[str, Any]] = None, adding: bool = True) -> Union[float, Tuple[float, Dict[str, Any]]]:
    """
    Calculate weighted score for target node suitability (lower is better).
    Considers current load, predicted post-migration load, storage availability, and headroom.

    When return_details=True, returns (score, details_dict) with full penalty breakdown.
    When return_details=False (default), returns just the score float for backward compatibility.
    """
    penalty_config = _with_defaults(penalty_config)

    # Scoring a node as a migration *source*: count only load ProxBalance could
    # actually move (see "Anchored load" above). As a target, the anchored load is
    # real contention for the incoming guest, so totals are kept.
    if not adding:
        target_node = _anchor_normalized(target_node)

    target_name = target_node.get("name")
    metrics = target_node.get("metrics", {})

    weight_24h = penalty_config.get("weight_24h", 0.3)
    weight_7d = penalty_config.get("weight_7d", 0.2)

    # "Immediate" readings are ~15-minute averages, so one sample that lands on
    # a short burst can't trigger the current-load penalties by itself.
    immediate_cpu = recent_cpu(metrics)
    immediate_mem = metrics.get("current_mem", 0)
    immediate_iowait = recent_iowait(metrics)

    long_cpu = metrics.get("avg_cpu_week", 0)  # 7-day average
    long_mem = metrics.get("avg_mem_week", 0)
    long_iowait = metrics.get("avg_iowait_week", 0)

    # Memory uses immediate value — see note in calculate_node_health_score.
    current_cpu = weighted_cpu(metrics, penalty_config)
    current_mem = immediate_mem
    current_iowait = weighted_iowait(metrics, penalty_config)

    # Get max values over the week to avoid migrating to nodes that spike
    max_cpu_week = metrics.get("max_cpu_week", metrics.get("max_cpu", 0))
    max_mem_week = metrics.get("max_mem_week", metrics.get("max_mem", 0))

    # Consider trends - penalize nodes with rising load
    cpu_trend = metrics.get("cpu_trend", "stable")
    mem_trend = metrics.get("mem_trend", "stable")

    # Initialize penalty tracking — individual categories for breakdown
    penalty_breakdown = {
        "current_cpu": 0,
        "current_mem": 0,
        "sustained_cpu": 0,
        "sustained_mem": 0,
        "iowait_current": 0,
        "iowait_sustained": 0,
        "cpu_trend": 0,
        "mem_trend": 0,
        "cpu_spikes": 0,
        "mem_spikes": 0,
        "predicted_cpu": 0,
        "predicted_mem": 0,
    }
    cpu_stability_factor = 1.0  # Default: no adjustment (overridden by trend analysis)

    # Get configurable threshold offsets
    cpu_offset_1 = penalty_config.get("cpu_threshold_offset_1", 10)
    cpu_offset_2 = penalty_config.get("cpu_threshold_offset_2", 20)
    mem_offset_1 = penalty_config.get("mem_threshold_offset_1", 10)
    mem_offset_2 = penalty_config.get("mem_threshold_offset_2", 20)

    # What each penalty looked at, for the itemised breakdown (see build_penalty_items).
    penalty_inputs: Dict[str, Dict[str, Any]] = {}

    def apply_tier(key: str, value: float, tiers: List[Tuple[float, str]], label: str, unit: str = "%") -> None:
        """Set ``penalty_breakdown[key]`` from the highest tier ``value`` exceeds.

        ``tiers`` is ``[(threshold, penalty_config_key), ...]`` ordered highest first;
        comparisons are strict (``value > threshold``), matching the original chains.
        """
        for threshold, cfg_key in tiers:
            if value > threshold:
                points = penalty_config.get(cfg_key, 0)
                penalty_breakdown[key] = points
                penalty_inputs[key] = {"label": label, "value": value, "threshold": threshold,
                                       "unit": unit, "base_points": points, "adjustments": []}
                return

    def record_input(key: str, label: str, value: Optional[float], threshold: Optional[float], unit: str = "%") -> None:
        """Note what a penalty set outside ``apply_tier`` looked at (no-op when it is 0)."""
        points = penalty_breakdown.get(key, 0)
        if points:
            penalty_inputs[key] = {"label": label, "value": value, "threshold": threshold,
                                   "unit": unit, "base_points": points, "adjustments": []}

    # Current load penalty - heavily penalize nodes with high current load
    apply_tier("current_cpu", immediate_cpu, [
        (cpu_threshold + cpu_offset_2, "cpu_extreme_penalty"),
        (cpu_threshold + cpu_offset_1, "cpu_very_high_penalty"),
        (cpu_threshold, "cpu_high_penalty"),
    ], "CPU now (15-min avg)")

    apply_tier("current_mem", immediate_mem, [
        (mem_threshold + mem_offset_2, "mem_extreme_penalty"),
        (mem_threshold + mem_offset_1, "mem_very_high_penalty"),
        (mem_threshold, "mem_high_penalty"),
    ], "Memory now")

    # Sustained load penalties - only apply if using weekly historical data (7d weight > 0)
    if weight_7d > 0:
        apply_tier("sustained_cpu", long_cpu, [
            (90, "cpu_sustained_critical"),
            (80, "cpu_sustained_very_high"),
            (70, "cpu_sustained_high"),
        ], "CPU 7-day avg")

        apply_tier("sustained_mem", long_mem, [
            (95, "mem_sustained_critical"),
            (90, "mem_sustained_very_high"),
            (80, "mem_sustained_high"),
        ], "Memory 7-day avg")

    # IOWait penalty - penalize high disk wait times (current always applies)
    apply_tier("iowait_current", immediate_iowait, [
        (30, "iowait_extreme_penalty"),
        (20, "iowait_very_high_penalty"),
        (10, "iowait_high_penalty"),
    ], "IOWait now (15-min avg)")

    # Sustained IOWait penalties - only apply if using weekly historical data (7d weight > 0)
    if weight_7d > 0:
        apply_tier("iowait_sustained", long_iowait, [
            (20, "iowait_sustained_critical"),
            (15, "iowait_sustained_high"),
            (10, "iowait_sustained_elevated"),
        ], "IOWait 7-day avg")

    # Sustained IO pressure (PSI). The key only exists when the node reports PSI, so a
    # node without it (PVE 8) scores exactly as before.
    io_pressure_week = sustained_io_pressure(metrics)
    if io_pressure_week is not None and weight_7d > 0:
        penalty_breakdown["io_pressure_sustained"] = 0
        apply_tier("io_pressure_sustained", io_pressure_week, [
            (50, "io_pressure_sustained_critical"),
            (30, "io_pressure_sustained_high"),
        ], "IO pressure 7-day avg")

    # IOWait exemption: a node whose iowait is structurally from a passthrough/dedicated-
    # storage guest (collector-flagged) shouldn't be treated as a poor migration target on
    # iowait grounds — drop those penalties so it stays eligible. IO pressure has the
    # same cause, so it is dropped too.
    if penalty_config.get("iowait_exempt_enabled", True) and target_node.get("iowait_exempt"):
        penalty_breakdown["iowait_current"] = 0
        penalty_breakdown["iowait_sustained"] = 0
        if "io_pressure_sustained" in penalty_breakdown:
            penalty_breakdown["io_pressure_sustained"] = 0

    # Trend penalty - use quantified trend data from metrics store when available,
    # fall back to simple rising/falling/stable labels from cluster_cache
    _ta = _get_trend_analysis()
    _node_trend_data = None
    cpu_stability_factor = 1.0  # Default: no adjustment (set inside try block when trend data available)
    if _ta and (weight_24h > 0 or weight_7d > 0):
        try:
            _node_trend_data = _ta.analyze_node_trends(
                target_name,
                lookback_hours=168,
                cpu_threshold=cpu_threshold,
                mem_threshold=mem_threshold,
            )
            raw_cpu_rate = _node_trend_data.get("cpu", {}).get("rate_per_day", 0)
            raw_mem_rate = _node_trend_data.get("memory", {}).get("rate_per_day", 0)
            node_stability = _node_trend_data.get("overall_stability", 50)

            # Gate trend penalties by confidence level.  With sparse data
            # (< 12 samples or low R²) the regression slope is unreliable —
            # scale the effective rate so penalties aren't inflated by noise.
            _confidence_scale = {"high": 1.0, "medium": 0.5, "low": 0.0}
            cpu_confidence = _node_trend_data.get("cpu", {}).get("confidence", "low")
            mem_confidence = _node_trend_data.get("memory", {}).get("confidence", "low")
            cpu_rate = raw_cpu_rate * _confidence_scale.get(cpu_confidence, 0.0)
            mem_rate = raw_mem_rate * _confidence_scale.get(mem_confidence, 0.0)

            # Quantified trend penalties: scale with rate of change
            base_trend_penalty = penalty_config.get("cpu_trend_rising_penalty", 15)
            if cpu_rate > 3.0:
                penalty_breakdown["cpu_trend"] = int(base_trend_penalty * 3)
            elif cpu_rate > 1.0:
                penalty_breakdown["cpu_trend"] = int(base_trend_penalty * 2)
            elif cpu_rate > 0.5:
                penalty_breakdown["cpu_trend"] = base_trend_penalty
            record_input("cpu_trend", "CPU trend", cpu_rate,
                         3.0 if cpu_rate > 3.0 else 1.0 if cpu_rate > 1.0 else 0.5, "%/day")

            # Memory trend penalties are disabled by default (mem_trend_rising_penalty=0)
            # because memory trends in Proxmox reflect migration history, not workload
            # changes.  A "rising" memory trend means a VM was recently migrated in,
            # not that workloads are consuming more RAM.
            base_mem_trend_penalty = penalty_config.get("mem_trend_rising_penalty", 0)
            if base_mem_trend_penalty > 0:
                if mem_rate > 3.0:
                    penalty_breakdown["mem_trend"] = int(base_mem_trend_penalty * 3)
                elif mem_rate > 1.0:
                    penalty_breakdown["mem_trend"] = int(base_mem_trend_penalty * 2)
                elif mem_rate > 0.5:
                    penalty_breakdown["mem_trend"] = base_mem_trend_penalty
                record_input("mem_trend", "Memory trend", mem_rate,
                             3.0 if mem_rate > 3.0 else 1.0 if mem_rate > 1.0 else 0.5, "%/day")

            # CPU stability factor: stable nodes get CPU penalties *reduced* (a
            # high reading is likely transient). Volatile nodes are no longer
            # inflated: the stability score is a 7-day coefficient of variation,
            # which also rises with every migration and with a NAS pausing, so in
            # practice every node read as "volatile" and every CPU penalty was
            # multiplied by 1.3. Spikes already have their own penalty.
            # NOTE: Stored here but applied AFTER spike/predicted penalties are
            # calculated below, so that all CPU penalties are scaled consistently.
            if node_stability >= 80:
                cpu_stability_factor = 0.7   # Excellent — reduce CPU penalties 30%
            elif node_stability >= 60:
                cpu_stability_factor = 0.85  # Good — reduce CPU penalties 15%
            else:
                cpu_stability_factor = 1.0   # Moderate or volatile — no change
        except Exception:
            _node_trend_data = None

    # Fallback to simple trend labels if metrics store analysis failed
    if _node_trend_data is None and (weight_24h > 0 or weight_7d > 0):
        if cpu_trend == "rising":
            penalty_breakdown["cpu_trend"] = penalty_config.get("cpu_trend_rising_penalty", 15)
            record_input("cpu_trend", "CPU trend rising", None, None, "")
        # Memory trend penalty disabled by default — see note above.
        if mem_trend == "rising":
            penalty_breakdown["mem_trend"] = penalty_config.get("mem_trend_rising_penalty", 0)
            record_input("mem_trend", "Memory trend rising", None, None, "")

    # Max spike penalty - only apply if using weekly historical data (7d weight > 0)
    if weight_7d > 0:
        apply_tier("cpu_spikes", max_cpu_week, [
            (95, "cpu_spike_extreme"),
            (90, "cpu_spike_very_high"),
            (80, "cpu_spike_high"),
            (70, "cpu_spike_moderate"),
        ], "CPU peak this week")

        apply_tier("mem_spikes", max_mem_week, [
            (98, "mem_spike_extreme"),
            (95, "mem_spike_very_high"),
            (90, "mem_spike_high"),
            (85, "mem_spike_moderate"),
        ], "Memory peak this week")

    # Predict post-migration load
    predicted = predict_post_migration_load(target_node, guest, adding=adding, penalty_config=penalty_config, guest_profile=guest_profile)

    # Account for pending migrations to this target
    if target_name in pending_target_guests:
        for pending_guest in pending_target_guests[target_name]:
            predicted = predict_post_migration_load(
                {"metrics": {"current_cpu": predicted["cpu"], "current_mem": predicted["mem"], "current_iowait": predicted["iowait"]},
                 "total_mem_gb": target_node.get("total_mem_gb", 1),
                 "cpu_cores": target_node.get("cpu_cores", 1)},
                pending_guest,
                adding=True,
                penalty_config=penalty_config
            )

    # Penalize if predicted load exceeds thresholds (don't disqualify)
    apply_tier("predicted_cpu", predicted["cpu"], [
        (cpu_threshold + cpu_offset_2, "predicted_cpu_extreme_penalty"),
        (cpu_threshold + cpu_offset_1, "predicted_cpu_high_penalty"),
        (cpu_threshold, "predicted_cpu_over_penalty"),
    ], "CPU forecast after the move")

    apply_tier("predicted_mem", predicted["mem"], [
        (mem_threshold + mem_offset_2, "predicted_mem_extreme_penalty"),
        (mem_threshold + mem_offset_1, "predicted_mem_high_penalty"),
        (mem_threshold, "predicted_mem_over_penalty"),
    ], "Memory forecast after the move")

    # Apply CPU stability factor now that all CPU penalties (including spikes
    # and predicted) have been calculated.
    if cpu_stability_factor != 1.0:
        for _cpu_key in ("current_cpu", "sustained_cpu", "cpu_trend",
                         "cpu_spikes", "predicted_cpu"):
            if penalty_breakdown.get(_cpu_key, 0) != 0:
                penalty_breakdown[_cpu_key] = int(
                    round(penalty_breakdown[_cpu_key] * cpu_stability_factor)
                )
                if _cpu_key in penalty_inputs:
                    penalty_inputs[_cpu_key]["adjustments"].append(
                        f"x{cpu_stability_factor:g} (steady CPU this week)")

    # Memory overcommit penalty — running guests' allocated memory exceeds physical RAM.
    # Proxmox commonly overcommits via ballooning, so use relaxed thresholds:
    # Below 1.2x: no penalty (normal ballooning range).
    # 1.2x–2.0x: graduated penalty scaling linearly from min (8) to max (25).
    # Above 2.0x: capped at max penalty (25).
    # Graduated scaling avoids the old binary jump where 1.21x and 1.99x got
    # wildly different penalties, which caused marginal overcommit to dominate
    # the score and trigger unnecessary migrations.
    overcommit_ratio = target_node.get("mem_overcommit_ratio", 0)
    # Adjust overcommit ratio for pending migrations to this target.
    # The base ratio only reflects currently-placed guests; guests already
    # selected for migration in this batch add committed memory that hasn't
    # been accounted for yet.
    if target_name in pending_target_guests and pending_target_guests[target_name]:
        total_mem_gb = target_node.get("total_mem_gb", 1)
        if total_mem_gb > 0:
            pending_committed_gb = sum(
                pg.get("mem_max_gb", 0) for pg in pending_target_guests[target_name]
            )
            overcommit_ratio += pending_committed_gb / total_mem_gb
    if overcommit_ratio > 1.2:
        min_oc_penalty = penalty_config.get("mem_overcommit_penalty", 8)
        max_oc_penalty = penalty_config.get("mem_overcommit_high_penalty", 25)
        # Linear scale: 0.0 at ratio 1.2, 1.0 at ratio 2.0, capped at 1.0
        scale = min((overcommit_ratio - 1.2) / 0.8, 1.0)
        penalty_breakdown["mem_overcommit"] = int(round(
            min_oc_penalty + scale * (max_oc_penalty - min_oc_penalty)
        ))
        record_input("mem_overcommit", "RAM allocated to running guests", overcommit_ratio, 1.2, "x")

    # Cap total memory penalties to prevent memory from dominating the score.
    # Memory is mostly static in Proxmox (fixed allocations), so it should not
    # single-handedly make a node unsuitable — that's what the hard capacity
    # gate in recommendations.py is for.  CPU and IOWait are the real drivers.
    mem_penalty_keys = ("current_mem", "sustained_mem", "mem_spikes",
                        "mem_trend", "predicted_mem", "mem_overcommit")
    total_mem_penalties = sum(penalty_breakdown.get(k, 0) for k in mem_penalty_keys)
    mem_penalty_cap = 60  # Maximum combined memory penalty contribution
    if total_mem_penalties > mem_penalty_cap:
        # Scale all memory penalties proportionally to fit within the cap
        scale = mem_penalty_cap / total_mem_penalties
        for k in mem_penalty_keys:
            if k in penalty_breakdown and penalty_breakdown[k] > 0:
                penalty_breakdown[k] = int(round(penalty_breakdown[k] * scale))
                if k in penalty_inputs:
                    penalty_inputs[k]["adjustments"].append(
                        f"x{scale:.2f} (memory penalties capped at {mem_penalty_cap} pts)")

    # Sum all penalties
    penalties = sum(penalty_breakdown.values())

    # Health score (current state)
    health_score = calculate_node_health_score(target_node, metrics, penalty_config=penalty_config)

    # Predicted health after migration
    # CPU-heavy weighting — memory is static, CPU drives actual migration value
    predicted_health = (
        predicted["cpu"] * 0.40 +
        predicted["mem"] * 0.15 +
        predicted["iowait"] * 0.25 +
        current_cpu * 0.15 +  # Factor in current CPU state
        current_mem * 0.05
    )

    # Headroom score (how much capacity remains) - prefer nodes with more headroom
    # CPU headroom weighted higher — memory capacity is a hard constraint checked
    # separately; CPU headroom indicates ability to absorb workload fluctuations
    cpu_headroom = 100 - predicted["cpu"]
    mem_headroom = 100 - predicted["mem"]
    headroom_score = 100 - (cpu_headroom * 0.65 + mem_headroom * 0.35)  # Lower = more headroom

    # Storage availability score
    # Prefer nodes with more free node-local storage (lower = more available)
    storage_score = local_storage_usage(target_node.get("storage", []))

    # Combined weighted score (lower is better)
    # Current health: 25%, Predicted health: 40%, Headroom: 20%, Storage: 15%
    # Plus all accumulated penalties (current load, sustained load, trends, spikes, predicted)
    total_score = (
        health_score * 0.25 +
        predicted_health * 0.40 +
        headroom_score * 0.20 +
        storage_score * 0.15 +
        penalties  # All accumulated penalties
    )

    if not return_details:
        return total_score

    # Build detailed breakdown for transparency
    details = {
        "penalties": penalty_breakdown,
        "total_penalties": round(penalties, 1),
        "components": {
            "health_score": round(health_score, 1),
            "predicted_health": round(predicted_health, 1),
            "headroom_score": round(headroom_score, 1),
            "storage_score": round(storage_score, 1),
        },
        "component_weights": {
            "health": 0.25,
            "predicted": 0.40,
            "headroom": 0.20,
            "storage": 0.15,
        },
        "metrics": {
            "weighted_cpu": round(current_cpu, 1),
            "weighted_mem": round(current_mem, 1),
            "weighted_iowait": round(current_iowait, 1),
            "immediate_cpu": round(immediate_cpu, 1),
            "immediate_mem": round(immediate_mem, 1),
            "immediate_iowait": round(immediate_iowait, 1),
            "predicted_cpu": round(predicted["cpu"], 1),
            "predicted_mem": round(predicted["mem"], 1),
            "predicted_iowait": round(predicted["iowait"], 1),
            "cpu_headroom": round(cpu_headroom, 1),
            "mem_headroom": round(mem_headroom, 1),
            "cpu_trend": cpu_trend,
            "mem_trend": mem_trend,
            "max_cpu_week": round(max_cpu_week, 1),
            "max_mem_week": round(max_mem_week, 1),
            **({"io_pressure_7d": round(io_pressure_week, 1)} if io_pressure_week is not None else {}),
        },
        "total_score": round(total_score, 1),
        "penalty_items": build_penalty_items(penalty_breakdown, penalty_inputs),
        "score_breakdown": build_score_breakdown(
            total_score=total_score,
            penalties=penalties,
            components={
                "health": health_score,
                "predicted": predicted_health,
                "headroom": headroom_score,
                "storage": storage_score,
            },
            notes=([("IOWait and IO pressure not scored: they come from a guest on its own disks"
                     if "io_pressure_sustained" in penalty_breakdown
                     else "IOWait not scored: it comes from a guest on its own disks")]
                   if penalty_config.get("iowait_exempt_enabled", True) and target_node.get("iowait_exempt")
                   else []),
        ),
    }

    # Attach trend analysis data when available for UI transparency
    if _node_trend_data:
        details["trend_analysis"] = {
            "cpu_rate_per_day": _node_trend_data.get("cpu", {}).get("rate_per_day", 0),
            "cpu_direction": _node_trend_data.get("cpu", {}).get("direction", "unknown"),
            "cpu_confidence": _node_trend_data.get("cpu", {}).get("confidence", "low"),
            "mem_rate_per_day": _node_trend_data.get("memory", {}).get("rate_per_day", 0),
            "mem_direction": _node_trend_data.get("memory", {}).get("direction", "unknown"),
            "mem_confidence": _node_trend_data.get("memory", {}).get("confidence", "low"),
            "stability_score": _node_trend_data.get("overall_stability", 50),
            "stability_label": _node_trend_data.get("overall_stability_label", "unknown"),
            "cpu_stability_factor": cpu_stability_factor,
            "overall_direction": _node_trend_data.get("overall_direction", "unknown"),
            "data_quality": _node_trend_data.get("data_quality", {}),
        }

    return total_score, details


# ---------------------------------------------------------------------------
# Score breakdown (explains a headroom figure line by line)
# ---------------------------------------------------------------------------

# penalty_breakdown key -> resource category (matches the UI's penalty_categories).
PENALTY_ITEM_CATEGORY = {
    "current_cpu": "cpu", "sustained_cpu": "cpu", "predicted_cpu": "cpu",
    "current_mem": "memory", "sustained_mem": "memory", "predicted_mem": "memory",
    "mem_overcommit": "memory",
    "iowait_current": "iowait", "iowait_sustained": "iowait", "io_pressure_sustained": "iowait",
    "cpu_trend": "trends", "mem_trend": "trends",
    "cpu_spikes": "spikes", "mem_spikes": "spikes",
}

# Score components -> (label, weight). The weights are the ones in
# calculate_target_node_score's ``total_score`` formula.
SCORE_COMPONENTS = {
    "health": ("Current load (CPU, RAM, IOWait, load, disk)", 0.25),
    "predicted": ("Load after taking a small guest", 0.40),
    "headroom": ("Capacity in use (CPU 65%, RAM 35%)", 0.20),
    "storage": ("Local storage fill", 0.15),
}


def _round_or_none(value: Optional[float], ndigits: int = 1) -> Optional[float]:
    """Round a number, passing ``None`` through (missing data stays missing)."""
    return None if value is None else round(float(value), ndigits)


def build_penalty_items(penalty_breakdown: Dict[str, Any],
                        penalty_inputs: Dict[str, Dict[str, Any]]) -> List[Dict[str, Any]]:
    """List every non-zero penalty with the reading that triggered it.

    Args:
        penalty_breakdown: Final points per penalty key (after stability scaling and
            the memory cap), exactly the values summed into the score.
        penalty_inputs: Per key, what the penalty looked at: label, value, threshold,
            unit, points before adjustments and the adjustments applied.

    Returns:
        Items sorted by points, largest first. ``points`` sum to the score's total
        penalty points. ``value``/``threshold`` are ``None`` when the penalty came
        from a label (e.g. a "rising" trend) rather than a number.
    """
    items = []
    for key, points in penalty_breakdown.items():
        if not points:
            continue
        info = penalty_inputs.get(key, {})
        digits = 2 if info.get("unit") == "x" else 1
        items.append({
            "key": key,
            "category": PENALTY_ITEM_CATEGORY.get(key, "other"),
            "label": info.get("label", key.replace("_", " ")),
            "value": _round_or_none(info.get("value"), digits),
            "threshold": _round_or_none(info.get("threshold"), digits),
            "unit": info.get("unit", ""),
            "base_points": info.get("base_points", points),
            "points": points,
            "adjustments": list(info.get("adjustments", [])),
        })
    items.sort(key=lambda i: -i["points"])
    return items


def build_score_breakdown(total_score: float, penalties: float, components: Dict[str, float],
                          notes: Optional[List[str]] = None) -> Dict[str, Any]:
    """Show how a node's score and headroom are put together.

    ``score = sum(component * weight) + penalty points`` and
    ``headroom = 100 - min(score, 100)``, floored at 0. ``base_points`` is the
    weighted-component part, derived as ``score - penalty_points`` so that
    ``base_points + penalty_points == score`` holds after rounding.

    Args:
        total_score: The unrounded score from calculate_target_node_score.
        penalties: Sum of all penalty points.
        components: Unweighted component values keyed as in SCORE_COMPONENTS.
        notes: Optional plain-language caveats (e.g. the IOWait exemption).

    Returns:
        Dict with ``base`` (per-component value, weight and points), ``base_points``,
        ``penalty_points``, ``score``, ``headroom``, ``capped`` (score above 100, so
        headroom bottoms out at 0) and ``notes``.
    """
    base = []
    for key, (label, weight) in SCORE_COMPONENTS.items():
        value = components.get(key)
        base.append({
            "key": key,
            "label": label,
            "value": _round_or_none(value),
            "weight": weight,
            "points": _round_or_none(None if value is None else value * weight, 2),
        })
    score = round(total_score, 1)
    penalty_points = round(penalties, 2)
    return {
        "base": base,
        "base_points": round(score - penalty_points, 1),
        "penalty_points": penalty_points,
        "score": score,
        "headroom": round(max(0.0, 100 - min(total_score, 100)), 1),
        "capped": total_score > 100,
        "notes": notes or [],
    }


def _spread_stats(values: List[Tuple[str, float]]) -> Optional[Dict[str, Any]]:
    """min/max/spread/mean/coefficient of variation for (node, value) pairs; None if < 2."""
    if len(values) < 2:
        return None
    nums = [v for _, v in values]
    lo_node, lo = min(values, key=lambda nv: nv[1])
    hi_node, hi = max(values, key=lambda nv: nv[1])
    mean = sum(nums) / len(nums)
    variance = sum((v - mean) ** 2 for v in nums) / len(nums)
    cv = (variance ** 0.5) / mean if mean > 0 else None
    return {
        "min": round(lo, 1), "min_node": lo_node,
        "max": round(hi, 1), "max_node": hi_node,
        "spread": round(hi - lo, 1),
        "mean": round(mean, 1),
        "cv": None if cv is None else round(cv, 3),
        "nodes": len(nums),
    }


def cluster_spread(nodes: Dict[str, Any]) -> Dict[str, Any]:
    """How unevenly memory and CPU are spread across the online nodes.

    CPU uses :func:`recent_cpu` (the ~15-minute average scoring uses), memory the
    current reading. Offline nodes and nodes with no reading are left out; a metric
    with fewer than two readings is ``None`` (shown as a dash, never 0).

    Args:
        nodes: ``cluster_cache.json``'s ``nodes`` mapping.

    Returns:
        ``{"memory": stats|None, "cpu": stats|None, "online_nodes": int}``. Stats hold
        ``min``, ``max``, ``spread`` (max - min, percentage points), ``mean``, ``cv``
        (population std-dev / mean, ``None`` when the mean is 0), the node at each end
        and how many nodes were counted.
    """
    mem_vals: List[Tuple[str, float]] = []
    cpu_vals: List[Tuple[str, float]] = []
    online = 0
    for name, node in (nodes or {}).items():
        if not isinstance(node, dict) or node.get("status") != "online":
            continue
        online += 1
        label = node.get("name", name)
        m = node.get("metrics") or {}
        mem = m.get("current_mem", node.get("mem_percent"))
        if isinstance(mem, (int, float)) and not isinstance(mem, bool):
            mem_vals.append((label, float(mem)))
        cpu = recent_cpu(m) if ("recent_cpu" in m or "current_cpu" in m) else node.get("cpu_percent")
        if isinstance(cpu, (int, float)) and not isinstance(cpu, bool):
            cpu_vals.append((label, float(cpu)))
    return {
        "memory": _spread_stats(mem_vals),
        "cpu": _spread_stats(cpu_vals),
        "online_nodes": online,
    }

def balance_readings(nodes: Dict[str, Any], penalty_config: Optional[Dict[str, Any]] = None
                     ) -> Tuple[List[Tuple[str, float]], List[Tuple[str, float]]]:
    """Per-node (name, CPU) and (name, memory) readings the balance check compares.

    CPU is the time-weighted CPU re-expressed as a share of what anchored guests
    leave free (a node busy mostly with an anchored NAS is not imbalanced in any
    way a migration could fix). Memory is the current reading: it only changes
    when guests start, stop or move, so averaging it would misstate the gap.
    Only online nodes count. ``nodes`` should already carry ``anchored_cpu``
    (see :func:`annotate_anchored_load`); a missing value counts as 0.
    """
    cpus: List[Tuple[str, float]] = []
    mems: List[Tuple[str, float]] = []
    for name, node in (nodes or {}).items():
        if not isinstance(node, dict) or node.get("status") != "online":
            continue
        label = node.get("name", name)
        metrics = node.get("metrics", {}) or {}
        cpus.append((label, movable_cpu_share(weighted_cpu(metrics, penalty_config), node.get("anchored_cpu", 0))))
        mems.append((label, metrics.get("current_mem", 0)))
    return cpus, mems


def cluster_balance(nodes: Dict[str, Any], penalty_config: Optional[Dict[str, Any]],
                    cpu_threshold: float, mem_threshold: float) -> Dict[str, Any]:
    """How even the cluster is, judged the way the recommendation engine judges it.

    The engine calls the cluster balanced when the CPU gap and the memory gap
    (busiest minus quietest node) are both under ``cluster_convergence_threshold``
    and no node is over the CPU or memory threshold. ``score`` is 100 minus the
    larger gap, so a score at or above ``100 - threshold`` is balanced unless a
    node is over a limit.

    Args:
        nodes: node mapping with ``anchored_cpu`` set (see :func:`annotate_anchored_load`).
        penalty_config: saved penalty settings (time weights, convergence threshold).
        cpu_threshold / mem_threshold: the recommendation thresholds, in percent.

    Returns:
        ``{"score", "balanced", "threshold", "limits", "cpu", "memory", "over"}``. ``cpu`` and
        ``memory`` hold ``spread``, the node and value at each end and ``values``
        (node -> reading). ``score``, ``cpu`` and ``memory`` are ``None`` with fewer
        than two online nodes. ``over`` lists ``{"node", "metric", "value", "limit"}``.
    """
    cfg = _with_defaults(penalty_config)
    threshold = float(cfg.get("cluster_convergence_threshold", 8.0))
    cpus, mems = balance_readings(nodes, penalty_config)

    def side(values: List[Tuple[str, float]]) -> Optional[Dict[str, Any]]:
        stats = _spread_stats(values)
        if stats is None:
            return None
        return {"spread": stats["spread"], "max": stats["max"], "max_node": stats["max_node"],
                "min": stats["min"], "min_node": stats["min_node"],
                "values": {n: round(v, 1) for n, v in values}}

    cpu, mem = side(cpus), side(mems)
    limits = {"cpu": cpu_threshold, "memory": mem_threshold}
    over = ([{"node": n, "metric": "cpu", "value": round(v, 1), "limit": cpu_threshold}
             for n, v in cpus if v > cpu_threshold]
            + [{"node": n, "metric": "memory", "value": round(v, 1), "limit": mem_threshold}
               for n, v in mems if v > mem_threshold])
    if cpu is None or mem is None:
        return {"score": None, "balanced": None, "threshold": threshold, "limits": limits,
                "cpu": cpu, "memory": mem, "over": over}
    gap = max(cpu["spread"], mem["spread"])
    return {
        "score": round(max(0.0, 100.0 - gap)),
        "balanced": not over and cpu["spread"] < threshold and mem["spread"] < threshold,
        "threshold": threshold,
        "limits": limits,
        "cpu": cpu,
        "memory": mem,
        "over": over,
    }

# ---------------------------------------------------------------------------
# Migration risk scoring
# ---------------------------------------------------------------------------

def calculate_migration_risk(guest: Dict[str, Any], source_node: Dict[str, Any], target_node: Dict[str, Any], cluster_health: float = 100.0) -> Dict[str, Any]:
    """
    Calculate a risk score (0-100, lower is safer) for a migration.

    Evaluates risk factors:
    - Guest size (30%): Larger memory = longer migration, more downtime risk
    - I/O activity (25%): High disk I/O during migration increases failure chance
    - Storage complexity (20%): Multi-disk, snapshot presence
    - Network sensitivity (15%): High network I/O suggests latency-sensitive workload
    - Cluster health (10%): If cluster is stressed, migration adds load

    Returns a dict with risk_score, risk_level, and risk_factors.
    """
    risk_factors = []

    # Factor 1: Guest size risk (30%) — based on allocated memory
    guest_mem_gb = guest.get("mem_max_gb", 0)
    if guest_mem_gb >= 64:
        size_risk = 100
        size_detail = f"Very large guest ({guest_mem_gb:.0f} GB RAM) — long migration time"
    elif guest_mem_gb >= 32:
        size_risk = 75
        size_detail = f"Large guest ({guest_mem_gb:.0f} GB RAM) — extended migration time"
    elif guest_mem_gb >= 16:
        size_risk = 50
        size_detail = f"Medium guest ({guest_mem_gb:.0f} GB RAM)"
    elif guest_mem_gb >= 4:
        size_risk = 25
        size_detail = f"Small-medium guest ({guest_mem_gb:.1f} GB RAM)"
    else:
        size_risk = 10
        size_detail = f"Small guest ({guest_mem_gb:.1f} GB RAM) — quick migration"

    risk_factors.append({
        "factor": "guest_memory",
        "value": f"{guest_mem_gb:.1f} GB",
        "risk": _risk_label(size_risk),
        "risk_score": size_risk,
        "detail": size_detail,
    })

    # Factor 2: I/O activity risk (25%) — disk read/write rates
    disk_read = guest.get("disk_read_bps", 0) / (1024 ** 2)  # MB/s
    disk_write = guest.get("disk_write_bps", 0) / (1024 ** 2)  # MB/s
    total_disk_io = disk_read + disk_write

    if total_disk_io >= 100:
        io_risk = 100
        io_detail = f"Very high disk I/O ({total_disk_io:.0f} MB/s) — migration may stall"
    elif total_disk_io >= 50:
        io_risk = 75
        io_detail = f"High disk I/O ({total_disk_io:.0f} MB/s) — may extend migration"
    elif total_disk_io >= 20:
        io_risk = 50
        io_detail = f"Moderate disk I/O ({total_disk_io:.0f} MB/s)"
    elif total_disk_io >= 5:
        io_risk = 25
        io_detail = f"Low disk I/O ({total_disk_io:.1f} MB/s)"
    else:
        io_risk = 5
        io_detail = f"Minimal disk I/O ({total_disk_io:.1f} MB/s)"

    risk_factors.append({
        "factor": "disk_io",
        "value": f"{total_disk_io:.1f} MB/s",
        "risk": _risk_label(io_risk),
        "risk_score": io_risk,
        "detail": io_detail,
    })

    # Factor 3: Storage complexity (20%) — disk count, local disks, snapshots
    local_disks = guest.get("local_disks", {})
    disk_count = local_disks.get("disk_count", 1)
    has_snapshots = guest.get("snapshots", 0) > 0
    guest_type = guest.get("type", "VM")
    has_bind_mounts = guest.get("mount_points", {}).get("has_shared_mount", False)

    storage_risk = 10  # base
    storage_details = []

    if disk_count > 4:
        storage_risk = max(storage_risk, 80)
        storage_details.append(f"{disk_count} disks")
    elif disk_count > 2:
        storage_risk = max(storage_risk, 50)
        storage_details.append(f"{disk_count} disks")
    elif disk_count > 1:
        storage_risk = max(storage_risk, 30)
        storage_details.append(f"{disk_count} disks")

    if has_snapshots:
        storage_risk = min(100, storage_risk + 20)
        storage_details.append("has snapshots")

    if has_bind_mounts:
        storage_risk = min(100, storage_risk + 15)
        storage_details.append("bind mounts")

    storage_value = f"{disk_count} disk(s)"
    if storage_details:
        storage_value = ", ".join(storage_details)

    risk_factors.append({
        "factor": "storage",
        "value": storage_value,
        "risk": _risk_label(storage_risk),
        "risk_score": storage_risk,
        "detail": f"Storage complexity: {storage_value}",
    })

    # Factor 4: Network sensitivity (15%) — based on network I/O rates
    net_in = guest.get("net_in_bps", 0) / (1024 ** 2)  # MB/s
    net_out = guest.get("net_out_bps", 0) / (1024 ** 2)  # MB/s
    total_net = net_in + net_out

    if total_net >= 100:
        net_risk = 90
        net_detail = f"Very high network I/O ({total_net:.0f} MB/s) — latency-sensitive"
    elif total_net >= 50:
        net_risk = 65
        net_detail = f"High network I/O ({total_net:.0f} MB/s)"
    elif total_net >= 10:
        net_risk = 35
        net_detail = f"Moderate network I/O ({total_net:.1f} MB/s)"
    else:
        net_risk = 10
        net_detail = f"Low network I/O ({total_net:.1f} MB/s)"

    risk_factors.append({
        "factor": "network_io",
        "value": f"{total_net:.1f} MB/s",
        "risk": _risk_label(net_risk),
        "risk_score": net_risk,
        "detail": net_detail,
    })

    # Factor 5: Cluster health risk (10%) — stressed cluster = riskier migration
    if cluster_health < 30:
        cluster_risk = 90
        cluster_detail = "Cluster under heavy stress — migration adds load"
    elif cluster_health < 50:
        cluster_risk = 60
        cluster_detail = "Cluster moderately stressed"
    elif cluster_health < 70:
        cluster_risk = 30
        cluster_detail = "Cluster in fair health"
    else:
        cluster_risk = 10
        cluster_detail = "Cluster healthy — safe to migrate"

    risk_factors.append({
        "factor": "cluster_health",
        "value": f"{cluster_health:.0f}/100",
        "risk": _risk_label(cluster_risk),
        "risk_score": cluster_risk,
        "detail": cluster_detail,
    })

    # Weighted combination
    risk_score = round(
        size_risk * 0.30 +
        io_risk * 0.25 +
        storage_risk * 0.20 +
        net_risk * 0.15 +
        cluster_risk * 0.10,
        1,
    )

    # Determine risk level
    if risk_score <= 25:
        risk_level = "low"
    elif risk_score <= 50:
        risk_level = "moderate"
    elif risk_score <= 75:
        risk_level = "high"
    else:
        risk_level = "very_high"

    return {
        "risk_score": risk_score,
        "risk_level": risk_level,
        "risk_factors": risk_factors,
    }


def _risk_label(score: int) -> str:
    """Map a numeric risk score to a label."""
    if score <= 25:
        return "low"
    elif score <= 50:
        return "medium"
    elif score <= 75:
        return "high"
    return "very_high"


# ---------------------------------------------------------------------------
# Re-exports for backwards compatibility
# ---------------------------------------------------------------------------

# project_trend moved to proxbalance.forecasting
from proxbalance.forecasting import project_trend  # noqa: E402, F401

# analyze_workload_patterns moved to proxbalance.patterns
from proxbalance.patterns import analyze_workload_patterns  # noqa: E402, F401

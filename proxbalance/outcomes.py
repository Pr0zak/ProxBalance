"""
ProxBalance Migration Outcome Tracking (SQLite backend)

Captures pre-migration and post-migration metrics to measure
the actual impact of migrations and compare against predictions.

Multi-window verification:
  - 5 min: initial post-migration snapshot
  - 1 hour: short-term impact verification
  - 24 hours: sustained impact verification
"""

import json
import sys
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Union

from proxbalance.config_manager import read_cache_file
from proxbalance.constants import (
    BASE_PATH,
    OUTCOMES_FILE,
    MAX_OUTCOME_ENTRIES,
    POST_CAPTURE_DELAY_SECONDS,
    POST_CAPTURE_1H_SECONDS,
    POST_CAPTURE_24H_SECONDS,
)
from proxbalance.db import get_connection


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# Windowed verdict (method "window_v2"). A single reading before the move
# against one 24 h later mostly measured a spike passing: with no move at all,
# a node at 50%+ CPU is lower a day later most of the time. Instead compare
# day averages either side of the move, skip the first hour (the migration's
# own traffic), subtract what the untouched nodes did over the same day
# (drift), and check the relief against what the guest's own load predicts.
VERDICT_METHOD = "window_v2"
WINDOW_BEFORE_S = 24 * 3600
WINDOW_AFTER_START_S = 3600
WINDOW_AFTER_END_S = 24 * 3600
# Day averages of a node's CPU move by about this much from one day to the
# next with no migration at all (one standard deviation, measured on a real
# 5-node cluster). A change smaller than this can't be told from noise.
NOISE_POINTS = 8.0
CONCURRENT_GROUP_S = 1800    # moves off one node within 30 min share a verdict

def _extract_node_metrics_from_cache(nodes: Dict[str, Any], node_name: str) -> Dict[str, Any]:
    """Extract node metrics from cache data."""
    node = nodes.get(node_name, {})
    metrics = node.get("metrics", {})
    guests = node.get("guests", [])
    return {
        "cpu": round(metrics.get("current_cpu", node.get("cpu_percent", 0)), 2),
        "mem": round(metrics.get("current_mem", node.get("mem_percent", 0)), 2),
        "iowait": round(metrics.get("current_iowait", 0), 2),
        "guest_count": len(guests) if isinstance(guests, list) else 0,
    }


def _node_window_mean(conn, node_name: str, start_ts: float, end_ts: float) -> Optional[float]:
    """Sample-weighted mean CPU of a node over [start_ts, end_ts) from the metrics store."""
    rows = conn.execute(
        "SELECT ts, ts_start, ts_end, cpu, aggregated, sample_count, agg_stats FROM node_metrics "
        "WHERE node_name = ? AND ts >= ? AND ts < ?",
        (node_name, start_ts, end_ts),
    ).fetchall()
    # Enough of the window has to be covered, whatever the collection interval
    # (5 minutes to 2 hours): at least three readings spanning half of it.
    stamps = []
    for r in rows:
        stamps.append(r["ts_start"] if r["aggregated"] and r["ts_start"] else r["ts"])
        stamps.append(r["ts_end"] if r["aggregated"] and r["ts_end"] else r["ts"])
    if len(rows) < 3 or not stamps or max(stamps) - min(stamps) < 0.5 * (end_ts - start_ts):
        return None
    total = weight = 0.0
    for r in rows:
        if r["aggregated"]:
            try:
                avg = (json.loads(r["agg_stats"] or "{}").get("cpu") or {}).get("avg")
            except (json.JSONDecodeError, TypeError):
                avg = None
            w = r["sample_count"] or 1
        else:
            avg, w = r["cpu"], 1
        if avg is None:
            continue
        total += float(avg) * w
        weight += w
    return round(total / weight, 2) if weight else None


def window_verdict(conn, source: str, target: str, others: List[str], move_ts: float,
                   expected_relief: Optional[float]) -> Dict[str, Any]:
    """Judge a move on day averages, corrected for cluster-wide drift.

    Returns a dict with ``verdict`` (beneficial / neutral / harmful /
    inconclusive), the before/after means, ``drift``, ``relief`` (points of
    source CPU the move freed beyond drift), ``burden`` (points added to the
    target beyond drift) and ``expected_relief``.
    """
    b0, b1 = move_ts - WINDOW_BEFORE_S, move_ts
    a0, a1 = move_ts + WINDOW_AFTER_START_S, move_ts + WINDOW_AFTER_END_S
    src_b, src_a = _node_window_mean(conn, source, b0, b1), _node_window_mean(conn, source, a0, a1)
    tgt_b, tgt_a = _node_window_mean(conn, target, b0, b1), _node_window_mean(conn, target, a0, a1)
    out: Dict[str, Any] = {"method": VERDICT_METHOD, "source_before": src_b, "source_after": src_a,
                           "target_before": tgt_b, "target_after": tgt_a,
                           "expected_relief": expected_relief}
    if None in (src_b, src_a):
        out["verdict"] = "inconclusive"
        return out
    changes = []
    for n in others:
        nb, na = _node_window_mean(conn, n, b0, b1), _node_window_mean(conn, n, a0, a1)
        if nb is not None and na is not None:
            changes.append(na - nb)
    drift = round(sum(changes) / len(changes), 2) if changes else 0.0
    relief = round((src_b - src_a) + drift, 2)
    burden = round(((tgt_a - tgt_b) - drift), 2) if None not in (tgt_b, tgt_a) else None
    out.update({"drift": drift, "relief": relief, "burden": burden})
    # A move whose guest uses less than half the noise level can't show up in
    # the source's day average either way: say so instead of guessing.
    if expected_relief is not None and expected_relief < NOISE_POINTS / 2:
        out["verdict"] = "inconclusive"
        out["note"] = "too_small_to_measure"
        return out
    # Moved the problem: the target got busier because of the move and ended
    # above where the source started. A target that was already busy, with
    # no added load, is not the move's fault.
    moved_problem = burden is not None and burden >= NOISE_POINTS and tgt_a > src_b
    need = max(NOISE_POINTS, 0.5 * expected_relief) if expected_relief else NOISE_POINTS
    if relief <= -NOISE_POINTS or moved_problem:
        out["verdict"] = "harmful"
    elif relief >= need and not (tgt_a is not None and tgt_a > src_a + 10):
        out["verdict"] = "beneficial"
    else:
        out["verdict"] = "neutral"
    return out


def _row_to_outcome(row) -> Dict[str, Any]:
    """Convert a database row to the legacy outcome dict format."""
    def _parse_json(val):
        if val is None:
            return None
        try:
            return json.loads(val)
        except (json.JSONDecodeError, TypeError):
            return None

    return {
        "key": row["key"],
        "vmid": row["vmid"],
        "source_node": row["source_node"],
        "target_node": row["target_node"],
        "guest_type": row["guest_type"],
        "status": row["status"],
        "pre_migration": _parse_json(row["pre_migration_json"]),
        "post_5min": _parse_json(row["post_5min_json"]),
        "post_1h": _parse_json(row["post_1h_json"]),
        "post_24h": _parse_json(row["post_24h_json"]),
        "predicted_improvement": row["predicted_improvement"],
        "actual_improvement": _parse_json(row["actual_improvement_json"]),
        "sustained_improvement": _parse_json(row["sustained_improvement_json"]),
        "accuracy_pct": row["accuracy_pct"],
        "verdict": row["verdict"],
        "trend_evidence_snapshot": _parse_json(row["trend_evidence_json"]),
        "post_migration": _parse_json(row["post_migration_json"]),
    }


# ---------------------------------------------------------------------------
# Persistence helpers (kept for backward-compat re-exports in migrations.py)
# ---------------------------------------------------------------------------

def _load_migration_outcomes() -> List[Dict[str, Any]]:
    """Load migration outcomes from the database.

    Returns:
        list of outcome dicts (may be empty).
    """
    conn = get_connection()
    rows = conn.execute(
        "SELECT * FROM migration_outcomes ORDER BY id"
    ).fetchall()
    return [_row_to_outcome(dict(r)) for r in rows]


def _save_migration_outcomes(outcomes: List[Dict[str, Any]]) -> bool:
    """No-op for backward compatibility — all writes go through record/update functions."""
    return True


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def capture_pre_migration_snapshot(vmid: Union[int, str], source_node: str, target_node: str) -> Optional[Dict[str, Any]]:
    """Capture pre-migration node metrics from the cluster cache.

    Reads cluster_cache.json and extracts current CPU, memory, IOWait,
    and guest count for the source and target nodes.

    Args:
        vmid: The VM/CT ID being migrated.
        source_node: Name of the source node.
        target_node: Name of the target node.

    Returns:
        A snapshot dict, or None if cache data is unavailable.
    """
    cache_data = read_cache_file()
    if cache_data is None:
        print("Cannot capture pre-migration snapshot: no cache data", file=sys.stderr)
        return None

    nodes = cache_data.get("nodes", {})
    guest = (cache_data.get("guests") or {}).get(str(vmid)) or {}
    expected = None
    if guest and nodes.get(source_node):
        # Points of source-node CPU this guest's own load accounts for: what
        # moving it can free at most. Compared with the measured relief later.
        from proxbalance.scoring import guest_node_cpu_share
        expected = round(guest_node_cpu_share(guest, nodes[source_node]), 2)

    return {
        "timestamp": datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source_node": _extract_node_metrics_from_cache(nodes, source_node),
        "target_node": _extract_node_metrics_from_cache(nodes, target_node),
        "expected_cpu_relief": expected,
    }


def record_migration_outcome(vmid: Union[int, str], source_node: str, target_node: str, guest_type: str,
                             pre_snapshot: Optional[Dict[str, Any]], predicted_improvement: Optional[float] = None,
                             trend_evidence: Optional[Dict[str, Any]] = None) -> bool:
    """Save a pre-migration snapshot to the outcomes table.

    Creates an entry with multi-window status tracking.

    Args:
        vmid: The VM/CT ID.
        source_node: Name of the source node.
        target_node: Name of the target node.
        guest_type: 'VM' or 'CT'.
        pre_snapshot: Dict returned by :func:`capture_pre_migration_snapshot`.
        predicted_improvement: Optional predicted improvement value.
        trend_evidence: Optional trend evidence from the recommendation.

    Returns:
        True on success, False on failure.
    """
    if pre_snapshot is None:
        return False

    try:
        conn = get_connection()

        ts = pre_snapshot.get("timestamp", datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"))
        outcome_key = f"{vmid}_{ts}"

        trend_snapshot = None
        if trend_evidence:
            trend_snapshot = {
                "source_cpu_direction": trend_evidence.get("source_node_trend", {}).get("cpu_direction"),
                "target_cpu_direction": trend_evidence.get("target_node_trend", {}).get("cpu_direction"),
            }

        conn.execute(
            "INSERT OR IGNORE INTO migration_outcomes "
            "(key, vmid, source_node, target_node, guest_type, status, "
            " pre_migration_json, predicted_improvement, trend_evidence_json) "
            "VALUES (?, ?, ?, ?, ?, 'pending_5min', ?, ?, ?)",
            (outcome_key, vmid, source_node, target_node, guest_type,
             json.dumps(pre_snapshot),
             predicted_improvement,
             json.dumps(trend_snapshot) if trend_snapshot else None),
        )

        # Enforce max entries
        conn.execute(
            "DELETE FROM migration_outcomes WHERE id NOT IN "
            "(SELECT id FROM migration_outcomes ORDER BY id DESC LIMIT ?)",
            (MAX_OUTCOME_ENTRIES,),
        )
        conn.commit()
        return True

    except Exception as e:
        print(f"Error recording migration outcome: {e}", file=sys.stderr)
        return False


def update_post_migration_metrics(vmid: Optional[Union[int, str]] = None) -> Dict[str, Any]:
    """Capture post-migration metrics for pending outcomes using multi-window tracking.

    Checks three windows:
      - 5 min: initial verification (status: pending_5min -> pending_1h)
      - 1 hour: short-term verification (status: pending_1h -> pending_24h)
      - 24 hours: sustained verification (status: pending_24h -> completed)

    Args:
        vmid: If provided, only update outcomes for this specific guest.

    Returns:
        A summary dict with counts of updated and skipped entries.
    """
    conn = get_connection()
    cache_data = read_cache_file()

    if cache_data is None:
        return {"updated": 0, "skipped": 0, "error": "No cache data available"}

    nodes = cache_data.get("nodes", {})
    now = datetime.utcnow()
    updated = 0
    skipped = 0

    # Fetch pending outcomes
    query = "SELECT * FROM migration_outcomes WHERE status IN ('pending_5min', 'pending_1h', 'pending_24h', 'pending_post_capture')"
    params = []
    if vmid is not None:
        query += " AND vmid = ?"
        params.append(str(vmid))

    rows = conn.execute(query, params).fetchall()

    for row in rows:
        entry = dict(row)
        status = entry.get("status", "")

        # Get pre-migration data
        try:
            pre = json.loads(entry["pre_migration_json"]) if entry["pre_migration_json"] else {}
        except (json.JSONDecodeError, TypeError):
            pre = {}

        try:
            ts_str = pre.get("timestamp", "")
            entry_time = datetime.strptime(ts_str, "%Y-%m-%dT%H:%M:%SZ")
        except (ValueError, TypeError):
            skipped += 1
            continue

        elapsed = (now - entry_time).total_seconds()
        source_name = entry.get("source_node", "")
        target_name = entry.get("target_node", "")

        def _capture_snapshot(window_seconds: int) -> Dict[str, Any]:
            # A refresh that runs long after the window (e.g. the service was
            # down) measures "now", not the window. Flag it so consumers can
            # ignore it instead of trusting a months-late comparison.
            return {
                "timestamp": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "elapsed_seconds": int(elapsed),
                "late": elapsed > window_seconds * 2 + 1800,
                "source_node": _extract_node_metrics_from_cache(nodes, source_name),
                "target_node": _extract_node_metrics_from_cache(nodes, target_name),
            }

        # Handle legacy status
        if status == "pending_post_capture":
            status = "pending_5min"

        # 5 minute window
        if status == "pending_5min" and elapsed >= POST_CAPTURE_DELAY_SECONDS:
            snapshot = _capture_snapshot(POST_CAPTURE_DELAY_SECONDS)
            actual_imp = _calculate_improvement_dict(pre, snapshot)
            # Accuracy is judged on the 24 h window, not on 5 minutes that
            # include the migration's own traffic.
            accuracy = None

            conn.execute(
                "UPDATE migration_outcomes SET status = 'pending_1h', "
                "post_5min_json = ?, post_migration_json = ?, "
                "actual_improvement_json = ?, accuracy_pct = ? WHERE id = ?",
                (json.dumps(snapshot), json.dumps(snapshot),
                 json.dumps(actual_imp), accuracy, entry["id"]),
            )
            updated += 1
            continue

        # 1 hour window
        if status == "pending_1h" and elapsed >= POST_CAPTURE_1H_SECONDS:
            snapshot = _capture_snapshot(POST_CAPTURE_1H_SECONDS)
            conn.execute(
                "UPDATE migration_outcomes SET status = 'pending_24h', post_1h_json = ? WHERE id = ?",
                (json.dumps(snapshot), entry["id"]),
            )
            updated += 1
            continue

        # 24 hour window
        if status == "pending_24h" and elapsed >= POST_CAPTURE_24H_SECONDS:
            snapshot = _capture_snapshot(POST_CAPTURE_24H_SECONDS)
            sustained_imp = _calculate_improvement_dict(pre, snapshot)
            move_ts = entry_time.replace(tzinfo=timezone.utc).timestamp()  # stored as naive UTC
            others = [n for n, d in nodes.items()
                      if n not in (source_name, target_name) and d.get("status") == "online"]
            # Moves off the same node within 30 minutes can't be told apart:
            # they share one measurement, judged against their combined load.
            group = conn.execute(
                "SELECT pre_migration_json FROM migration_outcomes WHERE source_node = ? AND id != ?",
                (source_name, entry["id"]),
            ).fetchall()
            group_expected = pre.get("expected_cpu_relief")
            group_size = 1
            for g in group:
                try:
                    gp = json.loads(g["pre_migration_json"] or "{}")
                    gt = datetime.strptime(gp.get("timestamp", ""), "%Y-%m-%dT%H:%M:%SZ")
                except (ValueError, TypeError, json.JSONDecodeError):
                    continue
                if abs((gt - entry_time).total_seconds()) <= CONCURRENT_GROUP_S:
                    group_size += 1
                    if group_expected is not None and gp.get("expected_cpu_relief") is not None:
                        group_expected += gp["expected_cpu_relief"]
            judged = window_verdict(conn, source_name, target_name, others, move_ts, group_expected)
            judged["group_size"] = group_size
            verdict = judged["verdict"]
            if snapshot.get("late"):
                verdict = "inconclusive"  # measured long after the window: not this move's effect
            sustained_imp["window"] = judged
            accuracy = None
            exp, rel = judged.get("expected_relief"), judged.get("relief")
            if exp is not None and rel is not None and exp >= 1 and verdict != "inconclusive" and group_size == 1:
                accuracy = round(max(0.0, 100 - abs(rel - exp) / exp * 100), 1)
            conn.execute(
                "UPDATE migration_outcomes SET status = 'completed', "
                "post_24h_json = ?, sustained_improvement_json = ?, verdict = ?, accuracy_pct = ? WHERE id = ?",
                (json.dumps(snapshot), json.dumps(sustained_imp), verdict, accuracy, entry["id"]),
            )
            updated += 1
            continue

        skipped += 1

    conn.commit()
    return {"updated": updated, "skipped": skipped}


def rejudge_outcomes(conn=None) -> Dict[str, int]:
    """Re-judge completed outcomes with the windowed verdict from stored metrics.

    Older verdicts compared single readings (and some were taken weeks late),
    so they mostly measured spikes passing. The metrics store keeps 90 days,
    so those moves can be judged again the new way; moves older than that
    become "inconclusive" and are left out of learning.
    """
    conn = conn or get_connection()
    rows = [dict(r) for r in conn.execute(
        "SELECT id, source_node, target_node, pre_migration_json, sustained_improvement_json "
        "FROM migration_outcomes WHERE status = 'completed'").fetchall()]
    node_names = [r[0] for r in conn.execute("SELECT DISTINCT node_name FROM node_metrics").fetchall()]
    times = {}
    for r in rows:
        try:
            pre = json.loads(r["pre_migration_json"] or "{}")
            times[r["id"]] = (datetime.strptime(pre.get("timestamp", ""), "%Y-%m-%dT%H:%M:%SZ"), pre)
        except (ValueError, TypeError, json.JSONDecodeError):
            pass
    counts = {"rejudged": 0, "inconclusive": 0}
    for r in rows:
        if r["id"] not in times:
            continue
        when, pre = times[r["id"]]
        peers = [o for o in rows if o["id"] != r["id"] and o["source_node"] == r["source_node"] and o["id"] in times
                 and abs((times[o["id"]][0] - when).total_seconds()) <= CONCURRENT_GROUP_S]
        expected = pre.get("expected_cpu_relief")
        if expected is not None:
            for o in peers:
                e = times[o["id"]][1].get("expected_cpu_relief")
                expected = expected + e if e is not None else expected
        others = [n for n in node_names if n not in (r["source_node"], r["target_node"])]
        judged = window_verdict(conn, r["source_node"], r["target_node"], others,
                                when.replace(tzinfo=timezone.utc).timestamp(), expected)
        judged["group_size"] = 1 + len(peers)
        try:
            sustained = json.loads(r["sustained_improvement_json"] or "{}")
        except (json.JSONDecodeError, TypeError):
            sustained = {}
        sustained["window"] = judged
        exp, rel = judged.get("expected_relief"), judged.get("relief")
        accuracy = (round(max(0.0, 100 - abs(rel - exp) / exp * 100), 1)
                    if exp is not None and rel is not None and exp >= 1 and not peers
                    and judged["verdict"] != "inconclusive" else None)
        conn.execute(
            "UPDATE migration_outcomes SET verdict = ?, accuracy_pct = ?, sustained_improvement_json = ? WHERE id = ?",
            (judged["verdict"], accuracy, json.dumps(sustained), r["id"]),
        )
        counts["inconclusive" if judged["verdict"] == "inconclusive" else "rejudged"] += 1
    conn.commit()
    return counts


def _calculate_improvement_dict(pre: Dict[str, Any], post_snapshot: Dict[str, Any]) -> Dict[str, Any]:
    """Calculate improvement delta between pre and post snapshots."""
    pre_source_cpu = pre.get("source_node", {}).get("cpu", 0)
    post_source_cpu = post_snapshot.get("source_node", {}).get("cpu", 0)
    pre_source_mem = pre.get("source_node", {}).get("mem", 0)
    post_source_mem = post_snapshot.get("source_node", {}).get("mem", 0)

    return {
        "source_cpu_delta": round(pre_source_cpu - post_source_cpu, 2),
        "source_mem_delta": round(pre_source_mem - post_source_mem, 2),
    }


def _calculate_accuracy(predicted: Optional[float], actual_imp: Dict[str, Any]) -> Optional[float]:
    """Calculate prediction accuracy as a percentage."""
    if predicted is None or predicted == 0:
        return None
    try:
        predicted_val = float(predicted)
        actual_cpu_delta = actual_imp.get("source_cpu_delta", 0)
        if predicted_val != 0:
            accuracy = max(0, 100 - abs(actual_cpu_delta - predicted_val) / abs(predicted_val) * 100)
            return round(accuracy, 1)
    except (ValueError, TypeError):
        pass
    return None


def _determine_verdict_from_deltas(initial: Dict[str, Any], sustained: Dict[str, Any]) -> str:
    """Determine the overall migration verdict based on multi-window data.

    Returns one of: 'beneficial', 'neutral', 'harmful', 'inconclusive'.
    """
    if not initial or not sustained:
        return "inconclusive"

    initial_cpu = initial.get("source_cpu_delta", 0)
    sustained_cpu = sustained.get("source_cpu_delta", 0)

    # A migration is beneficial if it provided sustained CPU relief
    if sustained_cpu > 3:
        return "beneficial"
    elif sustained_cpu < -3:
        return "harmful"
    elif initial_cpu > 3 and sustained_cpu >= 0:
        return "beneficial"
    elif initial_cpu > 0 and sustained_cpu > -2:
        return "neutral"
    else:
        return "neutral"


# ---------------------------------------------------------------------------
# Outcome statistics (for confidence adjustment)
# ---------------------------------------------------------------------------

def get_outcome_statistics(source_node: Optional[str] = None,
                           target_node: Optional[str] = None,
                           lookback_count: int = 50) -> Dict[str, Any]:
    """Calculate aggregate outcome statistics for confidence adjustment.

    Args:
        source_node: If provided, filter to migrations from this node.
        target_node: If provided, filter to migrations to this node.
        lookback_count: Max number of recent completed outcomes to analyze.

    Returns:
        Dict with success_rate, avg_accuracy, avg_cpu_improvement, etc.
    """
    conn = get_connection()

    # Only verdicts from the windowed method; "inconclusive" ones (too old,
    # no data) say nothing about whether moves help.
    query = ("SELECT * FROM migration_outcomes WHERE status = 'completed' AND verdict IS NOT NULL "
             "AND verdict != 'inconclusive' AND sustained_improvement_json LIKE '%window_v2%'")
    params = []
    if source_node:
        query += " AND source_node = ?"
        params.append(source_node)
    if target_node:
        query += " AND target_node = ?"
        params.append(target_node)
    query += " ORDER BY id DESC LIMIT ?"
    params.append(lookback_count)

    rows = conn.execute(query, params).fetchall()

    if not rows:
        return {
            "total_completed": 0,
            "success_rate": None,
            "avg_accuracy_pct": None,
            "avg_cpu_improvement": None,
            "avg_sustained_cpu_improvement": None,
            "verdict_counts": {},
        }

    completed = [dict(r) for r in rows]

    beneficial = sum(1 for o in completed if o.get("verdict") == "beneficial")
    neutral = sum(1 for o in completed if o.get("verdict") == "neutral")
    harmful = sum(1 for o in completed if o.get("verdict") == "harmful")

    accuracies = [o["accuracy_pct"] for o in completed if o.get("accuracy_pct") is not None]

    cpu_improvements = []
    sustained_cpu = []
    for o in completed:
        try:
            ai = json.loads(o.get("actual_improvement_json", "{}") or "{}")
            if ai:
                cpu_improvements.append(ai.get("source_cpu_delta", 0))
        except (json.JSONDecodeError, TypeError):
            pass
        try:
            si = json.loads(o.get("sustained_improvement_json", "{}") or "{}")
            if si:
                sustained_cpu.append(si.get("source_cpu_delta", 0))
        except (json.JSONDecodeError, TypeError):
            pass

    total = len(completed)

    return {
        "total_completed": total,
        "success_rate": round((beneficial + neutral) / total * 100, 1) if total > 0 else None,
        "beneficial_rate": round(beneficial / total * 100, 1) if total > 0 else None,
        "avg_accuracy_pct": round(sum(accuracies) / len(accuracies), 1) if accuracies else None,
        "accuracy_count": len(accuracies),
        "avg_cpu_improvement": round(sum(cpu_improvements) / len(cpu_improvements), 2) if cpu_improvements else None,
        "avg_sustained_cpu_improvement": round(sum(sustained_cpu) / len(sustained_cpu), 2) if sustained_cpu else None,
        "verdict_counts": {
            "beneficial": beneficial,
            "neutral": neutral,
            "harmful": harmful,
            "inconclusive": sum(1 for o in completed if o.get("verdict") == "inconclusive"),
        },
    }


def get_migration_outcomes() -> List[Dict[str, Any]]:
    """Return all migration outcomes (public accessor).

    Returns:
        list of outcome dicts.
    """
    return _load_migration_outcomes()


def attach_guest_names(outcomes: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Add a ``guest_name`` field to each outcome (additive, best effort).

    Outcome rows only store the vmid. The name comes from the current cluster
    cache, falling back to the latest name recorded in migration_history for
    guests that have since been renamed away or destroyed. Rows already
    carrying a name are left alone; unknown guests get ``None``.

    Args:
        outcomes: outcome dicts as returned by ``_load_migration_outcomes``.

    Returns:
        The same list, each dict with ``guest_name`` set.
    """
    names: Dict[str, str] = {}
    try:
        cache = read_cache_file() or {}
        guests = cache.get("guests") or {}
        items = guests.values() if isinstance(guests, dict) else guests
        for g in items:
            if isinstance(g, dict) and g.get("vmid") is not None and g.get("name"):
                names[str(g["vmid"])] = str(g["name"])
    except Exception as e:  # noqa: BLE001 - names are a nicety, never fail the request
        print(f"attach_guest_names: cache read failed: {e}", file=sys.stderr)

    missing = {str(o.get("vmid")) for o in outcomes
               if not o.get("guest_name") and str(o.get("vmid")) not in names}
    if missing:
        try:
            conn = get_connection()
            placeholders = ",".join("?" for _ in missing)
            rows = conn.execute(
                "SELECT vmid, guest_name FROM migration_history "
                f"WHERE guest_name IS NOT NULL AND guest_name != '' AND CAST(vmid AS TEXT) IN ({placeholders}) "
                "ORDER BY id",
                tuple(missing),
            ).fetchall()
            for r in rows:  # ordered by id, so the latest name wins
                names[str(r["vmid"])] = r["guest_name"]
        except Exception as e:  # noqa: BLE001
            print(f"attach_guest_names: history lookup failed: {e}", file=sys.stderr)

    for o in outcomes:
        if not o.get("guest_name"):
            o["guest_name"] = names.get(str(o.get("vmid")))
    return outcomes

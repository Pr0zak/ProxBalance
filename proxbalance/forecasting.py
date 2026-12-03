"""
ProxBalance Forecasting Module (SQLite backend)

Provides trend projection using linear regression and generates proactive
migration recommendations based on predicted threshold crossings. Also
manages score history snapshots for time-series analysis.
"""

import json
import sys
import time
from typing import Any, Dict, List, Optional
from datetime import datetime, timezone, timedelta

from proxbalance.constants import (
    SCORE_HISTORY_FILE,
    SCORE_HISTORY_MAX_ENTRIES,
    SCORE_HISTORY_RETENTION_DAYS,
)
from proxbalance.scoring import calculate_node_health_score
from proxbalance.db import get_connection


def project_trend(values: List[float], timestamps: List[float], hours_ahead: float = 48) -> Dict[str, Any]:
    """
    Project a metric trend into the future using simple linear regression.

    Args:
        values: List of numeric metric values (e.g. CPU %, memory %).
        timestamps: List of corresponding Unix timestamps (seconds).
        hours_ahead: How many hours to project into the future (default 48).

    Returns a dict with:
        - current_value: Most recent value in the series.
        - projected_value: Predicted value at hours_ahead from now.
        - trend_rate_per_day: Units of change per day (positive = rising).
        - confidence: "high" | "medium" | "low" based on R² goodness of fit.
        - r_squared: Coefficient of determination (0-1).
    """
    n = len(values)
    if n < 2 or len(timestamps) < 2:
        last = values[-1] if values else 0.0
        return {
            "current_value": round(last, 2),
            "projected_value": round(last, 2),
            "trend_rate_per_day": 0.0,
            "confidence": "low",
            "r_squared": 0.0,
        }

    # Convert timestamps to hours relative to the first timestamp for numerical stability
    t0 = timestamps[0]
    x = [(t - t0) / 3600.0 for t in timestamps]  # hours since start
    y = list(values)

    # Simple linear regression: y = a + b*x
    sum_x = sum(x)
    sum_y = sum(y)
    sum_xy = sum(xi * yi for xi, yi in zip(x, y))
    sum_x2 = sum(xi * xi for xi in x)

    denominator = n * sum_x2 - sum_x * sum_x
    if abs(denominator) < 1e-12:
        # All x values are effectively the same — no trend determinable
        last = y[-1]
        return {
            "current_value": round(last, 2),
            "projected_value": round(last, 2),
            "trend_rate_per_day": 0.0,
            "confidence": "low",
            "r_squared": 0.0,
        }

    b = (n * sum_xy - sum_x * sum_y) / denominator  # slope (units per hour)
    a = (sum_y - b * sum_x) / n  # intercept

    # R² (coefficient of determination)
    y_mean = sum_y / n
    ss_tot = sum((yi - y_mean) ** 2 for yi in y)
    ss_res = sum((yi - (a + b * xi)) ** 2 for xi, yi in zip(x, y))

    if ss_tot < 1e-12:
        r_squared = 0.0  # All values are essentially the same
    else:
        r_squared = max(0.0, 1.0 - ss_res / ss_tot)

    # Confidence based on R²
    if r_squared >= 0.7:
        confidence = "high"
    elif r_squared >= 0.4:
        confidence = "medium"
    else:
        confidence = "low"

    # Current value (most recent data point)
    current_value = y[-1]

    # Projected value: extrapolate from the last timestamp by hours_ahead
    last_x = x[-1]
    projected_x = last_x + hours_ahead
    projected_value = a + b * projected_x

    # Trend rate per day (slope * 24 hours)
    trend_rate_per_day = b * 24.0

    return {
        "current_value": round(current_value, 2),
        "projected_value": round(projected_value, 2),
        "trend_rate_per_day": round(trend_rate_per_day, 2),
        "confidence": confidence,
        "r_squared": round(r_squared, 4),
    }


# Forecast chart: how far ahead a crossing still counts, and how many points
# of history the chart gets (the fit itself always uses every sample).
FORECAST_HORIZON_DAYS = 30
FORECAST_HISTORY_POINTS = 120

# A straight line fitted to N days of samples is projected at most this many
# times N days ahead: a one-day fit says nothing about next month.
HORIZON_WINDOW_MULTIPLE = 2

# The recommendation engine's own look-ahead (the alerts automation acts on).
ENGINE_HORIZON_HOURS = 48


def effective_horizon_days(window_days: float, max_days: float = FORECAST_HORIZON_DAYS) -> float:
    """How far ahead a fit over ``window_days`` of samples may be projected.

    Args:
        window_days: Time between the first and last sample, in days.
        max_days: The requested horizon.

    Returns:
        ``min(max_days, HORIZON_WINDOW_MULTIPLE * window_days)``, never negative.
    """
    return max(0.0, min(float(max_days), HORIZON_WINDOW_MULTIPLE * max(0.0, window_days)))


def projection_series(
    timestamps: List[float],
    values: List[float],
    rate_per_day: float,
    current: float,
    threshold: Optional[float],
    horizon_days: float = FORECAST_HORIZON_DAYS,
    max_points: int = FORECAST_HISTORY_POINTS,
) -> Dict[str, Any]:
    """Chart data for one node metric: history, the projected line and the crossing day.

    The projection is the trend fit's slope (``rate_per_day``) continued from
    ``current`` (the recent value the crossing estimate also starts from), so
    the dashed line, the headline and ``hours_to_threshold`` all agree.

    The horizon actually used is ``horizon_days`` shortened to
    ``HORIZON_WINDOW_MULTIPLE`` times the span of the samples
    (:func:`effective_horizon_days`), so a short history is not extrapolated
    a month ahead.

    Args:
        timestamps: Sample Unix timestamps (seconds), any order.
        values: Sample values (percent), parallel to ``timestamps``.
        rate_per_day: Fitted slope in percentage points per day.
        current: Recent value the projection starts from (at day 0 = last sample).
        threshold: The limit for this metric, or None when there is none.
        horizon_days: The longest horizon wanted, in days.
        max_points: History is averaged into at most this many points.

    Returns:
        Dict with ``history`` ([[days, value], ...], days <= 0 relative to the
        last sample), ``projection`` ([[0, current], [end_day, value]], clipped
        to 0-100 % and to the horizon), ``days_to_limit`` (set only when
        ``status`` is ``crossing``), ``days_to_full`` (days until the line
        reaches 100 %, None beyond the horizon), ``status`` (``crossing``,
        ``over_limit``, ``beyond_horizon``, ``not_rising`` or ``no_limit``),
        ``limit``, ``horizon_days`` (the horizon used), ``max_horizon_days``
        (the one asked for) and ``window_days`` (span of the samples).
    """
    pairs = sorted((t, v) for t, v in zip(timestamps, values) if t is not None and v is not None)
    history: List[List[float]] = []
    window_days = 0.0
    if pairs:
        last_ts = pairs[-1][0]
        span = last_ts - pairs[0][0]
        window_days = span / 86400
        width = span / max_points if span > 0 else 1.0
        buckets: Dict[int, List[float]] = {}
        for t, v in pairs:
            idx = min(int((last_ts - t) / width), max_points - 1)
            b = buckets.setdefault(idx, [0.0, 0.0, 0])
            b[0] += t
            b[1] += v
            b[2] += 1
        for idx in sorted(buckets, reverse=True):
            t_sum, v_sum, n = buckets[idx]
            history.append([round((t_sum / n - last_ts) / 86400, 3), round(v_sum / n, 2)])

    horizon = effective_horizon_days(window_days, horizon_days)

    days_to_limit = None
    if threshold is None:
        status = "no_limit"
    elif current >= threshold:
        status = "over_limit"
    elif rate_per_day <= 0:
        status = "not_rising"
    else:
        days = (threshold - current) / rate_per_day
        if days <= horizon:
            status = "crossing"
            # Below the limit means some time is left; never report 0.
            days_to_limit = max(round(days, 1), 0.1)
        else:
            status = "beyond_horizon"

    days_to_full = None
    end_day = horizon
    if rate_per_day > 0 and current < 100:
        full = (100 - current) / rate_per_day
        if full <= horizon:
            days_to_full = max(round(full, 1), 0.1)
        end_day = min(end_day, full)
    elif rate_per_day < 0 and current > 0:
        end_day = min(end_day, current / -rate_per_day)
    end_value = max(0.0, min(100.0, current + rate_per_day * end_day))

    return {
        "history": history,
        "projection": [[0, round(current, 2)], [round(end_day, 2), round(end_value, 2)]],
        "days_to_limit": days_to_limit,
        "days_to_full": days_to_full,
        "status": status,
        "limit": threshold,
        "horizon_days": round(horizon, 2),
        "max_horizon_days": horizon_days,
        "window_days": round(window_days, 2),
    }


# A straight-line fit this poor (r² < 0.4) is noise, not a trend: replayed on a
# real cluster such forecasts did no better than "it stays as it is now".
MIN_FORECAST_R2 = 0.4


def generate_forecast_recommendations(nodes: Dict[str, Any], score_history_data: List[Dict[str, Any]], cpu_threshold: float, mem_threshold: float) -> List[Dict[str, Any]]:
    """
    Generate forecast recommendations by projecting metric trends into the future.

    Reads historical score snapshots and uses linear regression to identify nodes
    whose CPU or memory metrics are trending toward their thresholds. Generates
    proactive warnings before the threshold is actually crossed. The look-ahead
    is ENGINE_HORIZON_HOURS, shortened to HORIZON_WINDOW_MULTIPLE times the
    span of the node's samples when the history is shorter than that.

    Args:
        nodes: Current node data dict.
        score_history_data: List of score history snapshot dicts.
        cpu_threshold: Current CPU threshold (e.g. 60.0).
        mem_threshold: Current memory threshold (e.g. 70.0).

    Returns:
        List of forecast dicts with type, node, metric, projections, and severity.
    """
    forecasts = []

    if not score_history_data or len(score_history_data) < 3:
        return forecasts

    # Filter to last 7 days of data
    now_ts = datetime.now(timezone.utc).timestamp()
    seven_days_ago = now_ts - (7 * 24 * 3600)

    recent_history = []
    for entry in score_history_data:
        ts_str = entry.get("timestamp", "")
        try:
            entry_dt = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
            if entry_dt.timestamp() >= seven_days_ago:
                recent_history.append((entry_dt.timestamp(), entry))
        except (ValueError, TypeError):
            continue

    if len(recent_history) < 3:
        return forecasts

    # Sort by timestamp
    recent_history.sort(key=lambda x: x[0])

    # Get all online, non-maintenance node names
    online_nodes = set()
    for node_name, node in nodes.items():
        if node.get("status") == "online":
            online_nodes.add(node_name)

    if not online_nodes:
        return forecasts

    # For each online node, extract CPU and memory time series
    for node_name in online_nodes:
        cpu_values = []
        cpu_timestamps = []
        mem_values = []
        mem_timestamps = []

        for ts, entry in recent_history:
            node_data = entry.get("nodes", {}).get(node_name)
            if not node_data:
                continue

            cpu_val = node_data.get("cpu")
            mem_val = node_data.get("mem")

            if cpu_val is not None:
                cpu_values.append(float(cpu_val))
                cpu_timestamps.append(ts)

            if mem_val is not None:
                mem_values.append(float(mem_val))
                mem_timestamps.append(ts)

        # Project CPU trend
        if len(cpu_values) >= 3:
            cpu_hours = 24 * effective_horizon_days(
                (cpu_timestamps[-1] - cpu_timestamps[0]) / 86400, ENGINE_HORIZON_HOURS / 24)
            cpu_projection = project_trend(cpu_values, cpu_timestamps, hours_ahead=cpu_hours)
            current_cpu = cpu_projection["current_value"]
            projected_cpu = cpu_projection["projected_value"]

            # Only generate forecast if currently below threshold but projected to cross
            if (current_cpu < cpu_threshold and projected_cpu >= cpu_threshold and cpu_projection["trend_rate_per_day"] > 0
                    and cpu_projection["r_squared"] >= MIN_FORECAST_R2):
                # Estimate hours until crossing
                rate_per_hour = cpu_projection["trend_rate_per_day"] / 24.0
                if rate_per_hour > 0:
                    hours_to_crossing = (cpu_threshold - current_cpu) / rate_per_hour
                else:
                    hours_to_crossing = 48.0  # fallback

                # Determine severity based on time to crossing
                if hours_to_crossing < 12:
                    severity = "critical"
                elif hours_to_crossing <= 36:
                    severity = "warning"
                else:
                    severity = "info"

                hours_display = round(hours_to_crossing)
                forecasts.append({
                    "type": "forecast",
                    "node": node_name,
                    "metric": "cpu",
                    "current_value": round(current_cpu, 1),
                    "threshold": cpu_threshold,
                    "projected_value": round(projected_cpu, 1),
                    "trend_rate_per_day": cpu_projection["trend_rate_per_day"],
                    "estimated_hours_to_crossing": round(hours_to_crossing, 1),
                    "confidence": cpu_projection["confidence"],
                    "r_squared": cpu_projection["r_squared"],
                    "message": f"CPU on {node_name} trending toward {cpu_threshold:.0f}% threshold — projected to cross in ~{hours_display} hours",
                    "severity": severity,
                })

        # Project memory trend
        if len(mem_values) >= 3:
            mem_hours = 24 * effective_horizon_days(
                (mem_timestamps[-1] - mem_timestamps[0]) / 86400, ENGINE_HORIZON_HOURS / 24)
            mem_projection = project_trend(mem_values, mem_timestamps, hours_ahead=mem_hours)
            current_mem = mem_projection["current_value"]
            projected_mem = mem_projection["projected_value"]

            # Only generate forecast if currently below threshold but projected to cross
            if (current_mem < mem_threshold and projected_mem >= mem_threshold and mem_projection["trend_rate_per_day"] > 0
                    and mem_projection["r_squared"] >= MIN_FORECAST_R2):
                # Estimate hours until crossing
                rate_per_hour = mem_projection["trend_rate_per_day"] / 24.0
                if rate_per_hour > 0:
                    hours_to_crossing = (mem_threshold - current_mem) / rate_per_hour
                else:
                    hours_to_crossing = 48.0  # fallback

                # Determine severity based on time to crossing
                if hours_to_crossing < 12:
                    severity = "critical"
                elif hours_to_crossing <= 36:
                    severity = "warning"
                else:
                    severity = "info"

                hours_display = round(hours_to_crossing)
                forecasts.append({
                    "type": "forecast",
                    "node": node_name,
                    "metric": "memory",
                    "current_value": round(current_mem, 1),
                    "threshold": mem_threshold,
                    "projected_value": round(projected_mem, 1),
                    "trend_rate_per_day": mem_projection["trend_rate_per_day"],
                    "estimated_hours_to_crossing": round(hours_to_crossing, 1),
                    "confidence": mem_projection["confidence"],
                    "r_squared": mem_projection["r_squared"],
                    "message": f"Memory on {node_name} trending toward {mem_threshold:.0f}% threshold — projected to cross in ~{hours_display} hours",
                    "severity": severity,
                })

    # Sort by severity (critical first) then by hours to crossing (soonest first)
    severity_order = {"critical": 0, "warning": 1, "info": 2}
    forecasts.sort(key=lambda f: (severity_order.get(f["severity"], 3), f["estimated_hours_to_crossing"]))

    return forecasts


def save_score_snapshot(nodes: Dict[str, Any], recommendations: List[Dict[str, Any]], penalty_cfg: Dict[str, Any]) -> None:
    """
    Save a point-in-time snapshot of per-node scores to the score_history table.

    Each snapshot records score, suitability, CPU%, and memory% for every
    online node, plus the cluster health and recommendation count.
    Keeps at most SCORE_HISTORY_MAX_ENTRIES entries (oldest trimmed first).
    """
    try:
        node_snapshots = {}
        online_scores = []

        for node_name, node in nodes.items():
            if node.get("status") != "online":
                continue
            metrics = node.get("metrics", {})
            score = calculate_node_health_score(node, metrics, penalty_config=penalty_cfg)
            suitability = round(max(0, 100 - min(score, 100)), 1)
            cpu = round(metrics.get("current_cpu", 0), 1)
            mem = round(metrics.get("current_mem", 0), 1)

            node_snapshots[node_name] = {
                "score": round(score, 2),
                "suitability": suitability,
                "cpu": cpu,
                "mem": mem,
            }
            online_scores.append(score)

        # Cluster health: average suitability across online nodes
        cluster_health = 0.0
        if online_scores:
            avg_score = sum(online_scores) / len(online_scores)
            cluster_health = round(max(0, 100 - avg_score), 1)

        timestamp = datetime.now(timezone.utc).isoformat()

        conn = get_connection()
        conn.execute(
            "INSERT INTO score_history (timestamp, nodes_json, cluster_health, recommendation_count) "
            "VALUES (?, ?, ?, ?)",
            (timestamp, json.dumps(node_snapshots), cluster_health, len(recommendations)),
        )

        # Time-based retention: keep last SCORE_HISTORY_RETENTION_DAYS days.
        # SCORE_HISTORY_MAX_ENTRIES is a safety belt for runaway cadences —
        # the time predicate is the source of truth for "how far back we go".
        cutoff = (datetime.now(timezone.utc) - timedelta(days=SCORE_HISTORY_RETENTION_DAYS)).isoformat()
        conn.execute("DELETE FROM score_history WHERE timestamp < ?", (cutoff,))
        conn.execute(
            "DELETE FROM score_history WHERE id NOT IN "
            "(SELECT id FROM score_history ORDER BY id DESC LIMIT ?)",
            (SCORE_HISTORY_MAX_ENTRIES,),
        )
        conn.commit()

    except Exception as e:
        print(f"Warning: Failed to save score snapshot: {e}", file=sys.stderr)


def get_score_history(limit: int = 720) -> List[Dict[str, Any]]:
    """Retrieve score history entries from the database.

    Returns a list of dicts matching the legacy JSON format:
    ``[{timestamp, nodes: {name: {score, suitability, cpu, mem}}, cluster_health, recommendation_count}]``

    Args:
        limit: Maximum number of entries to return (default 720).
    """
    conn = get_connection()
    rows = conn.execute(
        "SELECT timestamp, nodes_json, cluster_health, recommendation_count "
        "FROM score_history ORDER BY id DESC LIMIT ?",
        (limit,),
    ).fetchall()

    # Reverse to chronological order (oldest first)
    result = []
    for r in reversed(rows):
        try:
            nodes = json.loads(r["nodes_json"]) if r["nodes_json"] else {}
        except (json.JSONDecodeError, TypeError):
            nodes = {}
        result.append({
            "timestamp": r["timestamp"],
            "nodes": nodes,
            "cluster_health": r["cluster_health"],
            "recommendation_count": r["recommendation_count"],
        })
    return result


def get_score_history_bucketed(bucket_minutes: int, limit: int = 1000) -> List[Dict[str, Any]]:
    """Retrieve score history aggregated into fixed-size time buckets.

    Each returned row represents one bucket: the average cluster_health, summed
    recommendation count, and the average per-node suitability, cpu and mem across
    all raw samples in the bucket. Per-node averages power the stacked/per-node chart
    views; bucketing is done in Python because the per-node data is a JSON blob.

    Args:
        bucket_minutes: Bucket size in minutes (60 = hourly, 360 = 6h, 1440 = daily).
        limit: Max buckets to return (most recent N).
    """
    if bucket_minutes <= 0:
        return get_score_history(limit=limit)
    conn = get_connection()
    bucket_seconds = bucket_minutes * 60
    # Scan only the window the caller can get back (limit buckets), so a 1d
    # request doesn't parse a year of JSON. The row cap matches retention.
    since = (datetime.now(timezone.utc) - timedelta(seconds=bucket_seconds * (limit + 1))).isoformat()
    rows = conn.execute(
        "SELECT timestamp, nodes_json, cluster_health, recommendation_count "
        "FROM score_history WHERE cluster_health IS NOT NULL AND timestamp >= ? "
        "ORDER BY timestamp DESC LIMIT ?",
        (since, SCORE_HISTORY_MAX_ENTRIES),
    ).fetchall()

    buckets: Dict[int, Dict[str, Any]] = {}
    for r in rows:
        try:
            epoch = int(datetime.fromisoformat(r["timestamp"]).timestamp())
        except (ValueError, TypeError):
            continue
        key = epoch // bucket_seconds
        b = buckets.get(key)
        if b is None:
            b = {"ts_max": r["timestamp"], "ch_sum": 0.0, "ch_n": 0, "rec": 0, "n": 0, "nodes": {}}
            buckets[key] = b
        if r["cluster_health"] is not None:
            b["ch_sum"] += r["cluster_health"]
            b["ch_n"] += 1
        b["rec"] += r["recommendation_count"] or 0
        b["n"] += 1
        if r["timestamp"] > b["ts_max"]:
            b["ts_max"] = r["timestamp"]
        try:
            node_json = json.loads(r["nodes_json"]) if r["nodes_json"] else {}
        except (ValueError, TypeError):
            node_json = {}
        for name, nd in node_json.items():
            if not isinstance(nd, dict):
                continue
            # Per-node [sum, count] per field, averaged independently so a sample
            # missing cpu/mem doesn't drag the other fields' averages.
            acc = b["nodes"].setdefault(name, {})
            for field in ("suitability", "cpu", "mem"):
                v = nd.get(field)
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    fa = acc.setdefault(field, [0.0, 0])
                    fa[0] += v
                    fa[1] += 1

    result = []
    for key in sorted(buckets.keys())[-limit:]:
        b = buckets[key]
        nodes_avg = {}
        for name, acc in b["nodes"].items():
            if not acc.get("suitability"):
                continue
            nodes_avg[name] = {
                field: round(fa[0] / fa[1], 1) for field, fa in acc.items() if fa[1]
            }
        result.append({
            "timestamp": b["ts_max"],
            "nodes": nodes_avg,
            "cluster_health": round(b["ch_sum"] / b["ch_n"], 2) if b["ch_n"] else None,
            "recommendation_count": b["rec"],
            "sample_count": b["n"],
        })
    return result


# ---------------------------------------------------------------------------
# Forecast track record: each forecast is stored and, once its time has
# passed, scored against what the node actually did.
# ---------------------------------------------------------------------------

def _forecast_table(conn) -> None:
    conn.execute(
        "CREATE TABLE IF NOT EXISTS forecast_log ("
        " id INTEGER PRIMARY KEY AUTOINCREMENT, node TEXT, metric TEXT, made_at REAL,"
        " due_at REAL, threshold REAL, current_value REAL, projected_value REAL,"
        " r_squared REAL, outcome TEXT, peak_value REAL)"
    )


def record_forecasts(forecasts: List[Dict[str, Any]], now: Optional[float] = None) -> int:
    """Store new forecasts (one open forecast per node and metric at a time)."""
    from proxbalance.db import get_connection
    now = now if now is not None else time.time()
    conn = get_connection()
    _forecast_table(conn)
    added = 0
    for f in forecasts or []:
        hours = f.get("estimated_hours_to_crossing")
        if f.get("node") is None or f.get("metric") is None or hours is None:
            continue
        open_row = conn.execute(
            "SELECT 1 FROM forecast_log WHERE node = ? AND metric = ? AND outcome IS NULL",
            (f["node"], f["metric"]),
        ).fetchone()
        if open_row:
            continue
        conn.execute(
            "INSERT INTO forecast_log (node, metric, made_at, due_at, threshold, current_value, projected_value, r_squared) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (f["node"], f["metric"], now, now + float(hours) * 3600 * 1.25, f.get("threshold"),
             f.get("current_value"), f.get("projected_value"), f.get("r_squared")),
        )
        added += 1
    conn.commit()
    return added


def score_due_forecasts(now: Optional[float] = None) -> int:
    """Mark forecasts whose time has passed as came_true / missed from stored node metrics.

    A forecast "came true" when the node's hourly average reached the
    threshold before the due time (the forecast time plus 25%).
    """
    from proxbalance.db import get_connection
    now = now if now is not None else time.time()
    conn = get_connection()
    _forecast_table(conn)
    column = {"cpu": "cpu", "memory": "memory"}
    rows = conn.execute("SELECT * FROM forecast_log WHERE outcome IS NULL AND due_at <= ?", (now,)).fetchall()
    for r in rows:
        field = column.get(r["metric"])
        peak = None
        for s in conn.execute(
            "SELECT cpu, memory, aggregated, agg_stats FROM node_metrics WHERE node_name = ? AND ts >= ? AND ts < ?",
            (r["node"], r["made_at"], r["due_at"]),
        ).fetchall():
            if s["aggregated"]:
                try:
                    v = (json.loads(s["agg_stats"] or "{}").get(field) or {}).get("avg")
                except (ValueError, TypeError):
                    v = None
            else:
                v = s[field] if field else None
            if v is not None and (peak is None or v > peak):
                peak = v
        outcome = "unknown" if peak is None else ("came_true" if peak >= (r["threshold"] or 0) else "missed")
        conn.execute("UPDATE forecast_log SET outcome = ?, peak_value = ? WHERE id = ?", (outcome, peak, r["id"]))
    conn.commit()
    return len(rows)


def forecast_track_record(days: int = 90) -> Dict[str, Any]:
    """How the forecasts of the last ``days`` turned out: {made, came_true, missed, open}."""
    from proxbalance.db import get_connection
    conn = get_connection()
    _forecast_table(conn)
    since = time.time() - days * 86400
    counts = {"made": 0, "came_true": 0, "missed": 0, "open": 0}
    for (outcome, n) in conn.execute(
            "SELECT outcome, COUNT(*) FROM forecast_log WHERE made_at >= ? GROUP BY outcome", (since,)).fetchall():
        counts["made"] += n
        if outcome is None:
            counts["open"] += n
        elif outcome in counts:
            counts[outcome] += n
    return counts

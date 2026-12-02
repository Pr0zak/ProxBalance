"""
GPU usage per node, read from Prometheus.

The Proxmox API and its RRD history carry no GPU figures, so GPU load comes
from exporters on the nodes, scraped by a Prometheus server:

- NVIDIA: ``nvidia_gpu_exporter`` (``nvidia_smi_*`` series).
- Intel iGPU: ``contrib/gpu-exporters/intel_gpu_exporter.py``
  (``intel_gpu_*`` series, built on ``intel_gpu_top``).

Every series must carry a ``node`` label equal to the Proxmox node name; the
scrape job sets it (see ``docs/GPU.md``).

The collector calls :func:`attach_gpu_data` after the node RRD data is in.
It adds a ``gpu`` value (percent, 0-100) to each node trend point that
Prometheus has a sample for, and a ``gpu`` summary dict to each node that
reports a GPU. A point without a sample gets no ``gpu`` key at all, so the
chart shows a gap instead of a false 0. GPU data is display-only: scoring and
recommendations do not read it.
"""

import statistics
from urllib.parse import urlsplit
from typing import Any, Dict, List, Optional

import requests

# Busy share of the GPU as one 0..1 series per node: NVIDIA reports one
# utilisation figure, Intel one per engine (Render/3D, Video, ...), and the
# busiest engine stands for the GPU.
_BUSY_SELECTOR = '{__name__=~"nvidia_smi_utilization_gpu_ratio|intel_gpu_engine_busy_ratio"}'

# Prometheus refuses a range query with more than 11,000 points per series.
_MAX_POINTS = 11000

DEFAULT_TIMEOUT = 5.0


class PrometheusError(Exception):
    """A Prometheus query failed or returned an error status."""


def _shown(base_url: str) -> str:
    """The URL as it may appear in a message: scheme, host and port, never credentials."""
    parts = urlsplit(base_url)
    host = parts.hostname or ''
    return f"{parts.scheme}://{host}{':' + str(parts.port) if parts.port else ''}" if host else 'the Prometheus URL'


def _query(base_url: str, path: str, params: Dict[str, Any], timeout: float) -> List[Dict]:
    """Run one Prometheus HTTP API query and return ``data.result``.

    Raises:
        PrometheusError: On a transport error or a non-success status.
    """
    url = base_url.rstrip('/') + path
    # The messages are shown to the user under the Prometheus URL field, so
    # each says what happened in plain words; the exception chain keeps the detail.
    try:
        resp = requests.get(url, params=params, timeout=timeout)
    except requests.Timeout as e:
        raise PrometheusError(f"no answer from {_shown(base_url)} within {timeout:g} seconds") from e
    except requests.RequestException as e:
        raise PrometheusError(f"could not connect to {_shown(base_url)}") from e
    try:
        body = resp.json()
    except ValueError as e:
        raise PrometheusError(
            f"{_shown(base_url)} answered (HTTP {resp.status_code}), but not as a Prometheus server") from e
    if resp.status_code != 200 or body.get('status') != 'success':
        raise PrometheusError(f"Prometheus returned HTTP {resp.status_code} {body.get('error', '')}".strip())
    return body.get('data', {}).get('result', [])


def _instant_by_node(base_url: str, promql: str, timeout: float) -> Dict[str, float]:
    """``{node: value}`` for an instant query whose result is labelled by ``node``."""
    out = {}
    for row in _query(base_url, '/api/v1/query', {'query': promql}, timeout):
        node = row.get('metric', {}).get('node')
        try:
            out[node] = float(row['value'][1])
        except (KeyError, IndexError, TypeError, ValueError):
            continue
    return {n: v for n, v in out.items() if n}


def _rrd_step(times: List[int]) -> Optional[int]:
    """The sample spacing of one RRD timeframe, in seconds."""
    diffs = [b - a for a, b in zip(times, times[1:]) if b > a]
    return int(statistics.median(diffs)) if diffs else None


def busy_series(base_url: str, times: List[int], timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Dict[int, float]]:
    """GPU busy percent per node at the given RRD timestamps.

    Each value is the average over the RRD step ending at that timestamp, so
    a 30-minute point is the 30-minute mean like the CPU line next to it.

    Args:
        base_url: Prometheus base URL (``http://192.168.1.50:9090``).
        times: The timeframe's RRD timestamps (Unix seconds), any order.
        timeout: Per-request timeout in seconds.

    Returns:
        ``{node: {time: percent}}``; nodes and times without data are absent.
    """
    times = sorted(set(int(t) for t in times))
    step = _rrd_step(times)
    if not step:
        return {}
    start, end = times[0], times[-1]
    if (end - start) / step > _MAX_POINTS:
        start = end - step * (_MAX_POINTS - 1)
    promql = f'100 * max by (node) (avg_over_time({_BUSY_SELECTOR}[{step}s]))'
    rows = _query(base_url, '/api/v1/query_range',
                  {'query': promql, 'start': start, 'end': end, 'step': step}, timeout)
    out: Dict[str, Dict[int, float]] = {}
    for row in rows:
        node = row.get('metric', {}).get('node')
        if not node:
            continue
        series = out.setdefault(node, {})
        for ts, val in row.get('values', []):
            try:
                series[int(float(ts))] = round(float(val), 2)
            except (TypeError, ValueError):
                continue
    return out


def gpu_summary(base_url: str, timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Dict[str, Any]]:
    """Current GPU figures per node: name, vendor, load, memory, temperature, power.

    Keys a node's exporter does not report (Intel has no VRAM or temperature
    figure) are left out rather than set to 0.
    """
    out: Dict[str, Dict[str, Any]] = {}

    def put(node: str, key: str, value: Any) -> None:
        out.setdefault(node, {})[key] = value

    for row in _query(base_url, '/api/v1/query',
                      {'query': 'nvidia_smi_gpu_info or intel_gpu_info'}, timeout):
        m = row.get('metric', {})
        node = m.get('node')
        if not node or 'name' in out.get(node, {}):
            continue
        put(node, 'name', m.get('name') or 'GPU')
        put(node, 'vendor', 'nvidia' if m.get('__name__', '').startswith('nvidia') else 'intel')
        if m.get('driver_version'):
            put(node, 'driver', m['driver_version'])

    figures = {
        'util_percent': f'100 * max by (node) (avg_over_time({_BUSY_SELECTOR}[5m]))',
        'mem_used_bytes': 'max by (node) (nvidia_smi_memory_used_bytes)',
        'mem_total_bytes': 'max by (node) (nvidia_smi_memory_total_bytes)',
        'temperature_c': 'max by (node) (nvidia_smi_temperature_gpu)',
        'power_w': ('max by (node) (nvidia_smi_power_draw_watts)'
                    ' or max by (node) (intel_gpu_power_watts{domain="gpu"})'),
    }
    for key, promql in figures.items():
        for node, value in _instant_by_node(base_url, promql, timeout).items():
            if node in out:
                put(node, key, round(value, 2))
    return out


def attach_gpu_data(nodes: Dict[str, Dict], base_url: str,
                    timeout: float = DEFAULT_TIMEOUT) -> Dict[str, int]:
    """Add GPU history and current figures to the collected nodes, in place.

    Args:
        nodes: The collector's ``{node_name: node_data}``; each node's
            ``trend_data`` maps a timeframe name to a list of points with a
            ``time`` key.
        base_url: Prometheus base URL.
        timeout: Per-request timeout in seconds.

    Returns:
        ``{"nodes": n, "points": m}``: nodes with a GPU, trend points filled.

    Raises:
        PrometheusError: When Prometheus cannot be queried. Nothing is changed
            on the nodes before the summary query has succeeded.
    """
    summary = gpu_summary(base_url, timeout)
    for name, info in summary.items():
        if name in nodes:
            nodes[name]['gpu'] = info

    filled = 0
    timeframes = {tf for n in nodes.values() for tf in (n.get('trend_data') or {})}
    for tf in sorted(timeframes):
        times = [p['time'] for n in nodes.values()
                 for p in (n.get('trend_data') or {}).get(tf, []) if 'time' in p]
        if not times:
            continue
        by_node = busy_series(base_url, times, timeout)
        for name, series in by_node.items():
            for point in (nodes.get(name, {}).get('trend_data') or {}).get(tf, []):
                value = series.get(point.get('time'))
                if value is not None:
                    point['gpu'] = value
                    filled += 1
    return {'nodes': sum(1 for n in summary if n in nodes), 'points': filled}

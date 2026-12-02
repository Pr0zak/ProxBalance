"""GPU data from Prometheus: merged onto node trend points, gaps stay gaps."""

from unittest import mock

import pytest
import requests

from proxbalance import gpu_metrics
from proxbalance.gpu_metrics import PrometheusError, attach_gpu_data, busy_series, gpu_summary

URL = "http://prom:9090"
T0 = 1792970400


class _Resp:
    def __init__(self, result, status=200, ok=True):
        self.status_code = status
        self._body = {"status": "success" if ok else "error", "data": {"result": result}, "error": "bad query"}

    def json(self):
        return self._body


def _fake_prometheus(range_rows, instant):
    """``requests.get`` stand-in: range queries get ``range_rows``; instant
    queries are answered by the first ``instant`` key found in the PromQL."""
    calls = []

    def get(url, params=None, timeout=None):
        calls.append((url, dict(params or {})))
        q = params["query"]
        if url.endswith("/query_range"):
            return _Resp(range_rows)
        for key, rows in instant.items():
            if key in q:
                return _Resp(rows)
        return _Resp([])

    return get, calls


INFO = [
    {"metric": {"__name__": "nvidia_smi_gpu_info", "node": "pve2", "name": "NVIDIA GeForce GTX 1650",
                "driver_version": "615.71.10"}, "value": [T0, "1"]},
    {"metric": {"__name__": "intel_gpu_info", "node": "pve1", "name": "Alder Lake-N UHD Graphics"},
     "value": [T0, "1"]},
]
INSTANT = {
    "gpu_info": INFO,
    "avg_over_time": [{"metric": {"node": "pve2"}, "value": [T0, "37.5"]},
                      {"metric": {"node": "pve1"}, "value": [T0, "4"]}],
    "memory_used": [{"metric": {"node": "pve2"}, "value": [T0, "1073741824"]}],
    "memory_total": [{"metric": {"node": "pve2"}, "value": [T0, "4294967296"]}],
    "temperature": [{"metric": {"node": "pve2"}, "value": [T0, "52"]}],
    "power": [{"metric": {"node": "pve2"}, "value": [T0, "31.2"]}],
}


def _nodes():
    pts = lambda: [{"time": T0 + 60 * i, "cpu": 5.0} for i in range(3)]
    return {"pve2": {"trend_data": {"hour": pts()}},
            "pve1": {"trend_data": {"hour": pts()}},
            "pve3": {"trend_data": {"hour": pts()}}}


def test_attach_fills_points_and_leaves_gaps_absent():
    rows = [{"metric": {"node": "pve2"}, "values": [[T0, "10"], [T0 + 60, "20.456"]]},
            {"metric": {"node": "ghost"}, "values": [[T0, "99"]]}]
    get, calls = _fake_prometheus(rows, INSTANT)
    nodes = _nodes()
    with mock.patch.object(gpu_metrics.requests, "get", get):
        result = attach_gpu_data(nodes, URL)

    hour = nodes["pve2"]["trend_data"]["hour"]
    assert [p.get("gpu") for p in hour] == [10.0, 20.46, None]
    assert "gpu" not in hour[2], "a missing sample must not become 0"
    assert all("gpu" not in p for p in nodes["pve3"]["trend_data"]["hour"])
    assert "gpu" not in nodes["pve3"], "a node without an exporter gets no GPU summary"
    assert "ghost" not in nodes
    assert result == {"nodes": 2, "points": 2}

    rq = [p for u, p in calls if u.endswith("/query_range")][0]
    assert (rq["start"], rq["end"], rq["step"]) == (T0, T0 + 120, 60)
    assert "[60s]" in rq["query"] and "max by (node)" in rq["query"]


def test_summary_keeps_only_reported_figures():
    get, _ = _fake_prometheus([], INSTANT)
    with mock.patch.object(gpu_metrics.requests, "get", get):
        s = gpu_summary(URL)
    assert s["pve2"] == {"name": "NVIDIA GeForce GTX 1650", "vendor": "nvidia", "driver": "615.71.10",
                          "util_percent": 37.5, "mem_used_bytes": 1073741824.0,
                          "mem_total_bytes": 4294967296.0, "temperature_c": 52.0, "power_w": 31.2}
    assert s["pve1"] == {"name": "Alder Lake-N UHD Graphics", "vendor": "intel", "util_percent": 4.0}


def test_long_range_is_capped_to_prometheus_point_limit():
    get, calls = _fake_prometheus([], {})
    times = [T0 + 60 * i for i in range(20000)]
    with mock.patch.object(gpu_metrics.requests, "get", get):
        busy_series(URL, times)
    p = calls[0][1]
    assert (p["end"] - p["start"]) / p["step"] < 11000


def test_errors_raise_prometheus_error_and_leave_nodes_untouched():
    nodes = _nodes()
    with mock.patch.object(gpu_metrics.requests, "get", side_effect=requests.ConnectionError("refused")):
        with pytest.raises(PrometheusError):
            attach_gpu_data(nodes, URL)
    assert nodes == _nodes()

    get = lambda url, params=None, timeout=None: _Resp([], status=400, ok=False)
    with mock.patch.object(gpu_metrics.requests, "get", get):
        with pytest.raises(PrometheusError, match="HTTP 400"):
            gpu_summary(URL)


def test_error_messages_are_plain_and_hide_credentials():
    secret = "http://user:hunter2@prom.example:9090"
    with mock.patch.object(gpu_metrics.requests, "get", side_effect=requests.ConnectionError("refused")):
        with pytest.raises(PrometheusError, match="could not connect to http://prom.example:9090") as e:
            gpu_summary(secret)
    assert "hunter2" not in str(e.value)

    with mock.patch.object(gpu_metrics.requests, "get", side_effect=requests.Timeout("slow")):
        with pytest.raises(PrometheusError, match="no answer from http://prom.example:9090 within 5 seconds"):
            gpu_summary(secret, timeout=5)

    class _Html:
        status_code = 200

        def json(self):
            raise ValueError("not json")

    with mock.patch.object(gpu_metrics.requests, "get", lambda url, params=None, timeout=None: _Html()):
        with pytest.raises(PrometheusError, match="answered .HTTP 200., but not as a Prometheus server") as e:
            gpu_summary(secret)
    assert "hunter2" not in str(e.value)


def test_single_point_timeframe_is_skipped():
    get, calls = _fake_prometheus([], {})
    with mock.patch.object(gpu_metrics.requests, "get", get):
        assert busy_series(URL, [T0]) == {}
    assert calls == []


def _collector(config):
    import collector_api
    c = object.__new__(collector_api.ProxmoxAPICollector)
    c.config, c.nodes, c.perf_metrics, c.collection_errors = config, _nodes(), {}, []
    return c


def test_collector_skips_gpu_without_prometheus_url():
    c = _collector({})
    with mock.patch.object(gpu_metrics.requests, "get") as get:
        c._attach_gpu_data()
    get.assert_not_called()
    assert c.collection_errors == []


def test_collector_records_prometheus_failure_as_warning():
    c = _collector({"prometheus": {"url": URL}})
    with mock.patch.object(gpu_metrics.requests, "get", side_effect=requests.ConnectionError("refused")):
        c._attach_gpu_data()
    assert [e["call"] for e in c.collection_errors] == ["GPU metrics (Prometheus)"]
    assert c.nodes == _nodes()

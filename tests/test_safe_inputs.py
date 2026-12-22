"""Automation must not act on missing or old data, and balancing must not shuffle guests."""

import json
import time
from datetime import datetime, timedelta, timezone

import pytest

import automigrate
import collector_api
from proxbalance import db, distribution, migration_db, trend_analysis
from proxbalance.attention import data_age_problem


@pytest.fixture()
def collector(monkeypatch, tmp_path):
    def make(previous):
        cache = tmp_path / "cache.json"
        cache.write_text(json.dumps(previous))
        monkeypatch.setattr(collector_api, "CACHE_FILE", str(cache))
        return object.__new__(collector_api.ProxmoxAPICollector)
    return make


def info(vmid=101):
    return {"vmid": vmid, "tags": {"has_ignore": False, "exclude_groups": [], "all_tags": []}, "local_disks": {}}


def test_unread_config_keeps_the_previous_protections(collector):
    tags = {"has_ignore": True, "exclude_groups": ["exclude_dns"], "all_tags": ["ignore", "exclude_dns"]}
    c = collector({"guests": {"101": {"tags": tags, "local_disks": {"is_pinned": True}}}})
    g = info()
    c._apply_unread_config(g)
    assert g["tags"] == tags and g["local_disks"]["is_pinned"] and g["config_reused"]


def test_unread_config_of_an_unknown_guest_means_ignored(collector):
    g = info()
    collector({})._apply_unread_config(g)
    assert g["tags"]["has_ignore"] is True and g["config_unread"] is True
    # Still unread next time: the placeholder is not mistaken for real tags.
    again = info()
    collector({"guests": {"101": g}})._apply_unread_config(again)
    assert again["config_unread"] is True


def test_failed_history_reuses_recent_averages(collector):
    c = collector({"nodes": {"orion": {"history_at": time.time() - 600, "metrics": {"avg_cpu": 70, "has_historical": True}}}})
    c._rrd_failed().add(("orion", "day"))
    metrics = {"avg_cpu": 0, "has_historical": False}
    out = c._fill_missing_history("orion", metrics)
    assert metrics["avg_cpu"] == 70 and metrics["has_historical"] and "history_unavailable" not in out


@pytest.mark.parametrize("previous", [{}, {"history_at": 1, "metrics": {"avg_cpu": 70}}])
def test_failed_history_without_recent_averages_is_flagged(collector, previous):
    c = collector({"nodes": {"orion": previous}})
    c._rrd_failed().add(("orion", "week"))
    assert c._fill_missing_history("orion", {}) == {"history_unavailable": True}
    ok, why = automigrate.check_target_node_safety("orion", {}, {"nodes": {"orion": {"history_unavailable": True}}})
    assert ok is False and "history" in why


def test_data_age():
    now = time.time()
    at = lambda minutes: {"collected_at": datetime.fromtimestamp(now - minutes * 60, timezone.utc).isoformat()}
    cfg = {"collection_interval_minutes": 5}
    assert data_age_problem(at(14), cfg, now) is None
    assert data_age_problem(at(16), cfg, now) == "Cluster data is 16 min old"
    assert data_age_problem(at(16), cfg, now, min_age_s=1800) is None
    assert data_age_problem({}, cfg, now) is None


def test_moved_guest_is_on_its_new_node_for_the_next_check():
    cache = {"guests": {"101": {"node": "orion"}}, "nodes": {"orion": {"guests": [101, 102]}, "vega": {"guests": [103]}}}
    automigrate._note_move_in_cache(cache, 101, "orion", "vega")
    assert cache["guests"]["101"]["node"] == "vega"
    assert cache["nodes"]["orion"]["guests"] == [102] and cache["nodes"]["vega"]["guests"] == [103, 101]


# ---- guest-count balancing

def cluster(orion, vega, rigel=5, **vega_extra):
    nodes = {n: {"status": "online", "cpu_percent": 10, "mem_percent": 40, "total_mem_gb": 32}
             for n in ("orion", "vega", "rigel")}
    nodes["vega"].update(vega_extra)
    guests, vmid = {}, 100
    for name, count in (("orion", orion), ("vega", vega), ("rigel", rigel)):
        for _ in range(count):
            vmid += 1
            guests[str(vmid)] = {"vmid": vmid, "node": name, "status": "running", "type": "CT",
                                 "cpu_cores": 1, "mem_max_gb": 1}
    return nodes, guests


def targets(nodes, guests, **kw):
    return {c["target_node"] for c in distribution.find_distribution_candidates(nodes, guests, 2, **kw)}


def test_gap_of_two_is_left_alone():
    assert targets(*cluster(6, 4)) == set()
    assert targets(*cluster(7, 4)) == {"vega"}


@pytest.mark.parametrize("extra", [{"status": "offline"}, {"history_unavailable": True},
                                   {"cpu_percent": 80}, {"mem_percent": 69}])
def test_unfit_nodes_get_no_guests(extra):
    nodes, guests = cluster(9, 1, **extra)
    assert "vega" not in targets(nodes, guests, cpu_limit=60, mem_limit=70)


def test_maintenance_node_is_not_refilled():
    assert "vega" not in targets(*cluster(9, 0), maintenance_nodes={"vega"})


def test_recently_moved_guests_rest(monkeypatch, tmp_path):
    monkeypatch.setenv("PROXBALANCE_DB_PATH", str(tmp_path / "x.db"))
    db.close_all()
    db.init_db()
    now = datetime.now(timezone.utc)
    for vmid, days, source in ((101, 2, "rigel"), (102, 10, "vega"), (103, 10, "rigel")):
        migration_db.record_migration({"migration_id": f"m{vmid}", "vmid": vmid, "source_node": source,
                                       "target_node": "orion", "status": "completed", "dry_run": False,
                                       "timestamp": (now - timedelta(days=days)).isoformat()})
    limits = distribution.recent_move_limits()
    db.close_all()
    assert limits["resting"] == {"101"} and ("102", "vega") in limits["left"]
    nodes, guests = cluster(7, 4)
    movable = {c["guest_id"] for c in distribution.find_distribution_candidates(nodes, guests, 3, recent_moves=limits)}
    assert "101" not in movable and "102" not in movable and "103" in movable


def test_node_trend_is_computed_once_per_run(monkeypatch):
    calls = []
    monkeypatch.setattr(trend_analysis, "_compute_node_trends", lambda *a: calls.append(a[0]) or {"node": a[0]})
    with trend_analysis.shared_node_trends():
        for _ in range(5):
            trend_analysis.analyze_node_trends("orion")
        trend_analysis.analyze_node_trends("vega")
    assert calls == ["orion", "vega"]
    trend_analysis.analyze_node_trends("orion")
    assert len(calls) == 3

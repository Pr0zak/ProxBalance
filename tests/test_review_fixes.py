"""Regressions from the whole-UI design review: the What-If simulator must be
able to test unsaved simplified settings, and the trend headline's first
"mover" must be a trend with a usable fit."""

from flask import Flask

from proxbalance.routes import recommendations as rec_routes


def _client():
    app = Flask(__name__)
    app.register_blueprint(rec_routes.recommendations_bp)
    return app.test_client()


def test_simulate_needs_a_config_or_migration_settings():
    r = _client().post("/api/penalty-config/simulate", json={"cpu_threshold": 60})
    assert r.status_code == 400
    assert "migration_settings" in r.get_json()["error"]


def test_simulate_rejects_invalid_migration_settings():
    r = _client().post("/api/penalty-config/simulate", json={"migration_settings": {"sensitivity": 99}})
    assert r.status_code == 400
    assert r.get_json()["success"] is False


def test_simulate_maps_migration_settings_to_a_penalty_config(monkeypatch):
    """With draft simplified settings the route derives the penalty config
    itself, so it gets past validation to the data check (no cache here)."""
    monkeypatch.setattr(rec_routes, "read_cache", lambda: None)
    from proxbalance.settings_mapper import get_migration_settings
    draft = get_migration_settings({})
    r = _client().post("/api/penalty-config/simulate", json={"migration_settings": draft})
    assert r.status_code == 503, r.get_json()


def _trend(rate, confidence, direction="rising"):
    return {"rate_per_day": rate, "rate_display": f"{rate:+.1f}%/day", "direction": direction, "confidence": confidence}


def test_top_mover_prefers_a_trend_with_a_usable_fit(monkeypatch):
    from proxbalance import trend_analysis as ta
    nodes = {
        # steep but noise: must not lead the headline
        "noisy": {"overall_direction": "degrading", "cpu": _trend(10.6, "low"), "memory": _trend(0.1, "low")},
        # shallow but real; its memory fit is usable while its steeper CPU fit is not
        "steady": {"overall_direction": "warming", "cpu": _trend(5.0, "low"), "memory": _trend(1.2, "medium")},
    }
    monkeypatch.setattr(ta, "get_all_node_names", lambda: list(nodes))
    monkeypatch.setattr(ta, "analyze_node_trends", lambda name, *a, **k: nodes[name])
    movers = ta.get_cluster_trend_summary()["top_movers"]
    assert [(m["node"], m["metric"], m["confidence"]) for m in movers] == [
        ("steady", "memory", "medium"), ("noisy", "cpu", "low")]


def test_cluster_direction_ignores_trends_without_a_usable_fit(monkeypatch):
    from proxbalance import trend_analysis as ta
    noisy = {"overall_direction": "degrading",
             "cpu": _trend(10.6, "low", "sustained_increase"), "memory": _trend(0.1, "low", "stable")}
    monkeypatch.setattr(ta, "get_all_node_names", lambda: ["a"])
    monkeypatch.setattr(ta, "analyze_node_trends", lambda name, *a, **k: noisy)
    assert ta.get_cluster_trend_summary()["cluster_direction"] == "unclear"

    real = {"overall_direction": "warming",
            "cpu": _trend(2.0, "high", "rising"), "memory": _trend(0.1, "low", "sustained_increase")}
    monkeypatch.setattr(ta, "analyze_node_trends", lambda name, *a, **k: real)
    assert ta.get_cluster_trend_summary()["cluster_direction"] == "warming"


def _node(name, cpu, mem):
    return {"name": name, "status": "online", "cpu_percent": cpu, "mem_percent": mem, "cpu_cores": 8,
            "metrics": {"current_cpu": cpu, "current_mem": mem, "avg_cpu": cpu, "avg_mem": mem,
                        "avg_cpu_week": cpu, "avg_mem_week": mem, "current_iowait": 1, "avg_iowait": 1}}


def test_simulate_with_saved_settings_reports_no_change_and_with_edits_runs(monkeypatch):
    """Unedited simplified settings map to the saved config, so the simulator
    must not invent a difference; an edited draft is accepted and simulated."""
    from proxbalance.settings_mapper import get_migration_settings, map_simplified_to_penalty_config
    saved = get_migration_settings({})
    cache = {"nodes": {"a": _node("a", 85, 60), "b": _node("b", 10, 20)},
             "guests": {"101": {"vmid": 101, "name": "g", "node": "a", "status": "running", "type": "CT",
                                "cpu_cores": 2, "cpu_current": 40, "mem_used_gb": 2.0, "mem_max_gb": 4.0, "tags": {}}}}
    monkeypatch.setattr(rec_routes, "read_cache", lambda: cache)
    monkeypatch.setattr(rec_routes, "load_penalty_config", lambda: map_simplified_to_penalty_config(saved))

    same = _client().post("/api/penalty-config/simulate", json={"migration_settings": saved}).get_json()
    assert same["success"] is True, same
    assert same["proposed_count"] == same["current_count"]
    assert same["changes"] == []

    draft = {**saved, "sensitivity": 3 if saved.get("sensitivity") != 3 else 1}
    r = _client().post("/api/penalty-config/simulate", json={"migration_settings": draft})
    assert r.status_code == 200 and r.get_json()["success"] is True

"""Suggestion reasons state the facts plainly (no "should move … because")."""

from proxbalance.recommendation_analysis import build_structured_reason


def _node(name, cpu, mem, **extra):
    return {"name": name, "metrics": {"current_cpu": cpu, "current_mem": mem, **extra}}


def test_memory_reason_is_plain():
    r = build_structured_reason({"name": "k8s-worker-1"}, _node("lyra", 41, 80, mem_trend="rising"),
                                _node("cygnus", 11, 16), {}, None, False, {})
    assert r["summary"] == "lyra at 80% memory and 41% CPU, memory rising; cygnus at 11% CPU and 16% memory"


def test_cpu_reason_names_unmovable_share():
    src = {**_node("draco", 72, 56), "anchored_cpu": 12}
    r = build_structured_reason({"name": "web"}, src, _node("vega", 15, 37), {}, None, False, {})
    assert r["summary"] == "draco at 72% CPU (12% unmovable) and 56% memory; vega at 15% CPU and 37% memory"


def test_iowait_and_maintenance_reasons():
    r = build_structured_reason({"name": "db"}, _node("vega", 20, 30, current_iowait=25),
                                _node("orion", 20, 30), {}, None, False, {}, is_iowait_triggered=True)
    assert r["summary"] == "vega IOWait 25%; orion at 20% CPU and 30% memory"
    m = build_structured_reason({"name": "db"}, _node("lyra", 1, 1), _node("orion", 1, 1), {}, None, True, {})
    assert m["summary"] == "lyra is in maintenance"


def test_risk_factor_details_state_values():
    from proxbalance.scoring import calculate_migration_risk
    guest = {"type": "VM", "mem_max_gb": 24, "disk_read_bps": 0, "disk_write_bps": 0}
    risk = calculate_migration_risk(guest, {}, {}, cluster_health=42)
    details = [f.get("detail", "") for f in risk.get("risk_factors", [])]
    joined = " | ".join(details)
    for word in ("Very large", "Moderate", "stressed", "heavy stress"):
        assert word not in joined
    assert "Cluster health 42/100" in joined


def test_rollback_detail_has_no_quotes_or_severity():
    from proxbalance import migrations
    src = open(migrations.__file__).read()
    assert "critically loaded" not in src
    assert "moderately loaded" not in src
    assert "Original node '" not in src

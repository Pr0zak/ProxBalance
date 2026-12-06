"""Rollback capacity check: reads mem_percent, and unknown capacity is not reported as safe."""
from datetime import datetime, timezone

import pytest

from proxbalance import db, migration_db
from proxbalance import migrations


@pytest.fixture
def history(tmp_path, monkeypatch):
    monkeypatch.setenv("PROXBALANCE_DB_PATH", str(tmp_path / "pb.db"))
    if hasattr(db._local, "conn"):
        del db._local.conn
    db.init_db()
    migration_db.record_migration({
        "id": "m1", "vmid": 101, "name": "web", "type": "VM", "source_node": "a", "target_node": "b",
        "status": "completed", "timestamp": datetime.now(timezone.utc).isoformat(),
    })
    yield
    db._local.conn.close()
    del db._local.conn


def _cache(monkeypatch, node_a):
    monkeypatch.setattr(migrations, "read_cache_file", lambda: {"nodes": {"a": node_a}})


def test_memory_reading_uses_cache_key(history, monkeypatch):
    _cache(monkeypatch, {"status": "online", "cpu_percent": 20, "mem_percent": 97})
    info = migrations.get_rollback_info(101, config={})
    assert info["available"] is True
    assert info["rollback_safe"] is False
    assert "memory 97%" in info["detail"]


def test_missing_metrics_are_not_safe(history, monkeypatch):
    _cache(monkeypatch, {"status": "online", "cpu_percent": 20})
    info = migrations.get_rollback_info(101, config={})
    assert info["available"] is True
    assert info["rollback_safe"] is False
    assert "could not be checked" in info["detail"]
    assert "memory" in info["detail"]


def test_bad_metric_value_is_not_safe(history, monkeypatch):
    _cache(monkeypatch, {"status": "online", "cpu_percent": "n/a", "mem_percent": 40})
    info = migrations.get_rollback_info(101, config={})
    assert info["rollback_safe"] is False
    assert "could not be checked" in info["detail"]


def test_known_capacity_is_safe(history, monkeypatch):
    _cache(monkeypatch, {"status": "online", "cpu_percent": 20, "mem_percent": 40})
    info = migrations.get_rollback_info(101, config={})
    assert info["rollback_safe"] is True
    assert "memory 40%" in info["detail"]

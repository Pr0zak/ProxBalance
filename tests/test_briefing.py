"""GET /api/briefing: the cluster in a few kilobytes."""
import json

import pytest
from flask import Flask

from proxbalance import config_manager, db
from proxbalance.routes import analysis

CACHE = {
    "collected_at": "2099-01-01T00:00:00+00:00",
    "nodes": {
        "n1": {"status": "online", "cpu_percent": 45, "mem_percent": 40, "cpu_cores": 4,
               "metrics": {"recent_cpu": 45, "current_iowait": 1}},
        "n2": {"status": "online", "cpu_percent": 10, "mem_percent": 30, "cpu_cores": 4,
               "metrics": {"recent_cpu": 10, "current_iowait": 0}},
    },
    "guests": {"101": {"name": "web", "node": "n1", "status": "running", "cpu_avg_hour": 20, "cpu_cores": 1}},
}


class _Cache:
    def get(self):
        return CACHE


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("PROXBALANCE_DB_PATH", str(tmp_path / "pb.db"))
    db.close_all()
    db.init_db()
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"proxmox_host": "h", "automated_migrations": {"enabled": True}}))
    monkeypatch.setattr(config_manager, "CONFIG_FILE", str(cfg))
    monkeypatch.setattr(analysis, "CONFIG_FILE", str(cfg))
    app = Flask(__name__)
    app.register_blueprint(analysis.analysis_bp)
    app.config["cache_manager"] = _Cache()
    yield app.test_client()
    db.close_all()


def test_briefing_is_small_and_splits_cpu(client):
    r = client.get("/api/briefing")
    assert r.status_code == 200
    body = r.get_json()
    assert len(r.data) < 6000
    n1 = next(n for n in body["nodes"] if n["name"] == "n1")
    assert n1["cpu_host"] == 40.0  # 45% node, 5 points from the one guest
    assert any(i["kind"] == "host_load" for i in body["attention"])
    assert body["automation"]["enabled"] is True

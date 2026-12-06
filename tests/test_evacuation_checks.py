"""The evacuation plan and the guest panel's target list apply the same HA rule
and live-move checks as execution.

Cluster: VM 101 runs on orion. An HA negative resource-affinity rule keeps it
apart from VM 102, which runs on vega. rigel's QEMU is older than 101's running
machine type, so a live move there fails. deneb is allowed. vega and rigel are
the least loaded, so without the checks either would be picked.
"""

import json
from unittest import mock

import pytest
from flask import Flask

from proxbalance import evacuation
from proxbalance.scoring import DEFAULT_PENALTY_CONFIG

HA = {
    "source": "rules",
    "rules": [{"id": "apart", "type": "resource-affinity", "affinity": "negative",
               "resources": ["vm:101", "vm:102"]}],
    "groups": {},
    "resources": {"vm:101": {"state": "started", "node": "orion", "group": None},
                  "vm:102": {"state": "started", "node": "vega", "group": None}},
}


def _node(cpu, mem, qemu, guests=()):
    return {"status": "online", "cpu_percent": cpu, "mem_percent": mem, "total_mem_gb": 64,
            "guests": list(guests), "versions": {"qemu": qemu}}


def _cache():
    return {
        "nodes": {
            "orion": _node(50, 50, "10.1.0", [101]),
            "vega": _node(5, 5, "10.1.0", [102]),
            "rigel": _node(6, 6, "9.2.0"),
            "deneb": _node(40, 40, "10.1.0"),
        },
        "guests": {
            "101": {"vmid": 101, "name": "web", "type": "VM", "status": "running", "node": "orion",
                    "running_machine": "pc-q35-10.1+pve0", "mem_max_gb": 2, "mem_used_gb": 1},
            "102": {"vmid": 102, "name": "db", "type": "VM", "status": "running", "node": "vega"},
        },
        "ha_rules": HA,
    }


def _proxmox():
    proxmox = mock.MagicMock()
    proxmox.nodes.return_value.storage.get.return_value = []
    proxmox.nodes.return_value.qemu.return_value.config.get.return_value = {"name": "web"}
    proxmox.nodes.return_value.qemu.return_value.status.current.get.return_value = {"status": "running"}
    return proxmox


# ---------------------------------------------------------------- evacuation plan

@pytest.fixture()
def evac_client(monkeypatch, tmp_path):
    from proxbalance.routes import evacuation as routes
    cache = tmp_path / "cache.json"
    cache.write_text(json.dumps(_cache()))
    monkeypatch.setattr(evacuation, "CACHE_FILE", str(cache))
    monkeypatch.setattr(evacuation, "fetch_ha_data", lambda p: HA)
    monkeypatch.setattr(routes, "load_config", lambda: {})
    monkeypatch.setattr(routes, "get_proxmox_client", lambda *a, **k: _proxmox())
    app = Flask(__name__)
    app.register_blueprint(routes.evacuation_bp)
    client = app.test_client()

    def plan(**body):
        resp = client.post("/api/nodes/evacuate", json={"node": "orion", **body})
        assert resp.status_code == 200, resp.get_json()
        (entry,) = resp.get_json()["plan"]
        return entry
    return plan


def test_evacuation_plan_skips_ha_and_live_blocked_nodes(evac_client):
    entry = evac_client()
    assert entry["skipped"] is False
    assert entry["target"] == "deneb"


def test_evacuation_plan_pick_refused_by_ha_rule(evac_client):
    entry = evac_client(guest_targets={"101": "vega"})
    assert entry["skipped"] is True and entry["target"] is None
    assert entry["skip_reason"].startswith("vega: HA rule 'apart' keeps this guest apart from VM 102 (db)")


def test_evacuation_plan_pick_refused_by_live_move_check(evac_client):
    entry = evac_client(guest_targets={"101": "rigel"})
    assert entry["skipped"] is True and entry["live_move_blocked"] is True
    assert entry["skip_reason"].startswith("Cannot live-migrate to rigel: QEMU 9.2.0")


def test_evacuation_plan_allowed_pick_is_kept(evac_client):
    entry = evac_client(guest_targets={"101": "deneb"})
    assert entry["skipped"] is False and entry["target"] == "deneb"


# ---------------------------------------------------------------- guest panel targets

@pytest.fixture()
def options(monkeypatch):
    from proxbalance import config_manager
    from proxbalance.routes import recommendations as routes

    def no_client(*a, **k):
        raise ValueError("no client in tests")
    monkeypatch.setattr(config_manager, "get_proxmox_client", no_client)
    monkeypatch.setattr(routes, "load_config", lambda: {})
    monkeypatch.setattr(routes, "load_penalty_config", lambda: dict(DEFAULT_PENALTY_CONFIG))
    cache_manager = mock.MagicMock()
    cache_manager.get.return_value = _cache()
    app = Flask(__name__)
    app.register_blueprint(routes.recommendations_bp)
    app.config["cache_manager"] = cache_manager
    resp = app.test_client().post("/api/guest/101/migration-options", json={})
    assert resp.status_code == 200, resp.get_json()
    return {o["node"]: o for o in resp.get_json()["options"]}


def test_target_refused_by_ha_rule_is_blocked(options):
    vega = options["vega"]
    assert vega["disqualified"] is True and vega["suitable"] is False
    assert vega["reason"] == "HA rule 'apart' keeps this guest apart from VM 102 (db), which runs on vega"


def test_target_refused_by_live_move_check_is_blocked(options):
    rigel = options["rigel"]
    assert rigel["disqualified"] is True and rigel["suitable"] is False
    assert rigel["reason"].startswith("QEMU 9.2.0")


def test_allowed_target_is_still_offered(options):
    deneb = options["deneb"]
    assert deneb["disqualified"] is False
    assert deneb["suitability_rating"] > 0

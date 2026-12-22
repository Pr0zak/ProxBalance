"""POST /api/automigrate/run refuses to start while a migration is in flight."""

import subprocess

import pytest
from flask import Flask, jsonify

from proxbalance.routes import automation


@pytest.fixture()
def client():
    app = Flask(__name__)
    app.register_blueprint(automation.automation_bp)
    return app.test_client()


def test_run_now_blocked_by_inflight_migration(client, monkeypatch):
    def fake_status():
        return jsonify({"success": True, "in_progress_migrations": [
            {"name": "web01", "vmid": 101, "source_node": "orion", "target_node": "rigel"}]})
    monkeypatch.setattr(automation, "get_automigrate_status", fake_status)
    started = []
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **k: started.append(a))

    resp = client.post("/api/automigrate/run")

    assert resp.status_code == 409
    assert "web01 (101) is currently migrating from orion to rigel" in resp.get_json()["error"]
    assert started == []


def test_run_now_asks_again_when_the_page_did_not_know_it_was_live(client, monkeypatch):
    monkeypatch.setattr(automation, "_inflight_migration_error", lambda: None)
    started = []
    monkeypatch.setattr(automation, "_spawn_automigrate", lambda: started.append(1) or (None, "stub"))
    auto = {"enabled": True, "dry_run": False}
    monkeypatch.setattr(automation, "load_config", lambda: {"automated_migrations": auto})

    resp = client.post("/api/automigrate/run", json={"expect_live": False})
    assert resp.status_code == 409 and resp.get_json()["needs_confirmation"] is True
    assert started == []

    # Confirmed, or no statement at all (scripts): it starts.
    client.post("/api/automigrate/run", json={"expect_live": True})
    client.post("/api/automigrate/run")
    # Still in dry run: nothing to confirm.
    auto["dry_run"] = True
    client.post("/api/automigrate/run", json={"expect_live": False})
    assert len(started) == 3

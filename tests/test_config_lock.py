"""config.json writes: one lock, private temp files, mode 600; and what the API serves."""

import json
import os
import subprocess
import sys
import threading

import pytest

from proxbalance import config_manager as cm

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


@pytest.fixture()
def cfg(tmp_path):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"proxmox_host": "orion", "count": 0, "api_key": "k"}))
    return str(path)


def test_parallel_changes_are_all_kept(cfg):
    def add():
        for _ in range(20):
            with cm.config_lock(cfg):
                data = cm.load_config(cfg)
                data["count"] += 1
                assert cm.save_config(data, cfg)
    threads = [threading.Thread(target=add) for _ in range(4)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert cm.load_config(cfg)["count"] == 80
    assert os.stat(cfg).st_mode & 0o777 == 0o600
    assert [n for n in os.listdir(os.path.dirname(cfg)) if n.endswith(".tmp")] == []


def test_lock_times_out_when_another_process_holds_it(cfg):
    code = ("import sys, time; sys.path.insert(0, sys.argv[2]); from proxbalance.config_manager import config_lock\n"
            "with config_lock(sys.argv[1]):\n    print('held', flush=True); time.sleep(30)")
    proc = subprocess.Popen([sys.executable, "-c", code, cfg, ROOT], stdout=subprocess.PIPE, text=True)
    try:
        assert proc.stdout.readline().strip() == "held"
        with pytest.raises(cm.ConfigBusy):
            with cm.config_lock(cfg, timeout=0.2):
                pass
    finally:
        proc.kill()
        proc.wait()
        proc.stdout.close()
    with cm.config_lock(cfg, timeout=2):
        pass


def test_error_answer_is_never_saved(cfg):
    before = open(cfg).read()
    assert cm.save_config({"error": True, "message": "unreadable", "x": 1}, cfg) is False
    assert open(cfg).read() == before


def test_api_key_survives_a_damaged_config(cfg):
    assert cm.load_api_key(cfg) == "k"
    with open(cfg, "w") as f:
        f.write("{broken")
    assert cm.load_api_key(cfg) == "k"


def test_app_serves_no_files_from_its_folder():
    source = open(os.path.join(ROOT, "app.py")).read()
    assert "static_folder=None" in source
    unit = open(os.path.join(ROOT, "systemd", "proxmox-balance.service")).read()
    assert "--bind 127.0.0.1:5000" in unit
    automation = open(os.path.join(ROOT, "systemd", "proxmox-balance-automigrate.service")).read()
    assert "\nRequires=" not in automation


def test_index_route_serves_only_the_page():
    from flask import Flask
    from proxbalance.routes.analysis import analysis_bp
    app = Flask(__name__, static_folder=None)
    app.register_blueprint(analysis_bp)
    client = app.test_client()
    assert client.get("/").status_code == 200
    assert client.get("/config.example.json").status_code == 404

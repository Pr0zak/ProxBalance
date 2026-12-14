"""Server-side attention rules."""
from proxbalance import attention, pve_client

NOW = 2_000_000_000.0


def _cache(**over):
    base = {
        "collected_at": "2033-05-18T03:30:00+00:00",
        "nodes": {
            "a": {"status": "online", "host_cpu": 3, "disks": {"disks": [{"devpath": "/dev/sda", "health": "PASSED"}]}},
            "b": {"status": "online", "host_cpu": 41.2, "disks": {"disks": [{"devpath": "/dev/sdb", "health": "FAILED"}]}},
            "c": {"status": "offline"},
        },
        "guests": {
            "101": {"name": "web", "node": "a", "backup": {"last_attempt_ok": False, "last_ok": 1}},
            "102": {"name": "db", "node": "a", "backup": {"last_attempt_ok": True, "last_ok": 1}},
        },
    }
    base.update(over)
    return base


def test_rules_find_each_problem_worst_first():
    items = attention.attention_items(_cache(), {"collection_interval_minutes": 5}, failed_moves=[], now=NOW)
    kinds = [i["kind"] for i in items]
    assert set(kinds) == {"node_offline", "disk_failed", "host_load", "backup_failed"}
    assert all(i["severity"] == "bad" for i in items[:3])
    host = next(i for i in items if i["kind"] == "host_load")
    assert "host processes using 41% CPU" in host["title"]


def test_recent_failed_move_and_stale_data():
    moves = [{"vmid": 7, "target_node": "b", "source_node": "a", "status": "failed",
              "timestamp": "2033-05-18T02:00:00+00:00", "error_message": "migration aborted"},
             {"vmid": 8, "target_node": "b", "status": "failed", "timestamp": "2033-05-10T02:00:00+00:00"}]
    items = attention.attention_items(_cache(collected_at="2033-05-18T02:00:00+00:00"),
                                      {"collection_interval_minutes": 5}, failed_moves=moves, now=NOW)
    failed = [i for i in items if i["kind"] == "move_failed"]
    assert len(failed) == 1 and failed[0]["detail"] == "migration aborted"
    assert any(i["kind"] == "stale_data" for i in items)


def test_fallback_hosts_are_tried_in_order(monkeypatch):
    tried = []

    class Conn:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def fake_connect(addr, timeout=None):
        tried.append(addr[0])
        if addr[0] == "n1":
            raise OSError("down")
        return Conn()

    monkeypatch.setattr("socket.create_connection", fake_connect)
    pve_client._HOST_CACHE.update(key=None)
    assert pve_client.pick_proxmox_host({"proxmox_host": "n1", "proxmox_fallback_hosts": "n2, n3"}) == "n2"
    assert tried == ["n1", "n2"]
    assert pve_client.pick_proxmox_host({"proxmox_host": "solo"}) == "solo"


def test_host_cpu_counts_as_unmovable_above_the_margin():
    from proxbalance.scoring import annotate_anchored_load
    nodes = {"n": {"cpu_cores": 4, "metrics": {"recent_cpu": 45}},
             "m": {"cpu_cores": 4, "metrics": {"recent_cpu": 12}}}
    guests = {"1": {"node": "n", "status": "running", "cpu_avg_hour": 20, "cpu_cores": 1},
              "2": {"node": "m", "status": "running", "cpu_avg_hour": 20, "cpu_cores": 2}}
    annotate_anchored_load(nodes, guests)
    assert nodes["n"]["host_cpu"] == 40.0 and nodes["n"]["anchored_cpu"] == 40.0  # over the 15-point margin
    assert nodes["m"]["host_cpu"] == 2.0 and nodes["m"]["anchored_cpu"] == 0.0


def test_host_load_switch_off_hides_it():
    cfg = {"collection_interval_minutes": 5,
           "automated_migrations": {"notifications": {"on_host_load": False}}}
    items = attention.attention_items(_cache(), cfg, failed_moves=[], now=NOW)
    kinds = {i["kind"] for i in items}
    assert "host_load" not in kinds
    assert "disk_failed" in kinds

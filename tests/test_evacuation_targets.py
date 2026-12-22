"""Evacuation executor honours the operator's per-guest target picks."""

import json

import pytest

from proxbalance import evacuation

AVAILABLE = [
    {"node": "orion", "cpu": 80.0, "mem": 80.0},  # busiest: auto-pick never chooses it
    {"node": "rigel", "cpu": 10.0, "mem": 10.0},  # idlest: auto-pick's favourite
    {"node": "vega", "cpu": 40.0, "mem": 40.0},
]
STORAGE = {
    "orion": {"local-lvm", "shared"},
    "rigel": {"local-lvm", "shared"},
    "vega": {"shared"},  # no local-lvm
}


class _Node:
    """Minimal stand-in for proxmoxer's node/guest resource chain."""

    def __init__(self, api, name):
        self.api, self.name = api, name

    # proxmox.nodes(n).storage.get()
    @property
    def storage(self):
        api, name = self.api, self.name

        class _S:
            def get(self_inner):
                return [{"storage": s, "enabled": 1, "active": 1} for s in STORAGE.get(name, set())]
        return _S()

    def _guest(self, kind, vmid):
        api = self.api

        class _G:
            class config:
                @staticmethod
                def get():
                    if api.guests.get(vmid, ("", {}))[0] != kind:
                        raise Exception("not this type")
                    return api.guests[vmid][1]

            class migrate:
                @staticmethod
                def post(target, **kw):
                    api.migrations.append((vmid, target))
                    return f"UPID:{vmid}"
        return _G()

    def qemu(self, vmid):
        return self._guest("qemu", vmid)

    def lxc(self, vmid):
        return self._guest("lxc", vmid)

    def tasks(self, task_id):
        class _T:
            class status:
                @staticmethod
                def get():
                    return {"status": "stopped", "exitstatus": "OK"}
        return _T()


class FakeProxmox:
    def __init__(self, guests):
        self.guests = guests
        self.migrations = []

    def nodes(self, name):
        return _Node(self, name)


@pytest.fixture()
def run(monkeypatch):
    sessions = {}
    monkeypatch.setattr(evacuation, "_read_session", lambda sid: sessions.get(sid))
    monkeypatch.setattr(evacuation, "_write_session", lambda sid, data: sessions.__setitem__(sid, data))
    monkeypatch.setattr(evacuation, "trigger_collection", lambda: None)
    monkeypatch.setattr(evacuation.time, "sleep", lambda s: None)

    def _run(guests, guest_targets=None, target_node=None, actions=None):
        sessions["s"] = {"status": "starting", "progress": {"processed": 0, "successful": 0, "failed": 0}, "results": []}
        px = FakeProxmox(guests)
        evacuation._execute_evacuation(
            "s", "lyra", list(guests), AVAILABLE, actions or {}, px,
            guest_targets=guest_targets, target_node=target_node,
        )
        return px.migrations, sessions["s"]
    return _run


def test_per_guest_targets_are_honoured(run):
    guests = {
        101: ("lxc", {"rootfs": "local-lvm:subvol-101"}),
        102: ("qemu", {"scsi0": "shared:vm-102-disk-0"}),
    }
    moves, session = run(guests, guest_targets={"101": "orion", "102": "vega"})
    assert moves == [(101, "orion"), (102, "vega")]
    assert session["progress"]["failed"] == 0


def test_unpicked_guests_still_auto_select(run):
    guests = {
        101: ("lxc", {"rootfs": "local-lvm:subvol-101"}),
        102: ("qemu", {"scsi0": "shared:vm-102-disk-0"}),
    }
    moves, _ = run(guests, guest_targets={"102": "orion"})
    assert moves == [(101, "rigel"), (102, "orion")]


def test_pick_without_storage_fails_that_guest_only(run):
    guests = {
        101: ("lxc", {"rootfs": "local-lvm:subvol-101"}),  # vega lacks local-lvm
        102: ("qemu", {"scsi0": "shared:vm-102-disk-0"}),
    }
    moves, session = run(guests, guest_targets={"101": "vega", "102": "vega"})
    assert moves == [(102, "vega")]  # 101 is NOT quietly sent to orion/rigel
    failures = [r for r in session["results"] if not r.get("success")]
    assert len(failures) == 1 and failures[0]["vmid"] == 101
    assert "vega" in failures[0]["error"] and "local-lvm" in failures[0]["error"]


def test_pick_of_unavailable_node_fails(run):
    guests = {101: ("lxc", {"rootfs": "shared:subvol-101"})}
    moves, session = run(guests, guest_targets={"101": "pve9"})
    assert moves == []
    assert session["results"][0]["success"] is False
    assert "pve9" in session["results"][0]["error"]


def test_forced_target_node_applies_when_no_pick(run):
    guests = {
        101: ("lxc", {"rootfs": "shared:subvol-101"}),
        102: ("qemu", {"scsi0": "shared:vm-102-disk-0"}),
    }
    moves, _ = run(guests, guest_targets={"102": "rigel"}, target_node="vega")
    assert moves == [(101, "vega"), (102, "rigel")]


def test_ignored_guest_is_not_moved_even_with_a_pick(run):
    guests = {101: ("lxc", {"rootfs": "shared:subvol-101"})}
    moves, session = run(guests, guest_targets={"101": "orion"}, actions={"101": "ignore"})
    assert moves == []
    assert session["results"][0]["action"] == "ignored"


def with_cache(monkeypatch, tmp_path, guests):
    cache = tmp_path / "cache.json"
    cache.write_text(json.dumps({"nodes": {}, "guests": guests}))
    monkeypatch.setattr(evacuation, "CACHE_FILE", str(cache))


def test_anti_affinity_keeps_guests_apart(run, monkeypatch, tmp_path):
    with_cache(monkeypatch, tmp_path, {
        "101": {"vmid": 101, "name": "dns-a", "node": "lyra", "tags": {"all_tags": ["exclude_dns"]}},
        "102": {"vmid": 102, "name": "dns-b", "node": "lyra", "tags": {"all_tags": ["exclude_dns"]}},
        "200": {"vmid": 200, "name": "dns-c", "node": "rigel", "tags": {"all_tags": ["exclude_dns"]}},
    })
    guests = {v: ("lxc", {"rootfs": "local-lvm:x", "tags": "exclude_dns"}) for v in (101, 102)}
    moves, session = run(guests)
    # rigel is the least loaded but runs dns-c; the two moved guests must not share a node.
    # Only orion is left with local-lvm, so the second one stays and says why.
    assert moves == [(101, "orion")]
    failure = [r for r in session["results"] if not r["success"]][0]
    assert failure["vmid"] == 102 and "exclude_dns" in failure["error"]


def test_anti_affinity_refuses_an_explicit_pick(run, monkeypatch, tmp_path):
    with_cache(monkeypatch, tmp_path, {
        "200": {"vmid": 200, "name": "dns-c", "node": "rigel", "tags": {"all_tags": ["exclude_dns"]}}})
    moves, session = run({101: ("lxc", {"rootfs": "shared:x", "tags": "exclude_dns"})},
                         guest_targets={"101": "rigel"})
    assert moves == [] and "dns-c (200) runs there" in session["results"][0]["error"]


def test_own_container_moves_last_and_is_recorded_as_started(monkeypatch):
    sessions = {"s": {"status": "starting", "progress": {}, "results": []}}
    monkeypatch.setattr(evacuation, "_read_session", lambda sid: sessions.get(sid))
    monkeypatch.setattr(evacuation, "_write_session", lambda sid, data: sessions.__setitem__(sid, data))
    monkeypatch.setattr(evacuation, "trigger_collection", lambda: None)
    monkeypatch.setattr(evacuation.time, "sleep", lambda s: None)
    guests = {100: ("lxc", {"rootfs": "shared:x"}), 101: ("lxc", {"rootfs": "shared:x"})}
    px = FakeProxmox(guests)
    evacuation._execute_evacuation("s", "lyra", [100, 101], AVAILABLE, {}, px, self_vmid="100")
    assert [v for v, _ in px.migrations] == [101, 100]
    assert sessions["s"]["results"][-1]["action"] == "started"
    assert sessions["s"]["completed"] is True


def test_move_that_never_ends_stops_the_evacuation(run, monkeypatch):
    monkeypatch.setattr(evacuation, "MIGRATION_MAX_WAIT", 10)
    recovered = []
    monkeypatch.setattr(evacuation, "recover_failed_start", lambda *a: recovered.append(a))
    monkeypatch.setattr(evacuation, "guest_state", lambda px, vmid: ("lyra", "running"))
    monkeypatch.setattr(_Node, "tasks", lambda self, t: type("T", (), {"status": type("S", (), {
        "get": staticmethod(lambda: {"status": "running"})})})())
    guests = {v: ("lxc", {"rootfs": "shared:x"}) for v in (101, 102)}
    moves, session = run(guests)
    assert len(moves) == 1 and recovered == []
    assert session["status"] == "failed" and "101" in session["error"]
    assert "Still moving" in session["results"][0]["error"]


def test_session_of_a_dead_process_reads_as_failed(monkeypatch, tmp_path):
    monkeypatch.setattr(evacuation, "SESSIONS_DIR", str(tmp_path))
    evacuation._write_session("a", {"status": "running", "node": "lyra", "completed": False,
                                    "owner": evacuation._process_mark()})
    assert evacuation.running_evacuation() == {"session_id": "a", "node": "lyra"}
    evacuation._write_session("a", {"status": "running", "node": "lyra", "completed": False,
                                    "owner": "other-boot:1:1"})
    assert evacuation.running_evacuation() is None
    assert evacuation._read_session("a")["status"] == "failed"

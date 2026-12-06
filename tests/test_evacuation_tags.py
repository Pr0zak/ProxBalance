"""Proxmox stores guest tags separated by ';' — the evacuation ignore check must split on it."""
from proxbalance.evacuation import split_pve_tags


def test_semicolon_tags_split():
    assert split_pve_tags("claude;ignore") == ["claude", "ignore"]


def test_comma_space_and_empty():
    assert split_pve_tags("a, b c") == ["a", "b", "c"]
    assert split_pve_tags("") == []
    assert split_pve_tags(None) == []


def test_ignore_tagged_guest_is_reported_as_ignored_not_failed(monkeypatch, tmp_path):
    """An ignore-tagged guest is a deliberate skip, counted like a user 'ignore'."""
    from proxbalance import evacuation

    class Endpoint:
        def __init__(self, data):
            self.data = data

        def get(self):
            return self.data

    class Guest:
        config = Endpoint({"tags": "claude;ignore", "scsi0": "local-lvm:vm-101-disk-0"})

    class Node:
        storage = Endpoint([])

        def qemu(self, _vmid):
            return Guest()

    class Api:
        def nodes(self, _name):
            return Node()

    progress = []
    monkeypatch.setattr(evacuation, "CACHE_FILE", str(tmp_path / "missing.json"))
    monkeypatch.setattr(evacuation, "fetch_ha_data", lambda _p: None)
    monkeypatch.setattr(evacuation, "_read_session", lambda _s: None)
    monkeypatch.setattr(evacuation, "_write_session", lambda *_a: None)
    monkeypatch.setattr(evacuation, "_update_evacuation_progress",
                        lambda _s, _i, ok, bad, result: progress.append((ok, bad, result)))
    evacuation._execute_evacuation("s1", "rigel", [101], [{"node": "vega", "cpu": 1, "mem": 1}], {}, Api())
    ok, bad, result = progress[-1]
    assert (ok, bad) == (1, 0)
    assert result["success"] is True and result["action"] == "ignored"
    assert result["message"] == "Has the 'ignore' tag; stays on this node during maintenance."

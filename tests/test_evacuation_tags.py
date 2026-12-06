"""Proxmox stores guest tags separated by ';' — the evacuation ignore check must split on it."""
from proxbalance.evacuation import split_pve_tags


def test_semicolon_tags_split():
    assert split_pve_tags("claude;ignore") == ["claude", "ignore"]


def test_comma_space_and_empty():
    assert split_pve_tags("a, b c") == ["a", "b", "c"]
    assert split_pve_tags("") == []
    assert split_pve_tags(None) == []

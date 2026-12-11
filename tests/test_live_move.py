"""Live migration limits: QEMU version against the VM's machine type, CPU type host."""
from proxbalance import attention, live_move
from proxbalance.evacuation import _pick_evacuation_target


def _node(name, qemu="11.0.0-3", pve="9.2.2", cpu="CPU A", status="online"):
    return {"name": name, "status": status,
            "versions": {"pve": pve, "qemu": qemu, "kernel": "7.0.2-6-pve", "cpu_model": cpu}}


def _vm(node="n1", machine="pc-q35-11.1+pve0", status="running", cpu_type="x86-64-v2-AES"):
    return {"type": "VM", "status": status, "node": node, "name": "web-01",
            "running_machine": machine, "cpu_type": cpu_type}


def test_versions_compare_as_numbers():
    assert live_move.parse_version("9.2.21") > live_move.parse_version("9.2.2")
    assert live_move.pve_version_from_status("pve-manager/9.3.1/abc") == "9.3.1"
    assert live_move.machine_version("pc-q35-11.1+pve0") == (11, 1)
    assert live_move.machine_version("pc-i440fx-9.0") == (9, 0)
    assert live_move.machine_version("q35") is None


def test_newer_machine_than_target_qemu_is_blocked():
    src, tgt = _node("n1", qemu="11.1.3-4"), _node("n2", qemu="11.0.0-3")
    problem = live_move.live_move_problem(_vm(), src, tgt)
    assert problem and "QEMU 11.0.0-3" in problem and "11.1" in problem
    # Same text as src/utils/liveMove.js (tests/js/live-move.mjs); callers name the node.
    assert problem == "QEMU 11.0.0-3; this VM's machine type pc-q35-11.1 requires QEMU 11.1 or newer"


def test_vm_started_before_its_node_was_upgraded_can_still_move():
    # Node already on 11.1, but the VM still runs the 11.0 machine it started with.
    src, tgt = _node("n1", qemu="11.1.3-4"), _node("n2", qemu="11.0.0-3")
    assert live_move.live_move_problem(_vm(machine="pc-q35-11.0+pve0"), src, tgt) is None


def test_newer_target_is_fine():
    src, tgt = _node("n1", qemu="11.0.0-3"), _node("n2", qemu="11.1.3-4")
    assert live_move.live_move_problem(_vm(machine="pc-q35-11.0+pve0"), src, tgt) is None


def test_stopped_vms_and_containers_never_blocked():
    src, tgt = _node("n1", qemu="11.1.3-4"), _node("n2", qemu="11.0.0-3")
    assert live_move.live_move_problem(_vm(status="stopped"), src, tgt) is None
    ct = {**_vm(), "type": "CT"}
    assert live_move.live_move_problem(ct, src, tgt) is None


def test_missing_data_never_blocks():
    assert live_move.live_move_problem(_vm(machine=None), _node("n1"), _node("n2")) is None
    assert live_move.live_move_problem(_vm(), {"name": "n1"}, {"name": "n2"}) is None


def test_cpu_type_host_needs_the_same_cpu():
    src, other = _node("n1", qemu="11.1.3-4", cpu="CPU A"), _node("n2", qemu="11.1.3-4", cpu="CPU B")
    same = _node("n3", qemu="11.1.3-4", cpu="CPU A")
    vm = _vm(cpu_type="host")
    assert "different CPU" in live_move.live_move_problem(vm, src, other)
    assert live_move.live_move_problem(vm, src, other) == (
        "CPU type host and a different CPU (CPU B instead of CPU A)")
    assert live_move.live_move_problem(vm, src, same) is None
    assert live_move.live_move_problem(_vm(), src, other) is None  # generic CPU type


def test_cpu_type_parsing():
    assert live_move.cpu_type({"cpu": "host"}) == "host"
    assert live_move.cpu_type({"cpu": "cputype=host,flags=+aes"}) == "host"
    assert live_move.cpu_type({}) == ""


def test_attention_lists_mixed_versions_and_stranded_vms():
    nodes = {"n1": _node("n1", qemu="11.1.3-4", pve="9.3.1"), "n2": _node("n2"), "n3": _node("n3")}
    guests = {"101": _vm(node="n1")}
    items = attention.attention_items({"nodes": nodes, "guests": guests}, {}, failed_moves=[])
    kinds = {i["kind"]: i for i in items}
    assert "9.3.1: n1" in kinds["version_mismatch"]["detail"]
    assert kinds["vm_stranded"]["subject"] == "101"
    # Every node's reason, not only the first one's.
    assert kinds["vm_stranded"]["detail"] == (
        "web-01 (101) on n1: n2: QEMU 11.0.0-3; this VM's machine type pc-q35-11.1 requires QEMU 11.1 or newer; "
        "n3: QEMU 11.0.0-3; this VM's machine type pc-q35-11.1 requires QEMU 11.1 or newer")
    assert "vm_stranded" in attention.NOTIFY_KINDS and "version_mismatch" not in attention.NOTIFY_KINDS


def test_same_versions_raise_nothing():
    nodes = {"n1": _node("n1"), "n2": _node("n2")}
    items = attention.attention_items({"nodes": nodes, "guests": {"101": _vm(machine="pc-q35-11.0")}}, {},
                                      failed_moves=[])
    assert not [i for i in items if i["kind"] in ("version_mismatch", "vm_stranded")]


def test_annotate_marks_older_nodes():
    nodes = {"n1": _node("n1", qemu="11.1.3-4", pve="9.3.1"), "n2": _node("n2")}
    live_move.annotate_nodes(nodes)
    assert nodes["n1"]["versions"]["behind"] == []
    assert nodes["n2"]["versions"]["behind"] == ["pve", "qemu"]


def test_evacuation_skips_blocked_targets():
    avail = [{"node": "n2", "cpu": 10, "mem": 10}, {"node": "n3", "cpu": 50, "mem": 50}]
    storage = {"n2": {"local"}, "n3": {"local"}}
    target, err = _pick_evacuation_target(101, set(), avail, storage, {}, live_blocked={"n2": "old QEMU"})
    assert (target, err) == ("n3", None)
    target, err = _pick_evacuation_target(101, set(), avail, storage, {},
                                          live_blocked={"n2": "old QEMU", "n3": "old QEMU"})
    assert target is None and "old QEMU" in err
    target, err = _pick_evacuation_target(101, set(), avail, storage, {}, target_node="n2",
                                          live_blocked={"n2": "old QEMU"})
    assert target is None and "old QEMU" in err


def test_pending_kernel_same_series_only():
    pkgs = [{"Package": "proxmox-kernel-7.0.14-32-pve-signed", "CurrentState": "Installed"},
            {"Package": "proxmox-kernel-7.0.2-6-pve-signed", "CurrentState": "Installed"},
            {"Package": "proxmox-kernel-7.0", "CurrentState": "Installed"},
            {"Package": "proxmox-kernel-6.17.13-21-pve-signed", "CurrentState": "Installed"},
            {"Package": "proxmox-kernel-helper", "CurrentState": "Installed"}]
    assert live_move.pending_kernel(pkgs, "7.0.2-6-pve") == "7.0.14-32"
    assert live_move.pending_kernel(pkgs, "7.0.14-32-pve") is None
    # Pinned to 6.17 on purpose: the installed 7.0 series doesn't count.
    assert live_move.pending_kernel(pkgs, "6.17.13-21-pve") is None
    assert live_move.pending_kernel(pkgs, None) is None
    # Build numbers compare as numbers.
    assert live_move.pending_kernel([{"Package": "proxmox-kernel-7.0.2-10-pve-signed"}], "7.0.2-9-pve") == "7.0.2-10"


def test_attention_lists_pending_reboot():
    n1 = _node("n1")
    n1["versions"]["kernel_pending"] = "7.0.14-32"
    items = attention.attention_items({"nodes": {"n1": n1, "n2": _node("n2")}, "guests": {}}, {}, failed_moves=[])
    reboot = [i for i in items if i["kind"] == "reboot_pending"]
    assert [i["subject"] for i in reboot] == ["n1"] and "7.0.14-32" in reboot[0]["detail"]
    assert "reboot_pending" not in attention.NOTIFY_KINDS


# Bind mounts: a container's bind-mount source must be on a storage that is
# active on the target (CT 243 failed to start on pve13 without /nfs/DATA).

def _st(sid, path, active=True):
    return {"storage": sid, "type": "dir", "path": path, "active": active}


def _ct(source="/nfs/DATA/ZILO"):
    return {"type": "CT", "status": "running", "node": "n1", "name": "zilo",
            "mount_points": {"mount_points": [
                {"key": "mp0", "is_bind_mount": True, "source": source, "is_shared": True}]}}


def _snode(name, storages):
    n = _node(name)
    n["storage"] = storages
    return n


def test_bind_mount_needs_active_storage_on_target():
    src = _snode("n1", [_st("local", "/var/lib/vz"), _st("nfs-data", "/nfs/DATA")])
    ok = _snode("n2", [_st("nfs-data", "/nfs/DATA")])
    inactive = _snode("n3", [_st("nfs-data", "/nfs/DATA", active=False)])
    missing = _snode("n4", [_st("local", "/var/lib/vz")])
    assert live_move.bind_mount_problem(_ct(), src, ok) is None
    assert live_move.bind_mount_problem(_ct(), src, inactive) == (
        "bind mount /nfs/DATA/ZILO needs storage nfs-data, which is inactive on this node")
    assert live_move.bind_mount_problem(_ct(), src, missing) == (
        "bind mount /nfs/DATA/ZILO needs storage nfs-data, which is not set up on this node")
    assert live_move.move_problem(_ct(), src, inactive)


def test_bind_mount_longest_prefix_and_uncovered_paths():
    src = _snode("n1", [_st("nfs", "/nfs"), _st("nfs-data", "/nfs/DATA"), _st("nfs-d", "/nfs/D")])
    tgt = _snode("n2", [_st("nfs", "/nfs"), _st("nfs-data", "/nfs/DATA", active=False), _st("nfs-d", "/nfs/D")])
    # /nfs/DATA wins over /nfs; /nfs/D is not a prefix of /nfs/DATA.
    assert "nfs-data" in live_move.bind_mount_problem(_ct("/nfs/DATA/ZILO/"), src, tgt)
    # No storage covers /srv/x: not checked.
    assert live_move.bind_mount_problem(_ct("/srv/x"), _snode("n1", [_st("nfs-data", "/nfs/DATA")]),
                                        _snode("n2", [])) is None
    # VMs and storage-backed mounts are not checked here.
    assert live_move.bind_mount_problem({**_ct(), "type": "VM"}, src, tgt) is None


def test_unchecked_bind_mounts_are_named():
    src = _snode("n1", [_st("nfs-data", "/nfs/DATA")])
    ct = _ct("/nfs/DATA/ZILO")
    ct["mount_points"]["mount_points"].append(
        {"key": "mp1", "is_bind_mount": True, "source": "/srv/media/", "is_shared": True})
    assert live_move.unchecked_bind_mounts(ct, src) == ["/srv/media"]
    assert live_move.unchecked_note(["/srv/media"]) == (
        "Bind mount /srv/media not checked: no Proxmox storage covers it")
    assert live_move.unchecked_note([]) is None


def test_storage_paths_defaults():
    from collector_api import storage_paths
    cfg = [
        {"storage": "local", "type": "dir", "path": "/var/lib/vz"},
        {"storage": "nas", "type": "nfs", "server": "10.0.0.7", "export": "/v"},
        {"storage": "smb", "type": "cifs", "path": "/mnt/pve/smb"},
        {"storage": "tank", "type": "zfspool", "pool": "tank/data"},
        {"storage": "rp", "type": "zfspool", "pool": "rpool/data", "mountpoint": "/rpool/data"},
        {"storage": "local-lvm", "type": "lvmthin", "vgname": "pve"},
        {"storage": "pbs", "type": "pbs"},
    ]
    assert storage_paths(cfg) == {
        "local": "/var/lib/vz", "nas": "/mnt/pve/nas", "smb": "/mnt/pve/smb",
        "tank": "/tank/data", "rp": "/rpool/data"}


# --- snapshots on local LVM (Proxmox: "non-migratable snapshot exists") ------

def _snap_node(stype="lvmthin", shared=False):
    return {"name": "pve3", "storage": [{"storage": "local-lvm-2t", "type": stype, "shared": shared}]}


def _snap_guest(snapshot="pre-ha", gtype="CT"):
    return {"type": gtype, "status": "running", "snapshot": snapshot,
            "disks": [{"key": "rootfs", "storage": "local-lvm-2t", "volume": "vm-127-disk-0"}]}


def test_snapshot_on_lvmthin_blocks_every_move():
    expected = ("snapshot pre-ha on local-lvm-2t (lvmthin); "
                "Proxmox can't move a disk with snapshots on this storage type")
    assert live_move.snapshot_problem(_snap_guest(), _snap_node()) == expected
    assert live_move.move_problem(_snap_guest(), _snap_node(), {"name": "pve5", "storage": []}) == expected
    assert live_move.snapshot_problem(_snap_guest(gtype="VM"), _snap_node()) == expected


def test_snapshot_on_zfs_or_shared_storage_does_not_block():
    assert live_move.snapshot_problem(_snap_guest(), _snap_node("zfspool")) is None
    assert live_move.snapshot_problem(_snap_guest(), _snap_node("rbd", shared=True)) is None


def test_no_snapshot_or_unknown_data_does_not_block():
    assert live_move.snapshot_problem(_snap_guest(snapshot=None), _snap_node()) is None
    g = _snap_guest()
    del g["snapshot"]
    assert live_move.snapshot_problem(g, _snap_node()) is None
    assert live_move.snapshot_problem(_snap_guest(), {"name": "pve3"}) is None
    assert live_move.snapshot_problem(_snap_guest(), None) is None

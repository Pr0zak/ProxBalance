"""A container left stopped by a restart-mode move is moved back and started."""
from proxbalance import start_recovery


class _Fake:
    """Minimal proxmoxer stand-in: cluster resources, lxc migrate/start, task status."""

    def __init__(self, node, status, migrate_exit="OK", start_exit="OK"):
        self.node, self.status = node, status
        self.migrate_exit, self.start_exit = migrate_exit, start_exit
        self.calls = []
        self._exits = {}
        fake = self

        class _Res:
            def get(self, type=None):
                return [{"vmid": 243, "node": fake.node, "status": fake.status}]

        class _Cluster:
            resources = _Res()
        self.cluster = _Cluster()

    def nodes(self, node):
        fake = self

        class _Task:
            def __init__(self, upid):
                self.upid = upid

            @property
            def status(self):
                upid = self.upid

                class _S:
                    def get(self_inner):
                        return {"status": "stopped", "exitstatus": fake._exits[upid]}
                return _S()

        class _Migrate:
            def post(self, target):
                fake.calls.append(("migrate", node, target))
                fake._exits["m"] = fake.migrate_exit
                if fake.migrate_exit == "OK":
                    fake.node = target
                return "m"

        class _Start:
            def post(self):
                fake.calls.append(("start", node))
                fake._exits["s"] = fake.start_exit
                if fake.start_exit == "OK":
                    fake.status = "running"
                return "s"

        class _Status:
            start = _Start()

        class _Lxc:
            migrate = _Migrate()
            status = _Status()

        class _Node:
            def lxc(self, vmid):
                return _Lxc()

            def tasks(self, upid):
                return _Task(upid)
        return _Node()


def _run(fake):
    return start_recovery.recover_failed_start(fake, 243, "pve3", "pve13", sleep=lambda s: None)


def test_running_after_move_needs_nothing():
    fake = _Fake("pve13", "running")
    assert _run(fake) is None
    assert fake.calls == []


def test_stopped_on_target_is_moved_back_and_started():
    fake = _Fake("pve13", "stopped")
    assert _run(fake) == {"recovered": True, "detail": "did not start on pve13; moved back to pve3 and started"}
    assert fake.calls == [("migrate", "pve13", "pve3"), ("start", "pve3")]


def test_move_back_failure_is_reported():
    fake = _Fake("pve13", "stopped", migrate_exit="migration aborted")
    r = _run(fake)
    assert r == {"recovered": False, "detail": "did not start on pve13; moving it back to pve3 failed: migration aborted"}
    assert ("start", "pve3") not in fake.calls


def test_stopped_on_source_is_started():
    fake = _Fake("pve3", "stopped", start_exit="startup for container '243' failed")
    r = _run(fake)
    assert r["recovered"] is False
    assert r["detail"] == "not running on pve3 after the move; start failed: startup for container '243' failed"

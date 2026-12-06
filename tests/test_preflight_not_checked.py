"""Pre-flight checks that could not run are reported as not checked, never as passed."""
from proxbalance import migrations


def test_checks_without_a_proxmox_connection_are_not_checked():
    result = migrations.validate_migration(None, 101, "rigel", "vega", guest_type="CT", cache_data=None)
    by_name = {c["check"]: c for c in result["checks"]}
    for name in ("guest_state", "resources", "storage", "locks", "affinity"):
        assert by_name[name]["passed"] is None, name
        assert by_name[name]["not_checked"] is True
        assert by_name[name]["detail"].startswith("Not checked: ")
    assert {"guest_state", "resources", "storage", "locks", "affinity"} <= set(result["not_checked"])
    # Checks that ran still decide the verdict; not-checked ones neither pass nor fail it.
    ran = [c for c in result["checks"] if c["passed"] is not None]
    assert result["passed"] == all(c["passed"] for c in ran)


def test_a_check_that_errors_is_not_checked():
    class Boom:
        def nodes(self, *_a, **_k):
            raise RuntimeError("API timeout")
    result = migrations.validate_migration(Boom(), 101, "rigel", "vega", guest_type="CT", cache_data=None)
    locks = next(c for c in result["checks"] if c["check"] == "locks")
    assert locks["passed"] is None and locks["detail"] == "Not checked: API timeout"

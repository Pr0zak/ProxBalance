"""Tag edits need VM.Config.Options; the permission answer is parsed safely."""

from proxbalance.routes.config import has_privilege


def test_privilege_found_on_any_path():
    perms = {'/vms': {'VM.Audit': 1}, '/vms/101': {'VM.Config.Options': 1}}
    assert has_privilege(perms, 'VM.Config.Options')


def test_privilege_missing_or_zero():
    assert not has_privilege({'/vms': {'VM.Audit': 1, 'VM.Config.Options': 0}}, 'VM.Config.Options')
    assert not has_privilege({}, 'VM.Config.Options')


def test_bad_shapes():
    assert not has_privilege(None, 'VM.Config.Options')
    assert not has_privilege({'/vms': 'x'}, 'VM.Config.Options')

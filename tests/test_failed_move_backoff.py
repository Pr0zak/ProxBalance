"""Failed moves back off and get parked; moving back to a recently left node needs more confidence."""
from datetime import datetime, timedelta, timezone

import pytest

import automigrate
from proxbalance import db, migration_db

NOW = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("PROXBALANCE_DB_PATH", str(tmp_path / "pb.db"))
    if hasattr(db._local, "conn"):
        del db._local.conn
    db.init_db()
    yield
    db._local.conn.close()
    del db._local.conn


def _move(vmid, src, dst, hours_ago, status):
    migration_db.record_migration({
        "migration_id": f"{vmid}-{dst}-{hours_ago}-{status}", "vmid": vmid, "source_node": src,
        "target_node": dst, "status": status, "dry_run": False,
        "timestamp": (NOW - timedelta(hours=hours_ago)).isoformat(),
    })


def test_no_history_no_block():
    assert automigrate.failed_move_block(1, "b", now=NOW) is None


def test_one_failure_waits_a_day_then_clears():
    _move(1, "a", "b", hours_ago=5, status="failed")
    assert "waiting 24 h" in automigrate.failed_move_block(1, "c", now=NOW)
    assert automigrate.failed_move_block(1, "c", now=NOW + timedelta(hours=20)) is None


def test_backoff_doubles_with_failures_in_the_week():
    _move(1, "a", "b", hours_ago=60, status="failed")
    _move(1, "a", "c", hours_ago=30, status="failed")
    assert "waiting 48 h" in automigrate.failed_move_block(1, "d", now=NOW)


def test_two_failures_to_one_target_park_that_move():
    _move(1, "a", "b", hours_ago=200, status="failed")
    _move(1, "a", "b", hours_ago=190, status="failed")
    blocked = automigrate.failed_move_block(1, "b", now=NOW)
    assert blocked and "not tried again automatically" in blocked
    # Another target is fine once the backoff has passed.
    assert automigrate.failed_move_block(1, "c", now=NOW) is None


def test_recently_left_spots_a_return():
    _move(1, "a", "b", hours_ago=24 * 5, status="completed")
    assert automigrate.recently_left(1, "a", now=NOW) is True
    assert automigrate.recently_left(1, "c", now=NOW) is False
    assert automigrate.recently_left(1, "a", now=NOW + timedelta(days=10)) is False

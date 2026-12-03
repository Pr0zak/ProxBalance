"""Migration history keeps its error text, guest name and confidence in real columns."""
import json

import pytest

from proxbalance import db, migration_db


@pytest.fixture
def conn(tmp_path, monkeypatch):
    monkeypatch.setenv("PROXBALANCE_DB_PATH", str(tmp_path / "pb.db"))
    if hasattr(db._local, "conn"):
        del db._local.conn
    db.init_db()
    yield db.get_connection()
    db._local.conn.close()
    del db._local.conn


def test_old_key_names_land_in_columns(conn):
    migration_db.record_migration({
        "id": "m1", "vmid": 101, "name": "web", "type": "CT", "source_node": "a", "target_node": "b",
        "status": "failed", "error": "Task failed with status: migration aborted", "confidence_score": 82.5,
    })
    row = conn.execute("SELECT * FROM migration_history WHERE migration_id = 'm1'").fetchone()
    assert row["error_message"] == "Task failed with status: migration aborted"
    assert row["guest_name"] == "web"
    assert row["guest_type"] == "CT"
    assert row["confidence"] == 82.5
    assert "error" not in json.loads(row["extra_json"] or "{}")


def test_backfill_fills_columns_and_marks_naive_times_utc(conn):
    conn.execute(
        "INSERT INTO migration_history (migration_id, vmid, timestamp, status, extra_json) VALUES (?, ?, ?, ?, ?)",
        ("old", 7, "2026-01-02T03:04:05.123456", "failed",
         json.dumps({"error": "boom", "name": "db", "confidence_score": 70})),
    )
    conn.execute(
        "INSERT INTO migration_history (migration_id, vmid, timestamp, status) VALUES (?, ?, ?, ?)",
        ("new", 8, "2026-11-11T18:38:58+00:00", "completed"),
    )
    db._backfill_migration_history(conn)
    old = conn.execute("SELECT * FROM migration_history WHERE migration_id = 'old'").fetchone()
    assert (old["error_message"], old["guest_name"], old["confidence"]) == ("boom", "db", 70)
    assert old["timestamp"] == "2026-01-02T03:04:05.123456+00:00"
    new = conn.execute("SELECT timestamp FROM migration_history WHERE migration_id = 'new'").fetchone()
    assert new["timestamp"] == "2026-11-11T18:38:58+00:00"


def test_backfill_runs_once(conn):
    versions = [r[0] for r in conn.execute("SELECT version FROM schema_version ORDER BY version")]
    assert 2 in versions
    db.init_db()
    assert [r[0] for r in conn.execute("SELECT version FROM schema_version ORDER BY version")].count(2) == 1


def test_moves_made_outside_proxbalance_are_recorded(conn, tmp_path, monkeypatch):
    import collector_api
    rows = collector_api._record_external_moves(
        {"101": "a", "102": "a"},
        {"guests": {"101": {"node": "b", "name": "web", "type": "CT"}, "102": {"node": "a"}}},
    )
    assert rows == 1
    row = conn.execute("SELECT * FROM migration_history WHERE vmid = 101").fetchone()
    assert (row["source_node"], row["target_node"], row["status"]) == ("a", "b", "completed")
    assert json.loads(row["extra_json"])["initiated_by"] == "external"
    # A guest ProxBalance itself just moved is not recorded twice.
    assert collector_api._record_external_moves({"101": "b"}, {"guests": {"101": {"node": "c"}}}) == 0

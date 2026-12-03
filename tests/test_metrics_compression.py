"""Tiered metrics compression: one aggregate per bucket, never one per sample."""
import sqlite3

import pytest

from proxbalance import db, metrics_store as m

HOUR = 3600


@pytest.fixture
def store(tmp_path, monkeypatch):
    path = tmp_path / "pb.db"
    monkeypatch.setenv("PROXBALANCE_DB_PATH", str(path))
    db.close_all() if hasattr(db, "close_all") else None
    if hasattr(db._local, "conn"):
        del db._local.conn
    db.init_db()
    clock = {"now": 2_000_000_000.0}
    monkeypatch.setattr(m, "METRICS_RECENT_HOURS", 2)
    monkeypatch.setattr(m, "_now_ts", lambda: clock["now"])
    yield clock, path
    if hasattr(db._local, "conn"):
        db._local.conn.close()
        del db._local.conn


def _tiers(path, table="guest_metrics"):
    c = sqlite3.connect(path)
    return dict(c.execute(f"SELECT COALESCE(tier, 'raw'), COUNT(*) FROM {table} GROUP BY 1").fetchall())


def test_compression_every_collection_still_makes_one_row_per_hour(store):
    clock, path = store
    start = clock["now"]
    # Five-minute samples for 30 hours, compressing after every sample as the collector does.
    for i in range(30 * 12):
        clock["now"] = start + i * 300
        m.append_guest_sample("101", {"node": "n1", "cpu": 10 + (i % 12), "memory": 50})
        m.compress_old_samples()
    c = sqlite3.connect(path)
    per_hour = c.execute(
        "SELECT MAX(n) FROM (SELECT COUNT(*) n FROM guest_metrics WHERE tier='hourly' "
        "GROUP BY CAST(ts / 3600 AS INTEGER))").fetchone()[0]
    assert per_hour == 1
    counts = c.execute("SELECT sample_count FROM guest_metrics WHERE tier='hourly'").fetchall()
    # Every complete hour holds its twelve five-minute samples.
    assert all(n == 12 for (n,) in counts[1:-1])


def test_fragments_from_old_databases_are_merged(store):
    clock, path = store
    conn = db.get_connection()
    base = (clock["now"] // (6 * HOUR) - 40) * 6 * HOUR  # well past the short-term window
    for i in range(10):  # ten one-sample "6hour" rows inside one 6-hour block
        conn.execute(
            "INSERT INTO guest_metrics (vmid, ts, aggregated, tier, ts_start, ts_end, sample_count, agg_stats) "
            "VALUES ('7', ?, 1, '6hour', ?, ?, 1, ?)",
            (base + i * 300, base + i * 300, base + i * 300, '{"cpu": {"min": 1, "max": 9, "avg": %d, "p95": 8}}' % i),
        )
    conn.commit()
    m.compress_old_samples()
    rows = sqlite3.connect(path).execute(
        "SELECT sample_count, agg_stats FROM guest_metrics WHERE tier='6hour' AND vmid='7'").fetchall()
    assert len(rows) == 1 and rows[0][0] == 10
    assert '"avg": 4.5' in rows[0][1]


def test_average_is_weighted_by_samples():
    rows = [
        {"ts": 0, "ts_start": 0, "ts_end": 0, "sample_count": 11, "agg_stats": '{"cpu": {"min": 0, "max": 10, "avg": 10, "p95": 10}}'},
        {"ts": 1, "ts_start": 1, "ts_end": 1, "sample_count": 1, "agg_stats": '{"cpu": {"min": 0, "max": 70, "avg": 70, "p95": 70}}'},
    ]
    merged = m._merge_aggregates_from_rows(rows, ("cpu",))
    assert merged["agg_stats"]["cpu"]["avg"] == 15.0
    assert merged["sample_count"] == 12


def test_maintenance_never_raises_and_reports(store):
    out = m.maintain_db_file()
    assert "vacuumed" in out and "error" not in out

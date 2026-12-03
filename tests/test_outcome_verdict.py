"""Windowed outcome verdict and the forecast track record."""
import pytest

from proxbalance import db, forecasting, outcomes

T0 = 1_900_000_000.0  # move time
H = 3600


@pytest.fixture
def conn(tmp_path, monkeypatch):
    monkeypatch.setenv("PROXBALANCE_DB_PATH", str(tmp_path / "pb.db"))
    if hasattr(db._local, "conn"):
        del db._local.conn
    db.init_db()
    yield db.get_connection()
    db._local.conn.close()
    del db._local.conn


def _series(conn, node, before, after):
    """Five-minute raw samples: `before` for the day before T0, `after` for the day after."""
    for i in range(288):
        conn.execute("INSERT INTO node_metrics (node_name, ts, cpu, aggregated) VALUES (?, ?, ?, 0)",
                     (node, T0 - 24 * H + i * 300, before))
        conn.execute("INSERT INTO node_metrics (node_name, ts, cpu, aggregated) VALUES (?, ?, ?, 0)",
                     (node, T0 + i * 300, after))
    conn.commit()


def test_real_relief_beyond_noise_is_beneficial(conn):
    _series(conn, "src", 70, 50)
    _series(conn, "tgt", 20, 30)
    _series(conn, "other", 30, 30)
    v = outcomes.window_verdict(conn, "src", "tgt", ["other"], T0, expected_relief=18)
    assert v["verdict"] == "beneficial" and v["relief"] == 20


def test_whole_cluster_cooling_is_not_credited_to_the_move(conn):
    # Every node dropped 15 points: the source's drop is drift, not the move.
    _series(conn, "src", 70, 55)
    _series(conn, "tgt", 30, 15)
    _series(conn, "other", 40, 25)
    v = outcomes.window_verdict(conn, "src", "tgt", ["other"], T0, expected_relief=None)
    assert v["drift"] == -15 and v["verdict"] == "neutral"


def test_guest_too_small_to_measure(conn):
    _series(conn, "src", 70, 69)
    _series(conn, "tgt", 20, 20)
    v = outcomes.window_verdict(conn, "src", "tgt", [], T0, expected_relief=1.5)
    assert v["verdict"] == "inconclusive" and v["note"] == "too_small_to_measure"


def test_moving_the_problem_is_harmful(conn):
    _series(conn, "src", 60, 50)
    _series(conn, "tgt", 55, 75)
    v = outcomes.window_verdict(conn, "src", "tgt", [], T0, expected_relief=None)
    assert v["verdict"] == "harmful"


def test_no_data_is_inconclusive(conn):
    v = outcomes.window_verdict(conn, "src", "tgt", [], T0, expected_relief=None)
    assert v["verdict"] == "inconclusive"


def test_forecasts_are_recorded_once_and_scored(conn):
    f = {"node": "n1", "metric": "cpu", "estimated_hours_to_crossing": 10, "threshold": 60,
         "current_value": 50, "projected_value": 65, "r_squared": 0.8}
    assert forecasting.record_forecasts([f], now=T0) == 1
    assert forecasting.record_forecasts([f], now=T0 + 600) == 0  # one open forecast per node/metric
    conn.execute("INSERT INTO node_metrics (node_name, ts, cpu, aggregated) VALUES ('n1', ?, 63, 0)", (T0 + 5 * H,))
    conn.commit()
    assert forecasting.score_due_forecasts(now=T0 + 20 * H) == 1
    row = conn.execute("SELECT outcome, peak_value FROM forecast_log").fetchone()
    assert (row["outcome"], row["peak_value"]) == ("came_true", 63)


def test_slow_collection_interval_still_judged(conn):
    # Two-hourly collection: 12 readings a day still cover the windows.
    for node, before, after in (("src", 70, 50), ("tgt", 20, 30)):
        for i in range(12):
            conn.execute("INSERT INTO node_metrics (node_name, ts, cpu, aggregated) VALUES (?, ?, ?, 0)",
                         (node, T0 - 24 * H + i * 2 * H, before))
            conn.execute("INSERT INTO node_metrics (node_name, ts, cpu, aggregated) VALUES (?, ?, ?, 0)",
                         (node, T0 + H + i * 2 * H, after))
    conn.commit()
    v = outcomes.window_verdict(conn, "src", "tgt", [], T0, expected_relief=None)
    assert v["verdict"] == "beneficial"

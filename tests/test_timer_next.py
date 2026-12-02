"""Next automation check comes from the systemd timer's own schedule."""

import json

from proxbalance.routes.system import next_from_timer_list

UNIT = 'proxmox-balance-automigrate.timer'


def test_reads_next_for_the_unit():
    raw = json.dumps([
        {'unit': 'proxmox-collector.timer', 'next': 1_800_000_000_000_000},
        {'unit': UNIT, 'next': 1_791_000_000_000_000},
    ])
    assert next_from_timer_list(raw, UNIT).startswith('2026-10-03T04:00:00')


def test_idle_or_missing_timer_gives_none():
    assert next_from_timer_list(json.dumps([{'unit': UNIT, 'next': 0}]), UNIT) is None
    assert next_from_timer_list(json.dumps([{'unit': 'other.timer', 'next': 5}]), UNIT) is None


def test_bad_output_gives_none():
    assert next_from_timer_list('not json', UNIT) is None
    assert next_from_timer_list('', UNIT) is None
    assert next_from_timer_list('{"unit": "x"}', UNIT) is None

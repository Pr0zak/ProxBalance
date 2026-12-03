#!/usr/bin/env python3
"""Send one notification that a ProxBalance systemd unit failed.

Run by proxbalance-failure-notify@.service, which the collector,
recommendations and automation units name in OnFailure=. A run that crashes
or hits its start timeout would otherwise be visible only in the journal.
"""
import subprocess
import sys

from notifications import notify_condition
from proxbalance.config_manager import load_config

FRIENDLY = {
    "proxmox-collector.service": "Data collection",
    "proxmox-balance-recommendations.service": "Suggestion refresh",
    "proxmox-balance-automigrate.service": "Automation run",
}


def main() -> int:
    unit = sys.argv[1] if len(sys.argv) > 1 else "unknown"
    try:
        result = subprocess.run(["systemctl", "show", "-p", "Result", "--value", unit],
                                capture_output=True, text=True, timeout=10).stdout.strip()
    except Exception:
        result = ""
    # The collector reports its own errors ("Collection fails"); here only what
    # it can't report itself: a timeout, a crash or a kill.
    if unit == "proxmox-collector.service" and result == "exit-code":
        return 0
    config = load_config()
    if config.get("error"):
        return 1
    try:
        tail = subprocess.run(["journalctl", "-u", unit, "-n", "5", "--no-pager", "-o", "cat"],
                              capture_output=True, text=True, timeout=10).stdout.strip()
    except Exception:
        tail = ""
    name = FRIENDLY.get(unit, unit)
    notify_condition(config, "attention", f"unit_failed:{unit}", True, {
        "title": f"{name} failed",
        "detail": (f"systemd unit {unit} failed ({result or 'unknown reason'})." + (f"\nLast lines:\n{tail[-600:]}" if tail else "")),
        "severity": "bad",
    }, label=f"{name} failed")
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""
What needs the owner's attention, worked out on the server.

The browser has its own "Needs attention" strip, but it only runs while a
page is open. These rules run after every collection, so the same problems
also reach notifications (Pushover and the rest) and the MCP server, and
``GET /api/attention`` serves the list.

Each item: ``{kind, subject, severity ('bad'|'warn'), title, detail, node?}``.
"""

import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from proxbalance.live_move import describe_groups, stranded_vms, version_groups

# CPU a node uses outside any guest (see scoring.annotate_anchored_load)
# worth telling the owner about.
HOST_CPU_ALERT = 15.0
FAILED_MOVE_HOURS = 24
STALE_DATA_FACTOR = 3  # data older than this many collection intervals


def _failed_disks(node: Dict[str, Any]) -> List[str]:
    disks = (node.get("disks") or {}).get("disks") if isinstance(node.get("disks"), dict) else None
    return [str(d.get("devpath") or d.get("model") or "disk").replace("/dev/", "")
            for d in disks or [] if d.get("health") == "FAILED"]


def host_load_alerts_on(config: Optional[Dict[str, Any]]) -> bool:
    """Whether host load counts as a problem (switch ``on_host_load``).

    Off hides it from notifications, ``/api/attention`` and the page's
    "Needs you" list. Scoring still treats host CPU as unmovable.
    """
    notif = ((config or {}).get("automated_migrations") or {}).get("notifications") or {}
    return notif.get("on_host_load", True) is not False


def _parse(ts: Any) -> Optional[datetime]:
    try:
        d = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def data_age_problem(cache: Dict[str, Any], config: Optional[Dict[str, Any]] = None,
                     now: Optional[float] = None, min_age_s: float = 0) -> Optional[str]:
    """"Cluster data is N min old" when collection has stopped, else None.

    Args:
        cache: cluster_cache.json contents.
        config: config.json (for the collection interval).
        now: epoch seconds (tests).
        min_age_s: never complain about data younger than this.
    """
    collected = _parse(cache.get("collected_at"))
    if not collected:
        return None
    now = now if now is not None else time.time()
    interval = ((config or {}).get("collection_interval_minutes") or 60) * 60
    age = now - collected.timestamp()
    if age <= max(STALE_DATA_FACTOR * interval, min_age_s):
        return None
    return f"Cluster data is {round(age / 60)} min old"


def attention_items(cache: Dict[str, Any], config: Optional[Dict[str, Any]] = None,
                    failed_moves: Optional[List[Dict[str, Any]]] = None,
                    now: Optional[float] = None) -> List[Dict[str, Any]]:
    """Problems in the latest collection, worst first.

    Args:
        cache: cluster_cache.json contents (nodes and guests).
        config: config.json (for the collection interval).
        failed_moves: migration history rows; read from the database when None.
        now: epoch seconds (tests).
    """
    now = now if now is not None else time.time()
    nodes = cache.get("nodes") or {}
    guests = cache.get("guests") or {}
    items: List[Dict[str, Any]] = []
    host_load_on = host_load_alerts_on(config)

    for name, n in sorted(nodes.items()):
        if n.get("status") != "online":
            items.append({"kind": "node_offline", "subject": name, "node": name, "severity": "bad",
                          "title": f"{name} is offline",
                          "detail": f"{name} isn't answering the Proxmox API."})
            continue
        bad = _failed_disks(n)
        if bad:
            items.append({"kind": "disk_failed", "subject": name, "node": name, "severity": "bad",
                          "title": f"{name}: {', '.join(bad)} failed SMART",
                          "detail": f"SMART reported a failure for {', '.join(bad)} on {name}."})
        host = n.get("host_cpu")
        if host_load_on and isinstance(host, (int, float)) and host >= HOST_CPU_ALERT:
            items.append({"kind": "host_load", "subject": name, "node": name, "severity": "warn",
                          "title": f"{name}: host processes using {round(host)}% CPU",
                          "detail": f"{round(host)}% of {name}'s CPU is used outside its VMs and containers."})

    # Mixed versions: normal during a rolling upgrade, so a warning only.
    groups = version_groups(nodes, "pve")
    if len(groups) > 1:
        items.append({"kind": "version_mismatch", "subject": "pve", "severity": "warn",
                      "title": f"Nodes run {len(groups)} Proxmox versions",
                      "detail": f"{describe_groups(groups)}. Running VMs can't live-migrate to an older QEMU."})

    # An installed kernel update waits for a reboot: a reminder, not notified.
    for name, node in sorted(nodes.items()):
        v = node.get("versions") or {}
        if node.get("status") == "online" and v.get("kernel_pending"):
            items.append({"kind": "reboot_pending", "subject": name, "node": name, "severity": "warn",
                          "title": f"{name} needs a reboot",
                          "detail": f"{name} runs kernel {v.get('kernel')}; {v['kernel_pending']} is installed "
                                    "for the next reboot."})

    for vm in stranded_vms(guests, nodes):
        every = "; ".join(f"{node}: {why}" for node, why in vm["blocked"].items())
        items.append({"kind": "vm_stranded", "subject": vm["vmid"], "node": vm["node"], "severity": "warn",
                      "title": f"{vm['name']} can't live-migrate to any node",
                      "detail": f"{vm['name']} ({vm['vmid']}) on {vm['node']}: {every}"})

    for vmid, g in sorted(guests.items(), key=lambda kv: str(kv[0])):
        b = g.get("backup")
        if isinstance(b, dict) and b.get("last_attempt_ok") is False and not g.get("template"):
            gname = g.get("name") or f"guest {vmid}"
            items.append({"kind": "backup_failed", "subject": str(vmid), "node": g.get("node"), "severity": "bad",
                          "title": f"Backup of {gname} failed",
                          "detail": f"The last backup of {gname} ({vmid}) failed."})

    if failed_moves is None:
        try:
            from proxbalance.migration_db import get_recent_migrations
            failed_moves = [m for m in get_recent_migrations(days=1, limit=200) if m.get("status") == "failed"]
        except Exception:
            failed_moves = []
    cutoff = datetime.fromtimestamp(now, timezone.utc) - timedelta(hours=FAILED_MOVE_HOURS)
    for m in failed_moves or []:
        when = _parse(m.get("timestamp"))
        if not when or when < cutoff or m.get("dry_run"):
            continue
        gname = m.get("guest_name") or m.get("name") or f"guest {m.get('vmid')}"
        items.append({"kind": "move_failed", "subject": f"{m.get('vmid')}->{m.get('target_node')}",
                      "node": m.get("source_node"), "severity": "warn",
                      "title": f"Moving {gname} to {m.get('target_node')} failed",
                      "detail": m.get("error_message") or m.get("error") or "Proxmox gave no reason."})

    stale = data_age_problem(cache, config, now)
    if stale:
        collected = _parse(cache.get("collected_at"))
        interval = ((config or {}).get("collection_interval_minutes") or 60) * 60
        items.append({"kind": "stale_data", "subject": "collector", "severity": "bad",
                      "title": stale,
                      "detail": f"Last collection {collected.astimezone().strftime('%Y-%m-%d %H:%M')}; "
                                f"interval {interval // 60} min."})

    rank = {"bad": 0, "warn": 1}
    return sorted(items, key=lambda i: rank.get(i["severity"], 2))


# Kinds sent as notifications. Others already have their own event: node
# offline (node_status), stale data (collector_failure), a failed move (the
# migration's own "action" notification), so they aren't sent twice. Mixed
# Proxmox versions aren't sent either: they are normal during every upgrade;
# a running VM that can't move anywhere (vm_stranded) is.
NOTIFY_KINDS = ("disk_failed", "host_load", "backup_failed", "vm_stranded")


def notify_attention(config: Dict[str, Any], items: List[Dict[str, Any]]) -> int:
    """Raise and resolve 'attention' alerts so each problem is sent once.

    Alert hysteresis and silences come from notify_condition(); a problem no
    longer in ``items`` is marked resolved.
    """
    from notifications import notify_condition
    try:
        from proxbalance.alert_state import get_active_alerts
        active = {a.get("subject") for a in get_active_alerts() if a.get("alert_type") == "attention"}
    except Exception:
        active = set()
    sent = 0
    current = set()
    for it in items:
        if it["kind"] not in NOTIFY_KINDS:
            continue
        subject = f"{it['kind']}:{it['subject']}"
        current.add(subject)
        r = notify_condition(config, "attention", subject, True,
                             {"title": it["title"], "detail": it["detail"], "severity": it["severity"]},
                             label=it["title"])
        sent += 1 if r.get("sent") else 0
    for subject in active - current:
        notify_condition(config, "attention", subject, False, {})
    return sent

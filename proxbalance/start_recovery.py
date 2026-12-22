"""
Recovery for a container that does not start after a restart-mode move.

A running container moves with ``restart=1``: Proxmox stops it, moves it and
starts it on the target. When the start fails (a bind-mount source missing on
the target, for example), the task ends with "migration problems" and the
container is left stopped on the target. It stays down until someone notices.

``recover_failed_start`` checks where the container is and whether it runs;
if it was left stopped, it moves it back to the source and starts it there.
Call it only when the move task did not end OK: Proxmox ends a restart-mode
move with OK only after the container started on the target.

The status comes from the node itself, not from cluster resources: cluster
resources lag by several seconds, and right after a move they can still say
"stopped" for a container that is already running (CT 110, 2026-12-11).
"""

import time
from typing import Any, Callable, Dict, Optional, Tuple

TASK_TIMEOUT = 600   # seconds to wait for the move back or the start
POLL_INTERVAL = 3
START_GRACE = 30     # seconds a container may take to report running


def task_succeeded(exitstatus: Any) -> bool:
    """Whether a finished Proxmox task did its work.

    "WARNINGS: n" means it finished and logged warnings, not that it failed.
    """
    text = str(exitstatus or "")
    return text == "OK" or text.startswith("WARNINGS")


def guest_state(proxmox: Any, vmid: Any) -> Optional[Tuple[str, str]]:
    """(node, status) of ``vmid`` from cluster resources, or None when unknown."""
    try:
        for r in proxmox.cluster.resources.get(type="vm") or []:
            if str(r.get("vmid")) == str(vmid):
                return r.get("node"), r.get("status")
    except Exception:
        return None
    return None


def node_status(proxmox: Any, node: str, vmid: Any) -> Optional[str]:
    """Status of container ``vmid`` as its node reports it now, or None."""
    try:
        return (proxmox.nodes(node).lxc(vmid).status.current.get() or {}).get("status")
    except Exception:
        return None


def wait_running(proxmox: Any, node: str, vmid: Any, grace: int = START_GRACE,
                 sleep: Callable[[float], None] = time.sleep) -> Optional[str]:
    """Poll the node until the container runs or ``grace`` seconds pass; last status."""
    waited = 0
    status = node_status(proxmox, node, vmid)
    while status != "running" and waited < grace:
        sleep(POLL_INTERVAL)
        waited += POLL_INTERVAL
        status = node_status(proxmox, node, vmid)
    return status


def wait_task(proxmox: Any, node: str, upid: str, timeout: int = TASK_TIMEOUT,
              sleep: Callable[[float], None] = time.sleep) -> str:
    """Exit status of a Proxmox task ('OK', an error text, or 'timeout')."""
    waited = 0
    while waited < timeout:
        try:
            st = proxmox.nodes(node).tasks(upid).status.get() or {}
            if st.get("status") == "stopped":
                return str(st.get("exitstatus") or "unknown")
        except Exception:
            pass
        sleep(POLL_INTERVAL)
        waited += POLL_INTERVAL
    return "timeout"


def recover_failed_start(proxmox: Any, vmid: Any, source: str, target: str,
                         sleep: Callable[[float], None] = time.sleep) -> Optional[Dict[str, Any]]:
    """Bring back a container a move left stopped. None when it is running.

    Call after a move of a container that was running. Returns
    ``{"recovered": bool, "detail": str}`` when the container was not
    running after the move, for example
    ``{"recovered": True, "detail": "did not start on pve13; moved back to pve3 and started"}``.
    """
    state = guest_state(proxmox, vmid)
    if state is None:
        return {"recovered": False, "detail": "state after the move unknown"}
    node, status = state
    if status != "running":
        status = wait_running(proxmox, node, vmid, sleep=sleep) or status
    if status == "running":
        return None
    lead = f"did not start on {node}" if node != source else f"not running on {source} after the move"
    moved = ""
    if node != source:
        try:
            upid = proxmox.nodes(node).lxc(vmid).migrate.post(target=source)
        except Exception as e:
            return {"recovered": False, "detail": f"{lead}; moving it back to {source} failed: {e}"}
        exit_status = wait_task(proxmox, node, upid, sleep=sleep)
        if not task_succeeded(exit_status):
            return {"recovered": False, "detail": f"{lead}; moving it back to {source} failed: {exit_status}"}
        moved = f"; moved back to {source}"
    try:
        upid = proxmox.nodes(source).lxc(vmid).status.start.post()
    except Exception as e:
        return {"recovered": False, "detail": f"{lead}{moved}; start failed: {e}"}
    exit_status = wait_task(proxmox, source, upid, sleep=sleep)
    if not task_succeeded(exit_status):
        return {"recovered": False, "detail": f"{lead}{moved}; start failed: {exit_status}"}
    return {"recovered": True, "detail": f"{lead}{moved}; started" if not moved else f"{lead}{moved} and started"}

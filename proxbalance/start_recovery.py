"""
Recovery for a container that does not start after a restart-mode move.

A running container moves with ``restart=1``: Proxmox stops it, moves it and
starts it on the target. When the start fails (a bind-mount source missing on
the target, for example), the task ends with "migration problems" and the
container is left stopped on the target. It stays down until someone notices.

``recover_failed_start`` checks where the container is and whether it runs;
if it was left stopped, it moves it back to the source and starts it there.
"""

import time
from typing import Any, Callable, Dict, Optional, Tuple

TASK_TIMEOUT = 600   # seconds to wait for the move back or the start
POLL_INTERVAL = 3


def guest_state(proxmox: Any, vmid: Any) -> Optional[Tuple[str, str]]:
    """(node, status) of ``vmid`` from cluster resources, or None when unknown."""
    try:
        for r in proxmox.cluster.resources.get(type="vm") or []:
            if str(r.get("vmid")) == str(vmid):
                return r.get("node"), r.get("status")
    except Exception:
        return None
    return None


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
        if exit_status != "OK":
            return {"recovered": False, "detail": f"{lead}; moving it back to {source} failed: {exit_status}"}
        moved = f"; moved back to {source}"
    try:
        upid = proxmox.nodes(source).lxc(vmid).status.start.post()
    except Exception as e:
        return {"recovered": False, "detail": f"{lead}{moved}; start failed: {e}"}
    exit_status = wait_task(proxmox, source, upid, sleep=sleep)
    if exit_status != "OK":
        return {"recovered": False, "detail": f"{lead}{moved}; start failed: {exit_status}"}
    return {"recovered": True, "detail": f"{lead}{moved}; started" if not moved else f"{lead}{moved} and started"}

#!/usr/bin/env python3
"""ProxBalance MCP server: the ProxBalance API as MCP tools (FastMCP, streamable HTTP).

Start with ``get_briefing``: a few kilobytes covering every node (CPU split
into guests / unmovable / host load), what needs attention, automation, recent
moves and suggestions. The other tools go deeper on one subject.

Config (config.json next to this file):
    {"proxbalance_url": "http://<proxbalance host>", "mcp_host": "0.0.0.0", "mcp_port": 8000}
"""

import json
from pathlib import Path
from typing import Optional

import httpx
from fastmcp import FastMCP

config = json.loads((Path(__file__).parent / "config.json").read_text())
PROXBALANCE_URL = config["proxbalance_url"].rstrip("/")
MCP_PORT = config.get("mcp_port", 8000)
MCP_HOST = config.get("mcp_host", "0.0.0.0")

mcp = FastMCP("ProxBalance", stateless_http=True)


async def _call(method: str, path: str, params: Optional[dict] = None, data: Optional[dict] = None,
                timeout: float = 30.0) -> dict:
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            r = await client.request(method, f"{PROXBALANCE_URL}{path}", params=params, json=data)
            r.raise_for_status()
            return r.json()
    except httpx.ConnectError:
        return {"error": True, "message": f"Cannot reach ProxBalance at {PROXBALANCE_URL}"}
    except httpx.HTTPStatusError as e:
        return {"error": True, "message": f"HTTP {e.response.status_code}: {e.response.text[:200]}"}
    except Exception as e:  # noqa: BLE001
        return {"error": True, "message": str(e)}


def _get(path: str, params: Optional[dict] = None) -> "object":
    return _call("GET", path, params=params)


# -- Start here -------------------------------------------------------------

@mcp.tool
async def get_briefing() -> dict:
    """START HERE. The cluster in a few KB: per node CPU (guests / unmovable / host load), memory,
    IO wait; balance; what needs attention; automation state and last run; the last moves with
    errors; open suggestions; forecasts and how past forecasts turned out."""
    return await _get("/api/briefing")


@mcp.tool
async def get_attention() -> dict:
    """What needs the owner now, worst first: offline node, failed SMART disk, host load (CPU used
    by the node itself, which moving guests can't fix), failed backup, failed move, stale data."""
    return await _get("/api/attention")


# -- Health and history -------------------------------------------------------

@mcp.tool
async def get_health() -> dict:
    """ProxBalance service health: data age, version."""
    return await _get("/api/health")


@mcp.tool
async def get_cluster_summary() -> dict:
    """Node and guest counts, cluster health and balance (small)."""
    return await _get("/api/cluster-summary")


@mcp.tool
async def get_node_trends(days: int = 7) -> dict:
    """CPU, memory and IO-wait trend per node over `days` (1-30), with fit quality."""
    return await _get("/api/trends/nodes", {"days": days})


@mcp.tool
async def get_score_history(limit: int = 144) -> dict:
    """Health score snapshots per node, newest last. One snapshot per suggestion refresh
    (about every 10 minutes), so 144 is roughly one day."""
    return await _get("/api/score-history", {"limit": limit})


# -- Suggestions --------------------------------------------------------------

@mcp.tool
async def get_recommendations(limit: int = 20, min_confidence: Optional[float] = None) -> dict:
    """Current migration suggestions (the ones the dashboard shows), highest confidence first."""
    params = {"limit": limit, "sort": "confidence"}
    if min_confidence is not None:
        params["min_confidence"] = min_confidence
    return await _get("/api/recommendations", params)


@mcp.tool
async def try_thresholds(cpu_threshold: int, mem_threshold: int, iowait_threshold: int) -> dict:
    """What-if: suggestions with other thresholds. Doesn't change what the dashboard or
    automation use (nothing is saved)."""
    return await _call("POST", "/api/recommendations", data={
        "cpu_threshold": cpu_threshold, "mem_threshold": mem_threshold,
        "iowait_threshold": iowait_threshold, "persist": False}, timeout=60.0)


@mcp.tool
async def get_skipped_guests(reason: Optional[str] = None) -> dict:
    """Guests left out of suggestions and why (ignore tag, pinned, HA, ...)."""
    return await _get("/api/recommendations/skipped", {"reason": reason} if reason else None)


@mcp.tool
async def get_forecasts() -> dict:
    """Projected threshold crossings (only fits with r² of 0.4 or more) and the track record of
    past forecasts."""
    return await _get("/api/recommendations/forecasts")


# -- Guests -------------------------------------------------------------------

@mcp.tool
async def get_guest_locations() -> dict:
    """Every VM and container with its node."""
    return await _get("/api/guests/locations")


@mcp.tool
async def get_guest(vmid: int) -> dict:
    """One guest: node, state, resources."""
    return await _get(f"/api/guests/{vmid}/location")


@mcp.tool
async def get_guest_move_options(vmid: int) -> dict:
    """Every node ranked as a target for this guest, with the headroom it would leave."""
    return await _call("POST", f"/api/guest/{vmid}/migration-options", data={})


@mcp.tool
async def get_rightsizing() -> dict:
    """Guests whose CPU or memory allocation doesn't match their last week of use."""
    return await _get("/api/insights/rightsizing")


@mcp.tool
async def get_backups() -> dict:
    """Backup runs per guest (last good, last attempt)."""
    return await _get("/api/backups/runs")


# -- Moves and automation -----------------------------------------------------

@mcp.tool
async def get_migration_history(limit: int = 30) -> dict:
    """Recent moves (automation, by hand and outside ProxBalance) with status and error text."""
    return await _get("/api/automigrate/history", {"type": "migrations", "limit": limit})


@mcp.tool
async def get_migration_outcomes(limit: int = 20) -> dict:
    """Did moves help? Day-average verdicts (beneficial / neutral / harmful / too small to tell)."""
    return await _get("/api/migrate/outcomes", {"limit": limit})


@mcp.tool
async def get_automation_status() -> dict:
    """Automation: on/off, mode, dry run, next check, last run and its decisions."""
    return await _get("/api/automigrate/status")


@mcp.tool
async def simulate_node_failure(node: str) -> dict:
    """What happens if `node` dies: which guests restart where, which can't."""
    return await _get("/api/simulate/node-failure", {"node": node})


@mcp.tool
async def get_rolling_update_plan() -> dict:
    """Order to reboot nodes one by one, with the moves each step needs."""
    return await _get("/api/rolling-update/plan")


@mcp.tool
async def get_audit_log(limit: int = 50) -> dict:
    """Who changed what in ProxBalance (settings, tags, moves), newest first."""
    return await _get("/api/audit-log", {"limit": limit})


def _api_type(guest_type: str) -> str:
    """The API takes "VM" or "CT"; accept Proxmox's 'qemu'/'lxc' too."""
    t = str(guest_type or "").strip().lower()
    return "CT" if t in ("lxc", "ct", "container") else "VM"


@mcp.tool
async def validate_migration(vmid: int, source_node: str, target_node: str, guest_type: str) -> dict:
    """Check a move without doing it (storage, resources). guest_type: 'qemu' (VM) or 'lxc' (CT)."""
    return await _call("POST", "/api/migrate/validate", data={
        "vmid": vmid, "source_node": source_node, "target_node": target_node, "type": _api_type(guest_type)})


@mcp.tool
async def execute_migration(vmid: int, source_node: str, target_node: str, guest_type: str,
                            confirm: bool = False) -> dict:
    """MOVES A GUEST for real (a running container restarts). Only after validate_migration and
    with the person's explicit go-ahead: pass confirm=True; without it nothing happens."""
    if confirm is not True:
        return {"error": True, "message": "Not executed: pass confirm=True once the person has agreed to this move."}
    return await _call("POST", "/api/migrate", data={
        "vmid": vmid, "source_node": source_node, "target_node": target_node, "type": _api_type(guest_type)},
        timeout=120.0)


if __name__ == "__main__":
    mcp.run(transport="streamable-http", host=MCP_HOST, port=MCP_PORT)

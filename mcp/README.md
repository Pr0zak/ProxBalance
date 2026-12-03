# ProxBalance MCP server

Exposes the ProxBalance API as MCP tools over streamable HTTP (FastMCP), so an
assistant such as Claude can read the cluster and, with confirmation, move guests.

- `get_briefing` first: a few kilobytes covering nodes, attention, automation,
  recent moves, suggestions and forecasts.
- `try_thresholds` is a what-if: it never replaces the dashboard's suggestions.
- `execute_migration` does nothing unless called with `confirm=True`.

Install: a Python venv with `fastmcp` and `httpx`, this file, and `config.json`:

```json
{"proxbalance_url": "http://<proxbalance host>", "mcp_host": "0.0.0.0", "mcp_port": 8000}
```

Run `python3 mcp_server.py` (or as a systemd service).

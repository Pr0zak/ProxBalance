# Troubleshooting

---

## Quick Diagnostics

### Settings → Diagnostics

![Diagnostics](images/diagnostics.png)

Start here when something looks wrong. Open **Settings → Diagnostics** (`#/settings/diagnostics`). The checks run when the section opens and are read-only. Each check is one line marked pass, warn or fail:

| Check | What it looks at |
|-------|------------------|
| Proxmox API | Reachability and latency of the configured host |
| Nodes | Each node online, with its latency |
| Quorum | Cluster quorum from `/cluster/status` |
| Token permissions | The token's privileges compared with what ProxBalance uses, naming what stops working without each one. A missing `VM.Migrate` is a warning, or a failure when live automation is on |
| Storage | Each storage enabled and active per online node |
| Collector | Last run and its errors |
| Timers | Collector, recommendation and automation timers armed |
| Database | Size of `proxbalance.db` |
| Cache | Age of the collected data |
| Updates | Update channel and the last update error |

Click a line for details. **Copy as text** copies a report with every secret replaced by `***`; paste it into a bug report. **Run again** repeats the checks. The same data is at `GET /api/diagnostics`. SSH is not checked, because ProxBalance uses only the Proxmox API.

### Status checker

```bash
bash -c "$(wget -qLO - https://raw.githubusercontent.com/Pr0zak/ProxBalance/main/check-status.sh)" _ <container-id>
```

Checks container status, services, data collection, API health, and Proxmox connectivity.

### Service debugger

```bash
bash -c "$(wget -qLO - https://raw.githubusercontent.com/Pr0zak/ProxBalance/main/debug-services.sh)" _ <container-id>
```

Verifies the Python environment, application files, service configurations, and import checks.

### Manual checks

```bash
pct exec <ctid> -- systemctl status proxmox-balance proxmox-collector.timer nginx
curl http://<container-ip>/api/health
pct exec <ctid> -- jq '.collected_at' /opt/proxmox-balance-manager/cluster_cache.json
pct exec <ctid> -- journalctl -u proxmox-balance -n 50
```

### Web UI Settings page

The Settings page (`#/settings/<section>`) provides management without SSH:
- **Connection**: Proxmox host and API token, dashboard auto-refresh
- **Collection**: collection interval and optimization, with the age of the last run
- **Notifications**: per-channel status and tests, active alerts and silences
- **Diagnostics**: the read-only checks above
- **System**: each service with **View log** (the last 1000 journal lines, with a warnings-and-errors filter and Download) and **Restart**, data export, and configuration backup/import

Restarting the API service from the page drops its own request; the page reports this as expected.

---

## Common Fixes

| Issue | Fix |
|-------|-----|
| 502 Bad Gateway | `pct exec <ctid> -- systemctl restart proxmox-balance` |
| No data showing | `pct exec <ctid> -- systemctl start proxmox-collector.service` |
| API connection fails | Verify token: `pveum user token permissions proxbalance@pam!proxbalance` |
| Settings not saving | Save from the "N unsaved changes · Save changes" bar; a failed save shows "Couldn't save <group>: <error>" |
| UI stale or unstyled after an update | Hard refresh; see [UI looks stale after an update](#ui-looks-stale-or-styles-broken-after-an-update) |
| Migrations failing | Check Proxmox tasks: `pvesh get /cluster/tasks` |
| Tags not working | Trigger refresh: `curl -X POST http://<container-ip>/api/refresh` |
| Services won't start | Check syntax: `pct exec <ctid> -- /opt/proxmox-balance-manager/venv/bin/python3 -m py_compile /opt/proxmox-balance-manager/app.py` |
| Invalid config.json | Validate: `pct exec <ctid> -- jq '.' /opt/proxmox-balance-manager/config.json` |

---

## Installation Issues

### Container ID already exists

```bash
pct status <ctid>
pct stop <ctid> && pct destroy <ctid>
# Re-run installer (auto-detects next available ID)
bash -c "$(wget -qLO - https://raw.githubusercontent.com/Pr0zak/ProxBalance/main/install.sh)"
```

### Template not found

```bash
pveam update
pveam available | grep debian-12
pveam download local debian-12-standard_12.2-1_amd64.tar.zst
```

### Python dependencies fail to install

```bash
pct enter <ctid>
ping -c 3 8.8.8.8
/opt/proxmox-balance-manager/venv/bin/pip install --upgrade pip
/opt/proxmox-balance-manager/venv/bin/pip install -r /opt/proxmox-balance-manager/requirements.txt
exit
pct exec <ctid> -- systemctl restart proxmox-balance
```

### API token creation fails

Create manually on the Proxmox host:

```bash
pveum user token add proxbalance@pam proxbalance --privsep=0
# Save the token secret (only shown once)

# Set permissions on both user and token
pveum acl modify / --users proxbalance@pam --roles PVEVMAdmin
pveum acl modify / --tokens 'proxbalance@pam!proxbalance' --roles PVEVMAdmin
```

Update credentials in the web UI Settings or directly in `config.json`.

### API token secret lost

Token secrets cannot be retrieved after creation. Delete and recreate:

```bash
pveum user token remove proxbalance@pam proxbalance
pveum user token add proxbalance@pam proxbalance --privsep=0
pveum acl modify / --users proxbalance@pam --roles PVEVMAdmin
pveum acl modify / --tokens 'proxbalance@pam!proxbalance' --roles PVEVMAdmin
```

Update the secret in ProxBalance Settings and restart the collector.

### DHCP IP not detected

```bash
pct exec <ctid> -- ip addr show eth0
pct exec <ctid> -- systemctl restart networking
# Or set a static IP:
pct set <ctid> -net0 name=eth0,bridge=vmbr0,ip=<ip>/24,gw=<gateway>
pct reboot <ctid>
```

---

## Web Interface Issues

### 502 Bad Gateway

The Flask API service is not running or crashed.

```bash
pct exec <ctid> -- systemctl status proxmox-balance
pct exec <ctid> -- journalctl -u proxmox-balance -n 50
pct exec <ctid> -- /opt/proxmox-balance-manager/venv/bin/python3 -c "import flask; import flask_cors; import proxmoxer; print('OK')"
pct exec <ctid> -- systemctl restart proxmox-balance
```

Common causes: missing `config.json`, Python syntax errors, port 5000 in use, virtual environment broken.

### 403 "Cross-site request blocked"

A save, migration or other action fails with `403` and `Cross-site request blocked`. The CSRF check (see `csrf_protection` in [Configuration](CONFIGURATION.md#csrf-protection)) decided the request came from a different site than the one serving ProxBalance.

- **From the dashboard itself:** the browser reached ProxBalance at an address the API does not recognise as its own, usually because a reverse proxy rewrites the `Host` header or terminates TLS without sending `X-Forwarded-Proto`. Fix the proxy to keep `Host` and send `X-Forwarded-Proto` (or `X-Forwarded-Host`), or add the public address to `cors_origins`, for example `"cors_origins": ["https://proxbalance.example.com"]`.
- **From another web page or dashboard you control:** add that page's origin to `cors_origins`, or send the request with the `api_key` header.
- **From a script:** plain curl and script requests send neither `Origin` nor `Sec-Fetch-Site` and are not affected. If your client adds an `Origin` header, drop it or send the `api_key`.

As a last resort set `"csrf_protection": false` in `config.json` and restart: `systemctl restart proxmox-balance`.

### Connection refused / page won't load

```bash
pct exec <ctid> -- systemctl status nginx
pct exec <ctid> -- nginx -t
pct exec <ctid> -- systemctl restart nginx
```

### No data displayed

```bash
pct exec <ctid> -- ls -lh /opt/proxmox-balance-manager/cluster_cache.json
pct exec <ctid> -- systemctl start proxmox-collector.service
pct exec <ctid> -- journalctl -u proxmox-collector -f
```

Wait for the collector to complete (typically 30-90 seconds), then refresh the dashboard.

### UI looks stale or styles broken after an update

Symptoms: a new feature is missing, colours look wrong (for example pale light-mode panels on a dark page), or the layout is broken right after an update.

Each frontend deploy stamps a build id into the `app.js?v=` and `tailwind.css?v=` URLs in `/var/www/html/index.html`, so browsers should fetch the new files. First do a hard refresh (Ctrl+Shift+R, or Cmd+Shift+R on macOS). If that does not help, check the stamp:

```bash
pct exec <ctid> -- grep -o '?v=[^"]*' /var/www/html/index.html
pct exec <ctid> -- git -C /opt/proxmox-balance-manager rev-parse --short HEAD
```

Both URLs should carry the same `<commit>-<timestamp>` id, starting with the current commit. If they still show the fixed value from the repository's `index.html` (for example `?v=20260207-0001`), or an older commit, the frontend was not redeployed; see the next entry.

### An in-app update failed or didn't update the UI

Updates run in their own systemd unit, `proxbalance-update`, outside the API service. Check what happened:

```bash
pct exec <ctid> -- /opt/proxmox-balance-manager/venv/bin/python3 /opt/proxmox-balance-manager/release_updater.py status
pct exec <ctid> -- journalctl -u proxbalance-update --no-pager | tail -50
```

`state` is `succeeded`, `failed` (it stopped before changing anything, or the rollback also failed) or `rolled_back` (the new version didn't come back healthy, so the updater returned to the previous one). Each step lists what it did. Backups of the database, settings and web files are under `backups/updates/` in the install folder.

**First update from an install older than v2.16.** That update is still done by the old updater, inside `proxmox-balance.service`, which uses `ProtectSystem=strict`. If the unit only allows writes to `/opt/proxmox-balance-manager`, the code updates but the copy to the web root is refused and the browser keeps getting the old frontend:

```bash
pct exec <ctid> -- systemctl cat proxmox-balance | grep ReadWritePaths
# Expected:
# ReadWritePaths=/opt/proxmox-balance-manager /var/www/html /etc/systemd/system
```

Run the post-update step once as root in the container:

```bash
pct exec <ctid> -- bash -c 'cd /opt/proxmox-balance-manager && bash post_update.sh'
pct exec <ctid> -- systemctl restart proxmox-balance
```

Later updates use the new updater and don't depend on the service's write permissions.

---

## Data Collection Issues

### No data collected yet

The dashboard shows "No data collected yet" with a **Collect now** button until the first collection finishes. Loading the page never starts a collection on its own; press **Collect now** (`POST /api/refresh`) or wait for the collector timer. If a collection still produces nothing, run the collector by hand and read its output:

```bash
pct exec <ctid> -- jq -r '.proxmox_host' /opt/proxmox-balance-manager/config.json
pct exec <ctid> -- jq -r '.proxmox_api_token_id' /opt/proxmox-balance-manager/config.json
pct exec <ctid> -- /opt/proxmox-balance-manager/venv/bin/python3 /opt/proxmox-balance-manager/collector_api.py
```

Common causes: `proxmox_host` not set, wrong token ID format, missing token secret, token lacks permissions.

### API token authentication failed

```bash
# Test connectivity from the container
pct exec <ctid> -- /opt/proxmox-balance-manager/venv/bin/python3 -c "
from proxmoxer import ProxmoxAPI
p = ProxmoxAPI('YOUR_HOST', user='proxbalance@pam', token_name='proxbalance', token_value='YOUR_SECRET', verify_ssl=False)
print(p.version.get())
"
```

Verify permissions exist on both the user and the token:
```bash
pveum acl list | grep proxbalance
```

Token ID format must be `user@realm!tokenname` (e.g., `proxbalance@pam!proxbalance`).

### Failed to connect to Proxmox API

```bash
pct exec <ctid> -- ping -c 3 <proxmox-host>
pct exec <ctid> -- curl -k -I https://<proxmox-host>:8006
```

If connection refused, check firewall on the Proxmox host allows port 8006 from the container IP.

If the configured node is down or rebooting, ProxBalance can use another one: add other nodes under **Settings → Connection → Fallback hosts** (`proxmox_fallback_hosts`). Any node serves the whole cluster's API. When a fallback is in use, the services log "Proxmox host <host> not answering; using <other>".

### "Data Collection Failed" or "... failed" notifications

A failing collection sends one "Data Collection Failed" notification (switch **Collection fails**) with the error, and resolves after 3 good collections. A collector, suggestion or automation run that crashes, is killed or hits its time limit (15 minutes for the collector and suggestions, 12 hours for automation) sends "Data collection failed", "Suggestion refresh failed" or "Automation run failed" with the unit's last log lines. Read the full log:

```bash
pct exec <ctid> -- journalctl -u proxmox-collector.service -n 100 --no-pager
pct exec <ctid> -- systemctl list-timers 'proxmox*'
```

**Settings → Diagnostics** also warns when a timer-driven service's last run failed, with its exit code.

### Cluster Health chart stops updating / score history is stale

The "Average headroom over time" chart (Charts tab) is fed by the `proxmox-balance-recommendations.service` (runs every 10–15 min), which writes a `score_history` row each cycle. If the chart line stops at a wall-clock time hours in the past, that service is failing.

```bash
pct exec <ctid> -- systemctl status proxmox-balance-recommendations.timer
pct exec <ctid> -- journalctl -u proxmox-balance-recommendations.service -n 30 --no-pager
```

A repeat `status=203/EXEC` failure means systemd can't execute the script — almost always because the executable bit was stripped (e.g., a deploy via `post_update.sh` that didn't `chmod +x`). The repo's service file invokes the script through `venv/bin/python3` explicitly so the bit shouldn't matter, but legacy installs may still have the older form. Fix:

```bash
pct exec <ctid> -- bash -c "
  sed -i 's|^ExecStart=/opt/proxmox-balance-manager/generate_recommendations.py$|ExecStart=/opt/proxmox-balance-manager/venv/bin/python3 /opt/proxmox-balance-manager/generate_recommendations.py|' /etc/systemd/system/proxmox-balance-recommendations.service
  systemctl daemon-reload
  systemctl start proxmox-balance-recommendations.service
"
```

Verify a fresh sample landed:

```bash
curl -s http://<ctid-ip>/api/score-history?limit=1 | jq '.history[-1].timestamp'
```

---

## Migration Issues

### Migrations not executing

```bash
pct exec <ctid> -- journalctl -u proxmox-balance -n 100 | grep -i migrate
```

Check the browser developer console (F12 > Network) for API error responses on `/api/migrate`.

Ensure the API token has PVEVMAdmin permissions (PVEAuditor is read-only). **Settings → Diagnostics → Token permissions** shows which privileges are missing.

### Automation queues moves instead of running them

In semi-automatic mode (`automated_migrations.mode: "semi"`) only maintenance evacuations and moves off a node over its CPU or memory safety limit run on their own. Other moves wait under **Automation → Quick Setup → Waiting for approval**. Approve them there, or switch the mode to Automatic. With dry run on, nothing is queued.

### Automation moved a guest away from its affinity group

Since v2.19, `affinity_*` groups are soft: a split costs score points but is allowed. To keep a group together, tag one member `affinity_req_<name>`. **Automation → Filters → Guest Rules** shows each rule as Hard or Soft.

### VM/CT is locked

```bash
pvesh get /nodes/<node>/qemu/<vmid>/config | grep lock
# If safe to unlock:
qm unlock <vmid>    # VMs
pct unlock <vmid>   # Containers
```

### Migration fails mid-transfer

```bash
pvesh get /cluster/tasks | jq '.[] | select(.type == "qmigrate" or .type == "vzmigrate")'
```

Common causes: insufficient disk space on target, network problems between nodes, target node offline, storage not available on target.

### Why did a move fail?

Open **Automation → History & Logs → Migration History**, filter by **Failed**, and expand the row: it shows the error Proxmox returned ("Error: ..."). The same text is in `error_message` from the API:

```bash
curl -s "http://<container-ip>/api/automigrate/history?type=migrations&status=failed&limit=10" | jq '.migrations[] | {timestamp, vmid, guest_name, target_node, error_message}'
```

Moves that failed in the last 24 hours are also listed by `GET /api/attention`. Failures recorded before v2.25.0 kept their error in a field the UI didn't read; the update copies it into place once, so older failures show their error too.

A container whose move fails on start often uses a device the target node doesn't have. Such containers are now pinned automatically (see [Automation - Pinned guests](AUTOMATION.md#pinned-guests)).

### Automation keeps skipping a guest after a failed move

After a failed move the guest waits 24 hours before automation tries again, doubling with each failure in the last week (up to 7 days). Two failures to the same target within 30 days park that move. The run's decision says which ("Its last move failed; waiting 48 h before trying again", or "Moving it to <node> failed 2 times in 30 days; not tried again automatically"). Fix the cause and move the guest by hand, or wait out the period. See [Automation - Failed moves](AUTOMATION.md#failed-moves).

### Automation won't move a guest back where it was

A move back to a node the guest left in the last 14 days needs 10 more points of confidence than usual. Moves made outside ProxBalance count too. See [Automation - Moving a guest back](AUTOMATION.md#moving-a-guest-back).

### Suggestions skip a node that is clearly busy

If most of a node's CPU is used outside any guest (a busy daemon, ZFS scrub, backup job), the node panel shows **Host load** and the Needs attention strip says "<node>: N% CPU is the host itself, not guests". From 15 points that CPU counts as staying put, so moving guests isn't suggested: they wouldn't help. Check the node's processes with `top`. See [Scoring - Host load](SCORING_ALGORITHM.md#host-load).

---

## Configuration Issues

### Settings changes not taking effect

```bash
pct exec <ctid> -- systemctl daemon-reload
pct exec <ctid> -- systemctl restart proxmox-balance
pct exec <ctid> -- systemctl restart proxmox-collector.timer
```

Saving collection settings from the web UI updates the collector timer for you.

### Secrets show as `***`

This is expected. The API never returns the Proxmox token secret, AI API keys, ProxBalance's `api_key` or notification credentials; it shows `***` instead. Saving a form with `***` left in place keeps the stored value. To change a secret, type the new value. Exports and server backups are redacted the same way, so restoring one on a fresh install requires entering the secrets again. See [Configuration - Sensitive Fields](CONFIGURATION.md#sensitive-fields).

### Node keeps returning to (or leaving) maintenance mode

Maintenance mode is stored on the server in `automated_migrations.maintenance_nodes`. Older builds also kept a copy in each browser's local storage and could push a remembered node back into maintenance on load; current builds only read the server list and drop the local copy. Check the server value:

```bash
pct exec <ctid> -- jq '.automated_migrations.maintenance_nodes' /opt/proxmox-balance-manager/config.json
```

### Config file corrupted

```bash
pct exec <ctid> -- jq '.' /opt/proxmox-balance-manager/config.json
```

If the JSON is invalid, restore from backup or recreate with minimum settings:
```json
{
  "collection_interval_minutes": 60,
  "ui_refresh_interval_minutes": 15,
  "proxmox_host": "YOUR_HOST",
  "proxmox_port": 8006,
  "proxmox_api_token_id": "proxbalance@pam!proxbalance",
  "proxmox_api_token_secret": "YOUR_SECRET",
  "proxmox_verify_ssl": false,
  "proxmox_auth_method": "api_token"
}
```

---

## AI Issues

### AI recommendations not appearing

1. Check AI is enabled: `pct exec <ctid> -- jq '.ai_provider, .ai_recommendations_enabled' /opt/proxmox-balance-manager/config.json`
2. Check API logs: `pct exec <ctid> -- journalctl -u proxmox-balance -n 100 | grep -i "ai\|anthropic\|openai\|ollama"`
3. Test provider connectivity (see [AI Features](AI_FEATURES.md#troubleshooting))

### Ollama connection issues

Ensure Ollama listens on all interfaces, not just localhost. See [AI Features - Ollama setup](AI_FEATURES.md#ollama-local).

---

## Tag Issues

### Tags not recognized

- Tags must be lowercase (`ignore`, not `Ignore`)
- No spaces in tag names (use underscores)
- Separate multiple tags with semicolons or spaces
- Anti-affinity tags must start with `exclude_`
- After changing tags, trigger a refresh: `curl -X POST http://<container-ip>/api/refresh`

### Anti-affinity violations not detected

Both guests must have the exact same `exclude_*` tag. Verify:
```bash
pvesh get /nodes/<node>/qemu/<vmid>/config | grep tags
```

### Pool rules are ignored

Pool rules need the collector to read `/pools`, which needs `Pool.Audit` on the pools. When it can't, the Guest Rules list says so and pool rules are skipped.

---

## Node Data Issues

### No IO pressure on the node panel

IO pressure comes from Proxmox VE 9's RRD data. On Proxmox VE 8 there is none, and the line is not shown. On 9 it appears after the next collection.

### Disk health missing or "unknown"

Disk health comes from the Proxmox disk list (`/nodes/<node>/disks/list`) on each collection and needs `Sys.Audit`, which the standard token has. Disks that Proxmox reports without a SMART verdict show as unknown. Check the disk on the node with `smartctl -a /dev/<disk>`.

---

## Database Issues

### Database locked errors

SQLite uses WAL mode with a 5-second busy timeout. If you see "database is locked" errors:

```bash
pct exec <ctid> -- ls -lh /opt/proxmox-balance-manager/proxbalance.db*
pct exec <ctid> -- systemctl restart proxmox-balance
```

### The database got much smaller after updating (or the first collection took longer)

This is expected once, on v2.25.0. Earlier versions never really compressed stored metrics: each "hourly" and "6-hour" row held one or two samples, so the database kept growing. The first collection after the update merges those rows into one per hour (or per 6 hours) and, when more than a quarter of the file is then free, runs `VACUUM`. On a database with 90 days of history this one-time pass can take up to about a minute, and the file typically shrinks to a small fraction of its size. It commits in batches, so other services keep working, but one of them may briefly log "database is locked" and retry. Later collections compress in a fraction of a second.

Nothing is lost: history keeps full detail for 2 days, hourly rows to 14 days and 6-hour rows to 90 days, and averages are weighted by sample count. After the update ProxBalance also re-judges past migration outcomes once on day averages (see [Automation - Migration outcomes](AUTOMATION.md#migration-outcomes)), so verdicts on Insights may change.

To check the size:

```bash
pct exec <ctid> -- ls -lh /opt/proxmox-balance-manager/proxbalance.db*
pct exec <ctid> -- journalctl -u proxmox-collector.service -n 200 --no-pager | grep -i "compressed"
```

### Database corrupted or missing

The database is automatically created on first startup. To force re-creation:

```bash
pct exec <ctid> -- bash -c 'cd /opt/proxmox-balance-manager && mv proxbalance.db proxbalance.db.bak 2>/dev/null; systemctl restart proxmox-balance'
```

If legacy `.json.migrated` files exist, rename them back to `.json` before restarting to re-import:

```bash
pct exec <ctid> -- bash -c 'cd /opt/proxmox-balance-manager && for f in *.json.migrated; do mv "$f" "${f%.migrated}"; done'
pct exec <ctid> -- systemctl restart proxmox-balance
```

### Check database health

```bash
pct exec <ctid> -- /opt/proxmox-balance-manager/venv/bin/python3 -c "
import sqlite3
db = sqlite3.connect('/opt/proxmox-balance-manager/proxbalance.db')
print('Tables:', [r[0] for r in db.execute(\"SELECT name FROM sqlite_master WHERE type='table'\").fetchall()])
for t in ['node_metrics', 'guest_metrics', 'score_history', 'migration_history']:
    c = db.execute(f'SELECT COUNT(*) FROM {t}').fetchone()[0]
    print(f'  {t}: {c} rows')
db.close()
"
```

---

## Performance Issues

### High CPU usage

```bash
pct exec <ctid> -- top -b -n 1 | head -20
```

Increase collection and UI refresh intervals for large clusters. Expected: <5% idle, 10-20% during collection.

### Slow web interface

Increase UI refresh interval. For large clusters (100+ guests), use 60-120 minute intervals. Clear browser cache with Ctrl+F5.

### Collection takes too long

Expected times: 20-40s (small), 40-90s (medium), 90-180s (large), 180-300s (very large). If exceeding 5 minutes, check Proxmox API responsiveness and network latency.

---

## Permission Issues

### Permission denied

```bash
pct exec <ctid> -- chown -R root:root /opt/proxmox-balance-manager/
pct exec <ctid> -- chmod +x /opt/proxmox-balance-manager/*.py
```

### Can't write cache file

```bash
pct exec <ctid> -- df -h
pct exec <ctid> -- test -w /opt/proxmox-balance-manager && echo "Writable" || echo "Not writable"
```

---

## Clean Reinstall

If all else fails:

```bash
pct exec <ctid> -- cp /opt/proxmox-balance-manager/config.json ~/config.backup.json
pct stop <ctid> && pct destroy <ctid>
bash -c "$(wget -qLO - https://raw.githubusercontent.com/Pr0zak/ProxBalance/main/install.sh)"
```

---

## Gathering Logs for Support

```bash
bash -c "$(wget -qLO - https://raw.githubusercontent.com/Pr0zak/ProxBalance/main/check-status.sh)" _ <ctid> > status-report.txt 2>&1
```

When opening an issue, include:
- Proxmox VE version (`pveversion`)
- Container config (`pct config <ctid>`)
- Status report output
- Relevant service logs

---

## Support

- [GitHub Issues](https://github.com/Pr0zak/ProxBalance/issues)
- [GitHub Discussions](https://github.com/Pr0zak/ProxBalance/discussions)
- [Installation Guide](INSTALL.md)

---

[Back to Documentation](README.md)

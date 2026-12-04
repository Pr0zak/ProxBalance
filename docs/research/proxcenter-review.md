# ProxCenter review: ideas for ProxBalance

Reviewed 2026-10-11 against `adminsyspro/proxcenter-ui` (shallow clone of `main`).
The action plan built from this review is in [`docs/IMPROVEMENT_PLAN.md`](../IMPROVEMENT_PLAN.md).

## Ground rules

- **License.** ProxCenter Community is **AGPL-3.0**; ProxBalance is MIT. Copying their code
  would force ProxBalance to relicense. Everything below is an idea, a default value or a
  data shape to reimplement from scratch — never paste their source.
- **What is actually in the repo.** The repo is a Next.js + MUI front end with a thin API
  layer (Prisma/Postgres). The DRS algorithm, the alert threshold engine, the metrics
  collector, CVE scanning and change tracking live in a closed Go "orchestrator" that is
  not published. For those we only see settings, defaults, data types and UI text, not the
  algorithms. DRS, rolling updates and green metrics are Enterprise-licensed features.
- **What ProxBalance already has** (and so is not listed as a gap): penalty scoring with
  current/24h/7d weights, trends and spikes; recommendations with confidence; automated
  migrations with windows, blackouts, cooldowns, dry-run and quorum check; tag-based
  affinity/anti-affinity; evacuation planning; forecasting; guest profiles; outcome
  tracking; AI recommendations; CRS status/editor; an internal "observed in N runs"
  counter in `automigrate.py` (`observation_periods`, around line 1005).

## 1. Balancing and automation

| Idea | What ProxCenter does | Status in ProxBalance |
|---|---|---|
| Partial (semi-automatic) mode | `mode: manual \| partial \| automatic`. Partial auto-runs high-priority moves and maintenance evacuations; the rest wait for approval. Per-cluster override `cluster_modes`. | Missing (only on/off + dry-run) |
| Per-target inflow cap | `max_target_inflow_per_cycle` (0 = off, 0–5): limit migrations into one node per cycle. Plus `max_concurrent_migrations_per_cluster` (default 2). | Missing |
| Imbalance trigger | `imbalance_threshold` 5 (std-dev of usage across nodes) triggers balancing even with no node over its high threshold; `max_load_spread` 10% caps the gap between most and least loaded node. | Partly (distribution balancing is guest-count based) |
| Resource weights | `cpu_weight` 1.0, `memory_weight` 1.0, `storage_weight` 0.5 (0–2, 0 ignores). | Present in a different form (penalty weights) |
| Recommendation stability | `confirmation_count`: consecutive analysis cycles that produced the same recommendation, shown as "N×". | Counted internally, not shown in the UI |
| Hard vs soft rules | Rule `{type: affinity \| anti-affinity \| node-affinity, required, vmids, nodes, fromTag, fromPool}`. `required` blocks violating moves; otherwise a preference. "Enforce now" endpoint returns `violations_found`, `migrations_started`. | Tag rules only; no hard/soft flag, no pools, no enforce-now |
| PVE 9 HA rules pre-check | Reads `/cluster/ha/rules` and `/cluster/ha/status/current`. Blocks a target that runs a negative-affinity peer; warns that positive-affinity peers will co-migrate. Also flags targets outside a restricted HA group. | Missing (CRS shown, rules not checked per move) |
| Balancing domains | `balancing_domains[] {nodes, guests, spread, constraints: network \| storage}`: node subsets a guest can actually reach, given bridges, SDN VNets and storage. UI explains why an imbalance cannot be fixed. `pinned_guests[] {vmid, node, reason}`. | Storage compatibility exists; no network reachability, no "why it can't be fixed" view |
| Target storage after move | `target_storage {usage_after_pct, will_exceed, warning_level ok \| warning \| critical \| full}`; critical above 90%. Lists local vs shared disks and an estimated time. | Missing as a per-move projection |
| N-1 failure simulation | Mark nodes failed; displaced guests go largest-RAM-first to the survivor with the most free memory; anything that fits nowhere is "lost". | Missing |
| Rolling updates | Wizard: preflight → execute → done. Quorum math with QDevice votes (`quorum_would_be_lost`), optional manual approval between nodes, `restore_vm_placement`, Ceph `noout` + wait for HEALTH_OK, per-node state machine, time estimate (16 min fixed + 3 s/package + 30 s/guest + 5 min if kernel reboot). | Missing (evacuation only) |
| Maintenance mode | `ha-manager crm-command node-maintenance enable\|disable <node>`; migrate dialogs hide nodes with `hastate == maintenance`. | ProxBalance has its own maintenance flag; does not drive PVE HA maintenance |
| Auto-HA enrollment | Bulk-add every non-template guest that is not yet an HA resource. | Missing (and probably out of scope) |
| Rightsizing | `idle_cpu` (avg CPU < 10%, running > 50% of the time → suggest `ceil(vcpus × 0.4)`), `oversized_ram` (avg mem < 30%), `mostly_stopped` (running < 30%). | Missing |
| Green metrics | Watts = (10 W × vCPUs × CPU% + 0.375 W/GB × RAM GB) × PUE 1.4, plus 50 W per node; kWh, CO2, cost. | Missing (optional) |
| Placement for new guests | `cpuFree × 0.4 + memFree × 0.6`. | ProxBalance's scoring is already richer |
| Migration blockers | Predicts PVE 9.2 "non-migratable snapshot" (storage not zfspool/btrfs/qcow2) and warns on pending config changes before a live migration. | Missing |

Ignored knobs worth noting: their UI defines a PSI (pressure stall) balancing mode but strips
it before saving, so the engine does not use it. PSI-based balancing is still an open idea.

## 2. Health score

ProxCenter's DRS health score starts at 100 and is **spread-first**:

| Penalty | Rule |
|---|---|
| Memory spread (max − min across online nodes, pp) | > 30 → −35, > 20 → −25, > 10 → −15, > 5 → −5 |
| CPU spread | > 40 → −15, > 20 → −10, > 10 → −5 |
| Average memory | > 85 → −10, > 75 → −5 |
| Average CPU | > 80 → −5, > 65 → −3 |
| Coefficient of variation | > 10 → −5, > 5 → −3 |

The function returns every penalty with its input, and the UI lists them in a tooltip
("RAM spread 23.1pp → −25"). ProxBalance's score is per-node; a cluster-level spread view
and an itemised breakdown would make "why is it 70?" answerable.

## 3. Data accuracy and the Proxmox client

- **Node memory source.** ProxCenter uses `/nodes/{n}/status` memory instead of
  `/cluster/resources` because, in their view, the latter counts ZFS ARC as used.
  **Checked on this cluster 2026-10-11:** the two endpoints agree within 0.6 points on all
  four nodes and ZFS ARC is 0 GB on every node, so it does not matter here. It may matter
  for other ProxBalance users with ZFS root or ZFS pools.
- **Error classes.** Five classes: `hard-network` (ECONNREFUSED, EHOSTUNREACH, ECONNRESET,
  ENETUNREACH, ENOTFOUND), `connect-timeout`, `response-timeout`, `caller-abort`,
  `application`. Non-2xx responses are classified first, so a 500 whose body mentions
  ECONNREFUSED (a broken NFS/PBS backend) is not mistaken for a dead host.
- **Never replay writes.** Only idempotent reads are retried on another node. Proxmox keeps
  applying a write you stopped waiting for. Relevant to automigrate's migrate POSTs.
- **Failover.** After repeated failures, probe other node IPs (5 s each), use the first that
  answers; after 60 s probe the primary with `GET /version` and switch back.
- **Timeouts.** Connect 5 s, default request 8 s, slow reads (storage with many PBS targets)
  30 s.
- **Bad JSON.** Proxmox can emit bare `NaN`/`Infinity`; they replace them with `null` before
  parsing.

## 4. Alerts and notifications

- **Hysteresis.** An alert resolves only when the value is `recovery_margin` (5 points) below
  the warning level for `recovery_confirmations` (3) consecutive collections.
- **Dedupe.** Fingerprint = md5 of `source|severity|entityType|entityId|metric` (message
  excluded, since it carries changing values). Repeats bump `occurrences` and `lastSeenAt`.
  A manually resolved alert can re-fire only after 5 minutes.
- **Silences.** `{fingerprint, silencedUntil (null = forever), reason}`.
- **Event rules.** Match Proxmox tasks and logs: `{category, level, task_types, regex,
  node_pattern, severity}` — e.g. alert on a failed vzdump or migration task.
- **Channel routing.** Each channel has `types[]` (alert, event, migration, backup,
  replication, maintenance, report; empty = all) and `min_severity` (default warning).
  Webhooks are HMAC-signed; each channel keeps `last_status`, `last_error`, `sent_count`,
  `failed_count`. They support ntfy and Teams.
- **Default thresholds.** CPU, memory, storage warn 80 / critical 90. Guest disk latency
  critical at 100 ms sustained over 5 min, or a 500 ms single-interval peak.

## 5. Metrics ProxBalance does not collect

- **IO pressure (PSI)** per guest (`avg10` some/full, PVE 9). A better signal than IOWait for
  a NAS node's recurring IOWait problem.
- **Guest disk latency** and read/write bytes from QEMU blockstats.
- **Node temperatures** via `grep -H . /sys/class/hwmon/hwmon*/{name,temp*_label,temp*_input}`
  over SSH (millidegrees), no lm-sensors needed.
- **SMART** via `/nodes/{n}/disks/smart?disk=`; a row fails when value ≤ threshold and
  threshold > 0.
- **APT updates and repository consistency** per node.

## 6. Other backend ideas

- **Prometheus endpoint.** About 50 `proxcenter_*` series (node iowait, swap, maintenance;
  guest HA state; storage; backup age), with Grafana dashboards shipped. ProxBalance could
  expose the same from `cluster_cache.json`.
- **Backup coverage.** A pure function that reproduces Proxmox's own vzdump job guest
  selection (pool > vmid > all; `exclude` applies only to `all` jobs; disabled jobs cover
  nothing) to list guests no job backs up. 24 h grace for new guests; opt-out tag
  `no-backup`.
- **Audit log.** `{category, action, resource type/id/name, details JSON, status, ip, token}`,
  optionally forwarded to syslog.
- **Diagnostics page.** Read-only checks (network, auth via `/access/permissions`, quorum,
  storage active and under 85%, SSH), each `{status ok|warn|error|skip, durationMs}`.
- **API tokens.** `pxc_` + 32 random bytes, stored as HMAC-SHA256, constant-time compare,
  read-only scopes, expiry. A public `/health` returning ok/degraded with nodes online/total.
- **Live updates.** A 15 s `/cluster/resources` poller per connection that diffs snapshots
  and pushes `vm:added/removed/update` and `node:update` over Server-Sent Events.
- **Cache.** Stale-while-revalidate (fresh 2 min, stale 15 min), one in-flight request per
  key, and a schema version so entries from an older build are discarded.
- **AI.** Same three providers. The prompt is built from totals, node status, top 10 guests
  by CPU and RAM, stopped guests and recent alerts, with "you cannot execute actions; use
  only the data above". An SSRF guard blocks cloud metadata IPs (169.254.169.254 etc.) while
  allowing LAN Ollama.
- **Tests and CI.** About 1,084 Vitest files colocated with the source; logic kept in pure
  functions so it is testable without a cluster. CI runs lint, tests with coverage, CodeQL
  and a Trivy scan.

## 7. UI patterns

| Pattern | Notes |
|---|---|
| Explainable score | Score ring plus a tooltip listing each non-zero penalty with its input; a spread chip coloured by threshold (> 10 error, > 6 warning). |
| Node role rows | 4 px coloured left border and icon: source (↑), target (↓), maintenance, excluded. Legend strip above. |
| Recommendation chips | Source → target, priority, `+NN%` improvement, `N×` seen count, HA-conflict and evacuation badges. |
| Migration history | Filters, grouped by day, summary strip `{total, completed, failed, running, avgDuration}`, one-line failure reason with full text in a tooltip. |
| Comparative node chart | One overlaid area chart, all nodes, CPU/RAM toggle. Gaps filled forward then backward so a lagging node does not split its line. Legend items are toggle buttons. |
| Forecast chart | Solid history, dashed projection, "Projection →" marker, 90% threshold line, "N days to threshold" and a confidence chip. EWMA + day-of-week seasonality (needs 14 days) + linear regression. |
| Guest heatmap | Tile per guest grouped by node, CPU/RAM/status modes, colour breakpoints 30/60/80, click opens the guest. |
| Table polish | 32 px inline sparklines (no axes, no animation, "—" offline); gradient bars sized so the end colour reflects the absolute level. |
| Time rail + fullscreen | One global time range (1h/6h/24h/7d/30d) in localStorage; fullscreen/NOC button. |
| Polling hygiene | One global refresh setting; pause polling when the tab is hidden. ProxBalance already checks `visibilityState` in one place. |
| Task bar | Fixed bottom bar: in-progress and error counts, expandable, resizable, live log. |
| Change timeline | Day groups, icon per action, old value struck through → new value. |
| Command palette | Fuzzy search of guests and nodes; opens the side panel. |
| Cluster map | Collapse many guests into a summary node; animated edges for running guests; proposed migrations as dashed edges. |
| Widget dashboard | react-grid-layout, saved named layouts, presets, collapsible section widgets, JSON export/import. Heavy; a show/hide/reorder list would capture most of the value. |
| Appearance | Light/dark/system, light background tints, style presets with adjustable glass blur. |
| Demo mode | Banner, blocked mutations, per-node synthetic load profiles that show real imbalance. Useful for screenshots and docs. |

## 8. Not worth adopting

Multi-cluster/MSP tenancy, cross-hypervisor (VMware/Hyper-V/Nutanix/XCP-ng) import,
noVNC/SPICE consoles, firewall and microsegmentation management, compliance/CIS scoring,
CVE scanning, PBS management, Ceph views, i18n, the full widget-grid dashboard and the
three-node HA control plane. They belong to a full management platform, not a balancer.

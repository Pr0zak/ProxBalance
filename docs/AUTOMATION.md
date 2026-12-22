# Automated Migrations

ProxBalance can migrate VMs and containers on a schedule, based on its suggestions, your placement rules and safety checks. It runs in one of two modes: automatic, or semi-automatic, where most moves wait for your approval.

---

## Table of Contents

- [Quick Start](#quick-start)
- [Configuration](#configuration)
- [Semi-automatic mode](#semi-automatic-mode)
- [Scheduling](#scheduling)
- [Safety Checks](#safety-checks)
- [Tag Behavior](#tag-behavior)
- [Maintenance Mode](#maintenance-mode)
- [Distribution Balancing](#distribution-balancing)
- [Monitoring](#monitoring)
- [Change log](#change-log)
- [Troubleshooting](#troubleshooting)

---

## Quick Start

1. Open the **Automation** page (`#/automation`)
2. In **Quick Setup**, switch automation on (dry run is on by default) and pick a mode: Automatic or Semi-automatic
3. Review the Schedule, Filters and Behavior tabs and save any edits
4. Watch the decisions in **History & Logs**, or trigger a forced dry run from the API: `curl -X POST http://<host>/api/automigrate/test`
5. Turn dry run off when ready

Recommended approach: run in dry-run mode for several days, review logs, then enable live migrations with conservative settings.

`POST /api/automigrate/test` always runs as a dry run, whatever the `dry_run` setting: it never migrates, sends no notifications and does not count as an observation for Smart Migrations. **Run Now** (on the dashboard's auto-migration banner, or `POST /api/automigrate/run`) runs a real cycle with the configured `dry_run` value.

---

## Configuration

### Web UI

The **Automation** page has a Quick Setup strip above five tabs, each deep-linkable as `#/automation/<tab>`:

| Tab | Contents |
|-----|----------|
| Schedule | When to migrate: status line, weekly grid, check interval, migration and blackout windows, timezone |
| Filters | What to migrate: triggers (recommendation thresholds), limits, Guest Rules (tag rules and the [placement rules list](#placement-rules-list-and-enforce-now)), distribution balancing |
| Behavior | How to migrate: safety checks, failure handling, Smart Migrations, scoring and sensitivity, the Proxmox CRS setting |
| History & Logs | Migration History, Script Logs (the automation log) and the [Change log](#change-log) |
| Reference | How decisions are made |

Quick Setup shows one status line (state, the reason, the last run and its result, and the next check) over three tiles: the automation switch, dry run, and sensitivity, with the mode choice under the switches and, in semi-automatic mode, the **Waiting for approval** list. The automation and dry-run switches take effect immediately, each with its own confirmation. Every other edit is staged and saved together from the "N unsaved changes · Discard · Save changes" bar; leaving the page with pending edits asks first.

### Key settings

| Setting | Default | Description |
|---------|---------|-------------|
| Enable Automation | `false` | Master switch |
| Dry Run | `true` | Simulate without executing |
| Mode (`mode`) | `automatic` | `automatic` or `semi`. See [Semi-automatic mode](#semi-automatic-mode) |
| Approval expiry (`approval_ttl_hours`) | `24` | Semi-automatic mode: hours a queued move waits for approval (1-168) |
| Check Interval | `5 min` | How often the engine evaluates |
| Min Confidence Score | `75` | Minimum suitability rating (0-100) |
| Max Migrations Per Run | `3` | Rate limit per cycle |
| Max Concurrent | `1` | Concurrent migration limit |
| Max Into One Node Per Run | `0` (off) | Most migrations one target node may receive in a run (0-5). See [Target inflow cap](#target-inflow-cap) |
| Cooldown | `30 min` | Time between migrations per guest |

### Semi-automatic mode

Quick Setup has a mode choice under the two switches. It acts immediately, like the switches.

| Mode | What runs on its own | What waits |
|------|----------------------|------------|
| Automatic (default) | Every move that passes the rules | Nothing |
| Semi-automatic | Maintenance evacuations, and moves whose **source** node is over its critical limit | Every other move the run would have made |

The critical limit is the pair of target safety limits under **Safety checks**: `max_node_cpu_percent` (default 85, on the ~15-minute CPU average) and `max_node_memory_percent` (default 90). A node over either one is too busy to receive guests, and in semi-automatic mode its guests can leave without approval. The **Max target CPU** and **Max target memory** fields on Automation → Behavior are these same settings, and their help says so.

In the UI, a suggestion that would wait for approval says **Asks you first** on its card (evacuations still run on their own), the Reference tab has a "Runs without asking?" step, and Quick Setup's last-run line says when moves are waiting.

The split happens after every other rule, so semi-automatic mode never runs a move that automatic mode would refuse: windows, blackouts, cooldown, confidence, Smart Migrations observation, HA rules, tag rules, target storage, the inflow cap and target safety all still apply. Affinity companions follow a move that runs, as in automatic mode.

**Waiting for approval.** Each queued move appears in Quick Setup (guest, from → to, why; the full reason, confidence and expiry under the row's arrow) with **Approve** and **Dismiss**; the dashboard's automation banner shows "N moves waiting for approval". The queue is stored in SQLite (`approval_queue`), one entry per guest:

- A later run that wants the same guest on a different target replaces the entry (and its approval).
- An entry is removed when the guest no longer has a recommendation, after `approval_ttl_hours` (default 24), or when its move runs.
- A run queues at most as many moves as it could have executed (`max_migrations_per_run` minus moves already made); the rest are recorded as lower priority, as in automatic mode.

**Approve** marks the entry approved and starts a run (the same path as Run Now), which executes it with every check evaluated again. If a check fails (for example outside the migration window, or the target is now too busy) the move stays approved and runs on a later check, until it expires or its recommendation changes. If a migration is already running, the move runs on the next check.

**Dismiss** hides the move; it is not asked again until the entry expires or the target changes.

**Dry run wins.** With dry run on, semi-automatic runs record which moves they would queue (shown as "would ask") but never write the queue, ignore approvals, and the approve endpoint refuses. `POST /api/automigrate/test` never touches the queue.

In run history a queued move has its own action, `queued`, and its own colour in Recent checks ("needs approval"). A move that ran without approval in semi-automatic mode carries `auto_run` (`evacuation`, `critical` or `approved`) and `auto_run_detail` in its decision. With `notifications.on_queued` (default on) a notification is sent once per guest and target when a move starts waiting.

### Sensitivity

Quick Setup's sensitivity chips set `migration_settings.sensitivity`, which scales the penalty scoring used to generate recommendations (see `GET`/`PUT /api/migration-settings`):

| Level | Behavior |
|-------|----------|
| 1 Conservative | Only clear, sustained problems |
| 2 Balanced (default) | Acts when trends show growing problems |
| 3 Aggressive | Rebalances proactively for modest gains |

Sensitivity does not change the rules above (confidence, per-run limit, cooldown).

### Direct config editing

```bash
pct exec <ctid> -- nano /opt/proxmox-balance-manager/config.json
```

See [Configuration Reference](CONFIGURATION.md) for all available options.

---

## Scheduling

### Migration windows

Define when migrations are allowed:

```json
"migration_windows": [
    {
        "name": "Nightly Window",
        "enabled": true,
        "days": ["monday", "tuesday", "wednesday", "thursday", "friday"],
        "start_time": "22:00",
        "end_time": "06:00",
        "timezone": "America/New_York"
    }
]
```

- If the `migration_windows` list is empty, migrations are allowed at any time
- If the list has windows but **every one is disabled**, migrations are blocked at all times. Only an empty list means "unrestricted". The dashboard banner and the Automation page apply the same rule
- A window matches only on its listed `days`. Start and end times are inclusive
- Cross-midnight windows are supported (`22:00` to `06:00`). A window's days are the days it starts on: a window listed for Friday covers Friday 22:00 through Saturday 06:00. (Before v2.13.1 both parts were checked against the current day, so the same window covered Friday 00:00-06:00 and Friday 22:00-24:00 instead.)
- Times are evaluated in the window's `timezone` if set, otherwise in `schedule.timezone` (default `UTC`). The web UI sets `schedule.timezone` for all windows

### Blackout windows

Define when migrations are blocked. Blackout windows always override migration windows.

```json
"blackout_windows": [
    {
        "name": "Business Hours",
        "enabled": true,
        "days": ["monday", "tuesday", "wednesday", "thursday", "friday"],
        "start_time": "08:00",
        "end_time": "18:00"
    }
]
```

### Evaluation logic

1. If migration windows are defined and none is active (including when all are disabled): skip
2. If an enabled blackout window is active: skip
3. Otherwise: evaluate and migrate

The dashboard's auto-migration banner and the Automation page's status line evaluate the saved schedule with the same rules and say when automation can next act (for example "outside migration windows · can act next Sun 03:00").

---

## Safety Checks

Safety checks run before every migration. If any check fails, the migration is skipped.

| Check | Default | Description |
|-------|---------|-------------|
| Cluster health | `true` | Verifies the cluster is healthy |
| Require quorum | `true` | Ensures a majority of nodes are online |
| Max node memory | `90%` | Rejects target nodes above this memory threshold |
| Max node CPU | `85%` | Rejects target nodes above this CPU threshold |
| Abort on failure | `true` | Stops the rest of the run's moves after one fails (`pause_on_failure` also turns automation off; see [Configuration](CONFIGURATION.md#safety-checks)) |

### Target inflow cap

`rules.max_target_inflow_per_cycle` (Automation → Filters → Limits, "Max into one node per run") caps how many migrations a single run may send to the same target node. Without it, a run with `max_migrations_per_run: 3` can move three guests onto the emptiest node before the scores are re-read, which often overshoots and starts the next run moving guests back out.

- `0` (default) turns the cap off. Valid values are 0-5; the API rejects anything else with HTTP 400, and an out-of-range value edited into `config.json` by hand is clamped.
- Each successful migration to a node counts, and so does every affinity companion that follows it there. Companions are never held back by the cap, because the group has to stay together.
- A recommendation whose target is at the cap is skipped with the reason "Target inflow cap: <node> already received N migrations this run" and `skip_code: "target_inflow_cap"` on its decision. The run then takes the next eligible recommendation for a different node, so the cap redistributes moves rather than only cutting them.
- The cap applies to maintenance evacuations too: draining a node takes more runs, but the receiving nodes are not flooded.
- Only migrations started by the current run are counted. Migrations still running from an earlier run or started by hand are covered by `max_concurrent_migrations`, not by this cap.

Manual plans on the dashboard (Suggestions > Run plan) are not blocked by the cap, in the same way `max_migrations_per_run` does not limit them. When the plan you are about to run sends more guests to one node than the cap allows, the Suggestions tab shows a warning naming the node and offers to leave the extra moves out of this run; you can still run the plan as it is.

### Target storage

A migration copies every disk on node-local storage (local-lvm, a ZFS pool, a directory) onto the storage with the same id on the target node. Before each move the engine projects that storage's usage after the copy, adding the disks of guests this run has already moved there. Shared storage (NFS, CIFS, PBS, Ceph, shared LVM/iSCSI: anything Proxmox marks `shared`) is not copied and never counts. Disk sizes are the provisioned sizes from the guest config, which is the worst case for thin storage.

- If a disk won't fit (projected usage above 100%, or more data than the storage's free space), the move is skipped with the reason "Target storage full: local-lvm on orion: 96% → 104% (40 GB won't fit)" and `skip_code: "target_storage_full"` on its decision. This applies to maintenance evacuations and affinity companions too, because Proxmox would fail the migration anyway.
- If any storage would end above 90%, the move still runs, and its decision carries `storage_warning` (for example "Target storage nearly full: local-lvm on orion: 85% → 95%"), which is also written to the automation log.
- The recommendation engine already avoids targets whose storage can't hold the guest, so a skip here usually means storage filled up since the recommendations were generated, or an earlier move in the same run took the room.
- No disk data (a cache from a collector before this feature) or no usage numbers for the storage means no check: missing data never blocks a move.

### Live migration limits

Two Proxmox limits apply only to a **running VM**, because it moves live. Containers restart on the target and stopped VMs move cold, so neither is affected.

- **QEMU version.** A running VM uses the machine type it started with, for example `pc-q35-11.1`. A node whose QEMU is older than that version (here, 11.0) can't receive it, and Proxmox aborts the migration. The check uses the VM's running machine type, not the source node's QEMU package: a VM started before its node was updated still runs the older machine type and can move to a node that hasn't been updated yet.
- **CPU type host.** A VM with `cpu: host` sees the exact CPU of its node. Proxmox supports live migration of such a VM only between nodes with the same CPU model, so a node with a different CPU is not a target. Switching the VM to a generic CPU type such as `x86-64-v2-AES` removes the limit.

The collector reads each node's Proxmox VE and QEMU versions and CPU model, and each running VM's machine type and CPU type (`/nodes/{node}/status`, `/nodes/{node}/apt/versions` and `/nodes/{node}/qemu/{vmid}/status/current`, all readable by a read-only token). Suggestions, automation, affinity companions, placement rules, the evacuation plan, the rolling-update plan, the Migrate dialog, the map's drag preview and `POST /api/migrate` all leave out a target that would fail, with the reason. Missing data never blocks a move.

Nodes on different Proxmox versions are listed under **Needs attention**; that is normal during a rolling upgrade, so it is not sent as a notification. A running VM that no other node can take live is listed and sent (see [Notifications](NOTIFICATIONS.md#problems-that-need-you)): update the older nodes, or stop the VM to move it.

### Container bind mounts

A container with a bind mount (`mp0: /nfs/DATA/ZILO,mp=/srv/zilo,shared=1`) starts only on a node where the host path exists. Proxmox can't see host mounts, so ProxBalance checks the path through a path-based storage that covers it: if the source node has a storage whose path is the longest prefix of the bind-mount source (for example a `dir` storage `nfs-data` at `/nfs/DATA`), the target must have that storage, active. Otherwise the target is left out with a reason such as "bind mount /nfs/DATA/ZILO needs storage nfs-data, which is inactive on this node".

Storages that cover a path without any setup:

- `dir` storages (their `path`).
- NFS, CIFS/SMB, CephFS and GlusterFS storages, mounted by Proxmox at `/mnt/pve/<id>`. A bind mount such as `/mnt/pve/nas/media` is checked against storage `nas`.
- ZFS pools (their `mountpoint`, or `/<pool>`).

A bind-mount source that no storage covers is not checked. The suggestion and the Migrate dialog then say so: "Bind mount /nfs/MEDIA not checked: no Proxmox storage covers it".

To cover a share that the node mounts itself (autofs, fstab, systemd), add a `dir` storage for it on all nodes, with no directories created:

```
pvesm add dir nfs-data --path /nfs/DATA --content snippets --create-base-path 0 --create-subdirs 0 --shared 1
```

Proxmox then reports the storage inactive on a node where the path is missing, and shows it with a question mark in its own interface. The same checks as the live-migration limits use it: suggestions, automation, the evacuation plan, the rolling-update plan, the Migrate dialog, the map's drag preview and `POST /api/migrate`. The collector reads storage paths from `/storage` (read-only token).

A running container moves with a restart. If the move task does not end OK and the container is not running afterwards (the start on the target failed), automation and node evacuation move it back to the source node and start it there. The status is read from the node itself, with up to 30 seconds for the container to report running. The move is then recorded as failed with what happened, for example "Did not start on pve13; moved back to pve3 and started", and the failed-move notification carries that text. This needs a token that can migrate and start guests; a move started from the Migrate dialog is not covered.

### Snapshots on local LVM storage

Proxmox can't move a disk that has snapshots when the disk is on local LVM or LVM-thin storage: the move aborts with "non-migratable snapshot exists", after a running container has already been stopped for it. A guest with a snapshot and a disk on such a storage is not moved to any node, with the reason "snapshot pre-ha on local-lvm (lvmthin); Proxmox can't move a disk with snapshots on this storage type". Deleting the snapshots makes it movable again. ZFS and shared storages are not affected. The collector reads the newest snapshot's name from the guest config (`parent`).

A node that has a newer build of its running kernel installed (for example running 7.0.2-6 with 7.0.14-32 installed) is listed as **needs a reboot**, and its node panel shows "reboot pending". Only the series the node runs counts, so a node pinned to an older kernel series on purpose is not flagged. This is not sent as a notification.

### Duplicate migration prevention

Before starting a migration, the engine queries the Proxmox task API for running migrations. If a guest already has an active migration, it is skipped. This prevents lock conflicts from overlapping automation cycles.

### Rollback detection

The engine tracks recent migration history to detect "ping-pong" scenarios where a guest is migrated back and forth. Rollbacks are logged and the guest is placed on cooldown.

### Moving a guest back

Moving a guest back to a node it left in the last 14 days needs 10 more points of confidence than `min_confidence_score` (at most 99). Such returns were about a fifth of all moves and mostly happened just after the cycle-detection window had passed. The decision then reads "Confidence N% below the M% needed to move it back to <node>, which it left recently". Maintenance evacuations are exempt.

### Failed moves

A failed migration starts a backoff for that guest: it waits 24 hours, doubling with each failure in the last 7 days, up to 7 days. Two failures to the same target within 30 days park that move: automation doesn't try it again until fewer than two of those failures fall in the last 30 days (30 days after the earlier one), and the decision says to check why or move the guest by hand. Before, a failure didn't count toward the cooldown, so the same move was retried at once (restarting a container each time). Maintenance evacuations are exempt from the backoff.

To see why a move failed, open **Automation → History & Logs → Migration History**, filter by **Failed** and expand the row: it shows the error Proxmox returned. `GET /api/attention` (and the MCP server's attention list) also lists moves that failed in the last 24 hours, with the error.

### Moves made outside ProxBalance

The collector notices a guest that changed node without a ProxBalance migration (moved by hand in Proxmox, by HA or by another tool) and records it in the migration history as an `external` move. Cooldowns, cycle detection and the move-back rule count these moves too.

### ProxBalance's own guest

Automation never moves the guest ProxBalance runs in: a restart would kill the run mid-migration. The only exception is evacuating a node in maintenance. The guest is found the same way as for the rolling update plan (`rolling_update.self_vmid`, else a guest named like the container's hostname, else one named `proxbalance`). On a default install the container also carries the `ignore` tag, so it stays on a node in maintenance as well; move it by hand.

---

## Tag Behavior

| Tag | Effect on automation |
|-----|---------------------|
| `ignore` | Guest is never auto-migrated (when `respect_ignore_tags` is `true`) |
| `no-auto-migrate` | Guest is never auto-migrated (alternative to `ignore`) |
| `exclude_*` | Anti-affinity: guests sharing the same `exclude_` tag are kept on separate nodes (when `respect_exclude_tags` is `true`) |
| `affinity_*` | Soft affinity: a move that splits guests sharing the same `affinity_` tag costs `affinity_soft_penalty` score points but is allowed (when `respect_affinity_rules` is `true`) |
| `affinity_req_*` | Required (hard) affinity: the group `affinity_<name>` moves together through companion migrations |
| `auto_migrate_ok` | Whitelist mode: only tagged guests are migrated (when `require_auto_migrate_ok_tag` is `true`). The older `auto-migrate-ok` spelling also works |

### Ignore and no-auto-migrate

Both `ignore` and `no-auto-migrate` prevent a guest from being automatically migrated. They are checked independently — a guest with either tag is skipped. The `ignore` tag is controlled by the `respect_ignore_tags` setting, while `no-auto-migrate` is always enforced. The recommendation engine never suggests a guest with the `ignore` tag, so it is not suggested for maintenance evacuation either (see [Maintenance mode override](#maintenance-mode-override)).

The installer automatically applies the `ignore` tag to the ProxBalance container itself, and automation also refuses to move the guest it runs in (see [ProxBalance's own guest](#proxbalances-own-guest)).

### Anti-affinity (exclude_* tags)

Guests tagged with the same `exclude_<group>` tag are prevented from being placed on the same node. This is useful for separating redundant services (e.g., two database replicas).

```bash
# Tag two database VMs to stay on separate nodes
pvesh set /nodes/orion/qemu/101/config --tags "exclude_database"
pvesh set /nodes/lyra/qemu/102/config --tags "exclude_database"
```

When the automation considers migrating a guest, it checks whether the target node already hosts another guest with the same `exclude_*` tag. If so, the migration is blocked. Anti-affinity is always a hard rule.

### Affinity rules (affinity_* tags): soft or required

Guests tagged with the same `affinity_<group>` tag prefer the same node. The rule is **soft**: when the recommendation engine scores a target that would leave the guest with fewer group members than it has now (more members on the source than on the target), it adds `affinity_soft_penalty` (default 15, the same as the default `min_score_improvement`) to that target's score. A split therefore needs about twice the usual gain, but it is allowed, and no companion migrations are generated. The recommendation lists the groups it splits in `affinity_split`, and its card says "Splits soft group ...".

To make a group **required** (hard), tag at least one member `affinity_req_<group>`. `affinity_req_web` and `affinity_web` are the same group `affinity_web`; one `affinity_req_` tag makes the whole group required. Both are valid Proxmox tags. Required groups keep the companion behaviour:

```bash
# Tag VMs that must stay together
pvesh set /nodes/orion/qemu/200/config --tags "affinity_req_webstack"
pvesh set /nodes/orion/qemu/201/config --tags "affinity_req_webstack"
```

Companion migration behavior (required groups only):
- The first guest recommended for migration is the **group leader**
- All other group members not already on the target node become **affinity companions**
- Companions that have the `ignore` tag, are stopped, or have pinned disks are skipped
- Recommendation cards show "AFFINITY GROUP LEADER" and "AFFINITY COMPANION" badges

Controlled by `respect_affinity_rules` (default: `true`). Turning it off disables both the soft penalty and companion migrations.

> **Upgrading:** before v2.19 every `affinity_*` group was required. Existing `affinity_*` tags are now soft. Retag a group `affinity_req_<name>` to keep companion migrations for it.

### Pool rules

Proxmox resource pools can act as affinity or anti-affinity groups. The collector reads `/pools` (read-only; the token needs `Pool.Audit` on the pools). Configure under `automated_migrations.rules`:

```json
"pool_rules": {
  "db-replicas": "anti-affinity",
  "webstack": { "type": "affinity", "required": true }
}
```

A pool's members are the guests in it. Anti-affinity pools are always hard; affinity pools are soft unless `required` is `true`. If the collector cannot read the pools, pool rules are ignored (logged once) and the rules list says so.

### Placement rules list and "Enforce now"

**Automation → Filters → Guest Rules** lists every rule from tags and pools, marked Hard or Soft, with where its members run (expand a rule for its members). When a hard rule is broken (two anti-affinity members on one node, or a required group split across nodes), **Enforce now** shows the moves that would fix it and any guests it can't move, and asks before running them:

- Anti-affinity: on each shared node, the member that is hardest to move (unmovable, then the most memory) stays; the others go to the best-scoring node with no member.
- Required affinity: members join the node holding an unmovable member, or else the node with the most members.
- Targets respect memory capacity, other anti-affinity rules, Proxmox HA rules and maintenance mode. Soft rules are never enforced.

Confirmed moves start through the batch migrate path. When automation is in dry-run mode nothing moves and the dialog says so. See [API](API.md#placement-rules).

### Whitelist mode

When `require_auto_migrate_ok_tag` is enabled, only guests with the `auto_migrate_ok` tag (the tag the web UI applies) are considered for automated migration. The older `auto-migrate-ok` spelling is also accepted. All other guests are skipped regardless of cluster conditions.

### Maintenance mode override

The `ignore` tag holds in maintenance too: those guests stay on the node, as the manual evacuation plan already did, and the maintenance confirmation names them so you can shut them down or move them yourself. Other tag restrictions are bypassed for maintenance evacuations: guests with `no-auto-migrate` are moved, and automation's `exclude_*` check is skipped. HA-managed guests are evacuated. See [Maintenance Mode](#maintenance-mode).

> **Upgrading:** before v2.25.0, live automation evacuated guests with the `ignore` tag as well.

---

## Maintenance Mode

Maintenance mode is stored on the server in `automated_migrations.maintenance_nodes`, so every browser and the automation service see the same list. Put a node into maintenance from its node window on the dashboard (you are asked to confirm), or by posting the list to `POST /api/automigrate/config` (see [API](API.md#maintenance-mode)).

What happens next depends on the automation state:

- **Live automation:** the next run starts moving guests off the node, running and stopped, up to `max_migrations_per_run` per run. Maintenance moves bypass the observation period, cooldown, failed-move backoff, move-back rule, confidence threshold, conflict gate and the `no-auto-migrate` and `exclude_*` tags. Migration and blackout windows still apply. Guests with the `ignore` tag stay; the confirmation names them.
- **Dry run or automation off:** nothing moves on its own. Use the node's evacuation plan to move guests manually.

The recommendation engine also treats maintenance nodes as sources to empty (including HA-managed guests, but not guests with the `ignore` tag) and never as targets. Pinned guests still cannot be moved: guests with passthrough disks, VMs with PCI or USB passthrough, and containers using host hardware devices (see [Pinned guests](#pinned-guests)).

### Pinned guests

Some guests can't be moved by a migration and are left out of suggestions, automation and evacuations:

- VMs with passthrough disks, PCI passthrough (`hostpciN`) or host USB passthrough (`usbN`): Proxmox refuses to migrate them.
- Containers with device entries (`devN`) for hardware tied to the host: GPU and render nodes (`/dev/dri`, `/dev/nvidia*`, `/dev/kfd`), accelerators (`/dev/accel`, `/dev/apex`), video and media devices, USB devices (`/dev/bus/usb`), and serial ports (`/dev/ttyUSB*`, `/dev/ttyACM*`, `/dev/serial`, `/dev/hidraw*`). A migration restarts the container on a node that lacks the device, where it fails to start. Generic devices every node has (`/dev/net/tun`, `/dev/fuse`, `/dev/kvm`) don't pin.

The guest panel names the device keys that pin a guest, for example "Host hardware devices (dev0)".

> **Upgrading:** before v2.25.0, containers with device entries were not pinned.

---

## Distribution Balancing

Addresses uneven guest counts across nodes, independent of resource usage.

```json
"distribution_balancing": {
    "enabled": false,
    "guest_count_threshold": 3,
    "max_cpu_cores": 2,
    "max_memory_gb": 4
}
```

- **Threshold**: Only triggers when the difference in guest counts between nodes reaches this value (at least 3)
- **Size limits**: Only considers small guests (by CPU and memory) to minimize migration impact
- **Rest**: a guest that moved in the last 7 days isn't moved again, and none goes back to a node it left in the last 14 days
- Nodes that are offline or in maintenance take no part, and a target must stay under the CPU and memory thresholds
- Set `max_cpu_cores` or `max_memory_gb` to `0` for no limit

---

## Monitoring

### Web UI

- **Dashboard banner**: automation state, when the schedule next lets it act (or which blackout is active), the last move, a "Watching N guests" list of guests under observation, and **Run Now**
- **Active Migrations KPI**: migrations in flight, with progress and a Cancel button
- **Automation page, Quick Setup**: state, reason, last run result and the next check (with "will skip" when the schedule blocks it)
- **History & Logs tab**: paginated recent migrations with status and decisions, a log viewer (last 500 lines of the automation journal) with Download, and the change log
- **Waiting for approval** (semi-automatic mode): in Quick Setup, and as "N moves waiting for approval" on the dashboard
- **Insights page**: measured migration outcomes (see below)

### Migration outcomes

Outcomes are recorded for automated migrations (after the Proxmox task completes), affinity companion migrations and manual migrations. Snapshots of the source node are still taken 5 minutes, 1 hour and 24 hours after each move, but the verdict on a move comes from day averages:

- The source node's average CPU over the 24 hours before the move is compared with its average from 1 hour to 24 hours after (the first hour holds the migration's own traffic).
- What the untouched nodes did over the same day is subtracted, so a quieter day across the cluster isn't credited to the move.
- The relief is compared with the guest's own share of the node's CPU, the most the move could free. Moves made together off one node within 30 minutes share one measurement.
- A change smaller than the normal day-to-day swing of a node (8 points) is not credited. A guest using less than about 4 points of its node's CPU can't show up either way and reads **too small to tell** (`inconclusive`).

Verdicts are `beneficial`, `neutral`, `harmful` (the source got at least 8 points busier, or the move added at least 8 points to the target and left it busier than the source had been) and `inconclusive`. Each window needs at least three readings spanning half of it, so verdicts work at any collection interval. Snapshots taken long after their window (for example after downtime) are flagged `late` and the move is `inconclusive`.

On Insights, each move is judged on what it was for, read from its reason: a CPU move on source CPU, a memory move on source memory, an IO-wait move on IO wait. Placement-rule and guest-count moves are shown but not judged ("rule move"), and neither are moves made by hand.

**Outcome learning** (Smart Migrations, `standard` level and above) uses only these windowed verdicts from the last 90 days. When at least five judged moves between the same source and target exist and more than half were `harmful`, moves on that path need 1.3 times the minimum confidence. The prediction behind "prediction accuracy" is the guest's expected CPU relief, compared with the measured relief; the confidence penalty for poor accuracy waits for five measured moves. Existing outcomes were re-judged this way once on upgrade; those older than the 90 days of stored metrics became `inconclusive`, so the gate may not apply to a path until new moves are judged.

### Recent checks

The dashboard's automation status has a strip of squares, one per automation check over the last 24 hours, labelled by day (Yesterday, Today). The colour says what the check did: grey nothing to do, violet waiting (observation), amber would move (dry run), filled moved, red failed, hatched skipped, and a hollow square for a move queued for approval. Tap a square for that check's decisions.

### Command line

```bash
# Follow logs in real-time
pct exec <ctid> -- journalctl -u proxmox-balance-automigrate.service -f

# View recent logs
pct exec <ctid> -- journalctl -u proxmox-balance-automigrate.service -n 100

# Check timer status
pct exec <ctid> -- systemctl list-timers proxmox-balance-automigrate.timer

# Search for a specific guest
pct exec <ctid> -- journalctl -u proxmox-balance-automigrate.service | grep "VM 120"
```

### History via the API

```bash
# Automation runs with their decisions
curl "http://<host>/api/automigrate/history?type=runs&limit=20"

# Individual migrations
curl "http://<host>/api/automigrate/history?type=migrations&limit=100"
```

---

## Change log

**Automation → History & Logs → Change log** is the audit log. It records, newest first:

| Group | Recorded |
|-------|----------|
| Migrations | Manual moves, batches, rollbacks, evacuations, Enforce now, and automation's own moves and failures |
| Approvals | Queued moves approved or dismissed |
| Settings | Automation on/off, dry run, mode, maintenance on/off, and every other saved setting (names of the changed keys only, never their values) |
| Tags and alerts | Tags added or removed, alert silences |
| Services | Run Now, service restarts |
| Updates | Started, finished, failed or rolled back |

Each entry has a time, a source (`user`, `automation` or `system`), one summary sentence and details. For requests from a browser, the client address is recorded as the actor. Filter by source or type in the UI, or use `GET /api/audit-log` (see [API](API.md#get-apiaudit-log)). Entries are kept for 180 days. On first use, past automatic migrations are imported from the migration history.

---

## Troubleshooting

### Automation not running

```bash
# Check timer is enabled
pct exec <ctid> -- systemctl is-enabled proxmox-balance-automigrate.timer

# Check timer schedule — should show a future NEXT timestamp
pct exec <ctid> -- systemctl list-timers proxmox-balance-automigrate.timer

# Check config
pct exec <ctid> -- jq '.automated_migrations.enabled' /opt/proxmox-balance-manager/config.json
```

If `NEXT` is `n/a`, the timer has no future trigger. As of v2.9.0 the unit
uses wall-clock `OnCalendar=*:0/N` so this should be self-healing — but
older installs may still carry the legacy `OnUnitActiveSec=` drop-in,
which silently breaks the schedule the first time the service exits
non-zero. Either run `bash post_update.sh` (auto-migrates the drop-in)
or rewrite it manually:

```bash
pct exec <ctid> -- bash -c '
  cat > /etc/systemd/system/proxmox-balance-automigrate.timer.d/interval.conf <<EOF
[Timer]
OnUnitActiveSec=
OnCalendar=
OnCalendar=*:0/30
EOF
  systemctl daemon-reload
  systemctl restart proxmox-balance-automigrate.timer
'
```

### Migrations skipped

Check the run decisions (History & Logs) or the journal for skip reasons:

- "In cooldown period" -- guest was recently migrated (moves made outside ProxBalance count too)
- "Confidence N% below minimum M%" -- suitability too low
- "Confidence N% below the M% needed to move it back to <node>, which it left recently" -- see [Moving a guest back](#moving-a-guest-back)
- "Its last move failed; waiting N h before trying again" -- failed-move backoff
- "Moving it to <node> failed N times in 30 days; not tried again automatically" -- the move is parked; see [Failed moves](#failed-moves)
- "ProxBalance runs in this guest; it doesn't move itself" -- see [ProxBalance's own guest](#proxbalances-own-guest)
- "Outside all migration windows" -- scheduling restriction (also shown when every migration window is disabled)
- "In blackout: <name>" -- blocked by a blackout window
- "Migration conflict on target <node>" -- several moves into one node would exceed the safety limits
- "Target inflow cap: <node> already received N migrations this run" -- the node reached `max_target_inflow_per_cycle` this run; the guest is reconsidered next run
- "Cluster not quorate" -- safety check
- "Maximum concurrent migrations already running" -- concurrency limit
- "Target storage full: ..." -- the target's local storage can't hold the guest's disks
- "Blocked by Proxmox HA rules: ..." -- a Proxmox HA rule forbids the target
- Mode `dry_run` -- simulation mode, nothing is executed
- In semi-automatic mode, a move that is not an evacuation or a move off an overloaded node is queued (`queued`) instead of run; approve it in Quick Setup

### Schedule says blocked although windows are defined

If every migration window is disabled, automation is blocked at all times; only an empty window list means "no restriction". Enable at least one window, or delete them all. Also check that the current day is in the window's `days` (for an overnight window, list the day it starts; the after-midnight part applies to the following day) and that `schedule.timezone` is what you expect.

### Migrations failing

```bash
# View error details
pct exec <ctid> -- journalctl -u proxmox-balance-automigrate.service | grep -i "error\|failed"

# Check Proxmox tasks
pvesh get /cluster/tasks | jq '.[] | select(.status != "OK")'
```

The error Proxmox returned is shown when you expand the move in **History & Logs → Migration History** (filter by **Failed**), and in `error_message` from `GET /api/automigrate/history?type=migrations`. A failed move also starts the [failed-move backoff](#failed-moves).

Common causes: storage incompatibility, insufficient resources on target, guest locked by another operation, API token lacks migration permissions, or a container using a device the target doesn't have.

---

[Back to Documentation](README.md)

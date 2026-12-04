# ProxBalance improvement plan (from the ProxCenter review)

Started 2026-10-11. Source findings: [`docs/research/proxcenter-review.md`](research/proxcenter-review.md).

Update the **Status** column and the progress log as work lands. Status values:
`todo`, `decide` (blocked on a decision below), `in progress`, `testing` (on its branch,
being verified), `merged` (on `main`), `dropped`.

**License reminder:** ProxCenter is AGPL-3.0. Reimplement ideas; never copy its code.

---

## How work flows

1. One branch per feature, cut from `main`, named in the table (`feat/…`, `fix/…`).
   Branches are created when work on the item starts, not ahead of time.
2. Every branch needs, before merge:
   - `python3 -m pytest tests/ -v` passes, with new tests for any new logic (see "Testing").
   - `./build.sh` succeeds (esbuild + Tailwind) if `src/` changed.
   - `/light-sweep` is clean if UI classes changed.
   - `/pre-merge-audit` run once.
   - The UI checklist for that item ticked (see "UI changes to test").
   - Verified on the staging target (decision D1) — never by deploying the branch to production
     with automation live.
3. Merge to `main` with a Conventional Commit message, then deploy to production.
4. Anything that changes what `automigrate.py` decides runs in **dry-run on staging for at
   least 24 hours**, comparing its decisions with `main`'s, before merge.

---

## Priority list

P1 = small, contained, high value. P2 = medium effort or needs a decision. P3 = larger or
optional.

| # | Pri | Item | Branch | Decision | Status |
|---|---|---|---|---|---|
| 0 | P1 | Release pipeline + release-only updates: CI on every push; release workflow publishes only after CI passes and attaches a checksummed web bundle; update channels (stable/beta/dev); updater runs as its own systemd unit with backup, verified bundle, health check and automatic rollback; installer defaults to latest release. Includes #27 (CI). | `feat/release-pipeline` | — | merged (v2.16.0) |
| 1 | P1 | Show the "seen in N runs" count on recommendation rows and in the side panel (counter already exists in `automigrate.py` ~line 1005) | `feat/rec-seen-count` | — | merged (v2.16.0) |
| 2 | P1 | Explainable health score: return each penalty with its input from the scoring API; tooltip/breakdown in `ClusterHealthBreakdown.jsx`; add a cluster spread figure (max − min memory and CPU) | `feat/score-breakdown` | D2 | merged (v2.16.0) |
| 3 | P1 | Per-target inflow cap: `max_target_inflow_per_cycle` (0 = off) in automigrate and in batch plans | `feat/target-inflow-cap` | — | merged (v2.16.0) |
| 4 | P1 | PVE 9 HA rule pre-check: read `/cluster/ha/rules` + `/cluster/ha/status/current`; block targets holding a running negative-affinity peer; warn when positive-affinity peers would co-migrate; flag targets outside a restricted HA group | `feat/ha-rules-precheck` | — | merged (v2.16.0) |
| 5 | P1 | Proxmox client hardening: sanitise bare `NaN`/`Infinity` in responses; classify errors (network / timeout / application); never retry a migrate POST on another node; explicit connect and read timeouts | `fix/pve-client-resilience` | — | merged (v2.16.0) |
| 6 | P1 | Prometheus `/metrics` endpoint from `cluster_cache.json` (node CPU/mem/iowait/score, guest placement, last collection age, automigrate last run) + a Grafana dashboard JSON in `docs/` | `feat/prometheus-metrics` | D3 | merged (v2.16.0) |
| 7 | P2 | Target storage after the move: projected `usage_after_pct` and ok/warning/critical (> 90%) per recommendation and in the migrate modal | `feat/target-storage-projection` | — | merged (v2.17.0) |
| 8 | P2 | Alert hysteresis + dedupe for ProxBalance's own notifications: resolve only after 3 collections 5 points under the warning level; fingerprint repeats; silences | `feat/alert-hysteresis` | D4 | todo |
| 9 | P2 | Per-channel notification routing: event types + minimum severity per channel; HMAC-signed webhooks; per-channel sent/failed counters; add ntfy | `feat/notification-routing` | D4 | later (after #8) |
| 10 | P2 | Partial (semi-automatic) mode: high-priority moves and evacuations auto-run, the rest queue for approval | `feat/partial-automation-mode` | D5 | todo |
| 11 | P2 | Hard/soft affinity rules (`required` flag), rules from Proxmox pools, "enforce rules now" action | `feat/affinity-hard-soft` | D6 | todo |
| 12 | P2 | N-1 failure simulation: "what if node X dies" — largest guests first onto the survivor with most free RAM, list guests that fit nowhere | `feat/n1-simulation` | — | merged (v2.17.0) |
| 13 | P2 | Rightsizing hints: idle CPU (< 10% avg → `ceil(vcpus × 0.4)`), oversized RAM (< 30% avg), mostly stopped (< 30% running) — on Insights and in the guest side panel | `feat/rightsizing-hints` | — | merged (v2.17.0) |
| 14 | P2 | Comparative node chart: one overlaid chart for all nodes with a CPU/RAM toggle and legend toggles; gap fill so a lagging node keeps its line | `feat/ui-comparative-chart` | D7 | todo |
| 15 | P2 | Node role markers (source / target / maintenance / excluded) on node cards and the summary table | `feat/ui-node-roles` | — | todo |
| 16 | P2 | Forecast chart upgrade: dashed projection, "Projection →" marker, 90% line, "N days to threshold" with confidence | `feat/ui-forecast-projection` | — | todo |
| 17 | P3 | IO pressure (PSI) collection per node/guest; feed into scoring as an optional IOWait companion | `feat/psi-metrics` | D8 | todo |
| 18 | P3 | Node temperatures (hwmon over SSH) and SMART status in the node side panel | `feat/node-health-sensors` | D9 | todo |
| 19 | P3 | Guest heatmap on the dashboard (tiles per guest grouped by node; CPU/RAM modes) | `feat/ui-guest-heatmap` | — | todo |
| 20 | P3 | Table polish: inline sparklines in guest/node tables; gradient bars | `feat/ui-table-sparklines` | — | todo |
| 21 | P3 | Fullscreen / wall-monitor mode on the dashboard | `feat/ui-fullscreen` | — | todo |
| 22 | P3 | Command palette (jump to guest or node, opens side panel) | `feat/ui-command-palette` | — | todo |
| 23 | P3 | Cluster map: proposed migrations drawn as dashed source → target edges | `feat/ui-map-migration-edges` | — | todo |
| 24 | P3 | Audit log of automigrate and manual actions + change timeline view | `feat/audit-log` | — | todo |
| 25 | P3 | Diagnostics page (API reachability, token permissions, quorum, storage, SSH) | `feat/diagnostics-page` | — | todo |
| 26 | P3 | Backup coverage check (guests no vzdump job covers; `no-backup` opt-out tag) | `feat/backup-coverage` | D10 | dropped (D10) |
| 27 | P3 | CI: GitHub Actions running pytest + `node --test tests/js` + flake8 on push/PR | `chore/ci-tests` | D11 | merged into #0 |
| 28 | P3 | Rolling update planner: quorum vote math and node-by-node evacuation plan (no execution) | `feat/rolling-updates` | D12 | todo (plan only) |
| 29 | P2 | App-wide CSRF protection: one `before_request` check of `Sec-Fetch-Site` / `Origin` on mutating `/api/` requests (GitHub issue #109, from closed PR #108) | `feat/csrf-guard` | — | merged (v2.17.0) |
| — | — | Node memory source (`/nodes/{n}/status` vs `/cluster/resources`) | — | — | **dropped for this cluster**: checked 2026-10-11, both agree within 0.6 points and ZFS ARC is 0 GB on all four nodes. Revisit only if a user with ZFS reports inflated memory. |

---

## Decisions (all decided 2026-10-11: recommendations accepted)

| ID | Question | Decision |
|---|---|---|
| D1 | Where are branches tested before `main`? | **Staging container — done.** A full clone of the production container on another node, tagged `ignore;staging`, not started at boot. Uses its own Proxmox token `proxbalance@pam!staging` with the **PVEAuditor** role only (no `VM.Migrate`), so it cannot migrate even if dry-run were off. `automated_migrations.dry_run = true`, automation notifications off. It tracks `main`; to test a branch: `pct exec <staging-ctid> -- bash -c 'cd /opt/proxmox-balance-manager && git fetch && git checkout <branch> && bash post_update.sh && systemctl restart proxmox-balance'`. |
| D2 | Spread-based score: replace or add alongside? | Add the breakdown and spread figure alongside the current score; revisit replacing later. |
| D3 | Token on `/metrics`? | Open, like the rest of the app (NPM already limits it to LAN + Tailscale). |
| D4 | Notification routing vs hysteresis | Hysteresis (#8) first; per-channel routing (#9) only if notifications are still noisy afterwards. |
| D5 | Semi-automatic mode: what auto-runs? | Evacuations plus moves off a node over its critical threshold; everything else queues for approval. |
| D6 | Hard or soft tag rules? | Anti-affinity stays hard (current behaviour: the target is skipped). Affinity becomes soft unless marked required. Today an `affinity_*` group generates companion migrations so the group moves together (`recommendations.py` ~line 983); keep that for groups marked required. |
| D7 | Replace per-node charts? | Add the overlaid chart as the default view with a toggle back to per-node. |
| D8 | Is PSI available? | **Yes, no SSH needed.** The Proxmox RRD API returns `pressureiosome`, `pressureiofull`, `pressurecpusome`, `pressurememorysome`/`full` for nodes (`/nodes/{n}/rrddata`) and guests (`/nodes/{n}/lxc/{id}/rrddata`). Live node IO pressure on a test cluster ranged from 12% to 75% (avg10, "some"). |
| D9 | Temperatures need SSH | SMART through the API only; no temperatures. |
| D10 | Backup coverage in scope? | No; Atlas already audits backups. Item 26 dropped. |
| D11 | GitHub Actions CI? | Yes; tests must not need a cluster. |
| D12 | Rolling updates in scope? | Plan only: show quorum math and the evacuation plan; no apt or reboots from ProxBalance. |

---|---|---|---|
| D1 | Where do feature branches get tested before `main`? the production container is production and `/deploy` pulls whatever branch is checked out there. | (a) Clone the production container to a staging CT with automation forced to dry-run; (b) run the branch locally against the cluster (read-only token); (c) check out the branch on production with dry-run on | **(a)**: a staging CT (tag `ignore`) with its own config where `dry_run: true` is enforced. Needed before any automigrate change. |
| D2 | Should the cluster health score move to ProxCenter's spread-first model, or keep the per-node score and only add the breakdown + spread figure? | Replace / add alongside | **Add alongside.** Show the breakdown and spread first; decide on replacing only after living with both. |
| D3 | Should `/metrics` require a token? The site has no auth today. | Open on LAN / bearer token | Open, matching the rest of the site; revisit with auth. |
| D4 | Notifications today are per-provider on/off. Is per-channel severity/type routing wanted, or is hysteresis alone enough? | Hysteresis only / both | Do #8 first; do #9 only if notification noise is still a problem. |
| D5 | Partial mode changes what automation does without approval. Which moves count as "high priority"? | Evacuations only / evacuations + critical-confidence moves | Evacuations + moves whose source node is over its critical threshold. |
| D6 | Hard rules can block every move for a guest. Default for existing tag rules? | Hard / soft | Existing anti-affinity tags stay **hard** (current behaviour); affinity tags become soft unless marked. Confirm current behaviour first. |
| D7 | Replace the per-node chart grid, or add the overlaid chart next to it? | Replace / add | Add as the default view with a toggle back to per-node; remove later if unused. |
| D8 | Is PSI available? PVE 9 exposes cgroup pressure; check `/proc/pressure/io` on the nodes and the RRD fields before building. | Build / skip | Check first (10 minutes), then decide. |
| D9 | Temperatures and SMART need SSH from the ProxBalance container to the nodes. Does ProxBalance already have SSH keys there, and is that acceptable? | Use SSH / API only (SMART via API, no temps) | SMART via API only; skip temperatures unless SSH is already set up. |
| D10 | Backup coverage is outside balancing. In scope? | Yes / no | No for now; Atlas already audits backups. |
| D11 | The repo is public; CI runs in GitHub's cloud. Any objection? Tests must not need a cluster. | Add CI / keep local | Add it; the existing tests are pure. |
| D12 | Rolling updates execute apt and reboots on nodes — a large, risky feature. In scope at all? | Yes / plan-only (show the preflight, no execution) / no | Plan-only: show the quorum math and evacuation plan; leave execution to the operator. |

---

## Testing

### Automated (required per item)

| Item | Tests to add |
|---|---|
| 1 seen count | API returns the count; count resets when the recommendation changes target |
| 2 score breakdown | Penalties sum to the score; each threshold boundary (5/10/20/30 pp spread); offline nodes excluded |
| 3 inflow cap | With cap 1, three recommendations to one target → one executes; cap 0 = unlimited; batch plans respect it |
| 4 HA rules | Negative-affinity peer running on target → blocked; peer stopped → allowed; positive peer → warning lists peers; no rules / PVE 8 (endpoint 404) → no-op |
| 5 client | `NaN`/`Infinity` sanitised; each error class classified; migrate POST never retried; a 500 mentioning ECONNREFUSED is "application", not "network" |
| 6 metrics | Output parses as Prometheus text format; stale cache flagged; missing values omitted, not 0 |
| 7 storage projection | Local disk to target storage at 85% + guest 10% → critical; shared storage → no change |
| 8 hysteresis | Value oscillating around the threshold → one alert; resolves only after 3 low collections; silence suppresses |
| 10 partial mode | Evacuation auto-runs; normal move queues; dry-run still wins |
| 11 rules | Hard rule blocks; soft rule lowers score but allows; pool-derived rule resolves members |
| 12 N-1 | Known fixture → expected placement and "lost" list |
| 13 rightsizing | Each rule's boundary; first-match order |
| 17 PSI | Missing PSI fields (PVE 8) → feature silently off |

Run: `python3 -m pytest tests/ -v` and `node --test tests/js`.

### On staging (D1) before merge

- Items 3, 4, 10, 11 (anything touching automigrate decisions): 24 h dry-run on staging;
  diff its decision log against production's for the same period; every difference explained.
- Item 4: create a test negative-affinity rule in `/cluster/ha/rules` with two stopped
  throwaway CTs; confirm the block; delete the rule after.
- Item 5: simulate an unreachable node with a wrong host in the staging config. Do not
  stop pveproxy on a real node.
- Item 6: point a Prometheus scrape at staging; import the dashboard in Grafana.

---

## UI changes to test before rolling to main

For every UI branch, check **light and dark mode**, **phone width** (mobile tab bar visible,
no horizontal scroll) and **desktop**, with real cluster data on staging.

| Item | What to check |
|---|---|
| 1 seen count | Chip readable on narrow rows; tooltip explains "seen in N consecutive runs" |
| 2 score breakdown | Tooltip lists only non-zero penalties; numbers add up to the score shown; works on touch (tap, not hover) |
| 7 storage projection | Warning colours match existing tokens; modal still fits on phone |
| 10 partial mode | Mode selector explains each mode in one line; queued moves visibly differ from executed ones |
| 11 rules | Hard/soft is obvious in the rules list; "enforce now" asks for confirmation and shows what it will move |
| 12 N-1 | Picking a node shows placements and "fits nowhere" list without overflow |
| 13 rightsizing | Hints appear only with enough history; no hint on templates or stopped guests |
| 14 comparative chart | Toggle between overlaid and per-node; legend toggles; period selector still works; no chart at zero size on first render (side panel, mobile tab) |
| 15 node roles | Border colour and icon legible in both themes; legend present |
| 16 forecast | Projection visibly dashed; "N days" shows "—" when there is no trend, never 0 |
| 19 heatmap | Click opens the guest side panel; colours meet contrast in light mode |
| 20 sparklines | Offline node shows "—"; table does not get slower with all guests |
| 21 fullscreen | Enter/exit; Esc works; layout fills the screen |
| 22 command palette | Keyboard only (open, arrows, Enter, Esc); opens the right panel |
| 23 map edges | Dashed edges only for pending recommendations; disappear after execution |

All UI must use `src/utils/designTokens.js` and `SectionHeader.jsx`; no decorative chrome
(single-value sparklines, fake charts).

---

## Progress log

| Date | Item | Change |
|---|---|---|
| 2026-10-12 | 7, 12, 13, 29, mobile | **Released v2.17.0**: node-failure simulation (capacity default), right-sizing (VM totals, containers grouped), target storage projection, CSRF guard (issue #109 closed), phone-width pass and fact-based health wording. Production updated itself to v2.16.1 through the new updater. CI caught a broken merge on integration/v2.17 before release. Follow-ups found: GET /api/analyze and /api/cluster-summary can start a collection (move to POST); /api/score-history is defined twice. Next: #14/#15/#16, then wave B (#8, #10, #11). |
| 2026-10-12 | UI | **Released v2.16.1**: compact suggestion cards; automation section as a check strip, one-line last check and one-line past moves; run history kept to 300. Production (on v2.16.0, stable channel) sees it with the pre-built bundle. Next: phone-width pass over every page, then P2 wave A. |
| 2026-10-12 | 0–6 | **Released v2.16.0** through the new pipeline (CI + publish both green; web bundle and SHA256SUMS attached). Production sees it as an available update. UI redesigns (compact suggestion cards, automation story) on `integration/ui`, live on staging, for v2.16.1. |
| 2026-10-12 | 0 | Branch manager removed (5 endpoints, top-bar button, dialog; update_manager.py 1,047 → ~400 lines). Replaced by pre-releases + beta channel and the dev channel. CI green; staging updated through its own updater (backup now 101 MB compressed); removed endpoints return 404. |
| 2026-10-11 | 1, 29 | #1 gating change accepted (runs with no suggestions restart "seen" counts). 24 h staging dry-run started ~23:40 UTC; merge all seven branches to main and tag v2.16.0 after it and a UI review. PR #108 closed with review; CSRF tracked as issue #109 (item 29). |
| 2026-10-11 | 0–6 | All seven branches committed and pushed; CI green on GitHub for `feat/release-pipeline`. Combined on `integration/p1` (two merge conflicts resolved, one cross-branch test fix on #4): 240 tests pass. Deployed to staging: metrics, score breakdown, spread, HA rules collection, inflow cap and dry-run automation verified. Updater tested on staging: stable switch to v2.15.0 succeeded (6 steps), a deliberately broken build rolled back automatically, dev-channel update succeeded. DB backups now gzip-compressed (618 MB → 101 MB). Waiting on: UI review on staging, 24 h dry-run for #1/#3/#4, decision on #1 gating change. |
| 2026-10-11 | D1–D12 | All recommendations accepted. Staging container created (read-only token, dry-run, notifications off) and verified: page/API 200, collection OK, automation runs with `dry_run=True`. PSI confirmed available via the RRD API. |
| 2026-10-11 | — | Review written; plan created. Node memory source checked on the cluster and dropped (endpoints agree, no ZFS ARC). |

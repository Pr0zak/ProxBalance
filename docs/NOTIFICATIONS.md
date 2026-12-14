# Notifications

ProxBalance can send notifications for automated migration events through multiple providers. Notifications are configured within the `automated_migrations.notifications` section of `config.json`, or through the Settings page in the web UI.

---

## Table of Contents

- [Overview](#overview)
- [Global Settings](#global-settings)
- [Providers](#providers)
  - [Pushover](#pushover)
  - [Email (SMTP)](#email-smtp)
  - [Telegram](#telegram)
  - [Discord](#discord)
  - [Slack](#slack)
  - [Webhook](#webhook)
- [Event Types](#event-types)
  - [Alerts, repeats and silences](#alerts-repeats-and-silences)
  - [Problems that need you](#problems-that-need-you)
  - [Service failures](#service-failures)
- [Priority System](#priority-system)
- [Credentials and the Web UI](#credentials-and-the-web-ui)
- [Testing](#testing)
- [API Endpoints](#api-endpoints)
- [Troubleshooting](#troubleshooting)

---

## Overview

Notifications are sent by the background services: the automation runner, the data collector, the recommendation generator, node evacuations, the update checker, and a small unit that reports when one of the timer-driven services itself fails (see [Service failures](#service-failures)). Each event type has its own `on_<event>` switch; see [Event Types](#event-types). Manual migrations started from the dashboard do not send notifications.

Multiple providers can be enabled simultaneously. If one provider fails to send, others will still deliver. Automation notifications include a `[DRY RUN]` tag in the title when dry-run mode is active. A forced dry run from `POST /api/automigrate/test` sends no notifications at all.

An enabled provider whose required fields are missing (for example Email without an SMTP host) is skipped, and the reason is shown in the Settings page and in test results.

---

## Global Settings

```json
"automated_migrations": {
    "notifications": {
        "enabled": false,
        "on_start": true,
        "on_complete": true,
        "on_failure": true,
        "on_action": true,
        "on_action_success": true,
        "on_action_failure": true,
        "on_node_status": true,
        "on_resource_threshold": false,
        "on_recommendations": false,
        "on_recommendations_urgent": true,
        "on_recommendations_cleared": false,
        "on_capacity_warning": true,
        "on_evacuation": true,
        "on_queued": true,
        "on_collector_status": false,
        "on_collector_failure": true,
        "on_attention": true,
        "on_update_available": true,
        "alert_resolve_collections": 3,
        "alert_resolve_margin": 5,
        "event_dedupe_seconds": 120,
        "providers": { ... }
    }
}
```

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `enabled` | boolean | `false` | Master on/off switch for all notifications |
| `on_start` | boolean | `true` | An automation run begins |
| `on_complete` | boolean | `true` | An automation run finishes |
| `on_failure` | boolean | `true` | Pre-flight safety checks fail and the run is aborted |
| `on_action` | boolean | `true` | Each migration performed by automation |
| `on_action_success` | boolean | `true` | With `on_action`: include successful migrations |
| `on_action_failure` | boolean | `true` | With `on_action`: include failed migrations |
| `on_node_status` | boolean | `true` | A node goes offline or comes back online |
| `on_resource_threshold` | boolean | `false` | A node exceeds the safety CPU or memory limit |
| `on_recommendations` | boolean | `false` | New migration recommendations were generated |
| `on_recommendations_urgent` | boolean | `true` | Recommendations with high urgency |
| `on_recommendations_cleared` | boolean | `false` | Recommendations dropped to zero |
| `on_capacity_warning` | boolean | `true` | Cluster health fell below 50 |
| `on_evacuation` | boolean | `true` | A node evacuation starts, completes or fails |
| `on_queued` | boolean | `true` | Semi-automatic mode: a move starts waiting for approval (once per guest and target) |
| `on_collector_status` | boolean | `false` | Each successful data collection (every few minutes on a small cluster, so noisy). Labelled "Each successful collection" in Settings |
| `on_collector_failure` | boolean | `true` | Data collection fails ("Collection fails"). Before v2.25.0 this shared `on_collector_status` and so was off by default |
| `on_attention` | boolean | `true` | Problems that need you ("Problems that need you"): a disk that failed SMART, host load, a running VM that can't live-migrate to any node, a failed backup, and a ProxBalance service that failed. See [Problems that need you](#problems-that-need-you) |
| `on_host_load` | boolean | `true` | Host load (15% or more of a node's CPU used outside its guests) counts as a problem ("Host load"). Off: it is not notified, not in `GET /api/attention` and not in the page's Needs you list. The node panel still shows host CPU, and scoring still counts it as CPU that moving guests can't free |
| `on_update_available` | boolean | `true` | A ProxBalance update is available |
| `alert_resolve_collections` | integer | `3` | An active alert resolves after this many checks in a row on the good side (see [Alerts, repeats and silences](#alerts-repeats-and-silences)) |
| `alert_resolve_margin` | number | `5` | For threshold alerts, a check counts towards resolving only when the value is at least this many points past the warning level |
| `event_dedupe_seconds` | integer | `120` | An event notification with exactly the same type and text as one sent within this many seconds is dropped. `0` turns this off |

A missing key behaves like its default. Set `enabled` to `true` and configure at least one provider to receive notifications.

---

## Providers

### Pushover

Sends push notifications to iOS, Android, and desktop devices via [Pushover](https://pushover.net/).

```json
"pushover": {
    "enabled": false,
    "api_token": "",
    "user_key": "",
    "priority": 0,
    "sound": "pushover",
    "device": ""
}
```

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `false` | Enable this provider |
| `api_token` | string | | Application API token from Pushover |
| `user_key` | string | | Your Pushover user key |
| `priority` | integer | `0` | Default priority: `-1` (low), `0` (normal), `1` (high), `2` (emergency) |
| `sound` | string | `"pushover"` | Notification sound name (e.g., `pushover`, `bell`, `cash`, `incoming`) |
| `device` | string | | Target specific device (blank = all devices) |

> **Note:** Emergency priority (`2`) automatically adds retry (60s) and expiration (3600s) parameters as required by Pushover's API. Event-level priority (e.g., "high" for failures) overrides the configured default.

**Setup:**
1. Create an account at [pushover.net](https://pushover.net/)
2. Create an application to get an API token
3. Copy your user key from the dashboard

---

### Email (SMTP)

Sends email notifications through any SMTP server. Emails include both plain text and HTML formatted versions.

```json
"email": {
    "enabled": false,
    "smtp_host": "",
    "smtp_port": 587,
    "smtp_username": "",
    "smtp_password": "",
    "smtp_tls": true,
    "from_address": "",
    "to_addresses": []
}
```

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `false` | Enable this provider |
| `smtp_host` | string | | SMTP server hostname (e.g., `smtp.gmail.com`) |
| `smtp_port` | integer | `587` | SMTP port (`587` for TLS, `465` for SSL, `25` for unencrypted) |
| `smtp_username` | string | | SMTP authentication username |
| `smtp_password` | string | | SMTP authentication password or app password |
| `smtp_tls` | boolean | `true` | Enable STARTTLS encryption |
| `from_address` | string | | Sender email address |
| `to_addresses` | array | `[]` | Recipient email addresses |

Email subjects are prefixed with `[ProxBalance]`. High and emergency priority messages set the `X-Priority: 1` header.

**Example with Gmail:**
```json
"email": {
    "enabled": true,
    "smtp_host": "smtp.gmail.com",
    "smtp_port": 587,
    "smtp_username": "you@example.com",
    "smtp_password": "your-app-password",
    "smtp_tls": true,
    "from_address": "you@example.com",
    "to_addresses": ["admin@example.com"]
}
```

Gmail requires an [App Password](https://support.google.com/accounts/answer/185833) when 2FA is enabled.

---

### Telegram

Sends messages to a Telegram chat or group via a bot. Messages use MarkdownV2 formatting.

```json
"telegram": {
    "enabled": false,
    "bot_token": "",
    "chat_id": ""
}
```

| Key | Type | Description |
|-----|------|-------------|
| `enabled` | boolean | Enable this provider |
| `bot_token` | string | Bot token from [@BotFather](https://t.me/BotFather) |
| `chat_id` | string | Target chat, group, or channel ID |

High priority messages are prefixed with ⚠️ and emergency messages with 🚨.

**Setup:**
1. Message [@BotFather](https://t.me/BotFather) on Telegram and create a new bot
2. Copy the bot token
3. Add the bot to your target chat or group
4. Get the chat ID by messaging the bot and visiting `https://api.telegram.org/bot<token>/getUpdates`

---

### Discord

Sends embedded messages to a Discord channel via webhook. Messages are color-coded by priority.

```json
"discord": {
    "enabled": false,
    "webhook_url": ""
}
```

| Key | Type | Description |
|-----|------|-------------|
| `enabled` | boolean | Enable this provider |
| `webhook_url` | string | Discord webhook URL |

**Priority colors:** gray (low), blue (normal), amber (high), red (emergency).

**Setup:**
1. In your Discord server, go to channel settings
2. Navigate to Integrations > Webhooks
3. Create a new webhook and copy the URL

---

### Slack

Sends messages to a Slack channel via incoming webhook. Messages are color-coded by priority using attachments.

```json
"slack": {
    "enabled": false,
    "webhook_url": ""
}
```

| Key | Type | Description |
|-----|------|-------------|
| `enabled` | boolean | Enable this provider |
| `webhook_url` | string | Slack incoming webhook URL |

**Priority colors:** gray (low), blue (normal), amber (high), red (emergency).

**Setup:**
1. Go to your Slack workspace settings
2. Navigate to Apps > Incoming Webhooks
3. Create a new webhook for the target channel and copy the URL

---

### Webhook

Sends HTTP POST requests with JSON payloads to any URL. Use this to integrate with custom systems, monitoring tools, or automation platforms.

```json
"webhook": {
    "enabled": false,
    "url": "",
    "headers": {}
}
```

| Key | Type | Description |
|-----|------|-------------|
| `enabled` | boolean | Enable this provider |
| `url` | string | Target URL for HTTP POST requests |
| `headers` | object | Custom HTTP headers as key-value pairs |

> **Note:** Custom headers can only be configured via `config.json` directly; the web UI does not expose this field. Header values are treated as secrets: they are shown as `***` by the API and kept when the placeholder is saved back.

**Example with custom headers:**
```json
"webhook": {
    "enabled": true,
    "url": "https://hooks.example.com/proxbalance",
    "headers": {
        "Authorization": "Bearer your-token",
        "X-Source": "proxbalance"
    }
}
```

**Payload format:**

All webhook requests send a JSON body with this structure:

```json
{
    "title": "Migration Run Started",
    "message": "Migrations planned: 3\nWindow: Nightly Window",
    "priority": "normal",
    "timestamp": "2025-01-15T23:45:30.123456+00:00",
    "source": "ProxBalance"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `title` | string | Short summary of the event (includes `[DRY RUN]` tag when applicable) |
| `message` | string | Detailed event information |
| `priority` | string | `"low"`, `"normal"`, `"high"`, or `"emergency"` |
| `timestamp` | string | ISO 8601 timestamp in UTC |
| `source` | string | Always `"ProxBalance"` |

---

## Event Types

| Event | Sent by | Title | Priority |
|-------|---------|-------|----------|
| `start` | Automation run | `Migration Run Started` | normal |
| `complete` | Automation run | `Migration Run Completed` | high if any failed, else normal |
| `failure` | Automation run | `Migration Safety Check Failed` | high |
| `action` | Automation run, per migration | `Migration Completed: VM 100` / `Migration Failed: VM 100` | normal / high |
| `node_status` | Collector | `Node Offline: orion` / `Node Back Online: orion` | emergency / normal |
| `resource_threshold` | Collector | `Resource Alert: orion CPU at 91.2%` | high above 110% of the limit, else normal |
| `recommendations` | Recommendation generator | `New Migration Recommendations` | normal |
| `recommendations_urgent` | Recommendation generator | `Urgent Migration Recommendations` | high |
| `recommendations_cleared` | Recommendation generator | `Cluster Balanced - No Migrations Needed` | low |
| `capacity_warning` | Recommendation generator | `Cluster Capacity Warning` | high |
| `queued` | Automation run (semi-automatic mode) | `Waiting for approval: CT 101` | normal |
| `evacuation` | Node evacuation | `Evacuation Started/Completed/Failed: orion` | high / high if any failed, else normal / emergency |
| `collector_status` | Collector | `Data Collection Completed` | low |
| `collector_failure` | Collector | `Data Collection Failed` | high |
| `attention` | Collector (after each collection), failed service units | For example `orion: sdb failed SMART`, `Data collection failed` | high for a failed disk, backup or service, normal for host load |
| `update_available` | Update check | `Update Available: <version>` | normal |

`resource_threshold` uses `safety_checks.max_node_cpu_percent` and `max_node_memory_percent` as its limits. `capacity_warning` is sent when cluster health falls below 50/100. `recommendations_cleared` is sent when the `recommendations` alert resolves. Both follow the alert rules below.

### Alerts, repeats and silences

Some events describe a condition that lasts. These are **alerts**: each has a fingerprint `<event type>:<subject>` and is either active or not.

| Alert | Fingerprint | Active while | Resolves after |
|-------|-------------|--------------|----------------|
| `resource_threshold` | `resource_threshold:<node>/cpu`, `.../memory` | value > the safety limit | 3 checks in a row at ≤ limit − 5 |
| `capacity_warning` | `capacity_warning:cluster` | cluster health < 50 | 3 runs in a row at ≥ 55 |
| `recommendations` | `recommendations:cluster` | there are suggestions | 3 runs in a row with none; then `recommendations_cleared` is sent |
| `recommendations_urgent` | `recommendations_urgent:cluster` | suggestions with high urgency | 3 runs in a row without |
| `failure` | `failure:safety_checks` | automation safety checks fail | 3 runs in a row that pass |
| `collector_failure` | `collector_failure:collector` | data collection fails | 3 successful collections in a row |
| `attention` | `attention:<kind>:<subject>` (for example `attention:disk_failed:orion`, `attention:unit_failed:<unit>`) | the problem is in the latest collection | 3 collections in a row without it |
| `node_status` (offline) | `node_status:<node>` | node is not online | the node is back online (sends "Node Back Online") |

An alert notifies once, when it becomes active. Repeats while it is active are not sent, so a value going back and forth across the limit gives one notification. A value under the limit but within `alert_resolve_margin` of it resets the resolve count. "3" and "5" are `alert_resolve_collections` and `alert_resolve_margin`. A "check" is one collector run for node alerts, one recommendation run for the cluster and suggestion alerts, and one automation run for `failure`. Alert state is tracked even when notifications are off, so turning an event type on does not re-send an alert that is already active.

The other events (`start`, `complete`, `action`, `evacuation`, `update_available`, collector success) are sent each time, except an exact repeat (same type and text) within `event_dedupe_seconds`.

### Problems that need you

After each collection the server works out what needs the owner, with the same rules as `GET /api/attention` (see [API](API.md#get-apiattention)): an offline node, a disk that failed SMART, host load, nodes on different Proxmox versions, a node waiting for a reboot to load an installed kernel update, a running VM that can't live-migrate to any node, a failed backup, a move that failed in the last day, and stale data. With `on_attention` on, four of these are sent as `attention` alerts, once each until they clear:

| Problem | Title, for example | Priority |
|---------|--------------------|----------|
| Disk failed SMART | `orion: sdb failed SMART` | high |
| Host load: 15% or more of a node's CPU is used outside any guest | `orion: 22% CPU is the host itself, not guests` | normal |
| A running VM can't live-migrate to any node (its machine type is newer than every other node's QEMU, or it uses CPU type host and no other node has its CPU) | `web-01 can't live-migrate to any node` | normal |
| The last backup of a guest failed | `Backup of web-01 failed` | high |

Host load can be turned off on its own with `on_host_load` ("Host load" in Settings → Notifications → System events); that also removes it from the page. An active host-load alert then clears without a notice.

Nodes on different Proxmox versions are not sent: that is normal during every rolling upgrade. The others already have their own event and are not sent twice: an offline node is `node_status`, stale data follows from `collector_failure`, and a failed move is the migration's own `action` notification.

### Service failures

The collector, suggestion and automation services run from systemd timers. Each names `proxbalance-failure-notify@.service` in `OnFailure=`, so when a run crashes, is killed or hits its time limit (15 minutes for the collector and suggestions, 12 hours for automation), one `attention` notification is sent, for example `Suggestion refresh failed`, with the unit's result and its last log lines. Before, a hung run could stop its timer without anyone noticing. A collector run that fails with an ordinary error is left to `collector_failure`, so it isn't reported twice. These alerts use the `on_attention` switch and resolve after 3 collections.

**Silences.** Settings → Notifications → Active alerts lists the active alerts. Each row has a Silence menu: this alert or every alert of its type, for 1, 8 or 24 hours, or until it resolves. A silence stops the notification (and the resolve message), not the tracking. A type silence also stops event notifications of that type. Active silences are listed under the alerts with a Remove button. State is kept in the `alert_state`, `alert_silences` and `notification_dedupe` tables in `proxbalance.db`.

The automation events are described in more detail below.

### Start Event

Sent before migrations begin executing.

| Field | Description |
|-------|-------------|
| Title | `Migration Run Started` (or `Migration Run Started [DRY RUN]`) |
| Priority | `normal` |

**Message contents:**
- Number of migrations planned
- Active migration window name
- Mode indicator (when dry run is active)

### Complete Event

Sent after all migrations in a run have finished.

| Field | Description |
|-------|-------------|
| Title | `Migration Run Completed` (or `Migration Run Completed [DRY RUN]`) |
| Priority | `high` if any migrations failed, `normal` if all succeeded |

**Message contents:**
- Total migrations attempted
- Number of successful migrations
- Number of failed migrations
- Mode indicator (when dry run is active)

### Failure Event

Sent when pre-flight safety checks fail and the migration run is aborted.

| Field | Description |
|-------|-------------|
| Title | `Migration Safety Check Failed` (or `Migration Safety Check Failed [DRY RUN]`) |
| Priority | `high` |

**Message contents:**
- Reason for the safety check failure (e.g., cluster not quorate, node resources exceeded)

---

## Priority System

All providers support four priority levels. Each provider renders priority differently:

| Priority | Pushover | Email | Telegram | Discord / Slack |
|----------|----------|-------|----------|----------------|
| `low` | -1 (quiet) | Standard | No prefix | Gray |
| `normal` | 0 (default) | Standard | No prefix | Blue |
| `high` | 1 (high) | X-Priority: 1 | ⚠️ prefix | Amber |
| `emergency` | 2 (retry until ack) | X-Priority: 1 | 🚨 prefix | Red |

Events set priority automatically; see the table in [Event Types](#event-types).

---

## Credentials and the Web UI

Provider credentials (`api_token`, `user_key`, `bot_token`, `webhook_url`, `smtp_password`, `password`, the generic webhook `url` and every `headers` value) are never returned by the API. `GET /api/config` and `GET /api/automigrate/config` show them as `***`. The Settings page shows a saved credential as "Saved · hidden" with **Replace**; leaving the Replace box empty keeps the stored value, so saving other settings never wipes a credential. A form or API call that sends a field still at `***` also keeps the stored value. To change a credential, use Replace and type the new value.

The same applies to configuration export and import: an exported file contains `***` in place of each credential, and importing it back restores the stored values.

---

## Testing

Tests always use the **saved** settings. Test every enabled channel at once, or one channel on its own.

**Web UI:**
1. Open Settings > Notifications (`#/settings/notifications`)
2. Enable notifications, configure at least one provider, and save
3. Each channel row shows its state (for example "SMTP host is required · skipped", "Test sent · 11:24 PM" or "Failed: <error>") and has its own **Test** button
4. **Test all enabled channels** tests them together and shows a summary such as "1 sent, 1 failed, 1 skipped"

The test buttons are disabled while notification edits are unsaved.

**API:**
```bash
# All enabled channels
curl -X POST http://<host>/api/notifications/test

# One channel
curl -X POST http://<host>/api/notifications/test \
  -H "Content-Type: application/json" \
  -d '{"provider": "email"}'
```

**Response:**
```json
{
    "success": false,
    "results": {
        "pushover": { "success": true },
        "discord": { "success": false, "error": "404 Client Error: Not Found for url: ***" }
    },
    "skipped": {
        "email": "SMTP host is required"
    },
    "message": "1 sent, 1 failed, 1 skipped"
}
```

- `results` is keyed by channel name (`pushover`, `email`, `telegram`, `discord`, `slack`, `webhook`).
- `skipped` lists enabled channels that were not tested because required fields are missing, with the reason.
- `success` is `true` only when at least one channel was tested, none was skipped, and every test succeeded.
- Error messages and skip reasons are scrubbed: configured credentials and webhook URLs are replaced by `***`.

---

## API Endpoints

### POST /api/notifications/test

Send a test notification to every enabled channel, or to one with `{"provider": "<name>"}`.

**Responses:**

| Status | Condition |
|--------|-----------|
| 200 | Test ran (check `results` and `skipped` for per-channel status) |
| 400 | Notifications not enabled, no channel enabled, unknown channel name, or the requested channel is not enabled in the saved settings |
| 500 | Server error |

### GET /api/notifications/providers

Get the list of available providers, the default configuration, and whether each enabled channel in the saved config is ready or skipped.

**Response:**
```json
{
    "success": true,
    "providers": ["pushover", "email", "telegram", "discord", "slack", "webhook"],
    "defaults": {
        "enabled": false,
        "on_start": true,
        "on_complete": true,
        "on_failure": true,
        "providers": { ... }
    },
    "channels": {
        "pushover": { "ready": true },
        "email": { "ready": false, "reason": "SMTP host is required" }
    }
}
```

### GET /api/notifications/status

Last successful and last failed send per channel (time and event name only). See [API](API.md#get-apinotificationsstatus).

### GET /api/notifications/alerts

Active alerts and active silences.

```json
{
  "success": true,
  "alerts": [{"fingerprint": "resource_threshold:draco/cpu", "alert_type": "resource_threshold",
              "subject": "draco/cpu", "label": "draco CPU 91.2%", "value": 91.2, "threshold": 85,
              "first_seen": "...", "last_seen": "...", "notified_at": "...",
              "clear_count": 1, "repeats": 4, "silence": null}],
  "silences": [{"id": 3, "fingerprint": null, "alert_type": "capacity_warning",
                "created_at": "...", "expires_at": "...", "until_resolved": 0}],
  "settings": {"resolve_collections": 3, "resolve_margin": 5.0}
}
```

### POST /api/notifications/silences

Body: `{"fingerprint": "<type>:<subject>"}` or `{"alert_type": "<type>"}`, plus `"duration"`: `1h`, `8h`, `24h` or `resolved`. Returns `{"success": true, "silence": {...}}`; 400 for an unknown duration or no target.

### DELETE /api/notifications/silences/&lt;id&gt;

Removes a silence. 404 if it does not exist (or has already expired).

---

## Troubleshooting

**Notifications not sending:**
- Verify the master `enabled` flag is `true` under `automated_migrations.notifications`
- Check that at least one provider has its own `enabled` flag set to `true`, and that it is not listed as skipped (Settings > Notifications, or `GET /api/notifications/providers`)
- Ensure the relevant event toggle (for example `on_start`, `on_action`, `on_node_status`) is enabled
- Manual migrations do not send notifications, and `POST /api/automigrate/test` runs are silent
- A test uses the saved settings: save pending edits before testing

**Provider-specific issues:**
- **Pushover:** Verify both `api_token` and `user_key` are correct
- **Email:** Check SMTP credentials; Gmail requires an App Password when 2FA is enabled
- **Telegram:** Ensure the bot has been added to the target chat and the `chat_id` is correct
- **Discord / Slack:** Verify the webhook URL has not been revoked or regenerated
- **Webhook:** Check that the target URL is reachable and accepts POST requests

**Checking logs:**

Notification errors are logged by the service that sent the event:
```bash
journalctl -u proxmox-balance-automigrate -n 50        # automation events
journalctl -u proxmox-collector -n 50                  # node status, resource, collector events
journalctl -u proxmox-balance-recommendations -n 50    # recommendation events
journalctl -u proxmox-balance -n 50                    # evacuation and update events
journalctl -u 'proxbalance-failure-notify@*' -n 50     # service failure notices
```

Look for `Failed to send ... notification via ...` messages.

---

[Back to Documentation](README.md)

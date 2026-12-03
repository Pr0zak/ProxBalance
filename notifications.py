#!/usr/bin/env python3
"""
ProxBalance Notification System

Multi-provider notification system supporting Pushover, Email (SMTP),
Telegram, Discord, Slack, and generic Webhooks.
"""

import json
import logging
import os
import smtplib
from abc import ABC, abstractmethod
from datetime import datetime, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from typing import Any, Dict, List, Optional

import requests

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Base class
# ---------------------------------------------------------------------------

class NotificationProvider(ABC):
    """Abstract base class for notification providers."""

    @abstractmethod
    def send(self, title: str, message: str, priority: str = "normal") -> bool:
        """
        Send a notification.

        Args:
            title: Short title / subject
            message: Body text
            priority: "low", "normal", "high", "emergency"

        Returns:
            True if sent successfully
        """
        pass

    @abstractmethod
    def validate_config(self) -> tuple:
        """
        Validate provider configuration.

        Returns:
            (is_valid: bool, error_message: str)
        """
        pass


# ---------------------------------------------------------------------------
# Pushover
# ---------------------------------------------------------------------------

class PushoverProvider(NotificationProvider):
    """Pushover notification provider (https://pushover.net)."""

    API_URL = "https://api.pushover.net/1/messages.json"

    PRIORITY_MAP = {
        "low": -1,
        "normal": 0,
        "high": 1,
        "emergency": 2,
    }

    def __init__(self, config: Dict[str, Any]):
        self.api_token = config.get("api_token", "")
        self.user_key = config.get("user_key", "")
        self.priority = config.get("priority", 0)
        self.sound = config.get("sound", "pushover")
        self.device = config.get("device", "")

    def send(self, title: str, message: str, priority: str = "normal") -> bool:
        numeric_priority = self.PRIORITY_MAP.get(priority, self.priority)

        payload = {
            "token": self.api_token,
            "user": self.user_key,
            "title": title,
            "message": message,
            "priority": numeric_priority,
            "sound": self.sound,
        }

        if self.device:
            payload["device"] = self.device

        # Emergency priority requires retry/expire params
        if numeric_priority == 2:
            payload["retry"] = 60
            payload["expire"] = 3600

        resp = requests.post(self.API_URL, data=payload, timeout=10)
        resp.raise_for_status()
        return True

    def validate_config(self) -> tuple:
        if not self.api_token:
            return False, "Pushover API token is required"
        if not self.user_key:
            return False, "Pushover user key is required"
        return True, ""


# ---------------------------------------------------------------------------
# Email (SMTP)
# ---------------------------------------------------------------------------

class EmailProvider(NotificationProvider):
    """Email notification provider via SMTP."""

    def __init__(self, config: Dict[str, Any]):
        self.smtp_host = config.get("smtp_host", "")
        self.smtp_port = int(config.get("smtp_port", 587))
        self.smtp_username = config.get("smtp_username", "")
        self.smtp_password = config.get("smtp_password", "")
        self.smtp_tls = config.get("smtp_tls", True)
        self.from_address = config.get("from_address", "")
        self.to_addresses = config.get("to_addresses", [])
        if isinstance(self.to_addresses, str):
            self.to_addresses = [a.strip() for a in self.to_addresses.split(",") if a.strip()]

    def send(self, title: str, message: str, priority: str = "normal") -> bool:
        msg = MIMEMultipart("alternative")
        msg["Subject"] = f"[ProxBalance] {title}"
        msg["From"] = self.from_address
        msg["To"] = ", ".join(self.to_addresses)

        if priority == "high" or priority == "emergency":
            msg["X-Priority"] = "1"

        # Plain text body
        msg.attach(MIMEText(message, "plain"))

        # Simple HTML body
        html_message = message.replace("\n", "<br>")
        html = f"""<html><body>
<h2 style="color:#2563eb;">ProxBalance - {title}</h2>
<div style="font-family:monospace;white-space:pre-wrap;">{html_message}</div>
<hr><p style="color:#888;font-size:12px;">Sent by ProxBalance Notification System</p>
</body></html>"""
        msg.attach(MIMEText(html, "html"))

        if self.smtp_tls:
            server = smtplib.SMTP(self.smtp_host, self.smtp_port, timeout=15)
            server.starttls()
        else:
            server = smtplib.SMTP(self.smtp_host, self.smtp_port, timeout=15)

        if self.smtp_username and self.smtp_password:
            server.login(self.smtp_username, self.smtp_password)

        server.sendmail(self.from_address, self.to_addresses, msg.as_string())
        server.quit()
        return True

    def validate_config(self) -> tuple:
        if not self.smtp_host:
            return False, "SMTP host is required"
        if not self.from_address:
            return False, "From address is required"
        if not self.to_addresses:
            return False, "At least one recipient address is required"
        return True, ""


# ---------------------------------------------------------------------------
# Telegram
# ---------------------------------------------------------------------------

class TelegramProvider(NotificationProvider):
    """Telegram Bot notification provider."""

    API_URL = "https://api.telegram.org/bot{token}/sendMessage"

    def __init__(self, config: Dict[str, Any]):
        self.bot_token = config.get("bot_token", "")
        self.chat_id = config.get("chat_id", "")

    def send(self, title: str, message: str, priority: str = "normal") -> bool:
        url = self.API_URL.format(token=self.bot_token)

        priority_emoji = {"low": "", "normal": "", "high": "\u26a0\ufe0f ", "emergency": "\U0001f6a8 "}
        prefix = priority_emoji.get(priority, "")

        text = f"*{prefix}{self._escape_md(title)}*\n\n{self._escape_md(message)}"

        payload = {
            "chat_id": self.chat_id,
            "text": text,
            "parse_mode": "MarkdownV2",
            "disable_web_page_preview": True,
        }

        resp = requests.post(url, json=payload, timeout=10)
        resp.raise_for_status()
        return True

    @staticmethod
    def _escape_md(text: str) -> str:
        """Escape special characters for Telegram MarkdownV2."""
        special = r"\_*[]()~`>#+-=|{}.!"
        for ch in special:
            text = text.replace(ch, f"\\{ch}")
        return text

    def validate_config(self) -> tuple:
        if not self.bot_token:
            return False, "Telegram bot token is required"
        if not self.chat_id:
            return False, "Telegram chat ID is required"
        return True, ""


# ---------------------------------------------------------------------------
# Discord
# ---------------------------------------------------------------------------

class DiscordProvider(NotificationProvider):
    """Discord webhook notification provider."""

    def __init__(self, config: Dict[str, Any]):
        self.webhook_url = config.get("webhook_url", "")

    def send(self, title: str, message: str, priority: str = "normal") -> bool:
        color_map = {
            "low": 0x6B7280,       # gray
            "normal": 0x2563EB,    # blue
            "high": 0xF59E0B,      # amber
            "emergency": 0xEF4444, # red
        }

        payload = {
            "embeds": [{
                "title": title,
                "description": message[:4096],
                "color": color_map.get(priority, 0x2563EB),
                "footer": {"text": "ProxBalance"},
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }]
        }

        resp = requests.post(self.webhook_url, json=payload, timeout=10)
        resp.raise_for_status()
        return True

    def validate_config(self) -> tuple:
        if not self.webhook_url:
            return False, "Discord webhook URL is required"
        return True, ""


# ---------------------------------------------------------------------------
# Slack
# ---------------------------------------------------------------------------

class SlackProvider(NotificationProvider):
    """Slack incoming webhook notification provider."""

    def __init__(self, config: Dict[str, Any]):
        self.webhook_url = config.get("webhook_url", "")

    def send(self, title: str, message: str, priority: str = "normal") -> bool:
        color_map = {
            "low": "#6B7280",
            "normal": "#2563EB",
            "high": "#F59E0B",
            "emergency": "#EF4444",
        }

        payload = {
            "attachments": [{
                "color": color_map.get(priority, "#2563EB"),
                "title": title,
                "text": message,
                "footer": "ProxBalance",
                "ts": int(datetime.now(timezone.utc).timestamp()),
            }]
        }

        resp = requests.post(self.webhook_url, json=payload, timeout=10)
        resp.raise_for_status()
        return True

    def validate_config(self) -> tuple:
        if not self.webhook_url:
            return False, "Slack webhook URL is required"
        return True, ""


# ---------------------------------------------------------------------------
# Generic Webhook
# ---------------------------------------------------------------------------

class WebhookProvider(NotificationProvider):
    """Generic webhook notification provider (HTTP POST with JSON)."""

    def __init__(self, config: Dict[str, Any]):
        self.url = config.get("url", "")
        self.headers = config.get("headers", {})

    def send(self, title: str, message: str, priority: str = "normal") -> bool:
        payload = {
            "title": title,
            "message": message,
            "priority": priority,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "source": "ProxBalance",
        }

        headers = {"Content-Type": "application/json"}
        headers.update(self.headers)

        resp = requests.post(self.url, json=payload, headers=headers, timeout=10)
        resp.raise_for_status()
        return True

    def validate_config(self) -> tuple:
        if not self.url:
            return False, "Webhook URL is required"
        return True, ""


# ---------------------------------------------------------------------------
# Provider registry
# ---------------------------------------------------------------------------

PROVIDER_REGISTRY: Dict[str, type] = {
    "pushover": PushoverProvider,
    "email": EmailProvider,
    "telegram": TelegramProvider,
    "discord": DiscordProvider,
    "slack": SlackProvider,
    "webhook": WebhookProvider,
}



# ---------------------------------------------------------------------------
# Delivery status (last successful / failed send per channel)
# ---------------------------------------------------------------------------
# A small JSON file next to config.json. It holds only channel names, event
# types and timestamps, never message text, errors or credentials. Every
# process that sends (API, automigrate, collector, recommendations) updates
# it under an exclusive lock.

STATUS_FILE: Optional[str] = None  # tests may point this elsewhere


def _status_path() -> str:
    if STATUS_FILE:
        return STATUS_FILE
    try:
        from proxbalance.constants import BASE_PATH
    except Exception:
        BASE_PATH = os.path.dirname(os.path.abspath(__file__))
    return os.path.join(BASE_PATH, "notification_status.json")


def _read_status_file(path: str) -> Dict[str, Any]:
    try:
        with open(path) as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def update_send_status(updates: Dict[str, Dict[str, Any]], meta: Optional[Dict[str, Any]] = None) -> None:
    """Merge per-channel fields into the status file. Never raises.

    Args:
        updates: channel name -> fields to set (e.g. last_sent_at).
        meta: optional top-level fields (e.g. {"backfilled": True}).
    """
    path = _status_path()
    try:
        import fcntl
        with open(path + ".lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            data = _read_status_file(path)
            channels = data.get("channels") if isinstance(data.get("channels"), dict) else {}
            for name, fields in updates.items():
                entry = channels.get(name) if isinstance(channels.get(name), dict) else {}
                entry.update(fields)
                channels[name] = entry
            data["channels"] = channels
            if meta:
                data.update(meta)
            tmp = path + ".tmp"
            with open(tmp, "w") as f:
                json.dump(data, f, indent=2)
            os.replace(tmp, path)
    except Exception as e:  # status is best effort; sending must not fail
        logger.debug(f"Could not update notification status: {e}")


def record_send(channel: str, event_type: str, success: bool) -> None:
    """Remember the outcome of one send to one channel."""
    now = datetime.now(timezone.utc).isoformat()
    fields = ({"last_sent_at": now, "last_sent_event": event_type} if success
              else {"last_failed_at": now, "last_failed_event": event_type})
    update_send_status({channel: fields})


def get_send_status() -> Dict[str, Any]:
    """Return the whole status file ({"channels": {...}, ...}), {} if none."""
    return _read_status_file(_status_path())


# ---------------------------------------------------------------------------
# NotificationManager
# ---------------------------------------------------------------------------

class NotificationManager:
    """
    Manages all configured notification providers and dispatches messages.

    Usage:
        manager = NotificationManager(config)
        manager.notify("start", {
            "migration_count": 3,
            "dry_run": False,
            "window": "Nightly Window"
        })
    """

    def __init__(self, config: Dict[str, Any]):
        """
        Initialize from the full application config.

        Supports both the new multi-provider config format and the legacy
        webhook-only format for backward compatibility. Checks both
        ``automated_migrations.notifications`` and a top-level
        ``notifications`` key (merged, with top-level taking precedence
        for shared keys).
        """
        # Primary config from automated_migrations.notifications
        am_notif = config.get("automated_migrations", {}).get("notifications", {})
        self.notifications_config = am_notif
        self.enabled = self.notifications_config.get("enabled", False)
        self.providers: List[NotificationProvider] = []
        # Channel name -> provider, for channels that will actually be used.
        self.named_providers: Dict[str, NotificationProvider] = {}
        # Enabled channels left out because their config is incomplete,
        # mapped to the validate_config() reason.
        self.skipped: Dict[str, str] = {}

        if not self.enabled:
            return

        providers_config = self.notifications_config.get("providers", {})

        if providers_config:
            # New multi-provider config
            for provider_name, provider_conf in providers_config.items():
                if not provider_conf.get("enabled", False):
                    continue
                provider_cls = PROVIDER_REGISTRY.get(provider_name)
                if provider_cls is None:
                    logger.warning(f"Unknown notification provider: {provider_name}")
                    continue
                provider = provider_cls(provider_conf)
                valid, err = provider.validate_config()
                if valid:
                    self.providers.append(provider)
                    self.named_providers[provider_name] = provider
                else:
                    self.skipped[provider_name] = err or "Incomplete configuration"
                    logger.warning(f"Notification provider '{provider_name}' has invalid config: {err}")
        else:
            # Legacy webhook-only config (backward compat)
            webhook_url = self.notifications_config.get("webhook_url", "")
            if webhook_url:
                provider = WebhookProvider({"url": webhook_url})
                self.providers.append(provider)
                self.named_providers["webhook"] = provider

    def should_notify(self, event_type: str, data: Dict[str, Any] = None) -> bool:
        """Check whether notifications should fire for this event type.

        For 'action' events, also checks on_action_success / on_action_failure
        sub-filters when on_action is enabled.
        """
        if not self.enabled or not self.providers:
            return False

        # Fall back to the per-event default from get_default_notifications_config()
        # so a missing key behaves the same as the UI's unchecked state. Some
        # events (e.g. resource_threshold, recommendations) default to False;
        # using a blanket True here would fire them when the config omits the key.
        flag_key = f"on_{event_type}"
        default_flag = get_default_notifications_config().get(flag_key, True)
        if not self.notifications_config.get(flag_key, default_flag):
            return False

        # Sub-filtering for action events by success/failure status
        if event_type == "action" and data:
            status = data.get("status", "")
            if status == "success":
                return self.notifications_config.get("on_action_success", True)
            elif status == "failed":
                return self.notifications_config.get("on_action_failure", True)

        return True

    def notify(self, event_type: str, data: Dict[str, Any]):
        """
        Send notification for an event.

        Args:
            event_type: Event type (e.g. "start", "complete", "failure", "action",
                        "node_status", "resource_threshold", "recommendations",
                        "evacuation", "collector_status", "update_available")
            data: Event-specific data dict

        Returns:
            True if at least one channel accepted the message.
        """
        if not self.should_notify(event_type, data):
            return False

        title, message, priority = self._format_event(event_type, data)

        # Silences for the whole event type, and an exact-repeat guard (same
        # type and text within event_dedupe_seconds). Fail open: a broken
        # state store must not stop notifications.
        try:
            from proxbalance import alert_state
            if alert_state.is_silenced(None, event_type):
                logger.info(f"Suppressed {event_type} notification: type is silenced")
                return False
            window = alert_state.settings_from_config(
                {"automated_migrations": {"notifications": self.notifications_config}})["event_dedupe_seconds"]
            if alert_state.is_recent_duplicate(event_type, title, message, window):
                logger.info(f"Suppressed {event_type} notification: same message sent in the last {window}s")
                return False
        except Exception as e:
            logger.debug(f"Alert state unavailable, sending anyway: {e}")

        sent = False
        for name, provider in self.named_providers.items():
            try:
                provider.send(title, message, priority)
                logger.info(f"Sent {event_type} notification via {provider.__class__.__name__}")
                record_send(name, event_type, True)
                sent = True
            except Exception as e:
                logger.error(f"Failed to send {event_type} notification via {provider.__class__.__name__}: {e}")
                record_send(name, event_type, False)
        return sent

    def test(self, only: Optional[str] = None) -> Dict[str, Any]:
        """
        Send a test notification to all enabled providers, or to one.

        Args:
            only: Channel name (e.g. "pushover") to test just that channel.

        Returns:
            Dict with per-provider results, keyed by channel name.
        """
        results = {}
        title = "ProxBalance Test Notification"
        message = "This is a test notification from ProxBalance. If you see this, your notification provider is configured correctly."

        for name, provider in self.named_providers.items():
            if only is not None and name != only:
                continue
            try:
                provider.send(title, message, "normal")
                results[name] = {"success": True}
                record_send(name, "test", True)
            except Exception as e:
                results[name] = {"success": False, "error": self._scrub(str(e))}
                record_send(name, "test", False)

        return results

    def _scrub(self, text: str) -> str:
        """Remove configured credentials from an error message.

        HTTP errors from requests include the full URL, and Telegram puts the
        bot token in the URL path, so raw exception text can contain configured values.
        """
        secrets = []
        providers_config = self.notifications_config.get("providers", {}) or {}
        for conf in providers_config.values():
            if not isinstance(conf, dict):
                continue
            for value in conf.values():
                if isinstance(value, str) and len(value) >= 6:
                    secrets.append(value)
                elif isinstance(value, dict):
                    secrets.extend(v for v in value.values() if isinstance(v, str) and len(v) >= 6)
        legacy = self.notifications_config.get("webhook_url")
        if isinstance(legacy, str) and legacy:
            secrets.append(legacy)
        for secret in sorted(set(secrets), key=len, reverse=True):
            text = text.replace(secret, "***")
        return text

    @staticmethod
    def _format_event(event_type: str, data: Dict[str, Any]) -> tuple:
        """
        Format an event into (title, message, priority).

        Returns:
            (title, message, priority)
        """
        dry_run_tag = " [DRY RUN]" if data.get("dry_run") else ""

        if event_type == "start":
            title = f"Migration Run Started{dry_run_tag}"
            lines = [
                f"Migrations planned: {data.get('migration_count', '?')}",
                f"Window: {data.get('window', 'N/A')}",
            ]
            if data.get("dry_run"):
                lines.append("Mode: Dry run (no actual migrations)")
            message = "\n".join(lines)
            priority = "normal"

        elif event_type == "complete":
            total = data.get("total", 0)
            successful = data.get("successful", 0)
            failed = data.get("failed", 0)

            title = f"Migration Run Completed{dry_run_tag}"
            lines = [
                f"Total attempted: {total}",
                f"Successful: {successful}",
                f"Failed: {failed}",
            ]
            if data.get("dry_run"):
                lines.append("Mode: Dry run (no actual migrations)")

            message = "\n".join(lines)
            priority = "high" if failed > 0 else "normal"

        elif event_type == "action":
            vmid = data.get("vmid", "?")
            name = data.get("name", f"VM-{vmid}")
            guest_type = data.get("type", "VM")
            source = data.get("source_node", "?")
            target = data.get("target_node", "?")
            reason = data.get("reason", "")
            status = data.get("status", "started")

            if status == "success":
                title = f"Migration Completed: {guest_type} {vmid}{dry_run_tag}"
                lines = [
                    f"Guest: {name} ({guest_type} {vmid})",
                    f"From: {source} → To: {target}",
                ]
                duration = data.get("duration", 0)
                if duration:
                    lines.append(f"Duration: {duration}s")
                if reason:
                    lines.append(f"Reason: {reason}")
                if data.get("dry_run"):
                    lines.append("Mode: Dry run (no actual migration)")
                message = "\n".join(lines)
                priority = "normal"
            elif status == "failed":
                title = f"Migration Failed: {guest_type} {vmid}{dry_run_tag}"
                lines = [
                    f"Guest: {name} ({guest_type} {vmid})",
                    f"From: {source} → To: {target}",
                ]
                error = data.get("error", "Unknown error")
                lines.append(f"Error: {error}")
                if reason:
                    lines.append(f"Reason: {reason}")
                message = "\n".join(lines)
                priority = "high"
            else:
                title = f"Migration Started: {guest_type} {vmid}{dry_run_tag}"
                lines = [
                    f"Guest: {name} ({guest_type} {vmid})",
                    f"From: {source} → To: {target}",
                ]
                if reason:
                    lines.append(f"Reason: {reason}")
                if data.get("dry_run"):
                    lines.append("Mode: Dry run (no actual migration)")
                message = "\n".join(lines)
                priority = "normal"

        elif event_type == "failure":
            title = f"Migration Safety Check Failed{dry_run_tag}"
            message = f"Reason: {data.get('reason', 'Unknown')}"
            priority = "high"

        elif event_type == "node_status":
            node = data.get("node", "?")
            status = data.get("status", "unknown")
            previous = data.get("previous_status", "")

            if status == "offline":
                title = f"Node Offline: {node}"
                lines = [f"Node {node} is no longer reachable."]
                if previous:
                    lines.append(f"Previous status: {previous}")
                priority = "emergency"
            elif status == "online":
                title = f"Node Back Online: {node}"
                lines = [f"Node {node} is back online."]
                if data.get("downtime"):
                    lines.append(f"Was offline for: {data['downtime']}")
                priority = "normal"
            else:
                title = f"Node Status Change: {node}"
                lines = [f"Node {node} status: {status}"]
                priority = "normal"
            message = "\n".join(lines)

        elif event_type == "resource_threshold":
            node = data.get("node", "?")
            resource = data.get("resource", "?")
            value = data.get("value", 0)
            threshold = data.get("threshold", 0)
            title = f"Resource Alert: {node} {resource} at {value:.1f}%"
            lines = [
                f"Node: {node}",
                f"Resource: {resource}",
                f"Current: {value:.1f}%",
                f"Threshold: {threshold:.1f}%",
            ]
            message = "\n".join(lines)
            priority = "high" if value > threshold * 1.1 else "normal"

        elif event_type == "recommendations":
            count = data.get("count", 0)
            ai_enhanced = data.get("ai_enhanced", False)
            title = "New Migration Recommendations"
            lines = [f"Recommendations generated: {count}"]
            if ai_enhanced:
                lines.append("AI-enhanced analysis included")
            if data.get("top_recommendation"):
                top = data["top_recommendation"]
                lines.append(f"Top: {top.get('type', 'VM')} {top.get('vmid', '?')} ({top.get('name', '?')}) → {top.get('target_node', '?')}")
            message = "\n".join(lines)
            priority = "normal"

        elif event_type == "recommendations_urgent":
            count = data.get("count", 0)
            urgency = data.get("urgency", "high")
            title = "Urgent Migration Recommendations"
            lines = [f"Urgent recommendations: {count}"]
            if data.get("top_recommendation"):
                top = data["top_recommendation"]
                lines.append(f"Highest priority: {top.get('type', 'VM')} {top.get('vmid', '?')} ({top.get('name', '?')}) → {top.get('target_node', '?')}")
            if data.get("reason"):
                lines.append(f"Reason: {data['reason']}")
            message = "\n".join(lines)
            priority = "high"

        elif event_type == "recommendations_cleared":
            title = "Cluster Balanced - No Migrations Needed"
            previous_count = data.get("previous_count", 0)
            lines = [f"All {previous_count} previous recommendation(s) have been resolved."]
            lines.append("The cluster is currently balanced.")
            if data.get("cluster_health"):
                lines.append(f"Cluster health: {data['cluster_health']}/100")
            message = "\n".join(lines)
            priority = "low"

        elif event_type == "capacity_warning":
            title = "Cluster Capacity Warning"
            lines = []
            if data.get("cluster_cpu_avg"):
                lines.append(f"Cluster CPU: {data['cluster_cpu_avg']:.1f}%")
            if data.get("cluster_mem_avg"):
                lines.append(f"Cluster Memory: {data['cluster_mem_avg']:.1f}%")
            if data.get("nodes_above_threshold"):
                lines.append(f"Nodes above threshold: {data['nodes_above_threshold']}")
            if data.get("message"):
                lines.append(data["message"])
            message = "\n".join(lines) if lines else "Cluster capacity is constrained"
            priority = "high"

        elif event_type == "queued":
            vmid = data.get("vmid", "?")
            guest_type = data.get("type") or "VM"
            title = f"Waiting for approval: {guest_type} {vmid}"
            lines = [
                f"Guest: {data.get('name', f'VM-{vmid}')} ({guest_type} {vmid})",
                f"From: {data.get('source_node', '?')} → To: {data.get('target_node', '?')}",
            ]
            if data.get("reason"):
                lines.append(f"Reason: {data['reason']}")
            message = "\n".join(lines)
            priority = "normal"

        elif event_type == "evacuation":
            node = data.get("node", "?")
            evac_status = data.get("status", "started")
            if evac_status == "started":
                title = f"Evacuation Started: {node}"
                lines = [
                    f"Node: {node}",
                    f"Guests to evacuate: {data.get('guest_count', '?')}",
                ]
                priority = "high"
            elif evac_status == "completed":
                title = f"Evacuation Completed: {node}"
                lines = [
                    f"Node: {node}",
                    f"Guests migrated: {data.get('migrated', 0)}",
                    f"Failed: {data.get('failed', 0)}",
                ]
                priority = "high" if data.get("failed", 0) > 0 else "normal"
            elif evac_status == "failed":
                title = f"Evacuation Failed: {node}"
                lines = [
                    f"Node: {node}",
                    f"Error: {data.get('error', 'Unknown')}",
                ]
                priority = "emergency"
            else:
                title = f"Evacuation Update: {node}"
                lines = [f"Status: {evac_status}"]
                priority = "normal"
            message = "\n".join(lines)

        elif event_type == "attention":
            title = data.get("title", "Needs your attention")
            message = data.get("detail", "")
            priority = "high" if data.get("severity") == "bad" else "normal"
            return title, message, priority

        elif event_type == "collector_failure":
            title = "Data Collection Failed"
            lines = [f"Error: {data.get('error', 'Unknown')}"]
            if data.get("nodes"):
                lines.append(f"Nodes affected: {data['nodes']}")
            return title, "\n".join(lines), "high"

        elif event_type == "collector_status":
            status = data.get("status", "unknown")
            if status == "failure":
                title = "Data Collection Failed"
                lines = [f"Error: {data.get('error', 'Unknown')}"]
                if data.get("nodes"):
                    lines.append(f"Nodes affected: {data['nodes']}")
                priority = "high"
            elif status == "success":
                title = "Data Collection Completed"
                lines = [
                    f"Nodes: {data.get('node_count', '?')}",
                    f"Guests: {data.get('guest_count', '?')}",
                ]
                if data.get("duration"):
                    lines.append(f"Duration: {data['duration']}s")
                priority = "low"
            else:
                title = f"Collection Status: {status}"
                lines = [json.dumps(data, indent=2)]
                priority = "normal"
            message = "\n".join(lines)

        elif event_type == "update_available":
            current = data.get("current_version", "?")
            latest = data.get("latest_version", "?")
            title = f"Update Available: {latest}"
            lines = [
                f"Current version: {current}",
                f"Available version: {latest}",
            ]
            if data.get("commits_behind"):
                lines.append(f"Commits behind: {data['commits_behind']}")
            message = "\n".join(lines)
            priority = "normal"

        else:
            title = f"ProxBalance Event: {event_type}"
            message = json.dumps(data, indent=2)
            priority = "normal"

        return title, message, priority


# ---------------------------------------------------------------------------
# Module-level helper (drop-in replacement for automigrate.py)
# ---------------------------------------------------------------------------

_cached_manager: Dict[str, Any] = {"instance": None, "config_hash": None}


def _notification_config_hash(config: Dict[str, Any]) -> int:
    """Compute a lightweight hash of the notification-related config keys."""
    am_notif = config.get("automated_migrations", {}).get("notifications", {})
    # Use repr() for a deterministic string; hash() is fast and sufficient
    return hash(repr(sorted(am_notif.items())) if isinstance(am_notif, dict) else repr(am_notif))


def send_notification(config: Dict[str, Any], event_type: str, data: Dict[str, Any]):
    """
    Send notification for an event.

    Drop-in replacement for the old send_notification() in automigrate.py.
    Supports both legacy webhook config and new multi-provider config.
    Caches the NotificationManager instance and reuses it when the
    notification config has not changed.

    Args:
        config: Full application configuration dict
        event_type: Event type (e.g. "start", "complete", "failure", "action",
                    "node_status", "resource_threshold", "recommendations",
                    "evacuation", "collector_status", "update_available")
        data: Event-specific data
    """
    try:
        cfg_hash = _notification_config_hash(config)
        if _cached_manager["config_hash"] == cfg_hash and _cached_manager["instance"] is not None:
            manager = _cached_manager["instance"]
        else:
            manager = NotificationManager(config)
            _cached_manager["instance"] = manager
            _cached_manager["config_hash"] = cfg_hash
        return bool(manager.notify(event_type, data))
    except Exception as e:
        logger.error(f"Failed to send notification: {e}")
        return False


# ---------------------------------------------------------------------------
# Threshold and condition alerts (hysteresis + fingerprint dedupe + silences)
# ---------------------------------------------------------------------------

def _dispatch_alert(config: Dict[str, Any], event_type: str, transition: Dict[str, Any],
                    data: Dict[str, Any], resolved_event: Optional[str],
                    resolved_data: Any) -> Dict[str, Any]:
    from proxbalance import alert_state
    action = transition.get("action")
    transition["sent"] = False
    if transition.get("silenced"):
        if action in (alert_state.FIRE, alert_state.RESOLVE):
            logger.info(f"Suppressed {event_type} alert {transition['fingerprint']}: silenced")
        return transition
    if action == alert_state.FIRE:
        transition["sent"] = send_notification(config, event_type, data)
        if transition["sent"]:
            try:
                alert_state.mark_notified(transition["fingerprint"])
            except Exception:
                pass
    elif action == alert_state.RESOLVE and resolved_event:
        payload = resolved_data(transition) if callable(resolved_data) else (resolved_data or {})
        transition["sent"] = send_notification(config, resolved_event, payload)
    return transition


def notify_threshold(config: Dict[str, Any], event_type: str, subject: str, value: float,
                     warn: float, data: Dict[str, Any], *, higher_is_worse: bool = True,
                     label: Optional[str] = None, resolved_event: Optional[str] = None,
                     resolved_data: Any = None) -> Dict[str, Any]:
    """Observe a value against its warning level and notify once per episode.

    The notification is sent when the alert becomes active. It stays active
    (no repeats) until ``alert_resolve_collections`` consecutive checks are at
    least ``alert_resolve_margin`` points on the good side of ``warn``. Then
    ``resolved_event`` (if given) is sent with ``resolved_data`` (a dict, or a
    callable taking the transition).

    Returns:
        The alert_state transition dict plus ``sent``.
    """
    try:
        from proxbalance import alert_state
        t = alert_state.observe_threshold(
            event_type, subject, value, warn, higher_is_worse=higher_is_worse,
            settings=alert_state.settings_from_config(config), label=label)
    except Exception as e:
        # No state store: behave as before (notify while over the level).
        logger.warning(f"Alert state unavailable for {event_type}:{subject}: {e}")
        bad = value > warn if higher_is_worse else value < warn
        return {"action": "fire" if bad else None, "sent": send_notification(config, event_type, data) if bad else False}
    return _dispatch_alert(config, event_type, t, data, resolved_event, resolved_data)


def notify_condition(config: Dict[str, Any], event_type: str, subject: str, active: bool,
                     data: Dict[str, Any], *, resolve_after: Optional[int] = None,
                     label: Optional[str] = None, value: Optional[float] = None,
                     resolved_event: Optional[str] = None, resolved_data: Any = None) -> Dict[str, Any]:
    """Like notify_threshold() for a yes/no condition (node offline,
    collection failing, safety check failing, recommendations pending)."""
    try:
        from proxbalance import alert_state
        t = alert_state.observe_condition(
            event_type, subject, active, settings=alert_state.settings_from_config(config),
            resolve_after=resolve_after, label=label, value=value)
    except Exception as e:
        logger.warning(f"Alert state unavailable for {event_type}:{subject}: {e}")
        return {"action": "fire" if active else None, "sent": send_notification(config, event_type, data) if active else False}
    return _dispatch_alert(config, event_type, t, data, resolved_event, resolved_data)


def get_default_notifications_config() -> Dict[str, Any]:
    """Return the default notifications configuration block."""
    return {
        "enabled": False,
        "on_start": True,
        "on_complete": True,
        "on_failure": True,
        "on_action": True,
        "on_action_success": True,
        "on_action_failure": True,
        "on_node_status": True,
        "on_resource_threshold": False,
        "on_recommendations": False,
        "on_recommendations_urgent": True,
        "on_recommendations_cleared": False,
        "on_capacity_warning": True,
        "on_evacuation": True,
        "on_queued": True,
        "on_collector_status": False,
        # A failing collection is its own event, on by default: before, it
        # shared on_collector_status with the success notice and stayed off.
        "on_collector_failure": True,
        # Problems that need the owner: failed disk, host load, failed backup or move.
        "on_attention": True,
        "on_update_available": True,
        # Hysteresis for threshold alerts: an active alert resolves after this
        # many consecutive checks at least this many points under its level.
        "alert_resolve_collections": 3,
        "alert_resolve_margin": 5,
        # Identical event messages within this many seconds are sent once.
        "event_dedupe_seconds": 120,
        "providers": {
            "pushover": {
                "enabled": False,
                "api_token": "",
                "user_key": "",
                "priority": 0,
                "sound": "pushover",
                "device": ""
            },
            "email": {
                "enabled": False,
                "smtp_host": "",
                "smtp_port": 587,
                "smtp_username": "",
                "smtp_password": "",
                "smtp_tls": True,
                "from_address": "",
                "to_addresses": []
            },
            "telegram": {
                "enabled": False,
                "bot_token": "",
                "chat_id": ""
            },
            "discord": {
                "enabled": False,
                "webhook_url": ""
            },
            "slack": {
                "enabled": False,
                "webhook_url": ""
            },
            "webhook": {
                "enabled": False,
                "url": "",
                "headers": {}
            }
        }
    }

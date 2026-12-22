#!/usr/bin/env python3
"""
Background data collector for Proxmox Balance Manager
Uses Proxmox API for fast, reliable data collection
"""

import json
import re
import sys
import os
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
import urllib3
from concurrent.futures import ThreadPoolExecutor, as_completed
import time

from proxbalance.pve_client import (
    PVE_READ_TIMEOUT,
    PVE_SLOW_READ_TIMEOUT,
    build_proxmox_client,
    retry_read,
)
from proxbalance.pve_errors import AUTH, classify_pve_error, describe_pve_error
from proxbalance.disk_health import summarize_disks
from proxbalance.storage_projection import parse_guest_disks
from proxbalance.live_move import cpu_type
from proxbalance.backups import (
    BACKUP_LOG_MAX_LINES,
    BACKUP_LOOKBACK_DAYS,
    BACKUP_TASKS_PER_NODE,
    load_backup_runs,
    parse_vzdump_log,
    record_backup_runs,
    summarize_backup_results,
)

# Disable SSL warnings for self-signed certificates
urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

# Determine paths based on environment
if os.path.exists('/opt/proxmox-balance-manager'):
    BASE_PATH = '/opt/proxmox-balance-manager'
else:
    BASE_PATH = '/app/cache'

CACHE_FILE = os.path.join(BASE_PATH, 'cluster_cache.json')

# Container device nodes tied to one host's hardware: a container using one
# can't simply restart on another node (see pin_for_passthrough_devices).
HARDWARE_DEVICE_PREFIXES = (
    '/dev/dri', '/dev/nvidia', '/dev/kfd', '/dev/accel', '/dev/video', '/dev/media',
    '/dev/bus/usb', '/dev/ttyUSB', '/dev/ttyACM', '/dev/serial', '/dev/hidraw', '/dev/apex',
)
CONFIG_FILE = os.path.join(BASE_PATH, 'config.json')

def load_config():
    """Load configuration from config.json"""
    if not os.path.exists(CONFIG_FILE):
        raise FileNotFoundError(
            f"Configuration file not found: {CONFIG_FILE}\n"
            f"Please ensure ProxBalance is properly installed and config.json exists."
        )
    
    try:
        with open(CONFIG_FILE, 'r') as f:
            config = json.load(f)
    except json.JSONDecodeError as e:
        raise ValueError(
            f"Invalid JSON in configuration file: {CONFIG_FILE}\n"
            f"Error: {e}"
        )
    except Exception as e:
        raise Exception(f"Error reading configuration file: {e}")
    
    proxmox_host = config.get('proxmox_host')
    if not proxmox_host:
        raise ValueError(
            f"Missing 'proxmox_host' in configuration file: {CONFIG_FILE}\n"
            f"Please set the proxmox_host value to your primary Proxmox node IP/hostname."
        )
    
    if proxmox_host == "CHANGE_ME":
        raise ValueError(
            f"Configuration not completed: proxmox_host is set to 'CHANGE_ME'\n"
            f"Please edit {CONFIG_FILE} and set proxmox_host to your Proxmox node IP/hostname."
        )
    
    return config



# Network storages Proxmox mounts at /mnt/pve/<id> when the config has no path.
_MNT_PVE_TYPES = ("nfs", "cifs", "cephfs", "glusterfs")


def storage_paths(storage_config: List[Dict]) -> Dict[str, str]:
    """Host path of each storage in the cluster storage config (``/storage``).

    ``path`` when set; ``/mnt/pve/<id>`` for network storages without one;
    the ``mountpoint`` (or ``/<pool>``) for a ZFS pool. Storages with no host
    path (LVM, RBD, PBS, iSCSI) are left out.
    """
    out: Dict[str, str] = {}
    for st in storage_config:
        sid = st.get("storage")
        if not sid:
            continue
        if st.get("path"):
            out[sid] = st["path"]
        elif st.get("type") in _MNT_PVE_TYPES:
            out[sid] = f"/mnt/pve/{sid}"
        elif st.get("type") == "zfspool" and st.get("pool"):
            out[sid] = st.get("mountpoint") or f"/{st['pool']}"
    return out

class ProxmoxAPICollector:
    """Collect cluster data using Proxmox API"""

    def __init__(self, config: Dict):
        self.config = config
        from proxbalance.pve_client import pick_proxmox_host
        self.proxmox_host = pick_proxmox_host(config)
        self.proxmox_port = config.get('proxmox_port', 8006)
        self.verify_ssl = config.get('proxmox_verify_ssl', False)
        self.auth_method = config.get('proxmox_auth_method', 'api_token')
        self.nodes = {}
        self.guests = {}
        self.proxmox = None
        self.proxmox_slow = None
        self.collection_errors: List[Dict] = []
        # Disk health is optional: a denied or failing disks/list is logged
        # once per collection, not once per node, and never shown as an error.
        self._disk_health_logged = False
        self._disk_health_lock = threading.Lock()

        # Collection optimization settings
        opt_config = config.get('collection_optimization', {})
        self.parallel_enabled = opt_config.get('parallel_collection_enabled', True)
        self.max_workers = opt_config.get('max_parallel_workers', 5)
        self.skip_stopped_rrd = opt_config.get('skip_stopped_guest_rrd', True)
        self.node_rrd_timeframe = opt_config.get('node_rrd_timeframe', 'day')
        self.guest_rrd_timeframe = opt_config.get('guest_rrd_timeframe', 'hour')

        print(f"Collection optimization: parallel={self.parallel_enabled}, workers={self.max_workers}, skip_stopped={self.skip_stopped_rrd}")

        self._connect()
    
    def _connect(self):
        """Establish connection to Proxmox API.

        Builds two clients that differ only in their read timeout: the normal
        one (``PVE_READ_TIMEOUT``) and one for known slow reads such as RRD
        bulk and storage status (``PVE_SLOW_READ_TIMEOUT``).
        """
        try:
            import proxmoxer  # noqa: F401  (availability check only)
        except ImportError:
            raise Exception(
                "proxmoxer library not installed. Install with:\n"
                "  pip install proxmoxer\n"
                "or\n"
                "  apt install python3-proxmoxer"
            )

        try:
            if self.auth_method == 'api_token':
                token_id = self.config.get('proxmox_api_token_id', '')
                token_secret = self.config.get('proxmox_api_token_secret', '')

                if not token_id or not token_secret:
                    raise ValueError(
                        "API token authentication selected but credentials missing.\n"
                        "Please set 'proxmox_api_token_id' and 'proxmox_api_token_secret' in config.json\n"
                        "Run create_api_token.sh on your Proxmox server to create a token."
                    )

                # Format: user@realm!tokenname
                if '!' not in token_id:
                    raise ValueError(f"Invalid token ID format: {token_id}. Expected format: user@realm!tokenname")

                credentials = {'token_id': token_id, 'token_secret': token_secret}
            else:
                # Username/password authentication
                username = self.config.get('proxmox_username', 'proxbalance@pam')
                password = self.config.get('proxmox_password', '')

                if not password:
                    raise ValueError(
                        "Password authentication selected but no password provided.\n"
                        "Please set 'proxmox_password' in config.json\n"
                        "Or use API token authentication (recommended)"
                    )

                credentials = {'username': username, 'password': password}

            common = dict(port=self.proxmox_port, verify_ssl=self.verify_ssl, **credentials)
            self.proxmox = build_proxmox_client(self.proxmox_host, timeout=PVE_READ_TIMEOUT, **common)
            self.proxmox_slow = build_proxmox_client(self.proxmox_host, timeout=PVE_SLOW_READ_TIMEOUT, **common)

            # Test connection
            self.proxmox.version.get()

        except Exception as e:
            raise Exception(
                f"Failed to connect to Proxmox API at {self.proxmox_host}:{self.proxmox_port} "
                f"({describe_pve_error(e)})"
            ) from e

    def _note_error(self, what: str, exc: BaseException, node: Optional[str] = None,
                    level: str = "Warning") -> str:
        """Log a failed Proxmox call with its error kind and remember it.

        The list ends up in the cache as ``collection_errors`` so the UI and
        logs can tell a dead node (network/connect_timeout) from a slow one
        (read_timeout), a token problem (auth) or a failing storage backend
        on a live node (application).

        Args:
            what: Short description of the call (``"RRD data (day)"``).
            exc: The exception raised.
            node: Node the call was about, when it was node-specific.
            level: Log prefix.

        Returns:
            The error kind.
        """
        kind = classify_pve_error(exc)
        where = f" for {node}" if node else ""
        print(f"{level}: Failed to fetch {what}{where} [{kind}]: {exc}", file=sys.stderr)
        # list.append is atomic, so the node worker threads can share the list.
        self.collection_errors.append({
            "node": node,
            "call": what,
            "kind": kind,
            "message": str(exc)[:300],
        })
        return kind

    def _attach_gpu_data(self) -> None:
        """Add GPU history and figures to the nodes from Prometheus, if set up.

        Optional and display-only: with no ``prometheus.url`` in the config it
        does nothing, and a failing Prometheus is logged as a collection
        warning without affecting the rest of the collection.
        """
        prom = self.config.get('prometheus') or {}
        url = (prom.get('url') or '').strip()
        if not url or not self.nodes:
            return
        from proxbalance.gpu_metrics import PrometheusError, attach_gpu_data
        start = time.time()
        try:
            result = attach_gpu_data(self.nodes, url, timeout=float(prom.get('timeout_seconds', 5)))
        except PrometheusError as e:
            self._note_error("GPU metrics (Prometheus)", e)
            return
        self.perf_metrics["gpu_metrics_time"] = round(time.time() - start, 2)
        print(f"GPU metrics: {result['nodes']} node(s) with a GPU, {result['points']} trend points")

    def get_cluster_resources(self) -> List[Dict]:
        """Fetch cluster resources"""
        try:
            return retry_read(self.proxmox.cluster.resources.get, what="cluster resources")
        except Exception as e:
            raise Exception(f"Failed to fetch cluster resources ({describe_pve_error(e)})") from e

    def get_ha_resources(self) -> List[Dict]:
        """Fetch HA managed resources"""
        try:
            return self.proxmox.cluster.ha.resources.get()
        except Exception as e:
            self._note_error("HA resources", e)
            return []

    def get_ha_status(self) -> Dict:
        """Fetch HA manager status"""
        try:
            return self.proxmox.cluster.ha.status.manager_status.get()
        except Exception as e:
            self._note_error("HA status", e)
            return {}

    def get_ha_rules_snapshot(self, ha_resources: List[Dict]) -> Optional[Dict]:
        """Fetch HA rules (PVE 9) or HA groups (PVE 8) plus live HA state.

        Reuses the already-fetched HA resources. Returns the compact snapshot
        from proxbalance.ha_rules.fetch_ha_data, or None on any failure so
        a broken HA endpoint never breaks collection.
        """
        try:
            from proxbalance.ha_rules import fetch_ha_data
            return fetch_ha_data(self.proxmox, resources_raw=ha_resources)
        except Exception as e:
            print(f"Warning: HA rules snapshot failed: {str(e)}", file=sys.stderr)
            return None

    def get_cluster_status(self) -> Optional[List[Dict]]:
        """Fetch cluster/corosync status.

        Retries once on a transient failure (network, timeout, HTTP 5xx),
        because a single slow API response is common while the node is busy.
        This is a GET, so repeating it is safe. Returns None when it still
        fails, so callers can tell "status unknown" apart from "cluster not
        quorate".
        """
        try:
            return retry_read(self.proxmox.cluster.status.get, what="cluster status")
        except Exception as e:
            self._note_error("cluster status", e)
            return None

    def get_cluster_options(self) -> Dict:
        """Fetch datacenter/cluster options (CRS, HA defaults, migration network, ...)."""
        try:
            return self.proxmox.cluster.options.get() or {}
        except Exception as e:
            self._note_error("cluster options", e)
            return {}

    @staticmethod
    def _normalize_crs_config(crs) -> Dict:
        """Apply PVE defaults to the raw `crs` value from /cluster/options.

        Returns a normalized dict so downstream code never has to know whether
        a key was explicitly set. PVE 9.2 introduced ha-auto-rebalance-*; on
        older clusters those keys will be absent and we'll fill in the docs
        defaults so the UI can render meaningfully either way.

        Accepts dict (proxmoxer-parsed form) or a "k=v,k=v" string (older
        clients), and returns the same shape every time.
        """
        defaults = {
            "ha": "basic",
            "ha-rebalance-on-start": 0,
            "ha-auto-rebalance": 0,
            "ha-auto-rebalance-threshold": 30,
            "ha-auto-rebalance-margin": 10,
            "ha-auto-rebalance-hold-duration": 3,
            "ha-auto-rebalance-method": "bruteforce",
        }
        parsed: Dict = {}
        if isinstance(crs, dict):
            parsed = dict(crs)
        elif isinstance(crs, str) and crs:
            for pair in crs.split(","):
                if "=" not in pair:
                    continue
                k, v = pair.split("=", 1)
                parsed[k.strip()] = v.strip()
        # Coerce numerics; leave 'ha' / method as strings.
        for k in (
            "ha-rebalance-on-start",
            "ha-auto-rebalance",
            "ha-auto-rebalance-threshold",
            "ha-auto-rebalance-margin",
            "ha-auto-rebalance-hold-duration",
        ):
            if k in parsed:
                try:
                    parsed[k] = int(parsed[k])
                except (TypeError, ValueError):
                    parsed.pop(k, None)
        merged = {**defaults, **parsed}
        merged["dynamic_balancer_active"] = bool(
            merged.get("ha") == "dynamic" and merged.get("ha-auto-rebalance")
        )
        return merged

    def get_storage_paths(self) -> Dict[str, str]:
        """Host path of each path-based storage (dir, NFS, CIFS, CephFS, ZFS ...), by id.

        Read once per collection from the cluster storage config. Used to tell
        whether a container's bind-mount source is on a storage that is active
        on a target node (proxbalance/mounts.py). Empty on failure.
        """
        try:
            return storage_paths(self.proxmox.storage.get() or [])
        except Exception as e:
            self._note_error("storage config", e)
            return {}

    def get_storage_status(self, node: str) -> List[Dict]:
        """Fetch storage status for a node"""
        try:
            # Slow client: storage status waits on every backend of the node.
            return self.proxmox_slow.nodes(node).storage.get()
        except Exception as e:
            self._note_error("storage status", e, node=node)
            return []

    def get_disk_health(self, node: str) -> Optional[Dict]:
        """Fetch SMART health per disk (GET /nodes/{node}/disks/list).

        Needs Sys.Audit on /nodes/{node}. Returns None when the list cannot
        be read, so the UI shows nothing; the first failure of a collection
        is logged, the rest are silent.
        """
        try:
            # Slow client: Proxmox runs smartctl per disk (~1.5 s for six).
            raw = self.proxmox_slow.nodes(node).disks.list.get()
        except Exception as e:
            with self._disk_health_lock:
                first = not self._disk_health_logged
                self._disk_health_logged = True
            if first:
                kind = classify_pve_error(e)
                hint = " (the API token needs Sys.Audit on /nodes)" if kind == AUTH else ""
                print(f"Info: disk health unavailable for {node} [{kind}]{hint}: {e}; "
                      f"further disk-health failures this run are not logged", file=sys.stderr)
            return None
        return summarize_disks(raw)

    def get_backup_info(self) -> List[Dict]:
        """Fetch backup information"""
        try:
            # Get guests not backed up
            not_backed_up = self.proxmox.cluster('backup-info')('not-backed-up').get()
            return not_backed_up
        except Exception as e:
            self._note_error("backup info", e)
            return []

    def get_node_versions(self, node: str) -> Optional[Dict[str, Any]]:
        """Proxmox, kernel and QEMU versions and the CPU model of a node.

        ``kernel_pending`` is a newer installed build of the running kernel
        series (the node needs a reboot to use it), or None.

        Used by ``proxbalance.live_move`` to spot live migrations that would
        fail (a VM's machine type newer than the target's QEMU, CPU type
        host across different CPUs). None when the node can't be read.
        """
        from proxbalance.live_move import pending_kernel, pve_version_from_status
        try:
            status = self.proxmox.nodes(node).status.get()
        except Exception as e:
            self._note_error("node status (versions)", e, node=node)
            return None
        cpu = status.get("cpuinfo") or {}
        versions: Dict[str, Any] = {
            "pve": pve_version_from_status(status.get("pveversion")),
            # 'Linux 7.0.14-30-pve #1 SMP ...' -> '7.0.14-30-pve'
            "kernel": (str(status.get("kversion") or "").split() + [None, None])[1],
            "cpu_model": cpu.get("model"),
        }
        try:
            packages = self.proxmox.nodes(node).apt.versions.get() or []
            for pkg in packages:
                if pkg.get("Package") == "pve-qemu-kvm":
                    versions["qemu"] = pkg.get("Version")
                    break
            # A newer build of the running kernel is installed: waiting for a reboot.
            versions["kernel_pending"] = pending_kernel(packages, versions["kernel"])
        except Exception as e:
            self._note_error("package versions", e, node=node)
        return versions

    def get_vm_runtime(self, node: str, vmid: int) -> Dict[str, Any]:
        """Machine type and QEMU version a running VM was started with."""
        try:
            cur = self.proxmox.nodes(node).qemu(vmid).status.current.get()
        except Exception as e:
            self._note_error(f"status of VM {vmid}", e, node=node)
            return {}
        return {"running_machine": cur.get("running-machine"), "running_qemu": cur.get("running-qemu")}

    def get_backup_runs(self, node_names: List[str]) -> Optional[Dict[str, Dict]]:
        """Summarize each guest's recent vzdump results from the task logs.

        Reads up to ``BACKUP_TASKS_PER_NODE`` vzdump tasks per node from the
        last ``BACKUP_LOOKBACK_DAYS`` days (needs Sys.Audit, which a
        read-only token has; the storage content list does not work with
        one, see ``proxbalance.backups``). Returns ``{vmid: summary}``, or
        None when no node's task list could be read.
        """
        since = int(time.time()) - BACKUP_LOOKBACK_DAYS * 86400
        results: List[Dict] = []
        read_any = False
        for node in node_names:
            try:
                tasks = self.proxmox.nodes(node).tasks.get(
                    typefilter="vzdump", since=since, limit=BACKUP_TASKS_PER_NODE)
                read_any = True
            except Exception as e:
                self._note_error("backup tasks", e, node=node)
                continue
            for task in tasks or []:
                upid = task.get("upid")
                if not upid:
                    continue
                try:
                    log = self.proxmox.nodes(node).tasks(upid).log.get(limit=BACKUP_LOG_MAX_LINES)
                except Exception as e:
                    self._note_error("backup task log", e, node=node)
                    break  # one note per node, not one per task
                lines = [row.get("t", "") for row in sorted(log or [], key=lambda r: r.get("n", 0))]
                results.extend(parse_vzdump_log(lines, task.get("starttime") or 0, node=node))
        if not read_any:
            return None
        # Keep every result, then summarize from the store: a node whose
        # task list Proxmox has already trimmed still counts its older runs.
        try:
            record_backup_runs(results)
            results = load_backup_runs(since)
        except Exception as e:
            print(f"Warning: backup history not stored: {e}", file=sys.stderr)
        return summarize_backup_results(results)

    def get_resource_pools(self) -> List[Dict]:
        """Fetch resource pools with their members (read-only).

        Sets ``self.pools_available``: False when ``/pools`` could not be read
        (for example the token lacks Pool.Audit), so pool-based placement
        rules are skipped instead of treating every pool as empty.
        """
        try:
            pools = self.proxmox.pools.get() or []
        except Exception as e:
            self.pools_available = False
            self._note_error("resource pools", e)
            return []
        self.pools_available = True
        # Some PVE versions list pools without members; ask for each one then.
        for pool in pools:
            if "members" in pool or not pool.get("poolid"):
                continue
            pid = pool["poolid"]
            try:
                pool["members"] = (self.proxmox.pools(pid).get() or {}).get("members", [])
            except Exception as e:
                self._note_error(f"pool {pid}", e)
                pool["members"] = []
        return pools

    def get_guest_agent_info(self, node: str, vmid: int) -> Dict:
        """Fetch guest agent information (VMs only)"""
        try:
            return self.proxmox.nodes(node).qemu(vmid).agent.info.get()
        except Exception as e:
            # Guest agent not available or not installed - this is normal
            return {}
    
    # Coarse timeframes change slowly: month data has 30-minute points and
    # year data 6-hour points, so fetching them every 5-minute collection only
    # repeats work. They are kept on disk and refetched after this many seconds.
    RRD_REUSE_SECONDS = {'month': 30 * 60, 'year': 6 * 3600}

    def get_node_rrd_data(self, node: str, timeframe: str = "day") -> List[Dict]:
        """Fetch RRD performance data for a node (month/year reused from disk while fresh)."""
        reuse = self.RRD_REUSE_SECONDS.get(timeframe)
        path = os.path.join(BASE_PATH, 'rrd_cache', f"{node}-{timeframe}.json") if reuse else None
        if path:
            try:
                if time.time() - os.path.getmtime(path) < reuse:
                    with open(path) as f:
                        return json.load(f)
            except (OSError, ValueError):
                pass
        try:
            data = self.proxmox_slow.nodes(node).rrddata.get(timeframe=timeframe)
            if path and data:
                try:
                    os.makedirs(os.path.dirname(path), exist_ok=True)
                    tmp = path + '.tmp'
                    with open(tmp, 'w') as f:
                        json.dump(data, f)
                    os.replace(tmp, path)
                except OSError:
                    pass
            return data
        except Exception as e:
            self._note_error(f"RRD data ({timeframe})", e, node=node, level="Error")
            self._rrd_failed().add((node, timeframe))
            return []

    def _rrd_failed(self) -> set:
        """(node, timeframe) pairs that could not be read this run; empty history isn't one."""
        return self.__dict__.setdefault("_rrd_failed_pairs", set())

    # What each timeframe's history provides (see _process_single_node).
    HISTORY_KEYS = {
        "day": ("avg_cpu", "max_cpu", "avg_mem", "max_mem", "avg_iowait", "max_iowait", "current_iowait",
                "avg_load", "has_historical", "current_io_pressure", "avg_io_pressure", "max_io_pressure"),
        "week": ("avg_cpu_week", "max_cpu_week", "avg_mem_week", "max_mem_week", "avg_iowait_week",
                 "cpu_trend", "mem_trend", "avg_io_pressure_week", "avg_io_pressure_full_week"),
    }
    HISTORY_REUSE_SECONDS = 2 * 3600

    def _previous_cache(self) -> Dict:
        """The last collection's snapshot, read once per run ({} when there is none)."""
        if "_previous" not in self.__dict__:
            try:
                with open(CACHE_FILE) as f:
                    self._previous = json.load(f)
            except (OSError, ValueError):
                self._previous = {}
        return self._previous

    def _fill_missing_history(self, node_name: str, metrics: Dict) -> Dict:
        """Handle a node whose load history could not be read.

        Its averages would stay at 0, which reads as an idle node and makes it
        an attractive target. The last good averages are used for up to two
        hours; after that, or without any, the node is flagged and takes no
        guests until its history can be read again.

        Returns:
            Node fields to add: ``history_at``, or ``history_unavailable``.
        """
        failed = [t for t in self.HISTORY_KEYS if (node_name, t) in self._rrd_failed()]
        if not failed:
            return {"history_at": time.time()}
        previous = (self._previous_cache().get("nodes") or {}).get(node_name) or {}
        read_at = previous.get("history_at")
        if not read_at or time.time() - read_at > self.HISTORY_REUSE_SECONDS:
            return {"history_unavailable": True}
        old = previous.get("metrics") or {}
        for timeframe in failed:
            for key in self.HISTORY_KEYS[timeframe]:
                if key in old:
                    metrics[key] = old[key]
        return {"history_at": read_at}
    
    def get_guest_config(self, node: str, vmid: int, guest_type: str) -> Optional[Dict]:
        """Fetch guest configuration including tags; None when it can't be read."""
        try:
            if guest_type == 'qemu':
                return self.proxmox.nodes(node).qemu(vmid).config.get()
            else:  # lxc
                return self.proxmox.nodes(node).lxc(vmid).config.get()
        except Exception as e:
            self._note_error(f"config for {guest_type} {vmid}", e, node=node)
            return None

    # Guest fields that come from its config.
    CONFIG_KEYS = ("cpu_cores", "tags", "io_exempt", "io_exempt_reason", "mount_points", "local_disks",
                   "disks", "snapshot", "passthrough_devices", "cpu_type")

    def _apply_unread_config(self, guest_info: Dict) -> None:
        """Complete a guest whose config could not be read this time.

        An empty config would drop its ``ignore`` and ``exclude_*`` tags and
        its pinned disks, so automation could move a protected guest. The
        previous collection's values are kept; a guest seen for the first
        time is treated as ignored until its config can be read.
        """
        old = (self._previous_cache().get("guests") or {}).get(str(guest_info["vmid"]))
        if old and not old.get("config_unread") and old.get("tags"):
            for key in self.CONFIG_KEYS:
                if key in old:
                    guest_info[key] = old[key]
            guest_info["config_reused"] = True
            return
        guest_info["tags"] = {**guest_info["tags"], "has_ignore": True}
        guest_info["config_unread"] = True

    def get_guest_rrd_data(self, node: str, vmid: int, guest_type: str, timeframe: str = "hour") -> List[Dict]:
        """Fetch RRD performance data for a guest (VM or CT)"""
        try:
            if guest_type == 'qemu':
                data = self.proxmox_slow.nodes(node).qemu(vmid).rrddata.get(timeframe=timeframe)
            else:  # lxc
                data = self.proxmox_slow.nodes(node).lxc(vmid).rrddata.get(timeframe=timeframe)
            return data
        except Exception as e:
            # Silently fail - some guests may not have RRD data
            return []

    def _summarize_guest_rrd(self, rrd_data: List[Dict]) -> Dict:
        """Summarize guest RRD data into min/max/avg/p95 for CPU and memory."""
        if not rrd_data:
            return {}

        cpu_values = []
        mem_values = []

        for point in rrd_data:
            cpu = point.get('cpu')
            if cpu is not None:
                cpu_values.append(cpu * 100)  # Convert to percentage

            # NaN/Infinity from Proxmox arrive as None (see pve_client).
            maxmem = point.get('maxmem') or 0
            mem = point.get('mem') or 0
            if maxmem > 0:
                mem_values.append(mem / maxmem * 100)

        def _stats(values):
            if not values:
                return {}
            sorted_v = sorted(values)
            n = len(sorted_v)
            return {
                "min": round(sorted_v[0], 1),
                "max": round(sorted_v[-1], 1),
                "avg": round(sum(sorted_v) / n, 1),
                "p95": round(sorted_v[int(n * 0.95)] if n > 1 else sorted_v[0], 1),
                "samples": n,
            }

        result = {}
        if cpu_values:
            result["cpu"] = _stats(cpu_values)
        if mem_values:
            result["mem"] = _stats(mem_values)
        return result

    def parse_tags(self, tags_str: str) -> Dict:
        """Parse tags and extract ignore/exclude/affinity rules"""
        if not tags_str:
            return {"has_ignore": False, "exclude_groups": [], "affinity_groups": [], "all_tags": []}

        tags = [t.strip() for t in tags_str.replace(";", " ").split()]
        has_ignore = "ignore" in tags
        exclude_groups = [t for t in tags if t.startswith("exclude_")]
        affinity_groups = [t for t in tags if t.startswith("affinity_")]
        has_bindmount_tag = "has-bindmount" in tags
        # io_exempt: this guest's disk I/O lives on dedicated/passthrough storage,
        # so the host iowait it generates is not relievable by migration. Used to
        # exempt the node from iowait scoring (see scoring.py / recommendations.py).
        has_io_exempt = "io_exempt" in tags or "proxbalance_io_exempt" in tags

        return {
            "has_ignore": has_ignore,
            "exclude_groups": exclude_groups,
            "affinity_groups": affinity_groups,
            "has_bindmount": has_bindmount_tag,
            "has_io_exempt": has_io_exempt,
            "all_tags": tags
        }

    def detect_mount_points(self, config: Dict) -> Dict:
        """
        Detect mount points in LXC container configuration.
        Returns info about bind mounts and storage-backed mount points.

        Mount point types:
        - Bind mounts: /host/path,mp=/container/path
        - Storage-backed: volume:storage-volume,mp=/container/path
        - Shared bind mounts: /host/path,mp=/container/path,shared=1 (can be migrated if path exists on target)

        The 'shared=1' flag indicates the mount point is available on all nodes,
        allowing migration with 'pct migrate --force' or automatic migration.
        """
        mount_points = []
        has_bind_mount = False
        has_storage_mount = False
        has_shared_mount = False
        has_unshared_bind_mount = False

        # Check for mount point keys (mp0, mp1, mp2, etc.)
        for key in config.keys():
            if key.startswith('mp') and key[2:].isdigit():
                mp_config = config[key]

                # Bind mounts start with / (absolute paths on host)
                # Storage-backed mounts start with storage:volume format
                if isinstance(mp_config, str):
                    # Parse mount point: "source,mp=target,options" format
                    parts = mp_config.split(',')
                    source = parts[0] if parts else ""

                    # Check for shared=1 flag in options
                    is_shared = any('shared=1' in part for part in parts)

                    # Extract mount target path
                    mp_path = ""
                    for part in parts:
                        if part.startswith('mp='):
                            mp_path = part[3:]
                            break

                    is_bind = source.startswith('/')
                    mount_info = {
                        "key": key,
                        "config": mp_config,
                        "is_bind_mount": is_bind,
                        "source": source,
                        "mount_path": mp_path,
                        "is_shared": is_shared
                    }

                    mount_points.append(mount_info)

                    if is_bind:
                        has_bind_mount = True
                        if is_shared:
                            has_shared_mount = True
                        else:
                            has_unshared_bind_mount = True
                    else:
                        has_storage_mount = True

        return {
            "mount_points": mount_points,
            "has_mount_points": len(mount_points) > 0,
            "has_bind_mount": has_bind_mount,
            "has_storage_mount": has_storage_mount,
            "has_shared_mount": has_shared_mount,
            "has_unshared_bind_mount": has_unshared_bind_mount,
            "mount_count": len(mount_points)
        }

    DISK_PREFIXES = ('scsi', 'ide', 'virtio', 'sata', 'rootfs', 'mp')

    def detect_local_disks(self, config: Dict) -> Dict:
        """
        Detect passthrough disks in VM/CT configuration that prevent migration.

        Disk types that prevent migration:
        - Passthrough disks: /dev/disk/by-id/*, /dev/sd* (direct hardware access)

        Note: local-lvm, local-zfs, and other storage types CAN be migrated
        as Proxmox handles storage replication during migration.
        """
        passthrough_disks = []

        # Check for disk keys (scsi0-N, ide0-N, virtio0-N, sata0-N, rootfs, mp*)
        for key, disk_config in config.items():
            # Check if key is a disk/storage key
            if key.startswith(self.DISK_PREFIXES):
                if isinstance(disk_config, str):
                    # Parse disk config
                    parts = disk_config.split(',')
                    source = parts[0] if parts else ""

                    # Check for passthrough disks (direct device paths)
                    if source.startswith('/dev/'):
                        passthrough_disks.append({
                            "key": key,
                            "device": source,
                            "type": "passthrough"
                        })

        has_passthrough = bool(passthrough_disks)
        passthrough_count = len(passthrough_disks)
        return {
            "passthrough_disks": passthrough_disks,
            "has_passthrough": has_passthrough,
            "is_pinned": has_passthrough,
            "pinned_reason": "Hardware passthrough disks" if has_passthrough else None,
            "passthrough_count": passthrough_count,
            "total_pinned_disks": passthrough_count
        }

    def detect_passthrough_devices(self, config: Dict) -> List[Dict]:
        """
        Host hardware handed to the guest: PCI and USB passthrough for VMs
        (``hostpciN``, ``usbN`` other than SPICE redirection) and device nodes
        for containers (``devN``). Such a guest can't start on another node
        as-is; the node-failure simulation reports it as tied to its host.
        Passthrough *disks* stay in ``local_disks``; storage-backed volumes
        are in ``disks``.

        Returns:
            List of ``{"key": "hostpci0", "device": "0000:00:02.0"}``.
        """
        devices = []
        for key, value in config.items():
            if not isinstance(value, str):
                continue
            if (re.match(r'^hostpci\d+$', key)
                    or (re.match(r'^usb\d+$', key) and 'spice' not in value)
                    or re.match(r'^dev\d+$', key)):
                devices.append({"key": key, "device": value.split(',')[0]})
        return sorted(devices, key=lambda d: d["key"])

    @staticmethod
    def pin_for_passthrough_devices(local_disks: Dict, devices: List[Dict], guest_type: str) -> Dict:
        """Mark a VM with PCI or USB passthrough as pinned in ``local_disks``.

        Proxmox refuses to migrate a VM that has ``hostpciN`` or host ``usbN``
        devices, so such a VM is treated like one with passthrough disks.
        A container ``devN`` pins it when the device is tied to this host's
        hardware (GPU, accelerator, camera, USB or serial device): the move
        restarts the container, which then fails to start where the hardware
        is missing. Generic devices every node has (``/dev/net/tun``,
        ``/dev/fuse``, ``/dev/kvm``) do not pin.

        ``has_passthrough`` and the disk counts keep describing disks only.
        Adds ``pinned_devices`` (the device keys that pin it) and
        ``pinned_reasons`` (one phrase per cause, joined into ``pinned_reason``).

        Args:
            local_disks: Result of ``detect_local_disks``; not modified.
            devices: Result of ``detect_passthrough_devices``.
            guest_type: ``"VM"`` or ``"CT"``.

        Returns:
            A new ``local_disks`` dict.
        """
        out = dict(local_disks)
        reasons = ["Hardware passthrough disks"] if out.get("has_passthrough") else []
        pinned_devices: List[str] = []
        if guest_type == "VM":
            keys = [d.get("key", "") for d in devices]
            pci = [k for k in keys if k.startswith("hostpci")]
            usb = [k for k in keys if k.startswith("usb")]
            if pci:
                reasons.append(f"PCI passthrough ({', '.join(pci)})")
            if usb:
                reasons.append(f"USB passthrough ({', '.join(usb)})")
            pinned_devices = pci + usb
        else:
            hw = [d.get("key", "") for d in devices
                  if d.get("key", "").startswith("dev") and str(d.get("device", "")).startswith(HARDWARE_DEVICE_PREFIXES)]
            if hw:
                reasons.append(f"Host hardware devices ({', '.join(hw)})")
            pinned_devices = hw
        out["pinned_devices"] = pinned_devices
        out["pinned_reasons"] = reasons
        if pinned_devices:
            out["is_pinned"] = True
            out["pinned_reason"] = (reasons[0] if len(reasons) == 1
                                    else ", ".join(reasons[:-1]) + " and " + reasons[-1])
        return out

    @staticmethod
    def _extract_rrd_values(rrd_data, key, scale=100, filter_fn=None):
        """Extract and scale values from RRD data points."""
        if filter_fn:
            return [filter_fn(d) for d in rrd_data if filter_fn(d) is not None]
        return [d[key] * scale for d in rrd_data if key in d and d[key] is not None]

    @staticmethod
    def _psi_avg(rrd_data, key, last=None):
        """Average of a PSI field (``pressureiosome`` ...) over RRD rows, or None.

        PSI fields are already percentages (0-100). Proxmox VE 8 has no such fields:
        then this returns None, never 0, so callers leave the metric out entirely.
        """
        rows = rrd_data[-last:] if last else rrd_data
        values = [d[key] for d in rows if d.get(key) is not None]
        return sum(values) / len(values) if values else None

    @classmethod
    def _psi_metrics(cls, rrd_data, fields, last=None):
        """``{metric_name: avg}`` for each ``(metric_name, rrd_key)`` present in the rows."""
        out = {}
        for name, key in fields:
            value = cls._psi_avg(rrd_data, key, last)
            if value is not None:
                out[name] = round(value, 2)
        return out

    @staticmethod
    def _detect_trend(values, threshold=10):
        """Detect trend from a list of values: 'rising', 'falling', or 'stable'."""
        if not values:
            return "stable"
        recent_size = max(1, len(values) // 5)
        recent_avg = sum(values[-recent_size:]) / recent_size
        older_avg = sum(values[:recent_size]) / recent_size
        diff = recent_avg - older_avg
        if diff > threshold:
            return "rising"
        elif diff < -threshold:
            return "falling"
        return "stable"

    def _process_single_node(self, node: Dict) -> Dict:
        """Process a single node's data (called in parallel or sequential)"""
        node_name = node["node"]

        # Get RRD data for multiple timeframes
        # This allows UI to show different time ranges without re-fetching
        timeframes = {
            'hour': self.get_node_rrd_data(node_name, 'hour'),    # ~60 points, 1-min intervals
            'day': self.get_node_rrd_data(node_name, 'day'),      # ~1440 points, 1-min intervals
            'week': self.get_node_rrd_data(node_name, 'week'),    # ~1680 points, 5-min intervals
            'month': self.get_node_rrd_data(node_name, 'month'),  # ~2000 points, 30-min intervals
            'year': self.get_node_rrd_data(node_name, 'year')     # ~2000 points, 6-hour intervals
        }

        # Calculate metrics from multiple timeframes for better trend analysis
        metrics = {
            "current_cpu": (node.get("cpu") or 0) * 100,
            "current_mem": ((node.get("mem") or 0) / node["maxmem"]) * 100 if node.get("maxmem") else 0,
            "current_iowait": 0,
            # 24-hour averages (detailed, short-term)
            "avg_cpu": 0,
            "max_cpu": 0,
            "avg_mem": 0,
            "max_mem": 0,
            "avg_iowait": 0,
            "max_iowait": 0,
            "avg_load": 0,
            # 7-day averages (longer-term trends)
            "avg_cpu_week": 0,
            "max_cpu_week": 0,
            "avg_mem_week": 0,
            "max_mem_week": 0,
            "avg_iowait_week": 0,
            # Trend indicators
            "cpu_trend": "stable",  # "rising", "falling", "stable"
            "mem_trend": "stable",
            "has_historical": False
        }

        # Short-window averages (last ~15 one-minute points). Scoring and migration
        # triggers use these instead of the single instantaneous reading, which
        # regularly lands on a short burst (a NAS scrub, a transcode).
        rrd_hour = timeframes['hour']
        if rrd_hour:
            hour_cpu_values = self._extract_rrd_values(rrd_hour, "cpu")
            if hour_cpu_values:
                # Hour average, the same window as each guest's cpu_avg_hour, so
                # node minus guests (host load) compares like with like.
                metrics["hour_cpu"] = sum(hour_cpu_values) / len(hour_cpu_values)
            recent_cpu_values = self._extract_rrd_values(rrd_hour, "cpu")[-15:]
            recent_iowait_values = self._extract_rrd_values(rrd_hour, "iowait")[-15:]
            if recent_cpu_values:
                metrics["recent_cpu"] = sum(recent_cpu_values) / len(recent_cpu_values)
            if recent_iowait_values:
                metrics["recent_iowait"] = sum(recent_iowait_values) / len(recent_iowait_values)
            # Pressure stall information (PVE 9+): share of time tasks waited on a
            # resource. Keys are only set when the RRD rows carry them.
            metrics.update(self._psi_metrics(rrd_hour, (
                ("recent_io_pressure", "pressureiosome"),
                ("recent_io_pressure_full", "pressureiofull"),
                ("recent_cpu_pressure", "pressurecpusome"),
                ("recent_mem_pressure", "pressurememorysome"),
            ), last=15))

        # Calculate 24-hour metrics (detailed)
        rrd_day = timeframes['day']
        if rrd_day:
            mem_filter = lambda d: (d["memused"] / d["memtotal"] * 100) if d.get("memused") is not None and d.get("memtotal") else None
            cpu_values_day = self._extract_rrd_values(rrd_day, "cpu")
            mem_values_day = self._extract_rrd_values(rrd_day, None, filter_fn=mem_filter)
            iowait_values_day = self._extract_rrd_values(rrd_day, "iowait")
            load_values_day = self._extract_rrd_values(rrd_day, "loadavg", scale=1)

            if cpu_values_day:
                metrics["avg_cpu"] = sum(cpu_values_day) / len(cpu_values_day)
                metrics["max_cpu"] = max(cpu_values_day)
                metrics["has_historical"] = True

            if mem_values_day:
                metrics["avg_mem"] = sum(mem_values_day) / len(mem_values_day)
                metrics["max_mem"] = max(mem_values_day)

            if iowait_values_day:
                metrics["avg_iowait"] = sum(iowait_values_day) / len(iowait_values_day)
                metrics["max_iowait"] = max(iowait_values_day)
                metrics["current_iowait"] = iowait_values_day[-1] if iowait_values_day else 0

            if load_values_day:
                metrics["avg_load"] = sum(load_values_day) / len(load_values_day)

            io_pressure_day = self._extract_rrd_values(rrd_day, "pressureiosome", scale=1)
            if io_pressure_day:
                metrics["current_io_pressure"] = round(io_pressure_day[-1], 2)
                metrics["avg_io_pressure"] = round(sum(io_pressure_day) / len(io_pressure_day), 2)
                metrics["max_io_pressure"] = round(max(io_pressure_day), 2)

        # Calculate 7-day metrics (longer-term patterns)
        rrd_week = timeframes['week']
        if rrd_week:
            mem_filter = lambda d: (d["memused"] / d["memtotal"] * 100) if d.get("memused") is not None and d.get("memtotal") else None
            cpu_values_week = self._extract_rrd_values(rrd_week, "cpu")
            mem_values_week = self._extract_rrd_values(rrd_week, None, filter_fn=mem_filter)
            iowait_values_week = self._extract_rrd_values(rrd_week, "iowait")

            if cpu_values_week:
                metrics["avg_cpu_week"] = sum(cpu_values_week) / len(cpu_values_week)
                metrics["max_cpu_week"] = max(cpu_values_week)
                metrics["cpu_trend"] = self._detect_trend(cpu_values_week)

            if mem_values_week:
                metrics["avg_mem_week"] = sum(mem_values_week) / len(mem_values_week)
                metrics["max_mem_week"] = max(mem_values_week)
                metrics["mem_trend"] = self._detect_trend(mem_values_week)

            if iowait_values_week:
                metrics["avg_iowait_week"] = sum(iowait_values_week) / len(iowait_values_week)

            metrics.update(self._psi_metrics(rrd_week, (
                ("avg_io_pressure_week", "pressureiosome"),
                ("avg_io_pressure_full_week", "pressureiofull"),
            )))

        history = self._fill_missing_history(node_name, metrics) if node.get("status") == "online" else {}

        # Process RRD data for all timeframes (for charting at different time ranges)
        trend_data = {}

        for timeframe_name, timeframe_rrd in timeframes.items():
            trend_data[timeframe_name] = []
            if timeframe_rrd:
                for point in timeframe_rrd:
                    if "time" in point and "cpu" in point and "memused" in point and "memtotal" in point:
                        trend_point = {
                            "time": point["time"],
                            "cpu": round(point["cpu"] * 100, 2) if point["cpu"] is not None else 0,
                            "mem": round((point["memused"] / point["memtotal"] * 100), 2) if point["memused"] and point["memtotal"] else 0,
                            "iowait": round(point["iowait"] * 100, 2) if "iowait" in point and point["iowait"] is not None else 0
                        }
                        # IO pressure (PSI, already a percentage); left out when absent.
                        if point.get("pressureiosome") is not None:
                            trend_point["io_pressure"] = round(point["pressureiosome"], 2)
                        trend_data[timeframe_name].append(trend_point)

        # Get storage status
        storage_info = []
        storage_status = self.get_storage_status(node_name)
        for storage in storage_status:
            if storage.get("enabled", 1):  # Only enabled storage
                # `or 0`: a value Proxmox sent as NaN arrives as None.
                total_gb = (storage.get("total") or 0) / (1024**3)
                used_gb = (storage.get("used") or 0) / (1024**3)
                avail_gb = (storage.get("avail") or 0) / (1024**3)
                usage_pct = (used_gb / total_gb * 100) if total_gb > 0 else 0

                storage_info.append({
                    "storage": storage.get("storage", "unknown"),
                    "type": storage.get("type", "unknown"),
                    # Host path (dir/NFS/CIFS), for the bind-mount check.
                    "path": getattr(self, "storage_paths", {}).get(storage.get("storage")),
                    "content": storage.get("content", ""),
                    "active": bool(storage.get("active", 0)),
                    # Shared storage (NFS, CIFS, PBS, Ceph, shared LVM ...) is reachable
                    # from every node: not copied on migration (storage_projection) and
                    # not lost when a node fails (failure_sim).
                    "shared": bool(storage.get("shared", 0)),
                    "total_gb": round(total_gb, 2),
                    "used_gb": round(used_gb, 2),
                    "avail_gb": round(avail_gb, 2),
                    "usage_pct": round(usage_pct, 2)
                })

        # SMART verdict per disk; skipped for an offline node (it cannot answer).
        disks = self.get_disk_health(node_name) if node.get("status") == "online" else None
        versions = self.get_node_versions(node_name) if node.get("status") == "online" else None

        return {
            "name": node_name,
            "status": node.get("status", "unknown"),
            "cpu_cores": node.get("maxcpu", 0),
            "total_mem_gb": (node.get("maxmem") or 0) / (1024**3),
            "uptime": node.get("uptime", 0),
            "cpu_percent": metrics["current_cpu"],
            "mem_percent": metrics["current_mem"],
            "metrics": metrics,
            "trend_data": trend_data,
            "storage": storage_info,
            "disks": disks,
            "versions": versions,
            **history,
            "guests": []
        }
    
    def analyze_cluster(self) -> Dict:
        """Perform full cluster analysis"""
        start_time = time.time()
        print(f"Fetching cluster resources from {self.proxmox_host}...")
        resources = self.get_cluster_resources()

        nodes_raw = [r for r in resources if r["type"] == "node"]
        vms_raw = [r for r in resources if r["type"] == "qemu"]
        cts_raw = [r for r in resources if r["type"] == "lxc"]

        print(f"Found {len(nodes_raw)} nodes, {len(vms_raw)} VMs, {len(cts_raw)} containers")

        # Fetch cluster-level information
        print("Fetching cluster-level data (HA, status, backup info, pools)...")
        ha_resources = self.get_ha_resources()
        ha_status = self.get_ha_status()
        cluster_status = self.get_cluster_status()
        backup_info = self.get_backup_info()
        resource_pools = self.get_resource_pools()
        cluster_options = self.get_cluster_options()
        self.crs_config = self._normalize_crs_config(cluster_options.get("crs"))
        self.ha_rules = self.get_ha_rules_snapshot(ha_resources)
        self.storage_paths = self.get_storage_paths()

        # Create HA lookup for quick access
        ha_managed = {}
        for ha_res in ha_resources:
            sid = ha_res.get("sid", "")  # Format: vm:123 or ct:123
            ha_managed[sid] = {
                "state": ha_res.get("state", "unknown"),
                "group": ha_res.get("group", ""),
                "max_relocate": ha_res.get("max_relocate", 1),
                "max_restart": ha_res.get("max_restart", 1)
            }

        # Create backup lookup
        not_backed_up_ids = set()
        for guest in backup_info:
            vmid = guest.get("vmid")
            if vmid:
                not_backed_up_ids.add(str(vmid))

        # Recent backup results per guest (None: task lists unreadable)
        backup_runs = self.get_backup_runs([n["node"] for n in nodes_raw if n.get("status") == "online"])

        # Create pool membership lookup
        pool_membership = {
            str(member.get("vmid")): pool.get("poolid", "")
            for pool in resource_pools
            for member in pool.get("members", [])
            if member.get("vmid")
        }

        # Parse cluster health
        # quorate stays None when the status call failed: the quorum is
        # unknown, not lost, and automation treats the two differently.
        cluster_health = {
            "quorate": False if cluster_status is not None else None,
            "nodes": 0,
            "online_nodes": 0
        }
        for item in cluster_status or []:
            if item.get("type") == "cluster":
                cluster_health["quorate"] = bool(item.get("quorate", 0))
                cluster_health["nodes"] = item.get("nodes", 0)
            elif item.get("type") == "node":
                if bool(item.get("online", 0)):
                    cluster_health["online_nodes"] += 1

        # Corosync votes and QDevice, for the rolling update planner (GET only;
        # None when the token can't read /cluster/config).
        try:
            from proxbalance.rolling_update import fetch_quorum_inputs
            cluster_health["quorum"] = fetch_quorum_inputs(self.proxmox)
        except Exception as e:
            self._note_error("cluster votes", e)
            cluster_health["quorum"] = None

        # Store performance metrics
        self.perf_metrics = {
            "node_count": len(nodes_raw),
            "guest_count": len(vms_raw) + len(cts_raw),
            "parallel_enabled": self.parallel_enabled,
            "max_workers": self.max_workers if self.parallel_enabled else 1,
            "ha_enabled": len(ha_resources) > 0,
            "cluster_quorate": cluster_health["quorate"]
        }

        # Process nodes - parallel or sequential based on config
        if self.parallel_enabled and len(nodes_raw) > 1:
            print(f"Using parallel collection with {self.max_workers} workers")
            node_start = time.time()

            with ThreadPoolExecutor(max_workers=min(self.max_workers, len(nodes_raw))) as executor:
                future_to_node = {
                    executor.submit(self._process_single_node, node): node["node"]
                    for node in nodes_raw
                }

                for future in as_completed(future_to_node):
                    node_name = future_to_node[future]
                    try:
                        self.nodes[node_name] = future.result()
                    except Exception as e:
                        self._note_error("node data", e, node=node_name, level="Error")
                        import traceback
                        traceback.print_exc()

            node_duration = time.time() - node_start
            self.perf_metrics["node_processing_time"] = round(node_duration, 2)
            print(f"Parallel node processing completed in {node_duration:.2f}s")
        else:
            print("Using sequential collection")
            node_start = time.time()

            for node in nodes_raw:
                node_name = node["node"]
                try:
                    self.nodes[node_name] = self._process_single_node(node)
                except Exception as e:
                    self._note_error("node data", e, node=node_name, level="Error")

            node_duration = time.time() - node_start
            self.perf_metrics["node_processing_time"] = round(node_duration, 2)
            print(f"Sequential node processing completed in {node_duration:.2f}s")
        
        self._attach_gpu_data()
        from proxbalance.live_move import annotate_nodes
        annotate_nodes(self.nodes)

        # Process guests (VMs and containers)
        guest_start = time.time()
        for guest in vms_raw + cts_raw:
            vmid = guest["vmid"]
            node_name = guest["node"]
            guest_type_raw = guest["type"]
            guest_type = "VM" if guest_type_raw == "qemu" else "CT"
            guest_status = guest.get("status", "unknown")

            # Get config for tags and mount points
            config = self.get_guest_config(node_name, vmid, guest_type_raw)
            config_read = config is not None
            config = config or {}
            tags_data = self.parse_tags(config.get("tags", ""))

            # Detect mount points for containers only
            mount_point_info = {}
            if guest_type == "CT":
                mount_point_info = self.detect_mount_points(config)

            # Detect local/passthrough disks for both VMs and CTs
            passthrough_devices = self.detect_passthrough_devices(config)
            local_disk_info = self.pin_for_passthrough_devices(
                self.detect_local_disks(config), passthrough_devices, guest_type)

            # Get RRD data for I/O metrics - skip if guest is stopped and optimization enabled
            disk_read_bps = 0
            disk_write_bps = 0
            net_in_bps = 0
            net_out_bps = 0
            cpu_avg_hour = None
            guest_psi = {}

            if not (self.skip_stopped_rrd and guest_status != "running"):
                # Get RRD data for I/O metrics using configured timeframe
                rrd_data = self.get_guest_rrd_data(node_name, vmid, guest_type_raw, self.guest_rrd_timeframe)

                if rrd_data and len(rrd_data) > 0:
                    # Get the most recent data point with valid I/O data
                    for point in reversed(rrd_data):
                        if "diskread" in point and "diskwrite" in point and "netin" in point and "netout" in point:
                            disk_read_bps = point.get("diskread", 0) or 0
                            disk_write_bps = point.get("diskwrite", 0) or 0
                            net_in_bps = point.get("netin", 0) or 0
                            net_out_bps = point.get("netout", 0) or 0
                            break

                    # Pressure stall information over the last ~15 minutes (PVE 9+).
                    guest_psi = self._psi_metrics(rrd_data, (
                        ("io_pressure", "pressureiosome"),
                        ("io_pressure_full", "pressureiofull"),
                        ("cpu_pressure", "pressurecpusome"),
                        ("mem_pressure", "pressurememorysome"),
                    ), last=15)

                    # Phase 3a: Summarize guest RRD for behavioral profiling
                    guest_rrd_summary = self._summarize_guest_rrd(rrd_data)
                    if guest_rrd_summary.get("cpu"):
                        cpu_avg_hour = guest_rrd_summary["cpu"]["avg"]
                    if guest_rrd_summary:
                        try:
                            from proxbalance.guest_profiles import update_guest_profile
                            update_guest_profile(str(vmid), guest_rrd_summary, node_name)
                        except Exception as e:
                            print(f"Warning: Guest profile update failed for {vmid}: {e}", file=sys.stderr)

            # Check HA status
            ha_sid = f"{'vm' if guest_type == 'VM' else 'ct'}:{vmid}"
            ha_info = ha_managed.get(ha_sid, None)

            # Check backup status
            has_backup = str(vmid) not in not_backed_up_ids

            # Check pool membership
            pool_name = pool_membership.get(str(vmid), None)

            # Get guest agent info (VMs only, and only if running)
            agent_info = {}
            if guest_type == "VM" and guest_status == "running":
                agent_data = self.get_guest_agent_info(node_name, vmid)
                if agent_data:
                    agent_info = {
                        "version": agent_data.get("version", "unknown"),
                        "supported_commands": len(agent_data.get("supported_commands", []))
                    }

            guest_info = {
                "vmid": vmid,
                "name": guest.get("name") or config.get("name") or f"{guest_type}-{vmid}",
                "type": guest_type,
                "node": node_name,
                "status": guest.get("status", "unknown"),
                "cpu_current": guest.get("cpu", 0) * 100 if guest.get("cpu") else 0,
                # Average over the guest RRD window (an hour by default); steadier than
                # cpu_current for estimating what a move would relieve.
                **({"cpu_avg_hour": cpu_avg_hour} if cpu_avg_hour is not None else {}),
                "cpu_cores": config.get("cores") or config.get("cpus") or config.get("cpulimit") or guest.get("maxcpu", 0),
                "mem_used_gb": (guest.get("mem") or 0) / (1024**3),
                "mem_max_gb": (guest.get("maxmem") or 0) / (1024**3),
                "disk_gb": (guest.get("disk") or 0) / (1024**3),
                "disk_read_bps": disk_read_bps,
                "disk_write_bps": disk_write_bps,
                "net_in_bps": net_in_bps,
                "net_out_bps": net_out_bps,
                # PSI keys (io_pressure, ...) only when the RRD rows carry them.
                **guest_psi,
                "tags": tags_data,
                # io_exempt: discount this guest's node from iowait scoring. True when the
                # guest is tagged io_exempt, OR has raw-device passthrough disks (dedicated
                # storage whose iowait migration can't relieve — e.g. a NAS VM).
                "io_exempt": bool(tags_data.get("has_io_exempt") or local_disk_info.get("has_passthrough")),
                "io_exempt_reason": (
                    "tag" if tags_data.get("has_io_exempt")
                    else ("passthrough" if local_disk_info.get("has_passthrough") else None)
                ),
                "ha_managed": ha_info is not None,
                "ha_state": ha_info.get("state") if ha_info else None,
                "ha_group": ha_info.get("group") if ha_info else None,
                "has_backup": has_backup,
                # Newest vzdump results; absent when the task logs could not be
                # read, None when no backup of this guest was found in them.
                **({"backup": backup_runs.get(str(vmid))} if backup_runs is not None else {}),
                "pool": pool_name,
                "agent_running": len(agent_info) > 0,
                "agent_info": agent_info if agent_info else None,
                "mount_points": mount_point_info,
                "local_disks": local_disk_info,
                # Storage-backed volumes (storage id + provisioned size) for the
                # target storage projection.
                "disks": parse_guest_disks(config),
                # Name of the newest snapshot (Proxmox's "parent"), None without
                # one. Local LVM volumes with snapshots can't be moved (live_move).
                "snapshot": config.get("parent") or None,
                # Host hardware passed through (hostpci/usb/dev); ties the guest
                # to its node for the failure simulation.
                "passthrough_devices": passthrough_devices,
                # CPU type and, while running, the machine type the VM started
                # with: what a live migration needs from the target (live_move).
                **({"cpu_type": cpu_type(config) or None} if guest_type == "VM" else {}),
                **(self.get_vm_runtime(node_name, vmid)
                   if guest_type == "VM" and guest_status == "running" else {}),
            }
            
            if not config_read:
                self._apply_unread_config(guest_info)

            self.guests[str(vmid)] = guest_info
            if node_name in self.nodes:
                self.nodes[node_name]["guests"].append(vmid)

        guest_duration = time.time() - guest_start
        total_duration = time.time() - start_time

        self.perf_metrics["guest_processing_time"] = round(guest_duration, 2)
        self.perf_metrics["total_time"] = round(total_duration, 2)

        print(f"Guest processing completed in {guest_duration:.2f}s")
        print(f"Total collection time: {total_duration:.2f}s")

        # Store cluster-level data for summary
        self.cluster_health = cluster_health
        self.ha_status = ha_status

        return self.generate_summary()
    
    def generate_summary(self) -> Dict:
        """Generate cluster summary"""
        # Calculate committed memory per node from RUNNING guests. Stopped guests don't
        # consume physical RAM, so exclude them to avoid inflating the overcommit ratio.
        # A VM's allocation is committed (QEMU can touch all of it); a container's memory
        # setting is only a cgroup ceiling, so count what it actually uses. Summing CT
        # ceilings rated a node holding many small CTs at 2.5x overcommit while its RAM
        # was under half used.
        for node_name, node_data in self.nodes.items():
            committed_mem_gb = 0.0
            io_exempt_guests = []
            for vmid in node_data.get("guests", []):
                guest = self.guests.get(str(vmid), {})
                if guest.get("status") == "running":
                    if guest.get("type") == "CT":
                        committed_mem_gb += guest.get("mem_used_gb", 0)
                    else:
                        committed_mem_gb += guest.get("mem_max_gb", 0)
                    # A stopped guest generates no iowait, so only running io-exempt
                    # guests exempt the node.
                    if guest.get("io_exempt"):
                        io_exempt_guests.append({
                            "vmid": guest.get("vmid"),
                            "name": guest.get("name"),
                            "reason": guest.get("io_exempt_reason"),
                        })
            node_data["committed_mem_gb"] = round(committed_mem_gb, 2)
            total_mem_gb = node_data.get("total_mem_gb", 1)
            node_data["mem_overcommit_ratio"] = round(
                committed_mem_gb / total_mem_gb, 2
            ) if total_mem_gb > 0 else 0.0
            # Node-level iowait exemption: its host iowait is dominated by a guest on
            # dedicated/passthrough storage, so migration can't relieve it. Consumed by
            # scoring.py and recommendations.py to skip iowait penalties/triggers.
            node_data["iowait_exempt"] = bool(io_exempt_guests)
            node_data["iowait_exempt_guests"] = io_exempt_guests

        # Unmovable CPU per node (anchored_cpu, anchored_guests): load from running
        # ignored/passthrough-pinned guests. Stored here so the dashboard can show it;
        # the recommendation engine recomputes it from the same guests.
        try:
            from proxbalance.scoring import annotate_anchored_load
            annotate_anchored_load(self.nodes, self.guests)
        except Exception as e:
            print(f"Warning: anchored load annotation failed: {e}", file=sys.stderr)

        # Per-target HA rule verdicts on constrained guests, for the move preview.
        ha_rules = getattr(self, 'ha_rules', None)
        if ha_rules:
            try:
                from proxbalance.ha_rules import annotate_ha_placement
                annotate_ha_placement(self.guests, self.nodes, ha_rules)
            except Exception as e:
                print(f"Warning: HA placement annotation failed: {e}", file=sys.stderr)

        total_guests = len(self.guests)
        ignored = sum(1 for g in self.guests.values() if g["tags"]["has_ignore"])
        excluded = sum(1 for g in self.guests.values() if g["tags"]["exclude_groups"])
        ha_managed_count = sum(1 for g in self.guests.values() if g.get("ha_managed", False))
        backed_up_count = sum(1 for g in self.guests.values() if g.get("has_backup", False))
        backup_failed_count = sum(
            1 for g in self.guests.values()
            if (g.get("backup") or {}).get("last_attempt_ok") is False
        )

        summary = {
            "collected_at": datetime.utcnow().isoformat() + 'Z',
            "nodes": self.nodes,
            "guests": self.guests,
            "summary": {
                "total_nodes": len(self.nodes),
                "total_guests": total_guests,
                "vms": sum(1 for g in self.guests.values() if g["type"] == "VM"),
                "containers": sum(1 for g in self.guests.values() if g["type"] == "CT"),
                "ignored_guests": ignored,
                "excluded_guests": excluded,
                "ha_managed_guests": ha_managed_count,
                "backed_up_guests": backed_up_count,
                "backup_failed_guests": backup_failed_count
            },
            "cluster_health": getattr(self, 'cluster_health', {}),
            "ha_status": getattr(self, 'ha_status', {}),
            "pve_crs": getattr(self, 'crs_config', {}),
            # False when /pools could not be read; pool placement rules are then skipped.
            "pools_available": getattr(self, 'pools_available', None),
            "performance": getattr(self, 'perf_metrics', {}),
            # Failed Proxmox calls this run, each with its error kind
            # (network / connect_timeout / read_timeout / auth / application).
            "collection_errors": list(self.collection_errors),
        }
        # Only stored when it could be read; consumers treat a missing key as
        # "no HA rules known" and skip the checks.
        if ha_rules is not None:
            summary["ha_rules"] = ha_rules
        return summary


def _load_previous_node_statuses():
    """Load previous node statuses from cache for change detection."""
    try:
        if not os.path.exists(CACHE_FILE):
            return {}
        with open(CACHE_FILE, 'r') as f:
            old_data = json.load(f)
        return {
            name: node.get("status", "unknown")
            for name, node in old_data.get("nodes", {}).items()
        }
    except Exception:
        return {}


def _load_previous_guest_nodes():
    """{vmid: node} from the previous collection, to notice moves made outside ProxBalance."""
    try:
        with open(CACHE_FILE, 'r') as f:
            old_data = json.load(f)
        return {str(v): g.get("node") for v, g in (old_data.get("guests") or {}).items() if g.get("node")}
    except Exception:
        return {}


def _record_external_moves(old_nodes, new_data):
    """Record guests that changed node without a ProxBalance migration.

    Moves made by hand in Proxmox, by HA or by another tool were invisible to
    the cooldown and ping-pong checks, which only see ProxBalance's own
    moves. A row with initiated_by 'external' fixes that. Skipped while an
    automation run is in progress (its own record may not be written yet).
    """
    if not old_nodes:
        return 0
    try:
        from proxbalance import migration_db
        if migration_db.get_automation_state('in_progress', False):
            return 0
        recent = migration_db.get_recent_migrations(days=1, limit=500)
        cutoff = datetime.now(timezone.utc) - timedelta(hours=2)
        recently_moved = set()
        for m in recent:
            try:
                ts = datetime.fromisoformat(str(m.get('timestamp', '')).replace('Z', '+00:00'))
                if ts.tzinfo is None:
                    ts = ts.replace(tzinfo=timezone.utc)
            except ValueError:
                continue
            if ts >= cutoff:
                recently_moved.add(str(m.get('vmid')))
        count = 0
        for vmid, guest in (new_data.get("guests") or {}).items():
            before, after = old_nodes.get(str(vmid)), guest.get("node")
            if not before or not after or before == after or str(vmid) in recently_moved:
                continue
            migration_db.record_migration({
                "migration_id": f"external-{vmid}-{int(time.time())}",
                "vmid": int(vmid) if str(vmid).isdigit() else vmid,
                "guest_name": guest.get("name"),
                "guest_type": guest.get("type"),
                "source_node": before,
                "target_node": after,
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "status": "completed",
                "reason": "Moved outside ProxBalance",
                "dry_run": False,
                "trigger": "external",
                "initiated_by": "external",
            })
            count += 1
        return count
    except Exception as e:
        print(f"Warning: could not record external moves: {e}", file=sys.stderr)
        return 0


def _check_node_status_changes(config, old_statuses, new_data):
    """Detect node status changes and send notifications.

    An offline node is a condition alert (fingerprint ``node_status:<node>``):
    one notification per outage, silences apply. Coming back online resolves
    it at once and sends "Node Back Online" unless silenced.
    """
    try:
        from notifications import notify_condition, send_notification
        new_nodes = new_data.get("nodes", {})
        for name, node in new_nodes.items():
            new_status = node.get("status", "unknown")
            old_status = old_statuses.get(name)
            if old_status is None:
                # New node discovered — no notification needed
                continue
            if old_status != new_status:
                if new_status != "online":
                    notify_condition(config, "node_status", name, True, {
                        "node": name,
                        "status": "offline",
                        "previous_status": old_status,
                    }, label=f"{name} offline")
                elif old_status != "online":
                    online = {"node": name, "status": "online", "previous_status": old_status}
                    t = notify_condition(config, "node_status", name, False, {}, resolve_after=1,
                                         resolved_event="node_status", resolved_data=online)
                    if t.get("action") is None:
                        # Outage started before alert state existed: send as before.
                        send_notification(config, "node_status", online)
    except Exception as e:
        print(f"Warning: Failed to check node status changes: {e}", file=sys.stderr)


def _check_resource_thresholds(config, new_data):
    """Observe node CPU/memory against the safety limits and notify once.

    Each node + resource is a threshold alert (``resource_threshold:<node>/cpu``)
    with hysteresis: see notifications.notify_threshold().
    """
    try:
        from notifications import notify_threshold
        safety = config.get("automated_migrations", {}).get("safety_checks", {})
        cpu_threshold = safety.get("max_node_cpu_percent", 85)
        mem_threshold = safety.get("max_node_memory_percent", 90)

        for name, node in new_data.get("nodes", {}).items():
            if node.get("status", "online") != "online":
                continue  # no reading; the node_status alert covers it
            cpu_pct = node.get("cpu_percent", 0)
            mem_pct = node.get("mem_percent", 0)
            # Use metrics values if top-level not available
            if not cpu_pct and "metrics" in node:
                cpu_pct = node["metrics"].get("current_cpu", 0)
            if not mem_pct and "metrics" in node:
                mem_pct = node["metrics"].get("current_mem", 0)

            for resource, key, value, limit in (("CPU", "cpu", cpu_pct, cpu_threshold),
                                                ("Memory", "memory", mem_pct, mem_threshold)):
                notify_threshold(config, "resource_threshold", f"{name}/{key}", value or 0, limit, {
                    "node": name,
                    "resource": resource,
                    "value": value or 0,
                    "threshold": limit,
                }, label=f"{name} {resource} {float(value or 0):.1f}%")
    except Exception as e:
        print(f"Warning: Failed to check resource thresholds: {e}", file=sys.stderr)


def collect_data():
    """Collect cluster data and save to cache"""
    try:
        print(f"[{datetime.utcnow()}] Starting cluster data collection...")
        config = load_config()

        print(f"[{datetime.utcnow()}] Using Proxmox host: {config['proxmox_host']}")
        print(f"[{datetime.utcnow()}] Authentication method: {config.get('proxmox_auth_method', 'api_token')}")

        # Capture previous node statuses before collecting new data
        old_statuses = _load_previous_node_statuses()
        old_guest_nodes = _load_previous_guest_nodes()

        collector = ProxmoxAPICollector(config)
        data = collector.analyze_cluster()

        # Preserve first_collected_at from existing cache
        try:
            if os.path.exists(CACHE_FILE):
                with open(CACHE_FILE, 'r') as f:
                    existing = json.load(f)
                if existing.get('first_collected_at'):
                    data['first_collected_at'] = existing['first_collected_at']
        except Exception:
            pass
        if 'first_collected_at' not in data:
            data['first_collected_at'] = data['collected_at']

        # Write to cache file atomically
        temp_file = CACHE_FILE + '.tmp'
        with open(temp_file, 'w') as f:
            json.dump(data, f, indent=2)

        # Atomic rename
        os.rename(temp_file, CACHE_FILE)

        print(f"[{datetime.utcnow()}] Data collection complete. Cache updated.")
        print(f"[{datetime.utcnow()}] Collected data for {data['summary']['total_nodes']} nodes and {data['summary']['total_guests']} guests")

        # --- Persistent Metrics Store (trend-based migration data) ---
        try:
            from proxbalance.metrics_store import append_node_sample, append_guest_sample, compress_old_samples

            for node_name, node_data in data.get("nodes", {}).items():
                if node_data.get("status") != "online":
                    continue
                metrics = node_data.get("metrics", {})
                storage_list = node_data.get("storage", [])
                avg_storage = 0.0
                if storage_list:
                    usage_vals = [s.get("usage_pct", 0) for s in storage_list if s.get("usage_pct") is not None]
                    avg_storage = sum(usage_vals) / len(usage_vals) if usage_vals else 0.0

                append_node_sample(node_name, {
                    "cpu": metrics.get("current_cpu", node_data.get("cpu_percent", 0)),
                    "memory": metrics.get("current_mem", node_data.get("mem_percent", 0)),
                    "iowait": metrics.get("current_iowait", 0),
                    "io_pressure": metrics.get("current_io_pressure"),
                    "load_avg": metrics.get("avg_load", 0),
                    "guest_count": len(node_data.get("guests", [])),
                    "storage_usage_pct": round(avg_storage, 2),
                })

            for vmid_str, guest_data in data.get("guests", {}).items():
                if guest_data.get("status") != "running":
                    continue
                append_guest_sample(vmid_str, {
                    "cpu": guest_data.get("cpu_current", 0),
                    "memory": round(guest_data.get("mem_used_gb", 0) / max(guest_data.get("mem_max_gb", 1), 0.01) * 100, 2),
                    "disk_read_bps": guest_data.get("disk_read_bps", 0),
                    "disk_write_bps": guest_data.get("disk_write_bps", 0),
                    "net_in_bps": guest_data.get("net_in_bps", 0),
                    "net_out_bps": guest_data.get("net_out_bps", 0),
                    "io_pressure": guest_data.get("io_pressure"),
                    "node": guest_data.get("node", ""),
                })

            comp_summary = compress_old_samples()
            if comp_summary.get("nodes_compressed", 0) > 0 or comp_summary.get("guests_compressed", 0) > 0:
                print(f"[{datetime.utcnow()}] Metrics store compressed: {comp_summary}")
            # Profiles of deleted guests otherwise linger in Insights forever.
            from proxbalance.guest_profiles import prune_guest_profiles
            if not data.get("collection_errors"):
                prune_guest_profiles(data.get("guests", {}).keys())
        except Exception as e:
            print(f"Warning: Failed to update metrics store: {e}", file=sys.stderr)

        _record_external_moves(old_guest_nodes, data)

        # --- Notifications ---
        # Node status changes
        _check_node_status_changes(config, old_statuses, data)

        # Resource threshold breaches
        _check_resource_thresholds(config, data)

        # A successful collection counts towards resolving a failing-collector alert.
        try:
            from notifications import notify_condition
            notify_condition(config, "collector_failure", "collector", False, {})
        except Exception:
            pass

        # Problems that need the owner (failed disk, host load, failed backup or
        # move): the same rules as GET /api/attention, sent once each.
        try:
            from proxbalance.attention import attention_items, notify_attention
            notify_attention(config, attention_items(data, config))
        except Exception as e:
            print(f"Warning: attention alerts failed: {e}", file=sys.stderr)

        # Collector success notification (off by default — on_collector_status is False)
        try:
            from notifications import send_notification
            perf = data.get("performance", {})
            send_notification(config, "collector_status", {
                "status": "success",
                "node_count": data["summary"]["total_nodes"],
                "guest_count": data["summary"]["total_guests"],
                "duration": perf.get("total_time", 0),
            })
        except Exception:
            pass

        return True

    except (FileNotFoundError, ValueError) as e:
        print(f"\n{'='*70}", file=sys.stderr)
        print(f"CONFIGURATION ERROR", file=sys.stderr)
        print(f"{'='*70}", file=sys.stderr)
        print(f"\n{str(e)}\n", file=sys.stderr)

        # Send collector failure notification
        try:
            _cfg = load_config() if 'config' not in dir() else config
            from notifications import notify_condition
            notify_condition(_cfg, "collector_failure", "collector", True, {
                "status": "failure",
                "error": str(e),
            }, label="Data collection failing")
        except Exception:
            pass

        return False

    except Exception as e:
        print(f"\n{'='*70}", file=sys.stderr)
        print(f"RUNTIME ERROR", file=sys.stderr)
        print(f"{'='*70}", file=sys.stderr)
        print(f"\n{str(e)}\n", file=sys.stderr)
        import traceback
        traceback.print_exc()
        print(f"\n{'='*70}\n", file=sys.stderr)

        # Send collector failure notification
        try:
            _cfg = load_config() if 'config' not in dir() else config
            from notifications import notify_condition
            notify_condition(_cfg, "collector_failure", "collector", True, {
                "status": "failure",
                "error": str(e),
            }, label="Data collection failing")
        except Exception:
            pass

        return False


if __name__ == '__main__':
    from proxbalance.db import init_db
    init_db()
    success = collect_data()
    sys.exit(0 if success else 1)

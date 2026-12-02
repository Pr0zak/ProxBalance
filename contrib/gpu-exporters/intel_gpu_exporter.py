#!/usr/bin/env python3
"""Prometheus exporter for Intel iGPU load, built on ``intel_gpu_top -J``.

Runs one long-lived ``intel_gpu_top`` process, keeps the latest sample and
serves it on ``/metrics``. Standard library only, so it runs on a Proxmox
node with the system Python and no venv.

ProxBalance reads these series through Prometheus to draw the GPU line on
its node charts (see ``proxbalance/gpu_metrics.py``).

RC6 residency is not exported: intel-gpu-tools 2.0 on the 7.0 kernel reports
0 % even while sysfs shows the GPU fully in RC6, so the value would mislead.

Metrics:
    intel_gpu_engine_busy_ratio{engine}   engine busy, 0..1
    intel_gpu_frequency_mhz{kind}         requested / actual clock
    intel_gpu_power_watts{domain}         gpu / package power
    intel_gpu_sample_age_seconds          seconds since the last sample
    intel_gpu_up                          1 while samples are fresh
    intel_gpu_info{name,pci_id}           always 1, carries the GPU name
"""

import argparse
import json
import re
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

STALE_AFTER = 30.0

_lock = threading.Lock()
_latest = {"sample": None, "at": 0.0}


def gpu_identity():
    """Return ``(name, pci_id)`` for the first Intel display controller."""
    try:
        out = subprocess.run(["lspci", "-nn"], capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return "Intel GPU", ""
    for line in out.splitlines():
        if re.search(r"VGA|Display|3D", line) and "Intel" in line:
            # e.g. "Intel Corporation Alder Lake-N [UHD Graphics] [8086:46d1]"
            m = re.search(r"Intel Corporation (.+?) \[(8086:[0-9a-f]{4})\]", line)
            if m:
                return m.group(1).replace("[", "").replace("]", "").strip(), m.group(2)
    return "Intel GPU", ""


def read_samples(period_ms):
    """Run intel_gpu_top forever, restarting it if it exits."""
    decoder = json.JSONDecoder()
    while True:
        try:
            proc = subprocess.Popen(
                ["intel_gpu_top", "-J", "-s", str(period_ms), "-o", "-"],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1,
            )
            buf = ""
            for chunk in iter(proc.stdout.readline, ""):
                buf += chunk
                while True:
                    # The output is one JSON array written incrementally:
                    # "[", then objects separated by ",". Skip the separators.
                    stripped = buf.lstrip("[, \n\t\r")
                    if not stripped:
                        buf = ""
                        break
                    try:
                        obj, end = decoder.raw_decode(stripped)
                    except json.JSONDecodeError:
                        buf = stripped
                        break
                    buf = stripped[end:]
                    # The first sample covers only the time since start-up and
                    # is often a few milliseconds long; skip very short ones.
                    if obj.get("period", {}).get("duration", 0) >= period_ms * 0.5:
                        with _lock:
                            _latest["sample"] = obj
                            _latest["at"] = time.time()
            proc.wait()
        except OSError:
            pass
        time.sleep(5)


def _esc(value):
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")


def render(name, pci_id):
    with _lock:
        sample, at = _latest["sample"], _latest["at"]
    age = time.time() - at if at else None
    lines = [
        "# HELP intel_gpu_info Intel GPU identity.",
        "# TYPE intel_gpu_info gauge",
        f'intel_gpu_info{{name="{_esc(name)}",pci_id="{_esc(pci_id)}"}} 1',
        "# HELP intel_gpu_up 1 while intel_gpu_top samples are fresh.",
        "# TYPE intel_gpu_up gauge",
        f"intel_gpu_up {1 if age is not None and age < STALE_AFTER else 0}",
    ]
    if sample is None or age is None or age >= STALE_AFTER:
        return "\n".join(lines) + "\n"
    lines += [
        "# HELP intel_gpu_sample_age_seconds Seconds since the last intel_gpu_top sample.",
        "# TYPE intel_gpu_sample_age_seconds gauge",
        f"intel_gpu_sample_age_seconds {age:.3f}",
        "# HELP intel_gpu_engine_busy_ratio Engine busy share over the sample period (0..1).",
        "# TYPE intel_gpu_engine_busy_ratio gauge",
    ]
    for engine, vals in sorted(sample.get("engines", {}).items()):
        busy = vals.get("busy")
        if isinstance(busy, (int, float)):
            # Strip the instance suffix ("Render/3D/0") so classes stay stable.
            label = re.sub(r"/\d+$", "", engine)
            lines.append(f'intel_gpu_engine_busy_ratio{{engine="{_esc(label)}"}} {busy / 100:.6f}')
    freq = sample.get("frequency", {})
    lines += ["# HELP intel_gpu_frequency_mhz GPU clock.", "# TYPE intel_gpu_frequency_mhz gauge"]
    for kind in ("requested", "actual"):
        if isinstance(freq.get(kind), (int, float)):
            lines.append(f'intel_gpu_frequency_mhz{{kind="{kind}"}} {freq[kind]:.3f}')
    power = sample.get("power", {})
    lines += ["# HELP intel_gpu_power_watts Power draw.", "# TYPE intel_gpu_power_watts gauge"]
    for domain, value in power.items():
        if domain != "unit" and isinstance(value, (int, float)):
            lines.append(f'intel_gpu_power_watts{{domain="{_esc(domain.lower())}"}} {value:.3f}')
    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--listen", default="0.0.0.0:9836", help="host:port to serve /metrics on")
    ap.add_argument("--period-ms", type=int, default=5000, help="intel_gpu_top sample period")
    args = ap.parse_args()
    host, port = args.listen.rsplit(":", 1)
    name, pci_id = gpu_identity()

    threading.Thread(target=read_samples, args=(args.period_ms,), daemon=True).start()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path.split("?")[0] != "/metrics":
                self.send_error(404)
                return
            body = render(name, pci_id).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    ThreadingHTTPServer((host, int(port)), Handler).serve_forever()


if __name__ == "__main__":
    main()

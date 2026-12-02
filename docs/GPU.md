# GPU Usage on Node Charts

ProxBalance can draw a GPU line on each node chart. The Proxmox API and its RRD history have no GPU figures, so the data comes from GPU exporters on the nodes, scraped by a Prometheus server that ProxBalance queries.

GPU data is display only. Scoring, recommendations and automated migrations do not read it. A guest that uses a GPU is tied to its node's hardware, so moving it would not move the GPU load.

## How it works

1. An exporter on each node with a GPU publishes its load on an HTTP `/metrics` page.
2. Prometheus scrapes each exporter and adds a `node` label holding the Proxmox node name.
3. On every collection run the collector asks Prometheus for GPU load at the same timestamps as the node's RRD points, and averages each value over the RRD step, as the CPU line is averaged. It also reads the current figures: GPU name, load, video memory, temperature and power.
4. On the Charts tab, nodes that have data get a GPU line. In the **Per node** view it is a dashed purple line with no fill, to set it apart from the three scored metrics, and the chart legend gets a GPU chip. Expanding a node's chart shows the GPU name, memory, temperature and power under the chips. In the **One chart** view, GPU is a fourth metric next to CPU, Memory and IO wait; it draws only the nodes that have a GPU and lists the same figures under the chart.

A time without a sample shows as a gap in the line, never as 0. A node without an exporter shows no GPU line or chip at all. When something is missing, a line of text under the chips says what: no reading in the last 5 minutes, no history in the selected period, or an exporter that has stopped reporting (the line then shows its earlier readings). If Prometheus did not answer at the last collection, the Charts tab says so above the charts.

GPU load is the busiest engine. NVIDIA cards report one figure. Intel iGPUs report one per engine (Render/3D, Video, VideoEnhance, Blitter), and the highest of them is used.

History is limited by Prometheus retention (30 days by default). On the 90-day, 180-day and one-year charts, the GPU line covers only the period Prometheus still holds.

## Exporters

### NVIDIA

Use [nvidia_gpu_exporter](https://github.com/utkuozdemir/nvidia_gpu_exporter), which reads `nvidia-smi`. A unit file is in `contrib/gpu-exporters/nvidia_gpu_exporter.service` (port `9835`, runs as an unprivileged dynamic user).

```bash
# On the node, after downloading a release and checking it against checksums.txt
install -m 0755 nvidia_gpu_exporter /usr/local/bin/
install -m 0644 nvidia_gpu_exporter.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now nvidia_gpu_exporter
curl -s localhost:9835/metrics | grep nvidia_smi_utilization_gpu_ratio
```

### Intel iGPU

`contrib/gpu-exporters/intel_gpu_exporter.py` wraps `intel_gpu_top -J` (package `intel-gpu-tools`). It uses only the Python standard library and listens on port `9836`. The unit file runs it as a dynamic user with only `CAP_PERFMON`, which `intel_gpu_top` needs to read the i915 performance counters.

```bash
apt install intel-gpu-tools
install -m 0755 intel_gpu_exporter.py /usr/local/bin/
install -m 0644 intel_gpu_exporter.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now intel_gpu_exporter
curl -s localhost:9836/metrics | grep intel_gpu_engine_busy_ratio
```

RC6 (idle state) residency is not exported: `intel-gpu-tools` 2.0 on the 7.0 kernel reports 0 % even while the GPU is fully idle.

## Prometheus scrape config

Each target needs a `node` label equal to the Proxmox node name:

```yaml
scrape_configs:
  - job_name: gpu_nvidia
    static_configs:
    - targets: ["192.168.1.13:9835"]
      labels:
        node: pve2
  - job_name: gpu_intel
    static_configs:
    - targets: ["192.168.1.3:9836"]
      labels:
        node: pve1
```

## ProxBalance setting

Settings → Data Collection → **GPU charts** → **Prometheus URL**, for example `http://192.168.1.50:9090`. **Test** lists the nodes that report a GPU, without saving, and flags a `node` label that matches no node in the cluster. Save, then use **Collect now**: the GPU line appears after that collection. Leave the field empty to turn the feature off.

In `config.json`:

```json
"prometheus": {
  "url": "http://192.168.1.50:9090",
  "timeout_seconds": 5
}
```

If Prometheus cannot be reached, the collection run carries on without GPU data and records a `GPU metrics (Prometheus)` entry in its collection errors.

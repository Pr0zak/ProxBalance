/**
 * Shared series helpers for the node resource charts: the per-node chart
 * (NodeChart) and the all-nodes comparison chart (NodeCompareChart).
 */

/**
 * Period choices for the Charts tab. Each entry carries both the
 * Cluster Health fetch settings (score-history bucket minutes + row limit) and
 * the node-chart RRD mapping (source timeframe + sample window).
 *
 * Proxmox RRD sources as collected: hour = 60 x 1 min, day = 1440 x 1 min,
 * week = 336 x 30 min, month = 1440 x 30 min, year = ~1440 x 6 h.
 */
export const CHART_PERIODS = [
  { id: '1h',   label: '1h',  ms: 3600 * 1000,            bucket: 0,    limit: 300, rrd: 'hour',  sample: 1 },
  { id: '6h',   label: '6h',  ms: 6 * 3600 * 1000,        bucket: 0,    limit: 300, rrd: 'day',   sample: 2 },
  { id: '1d',   label: '1d',  ms: 24 * 3600 * 1000,       bucket: 0,    limit: 300, rrd: 'day',   sample: 8 },
  { id: '7d',   label: '7d',  ms: 7 * 86400 * 1000,       bucket: 30,   limit: 400, rrd: 'week',  sample: 2 },
  { id: '30d',  label: '30d', ms: 30 * 86400 * 1000,      bucket: 60,   limit: 800, rrd: 'month', sample: 8 },
  { id: '90d',  label: '90d', ms: 90 * 86400 * 1000,      bucket: 360,  limit: 400, rrd: 'year',  sample: 2 },
  { id: '180d', label: '180d', ms: 180 * 86400 * 1000,    bucket: 720,  limit: 400, rrd: 'year',  sample: 4 },
  { id: '1yr',  label: '1yr', ms: 365 * 86400 * 1000,     bucket: 1440, limit: 400, rrd: 'year',  sample: 8 },
];
const DEFAULT_PERIOD = '1d';
// Older per-node select ids map onto the shared list.
const LEGACY_PERIOD = { '12h': '1d', '24h': '1d', '1y': '1yr' };
export const periodConfig = (id) =>
  CHART_PERIODS.find(p => p.id === id) || CHART_PERIODS.find(p => p.id === LEGACY_PERIOD[id]) || CHART_PERIODS.find(p => p.id === DEFAULT_PERIOD);

// Period state, one per scope: 'health' (Cluster Health Over Time) and 'nodes'
// (the per-node and compare-by-metric resource charts). Module-level so every
// chart in a scope follows its control without threading props through the tab
// wrapper. Each scope falls back to the old shared 'chartsPeriod' key once.
const PERIOD_KEYS = { health: 'clusterHealthChartPeriod', nodes: 'nodeChartsPeriod' };
const periodState = {};
const scopeState = (scope) => {
  if (!periodState[scope]) {
    let id = DEFAULT_PERIOD;
    try {
      const saved = localStorage.getItem(PERIOD_KEYS[scope]) || localStorage.getItem('chartsPeriod');
      if (saved) id = periodConfig(saved).id;
    } catch {}
    periodState[scope] = { current: id, listeners: new Set() };
  }
  return periodState[scope];
};

/** [period, setPeriod] for one chart scope ('health' or 'nodes'). */
export function useChartPeriod(scope) {
  const state = scopeState(scope);
  const [period, setLocal] = React.useState(state.current);
  React.useEffect(() => {
    state.listeners.add(setLocal);
    setLocal(state.current);
    return () => { state.listeners.delete(setLocal); };
  }, [scope]);
  const setPeriod = React.useCallback((id) => {
    state.current = periodConfig(id).id;
    try { localStorage.setItem(PERIOD_KEYS[scope], state.current); } catch {}
    state.listeners.forEach(fn => fn(state.current));
  }, [scope]);
  return [period, setPeriod];
}

// Distinct per-node colors, shared with the Cluster Health chart so a node keeps
// the same color in every view (cycled if there are more nodes than colors).
// No red, green or amber: those mean bad / fine / warning elsewhere, and a node
// drawn red looked "over its limit" when it was idle.
export const NODE_COLORS = ['#3b82f6', '#a855f7', '#06b6d4', '#ec4899', '#78716c', '#0d9488', '#6366f1', '#d946ef'];

// Resource series drawn on each per-node chart. `color` is the line color and is
// reused by the metric chips that double as the legend.
export const RESOURCE_METRICS = [
  { key: 'cpu',    label: 'CPU',    long: 'CPU',    color: '#3b82f6', current: (n) => n.cpu_percent || 0 },
  { key: 'mem',    label: 'Mem',    long: 'Memory', color: '#10b981', current: (n) => n.mem_percent || 0 },
  { key: 'iowait', label: 'IOWait', long: 'IOWait', color: '#f59e0b', current: (n) => n.metrics?.current_iowait || 0 },
];

// GPU busy % (the busiest engine), read from Prometheus by the collector
// (proxbalance/gpu_metrics.py). Only nodes with a GPU exporter have it, so it
// is drawn only on charts whose series carry a GPU value. Display only:
// `secondary` draws it as a dashed line with no fill, so it reads as lighter
// than the three scored metrics and differs from the CPU line by more than hue.
export const GPU_DASH = [5, 4];
export const GPU_METRIC = { key: 'gpu', label: 'GPU', long: 'GPU', color: '#a855f7', secondary: true, current: (n) => n.gpu?.util_percent };

/** The metrics a node chart draws: the resource metrics, plus GPU when the series has any. */
export const chartMetrics = (pts) =>
  (pts || []).some(p => typeof p.gpu?.avg === 'number') ? [...RESOURCE_METRICS, GPU_METRIC] : RESOURCE_METRICS;

/**
 * GPU on one node card for the selected period, so the legend chip and the
 * chart line follow one rule. Returns null when the node has neither a GPU
 * reading nor a GPU line in this period, otherwise
 * { value, hasLine, note } where `value` is the current busy % (undefined when
 * there is none) and `note` says, in words for the user, what is missing.
 */
export function gpuState(node, chartPeriod) {
  const series = buildNodeSeries(node?.trend_data, chartPeriod);
  const hasLine = !!series && series.pts.some(p => typeof p.gpu?.avg === 'number');
  if (!node?.gpu && !hasLine) return null;
  const value = typeof node?.gpu?.util_percent === 'number' ? node.gpu.util_percent : undefined;
  let note = null;
  if (!node?.gpu) note = 'The GPU exporter is not reporting; the line shows earlier readings';
  else if (value === undefined) note = 'No GPU reading in the last 5 minutes';
  else if (!hasLine) note = 'No GPU history in this period yet';
  return { value, hasLine, note };
}

/** What the exporter reports about a GPU, as short strings: name, memory, temperature, power. */
export function gpuFacts(gpu) {
  if (!gpu) return [];
  const gib = (b) => (b / 1024 ** 3).toFixed(1);
  return [
    gpu.name,
    typeof gpu.mem_used_bytes === 'number' && typeof gpu.mem_total_bytes === 'number'
      ? `VRAM ${gib(gpu.mem_used_bytes)} / ${gib(gpu.mem_total_bytes)} GiB` : null,
    typeof gpu.temperature_c === 'number' ? `${Math.round(gpu.temperature_c)} °C` : null,
    typeof gpu.power_w === 'number' ? `${gpu.power_w.toFixed(1)} W` : null,
  ].filter(Boolean);
}

/** gpuFacts as one line of text; each fact keeps its own words together when the line wraps. */
export const gpuFactsText = (gpu) => gpuFacts(gpu).map(f => f.replace(/ /g, '\u00a0')).join(' · ');

export const withAlpha = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};

export const hasTrendData = (node) =>
  !!node?.trend_data && typeof node.trend_data === 'object' && Object.keys(node.trend_data).length > 0;

// Missing samples stay missing: an all-empty window yields nulls (a gap in the
// line), never zeros.
const aggWindow = (pts, key) => {
  const vals = pts.map(p => p[key]).filter(v => typeof v === 'number' && isFinite(v));
  if (!vals.length) return { avg: null, min: null, max: null };
  return { avg: vals.reduce((a, b) => a + b, 0) / vals.length, min: Math.min(...vals), max: Math.max(...vals) };
};

/** One decimal, or null for a missing value. */
export const r1 = (v) => (typeof v === 'number' ? +v.toFixed(1) : null);

/**
 * Window-aggregate a node's RRD trend data for the selected period.
 *
 * Returns null when there is nothing to plot, otherwise
 * { pts: [{ time, cpu, mem, iowait, gpu }], step, latestTime, periodSeconds, multiDay }
 * where each metric is { avg, min, max } over its sample window (gpu is all
 * nulls on a node without GPU data).
 */
export function buildNodeSeries(trendData, chartPeriod) {
  if (!trendData || typeof trendData !== 'object') return null;
  const cfg = periodConfig(chartPeriod);
  const periodSeconds = cfg.ms / 1000;
  let raw = trendData[cfg.rrd] || [];
  if (raw.length === 0) raw = trendData.day || [];
  if (raw.length === 0) return null;

  const latestTime = raw.reduce((m, p) => Math.max(m, p.time), 0);
  const filtered = raw.filter(p => (latestTime - p.time) <= periodSeconds);
  if (filtered.length === 0) return null;

  const step = Math.max(1, cfg.sample || 1);
  const pts = [];
  const point = (win) => ({
    time: win[0].time, cpu: aggWindow(win, 'cpu'), mem: aggWindow(win, 'mem'),
    iowait: aggWindow(win, 'iowait'), gpu: aggWindow(win, 'gpu'),
  });
  for (let i = 0; i < filtered.length; i += step) {
    pts.push(point(filtered.slice(i, Math.min(filtered.length, i + step))));
  }
  const last = filtered[filtered.length - 1];
  if (pts[pts.length - 1].time !== last.time) pts.push(point([last]));
  return { pts, step, latestTime, periodSeconds, multiDay: cfg.ms > 2 * 86400 * 1000 };
}

export const timeLabel = (unixSeconds, multiDay) => {
  const d = new Date(unixSeconds * 1000);
  return multiDay ? d.toLocaleDateString([], { month: 'short', day: 'numeric' })
                  : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

/** Index of the entry in a sorted `times` array closest to `t`. */
export const nearestIndex = (times, t) => {
  let bi = 0, bd = Infinity;
  for (let k = 0; k < times.length; k++) {
    const d = Math.abs(times[k] - t);
    if (d < bd) { bd = d; bi = k; }
  }
  return bi;
};

/** Status color (r,g,b) for a migration marker line. */
export const migrationRgb = (status) => {
  const s = (status || '').toLowerCase();
  if (s === 'completed' || s === 'success') return '34,197,94';
  if (s === 'failed' || s === 'error' || s === 'cancelled') return '239,68,68';
  return '234,179,8';
};

/**
 * Migration marker annotations (vertical dashed lines) for the rendered window.
 * `involves(mig)` filters which migrations belong on this chart.
 */
export function migrationAnnotations(migrationHistory, times, latestTime, periodSeconds, involves) {
  const out = {};
  (migrationHistory || []).forEach((mig, i) => {
    if (involves && !involves(mig)) return;
    const t = new Date(mig.timestamp).getTime() / 1000;
    if (isNaN(t) || t < (latestTime - periodSeconds) || t > latestTime) return;
    out[`mig_${i}`] = {
      type: 'line', scaleID: 'x', value: nearestIndex(times, t),
      borderColor: `rgba(${migrationRgb(mig.status)},0.6)`, borderWidth: 1, borderDash: [3, 2],
    };
  });
  return out;
}

/**
 * Right-hand y axis whose only ticks are the threshold values, so threshold
 * labels sit in the axis gutter instead of on top of the plotted lines.
 * `lines` is [{ value, color, label }]; returns null when there is nothing to show.
 */
export function thresholdAxis(lines, yMax, fontSize = 9) {
  const shown = lines.filter(l => typeof l.value === 'number' && l.value >= 0 && l.value <= yMax);
  if (!shown.length) return null;
  // Limits with the same value share one label ("CPU/Mem 80") in a neutral colour,
  // so one doesn't silently hide the other.
  const byValue = new Map();
  shown.forEach(l => {
    const prev = byValue.get(l.value);
    if (!prev) { byValue.set(l.value, l); return; }
    const name = (x) => String(x.label).replace(/\s*[\d.]+%?$/, '');
    byValue.set(l.value, { ...l, color: '#9ca3af', label: `${name(prev)}/${name(l)} ${l.value}` });
  });
  return {
    position: 'right', min: 0, max: yMax,
    grid: { display: false, drawTicks: false },
    border: { display: false },
    afterBuildTicks: (axis) => { axis.ticks = [...byValue.keys()].sort((a, b) => a - b).map(value => ({ value })); },
    ticks: {
      autoSkip: false, padding: 3,
      font: { size: fontSize, weight: '600' },
      color: (ctx) => byValue.get(ctx.tick?.value)?.color || '#9ca3af',
      callback: (v) => byValue.get(v)?.label ?? '',
    },
  };
}

/** Theme colors shared by the Chart.js charts on the Charts tab. */
export const chartTheme = (isDark) => ({
  grid: isDark ? '#374151' : '#e5e7eb',
  tick: isDark ? '#9ca3af' : '#6b7280',
  tooltip: {
    backgroundColor: isDark ? '#1f2937' : '#fff', titleColor: isDark ? '#f3f4f6' : '#111827', bodyColor: isDark ? '#d1d5db' : '#374151',
    borderColor: isDark ? '#374151' : '#e5e7eb', borderWidth: 1,
  },
  crosshair: isDark ? 'rgba(255,255,255,0.45)' : 'rgba(0,0,0,0.4)',
});

/** Tracks the `dark` class on <html> so charts can restyle on theme change. */
export function useIsDark() {
  const [isDark, setIsDark] = React.useState(() => document.documentElement.classList.contains('dark'));
  React.useEffect(() => {
    const observer = new MutationObserver(() => setIsDark(document.documentElement.classList.contains('dark')));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return isDark;
}

/**
 * Synced crosshair: draw/update a vertical line at the time hovered on any
 * sibling chart, without rebuilding the chart.
 */
export function useCrosshair(chartRef, timesRef, hoverTime, isDark) {
  React.useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !chart.options?.plugins?.annotation) return;
    const anns = chart.options.plugins.annotation.annotations;
    if (hoverTime == null) {
      if (anns.crosshair) { delete anns.crosshair; chart.update('none'); }
      return;
    }
    anns.crosshair = { type: 'line', scaleID: 'x', value: nearestIndex(timesRef.current, hoverTime), borderColor: chartTheme(isDark).crosshair, borderWidth: 1 };
    chart.update('none');
  }, [hoverTime, isDark]);
}

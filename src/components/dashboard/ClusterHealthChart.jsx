import { GLASS_CARD, INNER_CARD, BTN_ICON, ICON, TAP_TARGET } from '../../utils/designTokens.js';
import { X, ChevronLeft, ChevronRight, Info } from '../Icons.jsx';
import { usePhoneOptions, PhoneOptionsButton, PhoneOptionsPanel } from './PhoneOptions.jsx';
import { NODE_COLORS, CHART_PERIODS, periodConfig, useChartPeriod } from './nodeSeries.js';

const { useState, useEffect, useRef } = React;

// Same period list as the node charts, but this card has its own selection.
// Each period declares its backend bucket size (minutes): 0 = raw rows.
const PERIODS = CHART_PERIODS;

const VIEW_MODES = [
  { id: 'cluster', label: 'Cluster' },
  { id: 'stacked', label: 'Stacked' },
  { id: 'lines',   label: 'Per-node' },
];
const SMOOTHING = [
  { id: 'off',   label: 'Off',    window: 1 },
  { id: 'light', label: 'Light',  window: 3 },
  { id: 'med',   label: 'Medium', window: 7 },
  { id: 'heavy', label: 'Heavy',  window: 15 },
];
const DETAIL = [
  { id: 'full', label: 'Full', max: 100000 },
  { id: 'high', label: 'High', max: 200 },
  { id: 'med',  label: 'Med',  max: 100 },
  { id: 'low',  label: 'Low',  max: 40 },
];

// Keep at most maxN points by taking every Nth (always preserving the last).
function decimate(arr, maxN) {
  if (arr.length <= maxN) return arr;
  const step = Math.ceil(arr.length / maxN);
  const out = [];
  for (let i = 0; i < arr.length; i += step) out.push(arr[i]);
  if (out[out.length - 1] !== arr[arr.length - 1]) out.push(arr[arr.length - 1]);
  return out;
}
// Centered moving average that never reaches across a null (a data gap or an
// offline node), so values on either side of a gap don't bleed into each other.
function smooth(vals, window) {
  if (window <= 1) return vals;
  const half = Math.floor(window / 2);
  return vals.map((v, i) => {
    if (v == null) return null;
    let s = v, n = 1;
    for (let j = i - 1; j >= Math.max(0, i - half) && vals[j] != null; j--) { s += vals[j]; n++; }
    for (let j = i + 1; j <= Math.min(vals.length - 1, i + half) && vals[j] != null; j++) { s += vals[j]; n++; }
    return s / n;
  });
}

// Samples further apart than this are not joined: the line breaks and the span
// is shaded "no data". At least 2h, or 3x the median spacing for coarse buckets.
function gapThresholdMs(entries) {
  if (entries.length < 3) return Infinity;
  const d = [];
  for (let i = 1; i < entries.length; i++) d.push(entries[i].t - entries[i - 1].t);
  d.sort((a, b) => a - b);
  const median = d[Math.floor(d.length / 2)];
  return Math.max(2 * 3600000, 3 * median);
}

// Split index range into runs of real (non-gap) samples.
function segmentsOf(ent) {
  const out = [];
  let cur = [];
  ent.forEach((e, i) => {
    if (e.gap) { if (cur.length) out.push(cur); cur = []; }
    else cur.push(i);
  });
  if (cur.length) out.push(cur);
  return out;
}

const lsGet = (k, fallback) => { try { return localStorage.getItem(k) || fallback; } catch { return fallback; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

// Health bands (cluster_health / suitability: higher = healthier).
// Softened/muted tones so the color coding stays a gentle hint, not a loud alarm.
// Same bands as headroomLevel() in designTokens.js: 50+ fine, 30-49 strained,
// under 30 critical.
const HEALTH_BANDS = [
  { min: 50, color: '#5f9fae', label: 'OK \u226550' },
  { min: 30, color: '#d9962b', label: 'Strained 30\u201349' },
  { min: -Infinity, color: '#dc4c3f', label: 'Critical <30' },
];
const healthColor = (v) => (HEALTH_BANDS.find(b => v >= b.min) || HEALTH_BANDS[HEALTH_BANDS.length - 1]).color;
// Build vertical-gradient stops so the line/area is colored by absolute health value.
// Single stop per anchor (band boundaries) → SVG blends smoothly between bands for a
// soft fade rather than a hard cut. offset 0 = top (max value), offset 1 = bottom (min).
const healthStops = (vMin, vMax) => {
  const range = (vMax - vMin) || 1;
  const off = (v) => Math.min(1, Math.max(0, (vMax - v) / range));
  const anchors = [vMax, 70, 50, 30, vMin]
    .filter(v => v >= vMin && v <= vMax)
    .filter((v, i, a) => a.indexOf(v) === i)
    .sort((a, b) => b - a); // high → low (offset 0 → 1)
  return anchors.map(v => ({ o: off(v), c: healthColor(v) }));
};

// Migration markers (status-colored). A bin's color is its worst status (fail > other > ok).
const MARKER_COLORS = { ok: '#22c55e', other: '#eab308', fail: '#ef4444' };
const statusKeyFor = (s) => {
  s = (s || '').toLowerCase();
  if (s === 'completed' || s === 'success') return 'ok';
  if (s === 'failed' || s === 'error' || s === 'cancelled') return 'fail';
  return 'other';
};
const binColor = (items) => items.some(i => i.statusKey === 'fail') ? MARKER_COLORS.fail
  : items.some(i => i.statusKey === 'other') ? MARKER_COLORS.other : MARKER_COLORS.ok;
const binTitle = (items) => {
  const head = items.length > 1 ? `${items.length} migrations\n` : '';
  const list = items.slice(0, 6).map(i => i.label).join('\n');
  const more = items.length > 6 ? `\n…and ${items.length - 6} more` : '';
  return head + list + more;
};

/**
 * Cluster health over time. Three views:
 *  - Cluster: the aggregate cluster_health line/area (original).
 *  - Stacked: each node's suitability as a stacked band — a dip traces to one node.
 *  - Per-node: one line per node (fixed 0-100 suitability scale) for direct comparison.
 * Plus Smoothing (moving average) and Detail (point decimation) controls. Migration
 * markers (status-colored triangles) overlay all views.
 */
/**
 * One period for the Charts tab, above the health chart and the node charts
 * it drives (both read the 'nodes' period scope).
 */
export function ChartPeriodBar() {
  const [period, setPeriod] = useChartPeriod('nodes');
  return (
    <div className="flex flex-col items-start gap-1.5 sm:flex-row sm:items-center sm:gap-2 mb-3 min-w-0">
      <span className="text-sm text-pb-text2 dark:text-gray-400 shrink-0">Period, both charts:</span>
      <Pills options={PERIODS} value={period} onChange={setPeriod} />
    </div>
  );
}

export default function ClusterHealthChart({ scoreHistory, migrationHistory, fetchScoreHistory, hidePeriod = false }) {
  // Shares the node charts' period: the Charts tab has one period control, here.
  const [period, setPeriod] = useChartPeriod('nodes');
  const [view, setViewState] = useState(() => {
    const s = lsGet('clusterHealthChartView', 'cluster');
    return VIEW_MODES.find(v => v.id === s) ? s : 'cluster';
  });
  // Locked defaults (their selectors are hidden): Medium smoothing + Full detail read best.
  const smoothId = 'med';
  const detailId = 'full';
  const [showMarkers, setShowMarkersState] = useState(() => lsGet('clusterHealthChartMarkers', '1') !== '0');
  const setView = (id) => { setViewState(id); lsSet('clusterHealthChartView', id); };
  const setShowMarkers = (v) => { setShowMarkersState(v); lsSet('clusterHealthChartMarkers', v ? '1' : '0'); };

  const [hover, setHover] = useState(null);
  // Pinned moment (ms timestamp): click/tap the chart to keep a detail panel open.
  // A period change clears it (the pinned time may not exist in the new window).
  const [pinnedT, setPinnedT] = useState(null);
  const [optsOpen, toggleOpts] = usePhoneOptions('healthChart');
  // How-to text lives behind the info button (tooltip on desktop, tap shows it).
  const [showHelp, setShowHelp] = useState(false);
  const lastPointerRef = useRef('mouse');
  // Latest prev/next migration times, read by the key handler without re-binding it.
  const migStepRef = useRef({ prev: undefined, next: undefined });
  useEffect(() => { setPinnedT(null); setHover(null); }, [period]);
  useEffect(() => {
    if (pinnedT == null) return;
    const onKey = (e) => {
      if (e.key === 'Escape') { setPinnedT(null); return; }
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const target = e.key === 'ArrowLeft' ? migStepRef.current.prev : e.key === 'ArrowRight' ? migStepRef.current.next : undefined;
      if (target != null) { e.preventDefault(); setPinnedT(target); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pinnedT]);
  const containerRef = useRef(null);

  useEffect(() => {
    if (typeof fetchScoreHistory !== 'function') return;
    const cfg = periodConfig(period);
    fetchScoreHistory(cfg.limit, cfg.bucket);
  }, [period, fetchScoreHistory]);

  const periodCfg = periodConfig(period);
  const smWindow = (SMOOTHING.find(s => s.id === smoothId) || SMOOTHING[0]).window;
  const detailMax = (DETAIL.find(d => d.id === detailId) || DETAIL[0]).max;

  // ---- Window ----
  const allEntries = (scoreHistory || [])
    .map(e => ({ t: new Date(e.timestamp).getTime(), cluster: e.cluster_health, nodes: e.nodes || {} }))
    .filter(e => !isNaN(e.t) && typeof e.cluster === 'number')
    .sort((a, b) => a.t - b.t);
  const allMigTs = (migrationHistory || []).map(m => new Date(m.timestamp).getTime()).filter(t => !isNaN(t));

  const latestT = Math.max(
    allEntries.length ? allEntries[allEntries.length - 1].t : 0,
    allMigTs.length ? Math.max(...allMigTs) : 0
  ) || Date.now();
  const tEnd = latestT;
  const tStart = latestT - periodCfg.ms;
  const tRange = (tEnd - tStart) || 1;

  // ---- Series (windowed → decimated → smoothed) ----
  const windowed = allEntries.filter(e => e.t >= tStart && e.t <= tEnd);
  const decimated = decimate(windowed, detailMax);
  // Gaps: a null sentinel between samples too far apart breaks every line there.
  const gapMs = gapThresholdMs(decimated);
  const gaps = [];
  const ent = [];
  decimated.forEach((e, i) => {
    const prev = decimated[i - 1];
    if (prev && e.t - prev.t > gapMs) {
      gaps.push({ t0: prev.t, t1: e.t });
      ent.push({ t: (prev.t + e.t) / 2, cluster: null, nodes: {}, gap: true });
    }
    ent.push(e);
  });
  const segments = segmentsOf(ent);
  const ts = ent.map(e => e.t);
  const nodeNames = Array.from(new Set(windowed.flatMap(e => Object.keys(e.nodes)))).sort();

  const clusterVals = smooth(ent.map(e => e.cluster), smWindow);
  const nodeVals = {};
  nodeNames.forEach(n => {
    nodeVals[n] = smooth(ent.map(e => {
      const v = e.nodes[n] && typeof e.nodes[n].suitability === 'number' ? e.nodes[n].suitability : null;
      return v;
    }), smWindow);
  });

  const w = 600, h = 80, pad = 4;
  const xFor = (t) => pad + ((t - tStart) / tRange) * (w - 2 * pad);

  // ---- Day markers (local-midnight gridlines, capped so the small chart stays readable) ----
  const DAY_MS = 86400000;
  const dayTicks = [];
  {
    const d = new Date(tStart); d.setHours(0, 0, 0, 0);
    let t = d.getTime();
    if (t < tStart) t += DAY_MS;
    for (; t <= tEnd; t += DAY_MS) dayTicks.push(t);
  }
  const dayStep = Math.max(1, Math.ceil(dayTicks.length / 8));
  const dayMarks = dayTicks.filter((_, i) => i % dayStep === 0).map(t => ({ t, x: xFor(t) }));
  const dayLabel = (t) => new Date(t).toLocaleDateString([], { month: 'numeric', day: 'numeric' });

  // ---- Per-mode geometry ----
  const colorFor = (i) => NODE_COLORS[i % NODE_COLORS.length];
  const hasData = decimated.length >= 2;

  // Cluster: dynamic min/max zoom (preserves original behaviour).
  const cMin = clusterVals.length ? Math.min(...clusterVals.filter(v => v != null)) : 0;
  const cMax = clusterVals.length ? Math.max(...clusterVals.filter(v => v != null)) : 100;
  const cRange = (cMax - cMin) || 1;
  const yCluster = (v) => h - pad - ((v - cMin) / cRange) * (h - 2 * pad);

  // Per-node lines: fixed 0-100 suitability scale so nodes are directly comparable.
  const yNode = (v) => h - pad - (v / 100) * (h - 2 * pad);

  // Stacked: bands of suitability summed; y-scale 0..maxTotal.
  const stackTotals = ts.map((_, i) => nodeNames.reduce((s, n) => s + (nodeVals[n][i] ?? 0), 0));
  const stackMax = Math.max(1, ...stackTotals);
  const yStack = (v) => h - pad - (v / stackMax) * (h - 2 * pad);

  const clusterStops = (view === 'cluster' && hasData) ? healthStops(cMin, cMax) : [];
  // One line + area per run of samples, so a gap is left empty instead of bridged.
  const clusterSegs = [];
  if (view === 'cluster' && hasData) {
    segments.forEach(idx => {
      const real = idx.filter(i => clusterVals[i] != null);
      if (!real.length) return;
      const line = real.map(i => `${xFor(ts[i]).toFixed(2)},${yCluster(clusterVals[i]).toFixed(2)}`).join(' ');
      const area = `${xFor(ts[real[0]]).toFixed(2)},${h - pad} ${line} ${xFor(ts[real[real.length - 1]]).toFixed(2)},${h - pad}`;
      clusterSegs.push({ line, area, single: real.length === 1, x: xFor(ts[real[0]]), y: yCluster(clusterVals[real[0]]), v: clusterVals[real[0]] });
    });
  }

  const nodeLines = (view === 'lines' && hasData) ? nodeNames.map((n, k) => {
    // Break the polyline into segments across null gaps.
    const segs = [];
    let cur = [];
    ts.forEach((t, i) => {
      const v = nodeVals[n][i];
      if (v == null) { if (cur.length) { segs.push(cur); cur = []; } }
      else cur.push(`${xFor(t).toFixed(2)},${yNode(v).toFixed(2)}`);
    });
    if (cur.length) segs.push(cur);
    return { name: n, color: colorFor(k), segs };
  }) : [];

  const stackBands = [];
  if (view === 'stacked' && hasData) {
    segments.forEach((idx, si) => {
      let below = idx.map(() => 0);
      nodeNames.forEach((n, k) => {
        const top = idx.map((i, j) => below[j] + (nodeVals[n][i] ?? 0));
        const topPts = idx.map((i, j) => `${xFor(ts[i]).toFixed(2)},${yStack(top[j]).toFixed(2)}`);
        const botPts = idx.map((i, j) => `${xFor(ts[i]).toFixed(2)},${yStack(below[j]).toFixed(2)}`).reverse();
        stackBands.push({ key: `${n}-${si}`, name: n, color: colorFor(k), poly: [...topPts, ...botPts].join(' ') });
        below = top;
      });
    });
  }

  const realVals = clusterVals.filter(v => v != null);
  const latest = realVals.length ? realVals[realVals.length - 1] : null;
  // When that last stored point was taken: the chart's "now" is the history,
  // not the live scores, so it is labelled with its time.
  let lastPointT = null;
  for (let i = clusterVals.length - 1; i >= 0; i--) if (clusterVals[i] != null) { lastPointT = ts[i]; break; }
  const trend = realVals.length > 1 ? (latest - realVals[0]) : null;
  const gapBoxes = hasData ? gaps.map(g => ({ ...g, x0: xFor(g.t0), x1: xFor(g.t1) })) : [];

  // ---- Hover (snap to a nearby migration marker, else the nearest decimated index) ----
  // Markers are magnetic: within SNAP_PX screen pixels (wider for touch) the cursor
  // locks onto the marker, so an event can be hit without pixel-perfect aim.
  const SNAP_PX = { mouse: 14, touch: 24 };
  const findSnapBin = (pxX, rectW, pointerType) => {
    if (!showMarkers || !markerBins.length) return null;
    const limit = pointerType === 'mouse' ? SNAP_PX.mouse : SNAP_PX.touch;
    let bi = null, bd = Infinity;
    markerBins.forEach((b, i) => {
      const d = Math.abs((b.x / w) * rectW - pxX);
      if (d < bd) { bd = d; bi = i; }
    });
    return bd <= limit ? bi : null;
  };
  const handleMouseMove = (e) => {
    if (!ts.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pxX = e.clientX - rect.left, pxY = e.clientY - rect.top;
    const vbX = (pxX / rect.width) * w;
    if (vbX < pad - 2 || vbX > w - pad + 2) { setHover(null); return; }
    const snapBin = findSnapBin(pxX, rect.width, lastPointerRef.current);
    const targetX = snapBin != null ? markerBins[snapBin].x : vbX;
    const gap = snapBin == null ? gapBoxes.find(g => vbX > g.x0 && vbX < g.x1) || null : null;
    let bi = 0, bd = Infinity;
    for (let i = 0; i < ts.length; i++) {
      if (ent[i].gap) continue;
      const d = Math.abs(xFor(ts[i]) - targetX);
      if (d < bd) { bd = d; bi = i; }
    }
    const pixelX = snapBin != null ? (targetX / w) * rect.width : pxX;
    setHover({ idx: bi, snapBin, gap, pixelX, pixelY: pxY, containerW: rect.width });
  };

  // Hover index can outlive the data it was computed against (period switch,
  // refetch); only draw it while it still points at a sample.
  const hoverOk = !!hover && hasData && hover.idx < ts.length;

  // ---- Pin (click / tap) ----
  const nearestIdx = (t) => {
    let bi = 0, bd = Infinity;
    for (let i = 0; i < ts.length; i++) { if (ent[i].gap) continue; const d = Math.abs(ts[i] - t); if (d < bd) { bd = d; bi = i; } }
    return bi;
  };
  const pinInWindow = pinnedT != null && hasData && pinnedT >= tStart && pinnedT <= tEnd;
  const pinIdx = pinInWindow ? nearestIdx(pinnedT) : null;
  // Click / tap pins the nearest sample; clicking the pinned sample again unpins.
  const handleClick = (e) => {
    if (!hasData) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pxX = e.clientX - rect.left;
    const snapBin = findSnapBin(pxX, rect.width, lastPointerRef.current);
    if (snapBin != null) {
      // Pin the migration's own time so the panel lists it and prev/next step from it.
      const mt = markerBins[snapBin].items[0].t;
      setPinnedT(pinnedT === mt ? null : mt);
    } else {
      const vbX = (pxX / rect.width) * w;
      const t = Math.min(tEnd, Math.max(tStart, tStart + ((vbX - pad) / (w - 2 * pad)) * tRange));
      const idx = nearestIdx(t);
      setPinnedT(pinIdx === idx ? null : ts[idx]);
    }
    // A tap also fires an emulated mousemove; drop that tooltip so it doesn't
    // linger over the chart once the pinned panel opens.
    if (lastPointerRef.current !== 'mouse') setHover(null);
  };

  const fmtHoverTime = (t) => {
    const d = new Date(t);
    if (periodCfg.bucket >= 1440) return d.toLocaleDateString();
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  const rawMarkers = (migrationHistory || [])
    .map(m => {
      const t = new Date(m.timestamp).getTime();
      if (isNaN(t) || t < tStart || t > tEnd) return null;
      const guest = m.name || (m.vmid ? `VM/CT ${m.vmid}` : 'guest');
      const route = (m.source_node && m.target_node) ? `${m.source_node} → ${m.target_node}` : '';
      return { t, x: xFor(t), guest, route, status: m.status, statusKey: statusKeyFor(m.status), label: `${new Date(t).toLocaleString()} — ${guest} ${route} · ${m.status}` };
    })
    .filter(Boolean)
    .sort((a, b) => a.x - b.x);

  // Density binning: collapse markers within BIN_PX of each other into one, so dense
  // periods (30d/1y) don't turn into an unreadable wall of marks.
  const BIN_PX = 8;
  const markerBins = [];
  rawMarkers.forEach(m => {
    const last = markerBins[markerBins.length - 1];
    if (last && (m.x - last.x) <= BIN_PX) {
      last.items.push(m);
      last.xSum += m.x;
      last.x = last.xSum / last.items.length;
    } else {
      markerBins.push({ x: m.x, xSum: m.x, items: [m] });
    }
  });
  // The marker the cursor has locked onto (see findSnapBin), if any.
  const hoverBin = hoverOk && hover.snapBin != null ? markerBins[hover.snapBin] || null : null;
  // Cluster view: snap a bin to the nearest sample so its dot sits on the health line.
  const yOnLine = (binX) => {
    if (!hasData) return h - pad;
    let bi = 0, bd = Infinity;
    for (let i = 0; i < ts.length; i++) { if (ent[i].gap) continue; const d = Math.abs(xFor(ts[i]) - binX); if (d < bd) { bd = d; bi = i; } }
    const v = clusterVals[bi];
    return v != null ? yCluster(v) : h - pad;
  };

  const showLegend = view !== 'cluster' && nodeNames.length > 0;

  // ---- Pinned moment: sample at the pin, change vs ~24h earlier, nearby migrations ----
  // prev/next step through every migration in the window (even with markers hidden).
  const migTimes = Array.from(new Set(rawMarkers.map(m => m.t))).sort((a, b) => a - b);
  const prevMigT = pinInWindow ? [...migTimes].reverse().find(t => t < pinnedT) : undefined;
  const nextMigT = pinInWindow ? migTimes.find(t => t > pinnedT) : undefined;
  migStepRef.current = { prev: prevMigT, next: nextMigT };
  let pin = null;
  if (pinIdx != null) {
    const e = ent[pinIdx];
    // Migrations are gathered around the pinned time itself (which is the exact
    // migration time after a prev/next jump), node values from the nearest sample.
    const nearMs = Math.max(periodCfg.ms / 40, 3600000);
    // Accept a "24h earlier" sample within ±2h (or ±1.5 buckets on coarse periods).
    const tol = Math.max(periodCfg.bucket * 90000, 2 * 3600000);
    let dayAgo = null, bd = Infinity;
    allEntries.forEach(x => { const d = Math.abs(x.t - (e.t - 86400000)); if (d < bd) { bd = d; dayAgo = x; } });
    if (bd > tol) dayAgo = null;
    const nodes = nodeNames.map((n, k) => {
      const cur = e.nodes[n] || {};
      const prev = dayAgo?.nodes?.[n];
      const hr = typeof cur.suitability === 'number' ? cur.suitability : null;
      return {
        name: n, color: colorFor(k), headroom: hr, cpu: cur.cpu, mem: cur.mem,
        delta: hr != null && typeof prev?.suitability === 'number' ? hr - prev.suitability : null,
      };
    });
    const lowest = nodes.filter(n => n.headroom != null).sort((a, b) => a.headroom - b.headroom)[0]?.name;
    const migs = (migrationHistory || [])
      .map(m => ({ m, t: new Date(m.timestamp).getTime() }))
      .filter(x => !isNaN(x.t) && Math.abs(x.t - pinnedT) <= nearMs)
      .sort((a, b) => a.t - b.t);
    pin = { e, nodes, lowest, migs, nearMs, hasDayAgo: !!dayAgo, clusterDelta: dayAgo ? e.cluster - dayAgo.cluster : null };
  }

  const helpText = [
    view === 'cluster' ? 'The line is colored by health value.' : view === 'lines' ? 'Each line is a node’s headroom (0–100).' : 'Band height = node headroom.',
    showMarkers && rawMarkers.length > 0
      ? `${markerBins.length < rawMarkers.length ? 'A number on a marker counts grouped migrations. ' : ''}Markers snap on hover; click or tap to pin, ←/→ to step.`
      : 'Click or tap the chart to pin a moment.',
  ].join(' ');
  // View + Migrations controls: inline from sm up, in the Options panel on phones.
  const viewControls = (
    <>
      <LabeledPills label="View" options={VIEW_MODES} value={view} onChange={setView} />
      {rawMarkers.length > 0 && (
        <div className="flex items-center gap-1.5">
          <span className="font-medium text-pb-text2 dark:text-gray-400">Migrations</span>
          <button
            type="button"
            onClick={() => setShowMarkers(!showMarkers)}
            className={`${TAP_TARGET} px-2 py-1 text-[11px] font-medium rounded transition-colors border ${
              showMarkers
                ? 'bg-blue-600 text-white border-blue-600'
                : 'bg-white dark:bg-slate-800/60 text-pb-text2 dark:text-gray-400 border-pb-border dark:border-slate-700/50 hover:text-pb-text dark:hover:text-gray-200'
            }`}
            title={`${showMarkers ? 'Hide' : 'Show'} migration markers`}
          >
            {showMarkers ? 'Shown' : 'Hidden'}
          </button>
        </div>
      )}
    </>
  );
  return (
    <div className={`${GLASS_CARD} mb-3`}>
      <div className="flex items-center justify-between mb-2 flex-wrap gap-2">
        <div className="min-w-0">
          <h3 className="text-base font-bold text-pb-text dark:text-white">Average headroom over time</h3>
          <p className="text-[11px] text-pb-text2 dark:text-pb-text3-dark">
            {new Date(tStart).toLocaleDateString()} → {new Date(tEnd).toLocaleDateString()}
            {rawMarkers.length > 0 && ` · ${rawMarkers.length} migration${rawMarkers.length !== 1 ? 's' : ''}`}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
          {view === 'cluster' && latest != null && (
            <div className="flex items-center gap-2 text-sm">
              <span className="text-xs text-pb-text2 dark:text-gray-400" title="The mean across online nodes at the last stored point of this history (smoothed). The Capacity tile shows the node with the least room right now, so it can be much lower.">{lastPointT ? `average at ${new Date(lastPointT < 1e12 ? lastPointT * 1000 : lastPointT).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'average, latest'}</span>
              <span className="font-bold text-pb-text dark:text-white tabular-nums">{latest.toFixed(1)}</span>
              {trend != null && (
                <span className={`text-xs font-semibold tabular-nums ${trend >= 0 ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
                  {trend >= 0 ? '↑' : '↓'} {Math.abs(trend).toFixed(1)}
                </span>
              )}
            </div>
          )}
          <span className="ml-auto sm:hidden"><PhoneOptionsButton open={optsOpen} onToggle={toggleOpts} controls="health-chart-options" /></span>
          {!hidePeriod && <Pills options={PERIODS} value={period} onChange={setPeriod} />}
        </div>
      </div>

      {/* View selector (Smoothing=Medium + Detail=Full are locked); behind Options on phones */}
      <div className="hidden sm:flex items-center gap-x-4 gap-y-1.5 flex-wrap mb-2 text-[11px]">
        {viewControls}
      </div>
      <PhoneOptionsPanel open={optsOpen} id="health-chart-options">{viewControls}</PhoneOptionsPanel>

      <div ref={containerRef} className="relative">
        <svg
          viewBox={`0 0 ${w} ${h + 8}`} className={`w-full ${hoverBin ? 'cursor-pointer' : 'cursor-crosshair'}`} style={{ height: 88 }}
          preserveAspectRatio="none" onMouseMove={handleMouseMove} onMouseLeave={() => setHover(null)}
          onPointerDown={(e) => { lastPointerRef.current = e.pointerType || 'mouse'; }} onClick={handleClick}
          tabIndex={hasData ? 0 : undefined}
          role={hasData ? 'button' : 'img'}
          // Keyboard: Enter pins the latest moment (then ←/→ step between migrations); again unpins.
          onKeyDown={(e) => {
            if (!hasData || (e.key !== 'Enter' && e.key !== ' ')) return;
            e.preventDefault();
            setPinnedT(pinnedT != null ? null : ts[ts.length - 1]);
          }}
          aria-label="Cluster health chart. Click, tap or press Enter to pin a moment"
        >
          <defs>
            <linearGradient id="clusterHealthGrad" x1="0" y1="0" x2="0" y2="1">
              {clusterStops.map((s, i) => (
                <stop key={i} offset={`${(s.o * 100).toFixed(2)}%`} stopColor={s.c} />
              ))}
            </linearGradient>
          </defs>

          {!hasData && (
            <text x={w / 2} y={h / 2} textAnchor="middle" className="fill-gray-500" fontSize="11">No samples in this period</text>
          )}

          {/* Day gridlines (behind the data) */}
          {hasData && dayMarks.map((m, i) => (
            <line key={`day-${i}`} x1={m.x} y1={pad} x2={m.x} y2={h - pad} stroke="currentColor" className="text-gray-400/50 dark:text-slate-600/50" strokeWidth="0.5" strokeDasharray="1,3" />
          ))}

          {/* Spans with no samples: shaded, never bridged by a line. */}
          {gapBoxes.map((g, i) => (
            <rect key={`gap-${i}`} x={g.x0} y={pad} width={Math.max(0.5, g.x1 - g.x0)} height={h - 2 * pad} fill="currentColor" className="text-slate-400/15 dark:text-slate-500/15" pointerEvents="none">
              <title>{`No data ${new Date(g.t0).toLocaleString()} – ${new Date(g.t1).toLocaleString()}`}</title>
            </rect>
          ))}

          {view === 'cluster' && hasData && clusterSegs.map((sg, i) => (
            <g key={`cs-${i}`}>
              {/* Area + line gently tinted by health value (green healthy → red critical). */}
              <polygon points={sg.area} fill="url(#clusterHealthGrad)" fillOpacity="0.12" />
              <polyline points={sg.line} fill="none" stroke="url(#clusterHealthGrad)" strokeWidth="2" strokeOpacity="0.9" strokeLinejoin="round" />
              {sg.single && <line x1={sg.x - 1.5} y1={sg.y} x2={sg.x + 1.5} y2={sg.y} stroke={healthColor(sg.v)} strokeWidth="2" />}
            </g>
          ))}

          {view === 'stacked' && stackBands.map((b, i) => (
            <polygon key={b.key} points={b.poly} fill={b.color} fillOpacity="0.78" stroke={b.color} strokeWidth="0.4">
              <title>{b.name}</title>
            </polygon>
          ))}

          {view === 'lines' && nodeLines.map((nl) => (
            nl.segs.map((seg, si) => (
              <polyline key={`${nl.name}-${si}`} points={seg.join(' ')} fill="none" stroke={nl.color} strokeWidth="1.5" strokeLinejoin="round" />
            ))
          ))}

          {showMarkers && markerBins.map((b, i) => {
            const color = binColor(b.items);
            const count = b.items.length;
            // Cluster view: dot sits on the health line (ties event to the value at that
            // moment). Other views have no single line, so a small tick at the baseline.
            // Downward triangle with its tip on the line (round dots get stretched into
            // ovals by preserveAspectRatio="none"). Count badges are HTML (below) so the
            // digits aren't horizontally stretched by that same scaling.
            // The marker under a snapped cursor grows so the lock-on is visible.
            const hot = hoverBin === b;
            const hw = hot ? 5 : 3, hh = hot ? 11 : 7;
            if (view === 'cluster' && hasData) {
              const cy = yOnLine(b.x);
              return (
                <polygon key={i} points={`${b.x - hw},${cy - hh} ${b.x + hw},${cy - hh} ${b.x},${cy}`} fill={color} stroke="white" strokeWidth={hot ? 1 : 0.5}>
                  <title>{binTitle(b.items)}</title>
                </polygon>
              );
            }
            return (
              <polygon key={i} points={`${b.x - hw},${h + 2} ${b.x + hw},${h + 2} ${b.x},${h + 2 - (hot ? 10 : 6)}`} fill={color}>
                <title>{binTitle(b.items)}</title>
              </polygon>
            );
          })}

          {pinIdx != null && (
            <line x1={xFor(pinnedT)} y1={0} x2={xFor(pinnedT)} y2={h} stroke="#3b82f6" strokeWidth="1.5" pointerEvents="none" />
          )}

          {hoverOk && !hover.gap && (
            <line
              x1={hoverBin ? hoverBin.x : xFor(ts[hover.idx])} y1={pad} x2={hoverBin ? hoverBin.x : xFor(ts[hover.idx])} y2={h - pad}
              stroke={hoverBin ? binColor(hoverBin.items) : 'currentColor'} className="text-pb-text dark:text-white"
              strokeOpacity={hoverBin ? 0.9 : 0.4} strokeWidth={hoverBin ? 1.2 : 0.6} pointerEvents="none"
            />
          )}
        </svg>

        {/* Day labels — crisp HTML aligned to the gridlines (SVG text would stretch). */}
        {hasData && dayMarks.length > 1 && (
          <div className="relative h-3">
            {dayMarks.map((m, i) => (
              <span
                key={`dl-${i}`}
                className="absolute top-0 text-[11px] leading-none text-pb-text2 dark:text-pb-text3-dark tabular-nums whitespace-nowrap"
                style={{ left: `${(m.x / w) * 100}%`, transform: 'translateX(-50%)' }}
              >
                {dayLabel(m.t)}
              </span>
            ))}
          </div>
        )}

        {/* "no data" labels for wide gaps, HTML so the text isn't stretched. */}
        {gapBoxes.filter(g => (g.x1 - g.x0) >= 36).map((g, i) => (
          <span
            key={`gl-${i}`}
            className="absolute pointer-events-none text-[11px] leading-none text-pb-text2 dark:text-pb-text3-dark whitespace-nowrap"
            style={{ left: `${(((g.x0 + g.x1) / 2) / w) * 100}%`, top: '38px', transform: 'translateX(-50%)' }}
          >
            no data
          </span>
        ))}

        {/* Count badges as HTML so digits stay crisp (SVG text is stretched by
            preserveAspectRatio="none"). Vertical viewBox units map 1:1 to px (88/88). */}
        {showMarkers && markerBins.filter(b => b.items.length > 1).map((b, i) => {
          const topPx = (view === 'cluster' && hasData) ? yOnLine(b.x) - 8 : h - 6;
          return (
            <div
              key={i}
              className="absolute pointer-events-none flex items-center justify-center rounded-full font-bold leading-none"
              style={{
                left: `${(b.x / w) * 100}%`, top: `${topPx}px`, transform: 'translate(-50%, -100%)',
                background: binColor(b.items), color: 'rgba(17,24,39,0.92)', fontSize: '11px',
                minWidth: '14px', height: '14px', padding: '0 3px', boxShadow: '0 0 0 1px rgba(255,255,255,0.9)',
              }}
            >
              {b.items.length}
            </div>
          );
        })}

        {hoverOk && (() => {
          const flipLeft = hover.containerW && hover.pixelX > hover.containerW * 0.6;
          const style = flipLeft
            ? { right: Math.max(0, hover.containerW - hover.pixelX + 12), top: Math.max(0, hover.pixelY - 50) }
            : { left: hover.pixelX + 12, top: Math.max(0, hover.pixelY - 50) };
          const i = hover.idx;
          if (hover.gap) {
            return (
              <div className="absolute pointer-events-none z-10 px-2 py-1.5 rounded-md bg-white dark:bg-slate-800 border border-pb-border dark:border-slate-700 shadow-lg text-[11px] max-w-[260px]" style={style}>
                <div className="font-semibold text-pb-text dark:text-white">No data</div>
                <div className="text-pb-text2 dark:text-gray-400 whitespace-nowrap">{fmtHoverTime(hover.gap.t0)} – {fmtHoverTime(hover.gap.t1)}</div>
              </div>
            );
          }
          return (
            <div className="absolute pointer-events-none z-10 px-2 py-1.5 rounded-md bg-white dark:bg-slate-800 border border-pb-border dark:border-slate-700 shadow-lg text-[11px] max-w-[260px]" style={style}>
              <div className="text-pb-text2 dark:text-gray-400 whitespace-nowrap mb-0.5">{fmtHoverTime(hoverBin ? hoverBin.items[0].t : ts[i])}</div>
              {hoverBin && (
                <div className="mb-1 pb-1 border-b border-pb-border dark:border-slate-700 space-y-0.5">
                  {hoverBin.items.slice(0, 4).map((m, k) => (
                    <div key={k} className="flex items-start gap-1.5">
                      <span className="mt-1 inline-block w-1.5 h-1.5 rounded-full shrink-0" style={{ background: MARKER_COLORS[m.statusKey] }} />
                      <span className="min-w-0">
                        <span className="font-semibold text-pb-text dark:text-white">{m.guest}</span>
                        {m.route && <span className="text-pb-text2 dark:text-gray-400"> {m.route}</span>}
                        {m.statusKey !== 'ok' && <span className="text-pb-text2 dark:text-gray-400"> · {m.status}</span>}
                      </span>
                    </div>
                  ))}
                  {hoverBin.items.length > 4 && (
                    <div className="text-pb-text2 dark:text-gray-400">+{hoverBin.items.length - 4} more</div>
                  )}
                  <div className="text-[11px] text-pb-text2 dark:text-pb-text3-dark">Click to pin · ←/→ steps between migrations</div>
                </div>
              )}
              {view === 'cluster' ? (
                <div className="font-semibold text-pb-text dark:text-white tabular-nums">{clusterVals[i] != null ? clusterVals[i].toFixed(1) : '—'} <span className="font-normal text-pb-text2 dark:text-pb-text3-dark">cluster</span></div>
              ) : (
                <div className="space-y-0.5">
                  {nodeNames
                    .map((n, k) => ({ n, k, v: nodeVals[n][i] }))
                    .sort((a, b) => (a.v ?? -1) - (b.v ?? -1))
                    .map(({ n, k, v }) => (
                      <div key={n} className="flex items-center justify-between gap-3 tabular-nums">
                        <span className="flex items-center gap-1 text-pb-text dark:text-gray-200">
                          <span className="inline-block w-2 h-2 rounded-sm" style={{ background: colorFor(k) }} />{n}
                        </span>
                        <span className="text-pb-text2 dark:text-gray-400">{v != null ? v.toFixed(1) : '—'}</span>
                      </div>
                    ))}
                </div>
              )}
            </div>
          );
        })()}
      </div>

      {pin && (
        <div className={`${INNER_CARD} mt-2 text-xs`}>
          <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
            <div className="flex items-baseline gap-x-2 gap-y-0.5 flex-wrap min-w-0">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-blue-600 dark:text-blue-400">Pinned</span>
              <span className="font-semibold text-pb-text dark:text-white">{fmtHoverTime(pin.e.t)}</span>
              <span className="text-pb-text2 dark:text-gray-400">
                cluster <span className="font-semibold tabular-nums text-pb-text dark:text-white">{pin.e.cluster.toFixed(1)}</span>
                {pin.clusterDelta != null && <Delta v={pin.clusterDelta} />}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button type="button" className={`${BTN_ICON} !p-1 disabled:opacity-40`} disabled={prevMigT == null} onClick={() => setPinnedT(prevMigT)} title="Jump to the previous migration" aria-label="Previous migration">
                <ChevronLeft size={ICON.inline} />
              </button>
              <span className="text-[11px] text-pb-text2 dark:text-pb-text3-dark px-0.5">migration</span>
              <button type="button" className={`${BTN_ICON} !p-1 disabled:opacity-40`} disabled={nextMigT == null} onClick={() => setPinnedT(nextMigT)} title="Jump to the next migration" aria-label="Next migration">
                <ChevronRight size={ICON.inline} />
              </button>
              <button type="button" className={`${BTN_ICON} !p-1 ml-1`} onClick={() => setPinnedT(null)} title="Unpin (Esc)" aria-label="Unpin">
                <X size={ICON.inline} />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-2">
            {pin.nodes.map(n => (
              <div key={n.name} className="rounded-md border border-pb-border dark:border-slate-700/60 bg-white/60 dark:bg-slate-900/30 px-2 py-1.5">
                <div className="flex items-center justify-between gap-1">
                  <span className="flex items-center gap-1 font-medium text-pb-text dark:text-gray-200">
                    <span className="inline-block w-2 h-2 rounded-sm" style={{ background: n.color }} />{n.name}
                  </span>
                  {n.name === pin.lowest && <span className="text-[11px] font-semibold uppercase tracking-wide text-orange-700 dark:text-orange-400">lowest</span>}
                </div>
                <div className="flex flex-wrap items-baseline gap-x-1.5 mt-0.5">
                  <span className="text-base font-bold tabular-nums" style={{ color: n.headroom != null ? healthColor(n.headroom) : undefined }}>
                    {n.headroom != null ? n.headroom.toFixed(1) : '—'}
                  </span>
                  <span className="hidden sm:inline text-[11px] text-pb-text2 dark:text-pb-text3-dark">headroom</span>
                  {n.delta != null && <Delta v={n.delta} />}
                </div>
                {(typeof n.cpu === 'number' || typeof n.mem === 'number') && (
                  <div className="text-[11px] text-pb-text2 dark:text-pb-text3-dark tabular-nums">
                    CPU {typeof n.cpu === 'number' ? `${n.cpu.toFixed(0)}%` : '—'} · Mem {typeof n.mem === 'number' ? `${n.mem.toFixed(0)}%` : '—'}
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="text-[11px] font-medium text-pb-text2 dark:text-gray-400 mb-1">
            Migrations within ±{pin.nearMs >= 2 * 86400000 ? `${Math.round(pin.nearMs / 86400000)}d` : `${Math.round(pin.nearMs / 3600000)}h`}
          </div>
          {pin.migs.length === 0 ? (
            <div className="text-pb-text2 dark:text-pb-text3-dark">No migrations near this point.</div>
          ) : (
            <ul className="space-y-1">
              {pin.migs.slice(0, 8).map(({ m, t }) => (
                <li key={m.id || t} className="flex items-start gap-2">
                  <span className="mt-1 inline-block w-2 h-2 rounded-full shrink-0" style={{ background: MARKER_COLORS[statusKeyFor(m.status)] }} />
                  <div className="min-w-0">
                    <div className="text-pb-text dark:text-gray-200">
                      <span className="tabular-nums text-pb-text2 dark:text-gray-400">{new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                      {' '}<span className="font-semibold">{m.name || `VM/CT ${m.vmid}`}</span>
                      {m.source_node && m.target_node && <span> {m.source_node} → {m.target_node}</span>}
                      <span className="text-pb-text2 dark:text-pb-text3-dark"> · {m.status}</span>
                    </div>
                    {m.reason && <div className="text-[11px] text-pb-text2 dark:text-pb-text3-dark truncate" title={m.reason}>{m.reason}</div>}
                  </div>
                </li>
              ))}
              {pin.migs.length > 8 && <li className="text-pb-text2 dark:text-pb-text3-dark">…and {pin.migs.length - 8} more</li>}
            </ul>
          )}
          <div className="text-[11px] text-pb-text2 dark:text-pb-text3-dark mt-1.5">
            {periodCfg.bucket > 0 ? `${periodCfg.bucket >= 60 ? `${periodCfg.bucket / 60}h` : `${periodCfg.bucket}-min`} average` : 'Raw sample'} at this time (the chart line is smoothed)
            {' · '}{pin.hasDayAgo ? 'arrows = change vs ~24h earlier' : 'no sample ~24h earlier to compare'}
          </div>
        </div>
      )}

      {(hasData || showLegend || (showMarkers && rawMarkers.length > 0)) && (
        <div className="flex items-center gap-x-3 gap-y-1 flex-wrap mt-1.5 text-[11px] text-pb-text2 dark:text-gray-400">
          {view === 'cluster' && hasData && HEALTH_BANDS.map((b) => (
            <span key={b.label} className="flex items-center gap-1">
              <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: b.color }} />
              {b.label}
            </span>
          ))}
          {showLegend && nodeNames.map((n, k) => (
            <span key={n} className="flex items-center gap-1">
              <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: colorFor(k) }} />{n}
            </span>
          ))}
          {showMarkers && rawMarkers.length > 0 && (
            <>
              <span className="flex items-center gap-1"><span className="inline-block w-0 h-0 border-l-[3px] border-r-[3px] border-t-[6px] border-l-transparent border-r-transparent border-t-green-500" />completed</span>
              <span className="flex items-center gap-1"><span className="inline-block w-0 h-0 border-l-[3px] border-r-[3px] border-t-[6px] border-l-transparent border-r-transparent border-t-yellow-500" />other</span>
              <span className="flex items-center gap-1"><span className="inline-block w-0 h-0 border-l-[3px] border-r-[3px] border-t-[6px] border-l-transparent border-r-transparent border-t-red-500" />failed</span>
            </>
          )}
          <button
            type="button"
            onClick={() => setShowHelp(v => !v)}
            aria-expanded={showHelp}
            aria-label="How to read this chart"
            title={helpText}
            className={`${BTN_ICON} ${TAP_TARGET} ml-auto min-w-[40px] sm:min-w-0 !p-1 !border-0`}
          >
            <Info size={14} />
          </button>
        </div>
      )}
      {showHelp && <p className="mt-1 text-[11px] text-pb-text2 dark:text-gray-400">{helpText}</p>}
    </div>
  );
}

// Signed change; for headroom/health higher is better, so up is green.
function Delta({ v }) {
  if (Math.abs(v) < 0.05) return <span className="ml-1 text-[11px] text-pb-text2 dark:text-pb-text3-dark tabular-nums">±0</span>;
  return (
    <span className={`ml-1 text-[11px] font-semibold tabular-nums ${v > 0 ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
      {v > 0 ? '↑' : '↓'}{Math.abs(v).toFixed(1)}
    </span>
  );
}

function Pills({ options, value, onChange }) {
  return (
    <div role="group" className={`${options.length > 5 ? 'grid grid-cols-4' : 'flex flex-wrap'} sm:flex sm:flex-nowrap items-center gap-1 rounded-lg bg-white dark:bg-slate-800/60 border border-pb-border dark:border-slate-700/50 p-0.5 max-w-full sm:overflow-x-auto`}>
      {options.map(o => (
        <button
          key={o.id}
          type="button"
          aria-pressed={value === o.id}
          onClick={() => onChange(o.id)}
          className={`${TAP_TARGET} px-2 py-1 text-[11px] font-medium rounded transition-colors ${
            value === o.id ? 'bg-blue-600 text-white' : 'text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function LabeledPills({ label, options, value, onChange }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-pb-text2 dark:text-pb-text3-dark">{label}</span>
      <Pills options={options} value={value} onChange={onChange} />
    </div>
  );
}

import { TAP_TARGET } from '../../utils/designTokens.js';
import useIsMobile from '../../utils/useIsMobile.js';
import {
  periodConfig, timeLabel, migrationAnnotations, chartTheme, withAlpha, useIsDark, gpuFactsText,
} from './nodeSeries.js';
import { COMPARE_METRICS, GPU_COMPARE_METRIC, compareMetrics, bucketSeries, axisMax, spreadAtLast, spreadText, bandText } from './compareSeries.js';

const { useRef, useEffect, useMemo, useState } = React;

const METRIC_KEY = 'nodeCompareMetric';
const ALL_METRICS = [...COMPARE_METRICS, GPU_COMPARE_METRIC];

/**
 * Every node on one chart, one metric at a time (CPU / Memory / IO wait, and
 * GPU when a node reports one), so an uneven cluster shows up as lines that sit
 * apart. GPU draws only the nodes that have one and is never scored; a line
 * under the chart says so and lists what each GPU reports.
 *  - Same RRD rows and period as the per-node charts, raw or lightly averaged
 *    (1-min at 1h, 2-min at 6h, 5-min at 1d, 30-min at 7d, coarser from 30d
 *    up) so spikes still show; see compareSeries.bucketSeries.
 *    A node whose newest sample lags by a bucket is filled at the end; a bucket
 *    with no samples (node offline) stays a gap.
 *  - Legend under the chart: each item shows or hides its node; hovering it
 *    highlights the line. Tapping a line highlights that node (tap again to
 *    clear) and, with Min/Max on, draws its min/max band. With only one node
 *    visible, its band shows without a tap. Where each bucket holds a single
 *    raw sample (1h, 7d, 90d) the band spans the samples a few buckets either
 *    side instead (see compareSeries.bucketSeries); the text says which.
 *  - The recommendation threshold for the metric is one thin dashed line,
 *    labelled on the line itself.
 *  - One line of text under the chart: the spread between the lowest and
 *    highest visible node at the last plotted point (the same values the lines
 *    end on), and which average the lines use.
 *  - `toolbarExtra` sits at the end of the metric row and `toolbarPanel` right
 *    under it (the parent's phone-only Options button and its panel).
 *
 * `nodes` is [{ name, color, trendData, gpu }], memoized by the parent.
 * `chartReady` follows NodeChart: Chart.js and the annotation plugin are loaded.
 *
 * Wall-monitor view (`wall`): no metric toolbar, the chart fills the parent's
 * height, `fixedMetric` pins the metric without touching the saved choice and
 * `pixelRatio` sharpens the canvas when the wall is drawn scaled up.
 */
export default function NodeCompareChart({
  nodes, thresholds, chartPeriod, chartReady, migrationHistory,
  showMarkers = true, showThresholds = true, showEnvelope = false,
  toolbarExtra = null, toolbarPanel = null,
  wall = false, fixedMetric = null, pixelRatio = null,
}) {
  const [savedMetric, setMetricState] = useState(() => {
    try { const v = localStorage.getItem(METRIC_KEY); if (ALL_METRICS.some(m => m.key === v)) return v; } catch {}
    return 'cpu';
  });
  // GPU is offered only while a node reports it; a saved GPU choice falls back to CPU otherwise.
  const metrics = useMemo(() => compareMetrics(nodes), [nodes]);
  const setMetric = (k) => { setMetricState(k); try { localStorage.setItem(METRIC_KEY, k); } catch {} };
  const metric = COMPARE_METRICS.some(m => m.key === fixedMetric) ? fixedMetric
    : metrics.some(m => m.key === savedMetric) ? savedMetric : 'cpu';
  const [hidden, setHidden] = useState([]);
  const [highlight, setHighlight] = useState(null);
  const [hoverNode, setHoverNode] = useState(null);

  // Drop hidden/highlighted names for nodes that have gone away.
  const names = nodes.map(n => n.name).join(',');
  useEffect(() => {
    const present = new Set(nodes.map(n => n.name));
    setHidden(h => (h.every(n => present.has(n)) ? h : h.filter(n => present.has(n))));
    if (highlight && !present.has(highlight)) setHighlight(null);
  }, [names]);

  const aligned = useMemo(() => {
    const cfg = periodConfig(chartPeriod);
    const a = bucketSeries(nodes, cfg, metric);
    return a ? { ...a, multiDay: cfg.ms > 2 * 86400 * 1000 } : null;
  }, [nodes, chartPeriod, metric]);

  const colorOf = useMemo(() => Object.fromEntries(nodes.map(n => [n.name, n.color])), [nodes]);
  const threshold = typeof thresholds?.[metric] === 'number' ? thresholds[metric] : null;
  const hiddenKey = hidden.join(',');
  const spread = useMemo(() => spreadAtLast(aligned?.lines, hidden), [aligned, hiddenKey]);
  // Date and time even on multi-day periods: the last point is one bucket, not a day.
  const lastLabel = aligned ? new Date(aligned.times[aligned.times.length - 1] * 1000).toLocaleString([], {
    ...(aligned.multiDay ? { month: 'short', day: 'numeric' } : {}), hour: '2-digit', minute: '2-digit',
  }) : null;
  // The node whose min/max band is drawn: the highlighted one, else the only visible one.
  const visibleLines = aligned ? aligned.lines.filter(l => !hidden.includes(l.name)) : [];
  const bandNode = !showEnvelope ? null
    : (highlight && visibleLines.some(l => l.name === highlight)) ? highlight
    : visibleLines.length === 1 ? visibleLines[0].name : null;

  return (
    <div className={wall ? 'h-full flex flex-col min-h-0' : undefined}>
      {!wall && <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div role="group" aria-label="Metric" className="inline-flex items-center gap-1 rounded-lg bg-white dark:bg-slate-800/60 border border-pb-border dark:border-slate-700/50 p-0.5">
          {metrics.map(m => (
            <button
              key={m.key}
              type="button"
              aria-pressed={metric === m.key}
              onClick={() => setMetric(m.key)}
              className={`${TAP_TARGET} px-3 py-1 text-xs font-medium rounded transition-colors ${
                metric === m.key ? 'bg-blue-600 text-white' : 'text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>
        {toolbarExtra}
      </div>}
      {!wall && toolbarPanel}

      {aligned ? (
        <CompareCanvas
          aligned={aligned} metric={metric} colorOf={colorOf} threshold={showThresholds ? threshold : null}
          hidden={hidden} highlight={highlight} bandNode={bandNode} hoverNode={hoverNode} onPickNode={(n) => setHighlight(h => (h === n ? null : n))}
          chartReady={chartReady} migrationHistory={migrationHistory} showMarkers={showMarkers}
          fill={wall} pixelRatio={pixelRatio}
        />
      ) : (
        <div className={`${wall ? 'flex-1 min-h-0' : 'h-[240px]'} flex items-center justify-center text-sm text-pb-text2 dark:text-gray-400`}>No chart data yet</div>
      )}

      {aligned && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5" role="group" aria-label="Show or hide nodes">
          {aligned.lines.map(l => {
            const off = hidden.includes(l.name);
            const lit = highlight === l.name;
            return (
              <button
                key={l.name}
                type="button"
                aria-pressed={!off}
                onClick={() => {
                  setHidden(h => (off ? h.filter(n => n !== l.name) : [...h, l.name]));
                  if (!off && highlight === l.name) setHighlight(null);
                }}
                onMouseEnter={() => !off && setHoverNode(l.name)}
                onMouseLeave={() => setHoverNode(null)}
                onFocus={() => !off && setHoverNode(l.name)}
                onBlur={() => setHoverNode(null)}
                title={`${off ? 'Show' : 'Hide'} ${l.name}`}
                className={`${TAP_TARGET} inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs border border-transparent hover:bg-pb-surface2 dark:hover:bg-slate-700/60 transition-colors ${
                  off ? 'opacity-50 line-through text-pb-text2 dark:text-pb-text3-dark' : 'text-pb-text dark:text-gray-200'
                } ${lit ? 'font-semibold border-pb-border dark:border-slate-600' : ''}`}
              >
                <span className="inline-block w-3 h-0.5 rounded-full" style={{ background: colorOf[l.name] }} />
                {l.name}
              </button>
            );
          })}
          {highlight && (
            <button type="button" onClick={() => setHighlight(null)} className={`${TAP_TARGET} px-2 py-1 text-xs text-blue-600 dark:text-blue-400 hover:underline`}>
              Clear highlight
            </button>
          )}
        </div>
      )}

      {aligned && (
        <p className="mt-1.5 text-sm text-pb-text2 dark:text-gray-400 tabular-nums">
          {visibleLines.length >= 2 && <>{spreadText(spread, lastLabel)}<span className="text-xs text-pb-text2 dark:text-pb-text3-dark whitespace-nowrap"> · </span></>}
          <span className="text-xs text-pb-text2 dark:text-pb-text3-dark whitespace-nowrap">{aligned.label}</span>
          {showEnvelope && (bandNode
            ? <span className="block text-xs text-pb-text2 dark:text-pb-text3-dark">{bandNode} {bandText(aligned.band)}</span>
            : <span className="block sm:inline sm:ml-3 text-xs text-pb-text2 dark:text-pb-text3-dark">Tap a line to see its min/max band</span>)}
        </p>
      )}

      {!wall && metric === 'gpu' && (
        <div className="mt-1.5 text-xs text-pb-text2 dark:text-gray-400">
          <p>Only nodes with a GPU are drawn. Shown for reference; it does not affect scoring or migrations.</p>
          <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5">
            {nodes.filter(n => n.gpu || aligned?.lines.some(l => l.name === n.name)).map(n => (
              <li key={n.name}>
                <span className="font-medium text-pb-text dark:text-gray-200">{n.name}</span>{' '}
                {n.gpu ? gpuFactsText(n.gpu) : <span className="text-amber-700 dark:text-amber-300">exporter not reporting; earlier readings shown</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function CompareCanvas({ aligned, metric, colorOf, threshold, hidden, highlight, bandNode, hoverNode, onPickNode, chartReady, migrationHistory, showMarkers, fill = false, pixelRatio = null }) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const chartRef = useRef(null);
  const pickRef = useRef(onPickNode);
  pickRef.current = onPickNode;
  const isDark = useIsDark();
  const isMobile = useIsMobile(640);
  // Build only once the container has a width: a chart created at zero size in
  // a hidden tab or before layout on a phone renders blank.
  const [sized, setSized] = useState(false);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    if (el.clientWidth > 0) { setSized(true); return; }
    if (typeof ResizeObserver === 'undefined') { setSized(true); return; }
    const ro = new ResizeObserver(() => { if (el.clientWidth > 0) { setSized(true); ro.disconnect(); } });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const hiddenKey = hidden.join(',');
  const lineStyle = (name, focus) => {
    const lit = focus === name;
    const dim = focus && !lit;
    return { borderColor: dim ? withAlpha(colorOf[name], 0.2) : colorOf[name], borderWidth: lit ? 2.75 : 1.75, order: lit ? 0 : 1 };
  };

  useEffect(() => {
    if (!chartReady || !sized || !canvasRef.current || typeof Chart === 'undefined') return;
    const theme = chartTheme(isDark);
    const { times, lines } = aligned;
    const datasets = [];
    lines.forEach(l => {
      const isHidden = hidden.includes(l.name);
      datasets.push({
        label: l.name, data: l.values, backgroundColor: colorOf[l.name],
        ...lineStyle(l.name, highlight),
        tension: 0, pointRadius: 0, pointHoverRadius: 3, fill: false, spanGaps: false, hidden: isHidden,
      });
      if (bandNode === l.name && !isHidden) {
        datasets.push({ label: '__band_max', data: l.max, borderColor: 'transparent', backgroundColor: withAlpha(colorOf[l.name], 0.2), pointRadius: 0, pointHoverRadius: 0, fill: '+1', tension: 0, order: 2 });
        datasets.push({ label: '__band_min', data: l.min, borderColor: 'transparent', backgroundColor: 'transparent', pointRadius: 0, pointHoverRadius: 0, fill: false, tension: 0, order: 2 });
      }
    });
    const visible = lines.filter(l => !hidden.includes(l.name));
    const yMax = axisMax(metric, visible.length ? visible : lines, threshold ?? undefined);

    const annotations = {};
    if (threshold != null && threshold <= yMax) {
      annotations.threshold = {
        type: 'line', yMin: threshold, yMax: threshold, drawTime: 'beforeDatasetsDraw',
        borderColor: isDark ? 'rgba(203,213,225,0.55)' : 'rgba(71,85,105,0.5)', borderWidth: 1, borderDash: [4, 4],
        label: {
          display: true, content: `threshold ${threshold}%`, position: 'start', yAdjust: -9,
          color: theme.tick, backgroundColor: isDark ? 'rgba(15,23,42,0.7)' : 'rgba(255,255,255,0.8)',
          font: { size: 11, weight: '500' }, padding: { x: 4, y: 1 },
        },
      };
    }
    if (showMarkers) {
      Object.assign(annotations, migrationAnnotations(migrationHistory, times, aligned.latestTime, aligned.periodSeconds,
        highlight ? (mig) => mig.source_node === highlight || mig.target_node === highlight : null));
    }

    if (chartRef.current) { try { chartRef.current.destroy(); } catch (e) {} }
    try {
      chartRef.current = new Chart(canvasRef.current.getContext('2d'), {
        type: 'line',
        data: { labels: times.map(t => timeLabel(t, aligned.multiDay)), datasets },
        options: {
          responsive: true, maintainAspectRatio: false, animation: false,
          ...(pixelRatio ? { devicePixelRatio: pixelRatio } : {}),
          interaction: { mode: 'index', intersect: false },
          onClick: (evt, _els, chart) => {
            const near = chart.getElementsAtEventForMode(evt, 'nearest', { intersect: false, axis: 'xy' }, false)
              .map(e => chart.data.datasets[e.datasetIndex])
              .find(d => d && !String(d.label).startsWith('__band_') && !d.hidden);
            if (near) pickRef.current(near.label);
          },
          plugins: {
            legend: { display: false },
            tooltip: {
              ...theme.tooltip,
              filter: (item) => !String(item.dataset.label).startsWith('__band_'),
              itemSort: (a, b) => (b.raw ?? -1) - (a.raw ?? -1),
              callbacks: { label: (ctx) => ` ${ctx.dataset.label}: ${ctx.raw == null ? '—' : ctx.raw + '%'}` },
            },
            annotation: { annotations },
          },
          scales: {
            x: { grid: { color: theme.grid }, ticks: { color: theme.tick, maxTicksLimit: isMobile ? 4 : 7, maxRotation: 0, autoSkipPadding: 12, font: { size: 11 } } },
            y: { min: 0, max: yMax, grid: { color: theme.grid }, ticks: { color: theme.tick, font: { size: 11 }, ...(yMax === 100 ? { stepSize: isMobile ? 25 : 20 } : { maxTicksLimit: isMobile ? 5 : 6 }), callback: (v) => v + '%' } },
          },
        },
      });
    } catch (error) {
      console.error('Error creating node comparison chart:', error);
    }
    return () => { if (chartRef.current) { try { chartRef.current.destroy(); } catch (e) {} chartRef.current = null; } };
  }, [chartReady, sized, aligned, metric, threshold, isDark, isMobile, migrationHistory, showMarkers, bandNode, hiddenKey, highlight, colorOf, pixelRatio]);

  // Hovering a legend item restyles the lines in place (no rebuild).
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const focus = hoverNode || highlight;
    chart.data.datasets.forEach(d => {
      if (String(d.label).startsWith('__band_')) return;
      Object.assign(d, lineStyle(d.label, focus));
    });
    chart.update('none');
  }, [hoverNode]);

  return (
    <div ref={wrapRef} className={`relative w-full ${fill ? 'flex-1 min-h-0' : 'h-[240px] sm:h-[300px]'} cursor-pointer`}>
      <canvas ref={canvasRef} role="img" aria-label={`${ALL_METRICS.find(m => m.key === metric)?.label} for every node over time`}></canvas>
    </div>
  );
}

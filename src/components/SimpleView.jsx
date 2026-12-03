import { X, ChevronRight, Sliders, CheckCircle, AlertTriangle } from './Icons.jsx';
import { useAppStatus } from './AppStatus.jsx';
import { describeDataAge } from '../utils/dataAge.js';
import { DOT, TEXT, LINK, listNames, Dot, Card, Empty, SlotContext, useSlot, CardBoundary } from './simple/parts.jsx';
import { KpisWidget, NodeChartWidget, AutoBannerWidget } from './simple/dashboardWidgets.jsx';
import { LoadWidget, RhythmWidget, TopGuestsWidget, StorageWidget, MemoryMapWidget, MapWidget, fitPx } from './simple/chartWidgets.jsx';
import { attentionItems } from './dashboard/NeedsAttentionStrip.jsx';
import { getStatus, getNextCheck } from './dashboard/AutoStatusPill.jsx';
import { projectedCrossings, checkedHorizon, spanPhrase } from './insights/forecastModel.js';
import { fetchNodeTrends, approveQueuedMove, dismissQueuedMove } from '../api/client.js';
import { runStatusLabel } from '../utils/formatters.js';
import { RunStrip } from './dashboard/RunHistoryDisplay.jsx';
import { Ring, Donut, Spark, DayBars, Legend, STROKE, FILL, FillBox } from './simple/charts.jsx';
import { toNodeSet } from '../utils/nodeCondition.js';
import { failedDiskTargetNote } from '../utils/diskHealth.js';
import { agoText, approvalRow, pendingApprovals } from '../utils/automationStory.js';
import {
  WIDGETS, WIDGET_GROUPS, PRESETS, widgetById, presetLayout, matchingPreset, readLayout, writeLayout,
  toggleWidget, moveWidget, setSpan, setRows, moveWidgetTo, minSpanFor, effectiveSpan, spanForWidth, SPANS, SPAN_LABEL, GRID_COLS, nodeRows, clusterLine, backupTally, recentMoves,
  roomLeft, timelineEvents, eventTime, needsYou,
  readSaved, writeSaved, saveNamed, deleteNamed, matchingSaved, nameProblem, MAX_NAME,
  downsample, movesByDay, backupsByDay, clusterKpis, guestSpread, trackPos,
} from '../utils/simpleView.js';
import { WALL_PANEL, BTN_PRIMARY, BTN_SECONDARY, BTN_DANGER, BTN_ICON, MODAL_OVERLAY, MODAL_CONTAINER, TAP_TARGET, INPUT_FIELD, SELECT_FIELD, BANNER_WARN } from '../utils/designTokens.js';
import { scrollBehavior } from '../utils/motion.js';

const { useState, useEffect, useMemo, useRef, useLayoutEffect } = React;

const GRID_GAP = 16;

const REFRESH_MS = 60000;

// ---------------------------------------------------------------------------
// Widgets
// ---------------------------------------------------------------------------

const pct = (v) => (typeof v === 'number' ? `${Math.round(v)}%` : '—');

/** One headline figure: a gauge (or a number) over a short label. */
function Kpi({ label, children, href }) {
  const body = (
    <>
      {children}
      <span className={`text-[11px] text-center leading-tight ${TEXT.muted}`}>{label}</span>
    </>
  );
  const cls = 'flex flex-col items-center gap-1.5 rounded-xl px-1 py-2 min-w-0';
  return href
    ? <a href={href} className={`${cls} hover:bg-slate-100 dark:hover:bg-slate-700/40`}>{body}</a>
    : <div className={cls}>{body}</div>;
}

/** A big number sized like a Ring, for counts that have no "out of". */
function BigNumber({ value, tone = 'none', sub, size = 64 }) {
  const color = { ok: TEXT.ok, warn: TEXT.warn, bad: TEXT.bad }[tone] || 'text-pb-text dark:text-gray-100';
  return (
    <div className="flex flex-col items-center justify-center leading-none" style={{ width: size, height: size }}>
      <span className={`text-2xl font-bold tabular-nums ${color}`}>{value}</span>
      {sub && <span className={`text-[11px] mt-1 ${TEXT.muted}`}>{sub}</span>}
    </div>
  );
}

/** The snapshot's age when it is older than the collector should allow, else null. */
const staleAgo = (ctx) => {
  const a = describeDataAge(ctx.data?.collected_at, ctx.config?.collection_interval_minutes, ctx.nowMs);
  return a && a.tone !== 'ok' ? a.ago : null;
};

function StatusWidget({ ctx }) {
  const line = clusterLine({
    asOf: staleAgo(ctx),
    nodes: ctx.data?.nodes, guests: ctx.data?.guests,
    attentionCount: ctx.needs.length, badCount: ctx.needs.filter(n => n.tone === 'bad').length,
    automationOn: ctx.automationStatus ? !!ctx.automationStatus.enabled : null,
  });
  const k = clusterKpis(ctx.data?.nodes, ctx.data?.guests, { cpuLimit: ctx.cpuThreshold, memLimit: ctx.memThreshold });
  const moves = ctx.migrations == null ? null : recentMoves(ctx.migrations, ctx.nowMs);
  const movesFailed = moves ? moves.filter(m => !m.ok).length : 0;
  const b = ctx.backups;
  const bTotal = b.good + b.failed.length + b.stale.length + b.none.length;
  const needTone = ctx.needs.some(n => n.tone === 'bad') ? 'bad' : ctx.needs.length ? 'warn' : 'ok';
  return (
    <Card title="Cluster">
      <div className="flex items-start gap-3">
        <Dot tone={line.tone} className="w-3.5 h-3.5 mt-1.5 sm:mt-2" />
        <div className="min-w-0">
          <p className="text-base sm:text-lg font-semibold text-pb-text dark:text-gray-100">{line.text}</p>
          {line.sub && <p className={`text-sm ${TEXT.muted}`}>{line.sub}</p>}
          {/* With the Needs-you card on the page (on a phone it can be far down), a jump to it. */}
          {ctx.needs.length > 0 && ctx.shown?.has('attention') && (
            <button type="button" className={`text-sm ${LINK} inline-flex items-center min-h-[44px] sm:min-h-0`}
              onClick={() => document.querySelector('[data-widget="attention"]')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' })}>
              Show what needs you
            </button>
          )}
          {/* The items themselves, only when the Needs-you card is not on the page to list them. */}
          {ctx.needs.length > 0 && !ctx.shown?.has('attention') && (
            <p className="text-sm mt-0.5 flex flex-wrap gap-x-3 gap-y-1">
              {ctx.needs.slice(0, 3).map(n => (
                <a key={n.id} href={n.href} className={`underline underline-offset-2 decoration-1 ${n.tone === 'bad' ? TEXT.bad : TEXT.warn}`}>{n.text}</a>
              ))}
              {ctx.needs.length > 3 && <span className={TEXT.muted}>and {ctx.needs.length - 3} more</span>}
            </p>
          )}
        </div>
      </div>
      <div className="grid grid-cols-4 sm:grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] gap-1">
        <Kpi label="Nodes up" href="#/dashboard/nodes">
          <Ring value={k.nodesUp} max={Math.max(1, k.nodesTotal)} tone={k.nodesUp < k.nodesTotal ? 'bad' : 'ok'}
            center={`${k.nodesUp}/${k.nodesTotal}`} label="Nodes up" />
        </Kpi>
        <Kpi label="Guests running" href="#/dashboard/guests">
          <Ring value={k.running} max={Math.max(1, k.guestsTotal)} tone="info" center={k.running} sub={`of ${k.guestsTotal}`} label="Guests running" />
        </Kpi>
        <Kpi label="CPU, average" href="#/dashboard/nodes">
          <Ring value={k.cpu} tone={k.cpuTone} limit={ctx.cpuThreshold} label="Average CPU" />
        </Kpi>
        <Kpi label="Memory, average" href="#/dashboard/nodes">
          <Ring value={k.mem} tone={k.memTone} limit={ctx.memThreshold} label="Average memory" />
        </Kpi>
        {!ctx.shown?.has('moves') && <Kpi label="Moves, 24 h" href="#/automation/history">
          <BigNumber value={moves == null ? '—' : moves.length} tone={movesFailed ? 'bad' : 'none'} sub={movesFailed ? `${movesFailed} failed` : null} />
        </Kpi>}
        {b.known && !ctx.shown?.has('backups') && (
          <Kpi label="Backed up, 3 days" href="#/dashboard/guests">
            <Donut size={64} stroke={7} small center={b.good} sub={`of ${bTotal}`} label={`${b.good} of ${bTotal} guests backed up in the last 3 days`}
              parts={[{ value: b.good, tone: 'ok' }, { value: b.stale.length, tone: 'warn' }, { value: b.failed.length, tone: 'bad' }, { value: b.none.length, tone: 'none' }]} />
          </Kpi>
        )}
        {!ctx.shown?.has('attention') && (
          <Kpi label="Needs you" href={ctx.needs[0]?.href}>
            <BigNumber value={ctx.needs.length} tone={needTone} />
          </Kpi>
        )}
      </div>
    </Card>
  );
}

function AttentionWidget({ ctx }) {
  const bad = ctx.needs.filter(n => n.tone === 'bad').length;
  const warn = ctx.needs.length - bad;
  return (
    <Card title="Needs you">
      {ctx.needs.length === 0 ? (
        <div className="flex items-center gap-3">
          <CheckCircle size={20} className={`shrink-0 ${TEXT.ok}`} />
          <Empty>Nothing needs you.</Empty>
        </div>
      ) : (
        <>
          <div className="flex gap-2 text-xs">
            {bad > 0 && <span className="px-2 py-0.5 rounded-full bg-red-500/15 text-red-700 dark:text-red-300 font-semibold">{bad} urgent</span>}
            {warn > 0 && <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-800 dark:text-amber-300 font-semibold">{warn} to check</span>}
          </div>
          <ul className="flex flex-col gap-1">
            {ctx.needs.map(n => (
              <li key={n.id}>
                {n.retryScores && ctx.retryNodeScores ? (
                  // An action, not a link: it fetches the scores again in place.
                  <button type="button" onClick={() => ctx.retryNodeScores()} className={`w-full text-left flex items-center gap-2.5 text-sm rounded-md -mx-1.5 px-1.5 py-1 hover:bg-slate-100 dark:hover:bg-slate-700/40 border-l-4 ${n.tone === 'bad' ? 'border-red-500' : 'border-amber-500'} ${TAP_TARGET}`}>
                    <span className="min-w-0 flex-1 text-pb-text dark:text-gray-200">{n.text}</span>
                  </button>
                ) : (
                  <a href={n.href} className={`flex items-center gap-2.5 text-sm rounded-md -mx-1.5 px-1.5 py-1 hover:bg-slate-100 dark:hover:bg-slate-700/40 border-l-4 ${n.tone === 'bad' ? 'border-red-500' : 'border-amber-500'} ${TAP_TARGET}`}>
                    <span className="min-w-0 flex-1 text-pb-text dark:text-gray-200">{n.text}</span>
                    <ChevronRight size={14} className="shrink-0 text-pb-text3 dark:text-pb-text3-dark" />
                  </a>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

function NodeTile({ r, node, ctx }) {
  const day = node?.trend_data?.day;
  const cpu = downsample(day, 'cpu');
  const mem = downsample(day, 'mem');
  const guests = (node?.guests || []).filter(v => ctx.data?.guests?.[v]?.status === 'running').length;
  const state = !r.online ? { t: 'offline', c: TEXT.bad } : r.maintenance ? { t: 'maintenance', c: TEXT.warn } : null;
  return (
    <a href={`#/dashboard/nodes/node/${encodeURIComponent(r.name)}`}
      className="flex flex-col gap-2 rounded-xl border border-pb-border/70 dark:border-slate-700/70 p-2.5 sm:p-3 min-w-0 hover:bg-slate-50 dark:hover:bg-slate-800/40">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-sm sm:text-base font-semibold truncate text-pb-text dark:text-gray-100">{r.name}</span>
        <span className={`text-[11px] shrink-0 ${state ? state.c : TEXT.muted}`}>{state ? state.t : `${guests} running`}</span>
      </div>
      <div className="flex items-center justify-around gap-1">
        <div className="flex flex-col items-center gap-1">
          <Ring value={r.cpu} tone={r.cpuTone} limit={ctx.cpuThreshold} size={54} label={`${r.name} CPU`} />
          <span className={`text-[11px] ${TEXT.muted}`}>CPU</span>
        </div>
        <div className="flex flex-col items-center gap-1">
          <Ring value={r.mem} tone={r.memTone} limit={ctx.memThreshold} size={54} label={`${r.name} memory`} />
          <span className={`text-[11px] ${TEXT.muted}`}>Memory</span>
        </div>
      </div>
      {r.online && (
        <div>
          <Spark height={36} label={`${r.name}, last 24 hours`}
            series={[{ values: mem, tone: 'mem', area: 'fill-violet-500/15' }, { values: cpu, tone: 'cpu' }]} />
          <div className={`flex justify-between text-[11px] ${TEXT.muted}`}><span>24 h ago</span><span>now</span></div>
        </div>
      )}
    </a>
  );
}

function NodesWidget({ ctx }) {
  const rows = nodeRows(ctx.data?.nodes, { cpuLimit: ctx.cpuThreshold, memLimit: ctx.memThreshold, maintenanceNodes: ctx.maintenanceNodes });
  return (
    <Card title="Nodes" href="#/dashboard/nodes">
      {rows.length === 0 ? <Empty>No node data yet.</Empty> : (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(9.5rem,1fr))] gap-2 sm:gap-3">
            {rows.map(r => <NodeTile key={r.name} r={r} node={ctx.data.nodes[r.name]} ctx={ctx} />)}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Legend items={[{ tone: 'cpu', text: 'CPU' }, { tone: 'mem', text: 'Memory' }]} />
            <p className={`text-[11px] ${TEXT.muted}`}>Tick on the ring = your limit (CPU {ctx.cpuThreshold}%, memory {ctx.memThreshold}%)</p>
          </div>
        </>
      )}
    </Card>
  );
}

function MovesWidget({ ctx }) {
  const { widthPx } = useSlot();
  if (ctx.migrations == null) return <Card title="Moves" href="#/automation/history"><Empty>{ctx.movesFailed ? "Couldn't load the move history. It is retried every minute." : 'Loading…'}</Empty></Card>;
  const days = movesByDay(ctx.migrations, ctx.nowMs, 7).map(d => {
    const total = d.auto + d.manual + d.failed;
    return {
      ...d,
      parts: [{ value: d.auto, tone: 'info' }, { value: d.manual, tone: 'mem' }, { value: d.failed, tone: 'bad' }],
      text: total === 0 ? 'no moves' : [d.auto && `${d.auto} by automation`, d.manual && `${d.manual} by hand`, d.failed && `${d.failed} failed`].filter(Boolean).join(', '),
    };
  });
  const week = days.reduce((a, d) => a + d.auto + d.manual, 0);
  const weekFailed = days.reduce((a, d) => a + d.failed, 0);
  const moves = recentMoves(ctx.migrations, ctx.nowMs).slice(0, 3);
  return (
    <Card title="Moves" href="#/automation/history">
      <p className="text-pb-text dark:text-gray-100">
        <span className="text-2xl font-bold tabular-nums">{week}</span>
        <span className={`text-sm ${TEXT.muted}`}> {week === 1 ? 'move' : 'moves'} in 7 days</span>
        {weekFailed > 0 && <span className={`text-sm font-medium ${TEXT.bad}`}> · {weekFailed} failed</span>}
      </p>
      {/* A week with no moves gets no chart: empty bars carry nothing. */}
      {days.some(d => d.auto + d.manual + d.failed > 0) && (
        <>
          <FillBox min={fitPx(widthPx, 0.16, 56, 140) + 16}>{() => <DayBars days={days} fill />}</FillBox>
          <Legend items={[{ tone: 'info', text: 'Automation' }, { tone: 'mem', text: 'By hand' }, { tone: 'bad', text: 'Failed' }]} />
        </>
      )}
      {moves.length > 0 && (
        <ul className="flex flex-col gap-1.5 pt-1 border-t border-pb-border/60 dark:border-slate-700/60">
          {moves.map(m => (
            <li key={`${m.vmid}-${m.time}`} className="flex items-baseline gap-2 text-sm min-w-0">
              <Dot tone={m.ok ? 'info' : 'bad'} />
              <span className="min-w-0 flex-1 truncate text-pb-text dark:text-gray-200" title={m.why}><b className="font-semibold">{m.name}</b> {m.from} → {m.to}</span>
              <span className={`text-xs tabular-nums shrink-0 ${TEXT.muted}`}>{eventTime(m.time, ctx.nowMs)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function BackupsWidget({ ctx }) {
  const { widthPx } = useSlot();
  const t = ctx.backups;
  if (!t.known) {
    return <Card title="Backups"><Empty>Backup results haven't been collected yet.</Empty></Card>;
  }
  const total = t.good + t.failed.length + t.stale.length + t.none.length;
  const share = total ? Math.round((t.good / total) * 100) : null;
  const runs = ctx.backupRuns;
  const days = runs && !runs.error ? backupsByDay(runs.runs, ctx.nowMs, 14, runs.recorded_from).map(d => ({
    ...d,
    parts: [{ value: d.ok, tone: 'ok' }, { value: d.failed, tone: 'bad' }],
    text: !d.known ? 'not recorded yet' : d.ok + d.failed === 0 ? 'no backups' : `${d.ok} good${d.failed ? `, ${d.failed} failed` : ''}`,
  })) : null;
  const narrow = (widthPx || 999) < 360;
  return (
    <Card title="Backups" href="#/dashboard/guests">
      <div className={`flex gap-4 ${narrow ? 'flex-col items-start' : 'items-center'}`}>
        <Donut size={92} center={share == null ? '—' : `${share}%`} sub="backed up" label={`${t.good} of ${total} guests backed up in the last 3 days`}
          parts={[{ value: t.good, tone: 'ok' }, { value: t.stale.length, tone: 'warn' }, { value: t.failed.length, tone: 'bad' }, { value: t.none.length, tone: 'none' }]} />
        <ul className="flex flex-col gap-1 text-sm min-w-0">
          <li className="flex items-center gap-2"><Dot tone="ok" /><span className="tabular-nums font-semibold">{t.good}</span><span className={TEXT.muted}>in the last 3 days</span></li>
          {t.failed.length > 0 && <li className="flex items-center gap-2 min-w-0"><Dot tone="bad" /><span className="tabular-nums font-semibold">{t.failed.length}</span><span className={`truncate ${TEXT.bad}`}>failed: {listNames(t.failed)}</span></li>}
          {t.stale.length > 0 && <li className="flex items-center gap-2 min-w-0"><Dot tone="warn" /><span className="tabular-nums font-semibold">{t.stale.length}</span><span className={`truncate ${TEXT.muted}`}>older: {listNames(t.stale)}</span></li>}
          {t.none.length > 0 && <li className="flex items-center gap-2 min-w-0"><Dot tone="none" /><span className="tabular-nums font-semibold">{t.none.length}</span><span className={`truncate ${TEXT.muted}`}>none: {listNames(t.none)}</span></li>}
        </ul>
      </div>
      {days && (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className={`text-[11px] mb-1 ${TEXT.muted}`}>Backups per day, 14 days</div>
          <FillBox min={fitPx(narrow ? 0 : widthPx, 0.12, 44, 110) + 16}>{() => <DayBars days={days} showEvery={2} fill />}</FillBox>
        </div>
      )}
    </Card>
  );
}

const METRIC_NAME = { cpu: 'CPU', memory: 'Memory', iowait: 'IO wait' };
const METRIC_TONE = { cpu: 'cpu', memory: 'mem', iowait: 'warn' };

/** History (solid), the trend from now (dashed) and the limit, on one day axis. */
function ForecastLine({ forecast, metric, height = 72 }) {
  const hist = forecast?.history || [];
  const proj = forecast?.projection || [];
  if (hist.length < 2) return null;
  const x0 = hist[0][0];
  const x1 = Math.max(0.5, ...proj.map(p => p[0]));
  const W = 100, H = height;
  const X = (d) => ((d - x0) / (x1 - x0)) * W;
  const Y = (v) => H - (Math.max(0, Math.min(100, v)) / 100) * (H - 2) - 1;
  const line = (pts) => pts.map(([d, v]) => `${X(d).toFixed(2)},${Y(v).toFixed(2)}`).join(' ');
  const tone = METRIC_TONE[metric] || 'cpu';
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full block" style={{ height }} role="img"
        aria-label={`${METRIC_NAME[metric] || metric}: history and trend to the ${forecast.limit}% limit`}>
        <polygon points={`${X(hist[0][0])},${H} ${line(hist)} ${X(hist[hist.length - 1][0])},${H}`} className={tone === 'mem' ? 'fill-violet-500/15' : 'fill-sky-500/15'} />
        <line x1={X(0)} x2={X(0)} y1="0" y2={H} strokeWidth="1" vectorEffect="non-scaling-stroke" className="stroke-slate-300 dark:stroke-slate-600" />
        {typeof forecast.limit === 'number' && (
          <line x1="0" x2={W} y1={Y(forecast.limit)} y2={Y(forecast.limit)} strokeWidth="1" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" className="stroke-red-500/80" />
        )}
        <polyline points={line(hist)} fill="none" strokeWidth="1.5" vectorEffect="non-scaling-stroke" className={STROKE[tone]} />
        {proj.length > 1 && <polyline points={line(proj)} fill="none" strokeWidth="1.5" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" className={STROKE[tone]} />}
      </svg>
      <div className={`relative h-3.5 text-[11px] tabular-nums ${TEXT.muted}`}>
        <span className="absolute left-0">{Math.round(-x0)} d ago</span>
        <span className="absolute -translate-x-1/2" style={{ left: `${X(0)}%` }}>now</span>
        <span className="absolute right-0">+{Math.round(x1)} d</span>
      </div>
    </div>
  );
}

function ForecastWidget({ ctx: pageCtx }) {
  const ctx = { ...pageCtx, widthPx: useSlot().widthPx };
  const tr = ctx.trends;
  let body;
  if (tr === undefined) body = <Empty>Checking…</Empty>;
  else if (!tr || tr.error) body = <Empty>Forecasts aren't available right now.</Empty>;
  else {
    const items = projectedCrossings(tr);
    // Nodes already over a limit (Needs you lists them); the empty state must not read as all clear.
    const overNow = ctx.needs.filter(n => String(n.id).startsWith('over-')).map(n => n.id.slice(5));
    const horizon = spanPhrase(checkedHorizon(tr).days);
    const first = items[0];
    const days = (c) => (c.days == null ? null : Math.max(1, Math.round(c.days)));
    body = !first ? (
      <div className="flex items-center gap-3">
        {overNow.length
          ? <AlertTriangle size={20} className={`shrink-0 ${TEXT.warn}`} />
          : <CheckCircle size={20} className={`shrink-0 ${TEXT.ok}`} />}
        <Empty>{(() => {
          return overNow.length
            ? `${overNow.join(", ")} ${overNow.length === 1 ? 'is' : 'are'} already over a limit; no node is rising toward one in the next ${horizon}.`
            : `No node is heading for a limit in the next ${horizon}.`;
        })()}</Empty>
      </div>
    ) : (
      <>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-sm text-pb-text dark:text-gray-200"><b className="font-semibold">{first.node}</b> {METRIC_NAME[first.metric] || first.metric}</span>
          <span className={`text-sm font-semibold ${first.kind === 'over' || (days(first) ?? 99) <= 7 ? TEXT.bad : TEXT.warn}`}>
            {first.kind === 'over' ? (days(first) != null ? `over limit · full in ~${days(first)} d` : 'over limit, rising') : `limit in ~${days(first)} d`}
            {first.rough && <span className={`font-normal ${TEXT.muted}`}> (rough)</span>}
          </span>
        </div>
        <FillBox min={fitPx(ctx.widthPx, 0.2, 72, 180) + 14}>{(h) => <ForecastLine forecast={first.forecast} metric={first.metric} height={h - 14} />}</FillBox>
        <Legend items={[{ tone: METRIC_TONE[first.metric] || 'cpu', text: 'History, then trend (dashed)' }, { tone: 'bad', text: `${first.limit}% limit` }]} />
        {items.length > 1 && (
          <ul className="flex flex-col gap-1 text-sm pt-1 border-t border-pb-border/60 dark:border-slate-700/60">
            {items.slice(1, 4).map(c => (
              <li key={`${c.node}-${c.metric}`} className="flex items-center gap-2">
                <Dot tone={c.kind === 'over' || (days(c) ?? 99) <= 7 ? 'bad' : 'warn'} />
                <span className="flex-1 min-w-0 truncate text-pb-text dark:text-gray-200"><b className="font-semibold">{c.node}</b> {METRIC_NAME[c.metric] || c.metric}</span>
                <span className={`text-xs tabular-nums ${TEXT.muted}`}>{c.kind === 'over' ? 'over now' : `~${days(c)} d`}</span>
              </li>
            ))}
          </ul>
        )}
      </>
    );
  }
  return <Card title="Coming up" href="#/insights">{body}</Card>;
}

/** The automation status couldn't load: say so with Retry instead of a verdict. */
function StatusFailed({ title }) {
  const { automationStatusError, retryAutomationStatus } = useAppStatus();
  return (
    <Card title={title} href="#/automation">
      <div className="flex items-center gap-2.5">
        <Dot tone="bad" />
        <span className={`text-sm ${TEXT.bad}`}>Couldn't load the automation status{automationStatusError ? ` (${automationStatusError})` : ''}.</span>
      </div>
      {retryAutomationStatus && (
        <div><button type="button" onClick={retryAutomationStatus} className={`${BTN_SECONDARY} ${TAP_TARGET} text-xs`}>Retry</button></div>
      )}
    </Card>
  );
}

function AutomationWidget({ ctx }) {
  const { automationStatusError } = useAppStatus();
  const st = ctx.automationStatus;
  if (automationStatusError && !st) return <StatusFailed title="Automation" />;
  const s = getStatus(st);
  const last = st?.state?.last_run;
  const lastLabel = last && typeof last === 'object' ? runStatusLabel(last) : null;
  const next = st?.enabled ? getNextCheck(st) : null;
  const old = staleAgo(ctx);
  // Automation decides from the collected snapshot, so an old one is worth saying here.
  const overdue = typeof next === 'string' && next.startsWith('overdue');
  const tone = !st?.enabled ? 'none' : s.color === 'green' && !old && !overdue ? 'ok' : 'warn';
  const runs = ctx.runHistory?.length ? ctx.runHistory : (last && typeof last === 'object' ? [last] : []);
  return (
    <Card title="Automation" href="#/automation">
      <div className="flex items-center gap-2.5">
        <Dot tone={tone} />
        <span className="text-xl font-bold text-pb-text dark:text-gray-100">{s.label}</span>
      </div>
      <p className={`text-sm ${TEXT.muted}`}>
        {[
          lastLabel ? `Last check ${agoText(last.timestamp)}: ${lastLabel.label.toLowerCase()}` : 'No check yet',
          next ? (next === 'now' ? 'next check now' : next.startsWith('every') ? `checks ${next}`
            : next.startsWith('overdue') ? `next check ${next}` : `next in ${next}`) : null,
        ].filter(Boolean).join(' · ')}
      </p>
      {st?.enabled && old && (
        <p className={`text-sm ${TEXT.warn}`}>Its checks use the collected data, which is from {old}.</p>
      )}
      {st?.enabled && runs.length > 0 && (
        <div>
          <div className={`text-[11px] mb-1 ${TEXT.muted}`}>Checks, last 24 h (tap one)</div>
          <RunStrip runs={runs} ctx={{ now: new Date(ctx.nowMs) }} />
        </div>
      )}
    </Card>
  );
}

function ApprovalsWidget({ ctx }) {
  const { automationStatusError } = useAppStatus();
  const st = ctx.automationStatus;
  const items = pendingApprovals(st?.approval_queue).map(e => ({ ...approvalRow(e), disk: failedDiskTargetNote(ctx.data?.nodes, e?.target_node) }));
  const [busy, setBusy] = useState({});
  const [msg, setMsg] = useState(null);
  const [asking, setAsking] = useState(null); // vmid whose Approve is waiting for the second tap
  const dry = !!st?.dry_run;
  const act = async (vmid, action) => {
    setAsking(null);
    setBusy(b => ({ ...b, [vmid]: action }));
    const r = action === 'approve' ? await approveQueuedMove(vmid) : await dismissQueuedMove(vmid);
    setBusy(b => { const n = { ...b }; delete n[vmid]; return n; });
    setMsg(r?.error ? { bad: true, text: r.message } : (r?.message ? { text: r.message } : null));
    ctx.fetchAutomationStatus?.();
  };
  if (automationStatusError && !st) return <StatusFailed title="Waiting for approval" />;
  return (
    <Card title="Waiting for approval" href="#/automation">
      {st?.mode !== 'semi' && items.length === 0 ? <Empty>Automation isn't asking for approval (it's not in semi-automatic mode).</Empty>
        : items.length === 0 ? <Empty>Nothing waiting.</Empty> : (
          <ul className="flex flex-col gap-3">
            {items.map(it => (
              <li key={it.vmid} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="text-pb-text dark:text-gray-200"><b className="font-semibold">{it.name}</b> {it.route}</div>
                  <div className={`text-xs ${TEXT.muted}`}>{it.why}</div>
                  {it.disk && <div className={`text-xs ${TEXT.bad}`}>{it.disk}</div>}
                </div>
                {ctx.canMigrate && !dry && asking !== it.vmid && (
                  <div className="flex gap-2 shrink-0">
                    <button type="button" disabled={!!busy[it.vmid]} onClick={() => setAsking(it.vmid)} className={`${BTN_PRIMARY} ${TAP_TARGET} text-xs`}>
                      {busy[it.vmid] === 'approve' ? 'Approving…' : 'Approve'}
                    </button>
                    <button type="button" disabled={!!busy[it.vmid]} onClick={() => act(it.vmid, 'dismiss')} className={`${BTN_SECONDARY} ${TAP_TARGET} text-xs`}>
                      {busy[it.vmid] === 'dismiss' ? 'Skipping…' : 'Skip'}
                    </button>
                  </div>
                )}
                {asking === it.vmid && (
                  <div className={`${BANNER_WARN} basis-full flex-wrap text-xs`} role="group" aria-label={`Confirm moving ${it.name}`}>
                    <span className="flex-1 min-w-[10rem]">Move {it.name} now? {it.effect}</span>
                    <div className="flex gap-2">
                      <button type="button" data-confirm-cancel onClick={() => setAsking(null)} className={`${BTN_SECONDARY} ${TAP_TARGET} text-xs`}>Cancel</button>
                      <button type="button" onClick={() => act(it.vmid, 'approve')} className={`${BTN_PRIMARY} ${TAP_TARGET} text-xs`}>Move now</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      {dry && items.length > 0 && <p className={`text-xs ${TEXT.warn}`}>Dry run is on, so approving is off.</p>}
      {!ctx.canMigrate && !dry && items.length > 0 && <p className={`text-xs ${TEXT.muted}`}>The API token is read-only, so approving is off.</p>}
      {msg && <p role={msg.bad ? 'alert' : 'status'} className={`text-xs ${msg.bad ? TEXT.bad : TEXT.muted}`}>{msg.text}</p>}
    </Card>
  );
}

/** The last 24 hours as one track, a mark per event, ticks every 6 hours. */
function DayTrack({ events, nowMs }) {
  return (
    <div className="relative h-8" role="img" aria-label={`${events.length} events in the last 24 hours`}>
      <div className="absolute left-0 right-0 top-3 h-1.5 rounded-full bg-slate-100 dark:bg-slate-700/60" />
      {[0, 0.25, 0.5, 0.75, 1].map(f => (
        <span key={f} className={`absolute top-5 text-[11px] tabular-nums ${TEXT.muted} ${f === 0 ? '' : f === 1 ? '-translate-x-full' : '-translate-x-1/2'}`}
          style={{ left: `${f * 100}%` }}>{f === 1 ? 'now' : `-${Math.round((1 - f) * 24)} h`}</span>
      ))}
      {events.map((e, i) => (
        <span key={i} title={e.text} className={`absolute top-2 w-3.5 h-3.5 -translate-x-1/2 rounded-full ring-2 ring-white dark:ring-slate-900 ${DOT[e.tone] || DOT.none}`}
          style={{ left: `${trackPos(e.time, nowMs) * 100}%` }} />
      ))}
    </div>
  );
}

function TimelineWidget({ ctx }) {
  const all = timelineEvents({ migrations: ctx.migrations, guests: ctx.data?.guests, nowMs: ctx.nowMs });
  const ev = all.slice(0, 8);
  return (
    <Card title="What happened, last 24 h" href="#/automation/history" linkText="History">
      {ctx.migrations == null ? <Empty>{ctx.movesFailed ? "Couldn't load the move history. It is retried every minute." : 'Loading…'}</Empty> : all.length === 0 ? <Empty>Nothing happened in the last 24 hours.</Empty> : (
        <>
          <DayTrack events={all} nowMs={ctx.nowMs} />
          <ol className="flex flex-col">
            {ev.map((e, i) => (
              <li key={`${e.time}-${i}`} className="grid grid-cols-[3.75rem_0.75rem_minmax(0,1fr)] gap-2.5 text-sm py-1.5">
                <span className={`text-xs tabular-nums pt-0.5 ${TEXT.muted}`}>{eventTime(e.time, ctx.nowMs)}</span>
                <span className="relative flex justify-center">
                  {i < ev.length - 1 && <span aria-hidden="true" className="absolute top-3 -bottom-3 w-px bg-slate-200 dark:bg-slate-700" />}
                  <Dot tone={e.tone} className="mt-1 relative" />
                </span>
                <a href={e.href} className="min-w-0 hover:underline">
                  <div className="text-pb-text dark:text-gray-200">{e.text}</div>
                  {e.detail && <div className={`text-xs truncate ${TEXT.muted}`} title={e.detail}>{e.detail}</div>}
                </a>
              </li>
            ))}
          </ol>
        </>
      )}
    </Card>
  );
}

function CapacityWidget({ ctx }) {
  const r = roomLeft(ctx.data?.nodes, { memLimit: ctx.memThreshold, maintenanceNodes: ctx.maintenanceNodes });
  const rows = nodeRows(ctx.data?.nodes, { cpuLimit: ctx.cpuThreshold, memLimit: ctx.memThreshold, maintenanceNodes: ctx.maintenanceNodes });
  const fit = new Map((r?.per || []).map(p => [p.name, p.fit]));
  return (
    <Card title="Room left" href="#/insights">
      {!r ? <Empty>No memory limit set.</Empty> : (
        <>
          <p className="text-pb-text dark:text-gray-100">
            <span className="text-2xl font-bold tabular-nums">{r.count}</span>
            <span className={`text-sm ${TEXT.muted}`}> more {r.sizeGb} GB guests fit under {r.memLimit}% memory</span>
          </p>
          <div className="flex flex-col gap-2">
            {rows.map(n => (
              <div key={n.name} className="grid grid-cols-[minmax(0,4.5rem)_minmax(0,1fr)_2.5rem] items-center gap-2 text-xs">
                <span className="truncate font-semibold text-pb-text dark:text-gray-200">{n.name}</span>
                <div className="relative h-3 rounded bg-slate-100 dark:bg-slate-700/60">
                  {n.mem != null && <div className={`absolute inset-y-0 left-0 rounded ${FILL[n.memTone]}`} style={{ width: `${Math.min(100, n.mem)}%` }} />}
                  <span aria-hidden="true" className="absolute -top-0.5 -bottom-0.5 w-0.5 bg-pb-text dark:bg-gray-200" style={{ left: `${r.memLimit}%` }} />
                </div>
                <span className={`text-right tabular-nums ${TEXT.muted}`} title={`${r.sizeGb} GB guests that still fit`}>
                  {fit.has(n.name) ? `+${fit.get(n.name)}` : '—'}
                </span>
              </div>
            ))}
          </div>
          <p className={`text-[11px] ${TEXT.muted}`}>Bar = memory used; line = your {r.memLimit}% limit; number = guests that still fit.</p>
        </>
      )}
    </Card>
  );
}

function GuestsWidget({ ctx }) {
  const { widthPx } = useSlot();
  const rows = guestSpread(ctx.data?.nodes, ctx.data?.guests);
  const max = Math.max(1, ...rows.map(r => r.running + r.stopped));
  const running = rows.reduce((a, r) => a + r.running, 0);
  const stopped = rows.reduce((a, r) => a + r.stopped, 0);
  return (
    <Card title="Guests" href="#/dashboard/guests">
      <div className={`flex gap-4 ${(widthPx || 999) < 360 ? 'flex-col items-stretch' : 'items-center'}`}>
        <Donut size={80} stroke={10} center={running + stopped} sub="guests" label={`${running} running, ${stopped} stopped`}
          parts={[{ value: running, tone: 'info' }, { value: stopped, tone: 'none' }]} />
        <div className="flex flex-col gap-1.5 flex-1 min-w-0">
          {rows.map(r => (
            <div key={r.name} className="grid grid-cols-[minmax(0,4.5rem)_minmax(0,1fr)_2rem] items-center gap-2 text-xs">
              <span className="truncate font-semibold text-pb-text dark:text-gray-200">{r.name}</span>
              <div className="flex h-3 rounded overflow-hidden bg-slate-100 dark:bg-slate-700/60">
                <span className={FILL.info} style={{ width: `${(r.running / max) * 100}%` }} />
                <span className={FILL.none} style={{ width: `${(r.stopped / max) * 100}%` }} />
              </div>
              <span className={`text-right tabular-nums ${TEXT.muted}`}>{r.running + r.stopped}</span>
            </div>
          ))}
        </div>
      </div>
      <Legend items={[{ tone: 'info', text: `${running} running` }, { tone: 'none', text: `${stopped} stopped` }]} />
    </Card>
  );
}

function MaintenanceWidget({ ctx }) {
  const nodes = ctx.data?.nodes || {};
  const maint = toNodeSet(ctx.maintenanceNodes);
  const names = Object.keys(nodes).filter(n => maint.has(n)).sort();
  return (
    <Card title="Maintenance" href="#/dashboard/nodes">
      {names.length === 0 ? <Empty>No node in maintenance.</Empty> : (
        <ul className="flex flex-col gap-1.5 text-sm">
          {names.map(n => {
            const left = (nodes[n].guests || []).filter(v => ctx.data?.guests?.[v]?.status === 'running').length;
            return (
              <li key={n} className="flex items-center gap-2.5">
                <Dot tone={left === 0 ? 'ok' : 'warn'} />
                <span className="text-pb-text dark:text-gray-200"><b className="font-semibold">{n}</b> · {left === 0 ? 'empty, ready for work' : `${left} running guest${left === 1 ? '' : 's'} still on it`}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

const RENDER = {
  status: StatusWidget, attention: AttentionWidget, nodes: NodesWidget, moves: MovesWidget,
  backups: BackupsWidget, forecast: ForecastWidget, automation: AutomationWidget,
  approvals: ApprovalsWidget, timeline: TimelineWidget, capacity: CapacityWidget,
  maintenance: MaintenanceWidget, guests: GuestsWidget,
  load: LoadWidget, map: MapWidget, kpis: KpisWidget, nodechart: NodeChartWidget, autobanner: AutoBannerWidget, rhythm: RhythmWidget, topguests: TopGuestsWidget, storage: StorageWidget, memmap: MemoryMapWidget,
};

// ---------------------------------------------------------------------------
// Customize dialog
// ---------------------------------------------------------------------------

const CHIP = 'px-3 py-1 min-h-[44px] sm:min-h-0 rounded-full text-sm border';
const CHIP_ON = 'border-blue-500 text-blue-700 bg-blue-50 dark:text-blue-300 dark:bg-blue-500/15';
const CHIP_OFF = 'border-pb-border dark:border-slate-600 text-pb-text dark:text-gray-200';

/** Save the current layout under a name; an existing name is replaced. */
function SaveAs({ layout, saved, setSaved, current }) {
  const [name, setName] = useState(current || '');
  const [msg, setMsg] = useState(null);
  // Picking a saved layout fills its name in, so changing it and saving
  // replaces it; editing the layout keeps whatever name is in the field.
  useEffect(() => { if (current) setName(current); }, [current]);
  const problem = nameProblem(name);
  const exists = !problem && saved.some(x => x.name.trim().toLowerCase() === name.trim().toLowerCase());
  const submit = (e) => {
    e.preventDefault();
    if (problem) { setMsg({ bad: true, text: problem }); return; }
    if (layout.length === 0) { setMsg({ bad: true, text: 'Pick at least one widget first.' }); return; }
    setSaved(saveNamed(saved, name, layout));
    setMsg({ text: exists ? `Replaced "${name.trim()}".` : `Saved as "${name.trim()}".` });
  };
  return (
    <form onSubmit={submit} className="mb-4">
      <label htmlFor="sv-save-name" className="block text-xs font-semibold uppercase tracking-wider mb-1.5 text-pb-text2 dark:text-gray-400">Save this layout as</label>
      <div className="flex gap-2">
        <input id="sv-save-name" type="text" value={name} maxLength={MAX_NAME} placeholder="e.g. Wall screen, Phone, Morning check"
          onChange={(e) => { setName(e.target.value); setMsg(null); }} className={`${INPUT_FIELD} min-w-0 flex-1`} />
        <button type="submit" className={`${BTN_SECONDARY} ${TAP_TARGET} text-sm shrink-0`}>{exists ? 'Replace' : 'Save'}</button>
      </div>
      {msg && <p role="status" className={`text-xs mt-1.5 ${msg.bad ? TEXT.bad : TEXT.ok}`}>{msg.text}</p>}
    </form>
  );
}

function CustomizeDialog({ layout, setLayout, saved, setSaved, onClose }) {
  const picked = new Map(layout.map((x, i) => [x.id, i]));
  const preset = matchingPreset(layout);
  const savedName = matchingSaved(layout, saved);
  // A saved layout is deleted only after a second, deliberate tap.
  const [askDelete, setAskDelete] = useState(null);
  const iconBtn = 'w-11 h-11 sm:w-8 sm:h-8 rounded-md border border-pb-border dark:border-slate-600 bg-pb-surface2 dark:bg-slate-800 text-sm disabled:opacity-30';
  return (
    <div className={MODAL_OVERLAY} onClick={onClose}>
      <div className={`${MODAL_CONTAINER} max-w-lg flex flex-col !overflow-hidden`} onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Customize the overview">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-lg font-bold text-pb-text dark:text-white">Customize</h3>
          <button type="button" onClick={onClose} aria-label="Close" className={`${BTN_ICON} !border-0`}><X size={18} /></button>
        </div>
        <p className={`text-sm mb-3 ${TEXT.muted}`}>Saved in this browser only, so a wall screen and a phone can differ.</p>
        <div className="flex flex-wrap gap-2 mb-3" role="group" aria-label="Presets">
          {PRESETS.map(p => (
            <button key={p.id} type="button" aria-pressed={preset === p.id} onClick={() => setLayout(presetLayout(p.id))}
              className={`${CHIP} ${preset === p.id ? CHIP_ON : CHIP_OFF}`}>
              {p.label}
            </button>
          ))}
        </div>
        {saved.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-3" role="group" aria-label="Saved layouts">
            {saved.map(x => (
              <span key={x.name} className={`inline-flex items-center rounded-full border ${savedName === x.name ? CHIP_ON : CHIP_OFF}`}>
                <button type="button" aria-pressed={savedName === x.name} onClick={() => setLayout(x.layout.map(it => ({ ...it })))}
                  className={`pl-3 pr-1.5 py-1 text-sm max-w-[12rem] truncate ${TAP_TARGET}`}>{x.name}</button>
                <button type="button" onClick={() => setAskDelete(x.name)} aria-label={`Delete saved layout ${x.name}`} title="Delete"
                  className={`px-2.5 py-1 opacity-60 hover:opacity-100 ${TAP_TARGET}`}><X size={12} /></button>
              </span>
            ))}
            {askDelete && (
              <div className={`${BANNER_WARN} basis-full flex-wrap text-xs`} role="group" aria-label={`Confirm deleting ${askDelete}`}>
                <span className="flex-1 min-w-[10rem]">Delete the saved layout "{askDelete}"? This can't be undone.</span>
                <div className="flex gap-2">
                  <button type="button" data-confirm-cancel onClick={() => setAskDelete(null)} className={`${BTN_SECONDARY} ${TAP_TARGET} text-xs`}>Cancel</button>
                  <button type="button" onClick={() => { setSaved(deleteNamed(saved, askDelete)); setAskDelete(null); }} className={`${BTN_DANGER} ${TAP_TARGET} text-xs`}>Delete</button>
                </div>
              </div>
            )}
          </div>
        )}
        <SaveAs layout={layout} saved={saved} setSaved={setSaved} current={savedName} />
        <div className="flex flex-col min-h-[8rem] flex-1 overflow-y-auto -mx-1 border-t border-pb-border/60 dark:border-slate-700/60">
        {[{ title: `On the page (${layout.length})`, ids: layout.map(x => x.id) },
          ...WIDGET_GROUPS.map(g => ({ title: g.label, ids: WIDGETS.filter(w => w.group === g.id && !picked.has(w.id)).map(w => w.id) }))]
          .filter(sec => sec.ids.length > 0).map(sec => (
        <section key={sec.title} className="pt-2">
        <h4 className={`px-1 text-xs font-semibold ${TEXT.muted}`}>{sec.title}</h4>
        <ul className="flex flex-col">
          {sec.ids.map(id => {
            const w = widgetById(id);
            const idx = picked.get(id);
            const on = idx !== undefined;
            return (
              <li key={id} className="flex items-center gap-3 px-1 py-2 border-b border-pb-border/60 dark:border-slate-700/60 last:border-b-0">
                <input type="checkbox" id={`sw-${id}`} checked={on} onChange={() => setLayout(toggleWidget(layout, id))} className="w-4 h-4 accent-blue-600" />
                <label htmlFor={`sw-${id}`} className="min-w-0 flex-1 cursor-pointer">
                  <div className="text-sm text-pb-text dark:text-gray-200">{w.name}</div>
                  <div className={`text-xs ${TEXT.muted}`}>{w.desc}</div>
                </label>
                {on && (
                  <div className="flex gap-1 shrink-0">
                    <button type="button" className={iconBtn} disabled={idx === 0} onClick={() => setLayout(moveWidget(layout, id, -1))} aria-label={`Move ${w.name} up`}>↑</button>
                    <button type="button" className={iconBtn} disabled={idx === layout.length - 1} onClick={() => setLayout(moveWidget(layout, id, 1))} aria-label={`Move ${w.name} down`}>↓</button>
                    <select value={layout[idx].span} onChange={(e) => setLayout(setSpan(layout, id, Number(e.target.value)))}
                      aria-label={`Size of ${w.name}`} title="Share of a row on wide screens"
                      className="hidden md:block h-8 rounded-md border border-pb-border dark:border-slate-600 bg-pb-surface2 dark:bg-slate-800 text-sm px-1">
                      {SPANS.map(x => <option key={x} value={x}>{SPAN_LABEL[x]}</option>)}
                    </select>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        </section>
        ))}
        </div>
        <div className="flex justify-end pt-3 shrink-0">
          <button type="button" onClick={onClose} className={`${BTN_PRIMARY} ${TAP_TARGET}`}>Done</button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

/**
 * Simple view (#/simple): only whether the cluster is fine, what it did and
 * what needs you, as widgets the viewer picks. Every widget links to the
 * full page it summarizes.
 */
export default function SimpleView({
  data, config, nodeScores, nodeScoresError, maintenanceNodes,
  cpuThreshold, memThreshold, iowaitThreshold,
  automationStatus, fetchAutomationStatus, runHistory, canMigrate, API_BASE,
  retryNodeScores,
  recommendations, guestsMigrating, migrationProgress, completedMigrations,
  automationConfig, recommendationData, migrationHistory, chartJsLoaded, loadChartJs,
}) {
  const [layout, setLayoutState] = useState(readLayout);
  const setLayout = (l) => { setLayoutState(l); writeLayout(l); };
  const [saved, setSavedState] = useState(readSaved);
  const setSaved = (list) => { setSavedState(list); writeSaved(list); };
  const currentPreset = matchingPreset(layout);
  const currentSaved = matchingSaved(layout, saved);
  const current = currentSaved ? `saved:${currentSaved}` : currentPreset ? `preset:${currentPreset}` : 'custom';
  const pickLayout = (v) => {
    if (v.startsWith('preset:')) setLayout(presetLayout(v.slice(7)));
    else if (v.startsWith('saved:')) {
      const x = saved.find(it => it.name === v.slice(6));
      if (x) setLayout(x.layout.map(it => ({ ...it })));
    }
  };
  const [customizing, setCustomizing] = useState(false);
  const [arrange, setArrange] = useState(false);
  const [dragId, setDragId] = useState(null);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  // The grid's width decides the narrowest size a widget may take there.
  const gridRef = useRef(null);
  const [gridPx, setGridPx] = useState(0);
  useLayoutEffect(() => {
    const el = gridRef.current;
    if (!el) return undefined;
    const measure = () => setGridPx(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!data, layout.length > 0]);
  const minSpan = minSpanFor(gridPx, GRID_GAP);
  const colPx = gridPx ? (gridPx - GRID_GAP * (GRID_COLS - 1)) / GRID_COLS : 0;

  // Drag a card by its grip: it moves before or after the card under the
  // pointer, live; the layout is saved when the pointer is let go.
  const startDrag = (id) => (e) => {
    e.preventDefault();
    setDragId(id);
    let last = null;
    const move = (ev) => {
      if (ev.clientY < 70) window.scrollBy(0, -18);
      else if (ev.clientY > window.innerHeight - 70) window.scrollBy(0, 18);
      const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-widget]');
      const target = el?.dataset.widget;
      if (!target || target === id) return;
      const r = el.getBoundingClientRect();
      const fullRow = gridRef.current && r.width > gridRef.current.clientWidth * 0.9;
      const after = fullRow ? ev.clientY > r.top + r.height / 2 : ev.clientX > r.left + r.width / 2;
      const key = `${target}:${after}`;
      if (key === last) return;
      last = key;
      setLayoutState(l => moveWidgetTo(l, id, target, after));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      setDragId(null);
      writeLayout(layoutRef.current);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // Drag a card's right edge: its width snaps to the nearest allowed size.
  const startResize = (id) => (e) => {
    e.preventDefault();
    const card = e.currentTarget.closest('[data-widget]');
    const left = card.getBoundingClientRect().left;
    const move = (ev) => {
      const span = spanForWidth(ev.clientX - left, gridRef.current?.clientWidth || gridPx, GRID_GAP, minSpan);
      setLayoutState(l => (l.find(x => x.id === id)?.span === span ? l : setSpan(l, id, span)));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      writeLayout(layoutRef.current);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // Drag a card's bottom edge: it takes as many rows as the pointer reaches,
  // measured in the card's own current row height.
  const startResizeRows = (id) => (e) => {
    e.preventDefault();
    const card = e.currentTarget.closest('[data-widget]');
    const r = card.getBoundingClientRect();
    const rows = layoutRef.current.find(x => x.id === id)?.rows || 1;
    const unit = (r.height + GRID_GAP) / rows;
    const move = (ev) => {
      const n = Math.round((ev.clientY - r.top + GRID_GAP) / unit);
      setLayoutState(l => {
        const next = setRows(l, id, n);
        return (next.find(x => x.id === id)?.rows || 1) === (l.find(x => x.id === id)?.rows || 1) ? l : next;
      });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      writeLayout(layoutRef.current);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const [migrations, setMigrations] = useState(null);
  const [movesFailed, setMovesFailed] = useState(false);
  const [trends, setTrends] = useState(undefined);
  const [backupRuns, setBackupRuns] = useState(null);
  const [nowMs, setNowMs] = useState(Date.now());
  // Ages ("from 12 min ago") tick on every layout, not only ones that load moves.
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), REFRESH_MS);
    return () => clearInterval(t);
  }, []);
  const collectedAt = data?.collected_at;
  const ids = new Set(layout.map(x => x.id));
  const wantsMoves = ids.has('moves') || ids.has('timeline') || ids.has('status');
  const wantsBackupRuns = ids.has('backups');
  const wantsTrends = ids.has('forecast') || ids.has('attention');

  useEffect(() => {
    if (!wantsMoves) return undefined;
    let alive = true;
    const load = () => fetch(`${API_BASE}/automigrate/history?type=migrations&limit=100`)
      .then(r => r.json()).then(j => {
        if (!alive) return;
        // A failed load keeps the last good list; with none yet, the cards say so instead of counting 0.
        if (j.success === false || !Array.isArray(j.migrations)) { setMovesFailed(true); return; }
        setMovesFailed(false); setMigrations(j.migrations);
      })
      .catch(() => { if (alive) setMovesFailed(true); });
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => { alive = false; clearInterval(t); };
  }, [wantsMoves, API_BASE]);

  useEffect(() => {
    if (!wantsTrends) return undefined;
    let alive = true;
    fetchNodeTrends(7, cpuThreshold, memThreshold, { iowaitThreshold, series: ids.has('forecast') })
      .then(r => { if (alive) setTrends(r); });
    return () => { alive = false; };
  }, [wantsTrends, ids.has('forecast'), collectedAt, cpuThreshold, memThreshold, iowaitThreshold]);

  useEffect(() => {
    if (!wantsBackupRuns) return undefined;
    let alive = true;
    fetch(`${API_BASE}/backups/runs?days=14`)
      .then(r => r.json()).then(j => { if (alive) setBackupRuns(j.success ? j : { error: true }); })
      .catch(() => { if (alive) setBackupRuns({ error: true }); });
    return () => { alive = false; };
  }, [wantsBackupRuns, collectedAt, API_BASE]);

  const backups = useMemo(() => backupTally(data?.guests), [data]);
  const crossings = trends && !trends.error ? projectedCrossings(trends) : [];
  const needs = needsYou({
    attention: attentionItems({ data, config, automationStatus, maintenanceNodes, nodeScores, nodeScoresError, thresholds: { cpu: cpuThreshold, mem: memThreshold, iowait: iowaitThreshold } }),
    approvals: pendingApprovals(automationStatus?.approval_queue),
    backups,
    crossings,
  });
  const ctx = {
    shown: ids, data, nowMs, migrations, movesFailed, trends, backups, backupRuns, needs, maintenanceNodes, nodeScoresError,
    cpuThreshold, memThreshold, iowaitThreshold, automationStatus, fetchAutomationStatus, runHistory, canMigrate, retryNodeScores,
    nodeScores, recommendations, guestsMigrating, migrationProgress, completedMigrations,
    config, automationConfig, recommendationData, migrationHistory, chartJsLoaded, loadChartJs,
  };

  return (
    <main id="main" tabIndex={-1} className="max-w-[2200px] mx-auto px-4 py-4 sm:py-6 focus:outline-none">
      <div className="flex items-center justify-between gap-3 mb-4">
        <h1 className="text-lg font-semibold text-pb-text dark:text-gray-100">Overview</h1>
        <div className="flex flex-wrap items-center justify-end gap-2 min-w-0">
          <select aria-label="Layout" value={current} onChange={(e) => pickLayout(e.target.value)} className={`${SELECT_FIELD} ${TAP_TARGET} shrink-0 !w-auto min-w-[7rem] max-w-[10rem] sm:max-w-[14rem] !py-1.5`}>
            {current === 'custom' && <option value="custom">Custom</option>}
            <optgroup label="Presets">
              {PRESETS.map(p => <option key={p.id} value={`preset:${p.id}`}>{p.label}</option>)}
            </optgroup>
            {saved.length > 0 && (
              <optgroup label="Saved">
                {saved.map(x => <option key={x.name} value={`saved:${x.name}`}>{x.name}</option>)}
              </optgroup>
            )}
          </select>
          {layout.length > 0 && (
            <button type="button" onClick={() => setArrange(a => !a)} aria-pressed={arrange}
              className={`${TAP_TARGET} ${arrange ? BTN_PRIMARY : BTN_SECONDARY} text-sm shrink-0`}>
              {arrange ? 'Done' : 'Arrange'}
            </button>
          )}
          <button type="button" onClick={() => setCustomizing(true)} className={`${BTN_SECONDARY} ${TAP_TARGET} text-sm shrink-0`} aria-label="Customize">
            <Sliders size={14} /> <span className="hidden sm:inline">Customize</span>
          </button>
        </div>
      </div>
      {!data ? <Empty>Loading cluster data…</Empty> : layout.length === 0 ? (
        <div className={WALL_PANEL}><Empty>No widgets picked. Use Customize to add some.</Empty></div>
      ) : (
        <>
          {arrange && (
            <p className={`text-xs mb-3 ${TEXT.muted}`}>
              Drag <b>Move</b> to reorder{minSpan < 12 ? ', drag a card’s right edge or tap a size to resize' : ''}. Sizes too narrow for this screen are widened automatically.
            </p>
          )}
          <div ref={gridRef} className="grid"
            style={{ gridTemplateColumns: `repeat(${GRID_COLS}, minmax(0, 1fr))`, gap: GRID_GAP, gridAutoFlow: 'row dense' }}>
            {layout.map(it => {
              const W = RENDER[it.id];
              if (!W) return null;
              const span = effectiveSpan(it.span, minSpan);
              const slot = {
                id: it.id, span, minSpan, rows: span < 12 ? (it.rows || 1) : 1,
                onRows: (n) => setLayout(setRows(layoutRef.current, it.id, n)),
                onResizeRows: startResizeRows(it.id), arrange, dragging: dragId === it.id,
                widthPx: colPx ? span * colPx + (span - 1) * GRID_GAP : null,
                onGrip: startDrag(it.id), onResize: startResize(it.id),
                onStep: (dir) => setLayout(moveWidget(layoutRef.current, it.id, dir)),
                onSize: (x) => setLayout(setSpan(layoutRef.current, it.id, x)),
              };
              return (
                <SlotContext.Provider key={it.id} value={slot}>
                  <CardBoundary title={widgetById(it.id)?.name || it.id}><W ctx={ctx} /></CardBoundary>
                </SlotContext.Provider>
              );
            })}
          </div>
        </>
      )}
      {customizing && <CustomizeDialog layout={layout} setLayout={setLayout} saved={saved} setSaved={setSaved} onClose={() => setCustomizing(false)} />}
    </main>
  );
}

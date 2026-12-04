import {
  Activity, AlertTriangle, MoveRight, Loader, Lock, Check, ChevronLeft, ChevronRight
} from '../Icons.jsx';
import {
  INNER_CARD, BTN_PRIMARY, BTN_SECONDARY, BTN_DANGER,
  PROGRESS_BAR_BG, metricColor, metricTextColor, headroomTextColor, TAP_TARGET, NODE_ROLE } from '../../utils/designTokens.js';
import { nodeRoles } from '../../utils/nodeRoles.js';
import { ioPressureFact } from '../../utils/nodeCondition.js';
import { NodeRoleMarker } from './NodeRoleMarker.jsx';
import MoreInfo from '../MoreInfo.jsx';
import MiniTrendChart from './MiniTrendChart.jsx';
import Section from './CollapsibleSection.jsx';
import DetailPanel, { PeriodChips } from './DetailPanel.jsx';
import { guestMobility } from './guestMobility.js';
import { diskHealthView } from '../../utils/diskHealth.js';
import { ScoreBreakdown } from './ScoreBreakdown.jsx';
import { fetchNodeFailure } from '../../api/client.js';
import { shortVerdict, verdictTone, readStorageMode, ROUTE_PREFIX } from '../insights/failureModel.js';

const { useState, useEffect, useMemo } = React;

const headroomTone = headroomTextColor;

const fmtUptime = (sec) => {
  if (!sec) return null;
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  return d > 0 ? `${d}d` : `${h}h`;
};

const PENALTY_SEGMENTS = [
  { key: 'iowait', label: 'IOWait', color: 'bg-orange-500' },
  { key: 'cpu', label: 'CPU', color: 'bg-red-500' },
  { key: 'memory', label: 'Memory', color: 'bg-blue-500' },
  { key: 'spikes', label: 'Spikes', color: 'bg-purple-500' },
  { key: 'trends', label: 'Trends', color: 'bg-yellow-500' },
];

// Text colour for each guestMobility() verdict in the guest list.
const MOBILITY_TEXT = {
  green: 'text-blue-600 dark:text-blue-300',
  orange: 'text-amber-700 dark:text-amber-400',
  yellow: 'text-amber-700 dark:text-amber-400',
  red: 'text-red-600 dark:text-red-400',
  blue: 'text-indigo-600 dark:text-indigo-300',
  gray: 'text-pb-text2 dark:text-gray-400',
};

// Text colour for the disk health (SMART) lines.
const DISK_TONE = {
  ok: 'text-pb-text2 dark:text-gray-400',
  warn: 'text-amber-700 dark:text-amber-300',
  bad: 'text-red-600 dark:text-red-400',
};

// Text colour for the "If this node fails" line, by simulation status.
const FAILURE_TONE = {
  green: 'text-emerald-700 dark:text-emerald-300',
  yellow: 'text-amber-700 dark:text-amber-300',
  red: 'text-red-700 dark:text-red-300',
  gray: 'text-pb-text dark:text-gray-200',
};

const HATCH = { backgroundImage: 'repeating-linear-gradient(135deg, rgba(100,116,139,0.85) 0 3px, rgba(71,85,105,0.85) 3px 6px)' };

// Highest sample we know of (24h max, 7d max of hourly averages, or now).
const peakOf = (...vals) => Math.max(0, ...vals.filter(v => typeof v === 'number'));

// One load row: bar = now (with an optional hatched unmovable part), then the
// 24h / 7d averages and peak underneath.
function LoadRow({ label, sub, now, avg24, avg7, peak, anchored = 0, limit }) {
  const n = now || 0;
  const a = Math.min(anchored || 0, n);
  return (
    <div className="grid grid-cols-[5.5rem_1fr_3.5rem] items-center gap-x-3 gap-y-0.5">
      <div className="min-w-0 row-span-2 self-start">
        <div className="text-xs font-semibold text-pb-text dark:text-white">{label}</div>
        {sub && <div className="text-[11px] leading-tight text-pb-text2 dark:text-pb-text3-dark">{sub}</div>}
      </div>
      <div className={`${PROGRESS_BAR_BG} flex overflow-hidden`}>
        {a > 0 && <div className="h-full" style={{ width: `${a}%`, ...HATCH }} />}
        <div className={`h-full ${metricColor(n, limit)} ${a > 0 ? '' : 'rounded-full'}`} style={{ width: `${Math.max(0, Math.min(100, n) - a)}%` }} />
      </div>
      <span className={`text-sm font-bold tabular-nums text-right ${metricTextColor(n, limit)}`}>{n.toFixed(1)}%</span>
      <div className="col-start-2 col-span-2 flex gap-3 text-[11px] tabular-nums text-pb-text2 dark:text-gray-400">
        <span>24h <span className="text-pb-text dark:text-gray-200">{(avg24 || 0).toFixed(0)}%</span></span>
        <span>7d <span className="text-pb-text dark:text-gray-200">{(avg7 || 0).toFixed(0)}%</span></span>
        {peak != null && <span title="Highest sample in the last 24h / 7d">peak <span className="text-pb-text dark:text-gray-200">{peak.toFixed(0)}%</span></span>}
      </div>
    </div>
  );
}

// Node trend points for the chosen period, from the RRD series the collector keeps.
function trendFor(trend, period) {
  const pick = (k) => (Array.isArray(trend[k]) ? trend[k] : []);
  if (period === '1h') return pick('hour').length >= 2 ? pick('hour') : pick('day').slice(-60);
  if (period === '7d') return pick('week');
  const day = pick('day');
  if (period === '6h' && day.length) {
    const last = day[day.length - 1].time;
    return day.filter(p => last - p.time <= 6 * 3600);
  }
  return day;
}

const nameList = (names) => names.length <= 1 ? (names[0] || '')
  : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

function NodeFact({ label, children }) {
  return (
    <>
      <dt className="text-pb-text2 dark:text-gray-400 whitespace-nowrap">{label}</dt>
      <dd className="min-w-0 text-pb-text dark:text-gray-200">{children}</dd>
    </>
  );
}

/** "all 9 restart · busiest lyra 80%"; the full sentence is the link title. */
function compactVerdict(res) {
  if (!res || res.status === 'offline') return null;
  const placed = (res.placements || []).length;
  const stuck = (res.cant_restart || []).length;
  const nofit = (res.doesnt_fit || []).length;
  if (!placed && !stuck && !nofit) return 'nothing needs a new home';
  if (nofit) return `${nofit} won't fit${stuck ? `, ${stuck} can't restart` : ''}`;
  if (stuck) return placed ? `${placed} restart, ${stuck} can't` : `${stuck} can't restart`;
  const busiest = res.busiest ? ` · busiest ${res.busiest.node} ${Math.round(res.busiest.mem_after)}% mem` : '';
  return `${placed === 1 ? 'its guest restarts' : `all ${placed} restart`}${busiest}`;
}

export default function NodeDetailPanel({
  selectedNode, setSelectedNode,
  maintenanceNodes,
  canMigrate,
  evacuatingNodes, planningNodes, setPlanningNodes,
  setEvacuationPlan, setPlanNode,
  setError,
  nodeScores, penaltyConfig,
  // The user's CPU / memory limits, so the load bars turn amber where the table's do.
  thresholds,
  API_BASE,
  data, recommendations, guestRecMap, skippedGuests, nodeRoleMap,
  setSelectedGuestDetails, setConfirmMigration,
  // Maintenance mode (server-backed, see useEvacuation)
  setNodeMaintenance, maintenanceSaving,
  automationStatus, automationConfig
}) {
  const [scoringOpen, setScoringOpen] = useState(false);
  const [showStopped, setShowStopped] = useState(false);
  const [period, setPeriod] = useState('24h');
  const [confirmMaint, setConfirmMaint] = useState(false);
  const [maintError, setMaintError] = useState(null);
  const nodeName = selectedNode && selectedNode.name;
  const [failure, setFailure] = useState(null);
  const collectedAt = data && data.collected_at;

  // A different node (or closing) drops any half-finished confirmation.
  useEffect(() => { setConfirmMaint(false); setMaintError(null); setShowStopped(false); }, [nodeName]);

  // "If this node fails" line: the simulation for this node, refreshed per collection.
  useEffect(() => {
    setFailure(null);
    if (!nodeName) return undefined;
    let live = true;
    fetchNodeFailure(nodeName, readStorageMode()).then(res => {
      if (live && res && !res.error && res.node === nodeName) setFailure(res);
    });
    return () => { live = false; };
  }, [nodeName, collectedAt]);

  const skippedByVmid = useMemo(() => {
    const out = {};
    for (const sg of skippedGuests || []) out[String(sg.vmid)] = sg;
    return out;
  }, [skippedGuests]);

  if (!selectedNode) return null;

  // Always read the node from the latest collection, so an open panel refreshes.
  const node = (data && data.nodes && data.nodes[selectedNode.name]) || selectedNode;
  const nodeNames = data && data.nodes ? Object.keys(data.nodes).sort() : [node.name];
  const idx = nodeNames.indexOf(node.name);
  const prevNode = idx > 0 ? nodeNames[idx - 1] : nodeNames[nodeNames.length - 1];
  const nextNode = idx < nodeNames.length - 1 ? nodeNames[idx + 1] : nodeNames[0];
  const goTo = (name) => { if (data?.nodes?.[name]) setSelectedNode(data.nodes[name]); };

  const trend = node.trend_data || {};
  const trendPoints = trendFor(trend, period);
  const nodeGuests = data && data.guests
    ? Object.values(data.guests).filter(g => g.node === node.name)
    : [];
  const recs = Array.isArray(recommendations) ? recommendations : [];
  const movingOff = recs.filter(r => r.source_node === node.name);
  const movingHere = recs.filter(r => r.target_node === node.name);
  const openGuest = (g) => { setSelectedNode(null); if (setSelectedGuestDetails) setSelectedGuestDetails({ ...g, currentNode: node.name }); };

  const m = node.metrics || {};
  const score = nodeScores && nodeScores[node.name];
  const inMaintenance = maintenanceNodes.has(node.name);
  const role = (nodeRoleMap || nodeRoles({ nodes: [node.name], recommendations: recs, maintenanceNodes }))[node.name] || null;
  const guestCount = node.guests ? Object.keys(node.guests).length : nodeGuests.length;
  // Automation only evacuates running guests; stopped ones stay until planned by hand.
  const running = nodeGuests.filter(g => g.status === 'running');
  const stopped = nodeGuests.filter(g => g.status !== 'running');
  // Guests tagged ignore stay put in maintenance too; the confirm names them so the owner handles them.
  const ignoredHere = nodeGuests.filter(g => g.tags?.has_ignore);
  const runningCount = running.length;
  const stoppedCount = stopped.length;
  const plural = (n, word) => `${n} ${word}${n !== 1 ? 's' : ''}`;
  const memTotal = node.total_mem_gb || 0;
  const memUsed = memTotal * (node.mem_percent || 0) / 100;
  const cpuNow = node.cpu_percent || 0;

  // Unmovable CPU: running guests ProxBalance won't move (pinned or ignored),
  // as a share of this node's CPU. Capped at what the node uses now, since the
  // guest figures are hour averages and the node figure is a recent reading.
  const anchoredGuests = (node.anchored_guests || []).slice().sort((a, b) => (b.cpu_share || 0) - (a.cpu_share || 0));
  const anchoredShown = Math.min(node.anchored_cpu || 0, cpuNow);
  const shareOf = (g) => {
    const a = anchoredGuests.find(x => String(x.vmid) === String(g.vmid));
    if (a) return a.cpu_share || 0;
    const per = typeof g.cpu_avg_hour === 'number' ? g.cpu_avg_hour : (g.cpu_current || 0);
    return node.cpu_cores ? Math.min(100, per * (g.cpu_cores || 1) / node.cpu_cores) : 0;
  };
  const rows = (list) => list
    .map(g => ({ g, share: g.status === 'running' ? shareOf(g) : 0, mob: guestMobility(g, guestRecMap?.[String(g.vmid)], skippedByVmid[String(g.vmid)]) }))
    .sort((a, b) => b.share - a.share || String(a.g.name).localeCompare(String(b.g.name)));

  // Offline and maintenance nodes get a sentinel score (999999) with a reason
  // from /api/node-scores, not a breakdown.
  const unscored = !!score && (score.disqualified || score.score >= 999999);
  const cats = score && score.penalty_categories;
  // Headroom = 100 - score, where score = base load (weighted health, predicted
  // load, capacity, storage fill) + penalty points. Show every part on a fixed
  // 100-point track so the bar says how much is used, not just who has the most.
  const penaltySegs = cats
    ? PENALTY_SEGMENTS.map(seg => ({ ...seg, value: cats[seg.key] || 0 })).filter(seg => seg.value > 0).sort((a, b) => b.value - a.value)
    : [];
  const penaltyTotal = penaltySegs.reduce((t, seg) => t + seg.value, 0);
  const rawScore = score ? (typeof score.score === 'number' ? score.score : 100 - (score.suitability_rating || 0)) : 0;
  const baseLoad = Math.max(0, rawScore - penaltyTotal);
  const usedSegs = score
    ? [{ key: 'base', label: 'Base load', color: 'bg-slate-400 dark:bg-slate-500', value: baseLoad, hint: 'Weighted current and predicted CPU/RAM/IOWait, capacity and storage fill' }, ...penaltySegs]
        .filter(seg => seg.value > 0)
    : [];
  const usedTotal = usedSegs.reduce((t, seg) => t + seg.value, 0);
  // Past 100 points headroom is 0; squeeze the segments so they still fit the track.
  const trackScale = usedTotal > 100 ? 100 / usedTotal : 1;
  const fmtPts = (v) => (v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, ''));
  const isPlanning = planningNodes.has(node.name);
  const isEvacuating = evacuatingNodes.has(node.name);
  const canPlan = canMigrate && guestCount > 0 && !isPlanning && !isEvacuating;

  // What automation will do with a node in maintenance. The automigrate run
  // turns every guest on a maintenance node, running or stopped (see
  // recommendations.py: stopped guests are only skipped off maintenance nodes),
  // into an evacuation recommendation,
  // bypassing observation and cooldown, capped by max_migrations_per_run.
  const auto = { ...(automationConfig || {}), ...(automationStatus || {}) };
  const autoLive = !!auto.enabled && !auto.dry_run;
  const autoInterval = auto.check_interval_minutes;
  const maxPerRun = automationConfig && automationConfig.rules && automationConfig.rules.max_migrations_per_run;
  const hasWindows = !!(automationConfig?.schedule?.migration_windows || []).some(w => w && w.enabled !== false)
    || !!(automationConfig?.schedule?.blackout_windows || []).length;
  const savingMaint = maintenanceSaving === node.name;

  const applyMaintenance = async (enter) => {
    if (!setNodeMaintenance) return;
    setMaintError(null);
    const res = await setNodeMaintenance(node.name, enter);
    if (res && res.error) setMaintError(res.message || 'Could not update maintenance mode');
    else setConfirmMaint(false);
  };

  const handlePlanEvacuation = async () => {
    if (!canMigrate) {
      setError('Read-only API token (PVEAuditor) - Cannot perform migrations');
      return;
    }
    if (guestCount === 0) {
      setError(`Node ${node.name} has no VMs/CTs to evacuate`);
      return;
    }
    const nodeName = node.name;
    setPlanningNodes(prev => new Set([...prev, nodeName]));
    try {
      const planResponse = await fetch(`${API_BASE}/nodes/evacuate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          node: nodeName,
          maintenance_nodes: Array.from(maintenanceNodes),
          confirm: false,  // Request plan only
          target_node: null,  // Auto-select target
          guest_targets: {}  // No per-guest overrides initially
        })
      });
      const planResult = await planResponse.json();
      if (planResult.success && planResult.plan) {
        setEvacuationPlan(planResult);
        setPlanNode(nodeName);
        setSelectedNode(null);
      } else {
        console.error('Plan generation failed:', planResult);
        setError(`Failed to generate evacuation plan: ${planResult.error}`);
      }
    } catch (error) {
      console.error('Plan fetch error:', error);
      setError(`Error generating plan: ${error.message}`);
    } finally {
      setPlanningNodes(prev => {
        const next = new Set(prev);
        next.delete(nodeName);
        return next;
      });
    }
  };

  const online = node.status === 'online';
  const disksView = diskHealthView(node.disks);
  const stepBtn = 'shrink-0 w-11 h-11 sm:w-8 sm:h-8 flex items-center justify-center rounded-lg border border-pb-border dark:border-slate-700 text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200 hover:bg-pb-surface2 dark:hover:bg-slate-800';

  const header = (
    // Phones: the status line drops under the whole row (order-last, full width),
    // so the name column isn't squeezed between the step buttons and the score.
    <div className="flex flex-wrap sm:flex-nowrap items-center gap-x-2 gap-y-1">
      {nodeNames.length > 1 && (
        <button onClick={() => goTo(prevNode)} className={stepBtn} aria-label={`Previous node, ${prevNode}`} title={prevNode}><ChevronLeft size={16} /></button>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2">
          <h3 className="text-lg font-bold text-pb-text dark:text-white truncate max-w-full">{node.name}</h3>
          {/* Count only; who moves where is listed under Suggested moves */}
          <NodeRoleMarker role={role} label size={13} className="text-xs" />
        </div>
        <p className="hidden sm:block text-xs text-pb-text2 dark:text-gray-400">
          <span className={`font-medium ${online ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
            ● <span className="capitalize">{node.status || 'unknown'}</span>
          </span>
          {fmtUptime(node.uptime) && <> · <span className="whitespace-nowrap">up {fmtUptime(node.uptime)}</span></>}
          {' · '}<span className="whitespace-nowrap" title={`${runningCount} of ${nodeGuests.length} guests running`}>{runningCount}/{nodeGuests.length} running</span>
        </p>
      </div>
      {score && (
        <div className="shrink-0 text-right leading-tight px-1" title="Headroom: 0–100, how much room this node has to take on guests (higher = more room)">
          <div className={`text-2xl font-bold tabular-nums ${unscored ? 'text-pb-text2 dark:text-pb-text3-dark' : headroomTone(score.suitability_rating)}`}>{unscored ? '—' : Math.round(score.suitability_rating)}</div>
          <div className="text-[11px] uppercase tracking-wide text-pb-text2 dark:text-pb-text3-dark">Headroom</div>
        </div>
      )}
      {nodeNames.length > 1 && (
        <button onClick={() => goTo(nextNode)} className={stepBtn} aria-label={`Next node, ${nextNode}`} title={nextNode}><ChevronRight size={16} /></button>
      )}
      <p className="sm:hidden basis-full text-xs text-pb-text2 dark:text-gray-400">
        <span className={`font-medium ${online ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
          ● <span className="capitalize">{node.status || 'unknown'}</span>
        </span>
        {fmtUptime(node.uptime) && <span className="whitespace-nowrap"> · up {fmtUptime(node.uptime)}</span>}
        <span className="whitespace-nowrap"> · {runningCount}/{nodeGuests.length} running</span>
      </p>
    </div>
  );

  // Sticky action footer; entering maintenance asks first, in place.
  const footer = confirmMaint && !inMaintenance ? (
    <div role="alertdialog" aria-labelledby="maint-confirm-title">
      <p id="maint-confirm-title" className="text-sm font-semibold text-pb-text dark:text-white flex items-center gap-1.5">
        <AlertTriangle size={16} className="text-amber-500 shrink-0" /> Put {node.name} in maintenance?
      </p>
      <ul className="mt-1.5 mb-3 space-y-1 text-xs text-pb-text2 dark:text-gray-300 list-disc pl-5 max-h-[45vh] overflow-y-auto">
        <li>No guests will be placed here: recommendations, automation and evacuation plans skip it as a target.</li>
        {guestCount === 0 ? (
          <li>The node has no guests, so nothing needs to move.</li>
        ) : autoLive ? (
          <li className="text-amber-800 dark:text-amber-200 font-medium">
            Automation is live{autoInterval ? ` (runs every ${autoInterval} min)` : ''}: its next run starts moving
            {' '}{(guestCount - ignoredHere.length) === 1 ? 'the 1 guest' : `${ignoredHere.length ? 'the other ' : 'all '}${guestCount - ignoredHere.length} guests`} on this node to other nodes
            {stoppedCount > 0 ? `, stopped ones included` : ''}
            {maxPerRun ? `, up to ${maxPerRun} per run` : ''}{hasWindows ? ', inside its migration windows' : ''},
            skipping the usual observation and cooldown checks, and keeps going every run until none are left.
            {runningCount > 0 ? ' Running containers restart when they move.' : ''}
            {ignoredHere.length > 0 ? ` Guests tagged ignore stay here; shut them down or move them yourself: ${ignoredHere.map(g => g.name || g.vmid).join(', ')}.` : ''}
          </li>
        ) : auto.enabled ? (
          <li>Automation is in dry-run, so nothing moves on its own; its runs only log the evacuation moves they would make.</li>
        ) : (
          <li>Automation is off, so nothing moves on its own. Use Plan evacuation to move the guests yourself.</li>
        )}
        <li>Saved on the server, so it applies in every browser until someone exits maintenance.</li>
      </ul>
      {maintError && <p className="mb-2 text-xs text-red-600 dark:text-red-400">{maintError}</p>}
      <div className="flex items-center gap-2">
        <button data-confirm-cancel onClick={() => { setConfirmMaint(false); setMaintError(null); }} disabled={savingMaint} className={`${BTN_SECONDARY} flex-1 justify-center`}>
          Cancel
        </button>
        <button onClick={() => applyMaintenance(true)} disabled={savingMaint} className={`${autoLive && guestCount > 0 ? BTN_DANGER : BTN_PRIMARY} flex-1 justify-center whitespace-nowrap`}>
          {savingMaint ? <><Loader className="animate-spin" size={16} /> Saving…</> : 'Enter maintenance'}
        </button>
      </div>
    </div>
  ) : (
    <div>
      {maintError && <p className="mb-2 text-xs text-red-600 dark:text-red-400">{maintError}</p>}
      {/* Two equal columns that can shrink: with larger text the labels truncate
          instead of pushing the buttons past the screen edge. */}
      <div className="grid grid-cols-2 gap-2">
        <button
          onClick={() => (inMaintenance ? applyMaintenance(false) : setConfirmMaint(true))}
          disabled={!setNodeMaintenance || savingMaint}
          className={`${BTN_SECONDARY} min-w-0 justify-center whitespace-nowrap !px-3 [&>*]:shrink-0 overflow-hidden`}
        >
          {savingMaint ? <><Loader className="animate-spin" size={16} /> Saving…</>
            : inMaintenance
              ? <><Check size={16} /> Exit maintenance</>
              : <><AlertTriangle size={16} className="text-amber-500" /> Maintenance…</>}
        </button>
        <button
          onClick={handlePlanEvacuation}
          disabled={!canPlan}
          className={`${BTN_PRIMARY} min-w-0 justify-center whitespace-nowrap !px-3 overflow-hidden`}
          title={!canMigrate ? 'Read-only API token - Cannot migrate' : guestCount === 0 ? 'No guests to evacuate' : 'Build a plan to move every guest off this node (nothing moves until you confirm)'}
        >
          {!canMigrate ? <><Lock size={16} /> Read-only</>
            : isPlanning ? <><Loader className="animate-spin" size={16} /> Planning…</>
            : isEvacuating ? <><Loader className="animate-spin" size={16} /> Evacuating…</>
            : guestCount === 0 ? 'No guests'
            : <><MoveRight size={16} /> Plan evacuation</>}
        </button>
      </div>
    </div>
  );

  const guestRow = ({ g, share, mob }) => {
    const isVM = ['VM', 'QEMU'].includes((g.type || '').toUpperCase());
    const isRunning = g.status === 'running';
    return (
      <button
        key={g.vmid}
        onClick={() => openGuest(g)}
        className="w-full flex items-center gap-2 py-2 text-left text-[13px] border-b border-pb-border dark:border-slate-700/70 last:border-b-0 hover:bg-pb-surface2 dark:hover:bg-slate-800/60 -mx-1 px-1 rounded transition-colors"
        title={mob.detail}
      >
        <span className={`shrink-0 w-6 text-[11px] font-bold ${isVM ? 'text-blue-700 dark:text-blue-300' : 'text-orange-700 dark:text-orange-300'}`}>{isVM ? 'VM' : 'CT'}</span>
        <span className="min-w-0 flex-1 truncate text-pb-text dark:text-gray-200">
          {g.name || `Guest ${g.vmid}`} <span className="text-pb-text3 dark:text-pb-text3-dark text-[11px]">{g.vmid}</span>
        </span>
        {isRunning && <span className="shrink-0 tabular-nums text-pb-text dark:text-gray-200" title={`Share of ${node.name}'s CPU, last hour`}>{share.toFixed(0)}%</span>}
        <span className={`shrink-0 w-20 text-right text-[11px] font-medium ${MOBILITY_TEXT[mob.color] || MOBILITY_TEXT.gray}`}>{mob.label}</span>
      </button>
    );
  };

  return (
    <DetailPanel onClose={() => setSelectedNode(null)} header={header} footer={footer} label={`Node ${node.name}`}>
      {/* Maintenance state (wording follows what automation will actually do) */}
      {inMaintenance && (
        <div className="p-3 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg flex items-start gap-2.5">
          <AlertTriangle size={18} className="text-yellow-700 dark:text-yellow-400 flex-shrink-0 mt-0.5" />
          <MoreInfo
            className="text-xs text-yellow-800 dark:text-yellow-200"
            detail={`No guests are placed here. ${guestCount === 0
              ? 'The node is empty.'
              : autoLive
                ? `Live automation moves its ${plural(guestCount, 'guest')} off${stoppedCount > 0 ? ` (including ${stoppedCount} stopped)` : ''}${maxPerRun ? `, up to ${maxPerRun} per run` : ''}.`
                : `Automation is ${auto.enabled ? 'in dry-run' : 'off'}, so its guests stay until you use Plan evacuation.`}`}
          >
            <span className="font-semibold">In maintenance</span>
            {' · '}{guestCount === 0
              ? 'empty'
              : autoLive
                ? `moving ${plural(guestCount, 'guest')} off`
                : `${plural(guestCount, 'guest')} stay until you evacuate`}
          </MoreInfo>
        </div>
      )}

      {/* Load now, with the unmovable part of CPU hatched */}
      <div className="space-y-3">
        <LoadRow label="CPU" sub={`${node.cpu_cores || 0} cores`} now={cpuNow} avg24={m.avg_cpu} avg7={m.avg_cpu_week} peak={peakOf(cpuNow, m.max_cpu, m.max_cpu_week)} anchored={anchoredShown} limit={thresholds?.cpu} />
        <LoadRow label="Memory" sub={memTotal ? `${memUsed.toFixed(1)} / ${memTotal.toFixed(0)} GB` : null} now={node.mem_percent} avg24={m.avg_mem} avg7={m.avg_mem_week} peak={peakOf(node.mem_percent, m.max_mem, m.max_mem_week)} limit={thresholds?.mem} />
        <LoadRow label="IOWait" sub={node.iowait_exempt ? 'exempt: not scored' : 'I/O latency'} limit={node.iowait_exempt ? 1000 : thresholds?.iowait} now={m.current_iowait} avg24={m.avg_iowait} avg7={m.avg_iowait_week} peak={peakOf(m.current_iowait, m.max_iowait)} />
        {/* One label/value row per fact; the why is one tap away */}
        <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1.5 text-xs">
          {ioPressureFact(m) && (
            <NodeFact label="IO pressure">
              <MoreInfo as="span" detail={`Time tasks waited on disk. ${ioPressureFact(m).title}`}>{ioPressureFact(m).pct.toFixed(0)}%</MoreInfo>
            </NodeFact>
          )}
          {shortVerdict(failure) && (
            <NodeFact label="If it fails">
              <a
                href={`#/insights/${ROUTE_PREFIX}${encodeURIComponent(node.name)}`}
                onClick={() => setSelectedNode(null)}
                className={`font-medium underline decoration-dotted underline-offset-2 hover:decoration-solid ${FAILURE_TONE[verdictTone(failure)]}`}
                title={`${shortVerdict(failure)}. Open the node-failure simulation on the Insights page`}
              >{compactVerdict(failure) || shortVerdict(failure)}</a>
            </NodeFact>
          )}
          {typeof node.host_cpu === 'number' && node.host_cpu >= 5 && (
            <NodeFact label="Host load">
              <MoreInfo as="span" detail={`${Math.round(node.host_cpu)}% of ${node.name}'s CPU is used outside any guest: the host itself (a busy daemon, ZFS, a backup job). Moving guests can't free it; from 15 points it counts as CPU that stays put.`}>
                <span className={node.host_cpu >= 15 ? 'text-amber-700 dark:text-amber-300 font-medium' : ''}>{Math.round(node.host_cpu)}% CPU, not guests</span>
              </MoreInfo>
            </NodeFact>
          )}
          {node.versions?.pve && (
            <NodeFact label="Version">
              <MoreInfo as="span" detail={`Proxmox VE ${node.versions.pve}, QEMU ${node.versions.qemu || 'unknown'}, kernel ${node.versions.kernel || 'unknown'}, CPU ${node.versions.cpu_model || 'unknown'}.${(node.versions.behind || []).length ? ` Older than the newest node in the cluster: running VMs that started on a newer QEMU can't live-migrate here until ${node.name} is updated.` : ''}${node.versions.kernel_pending ? ` Kernel ${node.versions.kernel_pending} is installed and loads on the next reboot.` : ''}`}>
                <span className={(node.versions.behind || []).length || node.versions.kernel_pending ? 'text-amber-700 dark:text-amber-300 font-medium' : ''}>
                  PVE {node.versions.pve}{node.versions.qemu ? ` · QEMU ${node.versions.qemu.split('-')[0]}` : ''}{(node.versions.behind || []).length ? ' · behind' : ''}{node.versions.kernel_pending ? ' · reboot pending' : ''}
                </span>
              </MoreInfo>
            </NodeFact>
          )}
          {anchoredShown >= 1 && (
            <NodeFact label="Stays put">
              <MoreInfo as="span" detail={`${anchoredShown.toFixed(0)}% of ${node.name}'s CPU is guests that won't be moved (hatched on the CPU bar): ${nameList(anchoredGuests.map(a => a.name))}.`}>
                <span className="inline-block w-2.5 h-2.5 rounded-sm align-middle mr-1" style={HATCH} />
                {anchoredShown.toFixed(0)}% CPU{(() => { const big = anchoredGuests.filter(a => (a.cpu_share || 0) >= 0.5).map(a => a.name).slice(0, 2); return big.length ? ` · ${nameList(big)}` : ''; })()}
              </MoreInfo>
            </NodeFact>
          )}
          {disksView && (
            <NodeFact label="Disks">
              <MoreInfo as="span" className={DISK_TONE[disksView.tone]} detail="SMART verdict per disk from Proxmox. Life left is the SSD wearout Proxmox reports; — when the disk does not report it.">
                {disksView.summary.replace(/^Disks:\s*/, '')}
              </MoreInfo>
              {disksView.lines.map(l => (
                <MoreInfo key={l.key} className={`${DISK_TONE[l.tone]} break-words`} detail={l.text} label="Disk details">{l.short}</MoreInfo>
              ))}
            </NodeFact>
          )}
        </dl>
      </div>

      {/* History, always visible */}
      <div className={`${INNER_CARD} !p-3`}>
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-xs font-semibold text-pb-text dark:text-gray-200">History</span>
          <PeriodChips value={period} onChange={setPeriod} />
        </div>
        <MiniTrendChart
          points={trendPoints}
          height={100}
          band={anchoredShown}
          bandLabel="CPU that stays put, now"
          series={[
            { key: 'cpu', label: 'CPU', color: '#3b82f6' },
            { key: 'mem', label: 'Mem', color: '#10b981' },
            { key: 'iowait', label: 'IOWait', color: '#f59e0b' },
          ]}
        />
      </div>

      {/* What is using headroom. A disqualified node (offline, maintenance)
          carries a sentinel score, not a breakdown, so say why instead. */}
      {score && unscored && (
        <div className="text-xs text-pb-text2 dark:text-gray-400">
          <span className="text-pb-text dark:text-gray-200 font-semibold">Headroom not scored:</span> {String(score.reason || 'not a target').toLowerCase()}, so nothing is placed here.
        </div>
      )}
      {score && !unscored && (
        <div>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs mb-1.5">
            <span className="text-pb-text dark:text-gray-200 font-semibold">What is using headroom</span>
            <span className="text-pb-text2 dark:text-gray-400 tabular-nums">
              <span className="font-semibold text-pb-text dark:text-gray-200">{fmtPts(Math.min(100, usedTotal))}</span> of 100 used
              {' · '}<span className={`font-semibold ${headroomTone(score.suitability_rating)}`}>{Math.round(score.suitability_rating)}</span> left
            </span>
          </div>
          <div
            className="relative flex h-2.5 rounded-full overflow-hidden bg-pb-track dark:bg-pb-track-dark"
            role="img"
            aria-label={`${fmtPts(Math.min(100, usedTotal))} of 100 points used: ${usedSegs.map(seg => `${seg.label} ${fmtPts(seg.value)}`).join(', ')}`}
          >
            {usedSegs.map(seg => (
              <div key={seg.key} className={`${seg.color} h-full border-r border-white/60 dark:border-slate-900/60 last:border-r-0`} style={{ width: `${seg.value * trackScale}%` }} title={`${seg.label}: ${fmtPts(seg.value)} pts`} />
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5 text-[11px]">
            {usedSegs.map(seg => (
              <span key={seg.key} className="flex items-center gap-1 text-pb-text2 dark:text-gray-400" title={seg.hint || `${seg.label} penalty points`}>
                <span className={`inline-block w-2 h-2 rounded-full ${seg.color}`} />
                {seg.label} <span className="font-semibold text-pb-text dark:text-gray-200 tabular-nums">{fmtPts(seg.value)}</span>
              </span>
            ))}
          </div>
          {/* Each penalty with the reading behind it, and the arithmetic */}
          <div className={`${INNER_CARD} !p-3 mt-2`}>
            <ScoreBreakdown score={score} />
          </div>
        </div>
      )}

      {/* Suggested moves involving this node */}
      {(movingOff.length > 0 || movingHere.length > 0) && (
        <div>
          <div className="text-xs font-semibold text-pb-text dark:text-gray-200 mb-1 flex items-center gap-1.5">
            <MoveRight size={14} className="text-amber-700 dark:text-amber-400" /> Suggested moves
          </div>
          {[...movingOff.map(r => ({ r, dir: 'off' })), ...movingHere.map(r => ({ r, dir: 'in' }))].map(({ r, dir }) => (
            <div key={`${dir}-${r.vmid}`} className="flex items-center justify-between gap-2 py-1.5 text-xs border-b border-pb-border dark:border-slate-700/70 last:border-b-0">
              <span className="text-pb-text dark:text-gray-200 truncate">
                {r.name} <span className="text-pb-text2 dark:text-gray-400">· {r.source_node} → {r.target_node}</span>
              </span>
              {canMigrate && setConfirmMigration && (
                <button
                  onClick={() => { setSelectedNode(null); setConfirmMigration(r); }}
                  className={`${BTN_SECONDARY} ${TAP_TARGET} shrink-0 !px-2.5 !py-1 !text-xs`}
                >Review</button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Guests, ranked by how much of this node's CPU they use */}
      {nodeGuests.length > 0 && (
        <div>
          <div className="flex items-center justify-between mb-0.5">
            <span className="text-xs font-semibold text-pb-text dark:text-gray-200">
              Running guests <span className="font-normal text-pb-text2 dark:text-gray-400">· share of CPU</span>
            </span>
            {stoppedCount > 0 && (
              <button onClick={() => setShowStopped(s => !s)} className={`${TAP_TARGET} text-[11px] text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200`}>
                {showStopped ? 'Hide stopped' : `+${stoppedCount} stopped`}
              </button>
            )}
          </div>
          {runningCount === 0 && <p className="text-xs text-pb-text2 dark:text-gray-400 py-1">Nothing running.</p>}
          <div>{rows(running).map(guestRow)}</div>
          {showStopped && stoppedCount > 0 && (
            <div className="mt-2 opacity-70">{rows(stopped).map(guestRow)}</div>
          )}
        </div>
      )}

      {/* How headroom is scored (explainer, collapsed) */}
      {score && (
        <Section
          title={<><Activity size={14} className="text-blue-600 dark:text-blue-400" /> How headroom is scored</>}
          isOpen={scoringOpen}
          onToggle={() => setScoringOpen(o => !o)}
        >
          <p className="text-xs text-pb-text2 dark:text-gray-400">
            Headroom is 0–100 (higher = more room to take guests): 100 minus a weighted base load (current and predicted CPU/RAM/IOWait, capacity in use, storage fill) minus penalty points for high load, sustained averages, IOWait, spikes and trends. The list above shows each part.
            Load is weighted {penaltyConfig ? `${(penaltyConfig.weight_current * 100).toFixed(0)}% now, ${(penaltyConfig.weight_24h * 100).toFixed(0)}% 24h avg, ${(penaltyConfig.weight_7d * 100).toFixed(0)}% 7-day avg` : '50% now, 30% 24h avg, 20% 7-day avg'}.
            {' '}<span className="font-semibold">50+</span> fine · <span className="text-amber-700 dark:text-amber-400 font-semibold">30–49</span> tight · <span className="text-red-600 dark:text-red-400 font-semibold">under 30</span> under pressure.
            {score.reason ? ` Engine summary: ${score.reason}.` : ''}
          </p>
        </Section>
      )}
    </DetailPanel>
  );
}

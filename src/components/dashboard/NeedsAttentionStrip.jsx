import { AlertTriangle, ChevronRight } from '../Icons.jsx';
import { parseTimestamp, runStatusLabel, runFailureReason } from '../../utils/formatters.js';
import { DetailModal } from './RunHistoryDisplay.jsx';
import { LogViewer, unitState, STATE_TEXT } from '../settings/AdvancedSystemSettings.jsx';
import { MODAL_OVERLAY, MODAL_CONTAINER, BTN_PRIMARY, BTN_SECONDARY, CLOSE_BTN } from '../../utils/designTokens.js';
import { API_BASE } from '../../utils/constants.js';
import { X, RefreshCw } from '../Icons.jsx';

const { useState, useEffect } = React;
import { tightestNode, toNodeSet, overThresholds } from '../../utils/nodeCondition.js';
import { describeDataAge } from '../../utils/dataAge.js';
import { failedDisks } from '../../utils/diskHealth.js';

/** "Memory" → "memory" mid-sentence; keeps "CPU", "IOWait". */
const lowerFirst = (s) => (/^[A-Z][a-z]/.test(s || '') ? s.charAt(0).toLowerCase() + s.slice(1) : (s || ''));
import { versionGroups, describeGroups, strandedVms } from '../../utils/liveMove.js';
import { scrollBehavior } from '../../utils/motion.js';

// Host CPU (not any guest) worth flagging: a host process using this much is unusual.
const HOST_CPU_ALERT = 15;

// Below this headroom a node is called out even if nothing else is wrong.
const LOW_HEADROOM = 30;

function ago(date) {
  const mins = Math.max(0, Math.round((Date.now() - date.getTime()) / 60000));
  if (mins < 60) return `${mins}m`;
  if (mins < 1440) return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`;
}

/**
 * Work out what, if anything, needs the operator's attention. Pure, so other
 * screens can reuse the rules.
 *
 * @returns {Array<{ id, label, detail, href, tone: 'warn'|'error' }>}
 */
// Host load as a problem (switch on_host_load under automation notifications).
// The saved automation config is newer than the main config after a change.
export function hostLoadAlertsOn(config, automationConfig) {
  const notif = automationConfig?.notifications || config?.automated_migrations?.notifications || {};
  return notif.on_host_load !== false;
}

export function attentionItems({ data, config, automationConfig, automationStatus, maintenanceNodes, nodeScores, nodeScoresError, thresholds }) {
  const items = [];

  // Collector data older than twice the collection interval (the top bar's
  // rule, describeDataAge: stale past 2 intervals, old past 3).
  const collected = parseTimestamp(data?.collected_at);
  const intervalMin = Number(config?.collection_interval_minutes) || 0;
  const age = collected && intervalMin > 0 ? describeDataAge(collected, intervalMin) : null;
  if (collected && intervalMin > 0) {
    if (age && age.tone !== 'ok') {
      items.push({
        id: 'stale',
        label: `Cluster data is ${ago(collected)} old`,
        detail: `Last collection ${collected.toLocaleString()}; interval ${intervalMin} min.`,
        href: '#/settings/system',
        collector: true,
        tone: age.tone === 'old' ? 'error' : 'warn',
      });
    }
  }

  // Last automation run failed.
  const lastRun = automationStatus?.state?.last_run;
  if (automationStatus?.enabled && lastRun && typeof lastRun === 'object' && runStatusLabel(lastRun).tone === 'error') {
    const when = parseTimestamp(lastRun.timestamp);
    const reason = runFailureReason(lastRun);
    items.push({
      id: 'run-failed',
      label: reason ? `Last automation run failed: ${reason.length > 60 ? `${reason.slice(0, 58)}…` : reason}` : 'Last automation run failed',
      detail: `${when ? `Run at ${when.toLocaleString()}` : 'Last run'}${reason ? `: ${reason}` : ''}.`,
      href: '#/automation/history',
      run: lastRun,
      tone: 'error',
    });
  }

  // Nodes in maintenance.
  const maint = [...toNodeSet(maintenanceNodes)];
  if (maint.length > 0) {
    items.push({
      id: 'maintenance',
      label: maint.length === 1 ? `${maint[0]} in maintenance` : `${maint.length} nodes in maintenance`,
      detail: `In maintenance: ${maint.join(', ')}`,
      href: '#/dashboard/nodes',
      tone: 'warn',
    });
  }

  const nodes = data?.nodes || {};

  // Online, non-maintenance nodes over a trigger threshold now: the Nodes
  // table's "CPU high" condition. Part of the load may be guests that cannot
  // move, so the item says so rather than implying a move is coming.
  if (thresholds) {
    const over = Object.values(nodes)
      .filter(n => n.status === 'online' && !maint.includes(n.name))
      .map(n => ({ n, over: overThresholds(n, thresholds) }))
      .filter(x => x.over.length > 0);
    over.forEach(({ n, over: o }) => {
      const first = o[0];
      const stuck = Math.round(Math.min(n.anchored_cpu || 0, n.cpu_percent || 0));
      items.push({
        id: `over-${n.name}`,
        label: `${n.name} ${lowerFirst(first.label)} ${Math.round(first.value)}%, over its ${first.threshold}% limit`,
        detail: o.map(x => `${x.label} ${Math.round(x.value)}%, limit ${x.threshold}%`).join('; ')
          + (first.label === 'CPU' && stuck >= 25 ? `. ${stuck}% of its CPU is unmovable.` : '.'),
        href: `#/dashboard/nodes/node/${encodeURIComponent(n.name)}`,
        tone: 'warn',
        node: n.name,
      });
    });
  }

  // Host load: CPU the node itself uses (a stuck daemon, ZFS, a backup job),
  // which moving guests can't fix. Server sets host_cpu = node minus guests.
  if (hostLoadAlertsOn(config, automationConfig)) Object.values(nodes).forEach(n => {
    if (n.status !== 'online' || typeof n.host_cpu !== 'number' || n.host_cpu < HOST_CPU_ALERT) return;
    items.push({
      id: `host-${n.name}`,
      label: `${n.name}: host processes using ${Math.round(n.host_cpu)}% CPU`,
      detail: `${Math.round(n.host_cpu)}% of ${n.name}'s CPU is used outside its VMs and containers.`,
      href: `#/dashboard/nodes/node/${encodeURIComponent(n.name)}`,
      tone: 'warn',
      node: n.name,
    });
  });

  // A disk that failed SMART: hardware, so first after offline nodes.
  Object.values(nodes).forEach(n => {
    const f = failedDisks(n.disks);
    if (!f.length) return;
    items.push({
      id: `disk-${n.name}`,
      label: `${n.name}: ${f.join(', ')} failed SMART`,
      detail: `SMART reported a failure for ${f.join(', ')} on ${n.name}.`,
      href: `#/dashboard/nodes/node/${encodeURIComponent(n.name)}`,
      tone: 'error',
      node: n.name,
    });
  });

  // A running VM no node can take live (QEMU too old, CPU type host on a different CPU).
  strandedVms(data?.guests, nodes).forEach(v => {
    items.push({
      id: `stranded-${v.vmid}`,
      label: `${v.name} can't live-migrate to any node`,
      detail: `${v.name} (${v.vmid}) on ${v.node}: ${v.reason}.`,
      href: `#/dashboard/guests/guest/${encodeURIComponent(v.vmid)}`,
      tone: 'warn',
      node: v.node,
    });
  });

  // Nodes on different Proxmox versions: normal mid-upgrade, worth finishing.
  const versions = versionGroups(nodes);
  if (versions.length > 1) {
    items.push({
      id: 'pve-versions',
      label: `Nodes run ${versions.length} Proxmox versions`,
      detail: `${describeGroups(versions)}. Running VMs can't live-migrate to an older QEMU.`,
      href: '#/dashboard/nodes',
      tone: 'warn',
      nodes: versions.slice(1).flatMap(([, names]) => names),
    });
  }

  // A newer build of the running kernel is installed and loads on the next reboot.
  Object.values(nodes).forEach(n => {
    const v = n.versions || {};
    if (n.status !== 'online' || !v.kernel_pending) return;
    items.push({
      id: `reboot-${n.name}`,
      label: `${n.name} needs a reboot`,
      detail: `${n.name} runs kernel ${v.kernel}; ${v.kernel_pending} is installed for the next reboot.`,
      href: `#/dashboard/nodes/node/${encodeURIComponent(n.name)}`,
      tone: 'warn',
      node: n.name,
    });
  });

  // Headroom couldn't be worked out: every Headroom reads "—" and Capacity has no value.
  if (nodeScoresError) {
    items.push({
      id: 'scores-failed',
      label: 'Headroom unavailable · Retry',
      detail: `Couldn't work out each node's headroom (${nodeScoresError}).`,
      href: '#/dashboard/nodes',
      retryScores: true,
      tone: 'error',
    });
  }

  // Online, non-maintenance nodes with little headroom (same values as the Nodes table).
  const low = Object.entries(nodeScores || {})
    .filter(([name, s]) => typeof s?.suitability_rating === 'number'
      && s.suitability_rating < LOW_HEADROOM
      && !maint.includes(name)
      && (!nodes[name] || nodes[name].status === 'online'))
    .sort((a, b) => a[1].suitability_rating - b[1].suitability_rating);
  if (low.length > 0) {
    const t = tightestNode(Object.fromEntries(low), { nodes, maintenanceNodes: maint });
    items.push({
      id: 'low-headroom',
      label: low.length === 1
        ? `${t.name} headroom ${Math.round(t.rating)}/100${t.top ? `, largest penalty: ${lowerFirst(t.top.description)}` : ''}`
        : `${low.length} nodes under ${LOW_HEADROOM}/100 headroom`,
      detail: low.map(([n, s]) => `${n}: ${Math.round(s.suitability_rating)}`).join(', '),
      href: '#/dashboard/nodes',
      tone: 'warn',
      nodes: low.map(([n]) => n),
    });
  }

  return items;
}

/**
 * Opened from the "Data N old" item: whether the collector is running, how
 * its last run ended, when the next is due, and its log, with a button to
 * collect now. The page's data can be old because the collector stopped or
 * failed, or only because this page has not reloaded; this tells them apart.
 */
function CollectorModal({ collectedAt, onClose, onCollect }) {
  const [unit, setUnit] = useState(undefined);
  const [collecting, setCollecting] = useState(false);
  const load = async () => {
    try {
      const res = await fetch(`${API_BASE}/system/services`);
      const body = await res.json();
      setUnit(body?.success ? body.services?.['proxmox-collector'] || null : null);
    } catch (e) { setUnit(null); }
  };
  useEffect(() => { load(); }, []);
  const state = unitState(unit);
  const collect = async () => {
    setCollecting(true);
    try { await onCollect?.(); } finally { setCollecting(false); load(); }
  };
  return (
    <div className={MODAL_OVERLAY} onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Data collector" className={`${MODAL_CONTAINER} max-w-3xl`} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-lg font-bold text-pb-text dark:text-white">Data collector</h3>
          <button onClick={onClose} aria-label="Close" className={CLOSE_BTN}><X size={18} /></button>
        </div>
        <div className="text-sm space-y-1 mb-3">
          <p className="text-pb-text2 dark:text-gray-400">
            Data on this page: collected {collectedAt ? collectedAt.toLocaleString() : '—'}
          </p>
          <p className={state ? STATE_TEXT[state.tone] : 'text-pb-text2 dark:text-gray-400'}>
            Collector: {unit === undefined ? 'checking…' : state ? state.text : 'status unavailable'}
          </p>
          {state?.tone === 'green' && (
            <p className="text-pb-text2 dark:text-gray-400">Collector is running; this page shows an older snapshot.</p>
          )}
        </div>
        <div className="flex gap-2 mb-3">
          {onCollect && (
            <button onClick={collect} disabled={collecting} className={BTN_PRIMARY}>
              <RefreshCw size={14} className={collecting ? 'animate-spin' : ''} /> {collecting ? 'Collecting…' : 'Collect now'}
            </button>
          )}
          <a href="#/settings/system" onClick={onClose} className={BTN_SECONDARY}>All services</a>
        </div>
        <div className="-mx-4">
          <LogViewer service="proxmox-collector" onClose={onClose} />
        </div>
      </div>
    </div>
  );
}

const TONE = {
  warn: 'text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-500/15',
  error: 'text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-500/15',
};

/** One-line strip above the KPIs, rendered only when something needs attention. */
export default function NeedsAttentionStrip(props) {
  const [openRun, setOpenRun] = useState(null);
  const [showCollector, setShowCollector] = useState(false);
  const items = attentionItems(props);
  if (items.length === 0) return null;
  const anyError = items.some(i => i.tone === 'error');

  const go = (href) => {
    window.location.hash = href;
    if (href.startsWith('#/dashboard/')) {
      document.getElementById('cluster-section')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    }
  };

  return (
    <>
    <div
      role="status"
      className={`mb-3 flex items-start sm:items-center gap-x-2 px-3 py-1.5 rounded-lg border text-xs sm:overflow-x-auto sm:whitespace-nowrap ${anyError
        ? 'bg-red-50 dark:bg-red-900/35 border-red-300 dark:border-red-700/70'
        : 'bg-amber-50 dark:bg-amber-900/35 border-amber-300 dark:border-amber-600/70'}`}
    >
      {/* Phones: the icon on the left, the items in one aligned column beside it. */}
      <span className={`inline-flex items-center gap-1.5 font-semibold shrink-0 min-h-[44px] sm:min-h-0 ${anyError ? 'text-red-700 dark:text-red-300' : 'text-amber-700 dark:text-amber-300'}`}>
        <AlertTriangle size={14} />
        <span className="hidden sm:inline">Needs attention</span>
      </span>
      <div className="flex flex-col items-start sm:flex-row sm:items-center gap-x-2 min-w-0">
      {items.map((item, i) => (
        <React.Fragment key={item.id}>
          {i > 0 && <span className="hidden sm:inline text-pb-text2 dark:text-pb-text3-dark shrink-0" aria-hidden="true">·</span>}
          {item.run || item.collector || item.retryScores ? (
            // Actions (open a run, open the collector, retry) are buttons, not links.
            <button
              type="button"
              onClick={() => { if (item.run) setOpenRun(item.run); else if (item.collector) setShowCollector(true); else props.onRetryScores?.(); }}
              title={item.detail}
              className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded sm:shrink-0 text-left transition-colors min-h-[44px] sm:min-h-0 ${TONE[item.tone]}`}
            >
              {item.label}
            </button>
          ) : (
            <a
              href={item.href}
              onClick={(e) => { if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); go(item.href); }}
              title={item.detail}
              className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded sm:shrink-0 text-left transition-colors min-h-[44px] sm:min-h-0 ${TONE[item.tone]}`}
            >
              {item.label}
              <ChevronRight size={12} className="opacity-60" />
            </a>
          )}
        </React.Fragment>
      ))}
      </div>
    </div>
    {openRun && <DetailModal run={openRun} onClose={() => setOpenRun(null)} />}
    {showCollector && (
      <CollectorModal
        collectedAt={parseTimestamp(props.data?.collected_at)}
        onCollect={props.onCollect}
        onClose={() => setShowCollector(false)}
      />
    )}
    </>
  );
}

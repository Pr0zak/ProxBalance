import {
  Server, ChevronDown, Cpu, MemoryStick, Database, Zap, Globe,
  RefreshCw, CheckCircle, MoveRight, Search, X
} from '../Icons.jsx';
import { failedDisks } from '../../utils/diskHealth.js';
import Toggle from '../Toggle.jsx';
import {
  GLASS_CARD, GLASS_CARD_SUBTLE, INNER_CARD, iconBadge, BTN_PRIMARY, BTN_SECONDARY, BTN_ICON, ICON,
  INPUT_FIELD, FILTER_CHIP, FILTER_CHIP_ACTIVE, FILTER_CHIP_INACTIVE, headroomHex, TAP_TARGET, NODE_ROLE, PLANNED_MOVE } from '../../utils/designTokens.js';
import { groupPlannedMoves, layoutPlannedMoves, plannedMovesTop, edgeTitle, edgeWidth } from '../../utils/plannedMoves.js';
import { nodeRoles } from '../../utils/nodeRoles.js';
import { NodeRoleMarker, NodeRoleLegend } from './NodeRoleMarker.jsx';
import { HEADROOM_HINT } from '../../utils/constants.js';
import {
  QUICK_FILTERS, matchesQuery, guestMetric, isVmType, nodePreview, toConfirmMigration, ruleLinks,
} from './clusterMapHelpers.js';
import { fetchPlacementRules } from '../../api/client.js';
import { MovePreviewPanel, MoveToSheet } from './MovePreview.jsx';
import { GuestFlagTray, GuestFlagList, GuestFlagLegend } from './GuestFlags.jsx';
import { scrollBehavior } from '../../utils/motion.js';

const { useState, useRef, useEffect, useLayoutEffect } = React;

// Touch-first devices can't use HTML5 drag-and-drop, so they get a tap menu.
const detectTouch = () => {
  try { return window.matchMedia('(hover: none) and (pointer: coarse)').matches; } catch { return false; }
};

// Suitability rating → color (matches the rest of the app: higher = healthier).
const scoreHex = headroomHex;
// Load ratio (0..1) → heat color for the "color by load" mode.
const heatHex = (ratio) => ratio < 0.4 ? '#22c55e' : ratio < 0.7 ? '#eab308' : ratio < 0.88 ? '#f97316' : '#ef4444';
// Narrowest a node column may get before the grid wraps to another row.
const NODE_COL_MIN = 196;

// Diagonal hatch for the part of a CPU bar used by guests that won't move.
const HATCH = 'repeating-linear-gradient(135deg, rgba(255,255,255,0.45) 0 2px, transparent 2px 5px)';

// Short reason a guest is in the node's unmovable CPU share.
const anchorReason = (g) => {
  if (!g) return "won't be moved";
  if (g.local_disks?.is_pinned) return "can't be moved";
  if (g.tags?.has_ignore) return "ignored, won't be moved";
  return "won't be moved";
};

// Unmovable CPU for a node: { pct, guests: [{ name, share, reason }] } or null.
// `pct` is clamped to the node's current CPU (the two come from slightly
// different samples, so the anchored share can briefly read higher).
function anchoredCpu(node, guestsById) {
  const raw = Number(node.anchored_cpu);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const guests = (node.anchored_guests || [])
    .slice()
    .sort((a, b) => (b.cpu_share || 0) - (a.cpu_share || 0))
    .map(a => ({
      name: a.name || `Guest ${a.vmid}`,
      share: a.cpu_share || 0,
      reason: anchorReason(guestsById[String(a.vmid)]),
    }));
  return { pct: Math.min(raw, Math.max(0, node.cpu_percent || 0)), guests };
}

function anchoredTitle(node, anch) {
  const fmt = (v) => (v < 10 ? v.toFixed(1) : Math.round(v));
  const lines = anch.guests.map(g => `${g.name} ${fmt(g.share)}% · ${g.reason}`);
  const movable = Math.max(0, (node.cpu_percent || 0) - anch.pct);
  return [
    `About ${fmt(anch.pct)}% of ${node.name}'s CPU is guests ProxBalance won't move:`,
    ...lines,
    `Movable load: about ${fmt(movable)}%`,
  ].join('\n');
}

// Striped overlay on a meter showing where the value would go (move preview).
function GhostSegment({ from, to }) {
  const a = Math.min(100, Math.max(0, from));
  const b = Math.min(100, Math.max(0, to));
  if (Math.abs(b - a) < 0.5) return null;
  return (
    <div
      className={`absolute inset-y-0 rounded-full ${b > a ? 'bg-sky-400/80' : 'bg-slate-400/40 dark:bg-slate-500/40'}`}
      style={{
        left: `${Math.min(a, b)}%`,
        width: `${Math.abs(b - a)}%`,
        backgroundImage: 'repeating-linear-gradient(135deg, rgba(255,255,255,0.35) 0 3px, transparent 3px 6px)',
      }}
    />
  );
}

// One labelled node meter: "CPU  6 vCPU / 4c  15%". `ghost` draws the
// projected value during a move preview. `anchored` (CPU only) draws the
// share used by guests that won't move as a muted, hatched first segment.
function NodeMeter({ label, pct, barClass, detail, dim = false, badge = null, ghost = null, anchored = 0, title }) {
  const v = Math.max(0, pct || 0);
  const solid = Math.min(100, ghost != null ? Math.min(v, ghost) : v);
  const anch = Math.min(Math.max(0, anchored || 0), solid);
  return (
    <div title={title}>
      <div className="flex items-baseline justify-between gap-1 text-[11px] leading-4">
        <span className="flex items-center gap-1 font-medium text-pb-text2 dark:text-gray-400">{label}{badge}</span>
        <span className="tabular-nums">
          {detail && <span className="text-[11px] text-pb-text2 dark:text-pb-text3-dark mr-1">{detail}</span>}
          <span className="font-semibold text-pb-text dark:text-gray-100">{v < 10 ? v.toFixed(1) : Math.round(v)}%</span>
        </span>
      </div>
      <div className="relative w-full h-2 bg-pb-surface2 dark:bg-slate-700 rounded-full overflow-hidden mt-0.5">
        {ghost != null && <GhostSegment from={v} to={ghost} />}
        {anch > 0 && (
          <div
            className="absolute inset-y-0 left-0 bg-slate-400 dark:bg-slate-500 transition-all duration-500"
            style={{ width: `${anch}%`, backgroundImage: HATCH }}
          />
        )}
        <div
          className={`absolute inset-y-0 transition-all duration-500 ${anch > 0 ? 'rounded-r-full' : 'rounded-full'} ${barClass} ${dim ? 'opacity-40' : ''}`}
          style={{ left: `${anch}%`, width: `${solid - anch}%` }}
        />
      </div>
    </div>
  );
}

/**
 * Bar colour for a node metric against the user's limit: amber at the limit,
 * red at 90% (or, for IO wait, at twice the limit), else the metric's own colour.
 */
function limitBar(pct, limit, base, iowait = false) {
  const red = iowait ? limit * 2 : Math.max(90, limit);
  return pct >= red ? 'bg-red-500' : pct >= limit ? 'bg-amber-500' : base;
}

export default function ClusterMap({
  data,
  collapsedSections,
  toggleSection,
  showPoweredOffGuests,
  setShowPoweredOffGuests,
  clusterMapViewMode,
  setClusterMapViewMode,
  maintenanceNodes,
  nodeRoleMap = null,
  setSelectedNode,
  setSelectedGuestDetails,
  guestsMigrating,
  migrationProgress,
  completedMigrations,
  nodeScores,
  recommendations,
  approvalQueue = null,
  canMigrate = false,
  setConfirmMigration = null,
  embedded = false,
  // Wall-monitor view: map only — no toolbar, find bar, hints, drag or long legend.
  wall = false,
  // The user's limits { cpu, mem, iowait }: node bars turn amber at the limit, red at 90%.
  thresholds = null,
}) {
  if (!data) return null;

  const [colorMode, setColorMode] = useState(() => {
    try { return localStorage.getItem('clusterMapColorMode') || 'type'; } catch { return 'type'; }
  });
  const setColor = (m) => { setColorMode(m); try { localStorage.setItem('clusterMapColorMode', m); } catch {} };

  const [showPlanSaved, setShowPlanState] = useState(() => {
    // On a phone the move arrows run over the guest bubbles, so they start off
    // there; the Plan chip turns them on (and that choice is remembered).
    const narrow = typeof window !== 'undefined' && window.innerWidth < 640;
    try {
      const saved = localStorage.getItem('clusterMapShowPlan');
      return saved == null ? !narrow : saved !== '0';
    } catch { return !narrow; }
  });
  // The wall is drawn scaled, which the arrow measurement doesn't account for.
  const showPlan = showPlanSaved && !wall;
  const setShowPlan = (v) => { setShowPlanState(v); try { localStorage.setItem('clusterMapShowPlan', v ? '1' : '0'); } catch {} };

  // Find-on-map: free text + one quick filter. Matches glow, the rest dim.
  const [query, setQuery] = useState('');
  const [quick, setQuick] = useState(null);
  const q = query.trim().toLowerCase();
  const quickDef = QUICK_FILTERS.find(f => f.id === quick);
  const findActive = !!q || !!quickDef;
  const allGuests = Object.values(data.guests || {});
  const roles = nodeRoleMap || nodeRoles({ nodes: data.nodes, recommendations, maintenanceNodes });
  const isMatch = (g) => matchesQuery(g, q) && (!quickDef || quickDef.test(g));
  const matches = findActive ? allGuests.filter(isMatch) : [];
  const visibleMatches = matches.filter(g => showPoweredOffGuests || g.status === 'running');
  const hiddenMatchCount = matches.length - visibleMatches.length;
  const matchesByNode = {};
  visibleMatches.forEach(g => { matchesByNode[g.node] = (matchesByNode[g.node] || 0) + 1; });
  const quickCounts = {};
  QUICK_FILTERS.forEach(f => { quickCounts[f.id] = allGuests.filter(g => matchesQuery(g, q) && f.test(g)).length; });
  const clearFind = () => { setQuery(''); setQuick(null); };
  const handleFindKey = (e) => {
    if (e.key === 'Escape') clearFind();
    if (e.key === 'Enter' && visibleMatches.length === 1) {
      const g = visibleMatches[0];
      setSelectedGuestDetails({ ...g, currentNode: g.node });
    }
  };

  // Move preview. Desktop: drag a bubble (`drag` while in flight, `pendingMove`
  // once dropped). Touch: tap a bubble to open the "Move to…" sheet.
  const [isTouch] = useState(detectTouch);
  const [drag, setDrag] = useState(null);               // { vmid }
  const [dragOver, setDragOver] = useState(null);       // node name under the pointer
  const [pendingMove, setPendingMove] = useState(null); // { vmid, to }
  const [touchGuest, setTouchGuest] = useState(null);   // vmid with the sheet open
  // Affinity / anti-affinity: hovering a guest rings its rule partners.
  const [placementRules, setPlacementRules] = useState(null);
  const [hoverVmid, setHoverVmid] = useState(null);
  useEffect(() => {
    let alive = true;
    fetchPlacementRules().then(r => { if (alive && r && r.success) setPlacementRules(r.rules || []); });
    return () => { alive = false; };
  }, [data.collected_at]);
  const links = hoverVmid != null && placementRules
    ? ruleLinks(placementRules, hoverVmid, v => data.guests?.[v]?.node)
    : null;
  const linking = !!(links && links.rules.length);
  const previewPanelRef = useRef(null);
  const findGuest = (vmid) => (vmid == null ? null : allGuests.find(g => g.vmid === vmid) || null);
  const previewVmid = drag ? drag.vmid : pendingMove ? pendingMove.vmid : null;
  const previewGuest = findGuest(previewVmid);
  const pendingGuest = pendingMove ? findGuest(pendingMove.vmid) : null;
  const sheetGuest = findGuest(touchGuest);

  // Drop the preview if the guest vanished or already moved (data refresh).
  useEffect(() => {
    if (pendingMove && (!pendingGuest || pendingGuest.node === pendingMove.to)) setPendingMove(null);
  }, [data]);

  // Bring the dropped-move panel into view and let Escape cancel it.
  useEffect(() => {
    if (!pendingMove) return undefined;
    previewPanelRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });
    const onKey = (e) => { if (e.key === 'Escape') setPendingMove(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pendingMove]);

  const openConfirm = (guest, target) => {
    if (!guest || !canMigrate || !setConfirmMigration) return;
    setConfirmMigration(toConfirmMigration(guest, target));
    setPendingMove(null);
    setTouchGuest(null);
  };
  const endDrag = () => { setDrag(null); setDragOver(null); };

  // Per node: is its "+N stopped" chip expanded into bubbles?
  const [openStopped, setOpenStopped] = useState(() => new Set());
  const toggleStopped = (name) => setOpenStopped(prev => {
    const next = new Set(prev);
    if (next.has(name)) next.delete(name); else next.add(name);
    return next;
  });
  const guestsById = {};
  allGuests.forEach(g => { guestsById[String(g.vmid)] = g; });

  const mapAreaRef = useRef(null);
  const nodeRefs = useRef({});
  const [arrows, setArrows] = useState([]);
  // Extra room above the node cards for arcs stacked over the row.
  const [arcPad, setArcPad] = useState(0);
  const [openEdge, setOpenEdge] = useState(null); // edge key with its guest list open

  // Pending moves, one edge per source → target node. Guests migrating or
  // just migrated drop out, so an edge disappears once its moves run.
  const inFlight = {};
  Object.keys(guestsMigrating || {}).forEach(id => { if (guestsMigrating[id] === true) inFlight[id] = true; });
  Object.keys(completedMigrations || {}).forEach(id => { inFlight[id] = true; });
  const plannedEdges = groupPlannedMoves({ recommendations, approvalQueue, guests: data.guests, inFlight });
  const plannedCount = plannedEdges.reduce((n, e) => n + e.count, 0);
  const plannedVmids = new Set();
  plannedEdges.forEach(e => e.guests.forEach(g => plannedVmids.add(String(g.vmid))));
  const edgesKey = plannedEdges.map(e => `${e.key}:${e.kind}:${e.guests.map(g => g.vmid).join(',')}`).join('|');

  // Measure the node cards and route the planned-move edges around them.
  useLayoutEffect(() => {
    if (!showPlan || !mapAreaRef.current || plannedEdges.length === 0) { setArrows([]); setArcPad(0); return undefined; }
    const measure = () => {
      const c = mapAreaRef.current;
      if (!c) return;
      const cRect = c.getBoundingClientRect();
      const rects = {};
      Object.entries(nodeRefs.current).forEach(([name, el]) => {
        if (!el || !el.isConnected) return;
        const r = el.getBoundingClientRect();
        rects[name] = { left: r.left - cRect.left, top: r.top - cRect.top, right: r.right - cRect.left, bottom: r.bottom - cRect.top };
      });
      const laid = layoutPlannedMoves(plannedEdges, rects, cRect.width);
      setArrows(laid);
      // Keep the highest arc and its count badge 4 px inside the map area;
      // the re-measure after the padding changes settles on the same value.
      const top = plannedMovesTop(laid);
      setArcPad(p => {
        const next = Math.max(0, Math.round(p + 4 - top));
        return Math.abs(next - p) < 2 ? p : next;
      });
    };
    measure();
    const t = setTimeout(measure, 80);
    window.addEventListener('resize', measure);
    let ro = null;
    try { ro = new ResizeObserver(measure); ro.observe(mapAreaRef.current); } catch { ro = null; }
    return () => { clearTimeout(t); window.removeEventListener('resize', measure); if (ro) ro.disconnect(); };
  }, [showPlan, edgesKey, clusterMapViewMode, showPoweredOffGuests, openStopped, colorMode, collapsedSections, data, arcPad]);

  // Close the open guest list when its edge goes away or on Escape.
  useEffect(() => {
    if (openEdge && !plannedEdges.some(e => e.key === openEdge)) setOpenEdge(null);
  }, [edgesKey]);
  useEffect(() => {
    if (!openEdge) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setOpenEdge(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openEdge]);
  const openArrow = openEdge && showPlan ? arrows.find(a => a.key === openEdge) : null;

  // When embedded, the parent owns the section card and header.
  const Wrapper = embedded ? React.Fragment : 'div';
  const wrapperProps = embedded ? {} : { className: `${GLASS_CARD} overflow-hidden` };
  const isCollapsed = embedded ? false : collapsedSections.clusterMap;

  return (
    <Wrapper {...wrapperProps}>
      {!wall && <div className={`flex flex-wrap items-center justify-between gap-y-3 ${embedded ? 'mb-3' : 'mb-6'}`}>
        {!embedded && (
          <div className="flex items-center gap-3 min-w-0">
            <div className={iconBadge('teal', 'cyan')}>
              <Server size={ICON.section} className="text-pb-text dark:text-white" />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg sm:text-2xl font-bold text-pb-text dark:text-white">Cluster Map</h2>
              <p className="text-sm text-pb-text2 dark:text-gray-400 mt-0.5">Visual cluster overview</p>
            </div>
            <button
              onClick={() => toggleSection('clusterMap')}
              className="ml-2 p-2 hover:bg-pb-surface2 dark:hover:bg-slate-700 rounded-lg transition-all duration-200"
              title={collapsedSections.clusterMap ? "Expand section" : "Collapse section"}
            >
              <ChevronDown size={ICON.section} className={`text-pb-text2 dark:text-gray-400 transition-transform duration-200 ${!collapsedSections.clusterMap ? 'rotate-180' : ''}`} />
            </button>
          </div>
        )}
        {!isCollapsed && (
          <div className="flex items-center gap-4 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="text-sm text-pb-text2 dark:text-gray-400" id="map-powered-off">Show powered off:</span>
              <Toggle className="" label="Show powered-off guests" checked={showPoweredOffGuests} onChange={() => setShowPoweredOffGuests(!showPoweredOffGuests)} />
            </div>
            {/* Phones: the label sits above the buttons, which then get the full width. */}
            <div className="flex flex-col items-start gap-1 sm:flex-row sm:items-center sm:gap-2">
              <span className="text-sm text-pb-text2 dark:text-gray-400 whitespace-nowrap shrink-0">View by:</span>
              <div role="group" aria-label="View the map by" className="flex flex-wrap rounded-lg bg-pb-surface2 dark:bg-slate-700 p-1">
                <button
                  onClick={() => setClusterMapViewMode('cpu')}
                  className={`${TAP_TARGET} flex items-center gap-0.5 px-3 py-1 text-sm rounded transition-colors ${
                    clusterMapViewMode === 'cpu'
                      ? 'bg-blue-600 text-white'
                      : 'text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'
                  }`}
                  title="CPU"
                  aria-pressed={clusterMapViewMode === 'cpu'}
                >
                  <Cpu size={14} /><span className="sm:hidden ml-1">CPU</span><span className="hidden sm:inline ml-1">CPU</span>
                </button>
                <button
                  onClick={() => setClusterMapViewMode('memory')}
                  className={`${TAP_TARGET} flex items-center gap-0.5 px-3 py-1 text-sm rounded transition-colors ${
                    clusterMapViewMode === 'memory'
                      ? 'bg-blue-600 text-white'
                      : 'text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'
                  }`}
                  title="Memory"
                  aria-pressed={clusterMapViewMode === 'memory'}
                >
                  <MemoryStick size={14} /><span className="sm:hidden ml-1">Mem</span><span className="hidden sm:inline ml-1">Memory</span>
                </button>
                <button
                  onClick={() => setClusterMapViewMode('allocated')}
                  className={`${TAP_TARGET} flex items-center gap-0.5 px-3 py-1 text-sm rounded transition-colors ${
                    clusterMapViewMode === 'allocated'
                      ? 'bg-blue-600 text-white'
                      : 'text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'
                  }`}
                  title="Allocated"
                  aria-pressed={clusterMapViewMode === 'allocated'}
                >
                  <Database size={14} /><span className="sm:hidden ml-1">Alloc</span><span className="hidden sm:inline ml-1">Allocated</span>
                </button>
                <button
                  onClick={() => setClusterMapViewMode('disk_io')}
                  className={`${TAP_TARGET} flex items-center gap-0.5 px-3 py-1 text-sm rounded transition-colors ${
                    clusterMapViewMode === 'disk_io'
                      ? 'bg-blue-600 text-white'
                      : 'text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'
                  }`}
                  title="Disk I/O"
                  aria-pressed={clusterMapViewMode === 'disk_io'}
                >
                  <Zap size={14} /><span className="sm:hidden ml-1">Disk</span><span className="hidden sm:inline ml-1">Disk I/O</span>
                </button>
                <button
                  onClick={() => setClusterMapViewMode('network')}
                  className={`${TAP_TARGET} flex items-center gap-0.5 px-3 py-1 text-sm rounded transition-colors ${
                    clusterMapViewMode === 'network'
                      ? 'bg-blue-600 text-white'
                      : 'text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'
                  }`}
                  title="Network"
                  aria-pressed={clusterMapViewMode === 'network'}
                >
                  <Globe size={14} /><span className="sm:hidden ml-1">Net</span><span className="hidden sm:inline ml-1">Network</span>
                </button>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm text-pb-text2 dark:text-gray-400">Color:</span>
              <div className="flex rounded-lg bg-pb-surface2 dark:bg-slate-700 p-1">
                {[{ id: 'type', label: 'Type' }, { id: 'load', label: 'Load' }].map(m => (
                  <button
                    key={m.id}
                    onClick={() => setColor(m.id)}
                    className={`${TAP_TARGET} px-3 py-1 text-sm rounded transition-colors ${
                      colorMode === m.id ? 'bg-blue-600 text-white' : 'text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'
                    }`}
                    title={m.id === 'type' ? 'Color circles by guest type (VM/CT)' : 'Color circles by load (green→red)'}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
            {plannedEdges.length > 0 && (
              <button
                onClick={() => setShowPlan(!showPlan)}
                className={`${TAP_TARGET} px-3 py-1 text-sm rounded-lg transition-colors flex items-center gap-1.5 ${
                  showPlan ? 'bg-amber-400 text-amber-950' : 'bg-pb-surface2 dark:bg-slate-700 text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'
                }`}
                title={`${showPlan ? 'Hide' : 'Show'} planned moves on the map`}
              >
                <MoveRight size={14} />{showPlan ? `Plan (${plannedCount})` : `Show plan (${plannedCount})`}
              </button>
            )}
          </div>
        )}
      </div>}

      {!isCollapsed && !wall && (
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <div className="relative w-full sm:w-72">
            <Search size={ICON.inline} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 dark:text-pb-text3-dark pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={handleFindKey}
              placeholder="Find by name, ID, tag or IP"
              aria-label="Find guest on map"
              className={`${INPUT_FIELD} !pl-9 !pr-8`}
            />
            {query && (
              <button onClick={() => setQuery('')} className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-pb-text-dark" aria-label="Clear search">
                <X size={ICON.inline} />
              </button>
            )}
          </div>
          {QUICK_FILTERS.filter(f => quickCounts[f.id] > 0 || quick === f.id).map(f => (
            <button
              key={f.id}
              onClick={() => setQuick(quick === f.id ? null : f.id)}
              className={`${FILTER_CHIP} ${quick === f.id ? FILTER_CHIP_ACTIVE : FILTER_CHIP_INACTIVE}`}
              title={`Highlight guests: ${f.label.toLowerCase()}`}
            >
              {f.label} <span className="opacity-60 tabular-nums">{quickCounts[f.id]}</span>
            </button>
          ))}
          {findActive && (
            <div className="flex items-center gap-2 text-xs text-pb-text2 dark:text-gray-400 sm:ml-auto">
              <span className="font-semibold text-pb-text dark:text-gray-200">
                {visibleMatches.length} match{visibleMatches.length === 1 ? '' : 'es'}
              </span>
              {Object.keys(matchesByNode).sort().map(n => (
                <button
                  key={n}
                  onClick={() => nodeRefs.current[n]?.scrollIntoView({ behavior: scrollBehavior(), block: 'center' })}
                  className="tabular-nums hover:text-pb-text dark:hover:text-gray-200"
                  title={`Jump to ${n}`}
                >
                  {n} <span className="font-semibold text-sky-600 dark:text-sky-400">×{matchesByNode[n]}</span>
                </button>
              ))}
              {hiddenMatchCount > 0 && (
                <button onClick={() => setShowPoweredOffGuests(true)} className="underline decoration-dotted hover:text-pb-text dark:hover:text-gray-200">
                  +{hiddenMatchCount} powered off (show)
                </button>
              )}
              {visibleMatches.length === 1 && <span className="hidden sm:inline text-pb-text2 dark:text-pb-text3-dark">— Enter to open</span>}
              <button onClick={clearFind} className="text-pb-accent dark:text-pb-accent-dark hover:underline">Clear</button>
            </div>
          )}
        </div>
      )}

      {!isCollapsed && !pendingMove && !wall && (
        <div className="flex items-center gap-1.5 text-xs text-pb-text2 dark:text-pb-text3-dark mb-1">
          <MoveRight size={12} className="shrink-0" />
          {isTouch
            ? 'Tap a guest to preview moving it to another node.'
            : 'Drag a guest onto another node to preview the move.'}
        </div>
      )}

      {!isCollapsed && pendingMove && pendingGuest && (
        <div className="mb-2">
          <MovePreviewPanel
            panelRef={previewPanelRef}
            guest={pendingGuest}
            targetName={pendingMove.to}
            nodes={data.nodes}
            allGuests={allGuests}
            maintenanceNodes={maintenanceNodes}
            canMigrate={canMigrate && !!setConfirmMigration}
            onReview={() => openConfirm(pendingGuest, pendingMove.to)}
            onCancel={() => setPendingMove(null)}
          />
        </div>
      )}

      {sheetGuest && !wall && (
        <MoveToSheet
          guest={sheetGuest}
          nodes={data.nodes}
          allGuests={allGuests}
          maintenanceNodes={maintenanceNodes}
          canMigrate={canMigrate && !!setConfirmMigration}
          onReview={(target) => openConfirm(sheetGuest, target)}
          onDetails={() => { setTouchGuest(null); setSelectedGuestDetails({ ...sheetGuest, currentNode: sheetGuest.node }); }}
          onClose={() => setTouchGuest(null)}
        />
      )}

      {!isCollapsed && (
        <div ref={mapAreaRef} className="relative" style={wall ? undefined : { minHeight: '400px' }}>
          {showPlan && arrows.length > 0 && (
            <svg className="absolute inset-0 w-full h-full pointer-events-none z-30" style={{ overflow: 'visible' }} aria-label="Planned moves">
              <defs>
                {Object.entries(PLANNED_MOVE).map(([kind, t]) => (
                  <marker key={kind} id={`plannedHead-${kind}`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">
                    <path d="M0,0 L8,4 L0,8 Z" fill={t.stroke} />
                  </marker>
                ))}
              </defs>
              {arrows.map(a => {
                const t = PLANNED_MOVE[a.kind];
                return (
                  <path key={a.key} d={a.d} fill="none" stroke={t.stroke} strokeWidth={edgeWidth(a.count)}
                    strokeDasharray={t.dash} strokeLinejoin="round" markerEnd={`url(#plannedHead-${a.kind})`} />
                );
              })}
              {arrows.map(a => {
                const t = PLANNED_MOVE[a.kind];
                const w = a.count > 9 ? 22 : 16;
                return (
                  <g
                    key={`${a.key}-n`}
                    transform={`translate(${a.mid.x},${a.mid.y})`}
                    className={`${t.text} cursor-pointer`}
                    style={{ pointerEvents: 'auto' }}
                    onClick={() => setOpenEdge(openEdge === a.key ? null : a.key)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpenEdge(openEdge === a.key ? null : a.key); } else if (e.key === 'Escape') setOpenEdge(null); }}
                    tabIndex={0}
                    role="button"
                    aria-expanded={openEdge === a.key}
                    aria-label={edgeTitle(a)}
                  >
                    <title>{edgeTitle(a)}</title>
                    <rect x={-14} y={-14} width={28} height={28} fill="transparent" />
                    <rect x={-w / 2} y={-8} width={w} height={16} rx={8} className="fill-white dark:fill-slate-900" stroke={t.stroke} strokeWidth="1.5" />
                    <text y="0.5" textAnchor="middle" dominantBaseline="middle" fill="currentColor" fontSize="10" fontWeight="700">{a.count}</text>
                  </g>
                );
              })}
            </svg>
          )}
          {openArrow && (
            <div
              className="absolute z-40 -translate-x-1/2 mt-3 px-2.5 py-1.5 rounded-lg bg-pb-surface dark:bg-slate-800 border border-pb-border dark:border-slate-700 shadow-lg text-xs text-pb-text dark:text-gray-100 max-w-[220px]"
              style={{ left: Math.min(Math.max(110, openArrow.mid.x), (mapAreaRef.current?.clientWidth || Infinity) - 110), top: openArrow.mid.y }}
              onClick={() => setOpenEdge(null)}
            >
              <div className="font-semibold tabular-nums whitespace-nowrap">
                {openArrow.from} → {openArrow.to}
                {openArrow.kind === 'approval' && <span className={`ml-1 font-normal ${PLANNED_MOVE.approval.text}`}>awaiting approval</span>}
              </div>
              {openArrow.guests.map(g => (
                <div key={g.vmid} className="truncate text-pb-text2 dark:text-gray-400">
                  {g.name}
                  {g.approval && openArrow.kind !== 'approval' && <span className={`ml-1 ${PLANNED_MOVE.approval.text}`}>awaiting approval</span>}
                </div>
              ))}
            </div>
          )}
          <div
            className={`grid gap-x-4 gap-y-10 items-start ${wall ? 'pt-3 pb-2' : 'py-6'}`}
            style={{ gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${NODE_COL_MIN}px), 1fr))`, ...(arcPad ? { paddingTop: 24 + arcPad } : null) }}
          >
            {Object.values(data.nodes).slice().sort((a, b) => a.name.localeCompare(b.name)).map(node => {
              const allNodeGuests = Object.values(data.guests || {}).filter(g => g.node === node.name);
              const bySize = (a, b) => guestMetric(b, clusterMapViewMode) - guestMetric(a, clusterMapViewMode) || a.vmid - b.vmid;
              const runningGuests = allNodeGuests.filter(g => g.status === 'running');
              const stoppedGuests = allNodeGuests.filter(g => g.status !== 'running');
              const poweredOffCount = stoppedGuests.length;
              // Stopped guests collapse into one "+N stopped" chip per node so a
              // node with many powered-off guests doesn't tower over the rest.
              // A stopped guest still shows when the search finds it or it is
              // being previewed.
              const stoppedOpen = openStopped.has(node.name);
              const shownStopped = !showPoweredOffGuests ? []
                : stoppedOpen ? stoppedGuests
                : stoppedGuests.filter(g => (findActive && isMatch(g)) || g.vmid === previewVmid);
              const collapsedStopped = showPoweredOffGuests ? stoppedGuests.length - shownStopped.length : 0;
              const nodeGuests = [...runningGuests.slice().sort(bySize), ...shownStopped.slice().sort(bySize)];
              const anch = anchoredCpu(node, guestsById);
              const vcpus = runningGuests.reduce((sum, g) => sum + (g.cpu_cores || 0), 0);
              const memUsedGb = (node.mem_percent || 0) / 100 * (node.total_mem_gb || 0);
              const maxResources = Math.max(...Object.values(data.guests || {})
                .filter(g => showPoweredOffGuests || g.status === 'running')
                .map(g => guestMetric(g, clusterMapViewMode)), 1);

              const ns = nodeScores && nodeScores[node.name];
              const rating = ns && typeof ns.suitability_rating === 'number' ? ns.suitability_rating : null;
              const isMaint = maintenanceNodes.has(node.name);
              const role = roles[node.name] || null;
              const scored = node.status === 'online' && !isMaint && rating != null;
              const sc = scored ? scoreHex(rating) : null;
              const nodeIowait = node.metrics?.current_iowait || 0;

              const nodeMatchCount = matchesByNode[node.name] || 0;

              // Move preview: the source frees load; while dragging every other
              // node shows its estimate, after a drop only the chosen target does.
              const pv = previewGuest && (drag || previewGuest.node === node.name || pendingMove?.to === node.name)
                ? nodePreview(node, previewGuest, maintenanceNodes, allGuests, data.nodes[previewGuest.node])
                : null;
              const isDropHover = !!drag && dragOver === node.name;
              const isDropTarget = isDropHover || pendingMove?.to === node.name;
              const committedPct = node.committed_mem_gb != null && node.total_mem_gb > 0
                ? node.committed_mem_gb / node.total_mem_gb * 100 : null;

              return (
                <div
                  key={node.name}
                  className={`flex flex-col items-center gap-4 rounded-xl transition-colors ${findActive && nodeMatchCount === 0 && !pv ? 'opacity-50' : ''} ${isDropHover ? (pv?.blocked ? 'bg-red-500/10' : 'bg-sky-500/10') : ''}`}
                  onDragOver={(e) => {
                    if (!drag || pv?.role !== 'target' || pv.blocked) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOver !== node.name) setDragOver(node.name);
                  }}
                  onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(d => (d === node.name ? null : d)); }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (drag && pv?.role === 'target' && !pv.blocked) setPendingMove({ vmid: drag.vmid, to: node.name });
                    endDrag();
                  }}
                >
                  {/* Host Node */}
                  <div className="relative group">
                    {findActive && nodeMatchCount > 0 && (
                      <div className="absolute -bottom-2.5 left-1/2 -translate-x-1/2 z-20 px-1.5 py-0.5 rounded-md bg-sky-500 text-white text-[11px] font-bold tabular-nums whitespace-nowrap shadow-sm">
                        {nodeMatchCount} match{nodeMatchCount === 1 ? '' : 'es'}
                      </div>
                    )}
                    {scored && (
                      <div
                        className="absolute -top-2 -right-2 z-20 flex items-center gap-1 pl-1.5 pr-1.5 py-0.5 rounded-md bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm border border-pb-border/70 dark:border-slate-700/70 shadow-sm"
                        title={`Headroom ${Math.round(rating)} / 100 — ${ns.suitable ? 'suitable migration target' : 'not a good target'}. ${HEADROOM_HINT}`}
                      >
                        <span className="w-1.5 h-1.5 rounded-full" style={{ background: sc }} />
                        <span className="text-[11px] uppercase tracking-wide font-semibold text-pb-text2 dark:text-gray-400">Headroom</span>
                        <span className="text-[11px] font-bold tabular-nums text-pb-text dark:text-gray-100">{Math.round(rating)}</span>
                      </div>
                    )}
                    <div
                      ref={el => { if (el) nodeRefs.current[node.name] = el; }}
                      onClick={() => setSelectedNode(node)}
                      role="button" tabIndex={0} aria-label={`Node ${node.name}: open details`}
                      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setSelectedNode(node); } }}
                      style={isDropTarget
                        ? { borderColor: '#38bdf8', boxShadow: '0 0 0 3px rgba(56,189,248,0.35)' }
                        : scored ? { borderColor: `${sc}55`, boxShadow: `0 0 14px -4px ${sc}66, inset 0 0 26px -12px ${sc}99` } : undefined}
                      className={`relative w-48 rounded-lg border-4 flex flex-col items-center justify-between p-2.5 cursor-pointer transition-all hover:shadow-xl hover:scale-105 ${
                      isMaint
                        ? 'bg-yellow-50 dark:bg-yellow-900/20 border-yellow-600 hover:border-yellow-500'
                        : scored
                        ? 'bg-pb-bg dark:bg-gray-900'
                        : node.status === 'online'
                        ? 'bg-pb-bg dark:bg-gray-900 border-dashed border-slate-400 dark:border-slate-500'
                        : 'bg-white dark:bg-slate-800 border-gray-600'
                    }`}>
                      {/* Role in balancing: thin left edge (inside the headroom border) */}
                      {role && (
                        <span aria-hidden="true" className="absolute left-0 inset-y-0 w-1 rounded-l-sm" style={{ background: NODE_ROLE[role.kind].edge }} />
                      )}
                      {/* Node header */}
                      <div className="flex flex-col items-center z-10">
                        <Server className={`w-5 h-5 sm:w-7 sm:h-7 ${maintenanceNodes.has(node.name) ? 'text-yellow-700 dark:text-yellow-400' : node.status === 'online' ? 'text-blue-600 dark:text-blue-400' : 'text-pb-text2 dark:text-pb-text3-dark'}`} />
                        <div className="text-sm font-bold text-pb-text dark:text-white mt-1">{node.name}</div>
                        <NodeRoleMarker role={role} label size={12} />
                        {failedDisks(node.disks).length > 0 && (
                          <div className="text-[11px] font-semibold text-red-600 dark:text-red-400" title={`SMART failed: ${failedDisks(node.disks).join(', ')}`}>Disk failed</div>
                        )}
                        <div className="text-xs text-pb-text2 dark:text-gray-400">
                          {runningGuests.length} running
                          {!showPoweredOffGuests && poweredOffCount > 0 && (
                            <span className="text-pb-text2 dark:text-pb-text3-dark"> (+{poweredOffCount} off)</span>
                          )}
                        </div>
                      </div>

                      {/* Capacity indicators — values shown inline, no hover needed */}
                      <div className="w-full space-y-1.5 z-10 mt-2">
                        <NodeMeter
                          label="CPU"
                          pct={node.cpu_percent}
                          detail={`${vcpus} vCPU / ${node.cpu_cores || 0}c`}
                          barClass={limitBar(node.cpu_percent || 0, thresholds?.cpu ?? 60, 'bg-blue-500')}
                          ghost={pv && !pv.blocked ? pv.cpu : null}
                          anchored={anch ? anch.pct : 0}
                          title={anch ? anchoredTitle(node, anch) : undefined}
                        />
                        {anch && anch.pct >= 5 && (
                          <div
                            className="flex items-center gap-1 text-[11px] leading-3 text-pb-text2 dark:text-pb-text3-dark min-w-0"
                            title={anchoredTitle(node, anch)}
                          >
                            <span className="inline-block w-2.5 h-2 rounded-sm shrink-0 bg-slate-400 dark:bg-slate-500" style={{ backgroundImage: HATCH }} />
                            <span className="truncate">
                              {Math.round(anch.pct)}% stays put{anch.guests[0] ? `: ${anch.guests[0].name}` : ''}
                              {anch.guests.length > 1 ? ` +${anch.guests.length - 1}` : ''}
                            </span>
                          </div>
                        )}
                        <NodeMeter
                          label="MEM"
                          pct={node.mem_percent}
                          detail={node.total_mem_gb ? `${memUsedGb.toFixed(0)}/${node.total_mem_gb.toFixed(0)} GB` : null}
                          barClass={limitBar(node.mem_percent || 0, thresholds?.mem ?? 70, 'bg-emerald-500')}
                          ghost={pv && !pv.blocked ? pv.mem : null}
                        />
                        <NodeMeter
                          label="IO wait"
                          pct={nodeIowait}
                          dim={node.iowait_exempt}
                          barClass={node.iowait_exempt ? 'bg-slate-400' : limitBar(nodeIowait, thresholds?.iowait ?? 30, 'bg-orange-400', true)}
                          badge={node.iowait_exempt && (
                            <span className="text-amber-700 dark:text-amber-400" title={`IOWait exempt — excluded from scoring (${(node.iowait_exempt_guests || []).map(g => g.name).join(', ') || 'passthrough'})`}>⊘</span>
                          )}
                        />
                        {committedPct != null && (
                          <div
                            className={`text-[11px] text-center pt-0.5 tabular-nums ${committedPct > 100 ? 'text-orange-700 dark:text-orange-400 font-semibold' : 'text-pb-text2 dark:text-pb-text3-dark'}`}
                            title="Memory allocated to running guests vs. physical RAM (over 100% = overcommitted)"
                          >
                            {node.committed_mem_gb.toFixed(0)} GB committed ({Math.round(committedPct)}%)
                          </div>
                        )}
                      </div>
                    </div>

                  </div>

                  {/* Move preview readout — always labelled as an estimate */}
                  {pv && (
                    <div
                      className={`-mt-1 px-2 py-0.5 rounded-md text-[11px] font-semibold tabular-nums text-center ${
                        pv.role === 'source' ? 'bg-slate-500/15 text-pb-text2 dark:text-gray-300'
                          : pv.blocked ? 'bg-red-500/15 text-red-600 dark:text-red-300'
                          : pv.warn ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                      }`}
                      title={pv.checks.map(c => c.text).join('\n') || 'Estimate from current usage'}
                    >
                      {pv.blocked
                        ? (pv.checks.find(c => c.level === 'block')?.text || 'Not available')
                        : `${pv.role === 'source' ? 'After (est.)' : 'If here (est.)'}: CPU ${Math.round(pv.cpu)}% · MEM ${Math.round(pv.mem)}%`}
                      {!pv.blocked && pv.role === 'target' && pv.committedPct != null && pv.committedPct > 100 && (
                        <div className="font-normal text-orange-700 dark:text-orange-400">{Math.round(pv.committedPct)}% RAM committed</div>
                      )}
                    </div>
                  )}

                  {/* Connection line */}
                  {(nodeGuests.length > 0 || collapsedStopped > 0) && (
                    <div className="w-0.5 h-8 bg-gradient-to-b from-blue-600 to-transparent"></div>
                  )}

                  {/* No guests label */}
                  {nodeGuests.length === 0 && (
                    <div className="text-xs text-pb-text2 dark:text-pb-text3-dark italic mt-2">
                      {collapsedStopped > 0 ? 'No running guests' : 'No guests'}
                    </div>
                  )}

                  {/* Guests */}
                  <div className="flex flex-wrap gap-x-2.5 gap-y-4 justify-center w-full">
                    {nodeGuests.map(guest => {
                      const cpuUsage = guest.cpu_current || 0;
                      const memPercent = guest.mem_max_gb > 0 ? ((guest.mem_used_gb || 0) / guest.mem_max_gb) * 100 : 0;

                      const resourceValue = guestMetric(guest, clusterMapViewMode);

                      const sizeRatio = maxResources > 0 ? (resourceValue / maxResources) : 0.3;
                      const size = Math.max(36, Math.min(80, 36 + (sizeRatio * 44)));

                      const guestType = (guest.type || '').toUpperCase();
                      const isVM = isVmType(guest);
                      const hasRec = showPlan && plannedVmids.has(String(guest.vmid));
                      const getGuestColor = () => {
                        if (guestType === 'CT' || guestType === 'LXC') return 'bg-green-600';
                        if (isVM) return 'bg-purple-600';
                        return 'bg-gray-600';
                      };

                      // Check migration status for this guest
                      const isMigrating = guestsMigrating[guest.vmid] === true;
                      const progress = migrationProgress[guest.vmid];
                      const isCompleted = completedMigrations[guest.vmid] !== undefined;
                      const isStopped = guest.status !== 'running';
                      const matched = findActive && isMatch(guest);
                      const dimmed = findActive && !matched;
                      const isPreviewed = previewVmid === guest.vmid;
                      const canDrag = !wall && !isTouch && !isMigrating && !guest.local_disks?.is_pinned;
                      const isHovered = String(hoverVmid) === String(guest.vmid);
                      const partner = linking ? links.partners.get(String(guest.vmid)) : null;
                      const ruleRing = partner === 'anti-affinity'
                        ? 'ring-[3px] ring-red-500 ring-offset-2 ring-offset-white dark:ring-offset-pb-surface-dark'
                        : partner === 'affinity'
                          ? 'ring-[3px] ring-emerald-400 ring-offset-2 ring-offset-white dark:ring-offset-pb-surface-dark'
                          : '';
                      const myRules = isHovered && linking ? links.rules : null;

                      return (
                        <div key={guest.vmid}
                          onMouseEnter={isTouch ? undefined : () => setHoverVmid(guest.vmid)}
                          onMouseLeave={isTouch ? undefined : () => setHoverVmid(v => (String(v) === String(guest.vmid) ? null : v))}
                          className={`relative group flex flex-col items-center transition-opacity ${dimmed ? 'opacity-20' : linking && !partner && !isHovered ? 'opacity-40' : ''} ${isHovered ? 'z-40' : partner ? 'z-20' : ''}`}>
                          <div
                            draggable={canDrag}
                            onDragStart={(e) => {
                              e.dataTransfer.effectAllowed = 'move';
                              e.dataTransfer.setData('text/plain', String(guest.vmid));
                              setPendingMove(null);
                              setDrag({ vmid: guest.vmid });
                            }}
                            onDragEnd={endDrag}
                            className={`relative rounded-full ${colorMode === 'load' ? '' : getGuestColor()} flex items-center justify-center text-white font-bold shadow-lg hover:shadow-xl transition-all cursor-pointer hover:ring-2 hover:ring-blue-400 ${colorMode === 'load' ? (isVM ? 'ring-2 ring-purple-400/80' : 'ring-2 ring-emerald-400/80') : ''} ${hasRec ? 'ring-2 ring-amber-400 ring-offset-2 ring-offset-transparent' : ''} ${isMigrating ? 'animate-pulse ring-2 ring-yellow-400 shadow-lg shadow-yellow-400/50' : ''} ${isCompleted ? 'ring-2 ring-green-400' : ''} ${matched || isPreviewed ? 'ring-[3px] ring-sky-400 ring-offset-2 ring-offset-white dark:ring-offset-pb-surface-dark' : ''} ${ruleRing} ${isStopped && !matched && !isPreviewed ? 'opacity-40' : ''} ${canDrag ? 'active:cursor-grabbing' : ''}`}
                            style={{width: `${size}px`, height: `${size}px`, fontSize: `${Math.max(11, size/4)}px`, ...(colorMode === 'load' ? { background: heatHex(sizeRatio) } : {})}}
                            onClick={() => {
                              if (isMigrating) return;
                              // The Overview's wall map only opens the guest; it has no move sheet.
                              if (isTouch && !wall) setTouchGuest(guest.vmid);
                              else setSelectedGuestDetails({...guest, currentNode: node.name});
                            }}
                            role="button" tabIndex={0}
                            onKeyDown={(e) => {
                              if (isMigrating || (e.key !== 'Enter' && e.key !== ' ')) return;
                              e.preventDefault();
                              setSelectedGuestDetails({...guest, currentNode: node.name});
                            }}
                            aria-label={`${guest.name || `Guest ${guest.vmid}`} (${guest.vmid}): open details`}
                          >
                            {guest.vmid}
                            {!isMigrating && !isCompleted && <GuestFlagTray guest={guest} />}
                          </div>
                          {matched && (
                            <div className="mt-2.5 max-w-[84px] truncate text-[11px] font-semibold text-sky-700 dark:text-sky-300" title={guest.name}>
                              {guest.name || `Guest ${guest.vmid}`}
                            </div>
                          )}

                          {/* Migration status badge */}
                          {isMigrating && (
                            <div className="absolute -top-1 -right-1 bg-amber-400 text-amber-950 text-xs font-bold rounded-full w-5 h-5 flex items-center justify-center shadow-lg">
                              <RefreshCw size={12} className="animate-spin" />
                            </div>
                          )}

                          {isCompleted && !isMigrating && (
                            <div className="absolute -top-1 -right-1 bg-green-500 text-white text-xs font-bold rounded-full w-5 h-5 flex items-center justify-center shadow-lg">
                              <CheckCircle size={12} />
                            </div>
                          )}

                          {/* Guest tooltip */}
                          <div className={`absolute bottom-full left-1/2 transform -translate-x-1/2 mb-3 px-4 py-3 bg-pb-surface dark:bg-gradient-to-br dark:from-gray-800 dark:via-gray-700 dark:to-gray-800 text-pb-text dark:text-white text-xs rounded-lg shadow-2xl border border-gray-200 dark:border-gray-700 opacity-0 group-hover:opacity-100 transition-all duration-300 pointer-events-none whitespace-nowrap z-10 ${isTouch || drag ? 'hidden' : ''}`}>
                            <div className="font-bold text-sm mb-2 text-blue-600 dark:text-blue-400 border-b border-gray-200 dark:border-gray-700 pb-2">
                              {guest.name || `Guest ${guest.vmid}`}
                              <span className="ml-2 text-pb-text2 dark:text-gray-400 font-normal text-xs">
                                ({((guest.type || '').toUpperCase() === 'VM' || (guest.type || '').toUpperCase() === 'QEMU') ? 'VM' : 'CT'})
                              </span>
                            </div>

                            {isMigrating && (
                              <div className="text-yellow-700 dark:text-yellow-400 font-bold bg-yellow-50 dark:bg-yellow-900/30 px-2 py-1 rounded mb-2">
                                Migrating… {progress?.percentage ? `${progress.percentage}%` : ''}
                              </div>
                            )}
                            {isCompleted && !isMigrating && (
                              <div className="text-green-700 dark:text-green-400 font-bold bg-green-50 dark:bg-green-900/30 px-2 py-1 rounded mb-2">
                                ✓ Migration Complete
                              </div>
                            )}

                            <div className="space-y-1.5">
                              {clusterMapViewMode === 'allocated' ? (
                                <>
                                  <div className="flex justify-between gap-4">
                                    <span className="text-pb-text dark:text-gray-300">CPU Cores:</span>
                                    <span className="font-semibold text-orange-700 dark:text-orange-400">{guest.cpu_cores || 0}</span>
                                  </div>
                                  <div className="flex justify-between gap-4">
                                    <span className="text-pb-text dark:text-gray-300">Memory Allocated:</span>
                                    <span className="font-semibold text-blue-600 dark:text-blue-400">{(guest.mem_max_gb || 0).toFixed(1)} GB</span>
                                  </div>
                                </>
                              ) : (
                                <>
                                  <div className="flex justify-between gap-4">
                                    <span className="text-pb-text dark:text-gray-300">CPU Usage:</span>
                                    <span className="font-semibold text-green-700 dark:text-green-400">{cpuUsage.toFixed(1)}%</span>
                                  </div>
                                  <div className="flex justify-between gap-4">
                                    <span className="text-pb-text dark:text-gray-300">Memory Usage:</span>
                                    <span className="font-semibold text-blue-600 dark:text-blue-400">{memPercent.toFixed(1)}%</span>
                                  </div>
                                  <div className="text-pb-text2 dark:text-gray-400 text-xs ml-auto">
                                    ({(guest.mem_used_gb || 0).toFixed(1)} / {(guest.mem_max_gb || 0).toFixed(1)} GB)
                                  </div>
                                </>
                              )}

                              <div className="flex justify-between gap-4">
                                <span className="text-pb-text dark:text-gray-300">Status:</span>
                                <span className={`font-semibold ${guest.status === 'running' ? 'text-green-700 dark:text-green-400' : 'text-pb-text2 dark:text-gray-400'}`}>
                                  {guest.status}
                                </span>
                              </div>

                              <div className="border-t border-gray-200 dark:border-gray-700 pt-1.5 mt-1.5 space-y-1">
                                <div className="flex justify-between gap-4">
                                  <span className="text-pb-text dark:text-gray-300">Disk Read:</span>
                                  <span className="font-semibold text-cyan-600 dark:text-cyan-400">{((guest.disk_read_bps || 0) / (1024 * 1024)).toFixed(2)} MB/s</span>
                                </div>
                                <div className="flex justify-between gap-4">
                                  <span className="text-pb-text dark:text-gray-300">Disk Write:</span>
                                  <span className="font-semibold text-cyan-600 dark:text-cyan-400">{((guest.disk_write_bps || 0) / (1024 * 1024)).toFixed(2)} MB/s</span>
                                </div>
                                <div className="flex justify-between gap-4">
                                  <span className="text-pb-text dark:text-gray-300">Net In:</span>
                                  <span className="font-semibold text-purple-600 dark:text-purple-400">{((guest.net_in_bps || 0) / (1024 * 1024)).toFixed(2)} MB/s</span>
                                </div>
                                <div className="flex justify-between gap-4">
                                  <span className="text-pb-text dark:text-gray-300">Net Out:</span>
                                  <span className="font-semibold text-purple-600 dark:text-purple-400">{((guest.net_out_bps || 0) / (1024 * 1024)).toFixed(2)} MB/s</span>
                                </div>
                              </div>

                              <GuestFlagList guest={guest} className="border-t border-gray-200 dark:border-gray-700 pt-2 mt-1.5 max-w-[240px]" />

                              {myRules && myRules.map(r => {
                                const anti = r.kind === 'anti-affinity';
                                return (
                                  <div key={r.id} className="border-t border-gray-200 dark:border-gray-700 pt-1.5 mt-1.5">
                                    <div className={`font-semibold ${anti ? 'text-red-600 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                                      {anti ? 'Keep apart from' : 'Keep with'}
                                      <span className="ml-1.5 font-normal text-pb-text2 dark:text-gray-400">{r.name} · {r.hard ? 'required' : 'preferred'}</span>
                                    </div>
                                    {r.others.map(o => (
                                      <div key={o.vmid} className="flex justify-between gap-4">
                                        <span className="text-pb-text dark:text-gray-200">{o.name}</span>
                                        <span className={o.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400 font-semibold'}>
                                          {o.ok ? '✓ ' : '✗ '}{anti ? (o.ok ? `on ${o.node || '?'}` : 'same node') : (o.ok ? 'same node' : `on ${o.node || '?'}`)}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Powered-off guests: one chip per node, expands in place */}
                  {showPoweredOffGuests && (stoppedOpen || collapsedStopped > 0) && (
                    <button
                      type="button"
                      onClick={() => toggleStopped(node.name)}
                      aria-expanded={stoppedOpen}
                      className={`${FILTER_CHIP} ${stoppedOpen ? FILTER_CHIP_ACTIVE : FILTER_CHIP_INACTIVE} !py-1 -mt-1 inline-flex items-center gap-1`}
                      title={stoppedOpen ? `Collapse ${node.name}'s powered-off guests` : `Show ${node.name}'s powered-off guests`}
                    >
                      {stoppedOpen ? `Hide ${poweredOffCount} stopped` : `+${collapsedStopped} stopped`}
                      <ChevronDown size={12} className={`transition-transform duration-200 ${stoppedOpen ? 'rotate-180' : ''}`} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {/* Legend (the wall keeps only the node roles) */}
          <div className={`flex flex-col items-center gap-2 ${wall ? 'mt-2' : 'mt-6'} text-xs text-pb-text2 dark:text-gray-400`}>
            {!wall && <>
            <div className="flex items-center justify-center gap-x-6 gap-y-2 flex-wrap">
              <div className="flex items-center gap-2">
                <div className="w-5 h-5 rounded-full bg-purple-600"></div>
                <span>VM</span>
              </div>
              <div className="flex items-center gap-2">
                <div className="w-5 h-5 rounded-full bg-green-600"></div>
                <span>Container</span>
              </div>
              <div className="flex flex-wrap justify-center items-center gap-x-1.5 gap-y-1" title="Node border colour by headroom score">
                <span className="whitespace-nowrap">Border = headroom</span>
                {[[headroomHex(80), '50+'], [headroomHex(40), '30–49'], [headroomHex(10), 'under 30']].map(([c, l]) => (
                  <span key={l} className="inline-flex items-center gap-1 ml-1 whitespace-nowrap">
                    <span className="inline-block w-3 h-3 rounded-full" style={{ background: c }} />{l}
                  </span>
                ))}
                {Object.values(data.nodes || {}).some(n => n.status === 'online' && !maintenanceNodes.has(n.name) && !(nodeScores && nodeScores[n.name])) && (
                  <span className="flex items-center gap-1 whitespace-nowrap" title="Headroom couldn't be worked out for this node yet">
                    <span className="inline-block w-3 h-3 rounded-full border-2 border-dashed border-slate-400 dark:border-slate-500" />no score yet
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <span>
                  {clusterMapViewMode === 'cpu'
                    ? 'Circle size = CPU usage (%)'
                    : clusterMapViewMode === 'memory'
                    ? 'Circle size = Memory usage (%)'
                    : clusterMapViewMode === 'allocated'
                    ? 'Circle size = CPU cores + Memory allocated (GB)'
                    : clusterMapViewMode === 'disk_io'
                    ? 'Circle size = Disk I/O (Read + Write MB/s)'
                    : clusterMapViewMode === 'network'
                    ? 'Circle size = Network I/O (In + Out MB/s)'
                    : 'Circle size = CPU usage (%)'}
                  {' · largest first'}
                </span>
              </div>
              {colorMode === 'load' && (
                <div className="flex items-center gap-1">
                  <span className="inline-block w-3 h-3 rounded-full" style={{ background: '#22c55e' }} />
                  <span className="inline-block w-3 h-3 rounded-full" style={{ background: '#eab308' }} />
                  <span className="inline-block w-3 h-3 rounded-full" style={{ background: '#f97316' }} />
                  <span className="inline-block w-3 h-3 rounded-full" style={{ background: '#ef4444' }} />
                  <span className="ml-1">circle color = load (low→high)</span>
                </div>
              )}
            </div>
            <div className="flex items-center justify-center gap-x-5 gap-y-1.5 flex-wrap">
              <span className="flex items-center gap-1.5" title="CPU used by guests ProxBalance won't move: ignored ones, or ones tied to the host's hardware">
                <span className="inline-block w-5 h-2 rounded-full bg-slate-400 dark:bg-slate-500" style={{ backgroundImage: HATCH }} />
                CPU of guests that stay put
              </span>
              <GuestFlagLegend />
              {showPlan && arrows.length > 0 && [...new Set(arrows.map(a => a.kind))].sort().reverse().map(kind => (
                <span key={kind} className="flex items-center gap-1.5">
                  <svg width="22" height="6" aria-hidden="true">
                    <line x1="1" y1="3" x2="21" y2="3" stroke={PLANNED_MOVE[kind].stroke} strokeWidth="2" strokeDasharray={PLANNED_MOVE[kind].dash} />
                  </svg>
                  {kind === 'suggested' ? 'Suggested move, number = guests' : PLANNED_MOVE[kind].label}
                </span>
              ))}
            </div>
            </>}
            <NodeRoleLegend roles={roles} className="justify-center" />
          </div>
        </div>
      )}
    </Wrapper>
  );
}

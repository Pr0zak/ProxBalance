import {
  TABLE_HEADER, TABLE_ROW, INPUT_FIELD,
  FILTER_CHIP, FILTER_CHIP_ACTIVE, FILTER_CHIP_INACTIVE,
  metricTextColor, metricColor, PROGRESS_BAR_BG, statusBadge, SELECT_FIELD, TAP_TARGET, guestTypeBadge } from '../../utils/designTokens.js';
import { AlertTriangle, ChevronDown, Filter, Tag, X } from '../Icons.jsx';
import { recBadgeTooltip } from './recsHelpers.js';
import { failedDiskShort } from '../../utils/diskHealth.js';
import { guestMobility, MOBILITY, MOBILITY_ORDER } from './guestMobility.js';
import { behaviorTitle } from './workloadBehavior.js';

const { useState, useMemo } = React;

// The collector reports containers as 'CT'; older caches used 'LXC'.
const isCT = (t) => t === 'CT' || t === 'LXC';

// Running (or mid-migration) guests are the ones with live numbers.
const isLive = (g) => g.status === 'running' || g.status === 'migrating';

// Stopped guests are hidden by default; the choice is remembered per browser.
const SHOW_STOPPED_KEY = 'guestsShowStopped';
const readShowStopped = () => {
  try { return localStorage.getItem(SHOW_STOPPED_KEY) === '1'; } catch { return false; }
};

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

// How many chips (rule + plain tags) a row aims to show before collapsing the
// plain Proxmox tags into "+N"; at most PLAIN_TAG_LIMIT of them are plain.
const TAG_LIMIT = 3;
const PLAIN_TAG_LIMIT = 2;

// Facet groups: options inside a group are OR'd, groups are AND'd together.
// Node options are built from the live data and the Balancer group comes from
// the per-guest verdicts; the rest are fixed.
const STATIC_FACETS = [
  {
    id: 'type', label: 'Type', options: [
      { value: 'vm', label: 'VMs', test: g => g.type === 'VM' },
      { value: 'ct', label: 'CTs', test: g => isCT(g.type) },
    ],
  },
  {
    id: 'rules', label: 'Rules', options: [
      { value: 'ignored', label: 'ignore tag', test: g => !!g.tags?.has_ignore },
      { value: 'auto', label: 'Auto-Migrate', test: g => !!g.tags?.all_tags?.some(t => t === 'auto_migrate_ok' || t === 'auto-migrate-ok') },
      { value: 'affinity', label: 'Affinity', test: g => g.tags?.affinity_groups?.length > 0 },
      { value: 'anti', label: 'Anti-Affinity', test: g => g.tags?.exclude_groups?.length > 0 },
    ],
  },
];

const EMPTY_SELECTION = { node: [], type: [], rules: [], balancer: [] };

/** Proxmox tags on this guest that contain the query (IPs are tags too). */
function tagHits(g, q) {
  if (!q) return [];
  return (g.tags?.all_tags || []).filter(t => String(t).toLowerCase().includes(q));
}

function matchesSearch(g, q) {
  if (!q) return true;
  if ((g.name || '').toLowerCase().includes(q)) return true;
  if (String(g.vmid || '').includes(q)) return true;
  return tagHits(g, q).length > 0;
}

const WORKLOAD_BADGE_COLORS = {
  steady: 'bg-green-50 dark:bg-green-900/30 text-green-700 dark:text-green-300',
  bursty: 'bg-orange-50 dark:bg-orange-900/30 text-orange-700 dark:text-orange-300',
  growing: 'bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
  cyclical: 'bg-purple-50 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300',
};

function formatMem(gb) {
  if (gb == null) return '—';
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${(gb * 1024).toFixed(0)} MB`;
}

function memPercent(g) {
  if (!g.mem_max_gb || g.mem_max_gb <= 0) return null;
  return ((g.mem_used_gb || 0) / g.mem_max_gb) * 100;
}

/** Compact usage cell: thin bar (hidden on phones) + % + muted allocation. */
function UsageCell({ pct, sub, title }) {
  const subEl = sub && (
    <span className="text-pb-text2 dark:text-pb-text3-dark hidden xl:inline whitespace-nowrap" title={title}>{sub}</span>
  );
  if (pct == null) {
    return (
      <div className="flex items-center gap-2">
        <span className="hidden sm:block w-12 shrink-0" />
        <span className="w-9 text-right text-pb-text2 dark:text-pb-text3-dark">—</span>
        {subEl}
      </div>
    );
  }
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <div className="flex items-center gap-2">
      <div className={`${PROGRESS_BAR_BG} w-12 shrink-0 hidden sm:block`}>
        <div className={`h-full rounded-full ${metricColor(pct)}`} style={{ width: `${clamped > 0 ? Math.max(clamped, 3) : 0}%` }} />
      </div>
      <span className={`w-9 text-right ${metricTextColor(pct)}`}>{pct.toFixed(0)}%</span>
      {subEl}
    </div>
  );
}

function TypeBadge({ type }) {
  return (
    <span className={`text-[11px] font-medium px-1.5 py-0.5 rounded ${
      guestTypeBadge(type === 'VM')
    }`}>{type}</span>
  );
}

function StatusDot({ status, dotOnly = false }) {
  const dot = status === 'running'
    ? 'bg-emerald-500 dark:bg-emerald-400'
    : status === 'migrating'
      ? 'bg-blue-500 dark:bg-blue-400 animate-pulse'
      : 'bg-slate-400 dark:bg-slate-500';
  if (dotOnly) return <span className={`w-2 h-2 rounded-full shrink-0 ${dot}`} title={status} aria-label={status} />;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-pb-text2 dark:text-gray-400">
      <span className={`w-1.5 h-1.5 rounded-full ${dot}`} />
      {status}
    </span>
  );
}

function WorkloadBadge({ profile, running }) {
  if (!running || !profile || profile.confidence === 'low') return null;
  // Steady is the usual case on nearly every row; only the exceptions get a badge.
  if (profile.behavior === 'steady') return null;
  const cls = WORKLOAD_BADGE_COLORS[profile.behavior];
  if (!cls) return null;
  return (
    <span
      className={`px-1.5 py-0.5 rounded text-[11px] font-semibold ${cls}`}
      title={behaviorTitle(profile)}
    >
      {profile.behavior.charAt(0).toUpperCase() + profile.behavior.slice(1)}
    </span>
  );
}

/** Proxmox tags that ProxBalance doesn't act on (IPs, roles, ...). */
function plainTags(guest) {
  const t = guest.tags || {};
  const pb = new Set(['ignore', 'auto_migrate_ok', 'auto-migrate-ok', ...(t.affinity_groups || []), ...(t.exclude_groups || [])]);
  return (t.all_tags || []).filter(tag => !pb.has(tag));
}

const MATCH_RING = 'ring-1 ring-pb-accent dark:ring-pb-accent-dark';

/** Muted chip for a plain Proxmox tag; ringed when it is what the search hit. */
function PlainTag({ tag, matched }) {
  return (
    <span
      className={`text-[11px] px-1.5 py-0.5 rounded whitespace-nowrap truncate max-w-[7rem] bg-slate-100 dark:bg-slate-700/40 text-slate-600 dark:text-slate-400 ${IPV4.test(tag) ? 'font-mono' : ''} ${matched ? MATCH_RING : ''}`}
      title={matched ? `${tag} — matches your search` : tag}
    >
      {tag}
    </span>
  );
}

function TagChips({ guest, canMigrate, handleRemoveTag, hits }) {
  const t = guest.tags || {};
  const hasIgnore = !!t.has_ignore;
  const hasAuto = t.all_tags?.some(t => t === 'auto_migrate_ok' || t === 'auto-migrate-ok');
  const exclude = t.exclude_groups || [];
  const affinity = t.affinity_groups || [];
  const plain = plainTags(guest);
  if (!hasIgnore && !hasAuto && exclude.length === 0 && affinity.length === 0 && plain.length === 0) return null;

  // Tags the search matched always make the cut, so the reason a row is
  // listed is visible without opening the "+N" overflow.
  const hitSet = new Set(hits);
  const matchedPlain = plain.filter(tag => hitSet.has(tag));
  const rest = plain.filter(tag => !hitSet.has(tag));
  const ruleCount = (hasIgnore ? 1 : 0) + (hasAuto ? 1 : 0) + affinity.length + exclude.length;
  const slots = Math.min(PLAIN_TAG_LIMIT, Math.max(1, TAG_LIMIT - ruleCount));
  const shown = [...matchedPlain, ...rest.slice(0, Math.max(0, slots - matchedPlain.length))];
  const hidden = plain.filter(tag => !shown.includes(tag));

  return (
    <div className="flex items-center gap-1">
      {hasIgnore && <RuleTagChip guest={guest} canRemove={canMigrate} handleRemoveTag={handleRemoveTag} matched={hitSet.has('ignore')} tag="ignore" color="bg-yellow-50 dark:bg-yellow-900/40 text-yellow-700 dark:text-yellow-300" />}
      {hasAuto && <RuleTagChip guest={guest} canRemove={canMigrate} handleRemoveTag={handleRemoveTag} matched={hitSet.has('auto_migrate_ok')} tag="auto_migrate_ok" label="auto" color="bg-green-50 dark:bg-green-900/40 text-green-700 dark:text-green-300" />}
      {affinity.map(tag => <RuleTagChip key={`a-${tag}`} guest={guest} canRemove={canMigrate} handleRemoveTag={handleRemoveTag} matched={hitSet.has(tag)} tag={tag} color="bg-purple-50 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300" />)}
      {exclude.map(tag => <RuleTagChip key={`e-${tag}`} guest={guest} canRemove={canMigrate} handleRemoveTag={handleRemoveTag} matched={hitSet.has(tag)} tag={tag} color="bg-blue-50 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300" />)}
      {shown.map(tag => <PlainTag key={`p-${tag}`} tag={tag} matched={hitSet.has(tag)} />)}
      {hidden.length > 0 && (
        <span className="text-[11px] px-1 py-0.5 whitespace-nowrap text-pb-text2 dark:text-pb-text3-dark" title={hidden.join(', ')}>
          +{hidden.length}
        </span>
      )}
    </div>
  );
}

function MoveButton({ rec, canMigrate, setConfirmMigration, nodes }) {
  const clickable = canMigrate && setConfirmMigration;
  // Moves onto a node with a failed disk stay allowed, but the chip says so.
  const disk = failedDiskShort(nodes, rec.target_node);
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); if (clickable) setConfirmMigration(rec); }}
      disabled={!clickable}
      title={disk ? `${recBadgeTooltip(rec)}\n${rec.target_node}: ${disk}` : recBadgeTooltip(rec)}
      className={`${statusBadge('orange')} whitespace-nowrap ${clickable ? 'hover:brightness-110 cursor-pointer' : 'cursor-default'}`}
    >
      Move → {rec.target_node}
      {disk && <span className="ml-1 inline-flex items-center gap-0.5 text-red-600 dark:text-red-400" aria-label={`${rec.target_node}: ${disk}`}><AlertTriangle size={11} aria-hidden="true" /> disk</span>}
    </button>
  );
}

/**
 * Balancer verdict as one short chip; the full plain-language reason is the
 * tooltip. A current suggestion becomes the Move button instead.
 */
function MobilityChip({ verdict, canMigrate, setConfirmMigration, nodes }) {
  if (!verdict) return null;
  if (verdict.key === 'suggested') {
    return <MoveButton rec={verdict.rec} canMigrate={canMigrate} setConfirmMigration={setConfirmMigration} nodes={nodes} />;
  }
  // The normal states stay quiet (dot + text) so the blocked ones stand out.
  if (verdict.key === 'movable' || verdict.key === 'stopped') {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-pb-text2 dark:text-gray-400 cursor-help" title={verdict.detail}>
        <span className={`w-1.5 h-1.5 rounded-full ${verdict.key === 'movable' ? 'bg-emerald-500 dark:bg-emerald-400' : 'bg-slate-400 dark:bg-slate-500'}`} />
        {verdict.label}
      </span>
    );
  }
  return (
    <span className={`${statusBadge(verdict.color)} whitespace-nowrap cursor-help`} title={verdict.detail}>
      {verdict.label}
    </span>
  );
}

/** Phone-card meter: label, thin bar and the percentage. */
function MiniBar({ label, pct, title }) {
  const has = pct != null;
  const clamped = has ? Math.max(0, Math.min(100, pct)) : 0;
  return (
    <div className="flex items-center gap-1.5 min-w-0" title={title}>
      <span className="text-[11px] font-medium text-pb-text2 dark:text-pb-text3-dark shrink-0">{label}</span>
      <div className={`${PROGRESS_BAR_BG} flex-1 min-w-[1.5rem]`}>
        {has && <div className={`h-full rounded-full ${metricColor(pct)}`} style={{ width: `${clamped > 0 ? Math.max(clamped, 3) : 0}%` }} />}
      </div>
      <span className={`text-[11px] font-mono tabular-nums min-w-[2rem] text-right shrink-0 ${has ? metricTextColor(pct) : 'text-pb-text2 dark:text-pb-text3-dark'}`}>
        {has ? `${pct.toFixed(0)}%` : '—'}
      </span>
    </div>
  );
}

/**
 * Two-line guest card for phones: name, node and state on top; CPU, memory
 * and the balancer chip underneath. Tapping it opens the guest details.
 */
function GuestCard({ g, verdict, hits, onOpen, canMigrate, setConfirmMigration, nodes }) {
  const live = isLive(g);
  const memPct = memPercent(g);
  const open = () => onOpen?.(g);
  return (
    <li
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }}
      className={`px-4 py-2.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-pb-hover-dark focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${verdict?.rec ? 'bg-orange-50 dark:bg-orange-900/15' : ''}`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <StatusDot status={g.status} dotOnly />
        <span className={`text-sm font-medium truncate min-w-0 ${live ? 'text-pb-text dark:text-gray-100' : 'text-pb-text2 dark:text-gray-400'}`}>
          {g.name || `guest-${g.vmid}`}
        </span>
        <TypeBadge type={g.type} />
        <span className="ml-auto shrink-0 text-xs text-pb-text2 dark:text-gray-400">{g.node}</span>
      </div>
      {/* Wraps: when the meters and the balancer chip don't fit on one line
          (narrow phone, larger text) the chip moves below instead of covering them. */}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
        {live ? (
          <div className="grid grid-cols-2 gap-3 grow basis-[15rem] min-w-0">
            <MiniBar label="CPU" pct={g.cpu_current != null ? g.cpu_current : null} title={g.cpu_cores ? `${g.cpu_cores} vCPU` : undefined} />
            <MiniBar
              label="MEM"
              pct={memPct}
              title={g.mem_max_gb ? `${formatMem(g.mem_used_gb)} used of ${formatMem(g.mem_max_gb)}` : undefined}
            />
          </div>
        ) : (
          <span className="flex-1 min-w-0 truncate text-xs text-pb-text2 dark:text-pb-text3-dark">
            Powered off{g.cpu_cores || g.mem_max_gb ? ` · ${[g.cpu_cores && `${g.cpu_cores} vCPU`, g.mem_max_gb && formatMem(g.mem_max_gb)].filter(Boolean).join(' · ')}` : ''}
          </span>
        )}
        <span className="shrink-0" onClick={(e) => verdict?.rec && e.stopPropagation()}>
          <MobilityChip verdict={verdict} canMigrate={canMigrate} setConfirmMigration={setConfirmMigration} nodes={nodes} />
        </span>
      </div>
      {hits.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {hits.map(tag => <PlainTag key={tag} tag={tag} matched />)}
        </div>
      )}
    </li>
  );
}

const SORT_OPTIONS = [
  { value: 'name', label: 'Name' },
  { value: 'node', label: 'Node' },
  { value: 'cpu', label: 'CPU' },
  { value: 'mem', label: 'Memory' },
  { value: 'mobility', label: 'Balancer' },
];

// Module scope (see KpiRow): declared inside GuestsTable they would remount on
// every sort or filter and keyboard focus would fall back to the page.
function SortTh({ field, children, className = '', sortField, sortDir, onSort }) {
  return (
    <th
      aria-sort={sortField === field ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
      className={`${TABLE_HEADER} px-2 py-2 ${className}`}
    >
      <button type="button" onClick={() => onSort(field)}
        className="flex items-center gap-1 uppercase tracking-wider hover:text-pb-text dark:hover:text-gray-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded">
        {children}
        {sortField === field && (
          <ChevronDown size={12} className={`transition-transform ${sortDir === 'asc' ? '' : 'rotate-180'}`} />
        )}
      </button>
    </th>
  );
}

function FacetChipButton({ facetId, option, selected, counts, toggleOption }) {
  const isOn = (selected[facetId] || []).includes(option.value);
  const n = counts[facetId]?.[option.value] ?? 0;
  return (
    <button
      type="button"
      onClick={() => toggleOption(facetId, option.value)}
      aria-pressed={isOn}
      title={option.title}
      className={`${FILTER_CHIP} ${isOn ? FILTER_CHIP_ACTIVE : FILTER_CHIP_INACTIVE} inline-flex items-center gap-1.5 ${!isOn && n === 0 ? 'opacity-40' : ''}`}
    >
      {option.label}
      <span className={`tabular-nums text-[11px] ${isOn ? '' : 'text-pb-text2 dark:text-pb-text3-dark'}`}>{n}</span>
    </button>
  );
}

// A ProxBalance rule tag: coloured, removable. `tag` is the real Proxmox tag.
function RuleTagChip({ tag, label, color, guest, matched, canRemove, handleRemoveTag }) {
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded font-medium whitespace-nowrap ${color} ${matched ? MATCH_RING : ''}`}>
      {label || tag}
      {canRemove && handleRemoveTag && (
        <button
          onClick={(e) => { e.stopPropagation(); handleRemoveTag(guest, tag); }}
          className="hover:bg-black/20 rounded-full p-0.5 -mr-0.5"
          title={`Remove "${tag}"`}
          aria-label={`Remove tag ${tag}`}
        >
          <X size={10} />
        </button>
      )}
    </span>
  );
}

export default function GuestsTable({
  // Data
  data, guestProfiles, guestRecMap, skippedGuests,
  // Actions
  onGuestClick, canMigrate, canEditTags, handleRemoveTag, setTagModalGuest, setShowTagModal, setConfirmMigration,
}) {
  const tagsEditable = canEditTags ?? canMigrate;
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState(EMPTY_SELECTION);
  const [sortField, setSortField] = useState('name');
  const [sortDir, setSortDir] = useState('asc');
  const [showStopped, setShowStoppedState] = useState(readShowStopped);
  const [filtersOpen, setFiltersOpen] = useState(false); // phones only
  const setShowStopped = (v) => {
    setShowStoppedState(v);
    try { localStorage.setItem(SHOW_STOPPED_KEY, v ? '1' : '0'); } catch {}
    // A "Stopped" balancer filter means nothing once stopped guests are hidden.
    if (!v) setSelected(prev => ({ ...prev, balancer: prev.balancer.filter(k => k !== 'stopped') }));
  };

  const openTagModal = setTagModalGuest && setShowTagModal
    ? (guest) => { setTagModalGuest(guest); setShowTagModal(true); }
    : null;

  const handleSort = (field) => {
    if (sortField === field) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortField(field); setSortDir('asc'); }
  };

  const allGuests = useMemo(() => Object.values(data?.guests || {}), [data]);

  // Whole-cluster counts for the header line (independent of filters).
  const totals = useMemo(() => {
    const running = allGuests.filter(isLive).length;
    return {
      running,
      stopped: allGuests.length - running,
      ignored: allGuests.filter(g => !!g.tags?.has_ignore).length,
      ignoredRunning: allGuests.filter(g => !!g.tags?.has_ignore && isLive(g)).length,
    };
  }, [allGuests]);

  // Guests in scope before search/facets: running only unless the user asked
  // for the stopped ones too.
  const scoped = useMemo(
    () => (showStopped ? allGuests : allGuests.filter(isLive)),
    [allGuests, showStopped],
  );

  // vmid → { key, label, color, detail, hint, rec } — why each guest will / won't move
  const verdicts = useMemo(() => {
    const skipped = {};
    for (const sg of skippedGuests || []) skipped[String(sg.vmid)] = sg;
    const out = {};
    for (const g of allGuests) {
      const id = String(g.vmid);
      out[id] = guestMobility(g, guestRecMap?.[id], skipped[id]);
    }
    return out;
  }, [allGuests, guestRecMap, skippedGuests]);

  const facets = useMemo(() => {
    const nodes = [...new Set(allGuests.map(g => g.node).filter(Boolean))].sort();
    return [
      { id: 'node', label: 'Node', options: nodes.map(n => ({ value: n, label: n, test: g => g.node === n })) },
      ...STATIC_FACETS,
      {
        id: 'balancer', label: 'Balancer', options: MOBILITY_ORDER
          .filter(k => showStopped || k !== 'stopped')
          .map(k => ({ value: k, label: MOBILITY[k].label, title: MOBILITY[k].title, test: g => verdicts[String(g.vmid)]?.key === k })),
      },
    ];
  }, [allGuests, verdicts, showStopped]);
  const chipFacets = facets.filter(f => f.id !== 'balancer');
  const balancerFacet = facets.find(f => f.id === 'balancer');

  const toggleOption = (facetId, value) => {
    setSelected(prev => {
      const cur = prev[facetId] || [];
      return { ...prev, [facetId]: cur.includes(value) ? cur.filter(v => v !== value) : [...cur, value] };
    });
  };
  const activeCount = Object.values(selected).reduce((n, arr) => n + arr.length, 0);
  const clearFilters = () => { setSelected(EMPTY_SELECTION); setSearch(''); };

  const q = search.trim().toLowerCase();

  // Does guest g pass every facet group except `skipId`?
  const passesFacets = (g, skipId) => facets.every(f => {
    if (f.id === skipId) return true;
    const sel = selected[f.id] || [];
    if (sel.length === 0) return true;
    return f.options.some(o => sel.includes(o.value) && o.test(g));
  });

  const filtered = useMemo(
    () => scoped.filter(g => matchesSearch(g, q) && passesFacets(g)),
    [scoped, q, selected, facets],
  );

  // Stopped guests the search would find but the running-only view hides.
  const hiddenStoppedHits = useMemo(
    () => (showStopped || !q ? 0 : allGuests.filter(g => !isLive(g) && matchesSearch(g, q)).length),
    [allGuests, showStopped, q],
  );

  // Facet counts: how many guests each option would show given the search
  // and the OTHER groups' selections (so counts stay meaningful as you narrow).
  const counts = useMemo(() => {
    const out = {};
    for (const f of facets) {
      const base = scoped.filter(g => matchesSearch(g, q) && passesFacets(g, f.id));
      out[f.id] = {};
      for (const o of f.options) out[f.id][o.value] = base.filter(o.test).length;
    }
    return out;
  }, [scoped, q, selected, facets]);

  const sorted = useMemo(() => {
    const v = sortDir === 'asc' ? 1 : -1;
    const key = (g) => {
      switch (sortField) {
        case 'vmid': return g.vmid || 0;
        case 'name': return (g.name || '').toLowerCase();
        case 'node': return (g.node || '').toLowerCase();
        case 'status': return g.status || '';
        case 'cpu': return g.status === 'running' ? (g.cpu_current ?? -1) : -1;
        case 'mem': return g.status === 'running' ? (memPercent(g) ?? -1) : -1;
        case 'mobility': return verdicts[String(g.vmid)]?.rank ?? 99;
        default: return 0;
      }
    };
    const cmp = (a, b) => {
      const av = key(a);
      const bv = key(b);
      if (av < bv) return -1 * v;
      if (av > bv) return 1 * v;
      // Stable, readable tie-break: name ascending
      return (a.name || '').localeCompare(b.name || '');
    };
    return [...filtered].sort(cmp);
  }, [filtered, sortField, sortDir, verdicts]);

  const sortProps = { sortField, sortDir, onSort: handleSort };

  const facetProps = { selected, counts, toggleOption };


  const narrowed = activeCount > 0 || !!q;
  const sep = <span className="text-pb-text2/60 dark:text-pb-text3-dark" aria-hidden="true">·</span>;

  return (
    <div>
      {/* Counts for the whole cluster + the stopped-guests switch */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 mb-2">
        <div className="flex flex-wrap items-baseline gap-x-1.5 text-sm text-pb-text2 dark:text-gray-400 tabular-nums">
          <span><span className="font-semibold text-pb-text dark:text-gray-100">{totals.running}</span> running</span>
          {sep}
          <span><span className="font-semibold text-pb-text dark:text-gray-100">{totals.stopped}</span> stopped</span>
          {totals.ignored > 0 && (
            <>
              {sep}
              <span title="Guests with the 'ignore' tag, running and stopped; ProxBalance leaves them where they are">
                <span className="font-semibold text-pb-text dark:text-gray-100">{totals.ignored}</span> with the ignore tag ({totals.ignoredRunning} running)
              </span>
            </>
          )}
        </div>
        {totals.stopped > 0 && (
          <button
            type="button"
            onClick={() => setShowStopped(!showStopped)}
            aria-pressed={showStopped}
            className={`${FILTER_CHIP} ${showStopped ? FILTER_CHIP_ACTIVE : FILTER_CHIP_INACTIVE} !py-1`}
            title={showStopped ? 'Hide powered-off guests' : 'Also list powered-off guests'}
          >
            {showStopped ? `Hide ${totals.stopped} stopped` : `+${totals.stopped} stopped`}
          </button>
        )}
      </div>

      {/* Search + (phones) filter / sort controls */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 mb-2">
        <input
          type="text"
          placeholder="Search name, VMID, tag or IP…"
          value={search}
          onChange={e => setSearch(e.target.value)}
          className={`${INPUT_FIELD} sm:max-w-xs`}
          aria-label="Search guests"
        />
        <div className="flex items-center gap-2 sm:gap-3 flex-1 min-w-0">
          <button
            type="button"
            onClick={() => setFiltersOpen(o => !o)}
            aria-expanded={filtersOpen}
            className={`sm:hidden ${FILTER_CHIP} ${activeCount > 0 ? FILTER_CHIP_ACTIVE : FILTER_CHIP_INACTIVE} inline-flex items-center gap-1.5`}
          >
            <Filter size={12} />
            Filters{activeCount > 0 ? ` (${activeCount})` : ''}
            <ChevronDown size={12} className={`transition-transform duration-200 ${filtersOpen ? 'rotate-180' : ''}`} />
          </button>
          <label className="sm:hidden flex items-center gap-1 text-xs text-pb-text2 dark:text-gray-400">
            <span className="sr-only">Sort by</span>
            <select
              value={sortField}
              onChange={e => { setSortField(e.target.value); setSortDir(['cpu', 'mem'].includes(e.target.value) ? 'desc' : 'asc'); }}
              className={`${TAP_TARGET} ${SELECT_FIELD} !py-1 !px-2 !text-xs`}
              aria-label="Sort guests by"
            >
              {SORT_OPTIONS.map(o => <option key={o.value} value={o.value}>Sort: {o.label}</option>)}
            </select>
          </label>
          {narrowed && (
            <button
              type="button"
              onClick={clearFilters}
              className="inline-flex items-center gap-1 text-xs text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200 whitespace-nowrap"
            >
              <X size={12} /> Clear<span className="hidden sm:inline">&nbsp;filters</span>
            </button>
          )}
          {narrowed && (
            <span className="text-xs text-pb-text2 dark:text-pb-text3-dark ml-auto tabular-nums whitespace-nowrap">
              {sorted.length} of {scoped.length}
            </span>
          )}
        </div>
      </div>

      {/* Facets + balancer strip. Always visible from sm up; behind the
          "Filters" button on phones so they don't fill the first screen. */}
      <div className={`${filtersOpen ? 'block' : 'hidden'} sm:block`}>
        {/* Facet groups — pick several: OR inside a group, AND across groups.
            Chips wrap rather than scroll so nothing is cut off on a phone. */}
        <div className="flex flex-wrap items-start gap-x-5 gap-y-2 mb-2">
          {chipFacets.map(f => (
            <div key={f.id} className="flex flex-wrap items-center gap-1.5 max-w-full">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-pb-text2 dark:text-pb-text3-dark mr-0.5">{f.label}</span>
              {f.options.map(o => <FacetChipButton {...facetProps} key={o.value} facetId={f.id} option={o} />)}
            </div>
          ))}
        </div>

        {/* Balancer verdict strip — counts per verdict; click to filter */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 mb-3 text-xs">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-pb-text2 dark:text-pb-text3-dark mr-0.5">Can ProxBalance move it?</span>
          {balancerFacet.options.map(o => {
            const k = o.value;
            const isOn = selected.balancer.includes(k);
            const n = counts.balancer?.[k] ?? 0;
            return (
              <button
                key={k}
                type="button"
                onClick={() => toggleOption('balancer', k)}
                aria-pressed={isOn}
                className={`${statusBadge(MOBILITY[k].color)} ${isOn ? 'ring-2 ring-pb-accent dark:ring-pb-accent-dark' : n === 0 ? 'opacity-60' : 'opacity-80 hover:opacity-100'}`}
                title={`${MOBILITY[k].title || o.label} ${isOn ? 'Click to stop filtering.' : 'Click to show only these.'}`}
              >
                {o.label}
                <span className="tabular-nums">{n}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Phones: two-line cards */}
      {sorted.length > 0 && (
        <ul className="sm:hidden -mx-4 divide-y divide-slate-100 dark:divide-pb-border-dark/70 border-y border-slate-100 dark:border-pb-border-dark/70">
          {sorted.map(g => (
            <GuestCard
              key={g.vmid}
              g={g}
              verdict={verdicts[String(g.vmid)]}
              hits={tagHits(g, q)}
              onOpen={onGuestClick}
              canMigrate={canMigrate}
              setConfirmMigration={setConfirmMigration}
              nodes={data?.nodes}
            />
          ))}
        </ul>
      )}

      {/* Wider screens: the sortable table */}
      <div className="hidden sm:block overflow-x-auto -mx-4 sm:-mx-5">
        <table className="w-full md:min-w-[820px]">
          <thead>
            <tr className="border-b border-pb-border dark:border-slate-700/50">
              <SortTh {...sortProps} field="vmid">ID</SortTh>
              <SortTh {...sortProps} field="name">Name</SortTh>
              <SortTh {...sortProps} field="node">Node</SortTh>
              {showStopped && <SortTh {...sortProps} field="status" className="hidden md:table-cell">State</SortTh>}
              <SortTh {...sortProps} field="cpu">CPU</SortTh>
              <SortTh {...sortProps} field="mem">Memory</SortTh>
              <SortTh {...sortProps} field="mobility" className="hidden md:table-cell">Balancer</SortTh>
              <th className={`${TABLE_HEADER} px-2 py-2 hidden md:table-cell`}>Tags</th>
              {tagsEditable && <th className={TABLE_HEADER + ' px-2 py-2 w-8 hidden md:table-cell'}><span className="sr-only">Edit tags</span></th>}
            </tr>
          </thead>
          <tbody>
            {sorted.map((g, idx) => {
              const id = String(g.vmid);
              const memPct = memPercent(g);
              const verdict = verdicts[id];
              const rec = verdict?.rec;
              const running = g.status === 'running';
              const hits = tagHits(g, q);
              const rowBg = rec ? 'bg-orange-50 dark:bg-orange-900/15' : (idx % 2 === 1 ? 'bg-pb-surface2/60 dark:bg-slate-700/30' : '');
              // Stopped guests recede so the running workload is what you scan
              const dim = isLive(g) ? '' : 'opacity-60';
              const cell = `px-2 py-1.5 ${dim}`;
              return (
                <tr
                  key={g.vmid}
                  onClick={() => onGuestClick?.(g)}
                  tabIndex={0}
                  aria-label={`${g.name || `Guest ${g.vmid}`}: open details`}
                  onKeyDown={(e) => { if (e.target === e.currentTarget && e.key === 'Enter') { e.preventDefault(); onGuestClick?.(g); } }}
                  className={`${TABLE_ROW} ${rowBg} cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500`}
                >
                  <td className={`${cell} whitespace-nowrap`}>
                    <TypeBadge type={g.type} />
                    <span className="ml-2 hidden md:inline text-xs text-pb-text2 dark:text-gray-400 font-mono tabular-nums">{g.vmid}</span>
                  </td>
                  <td className={cell}>
                    <div className="flex items-center gap-1.5 flex-wrap md:flex-nowrap">
                      <span className="text-sm text-pb-text dark:text-gray-200 whitespace-nowrap md:truncate md:max-w-[11rem]" title={g.name}>{g.name || `guest-${g.vmid}`}</span>
                      <span className="hidden md:inline-flex">
                        <WorkloadBadge profile={guestProfiles?.[id]} running={running} />
                      </span>
                      {/* Below md the Balancer and Tags columns are hidden:
                          keep the Move button and the tag the search matched. */}
                      {rec && (
                        <span className="md:hidden">
                          <MoveButton rec={rec} canMigrate={canMigrate} setConfirmMigration={setConfirmMigration} nodes={data?.nodes} />
                        </span>
                      )}
                      {hits.map(tag => (
                        <span key={`m-${tag}`} className="md:hidden">
                          <PlainTag tag={tag} matched />
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className={`${cell} text-xs text-pb-text2 dark:text-gray-400`}>{g.node}</td>
                  {showStopped && <td className={`${cell} hidden md:table-cell`}><StatusDot status={g.status} /></td>}
                  <td className={`${cell} text-xs font-mono tabular-nums`}>
                    <UsageCell
                      pct={running && g.cpu_current != null ? g.cpu_current : null}
                      sub={g.cpu_cores ? `${g.cpu_cores} vCPU` : null}
                    />
                  </td>
                  <td className={`${cell} text-xs font-mono tabular-nums`}>
                    <UsageCell
                      pct={running ? memPct : null}
                      sub={g.mem_max_gb ? formatMem(g.mem_max_gb) : null}
                      title={g.mem_max_gb ? `${formatMem(g.mem_used_gb)} used of ${formatMem(g.mem_max_gb)} allocated` : undefined}
                    />
                  </td>
                  <td className={`${cell} hidden md:table-cell`}>
                    <MobilityChip verdict={verdict} canMigrate={canMigrate} setConfirmMigration={setConfirmMigration} nodes={data?.nodes} />
                  </td>
                  <td className={`${cell} hidden md:table-cell`}>
                    <TagChips guest={g} canMigrate={tagsEditable} handleRemoveTag={handleRemoveTag} hits={hits} />
                  </td>
                  {tagsEditable && (
                    <td className="px-2 py-1.5 hidden md:table-cell">
                      {openTagModal && (
                        <button
                          onClick={(e) => { e.stopPropagation(); openTagModal(g); }}
                          className="p-1 text-purple-600 dark:text-purple-400 hover:text-purple-700 dark:hover:text-purple-300 hover:bg-purple-50 dark:hover:bg-purple-900/30 rounded transition-colors"
                          title="Manage tags"
                          aria-label="Manage tags"
                        >
                          <Tag size={14} />
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {sorted.length === 0 && (
        <div className="text-center py-6 text-pb-text2 dark:text-pb-text3-dark text-sm">
          No {showStopped ? '' : 'running '}guests match your filters.{' '}
          {narrowed && (
            <button type="button" onClick={clearFilters} className="underline hover:text-pb-text dark:hover:text-gray-200">
              Clear filters
            </button>
          )}
        </div>
      )}

      {hiddenStoppedHits > 0 && (
        <div className="text-center pt-2 text-xs text-pb-text2 dark:text-pb-text3-dark">
          {hiddenStoppedHits} stopped guest{hiddenStoppedHits !== 1 ? 's' : ''} also match{hiddenStoppedHits === 1 ? 'es' : ''}.{' '}
          <button type="button" onClick={() => setShowStopped(true)} className="underline hover:text-pb-text dark:hover:text-gray-200">
            Show stopped
          </button>
        </div>
      )}
    </div>
  );
}

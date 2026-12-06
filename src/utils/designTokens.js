/**
 * Design tokens — single source of truth for all repeated UI class strings.
 * Import from here instead of copy-pasting Tailwind classes across components.
 *
 * v3: Theme-aware. Every token is `light defaults` + `dark:` overrides.
 *     Requires Tailwind `darkMode: 'class'` and the custom colors block in
 *     tailwind.config.js (see project README).
 *
 * Naming convention: short, role-based — `surface`, `surface-2`, `border`,
 * `text`, `text-2`, `accent`, `success`, `warn`, `danger`. The custom palette
 * `pb.*` defined in tailwind.config.js maps these to actual hex values.
 */

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export const PAGE_BG =
  'bg-pb-bg dark:bg-pb-bg-dark min-h-screen text-pb-text dark:text-pb-text-dark';

// ---------------------------------------------------------------------------
// Cards / surfaces
// ---------------------------------------------------------------------------

/** Primary section card */
export const GLASS_CARD =
  'bg-white dark:bg-pb-surface-dark rounded-xl border border-slate-200 dark:border-pb-border-dark p-4 sm:p-5 mb-4 shadow-sm dark:shadow-none';

/** Wall-monitor panel: a section card that sits in a grid cell (no margin, fills it) */
export const WALL_PANEL =
  'bg-white dark:bg-pb-surface-dark rounded-xl border border-slate-200 dark:border-pb-border-dark p-4 shadow-sm dark:shadow-none min-w-0 min-h-0';

/** Subtle / nested section card */
export const GLASS_CARD_SUBTLE =
  'bg-slate-50 dark:bg-pb-surface2-dark rounded-xl border border-slate-200/70 dark:border-pb-border-dark p-4 sm:p-5 mb-4';

/** Card nested inside another section */
export const INNER_CARD =
  'bg-slate-50 dark:bg-pb-surface2-dark rounded-lg border border-slate-200/70 dark:border-pb-border-dark/70 p-3 sm:p-4';

// ---------------------------------------------------------------------------
// Section header icon badge
// ---------------------------------------------------------------------------
// Soft tinted square containing a section icon.
// Light mode uses 8% tints, dark uses 18%. Keys map to old (from,to) calls so
// existing call sites need no changes.

// IMPORTANT: every accent combo used anywhere in the app must have an
// explicit entry here. Tailwind purges classes it doesn't see literally
// in the source; template-literal fallbacks (bg-${from}-50 etc) get
// stripped from the compiled CSS, leaving badges without backgrounds
// — which renders as white/transparent on the page surface.
// Audit with: grep -rhn 'accent=' src/ | grep -oE "accent=\\{?\\[[^]]+\\]" | sort -u
const ICON_BADGE_MAP = {
  // single-color accents
  'gray':
    'p-2 bg-slate-100 text-slate-600 dark:bg-slate-500/15 dark:text-slate-300 rounded-lg shrink-0',
  'indigo':
    'p-2 bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-300 rounded-lg shrink-0',
  // gradient pairs — first color drives the actual tint, second is decorative
  'amber,orange':
    'p-2 bg-amber-50 text-amber-600 dark:bg-amber-500/15 dark:text-amber-300 rounded-lg shrink-0',
  'blue,cyan':
    'p-2 bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-300 rounded-lg shrink-0',
  'blue,indigo':
    'p-2 bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-300 rounded-lg shrink-0',
  'cyan,blue':
    'p-2 bg-sky-50 text-sky-600 dark:bg-sky-500/15 dark:text-sky-300 rounded-lg shrink-0',
  'emerald,green':
    'p-2 bg-emerald-50 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300 rounded-lg shrink-0',
  'green,emerald':
    'p-2 bg-emerald-50 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300 rounded-lg shrink-0',
  'indigo,violet':
    'p-2 bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-300 rounded-lg shrink-0',
  'orange,red':
    'p-2 bg-orange-50 text-orange-600 dark:bg-orange-500/15 dark:text-orange-300 rounded-lg shrink-0',
  'purple,pink':
    'p-2 bg-purple-50 text-purple-600 dark:bg-purple-500/15 dark:text-purple-300 rounded-lg shrink-0',
  'red,rose':
    'p-2 bg-red-50 text-red-600 dark:bg-red-500/15 dark:text-red-300 rounded-lg shrink-0',
  'slate,gray':
    'p-2 bg-slate-100 text-slate-600 dark:bg-slate-500/15 dark:text-slate-300 rounded-lg shrink-0',
  'teal,cyan':
    'p-2 bg-teal-50 text-teal-600 dark:bg-teal-500/15 dark:text-teal-300 rounded-lg shrink-0',
  'violet,purple':
    'p-2 bg-violet-50 text-violet-600 dark:bg-violet-500/15 dark:text-violet-300 rounded-lg shrink-0',
};
export const iconBadge = (from, to) => {
  const key = to ? `${from},${to}` : from;
  return (
    ICON_BADGE_MAP[key] ||
    `p-2 bg-${from}-50 text-${from}-600 dark:bg-${from}-500/15 dark:text-${from}-300 rounded-lg shrink-0`
  );
};

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

export const BTN_PRIMARY =
  'inline-flex items-center gap-2 px-4 py-2 bg-pb-accent hover:bg-pb-accent-hover text-white text-sm font-medium rounded-lg transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-pb-accent/40 disabled:opacity-50 disabled:cursor-not-allowed';

export const BTN_SECONDARY =
  'inline-flex items-center gap-2 px-4 py-2 bg-white dark:bg-pb-surface2-dark hover:bg-slate-50 dark:hover:bg-pb-hover-dark border border-slate-300 dark:border-pb-border-dark text-slate-700 dark:text-pb-text-dark text-sm font-medium rounded-lg transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-pb-accent/30 disabled:opacity-50 disabled:cursor-not-allowed';

export const BTN_DANGER =
  'inline-flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-500 text-white text-sm font-medium rounded-lg transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500/40 disabled:opacity-50 disabled:cursor-not-allowed';

/** Add to small controls (segmented buttons, inline actions) so they are at
 *  least 44 px tall on phones; desktop keeps the compact size. */
export const TAP_TARGET = 'min-h-[44px] sm:min-h-0';

/** Close (×) button of a dialog or panel: 44 px on phones, the negative margin keeps the header's layout. */
export const CLOSE_BTN =
  'inline-flex items-center justify-center shrink-0 min-w-[44px] min-h-[44px] sm:min-w-[32px] sm:min-h-[32px] -m-2 sm:-m-1 rounded-lg text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200 hover:bg-pb-surface2 dark:hover:bg-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500';

export const BTN_ICON =
  'inline-flex items-center justify-center p-2 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 rounded-lg bg-white dark:bg-transparent hover:bg-slate-100 dark:hover:bg-pb-hover-dark border border-slate-200 dark:border-pb-border-dark text-slate-600 dark:text-pb-text2-dark hover:text-slate-900 dark:hover:text-pb-text-dark transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-pb-accent/30';

// ---------------------------------------------------------------------------
// Form inputs
// ---------------------------------------------------------------------------

export const INPUT_FIELD =
  'w-full px-3 py-2 bg-slate-50 dark:bg-pb-surface2-dark border border-slate-200 dark:border-pb-border-dark rounded-lg text-sm text-slate-900 dark:text-pb-text-dark placeholder-slate-400 dark:placeholder-pb-text3-dark transition-colors duration-150 focus:outline-none focus:bg-white dark:focus:bg-pb-surface-dark focus:ring-2 focus:ring-pb-accent/30 focus:border-pb-accent/50';

export const SELECT_FIELD =
  'px-3 py-2 bg-slate-50 dark:bg-pb-surface2-dark border border-slate-200 dark:border-pb-border-dark rounded-lg text-sm text-slate-900 dark:text-pb-text-dark transition-colors duration-150 focus:outline-none focus:ring-2 focus:ring-pb-accent/30 focus:border-pb-accent/50';

// ---------------------------------------------------------------------------
// Badge / pill
// ---------------------------------------------------------------------------

export const BADGE = 'px-2.5 py-0.5 rounded-full text-xs font-semibold';

const STATUS_BADGE_MAP = {
  green:
    'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30',
  red:
    'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-red-50 text-red-700 border border-red-200 dark:bg-red-500/15 dark:text-red-300 dark:border-red-500/30',
  yellow:
    'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30',
  blue:
    'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/30',
  orange:
    'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-orange-50 text-orange-700 border border-orange-200 dark:bg-orange-500/15 dark:text-orange-300 dark:border-orange-500/30',
  purple:
    'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-violet-50 text-violet-700 border border-violet-200 dark:bg-violet-500/15 dark:text-violet-300 dark:border-violet-500/30',
  gray:
    'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-500/15 dark:text-slate-300 dark:border-slate-500/30',
};
export const statusBadge = (color) => STATUS_BADGE_MAP[color] || STATUS_BADGE_MAP.gray;

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

export const TABLE_HEADER =
  'text-left p-3 text-[11px] font-semibold uppercase tracking-wider select-none bg-slate-50 dark:bg-pb-surface2-dark text-slate-500 dark:text-pb-text3-dark';

export const TABLE_ROW =
  'border-b border-slate-100 dark:border-pb-border-dark/70 hover:bg-slate-50 dark:hover:bg-pb-hover-dark transition-colors';

export const TABLE_ROW_STRIPED =
  'even:bg-slate-50/60 dark:even:bg-pb-surface2-dark/40';

// ---------------------------------------------------------------------------
// Empty state
// ---------------------------------------------------------------------------

export const EMPTY_STATE =
  'flex flex-col items-center justify-center py-8 sm:py-12 text-center text-slate-500 dark:text-pb-text3-dark';

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------

// z-[60]: above the phone tab bar (MobileTabBar, z-50) so dialogs are never
// covered by it and it can't catch their taps. Toasts sit above at z-[80].
// `pb-modal-overlay` is a marker, not a style: the app-wide Escape handler
// (useModalEscape in src/utils/useModalEscape.js) finds the top overlay by it.
export const MODAL_OVERLAY =
  'pb-modal-overlay fixed inset-0 bg-slate-900/45 dark:bg-black/65 backdrop-blur-sm flex items-center justify-center z-[60] p-4';

// On phones the dialog is capped to the dynamic viewport minus the overlay's
// padding and scrolls internally, so its buttons stay reachable.
export const MODAL_CONTAINER =
  'bg-white dark:bg-pb-surface-dark rounded-xl border border-slate-200 dark:border-pb-border-dark shadow-xl dark:shadow-2xl p-4 sm:p-6 max-w-md w-full max-h-[calc(100dvh-2rem)] sm:max-h-[90vh] overflow-y-auto overscroll-contain modal-enter';

// Total height of the fixed phone tab bar (data-age line + tabs + safe area).
// MobileTabBar renders a spacer of this height; anything pinned above the bar
// (sticky save bar, floating pills) offsets by it.
export const MOBILE_TABBAR_HEIGHT = 'calc(4rem + env(safe-area-inset-bottom))';

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

export const TEXT_HEADING =
  'text-lg sm:text-xl font-bold text-slate-900 dark:text-pb-text-dark';

/** Sub-heading inside a Settings or Automation card: one style for every group title. */
export const SUB_HEADING = 'text-sm font-semibold text-pb-text dark:text-white mb-2';

export const TEXT_SUBHEADING =
  'text-sm text-slate-500 dark:text-pb-text2-dark';

// ---------------------------------------------------------------------------
// Icon sizes (px)
// ---------------------------------------------------------------------------

export const ICON = { section: 20, page: 24, action: 16, inline: 14 };

// ---------------------------------------------------------------------------
// Top nav
// ---------------------------------------------------------------------------

export const TOP_NAV =
  'sticky top-0 z-40 bg-white/85 dark:bg-pb-bg-dark/85 backdrop-blur-md border-b border-slate-200 dark:border-pb-border-dark';

export const NAV_TAB =
  'px-4 py-3 text-sm font-medium transition-colors duration-150 border-b-2 whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded-t';

export const NAV_TAB_ACTIVE =
  'text-pb-accent dark:text-pb-accent-dark border-pb-accent dark:border-pb-accent-dark';

export const NAV_TAB_INACTIVE =
  'text-slate-500 dark:text-pb-text2-dark hover:text-slate-900 dark:hover:text-pb-text-dark border-transparent hover:border-slate-300 dark:hover:border-pb-border-dark';

// ---------------------------------------------------------------------------
// Connection status
// ---------------------------------------------------------------------------

export const CONNECTION_BADGE_ONLINE =
  'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30';

export const CONNECTION_BADGE_OFFLINE =
  'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-red-50 text-red-700 border border-red-200 dark:bg-red-500/15 dark:text-red-300 dark:border-red-500/30';

export const CONNECTION_BADGE_IDLE =
  'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-slate-100 text-slate-700 border border-slate-300 dark:bg-slate-700/60 dark:text-slate-300 dark:border-slate-600/60';

// ---------------------------------------------------------------------------
// KPI card
// ---------------------------------------------------------------------------

export const KPI_CARD =
  'bg-white dark:bg-pb-surface-dark rounded-xl border border-slate-200 dark:border-pb-border-dark p-3 sm:p-4 flex items-center gap-3 transition-colors hover:border-slate-300 dark:hover:border-pb-border-strong-dark';

// ---------------------------------------------------------------------------
// Progress bars
// ---------------------------------------------------------------------------

export const PROGRESS_BAR_BG =
  'h-1.5 rounded-full bg-slate-200 dark:bg-pb-track-dark overflow-hidden';

// Bands for a usage percentage. With the user's limit for that metric
// (`limit`), amber starts at the limit and red at 90%, as on the Overview;
// without one, the fixed 60% / 80% bands.
const metricBand = (pct, limit) => {
  if (typeof limit === 'number' && limit > 0) return pct >= Math.max(90, limit) ? 'red' : pct >= limit ? 'amber' : 'green';
  return pct >= 80 ? 'red' : pct >= 60 ? 'amber' : 'green';
};

export const metricColor = (pct, limit) => ({
  red: 'bg-red-500 dark:bg-red-400', amber: 'bg-amber-500 dark:bg-amber-400', green: 'bg-emerald-500 dark:bg-emerald-400',
})[metricBand(pct, limit)];

export const metricTextColor = (pct, limit) => ({
  red: 'text-red-600 dark:text-red-400', amber: 'text-amber-700 dark:text-amber-400', green: 'text-emerald-700 dark:text-emerald-400',
})[metricBand(pct, limit)];

// ---------------------------------------------------------------------------
// Headroom (node score 0-100, higher = more room): ONE scale everywhere.
// Colour only real trouble — 50+ stays neutral, 30-49 amber, under 30 red —
// matching the backend's "under 30 = under pressure" rule.
// ---------------------------------------------------------------------------

export const HEADROOM_WARN = 50;
export const HEADROOM_CRIT = 30;

/** 'ok' | 'warn' | 'crit' for a headroom value, or null when unknown. */
export const headroomLevel = (r) => {
  if (r == null || isNaN(r)) return null;
  if (r < HEADROOM_CRIT) return 'crit';
  if (r < HEADROOM_WARN) return 'warn';
  return 'ok';
};

/** Tailwind text classes for a headroom value. */
export const headroomTextColor = (r) => ({
  crit: 'text-red-600 dark:text-red-400',
  warn: 'text-amber-700 dark:text-amber-400',
  ok: 'text-pb-text dark:text-pb-text-dark',
}[headroomLevel(r)] || 'text-pb-text2 dark:text-pb-text3-dark');

/** statusBadge() colour key for a headroom value. */
export const headroomBadge = (r) => ({ crit: 'red', warn: 'yellow', ok: 'gray' }[headroomLevel(r)] || 'gray');

/** Hex colour for SVG/canvas (map borders, chart lines). */
export const headroomHex = (r) => ({ crit: '#dc4c3f', warn: '#d9962b', ok: '#7c8aa0' }[headroomLevel(r)] || '#7c8aa0');

/** Tailwind text classes for a level ('ok' | 'warn' | 'crit' | null). */
export const levelTextColor = (level) => ({
  crit: 'text-red-600 dark:text-red-400',
  warn: 'text-amber-700 dark:text-amber-400',
  ok: 'text-pb-text dark:text-pb-text-dark',
}[level] || 'text-pb-text2 dark:text-pb-text3-dark');

/** Tailwind background classes for a level's status dot. */
export const levelDotColor = (level) => ({
  crit: 'bg-red-500',
  warn: 'bg-amber-500',
  ok: 'bg-green-500',
}[level] || 'bg-slate-400 dark:bg-gray-600');

/** Kept for existing callers: node headroom / cluster health text colour. */
export const scoreColor = headroomTextColor;

// ---------------------------------------------------------------------------
// Filter chips
// ---------------------------------------------------------------------------

export const FILTER_CHIP =
  'px-3 py-1.5 min-h-[44px] sm:min-h-0 text-xs font-medium rounded-full border transition-colors duration-150 whitespace-nowrap';

export const FILTER_CHIP_ACTIVE =
  'bg-pb-accent/10 text-pb-accent border-pb-accent/30 dark:bg-pb-accent-dark/15 dark:text-pb-accent-dark dark:border-pb-accent-dark/35';

export const FILTER_CHIP_INACTIVE =
  'bg-transparent text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-900 dark:text-pb-text2-dark dark:border-pb-border-dark dark:hover:bg-pb-hover-dark dark:hover:text-pb-text-dark';

// ---------------------------------------------------------------------------
// Sub-tabs
// ---------------------------------------------------------------------------

export const SUB_TAB =
  'px-2 sm:px-4 py-2.5 text-sm font-medium transition-colors duration-150 border-b-2 whitespace-nowrap';

export const SUB_TAB_ACTIVE =
  'text-pb-accent dark:text-pb-accent-dark border-pb-accent dark:border-pb-accent-dark';

export const SUB_TAB_INACTIVE =
  'text-slate-500 dark:text-pb-text3-dark hover:text-slate-900 dark:hover:text-pb-text-dark border-transparent hover:border-slate-300 dark:hover:border-pb-border-dark';

// ---------------------------------------------------------------------------
// Auto-migration banner
// ---------------------------------------------------------------------------

export const BANNER_SUCCESS =
  'flex items-center gap-3 px-3 py-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 dark:bg-emerald-500/10 dark:border-emerald-500/30 dark:text-emerald-300';

export const BANNER_INFO =
  'flex items-center gap-3 px-3 py-2.5 rounded-lg bg-pb-accent/8 border border-pb-accent/25 text-pb-accent dark:bg-pb-accent-dark/12 dark:border-pb-accent-dark/30 dark:text-pb-accent-dark';

export const BANNER_WARN =
  'flex items-center gap-3 px-3 py-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 dark:bg-amber-500/10 dark:border-amber-500/30 dark:text-amber-300';

// ---------------------------------------------------------------------------
// Node roles in balancing (see utils/nodeRoles.js): one colour per role, the
// same on the Nodes table, the node panel and the Cluster Map.
//   edge — hex for the thin left edge (mid-tone: reads on light and dark)
//   text — icon / label colour
// ---------------------------------------------------------------------------

export const NODE_ROLE = {
  giving: { edge: '#f97316', text: 'text-orange-700 dark:text-orange-300', label: 'Giving', hint: 'guests move off' },
  receiving: { edge: '#10b981', text: 'text-emerald-700 dark:text-emerald-300', label: 'Receiving', hint: 'guests move on' },
  maintenance: { edge: '#eab308', text: 'text-yellow-700 dark:text-yellow-300', label: 'Maintenance', hint: 'nothing placed on it' },
};

/**
 * Planned-move edges on the Cluster Map. Suggestions use the Giving colour
 * (guests leave that node); moves waiting for approval use the blue of the
 * "needs approval" chip and a dotted dash.
 */
export const PLANNED_MOVE = {
  suggested: { stroke: NODE_ROLE.giving.edge, dash: '6 4', text: NODE_ROLE.giving.text, label: 'Suggested move' },
  approval: { stroke: '#3b82f6', dash: '2 3', text: 'text-blue-700 dark:text-blue-300', label: 'Waiting for approval' },
};

/** Inline style for the thin coloured left edge of a node row or card. */
export const nodeRoleEdge = (role, width = 3) =>
  (role && NODE_ROLE[role.kind] ? { boxShadow: `inset ${width}px 0 0 0 ${NODE_ROLE[role.kind].edge}` } : undefined);

/**
 * VM / container type badge. One pair for every table, list and modal, so a
 * colour never means VM in one place and container in another.
 */
export const guestTypeBadge = (isVm) => (isVm
  ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800/30'
  : 'bg-orange-50 dark:bg-orange-900/30 text-orange-700 dark:text-orange-300 border border-orange-200 dark:border-orange-800/30');

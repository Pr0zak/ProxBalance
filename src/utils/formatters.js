export function formatLocalTime(dateInput) {
  // The browser's own clock (12 or 24 h), like every other time in the app.
  return new Date(dateInput).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function getTimezoneAbbr() {
  const date = new Date();
  const timeZoneName = date.toLocaleTimeString('en-US', { timeZoneName: 'short' }).split(' ').pop();
  return timeZoneName;
}

/**
 * Best label for an automigrate run. The raw status field collapses several
 * different "didn't migrate" cases into 'no_action' — but in the UI those
 * cases mean very different things to the operator. Inspect the decisions
 * array to disambiguate "genuinely balanced" from "held back by the
 * intelligent observation gate" or "filtered by per-VM rules".
 *
 * Returns { label, tone, banner } where:
 *   label  — short text for the status pill
 *   tone   — semantic color: 'success' | 'warn' | 'error' | 'info' | 'neutral'
 *   banner — longer sentence for the explanatory banner (or null)
 */
/**
 * Why a run failed, in words, or null when the run records no reason.
 * Failed runs store their reason in different places depending on where they
 * stopped: a top-level error, the cluster safety check, or the activity log.
 */
export function runFailureReason(run) {
  if (!run) return null;
  if (run.error) return String(run.error);
  const health = run.safety_checks?.cluster_health;
  if (health && !/passed|disabled/i.test(health)) return health;
  const log = Array.isArray(run.activity_log) ? run.activity_log : [];
  const bad = [...log].reverse().find(e => /fail|error/i.test(String(e?.status || e?.level || e?.message || '')));
  if (bad) return String(bad.message || bad.status);
  return null;
}

/**
 * Readable labels for the machine-readable `skip_code` automigrate stores on
 * some decisions (the free-text `reason` stays the detailed explanation).
 */
export const SKIP_CODE_LABELS = {
  target_inflow_cap: 'Per-node limit',
  target_storage_full: 'Target storage full',
};

/** Short label for a decision's skip code, or null when it has none. */
export function decisionSkipLabel(decision) {
  const code = decision && decision.skip_code;
  if (!code) return null;
  return SKIP_CODE_LABELS[code] || String(code).replace(/_/g, ' ');
}

/** Distinct guests in a run held back by the per-node inflow cap. */
export function inflowCappedCount(run) {
  const decisions = Array.isArray(run?.decisions) ? run.decisions : [];
  return new Set(decisions.filter(d => d.skip_code === 'target_inflow_cap').map(d => String(d.vmid))).size;
}

const inflowCapNote = (n) => `${n} move${n === 1 ? '' : 's'} held back by the per-node limit until the next check.`;

/**
 * Why a skipped run was skipped. The window and blackout skips happen before
 * the cluster check, so their cluster_health is still the 'Unknown'
 * placeholder; a skip for running migrations has a passed cluster check.
 */
function runSkipWhy(sc) {
  const win = String(sc.migration_window || '');
  const health = String(sc.cluster_health || '');
  if (/^(outside|in blackout)/i.test(win)) return win;
  if (health && !/^unknown$|passed|disabled/i.test(health)) return health;
  const running = Number(sc.running_migrations) || 0;
  if (running > 0) return `${running} migration${running === 1 ? '' : 's'} already running`;
  return null;
}

export function runStatusLabel(run) {
  if (!run) return { label: '—', tone: 'neutral', banner: null };
  const status = run.status;
  const capped = inflowCappedCount(run);
  if (status === 'success') return { label: 'Success', tone: 'success', banner: capped ? inflowCapNote(capped) : null };
  if (status === 'partial') return { label: 'Partial', tone: 'warn', banner: capped ? inflowCapNote(capped) : null };
  if (status === 'failed')  return { label: 'Failed',  tone: 'error', banner: runFailureReason(run) };
  if (status === 'skipped') {
    const why = runSkipWhy(run.safety_checks || {});
    return { label: 'Skipped', tone: 'neutral', banner: why ? `Skipped: ${why}` : null };
  }
  if (status !== 'no_action') return { label: status || '—', tone: 'neutral', banner: null };

  // no_action — figure out *why*
  const decisions = Array.isArray(run.decisions) ? run.decisions : [];
  const observing = decisions.filter(d => d.action === 'observing').length;
  const filtered  = decisions.filter(d => (d.action === 'filtered' || d.action === 'skipped') && d.skip_code !== 'target_inflow_cap').length;
  const queued    = decisions.filter(d => d.action === 'queued').length;

  if (queued > 0) {
    const n = `${queued} move${queued === 1 ? '' : 's'}`;
    return {
      label: 'Waiting for approval',
      tone: 'info',
      banner: run.mode === 'dry_run'
        ? `${n} would wait for approval (dry run: nothing queued).`
        : `${n} waiting for approval on the Automation page.`,
    };
  }

  if (observing > 0 && filtered === 0 && !capped) {
    return {
      label: 'Observing',
      tone: 'info',
      banner: `${observing} candidate${observing === 1 ? '' : 's'} in observation window.`,
    };
  }
  if (filtered > 0 || observing > 0 || capped > 0) {
    const parts = [];
    if (observing) parts.push(`${observing} observing`);
    if (filtered)  parts.push(`${filtered} filtered`);
    if (capped)    parts.push(`${capped} held by the per-node limit`);
    return {
      label: 'No action',
      tone: 'info',
      banner: `No migrations this cycle: ${parts.join(', ')}.`,
    };
  }
  // No recommendations to act on. Not "balanced": a node can be over a
  // trigger with no move that helps (CPU that stays put, no node with room).
  return {
    label: 'No action',
    tone: 'neutral',
    banner: 'No move recommended this cycle.',
  };
}

/**
 * Parse a backend timestamp into a Date. Naive ISO strings are treated as
 * UTC; strings that already carry an offset ("Z" or "+00:00") are left alone.
 * Appending "Z" to an offset string yields "Invalid Date".
 */
export function parseTimestamp(timestamp) {
  if (timestamp == null || timestamp === '') return null;
  if (typeof timestamp !== 'string') return new Date(timestamp);
  const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/.test(timestamp);
  const d = new Date(hasOffset ? timestamp : timestamp + 'Z');
  return isNaN(d) ? null : d;
}

export function formatRelativeTime(timestamp) {
  if (!timestamp) return '';
  try {
    const date = parseTimestamp(timestamp);
    if (!date) return '';
    const diffMs = Date.now() - date;
    const diffMins = Math.floor(diffMs / 60000);
    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    const diffHours = Math.floor(diffMs / 3600000);
    if (diffHours < 24) return `${diffHours}h ago`;
    const diffDays = Math.floor(diffMs / 86400000);
    if (diffDays < 7) return `${diffDays}d ago`;
    return date.toLocaleDateString();
  } catch (e) {
    return '';
  }
}

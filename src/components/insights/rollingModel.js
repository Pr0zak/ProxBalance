// Pure helpers for the "Rolling update plan" card.
// Input is a /api/rolling-update/plan response (see proxbalance/rolling_update.py).

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Status chip for one step. */
export function stepChip(step) {
  if (!step) return { label: '—', tone: 'gray' };
  switch (step.status) {
    case 'ok': return { label: 'ready', tone: 'green' };
    case 'tight': return { label: 'tight', tone: 'yellow' };
    case 'short': return { label: `${(step.doesnt_fit || []).length} don't fit`, tone: 'red' };
    case 'no_quorum': return { label: 'loses quorum', tone: 'red' };
    case 'offline': return { label: 'offline', tone: 'gray' };
    default: return { label: '—', tone: 'gray' };
  }
}

/** Short summary for a step header, without the node name or what its chip already says. */
export function stepSummary(step) {
  if (!step) return '';
  if (step.status === 'offline') return 'offline, skipped';
  const parts = [];
  const moves = (step.moves || []).length;
  parts.push(moves ? plural(moves, 'move') : 'nothing to move');
  if (step.copy_gb) parts.push(`~${Math.round(step.copy_gb)} GB to copy`);
  const stop = (step.must_stop || []).length;
  if (stop) parts.push(`${stop} must shut down`);
  const nofit = (step.doesnt_fit || []).length;
  if (nofit && step.status !== 'short') parts.push(`${nofit} don't fit`);   // a 'short' chip says it
  return parts.join(' · ');
}

/** Steps with a problem open by default. */
export function stepOpenByDefault(step) {
  return !!step && (step.status === 'short' || step.status === 'no_quorum');
}

/**
 * One verdict for the whole plan, before the quorum line: whether every step
 * fits, and if not, which steps leave guests without a place.
 * @returns {{ text: string, tone: 'green'|'red' } | null}
 */
export function planVerdict(plan) {
  const steps = plan?.steps || [];
  if (!steps.length) return null;
  const blocked = steps.map((s, i) => ({ s, i })).filter(({ s }) => s.status === 'short' || s.status === 'no_quorum');
  if (!blocked.length) return { text: 'Every step fits: each node can be emptied in turn.', tone: 'green' };
  const guests = blocked.reduce((n, { s }) => n + (s.doesnt_fit || []).length, 0);
  const at = blocked.map(({ i }) => i + 1).join(' and ');
  return {
    text: `Plan blocked at step${blocked.length === 1 ? '' : 's'} ${at}${guests ? `: ${guests} guest${guests === 1 ? '' : 's'} don't fit` : ''}.`,
    tone: 'red',
  };
}

/** Tone for the quorum line. */
export function quorumTone(quorum) {
  if (!quorum) return 'gray';
  return quorum.all_ok ? 'green' : 'red';
}

/** Link that opens the node's panel on the dashboard, where maintenance lives. */
export function maintenanceHref(node) {
  return `#/dashboard/nodes/node/${encodeURIComponent(node)}`;
}

/** Busiest target that receives guests in a step, or null. */
export function busiestTarget(step) {
  const t = (step?.targets || []).filter(x => x.added);
  if (!t.length) return null;
  return t.reduce((a, b) => (b.mem_after > a.mem_after ? b : a));
}

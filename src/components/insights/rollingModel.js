// Pure helpers for the "Rolling update plan" card.
// Input is a /api/rolling-update/plan response (see proxbalance/rolling_update.py).

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "1 doesn't fit" / "2 don't fit". */
const noFitText = n => `${n} ${n === 1 ? "doesn't" : "don't"} fit`;

/**
 * Counts of guests left without a place in a step, as text parts:
 * no node has the memory ("doesn't fit") vs every node refuses it for a
 * rule, storage, HA or the live-move check ("refused").
 */
export function leftOutParts(step) {
  const parts = [];
  const nofit = (step?.doesnt_fit || []).length;
  const refused = (step?.refused || []).length;
  if (nofit) parts.push(noFitText(nofit));
  if (refused) parts.push(`${refused} refused`);
  return parts;
}

/** Status chip for one step. */
export function stepChip(step) {
  if (!step) return { label: '—', tone: 'gray' };
  switch (step.status) {
    case 'ok': return { label: 'ready', tone: 'green' };
    case 'tight': return { label: 'tight', tone: 'yellow' };
    case 'short': return { label: leftOutParts(step).join(', ') || 'short', tone: 'red' };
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
  if (step.status !== 'short') parts.push(...leftOutParts(step));   // a 'short' chip says it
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
  if (!blocked.length) return { text: 'Every step fits.', tone: 'green' };
  const nofit = blocked.reduce((n, { s }) => n + (s.doesnt_fit || []).length, 0);
  const refused = blocked.reduce((n, { s }) => n + (s.refused || []).length, 0);
  const at = blocked.map(({ i }) => i + 1).join(' and ');
  const parts = [];
  if (nofit) parts.push(`${plural(nofit, 'guest')} ${nofit === 1 ? "doesn't" : "don't"} fit`);
  if (refused) parts.push(`${plural(refused, 'guest')} refused by every node`);
  return {
    text: `Plan blocked at step${blocked.length === 1 ? '' : 's'} ${at}${parts.length ? `: ${parts.join(', ')}` : ''}.`,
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

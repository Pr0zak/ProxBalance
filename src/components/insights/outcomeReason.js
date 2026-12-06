/**
 * What a move was for, read from its history reason, so its outcome is
 * judged on that metric: a memory move on source memory, an IO-wait move on
 * source IO wait. Placement-rule and guest-count moves aren't about load, so
 * they are left out of the load verdict ("rule").
 *
 * The engine's reasons look like "web01 should move to vega because orion has
 * elevated memory usage (…)", "Balance Memory load (src: …)", "⚖️ DISTRIBUTION
 * BALANCING: …", "… also runs another exclude_dns guest (anti-affinity …)".
 *
 * Moves made by hand are about whatever the person wanted ("manual") and are
 * shown but not judged either.
 *
 * @returns {'cpu'|'mem'|'iowait'|'rule'|'manual'}
 */
export function moveKind(reason) {
  const r = String(reason || '');
  if (/by hand|manual(ly)? (move|migrat)|moved manually/i.test(r)) return 'manual';
  if (/distribution balancing|evens out guest counts|anti-affinit|affinity rule|affinity group|exclude_|placement rule|\bpool\b/i.test(r)) return 'rule';
  if (/i\/o wait|iowait|io wait/i.test(r)) return 'iowait';
  if (/memory (usage|load)|low on memory|Balance Memory|^\S+ at \d+% memory/i.test(r)) return 'mem';
  return 'cpu';
}

/**
 * The history record for an outcome: same guest and nodes, the nearest in time
 * within 14 hours. Not minutes: history and outcome times can differ by the
 * server's UTC offset (one is stored as local time without a zone), and the
 * same guest rarely takes the same route twice that close together.
 */
export function matchHistory(outcome, history, when) {
  if (!Array.isArray(history) || !when) return null;
  const t = when.getTime();
  let best = null;
  for (const h of history) {
    if (String(h.vmid) !== String(outcome.vmid)) continue;
    if (h.source_node !== outcome.source_node || h.target_node !== outcome.target_node) continue;
    const ht = Date.parse(h.timestamp);
    if (Number.isNaN(ht)) continue;
    const d = Math.abs(ht - t);
    if (d <= 14 * 3600000 && (!best || d < best.d)) best = { h, d };
  }
  return best ? best.h : null;
}

export const KIND_LABEL = { cpu: 'CPU', mem: 'memory', iowait: 'IOWait', rule: 'placement', manual: 'manual' };

/** The metric a move is shown on: its own, or CPU for moves not judged on load. */
export const shownMetric = (kind) => (kind === 'rule' || kind === 'manual' ? 'cpu' : kind);

/** Moves that aren't judged on load (placement rules, guest counts, by hand). */
export const notJudged = (kind) => kind === 'rule' || kind === 'manual';

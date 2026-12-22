// Text for a running or finished evacuation, from GET /api/nodes/evacuate/status/<id>.

const label = (vmid, guests) => {
  const name = guests?.[String(vmid)]?.name;
  return name ? `${name} (${vmid})` : String(vmid);
};

/** Guests that did not move, with the reason. */
export function evacuationProblems(status, guests) {
  return (status?.results || [])
    .filter(r => !r.success)
    .map(r => ({
      vmid: r.vmid,
      label: r.target ? `${label(r.vmid, guests)} to ${r.target}` : label(r.vmid, guests),
      reason: r.error || 'no reason given',
    }));
}

/**
 * One line for the evacuation's state.
 * @returns {{tone: 'info'|'success'|'warn', text: string}}
 */
export function evacuationSummary(status, node, guests) {
  const results = status?.results || [];
  const count = (test) => results.filter(test).length;
  const failed = count(r => !r.success);
  // Left in place and stopped guests are successes too, but they did not move.
  const parts = [`${count(r => r.success && !r.action)} moved`];
  const started = count(r => r.success && r.action === 'started');
  if (started) parts.push('ProxBalance\'s own move started');
  const off = count(r => r.success && r.action === 'powered_off');
  if (off) parts.push(`${off} stopped`);
  const left = count(r => r.success && r.action === 'ignored');
  if (left) parts.push(`${left} left in place`);
  if (failed) parts.push(`${failed} failed`);

  if (!status?.completed) {
    const current = status?.progress?.current_guest;
    const where = current ? `: ${label(current.vmid, guests)}, ${current.index} of ${current.total}` : '';
    return { tone: failed ? 'warn' : 'info', text: `Evacuating ${node}${where} · ${parts.join(' · ')}` };
  }
  if (status.status === 'failed') {
    const why = String(status.error || 'no reason given').replace(/\.\s*$/, '');
    return { tone: 'warn', text: `Evacuation of ${node} ended early: ${why} · ${parts.join(' · ')}` };
  }
  return { tone: failed ? 'warn' : 'success', text: `Evacuation of ${node} finished · ${parts.join(' · ')}` };
}

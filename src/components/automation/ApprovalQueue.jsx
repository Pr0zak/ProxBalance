import { Check, X, ChevronDown, Loader } from '../Icons.jsx';
import { BTN_PRIMARY, BTN_SECONDARY, TAP_TARGET, BANNER_WARN, statusBadge } from '../../utils/designTokens.js';
import { approvalRow } from '../../utils/automationStory.js';
import { approveQueuedMove, dismissQueuedMove } from '../../api/client.js';
import { failedDiskTargetNote } from '../../utils/diskHealth.js';

const { useState } = React;

function QueueRow({ entry, dryRun, busy, onAction, readOnly, nodes }) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const r = approvalRow(entry);
  return (
    <li className="py-2 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs min-w-0">
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          className="inline-flex items-center gap-1.5 min-w-0 text-left"
          aria-expanded={open}
          title={open ? 'Hide details' : 'Show details'}
        >
          <ChevronDown size={12} className={`shrink-0 text-pb-text2 dark:text-gray-400 transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
          <span className="font-medium text-pb-text dark:text-gray-200">{r.name}</span>
        </button>
        {r.route && <span className="font-mono text-pb-text2 dark:text-gray-400">{r.route}</span>}
        {r.why && <span className="text-pb-text2 dark:text-gray-400 min-w-0 break-words">{r.why}</span>}
        <span className="ml-auto flex items-center gap-1.5">
          {r.approved ? (
            <span className={statusBadge('green')} title="Runs on the next check if every rule still allows it">approved</span>
          ) : (
            <button
              type="button"
              onClick={() => setAsking(true)}
              disabled={dryRun || readOnly || busy || asking}
              title={dryRun ? 'Dry run is on: nothing would move'
                : readOnly ? "The API token can't migrate guests, so approving is off"
                : 'Run this move now, with every rule checked again'}
              className={`${BTN_PRIMARY} ${TAP_TARGET} !px-2.5 !py-1 !text-xs !gap-1`}
            >
              {busy === 'approve' ? <Loader size={12} className="animate-spin" /> : <Check size={12} />}
              Approve
            </button>
          )}
          <button
            type="button"
            onClick={() => onAction(entry.vmid, 'dismiss')}
            disabled={busy}
            title="Don't ask about this move again until it expires or its target changes"
            className={`${BTN_SECONDARY} ${TAP_TARGET} !px-2.5 !py-1 !text-xs !gap-1`}
          >
            {busy === 'dismiss' ? <Loader size={12} className="animate-spin" /> : <X size={12} />}
            Dismiss
          </button>
        </span>
      </div>
      {failedDiskTargetNote(nodes, entry.target_node) && (
        <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">{failedDiskTargetNote(nodes, entry.target_node)}</p>
      )}
      {asking && (
        <div className={`${BANNER_WARN} mt-1.5 flex-wrap text-xs`} role="group" aria-label={`Confirm moving ${r.name}`}>
          <span className="flex-1 min-w-[10rem]">Move {r.name} now? {r.effect} Every rule is checked again first.</span>
          <div className="flex gap-2">
            <button type="button" data-confirm-cancel onClick={() => setAsking(false)} className={`${BTN_SECONDARY} ${TAP_TARGET} !px-2.5 !py-1 !text-xs`}>Cancel</button>
            <button type="button" onClick={() => { setAsking(false); onAction(entry.vmid, 'approve'); }} className={`${BTN_PRIMARY} ${TAP_TARGET} !px-2.5 !py-1 !text-xs`}>Move now</button>
          </div>
        </div>
      )}
      {open && r.detail && (
        <div className="mt-1 pl-[18px] text-[11px] text-pb-text2 dark:text-pb-text3-dark break-words">{r.detail}</div>
      )}
    </li>
  );
}

/**
 * "Waiting for approval" list for semi-automatic mode: guest, from → to,
 * why, and Approve / Dismiss. Reads the queue from automation status and
 * refreshes it after each action. Renders nothing when the queue is empty.
 */
export default function ApprovalQueue({ queue, dryRun, onChanged, canMigrate = true, nodes }) {
  const [busy, setBusy] = useState({}); // vmid -> 'approve' | 'dismiss'
  const [message, setMessage] = useState(null); // { tone, text }
  const items = (queue || []).filter(e => e?.status !== 'dismissed');
  if (items.length === 0 && !message) return null;

  const onAction = async (vmid, action) => {
    setBusy(b => ({ ...b, [vmid]: action }));
    const result = action === 'approve' ? await approveQueuedMove(vmid) : await dismissQueuedMove(vmid);
    setBusy(b => { const n = { ...b }; delete n[vmid]; return n; });
    if (result?.error) setMessage({ tone: 'error', text: result.message });
    else setMessage(action === 'approve' && result?.message ? { tone: 'ok', text: result.message } : null);
    onChanged?.();
  };

  return (
    <div className="mt-3">
      <div className="text-xs font-semibold text-pb-text dark:text-gray-200 mb-1.5">
        Waiting for approval{items.length > 0 && <span className="ml-1 tabular-nums text-pb-text2 dark:text-gray-400 font-normal">{items.length}</span>}
        {dryRun && items.length > 0 && <span className="ml-2 font-normal text-amber-700 dark:text-amber-400">dry run is on, approving is off</span>}
        {!dryRun && !canMigrate && items.length > 0 && <span className="ml-2 font-normal text-pb-text2 dark:text-gray-400">the API token is read-only, so approving is off</span>}
      </div>
      {items.length > 0 && (
        <ul className="divide-y divide-slate-200/70 dark:divide-slate-700/60">
          {items.map(e => (
            <QueueRow key={e.vmid} entry={e} dryRun={dryRun} readOnly={!canMigrate} nodes={nodes} busy={busy[e.vmid]} onAction={onAction} />
          ))}
        </ul>
      )}
      {message && (
        <p className={`mt-1.5 text-xs ${message.tone === 'error' ? 'text-red-600 dark:text-red-400' : 'text-pb-text2 dark:text-gray-400'}`}>{message.text}</p>
      )}
    </div>
  );
}

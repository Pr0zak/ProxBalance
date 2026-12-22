import { RefreshCw, X, MoveRight } from '../Icons.jsx';
import { BANNER_INFO, BANNER_SUCCESS, BANNER_WARN, CLOSE_BTN } from '../../utils/designTokens.js';
import { evacuationSummary, evacuationProblems } from '../../utils/evacuationProgress.js';

const { useState, useEffect, useRef } = React;

const POLL_MS = 5000;

/**
 * The evacuation started from this browser: progress while it runs, then each
 * guest that did not move and why. Stays until dismissed.
 *
 * @param {{ session: {id: string, node: string}, onDismiss: Function, onFinished: Function,
 *           guests: Object, API_BASE: string }} props
 */
export default function EvacuationProgress({ session, onDismiss, onFinished, guests, API_BASE }) {
  const [status, setStatus] = useState(null);
  const [unreachable, setUnreachable] = useState(false);
  const finishedRef = useRef(onFinished);
  finishedRef.current = onFinished;

  useEffect(() => {
    if (!session) return undefined;
    let stopped = false;
    let sawRunning = false;
    let timer = null;
    setStatus(null);
    const load = async () => {
      let done = false;
      try {
        const response = await fetch(`${API_BASE}/nodes/evacuate/status/${encodeURIComponent(session.id)}`);
        if (response.status === 404) { if (!stopped) onDismiss(); return; }
        const result = await response.json();
        if (stopped) return;
        if (!result.success) throw new Error(result.error || `HTTP ${response.status}`);
        setStatus(result);
        setUnreachable(false);
        done = !!result.completed;
        if (!done) sawRunning = true;
        else if (sawRunning && finishedRef.current) finishedRef.current();
      } catch (err) {
        // ProxBalance's own container may be the guest that is moving.
        if (!stopped) setUnreachable(true);
      }
      if (!stopped && !done) timer = setTimeout(load, POLL_MS);
    };
    load();
    return () => { stopped = true; clearTimeout(timer); };
  }, [session?.id]);

  if (!session || !status) return null;
  const summary = evacuationSummary(status, session.node, guests);
  const problems = evacuationProblems(status, guests);
  const banner = summary.tone === 'success' ? BANNER_SUCCESS : summary.tone === 'warn' ? BANNER_WARN : BANNER_INFO;

  return (
    <div className={`${banner} mb-3 !items-start`} role="status">
      {status.completed
        ? <MoveRight size={16} className="shrink-0 mt-0.5" />
        : <RefreshCw size={16} className="shrink-0 mt-0.5 animate-spin" />}
      <div className="flex-1 min-w-0 text-sm">
        <p className="font-semibold">{summary.text}</p>
        {unreachable && <p>ProxBalance is not answering; retrying.</p>}
        {problems.length > 0 && (
          <ul className="mt-1 space-y-0.5 break-words">
            {problems.map(p => <li key={p.vmid}>{p.label}: {p.reason}</li>)}
          </ul>
        )}
      </div>
      {status.completed && (
        <button type="button" onClick={onDismiss} className={CLOSE_BTN} aria-label="Dismiss evacuation result"><X size={16} /></button>
      )}
    </div>
  );
}

import { ArrowRight, ChevronDown } from '../Icons.jsx';
import { TABLE_HEADER, TABLE_ROW, statusBadge } from '../../utils/designTokens.js';
import { fetchMigrationOutcomes, fetchGuestLocations } from '../../api/client.js';
import { API_BASE } from '../../utils/constants.js';
import { parseTimestamp } from '../../utils/formatters.js';
import { isReliableOutcome } from '../dashboard/recommendations/insights/MigrationOutcomes.jsx';
import { useLoad, Loading, Failed } from './shared.jsx';
import MoreInfo from '../MoreInfo.jsx';
import { moveKind, matchHistory, KIND_LABEL, shownMetric, notJudged } from './outcomeReason.js';

const { useState, useEffect, useMemo } = React;

const DAYS_SHOWN = 14;

/**
 * Latest timely source-CPU reading after the move: 24 h, else 1 h, else 5 min.
 * Snapshots flagged late (taken long after their window) don't measure the
 * move, so they count as missing.
 */
function afterReading(o) {
  const ok = (s) => s && !s.late && typeof s.source_node?.cpu === 'number';
  const num = (v) => (typeof v === 'number' ? v : null);
  const read = (s, window) => ({ cpu: s.source_node.cpu, mem: num(s.source_node.mem), iowait: num(s.source_node.iowait), window });
  if (ok(o.post_24h)) return read(o.post_24h, '24 h');
  if (ok(o.post_1h)) return read(o.post_1h, '1 h');
  const p5 = o.post_5min || o.post_migration;
  if (ok(p5) && isReliableOutcome(o)) return read(p5, '5 min');
  return null;
}

/**
 * Day verdict over the moves that have an after value, each judged on what it
 * was for (its own metric; see outcomeReason.js). Placement-rule and
 * guest-count moves aren't about load and are left out.
 *  effective     — most moves helped
 *  not effective — none helped
 *  mixed         — some helped
 *  neutral       — a single move that changed little
 *  placement     — only rule moves that day
 *  measuring     — no after values yet
 */
function dayVerdict(moves) {
  // Measured on the move's own metric: a memory move with no memory reading isn't measured.
  const measured = moves.filter(m => m.metricBefore != null && m.after?.[shownMetric(m.kind)] != null);
  if (!measured.length) return { key: 'measuring', measured, judged: [] };
  const judged = measured.filter(m => !notJudged(m.kind) && m.result !== 'too small');
  if (!judged.length) {
    return { key: measured.some(m => m.result === 'too small') ? 'too small to tell' : 'placement', measured, judged };
  }
  const helped = judged.filter(m => m.result === 'helped').length;
  if (judged.length === 1) {
    const r = judged[0].result;
    return { key: r === 'helped' ? 'effective' : r === 'worse' ? 'not effective' : 'neutral', measured, judged, helped };
  }
  const key = helped > judged.length / 2 ? 'effective' : helped === 0 ? 'not effective' : 'mixed';
  return { key, measured, judged, helped };
}

/** helped / worse / no change on the move's own metric (CPU keeps the backend verdict). */
function moveResult(kind, verdict, before, after) {
  if (notJudged(kind) || before == null || after == null) return null;
  // CPU moves use the server's day-average verdict; "inconclusive" means the
  // guest's load is smaller than normal day-to-day swing, so no reading can tell.
  if (kind === 'cpu' && verdict) {
    return verdict === 'beneficial' ? 'helped' : verdict === 'harmful' ? 'worse' : verdict === 'inconclusive' ? 'too small' : 'no change';
  }
  const d = before - after;
  return d >= 2 ? 'helped' : d <= -2 ? 'worse' : 'no change';
}

const VERDICT_TONE = { effective: 'green', 'not effective': 'red', mixed: 'yellow', neutral: 'gray', placement: 'gray', measuring: 'gray', 'too small to tell': 'gray' };

const pct = (v) => (typeof v === 'number' ? `${Math.round(v)}%` : '—');
const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const dayLabel = (d) => d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
const timeLabel = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function MoveResult({ m }) {
  if (m.pending && !m.after) return <span className="text-pb-text3 dark:text-pb-text3-dark">measuring</span>;
  if (m.kind === 'rule') return <span className={statusBadge('gray')} title="A placement-rule or guest-count move; it isn't judged on load">rule move</span>;
  if (m.kind === 'manual') return <span className={statusBadge('gray')} title="Moved by hand; it isn't judged on load">by hand</span>;
  if (m.result === 'too small') return <span className={statusBadge('gray')} title="The guest's load is smaller than the node's normal day-to-day change, so its effect can't be measured">too small to tell</span>;
  if (m.result) return <span className={statusBadge(m.result === 'helped' ? 'green' : m.result === 'worse' ? 'red' : 'gray')} title={`Judged on source ${KIND_LABEL[m.kind]}`}>{m.result}</span>;
  if (m.pending) return <span className="text-pb-text3 dark:text-pb-text3-dark">measuring 24 h</span>;
  return <span className="text-pb-text3 dark:text-pb-text3-dark">—</span>;
}

/** Source before → after on the move's own metric, then the window. */
function MetricChange({ m }) {
  const k = shownMetric(m.kind);
  const after = m.after ? m.after[k] : null;
  // Colour follows the result (with its ±2 point band), not the raw comparison.
  const tone = m.result === 'helped' ? 'text-green-700 dark:text-green-400'
    : m.result === 'worse' ? 'text-red-600 dark:text-red-400' : 'text-pb-text dark:text-gray-200';
  return (
    <span className="inline-flex items-center gap-1 tabular-nums whitespace-nowrap">
      <span className="text-[11px] text-pb-text3 dark:text-pb-text3-dark">{KIND_LABEL[k]}</span>
      <span className="text-pb-text2 dark:text-gray-400">{pct(m.metricBefore)}</span>
      <ArrowRight size={10} className="text-pb-text3 dark:text-pb-text3-dark" />
      {after != null ? (
        <span className={`font-medium ${tone}`}>{pct(after)}</span>
      ) : <span className="text-pb-text3 dark:text-pb-text3-dark">—</span>}
      {m.after && <span className="text-[11px] text-pb-text3 dark:text-pb-text3-dark">{m.after.window}</span>}
    </span>
  );
}

function DayGroup({ day, open, onToggle }) {
  const { date, moves, verdict } = day;
  const sources = Array.from(new Set(moves.map(m => m.source)));
  const where = sources.length === 1 ? `off ${sources[0]}` : `from ${sources.length} nodes`;
  // One tone per verdict: only a day where nothing helped is tinted red.
  const flagged = verdict.key === 'not effective';
  return (
    <div className={`rounded-lg border ${flagged ? 'border-red-200 dark:border-red-500/30' : 'border-pb-border dark:border-slate-700'} overflow-hidden`}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={`w-full flex items-center gap-2 px-3 py-2 text-left text-sm ${flagged ? 'bg-red-50/60 dark:bg-red-500/10' : 'bg-pb-surface2/60 dark:bg-slate-800/40'} hover:bg-pb-surface2 dark:hover:bg-slate-800/70`}
      >
        <ChevronDown size={14} className={`shrink-0 text-pb-text3 dark:text-pb-text3-dark transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
        <span className="min-w-0 flex-1 text-pb-text dark:text-gray-200">
          <span className="font-semibold">{dayLabel(date)}</span>
          <span className="text-pb-text2 dark:text-gray-400">
            {' · '}{moves.length} move{moves.length !== 1 ? 's' : ''} {where}
            {verdict.measured.length > 0 && verdict.measured.length < moves.length && <span className="text-pb-text3 dark:text-pb-text3-dark"> ({verdict.measured.length} measured)</span>}
          </span>
        </span>
        <span className={`${statusBadge(VERDICT_TONE[verdict.key])} shrink-0`}>{verdict.key}</span>
      </button>
      {open && (
        <>
          {/* Desktop: compact table */}
          <table className="hidden sm:table w-full text-xs">
            <thead>
              <tr>
                <th className={`${TABLE_HEADER} !py-1.5`}>Time</th>
                <th className={`${TABLE_HEADER} !py-1.5`}>Guest</th>
                <th className={`${TABLE_HEADER} !py-1.5`}>Move</th>
                <th className={`${TABLE_HEADER} !py-1.5`}>Source, on what the move was for</th>
                <th className={`${TABLE_HEADER} !py-1.5`}>Result</th>
              </tr>
            </thead>
            <tbody>
              {moves.map(m => (
                <tr key={m.key} className={TABLE_ROW}>
                  <td className="px-3 py-1.5 tabular-nums text-pb-text2 dark:text-gray-400">{timeLabel(m.when)}</td>
                  <td className="px-3 py-1.5">
                    <span className="font-medium text-pb-text dark:text-gray-200">{m.name}</span>
                    <span className="ml-1.5 text-pb-text3 dark:text-pb-text3-dark">{m.type} {m.vmid}</span>
                  </td>
                  <td className="px-3 py-1.5 text-pb-text2 dark:text-gray-400 whitespace-nowrap">{m.source} → {m.target}</td>
                  <td className="px-3 py-1.5"><MetricChange m={m} /></td>
                  <td className="px-3 py-1.5"><MoveResult m={m} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {/* Phone: one small card per move */}
          <ul className="sm:hidden divide-y divide-pb-border dark:divide-slate-700/70">
            {moves.map(m => (
              <li key={m.key} className="px-3 py-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate">
                    <span className="font-medium text-pb-text dark:text-gray-200">{m.name}</span>
                    <span className="ml-1.5 text-pb-text3 dark:text-pb-text3-dark">{m.type} {m.vmid}</span>
                  </span>
                  <MoveResult m={m} />
                </div>
                <div className="mt-0.5 flex items-center justify-between gap-2 text-pb-text2 dark:text-gray-400">
                  <span className="tabular-nums">{timeLabel(m.when)} · {m.source} → {m.target}</span>
                  <MetricChange m={m} />
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/**
 * Migration outcomes grouped by day: one verdict line per day (did the moves
 * relieve their source node?) over a compact table of the moves, with guest
 * names. Days where most moves didn't help are flagged.
 */
export default function OutcomesByDay() {
  const [{ loading, data, error, retry }] = useLoad(() => fetchMigrationOutcomes(null, 200));
  const outcomes = data?.outcomes || [];
  // Older backends send no guest_name; fall back to current guest names.
  const needNames = outcomes.some(o => !o.guest_name);
  const [names, setNames] = useState({});
  useEffect(() => {
    if (!needNames) return;
    let live = true;
    (async () => {
      const res = await fetchGuestLocations();
      if (!live || !res || res.error) return;
      const out = {};
      Object.values(res.guests || {}).forEach(g => { if (g && g.vmid != null && g.name) out[String(g.vmid)] = g.name; });
      setNames(out);
    })();
    return () => { live = false; };
  }, [needNames]);

  // Migration history, to read what each move was for (its reason).
  // null while loading, 'failed' when it couldn't be read.
  const [history, setHistory] = useState(null);
  const [historyTry, setHistoryTry] = useState(0);
  useEffect(() => {
    let live = true;
    fetch(`${API_BASE}/automigrate/history?type=migrations&limit=5000`).then(r => r.json())
      .then(j => { if (live) setHistory(Array.isArray(j?.migrations) ? j.migrations : 'failed'); })
      .catch(() => { if (live) setHistory('failed'); });
    return () => { live = false; };
  }, [historyTry]);
  const historyList = Array.isArray(history) ? history : null;

  const [openDays, setOpenDays] = useState(null);

  // Records whose first post snapshot wasn't taken near the move (old
  // back-filled rows) don't measure it; they're counted, not shown.
  const usable = outcomes.filter(o => o.status === 'pending_5min' || isReliableOutcome(o));
  const hidden = outcomes.length - usable.length;

  const days = useMemo(() => {
    const groups = new Map();
    usable.forEach(o => {
      const when = parseTimestamp(o.pre_migration?.timestamp);
      if (!when) return;
      const after = afterReading(o);
      const before = o.pre_migration?.source_node?.cpu;
      // What the move was for, from its history reason; CPU when unknown.
      const hist = matchHistory(o, historyList, when);
      const kind = moveKind(hist?.reason);
      const pre = o.pre_migration?.source_node || {};
      const metricBefore = typeof pre[shownMetric(kind)] === 'number' ? pre[shownMetric(kind)] : null;
      const m = {
        kind, metricBefore, result: moveResult(kind, o.verdict, metricBefore, after ? after[shownMetric(kind)] : null),
        key: o.key, when, vmid: o.vmid, type: o.guest_type || '',
        name: o.guest_name || names[String(o.vmid)] || `${o.guest_type || 'guest'} ${o.vmid}`,
        source: o.source_node, target: o.target_node,
        before: typeof before === 'number' ? before : null, after,
        memBefore: typeof o.pre_migration?.source_node?.mem === 'number' ? o.pre_migration.source_node.mem : null,
        pending: !!o.status?.startsWith('pending_'), verdict: o.verdict,
        helped: o.verdict ? o.verdict === 'beneficial' : (after && typeof before === 'number' ? after.cpu < before : false),
      };
      const k = dayKey(when);
      if (!groups.has(k)) groups.set(k, { key: k, date: when, moves: [] });
      groups.get(k).moves.push(m);
    });
    return Array.from(groups.values())
      .map(g => ({ ...g, moves: g.moves.sort((a, b) => b.when - a.when) }))
      .sort((a, b) => b.date - a.date)
      .slice(0, DAYS_SHOWN)
      .map(g => ({ ...g, verdict: dayVerdict(g.moves) }));
  }, [outcomes, names, history]);

  if (loading && !data) return <Loading />;
  if (error && !data) return <Failed error={error} onRetry={retry} />;
  // Until the reasons are in, every move would be judged on CPU and day
  // badges would change once they arrive: wait for them.
  if (history === null && outcomes.length) return <Loading />;
  if (!days.length) {
    return <p className="text-sm text-pb-text2 dark:text-gray-400">No measured outcomes yet. Each live move is compared 5 min, 1 h and 24 h after.</p>;
  }
  // Most recent day open by default.
  const isOpen = (k) => (openDays ? openDays.includes(k) : k === days[0].key);
  const toggle = (k) => {
    const cur = openDays || [days[0].key];
    setOpenDays(cur.includes(k) ? cur.filter(x => x !== k) : [...cur, k]);
  };

  return (
    <div className="space-y-2">
      {history === 'failed' && (
        <p className="text-xs text-amber-800 dark:text-amber-300">
          Couldn't read what each move was for, so all are judged on CPU.{' '}
          <button type="button" onClick={() => { setHistory(null); setHistoryTry(t => t + 1); }} className="underline">Retry</button>
        </p>
      )}
      {days.map(d => <DayGroup key={d.key} day={d} open={isOpen(d.key)} onToggle={() => toggle(d.key)} />)}
      <MoreInfo
        className="text-[11px] text-pb-text3 dark:text-pb-text3-dark"
        label="How outcomes are measured"
        detail={'Each move is judged on what it was for, read from its reason: a CPU move on the source node\'s CPU, a memory move on its memory, an IO-wait move on its IO wait (helped = down 2+ points). Placement-rule, guest-count and by-hand moves are shown on CPU but not judged. CPU moves use the server\'s verdict: day averages before and after, corrected for how the other nodes changed; a guest using less than about 4 points of its node\'s CPU is "too small to tell", since day-to-day swing is bigger than that. After is 24 h after the move, else 1 h, else 5 min. Day: effective if most moves helped, not effective if none did, mixed otherwise.'
          + (hidden > 0 ? ` ${hidden} older record${hidden !== 1 ? 's' : ''} hidden: their after-move metrics were captured long after the move.` : '')}
      >
        Source node before → after the move, on the metric the move was for.
        {data?.total > outcomes.length && ` Latest ${outcomes.length} of ${data.total} moves.`}
      </MoreInfo>
    </div>
  );
}

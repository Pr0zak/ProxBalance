import { RefreshCw, Server } from '../Icons.jsx';
import NumberField from '../NumberField.jsx';
import { describeDataAge, DATA_AGE_TONE } from '../../utils/dataAge.js';
import { formatLocalTime, getTimezoneAbbr } from '../../utils/formatters.js';
import { API_BASE } from '../../utils/constants.js';
import { INPUT_FIELD, SELECT_FIELD, INNER_CARD, TAP_TARGET, BTN_SECONDARY } from '../../utils/designTokens.js';
import { ToggleRow } from '../Toggle.jsx';
import { useUnsaved, countChanges } from '../UnsavedChanges.jsx';
const { useState, useEffect, useMemo, useRef } = React;

const PRESETS = {
  small: { collection_interval_minutes: 5, max_parallel_workers: 3, node_rrd_timeframe: 'day', guest_rrd_timeframe: 'hour' },
  medium: { collection_interval_minutes: 15, max_parallel_workers: 5, node_rrd_timeframe: 'day', guest_rrd_timeframe: 'hour' },
  large: { collection_interval_minutes: 30, max_parallel_workers: 8, node_rrd_timeframe: 'hour', guest_rrd_timeframe: 'hour' },
};

/** Flatten the collection-related config into one editable form object. */
function fromConfig(config) {
  const co = config?.collection_optimization || {};
  const form = {
    collection_interval_minutes: config?.collection_interval_minutes || 15,
    parallel_collection_enabled: co.parallel_collection_enabled !== false,
    max_parallel_workers: co.max_parallel_workers || 5,
    skip_stopped_guest_rrd: co.skip_stopped_guest_rrd !== false,
    node_rrd_timeframe: co.node_rrd_timeframe || 'day',
    guest_rrd_timeframe: co.guest_rrd_timeframe || 'hour',
    prometheus_url: config?.prometheus?.url || '',
  };
  // Show a preset only when the fields still hold its values; otherwise the
  // label would explain settings it no longer describes.
  const size = co.cluster_size || 'medium';
  const p = PRESETS[size];
  form.cluster_size = p && Object.keys(p).every(k => form[k] === p[k]) ? size : 'custom';
  return form;
}

export default function DataCollectionSection({
  backendCollected, loading, data, config, handleRefresh, fetchConfig, setError
}) {
  // Same age rule and colours as the top bar: green only while the data is fresh.
  const collectedAge = describeDataAge(backendCollected, config?.collection_interval_minutes);
  const collectedTone = !collectedAge ? 'text-pb-text2 dark:text-gray-400'
    : collectedAge.tone === 'ok' ? 'text-green-700 dark:text-green-400' : DATA_AGE_TONE[collectedAge.tone];
  const saved = useMemo(() => fromConfig(config), [config]);
  const [form, setForm] = useState(saved);
  // Follow server changes, but never wipe edits the user hasn't saved yet.
  const prevSavedRef = useRef(saved);
  useEffect(() => {
    setForm(prev => (countChanges(prev, prevSavedRef.current) === 0 ? saved : prev));
    prevSavedRef.current = saved;
  }, [saved]);

  const set = (key, value) => setForm(prev => ({ ...prev, [key]: value }));
  const applyPreset = (size) => setForm(prev => ({ ...prev, cluster_size: size, ...(PRESETS[size] || {}) }));

  const save = async () => {
    try {
      const res = await fetch(`${API_BASE}/settings/collection`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          collection_interval_minutes: form.collection_interval_minutes,
          collection_optimization: {
            cluster_size: form.cluster_size,
            parallel_collection_enabled: form.parallel_collection_enabled,
            max_parallel_workers: form.max_parallel_workers,
            skip_stopped_guest_rrd: form.skip_stopped_guest_rrd,
            node_rrd_timeframe: form.node_rrd_timeframe,
            guest_rrd_timeframe: form.guest_rrd_timeframe,
          },
          prometheus: { url: form.prometheus_url.trim() },
        }),
      });
      const result = await res.json();
      if (!result.success) setError?.('Failed to update collection settings: ' + (result.error || 'Unknown error'));
      else await fetchConfig?.();
    } catch (err) {
      setError?.('Error saving collection settings: ' + err.message);
    }
  };

  // Prometheus test: { busy } | { error } | { gpus: [{ node, name, util_percent }] }.
  // testSeq drops an answer that arrives after the URL was edited or discarded.
  const [promTest, setPromTest] = useState(null);
  const testSeq = useRef(0);
  const clearPromTest = () => { testSeq.current += 1; setPromTest(null); };
  const testPrometheus = async () => {
    const seq = ++testSeq.current;
    const done = (state) => { if (testSeq.current === seq) setPromTest(state); };
    setPromTest({ busy: true });
    try {
      const res = await fetch(`${API_BASE}/settings/prometheus/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: form.prometheus_url.trim() }),
      });
      // The backend answers in JSON even on failure; anything else came from the proxy in front of it.
      if (!(res.headers.get('content-type') || '').includes('application/json')) {
        done({ error: `ProxBalance could not run the test (HTTP ${res.status}). Try again in a moment.` });
        return;
      }
      const result = await res.json();
      done(result.success ? { gpus: result.gpus || [] } : { error: result.error || 'The test failed without a reason.' });
    } catch (err) {
      done({ error: 'ProxBalance did not answer, so the test could not run. Check that this page can still reach it.' });
    }
  };

  useUnsaved('collection', config ? countChanges(form, saved) : 0, save, () => { setForm(saved); clearPromTest(); });

  // Node names in this cluster, to flag a Prometheus `node` label that matches none (null until loaded).
  const clusterNodes = data?.nodes ? Object.keys(data.nodes) : null;
  const promUnsaved = form.prometheus_url.trim() !== (saved.prometheus_url || '').trim();

  const perf = data?.performance;

  return (
    <div className="space-y-6">
      {/* Status + last-run performance */}
      <div className={`${INNER_CARD} p-4`}>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          {/* One flowing line of text (not flex items), so it wraps as a sentence on phones. */}
          <p className="min-w-0 text-sm text-pb-text dark:text-gray-300">
            <Server size={16} className={`inline-block align-[-3px] mr-1.5 ${collectedTone}`} />
            <span className="whitespace-nowrap">Last collected:</span>{' '}
            <span className={`font-semibold ${collectedTone}`}>
              {backendCollected ? `${formatLocalTime(backendCollected)} ${getTimezoneAbbr()}` : '—'}
            </span>
            {collectedAge && <span className={`text-xs whitespace-nowrap ${collectedTone}`}> ({collectedAge.ago})</span>}
          </p>
          <button
            onClick={handleRefresh}
            disabled={loading}
            className={`${BTN_SECONDARY} ${TAP_TARGET} !px-3 !py-1.5 !text-xs`}
            title="Run a collection now"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> {loading ? 'Collecting…' : 'Collect now'}
          </button>
        </div>
        {perf && (
          <div className="mt-3 grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
            {[
              ['Total time', `${perf.total_time}s`],
              ['Node processing', `${perf.node_processing_time}s`, perf.parallel_enabled ? 'parallel' : 'sequential'],
              ['Guest processing', `${perf.guest_processing_time}s`],
              ['Workers', perf.max_workers, `${perf.node_count}\u00a0nodes · ${perf.guest_count}\u00a0guests`],
            ].map(([label, value, sub]) => (
              <div key={label}>
                <div className="text-xs text-pb-text2 dark:text-gray-400">{label}</div>
                <div className="font-semibold tabular-nums text-pb-text dark:text-white">{value}</div>
                {sub && <div className="text-xs text-pb-text3 dark:text-pb-text3-dark">{sub}</div>}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Settings */}
      <div className="space-y-4">
        <div>
          <label htmlFor="pb-cluster-size" className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">Cluster size preset</label>
          <select id="pb-cluster-size" value={form.cluster_size} onChange={(e) => (e.target.value === 'custom' ? set('cluster_size', 'custom') : applyPreset(e.target.value))} className={`${SELECT_FIELD} w-full`}>
            <option value="small">Small (&lt; 30 VMs/CTs) — 5 min interval</option>
            <option value="medium">Medium (30–100 VMs/CTs) — 15 min interval</option>
            <option value="large">Large (100+ VMs/CTs) — 30 min interval</option>
            <option value="custom">Custom</option>
          </select>
          <p className="text-xs text-pb-text2 dark:text-gray-400 mt-1">A preset fills the fields below; editing one switches to Custom.</p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">Collection interval (minutes)</label>
            <NumberField min="1" max="240" value={form.collection_interval_minutes} aria-label="Collection interval (minutes)"
              onCommit={(n) => { set('collection_interval_minutes', Math.min(240, Math.max(1, n))); set('cluster_size', 'custom'); }}
              className={INPUT_FIELD} />
            <p className="text-xs text-pb-text2 dark:text-gray-400 mt-1">How often the collector gathers full cluster metrics</p>
          </div>
          <div>
            <label className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">Max parallel workers</label>
            <NumberField min="1" max="10" value={form.max_parallel_workers} aria-label="Max parallel workers"
              onCommit={(n) => { set('max_parallel_workers', Math.min(10, Math.max(1, n))); set('cluster_size', 'custom'); }}
              className={INPUT_FIELD} disabled={!form.parallel_collection_enabled} />
            <p className="text-xs text-pb-text2 dark:text-gray-400 mt-1">Nodes processed concurrently</p>
          </div>
        </div>

        <ToggleRow label="Parallel collection" description="Process multiple nodes at once (3–5× faster)"
          checked={form.parallel_collection_enabled} onChange={(e) => set('parallel_collection_enabled', e.target.checked)} />
        <ToggleRow label="Skip history for stopped guests" description="Don't fetch load history for powered-off guests (faster collection)"
          checked={form.skip_stopped_guest_rrd} onChange={(e) => set('skip_stopped_guest_rrd', e.target.checked)} />

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {[['node_rrd_timeframe', 'Node history window'], ['guest_rrd_timeframe', 'Guest history window']].map(([key, label]) => (
            <div key={key}>
              <label htmlFor={`pb-${key}`} className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">{label}</label>
              <select id={`pb-${key}`} value={form[key]} onChange={(e) => { set(key, e.target.value); set('cluster_size', 'custom'); }} className={`${SELECT_FIELD} w-full`}>
                <option value="hour">Hour (~60 points)</option>
                <option value="day">Day (~1440 points)</option>
              </select>
            </div>
          ))}
        </div>

        {/* GPU charts: an optional source outside Proxmox, so it sits apart from the preset fields above. */}
        <div className="pt-4 border-t border-pb-border dark:border-slate-700">
          <h3 className="text-sm font-semibold text-pb-text dark:text-white">GPU charts</h3>
          <p className="text-xs text-pb-text2 dark:text-gray-400 mt-0.5 mb-3">
            Optional. Proxmox does not report GPU use, so it is read from a Prometheus server that scrapes a GPU exporter on each node. It shows on the Charts tab; scoring ignores it.{' '}
            <a href="https://github.com/Pr0zak/ProxBalance/blob/main/docs/GPU.md" target="_blank" rel="noopener noreferrer" className="text-blue-600 dark:text-blue-400 hover:underline">Setting up the exporters</a>
          </p>
          <label htmlFor="prometheus-url" className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">Prometheus URL</label>
          <div className="flex gap-2">
            <input id="prometheus-url" type="url" placeholder="http://192.168.1.50:9090" value={form.prometheus_url} spellCheck={false} autoCapitalize="off"
              aria-describedby="prometheus-url-help"
              onChange={(e) => { set('prometheus_url', e.target.value); clearPromTest(); }}
              className={INPUT_FIELD} />
            <button type="button" onClick={testPrometheus} disabled={!form.prometheus_url.trim() || promTest?.busy}
              className={`${BTN_SECONDARY} ${TAP_TARGET} shrink-0`}>
              {promTest?.busy ? 'Testing…' : 'Test'}
            </button>
          </div>
          <p id="prometheus-url-help" className="text-xs text-pb-text2 dark:text-gray-400 mt-1">
            Each exporter target needs a <code>node</code> label with the node's name. Leave empty to turn GPU charts off.
          </p>
          <div role="status" aria-live="polite" className="text-xs mt-2">
            {promTest?.error && <p className="text-red-600 dark:text-red-400">{promTest.error}</p>}
            {promTest?.gpus && promTest.gpus.length === 0 && (
              <p className="text-amber-700 dark:text-amber-300">
                Prometheus answered, but it has no GPU series with a <code>node</code> label. Check that the exporters are running and that each scrape target sets the label.
              </p>
            )}
            {promTest?.gpus && promTest.gpus.length > 0 && (
              <>
                <p className="font-medium text-green-700 dark:text-green-400">
                  Prometheus answered with {promTest.gpus.length} GPU{promTest.gpus.length === 1 ? '' : 's'}.
                </p>
                <ul className="mt-1 space-y-0.5 text-pb-text2 dark:text-gray-400">
                  {promTest.gpus.map(g => {
                    const unknown = clusterNodes && !clusterNodes.includes(g.node);
                    return (
                      <li key={g.node}>
                        <span className="font-medium text-pb-text dark:text-gray-200">{g.node}</span> {g.name || 'GPU'}
                        {typeof g.util_percent === 'number' && <span className="tabular-nums">, {g.util_percent.toFixed(1)}% busy</span>}
                        {unknown && <span className="text-amber-700 dark:text-amber-300">. No node in this cluster has this name, so it will not show</span>}
                      </li>
                    );
                  })}
                </ul>
                <p className="mt-1 text-pb-text2 dark:text-gray-400">
                  {promUnsaved ? 'Save the change, then use Collect now. ' : 'Use Collect now. '}GPU appears on the Charts tab after that collection.
                </p>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

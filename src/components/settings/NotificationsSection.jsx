import {
  Bell, CheckCircle, AlertCircle, AlertTriangle, RefreshCw, ChevronDown
} from '../Icons.jsx';
import Toggle from '../Toggle.jsx';
import NumberField from '../NumberField.jsx';
import { API_BASE } from '../../utils/constants.js';
import { INPUT_FIELD, SELECT_FIELD, ICON, BTN_PRIMARY, BTN_SECONDARY, INNER_CARD, statusBadge, TAP_TARGET, BANNER_WARN, SUB_HEADING } from '../../utils/designTokens.js';
import TextField from '../TextField.jsx';
import SecretField from '../SecretField.jsx';
import ActiveAlerts from './ActiveAlerts.jsx';
import { scrollBehavior } from '../../utils/motion.js';
const { useState, useEffect } = React;

const timeOf = (d) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

const SUMMARY_TONE = {
  ok: 'text-emerald-700 dark:text-emerald-400',
  warn: 'text-amber-700 dark:text-amber-400',
  error: 'text-red-600 dark:text-red-400',
};

const EVENT_LABELS = {
  action: 'migration', start: 'run started', complete: 'run summary', failure: 'safety check failure',
  node_status: 'node status', resource_threshold: 'resource alert', recommendations: 'suggestions',
  evacuation: 'evacuation', collector_status: 'collector', collector_failure: 'collection failing',
  attention: 'needs attention', update_available: 'update', test: 'test',
};
const eventLabel = (e) => EVENT_LABELS[e] || String(e || '').replace(/_/g, ' ');

/** "8:31 PM" today, otherwise "10 Oct 8:31 PM". */
function whenText(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  if (d.toDateString() === new Date().toDateString()) return timeOf(d);
  return `${d.getDate()} ${d.toLocaleDateString(undefined, { month: 'short' })} ${timeOf(d)}`;
}

/**
 * One channel's state. `ready` comes from the server's validate_config() on
 * the saved settings ({ ready, reason }); `result` is this channel's last test
 * in this browser; `sent` is the server's record of real deliveries
 * ({ last_sent_at, last_sent_event, last_failed_at, last_failed_event }).
 * A real successful send counts as a passed test.
 */
function ChannelStatus({ conf, ready, result, sent, dirty }) {
  if (!conf?.enabled) return null;
  if (result?.skipped || (!dirty && ready && ready.ready === false)) {
    const reason = result?.skipped ? result.reason : ready.reason;
    return (
      <span className={`${statusBadge('yellow')} max-w-full sm:max-w-md !rounded-lg`} title="ProxBalance skips a channel whose settings are incomplete, so it gets no alerts and no test messages">
        <AlertTriangle size={12} className="shrink-0" /> <span className="min-w-0 [overflow-wrap:anywhere] sm:truncate">{reason || 'Incomplete settings'} · skipped</span>
      </span>
    );
  }
  if (result?.success) return <span className={statusBadge('green')}><CheckCircle size={12} /> Test sent · {timeOf(result.at)}</span>;
  if (result) {
    return (
      <span className={`${statusBadge('red')} max-w-full sm:max-w-md !rounded-lg`} title={result.error}>
        <AlertCircle size={12} className="shrink-0" /> <span className="min-w-0 [overflow-wrap:anywhere] sm:truncate">Failed: {result.error || 'unknown error'}</span>
      </span>
    );
  }
  const okAt = sent?.last_sent_at || '';
  const failAt = sent?.last_failed_at || '';
  if (failAt && failAt > okAt) {
    return (
      <span className={statusBadge('red')} title={okAt ? `Last successful send ${whenText(okAt)}` : 'No successful send recorded'}>
        <AlertCircle size={12} className="shrink-0" /> Last send failed · {whenText(failAt)} · {eventLabel(sent.last_failed_event)}
      </span>
    );
  }
  if (okAt) {
    return (
      <span className={statusBadge('green')} title="Last message this channel delivered">
        <CheckCircle size={12} className="shrink-0" /> Last sent {whenText(okAt)} · {eventLabel(sent.last_sent_event)}
      </span>
    );
  }
  if (dirty) return <span className={statusBadge('gray')}>Save to test</span>;
  return <span className={statusBadge('gray')}>Not tested yet</span>;
}

export default function NotificationsSection({ automationConfig, saveAutomationConfig, collapsedSections, setCollapsedSections, testDisabledReason }) {
  // Which channel's settings are open. Turning a channel on opens it, so the
  // fields it needs are in front of the user instead of behind an unmarked row.
  const [openChannels, setOpenChannels] = useState({});
  const channelToggle = (id, name) => (
    <button
      type="button"
      onClick={() => setOpenChannels(o => ({ ...o, [id]: !o[id] }))}
      aria-expanded={!!openChannels[id]}
      aria-controls={`settings-notif-${id}`}
      className={`${TAP_TARGET} inline-flex items-center gap-1.5 -my-1 text-left font-medium text-pb-text dark:text-gray-300 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500`}
    >
      <ChevronDown size={14} className={`shrink-0 text-pb-text2 dark:text-gray-400 transition-transform duration-200 ${openChannels[id] ? 'rotate-180' : ''}`} />
      {name}
    </button>
  );
  const [tests, setTests] = useState({});        // channel -> { success, error, skipped, reason, at }
  const [readiness, setReadiness] = useState({}); // channel -> { ready, reason } for the saved settings
  const [testing, setTesting] = useState(null);   // channel name, 'all', or null
  const [summary, setSummary] = useState(null);   // last "test all": { text, tone, at, perChannel }
  const [delivery, setDelivery] = useState({});   // channel -> last real send/failure, from the server
  const loadDelivery = () => {
    fetch(`${API_BASE}/notifications/status`)
      .then(r => r.json())
      .then(body => { if (body?.channels) setDelivery(body.channels); })
      .catch(() => {}); // older backend: badges fall back to this browser's tests
  };
  useEffect(() => { loadDelivery(); }, []);
  const providers = automationConfig.notifications?.providers || {};
  const enabledChannels = Object.keys(providers).filter(k => providers[k]?.enabled);
  const dirty = !!testDisabledReason;

  // Ask the server which enabled channels it would skip, and why. Only when
  // there are no pending edits: the check runs against the saved settings.
  const savedKey = dirty ? null : JSON.stringify([automationConfig.notifications?.enabled, providers]);
  useEffect(() => {
    if (savedKey == null) return undefined;
    let cancelled = false;
    fetch(`${API_BASE}/notifications/providers`)
      .then(r => r.json())
      .then(body => { if (!cancelled && body?.channels) setReadiness(body.channels); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [savedKey]);

  // Test one channel, or every enabled one. Results land on each channel row.
  const runTest = async (channel) => {
    setTesting(channel || 'all');
    if (!channel) setSummary(null);
    const at = new Date();
    const fail = (error) => {
      if (channel) setTests(prev => ({ ...prev, [channel]: { success: false, error, at } }));
      else setSummary({ text: error, tone: 'error', at, perChannel: false });
    };
    try {
      const response = await fetch(`${API_BASE}/notifications/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(channel ? { provider: channel } : {}),
      });
      const result = await response.json().catch(() => ({}));
      if (!result.results) {
        fail(result.error || `The test could not be sent (HTTP ${response.status})`);
        return;
      }
      const skipped = result.skipped || {};
      setTests(prev => {
        const next = { ...prev };
        for (const [k, r] of Object.entries(result.results)) next[k] = { ...r, at };
        for (const [k, reason] of Object.entries(skipped)) next[k] = { skipped: true, reason, at };
        return next;
      });
      if (Object.keys(skipped).length) {
        setReadiness(prev => {
          const next = { ...prev };
          for (const [k, reason] of Object.entries(skipped)) next[k] = { ready: false, reason };
          return next;
        });
      }
      if (!channel) {
        const failed = Object.values(result.results).some(r => !r.success);
        setSummary({
          text: result.message || (result.success ? 'All sent' : 'Some channels need attention'),
          tone: failed ? 'error' : Object.keys(skipped).length ? 'warn' : 'ok',
          at,
          perChannel: true,
        });
      }
    } catch (err) {
      fail(`The test could not be sent: ${err.message}`);
    } finally {
      setTesting(null);
      loadDelivery();
    }
  };

  const testButton = (channel) => providers[channel]?.enabled ? (
    <button
      onClick={(e) => { e.stopPropagation(); runTest(channel); }}
      disabled={!!testing || dirty || readiness[channel]?.ready === false}
      title={testDisabledReason || (readiness[channel]?.ready === false ? readiness[channel].reason : 'Send a test message to this channel only')}
      className={`${TAP_TARGET} ${BTN_SECONDARY} !px-2.5 !py-1 !gap-1.5 text-xs`}
    >
      {testing === channel ? <RefreshCw size={12} className="animate-spin" /> : <Bell size={12} />}
      Test
    </button>
  ) : null;

  const status = (channel) => (
    <ChannelStatus conf={providers[channel]} ready={readiness[channel]} result={tests[channel]} sent={delivery[channel]} dirty={dirty} />
  );

  return (
                    <div>
                      <div className="flex items-center justify-between mb-4 flex-wrap gap-y-3">
                        <p className="text-sm font-medium text-pb-text dark:text-gray-200">Send notifications</p>
                        <Toggle className="" label="Send notifications"
                          checked={automationConfig.notifications?.enabled || false}
                          onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, enabled: e.target.checked } })} />
                      </div>

                      {automationConfig.notifications?.enabled && enabledChannels.length === 0 && (
                        <div className={`${BANNER_WARN} text-sm`} role="status">
                          <AlertTriangle size={16} className="shrink-0" />
                          {/* Phones: the link goes under the text instead of squeezing it into a column. */}
                          <div className="flex-1 min-w-0 flex flex-col items-start gap-1 sm:flex-row sm:items-center sm:gap-3">
                          <span className="sm:flex-1">No channels enabled; nothing will be sent.</span>
                          <a href="#settings-notif-channels" className="underline font-medium whitespace-nowrap"
                            onClick={(e) => { e.preventDefault(); document.getElementById('settings-notif-channels')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' }); }}>
                            Go to channels
                          </a>
                          </div>
                        </div>
                      )}

                      {automationConfig.notifications?.enabled && (
                      <div className="space-y-4 mt-4">
                        <ActiveAlerts />

                        {/* Which events: all on by default and refined later, so they fold
                            away and the channels (what makes anything send) come first. */}
                        <details className={`${INNER_CARD} !p-0 group`}>
                          <summary className="flex items-center gap-2 px-4 py-3 min-h-[44px] cursor-pointer list-none text-sm font-semibold text-pb-text dark:text-white">
                            <ChevronDown size={16} className="transition-transform duration-200 group-open:rotate-180" />
                            Which events are sent
                          </summary>
                          <div className="space-y-4 px-4 pb-4">
                        {/* Migration Events */}
                        <div className={INNER_CARD}>
                          <fieldset className="min-w-0 border-0 p-0 m-0">
                          <legend className={SUB_HEADING}>Migration events</legend>
                          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer">
                              <input type="checkbox" checked={automationConfig.notifications?.on_start !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_start: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Run started
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer">
                              <input type="checkbox" checked={automationConfig.notifications?.on_complete !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_complete: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Run completed
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer">
                              <input type="checkbox" checked={automationConfig.notifications?.on_action !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_action: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Each migration
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer">
                              <input type="checkbox" checked={automationConfig.notifications?.on_failure !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_failure: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Safety check failure
                            </label>
                          </div>
                          {/* Sub-filter: success/failure for individual migrations */}
                          {automationConfig.notifications?.on_action !== false && (
                            <div className="mt-2 ml-6 flex flex-wrap items-center gap-x-4 gap-y-1" role="group" aria-label="Each migration: which outcomes">
                              {/* Named, because the grid above wraps differently on phones and desktops. */}
                              <span className="text-xs font-medium text-pb-text dark:text-gray-300">Each migration, send:</span>
                              <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-xs text-pb-text2 dark:text-gray-400 cursor-pointer">
                                <input type="checkbox" checked={automationConfig.notifications?.on_action_success !== false}
                                  onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_action_success: e.target.checked } })}
                                  className="w-3.5 h-3.5 text-green-600 border-gray-300 rounded focus:ring-green-500" />
                                Successful migrations
                              </label>
                              <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-xs text-pb-text2 dark:text-gray-400 cursor-pointer">
                                <input type="checkbox" checked={automationConfig.notifications?.on_action_failure !== false}
                                  onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_action_failure: e.target.checked } })}
                                  className="w-3.5 h-3.5 text-red-600 border-gray-300 rounded focus:ring-red-500" />
                                Failed migrations
                              </label>
                            </div>
                          )}
                          </fieldset>
                        </div>

                        {/* Cluster Events */}
                        <div className={INNER_CARD}>
                          <fieldset className="min-w-0 border-0 p-0 m-0">
                          <legend className={SUB_HEADING}>Cluster events</legend>
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer" title="Alert when a node goes offline or comes back online">
                              <input type="checkbox" checked={automationConfig.notifications?.on_node_status !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_node_status: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Node status changes
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer" title="Alert when CPU or memory exceeds safety thresholds">
                              <input type="checkbox" checked={automationConfig.notifications?.on_resource_threshold === true}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_resource_threshold: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Node over a resource threshold
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer" title="Alert when node evacuation starts or completes">
                              <input type="checkbox" checked={automationConfig.notifications?.on_evacuation !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_evacuation: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Evacuation events
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer" title="Semi-automatic mode: once per move when it starts waiting for approval">
                              <input type="checkbox" checked={automationConfig.notifications?.on_queued !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_queued: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Waiting for approval
                            </label>
                          </div>
                          </fieldset>
                        </div>

                        {/* System Events */}
                        <div className={INNER_CARD}>
                          <fieldset className="min-w-0 border-0 p-0 m-0">
                          <legend className={SUB_HEADING}>System events</legend>
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer" title="Alert when new migration recommendations are generated">
                              <input type="checkbox" checked={automationConfig.notifications?.on_recommendations === true}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_recommendations: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              New suggestions
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer" title="Alert when data collection fails; the alert clears after a few good collections">
                              <input type="checkbox" checked={automationConfig.notifications?.on_collector_failure !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_collector_failure: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Collection fails
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer" title="A disk failed SMART, a node's own processes use its CPU, a backup failed, or a running VM can't live-migrate to any node (a failed move has its own migration notice)">
                              <input type="checkbox" checked={automationConfig.notifications?.on_attention !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_attention: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Issues needing attention
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer" title="A node's own processes use 15% or more of its CPU. Off: no notification and no Needs you item; the node panel still shows host CPU">
                              <input type="checkbox" checked={automationConfig.notifications?.on_host_load !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_host_load: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Host load
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer" title="Alert after every successful collection">
                              <input type="checkbox" checked={automationConfig.notifications?.on_collector_status === true}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_collector_status: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Each successful collection
                            </label>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-sm text-pb-text dark:text-gray-300 cursor-pointer" title="Alert when a new ProxBalance version is available">
                              <input type="checkbox" checked={automationConfig.notifications?.on_update_available !== false}
                                onChange={(e) => saveAutomationConfig({ notifications: { ...automationConfig.notifications, on_update_available: e.target.checked } })}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Update available
                            </label>
                          </div>
                          </fieldset>
                        </div>
                          </div>
                        </details>

                        <h3 id="settings-notif-channels" className={`${SUB_HEADING} pt-2 scroll-mt-20`}>Channels</h3>
                        {/* Pushover */}
                        <div className={`${INNER_CARD} !p-0 overflow-hidden`}>
                          <div className="flex items-center justify-between gap-3 p-3">
                            <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
                              {channelToggle('pushover', 'Pushover')}
                              {status('pushover')}
                            </div>
                            <div className="flex items-center gap-3 shrink-0">
                              {testButton('pushover')}
                              <Toggle className="" label="Send notifications through Pushover"
                                checked={automationConfig.notifications?.providers?.pushover?.enabled || false}
                                onChange={(e) => {
                                  const providers = { ...(automationConfig.notifications?.providers || {}) };
                                  providers.pushover = { ...(providers.pushover || {}), enabled: e.target.checked };
                                  saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  if (e.target.checked) setOpenChannels(o => ({ ...o, pushover: true }));
                                }} />
                            </div>
                          </div>
                          <div id="settings-notif-pushover" hidden={!openChannels.pushover} className="p-3 pt-0 space-y-3">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div>
                                <label className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">API token</label>
                                <SecretField type="password" label="Pushover API token" placeholder="Application API token"
                                  value={automationConfig.notifications?.providers?.pushover?.api_token}
                                  onCommit={(v) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.pushover = { ...(providers.pushover || {}), api_token: v };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={INPUT_FIELD} />
                              </div>
                              <div>
                                <label className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">User key</label>
                                <SecretField type="password" label="Pushover user key" placeholder="User or group key"
                                  value={automationConfig.notifications?.providers?.pushover?.user_key}
                                  onCommit={(v) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.pushover = { ...(providers.pushover || {}), user_key: v };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={INPUT_FIELD} />
                              </div>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div>
                                <label htmlFor="pushover-priority" className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">Priority</label>
                                <select id="pushover-priority" value={automationConfig.notifications?.providers?.pushover?.priority ?? 0}
                                  onChange={(e) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.pushover = { ...(providers.pushover || {}), priority: parseInt(e.target.value) };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={`${SELECT_FIELD} w-full`}>
                                  <option value={-1}>Low</option>
                                  <option value={0}>Normal</option>
                                  <option value={1}>High</option>
                                  <option value={2}>Emergency</option>
                                </select>
                              </div>
                              <div>
                                <label htmlFor="pushover-sound" className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">Sound</label>
                                <select id="pushover-sound" value={automationConfig.notifications?.providers?.pushover?.sound || 'pushover'}
                                  onChange={(e) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.pushover = { ...(providers.pushover || {}), sound: e.target.value };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={`${SELECT_FIELD} w-full`}>
                                  <option value="pushover">Pushover (default)</option>
                                  <option value="bike">Bike</option>
                                  <option value="bugle">Bugle</option>
                                  <option value="cashregister">Cash Register</option>
                                  <option value="classical">Classical</option>
                                  <option value="cosmic">Cosmic</option>
                                  <option value="falling">Falling</option>
                                  <option value="gamelan">Gamelan</option>
                                  <option value="incoming">Incoming</option>
                                  <option value="intermission">Intermission</option>
                                  <option value="magic">Magic</option>
                                  <option value="mechanical">Mechanical</option>
                                  <option value="pianobar">Piano Bar</option>
                                  <option value="siren">Siren</option>
                                  <option value="spacealarm">Space Alarm</option>
                                  <option value="tugboat">Tugboat</option>
                                  <option value="alien">Alien Alarm (long)</option>
                                  <option value="climb">Climb (long)</option>
                                  <option value="persistent">Persistent (long)</option>
                                  <option value="echo">Echo (long)</option>
                                  <option value="updown">Up Down (long)</option>
                                  <option value="vibrate">Vibrate Only</option>
                                  <option value="none">None (silent)</option>
                                </select>
                              </div>
                            </div>
                            <p className="text-xs text-pb-text2 dark:text-gray-400">API token and user key are on <a href="https://pushover.net" target="_blank" rel="noopener noreferrer" className="text-blue-500 hover:underline">pushover.net</a></p>
                          </div>
                        </div>

                        {/* Email (SMTP) */}
                        <div className={`${INNER_CARD} !p-0 overflow-hidden`}>
                          <div className="flex items-center justify-between gap-3 p-3">
                            <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
                              {channelToggle('email', 'Email (SMTP)')}
                              {status('email')}
                            </div>
                            <div className="flex items-center gap-3 shrink-0">
                              {testButton('email')}
                              <Toggle className="" label="Send notifications through Email (SMTP)"
                                checked={automationConfig.notifications?.providers?.email?.enabled || false}
                                onChange={(e) => {
                                  const providers = { ...(automationConfig.notifications?.providers || {}) };
                                  providers.email = { ...(providers.email || {}), enabled: e.target.checked };
                                  saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  if (e.target.checked) setOpenChannels(o => ({ ...o, email: true }));
                                }} />
                            </div>
                          </div>
                          <div id="settings-notif-email" hidden={!openChannels.email} className="p-3 pt-0 space-y-3">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div>
                                <label htmlFor="smtp-host" className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">SMTP host</label>
                                <TextField id="smtp-host" type="text" placeholder="smtp.gmail.com" spellCheck={false} autoCapitalize="off"
                                  value={automationConfig.notifications?.providers?.email?.smtp_host || ''}
                                  onCommit={(v) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.email = { ...(providers.email || {}), smtp_host: v };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={INPUT_FIELD} />
                              </div>
                              <div>
                                <label htmlFor="smtp-port" className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">SMTP port</label>
                                <NumberField id="smtp-port" min="1" max="65535"
                                  value={automationConfig.notifications?.providers?.email?.smtp_port || 587}
                                  onCommit={(val) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.email = { ...(providers.email || {}), smtp_port: val };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={INPUT_FIELD} />
                              </div>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div>
                                <label htmlFor="smtp-username" className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">Username</label>
                                <TextField id="smtp-username" type="text" placeholder="user@example.com" spellCheck={false} autoCapitalize="off"
                                  value={automationConfig.notifications?.providers?.email?.smtp_username || ''}
                                  onCommit={(v) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.email = { ...(providers.email || {}), smtp_username: v };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={INPUT_FIELD} />
                              </div>
                              <div>
                                <label className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">Password</label>
                                <SecretField type="password" label="SMTP password" placeholder="App password"
                                  value={automationConfig.notifications?.providers?.email?.smtp_password}
                                  onCommit={(v) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.email = { ...(providers.email || {}), smtp_password: v };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={INPUT_FIELD} />
                              </div>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div>
                                <label htmlFor="smtp-from" className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">From address</label>
                                <TextField id="smtp-from" type="email" placeholder="proxbalance@example.com" spellCheck={false} autoCapitalize="off"
                                  value={automationConfig.notifications?.providers?.email?.from_address || ''}
                                  onCommit={(v) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.email = { ...(providers.email || {}), from_address: v };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={INPUT_FIELD} />
                              </div>
                              <div>
                                <label htmlFor="smtp-to" className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">To addresses</label>
                                <TextField id="smtp-to" type="text" inputMode="email" placeholder="admin@example.com, ops@example.com" spellCheck={false} autoCapitalize="off"
                                  value={Array.isArray(automationConfig.notifications?.providers?.email?.to_addresses) ? automationConfig.notifications.providers.email.to_addresses.join(', ') : (automationConfig.notifications?.providers?.email?.to_addresses || '')}
                                  onCommit={(v) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.email = { ...(providers.email || {}), to_addresses: v.split(',').map(a => a.trim()).filter(a => a) };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={INPUT_FIELD} />
                              </div>
                            </div>
                            <label className="flex items-center gap-2 min-h-[44px] sm:min-h-0 text-xs text-pb-text dark:text-gray-300 cursor-pointer">
                              <input type="checkbox" checked={automationConfig.notifications?.providers?.email?.smtp_tls !== false}
                                onChange={(e) => {
                                  const providers = { ...(automationConfig.notifications?.providers || {}) };
                                  providers.email = { ...(providers.email || {}), smtp_tls: e.target.checked };
                                  saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                }}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500" />
                              Use STARTTLS
                            </label>
                          </div>
                        </div>

                        {/* Telegram */}
                        <div className={`${INNER_CARD} !p-0 overflow-hidden`}>
                          <div className="flex items-center justify-between gap-3 p-3">
                            <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
                              {channelToggle('telegram', 'Telegram')}
                              {status('telegram')}
                            </div>
                            <div className="flex items-center gap-3 shrink-0">
                              {testButton('telegram')}
                              <Toggle className="" label="Send notifications through Telegram"
                                checked={automationConfig.notifications?.providers?.telegram?.enabled || false}
                                onChange={(e) => {
                                  const providers = { ...(automationConfig.notifications?.providers || {}) };
                                  providers.telegram = { ...(providers.telegram || {}), enabled: e.target.checked };
                                  saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  if (e.target.checked) setOpenChannels(o => ({ ...o, telegram: true }));
                                }} />
                            </div>
                          </div>
                          <div id="settings-notif-telegram" hidden={!openChannels.telegram} className="p-3 pt-0 space-y-3">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div>
                                <label className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">Bot token</label>
                                <SecretField type="password" label="Telegram bot token" placeholder="123456:ABC-DEF…"
                                  value={automationConfig.notifications?.providers?.telegram?.bot_token}
                                  onCommit={(v) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.telegram = { ...(providers.telegram || {}), bot_token: v };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={INPUT_FIELD} />
                              </div>
                              <div>
                                <label htmlFor="telegram-chat-id" className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">Chat ID</label>
                                <TextField id="telegram-chat-id" type="text" placeholder="-1001234567890" spellCheck={false} autoCapitalize="off"
                                  value={automationConfig.notifications?.providers?.telegram?.chat_id || ''}
                                  onCommit={(v) => {
                                    const providers = { ...(automationConfig.notifications?.providers || {}) };
                                    providers.telegram = { ...(providers.telegram || {}), chat_id: v };
                                    saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  }}
                                  className={INPUT_FIELD} />
                              </div>
                            </div>
                            <p className="text-xs text-pb-text2 dark:text-gray-400">Create a bot with <span className="font-mono">@BotFather</span> on Telegram and add it to the group or channel</p>
                          </div>
                        </div>

                        {/* Discord */}
                        <div className={`${INNER_CARD} !p-0 overflow-hidden`}>
                          <div className="flex items-center justify-between gap-3 p-3">
                            <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
                              {channelToggle('discord', 'Discord')}
                              {status('discord')}
                            </div>
                            <div className="flex items-center gap-3 shrink-0">
                              {testButton('discord')}
                              <Toggle className="" label="Send notifications through Discord"
                                checked={automationConfig.notifications?.providers?.discord?.enabled || false}
                                onChange={(e) => {
                                  const providers = { ...(automationConfig.notifications?.providers || {}) };
                                  providers.discord = { ...(providers.discord || {}), enabled: e.target.checked };
                                  saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  if (e.target.checked) setOpenChannels(o => ({ ...o, discord: true }));
                                }} />
                            </div>
                          </div>
                          <div id="settings-notif-discord" hidden={!openChannels.discord} className="p-3 pt-0 space-y-3">
                            <div>
                              <label className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">Webhook URL</label>
                              <SecretField type="url" label="Discord webhook URL" placeholder="https://discord.com/api/webhooks/..."
                                value={automationConfig.notifications?.providers?.discord?.webhook_url}
                                onCommit={(v) => {
                                  const providers = { ...(automationConfig.notifications?.providers || {}) };
                                  providers.discord = { ...(providers.discord || {}), webhook_url: v };
                                  saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                }}
                                className={INPUT_FIELD} />
                            </div>
                            <p className="text-xs text-pb-text2 dark:text-gray-400">Server Settings &gt; Integrations &gt; Webhooks &gt; New Webhook</p>
                          </div>
                        </div>

                        {/* Slack */}
                        <div className={`${INNER_CARD} !p-0 overflow-hidden`}>
                          <div className="flex items-center justify-between gap-3 p-3">
                            <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
                              {channelToggle('slack', 'Slack')}
                              {status('slack')}
                            </div>
                            <div className="flex items-center gap-3 shrink-0">
                              {testButton('slack')}
                              <Toggle className="" label="Send notifications through Slack"
                                checked={automationConfig.notifications?.providers?.slack?.enabled || false}
                                onChange={(e) => {
                                  const providers = { ...(automationConfig.notifications?.providers || {}) };
                                  providers.slack = { ...(providers.slack || {}), enabled: e.target.checked };
                                  saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  if (e.target.checked) setOpenChannels(o => ({ ...o, slack: true }));
                                }} />
                            </div>
                          </div>
                          <div id="settings-notif-slack" hidden={!openChannels.slack} className="p-3 pt-0 space-y-3">
                            <div>
                              <label className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">Webhook URL</label>
                              <SecretField type="url" label="Slack webhook URL" placeholder="https://hooks.slack.com/services/T.../B.../..."
                                value={automationConfig.notifications?.providers?.slack?.webhook_url}
                                onCommit={(v) => {
                                  const providers = { ...(automationConfig.notifications?.providers || {}) };
                                  providers.slack = { ...(providers.slack || {}), webhook_url: v };
                                  saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                }}
                                className={INPUT_FIELD} />
                            </div>
                            <p className="text-xs text-pb-text2 dark:text-gray-400">Create an Incoming Webhook in the Slack workspace settings</p>
                          </div>
                        </div>

                        {/* Generic Webhook */}
                        <div className={`${INNER_CARD} !p-0 overflow-hidden`}>
                          <div className="flex items-center justify-between gap-3 p-3">
                            <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
                              {channelToggle('webhook', 'Generic webhook')}
                              {status('webhook')}
                            </div>
                            <div className="flex items-center gap-3 shrink-0">
                              {testButton('webhook')}
                              <Toggle className="" label="Send notifications through Generic webhook"
                                checked={automationConfig.notifications?.providers?.webhook?.enabled || false}
                                onChange={(e) => {
                                  const providers = { ...(automationConfig.notifications?.providers || {}) };
                                  providers.webhook = { ...(providers.webhook || {}), enabled: e.target.checked };
                                  saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                  if (e.target.checked) setOpenChannels(o => ({ ...o, webhook: true }));
                                }} />
                            </div>
                          </div>
                          <div id="settings-notif-webhook" hidden={!openChannels.webhook} className="p-3 pt-0 space-y-3">
                            <div>
                              <label className="block text-xs font-medium text-pb-text dark:text-gray-300 mb-1">Webhook URL</label>
                              <SecretField type="url" label="Webhook URL" placeholder="https://your-server.com/webhook"
                                value={automationConfig.notifications?.providers?.webhook?.url}
                                onCommit={(v) => {
                                  const providers = { ...(automationConfig.notifications?.providers || {}) };
                                  providers.webhook = { ...(providers.webhook || {}), url: v };
                                  saveAutomationConfig({ notifications: { ...automationConfig.notifications, providers } });
                                }}
                                className={INPUT_FIELD} />
                            </div>
                            <p className="text-xs text-pb-text2 dark:text-gray-400">Sends a JSON POST with title, message, priority, and timestamp</p>
                          </div>
                        </div>

                        {/* Test all enabled channels */}
                        <div className="pt-2 flex items-center gap-3 flex-wrap">
                          <button
                            onClick={() => runTest(null)}
                            disabled={!!testing || dirty || enabledChannels.length === 0}
                            title={testDisabledReason || (enabledChannels.length === 0 ? 'Enable a channel first' : '')}
                            className={BTN_PRIMARY}
                          >
                            {testing === 'all' ? <RefreshCw size={14} className="animate-spin" /> : <Bell size={14} />}
                            Test all enabled channels
                          </button>
                          {summary && (
                            <span className={`text-sm flex items-center gap-1.5 ${SUMMARY_TONE[summary.tone]}`} role="status">
                              {summary.tone === 'ok' ? <CheckCircle size={14} className="shrink-0" /> : summary.tone === 'warn' ? <AlertTriangle size={14} className="shrink-0" /> : <AlertCircle size={14} className="shrink-0" />}
                              <span>
                                <span className="font-medium">{summary.text}</span>
                                <span className="text-pb-text2 dark:text-gray-400"> · {timeOf(summary.at)}{summary.perChannel ? ' · details on each channel' : ''}</span>
                              </span>
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-pb-text2 dark:text-gray-400 -mt-2">
                          {testDisabledReason || (enabledChannels.length === 0 ? 'Turn a channel on to test it.' : 'Tests use the saved settings.')}
                        </p>
                      </div>
                      )}
                    </div>
  );
}

import { X, Check, XCircle, AlertTriangle, MoveRight, RefreshCw } from '../Icons.jsx';
import {
  MODAL_OVERLAY, MODAL_CONTAINER, INNER_CARD, SELECT_FIELD, PROGRESS_BAR_BG,
  BTN_PRIMARY, BTN_SECONDARY, BTN_DANGER, TAP_TARGET, metricColor, metricTextColor, guestTypeBadge, CLOSE_BTN } from '../../utils/designTokens.js';
import { haPlacementChecks } from './clusterMapHelpers.js';
import { failedDiskShort } from '../../utils/diskHealth.js';
import MoreInfo from '../MoreInfo.jsx';
import { notify } from '../Toast.jsx';

// Load past this on a target after the plan runs is flagged red.
const TIGHT_PCT = 85;

// Storage IDs a guest needs that the target node does not have active, from the
// collector's per-node storage list. Empty when unknown (no storage data), so we
// only warn when we are sure. The executor fails such a guest rather than
// sending it somewhere else.
function missingStorage(item, target, data) {
  const vols = item.storage_volumes || [];
  const node = data && data.nodes && data.nodes[target];
  if (!vols.length || !node || !Array.isArray(node.storage) || node.storage.length === 0) return [];
  const have = new Set(node.storage.filter(s => s.active !== false).map(s => s.storage));
  return vols.filter(v => !have.has(v));
}

// Why a guest can't go to a target (keep-apart tags, live-migration limits,
// snapshots on local storage), as worked out for the plan. Null when it can.
const blockedReason = (item, target) => (item.blocked_targets || {})[target] || null;

const { useState, useEffect } = React;

// Project each target node's load after the plan runs, from the live cluster data
// and the operator's current per-guest target/action choices. A value the data
// does not give stays null (shown as "—"), and so does any projection built on it.
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
function projectLanding(plan, targets, actionFor, targetFor, data) {
  const nodes = (data && data.nodes) || {};
  const guests = (data && data.guests) || {};
  const out = {};
  targets.forEach(t => {
    const n = nodes[t] || {};
    const totalGb = num(n.total_mem_gb);
    const memNow = num(n.mem_percent);
    const cpuNow = num(n.cpu_percent);
    const cores = num(n.cpu_cores);
    out[t] = {
      node: t, count: 0, allocGb: 0, restarts: 0,
      memNow, memAfter: memNow, cpuNow, cpuAfter: cpuNow,
      _usedGb: totalGb > 0 && memNow != null ? totalGb * memNow / 100 : null,
      _totalGb: totalGb, _cores: cores > 0 ? cores : null,
    };
  });
  plan.forEach(item => {
    if (item.skipped || actionFor(item) !== 'migrate') return;
    const t = out[targetFor(item)];
    if (!t) return;
    const g = guests[String(item.vmid)] || {};
    t.count += 1;
    const alloc = num(g.mem_max_gb);
    t.allocGb = t.allocGb != null && alloc != null ? t.allocGb + alloc : null;
    if (item.will_restart) t.restarts += 1;
    if (item.status === 'running') {
      const used = num(g.mem_used_gb);
      t._usedGb = t._usedGb != null && used != null ? t._usedGb + used : null;
      const gCpu = num(g.cpu_current);
      const gCores = num(g.cpu_cores);
      t.cpuAfter = t.cpuAfter != null && t._cores && gCpu != null && gCores != null
        ? t.cpuAfter + (gCpu / 100) * gCores / t._cores * 100
        : null;
    }
  });
  Object.values(out).forEach(t => {
    t.memAfter = t._usedGb != null && t._totalGb > 0 ? (t._usedGb / t._totalGb) * 100 : null;
  });
  return Object.values(out);
}

const pct = (v) => (v == null ? '—' : `${v.toFixed(0)}%`);

function LandingCard({ t }) {
  const tight = t.memAfter > TIGHT_PCT || t.cpuAfter > TIGHT_PCT;
  return (
    <div className={`${INNER_CARD} !p-3 ${tight ? '!border-red-400 dark:!border-red-500/60' : ''}`}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-semibold text-sm text-pb-text dark:text-white">{t.node}</span>
        <span className="text-[11px] text-pb-text2 dark:text-gray-400 tabular-nums">
          {t.count === 0 ? 'nothing lands here' : `+${t.count} guest${t.count !== 1 ? 's' : ''}${t.allocGb != null ? ` · +${t.allocGb.toFixed(0)} GB alloc` : ''}`}
        </span>
      </div>
      {[['RAM', t.memNow, t.memAfter], ['CPU', t.cpuNow, t.cpuAfter]].map(([label, now, after]) => (
        <div key={label} className="mt-2">
          <div className="flex items-center justify-between text-[11px] tabular-nums mb-0.5">
            <span className="text-pb-text2 dark:text-gray-400">{label}</span>
            <span className="text-pb-text2 dark:text-gray-400">
              {pct(now)} → <span className={`font-semibold ${after == null ? '' : after > TIGHT_PCT ? 'text-red-600 dark:text-red-400' : metricTextColor(after)}`}>{pct(after)}</span>
            </span>
          </div>
          <div className={`${PROGRESS_BAR_BG} flex`}>
            {now != null && <div className="h-full bg-slate-400 dark:bg-slate-500" style={{ width: `${Math.min(100, now)}%` }} />}
            {now != null && after != null && <div className={`h-full ${after > TIGHT_PCT ? 'bg-red-500' : metricColor(after)}`} style={{ width: `${Math.max(0, Math.min(100, after) - Math.min(100, now))}%` }} />}
          </div>
        </div>
      ))}
      {tight && <div className="mt-1.5 text-[11px] font-medium text-red-600 dark:text-red-400">Over {TIGHT_PCT}% after move</div>}
    </div>
  );
}

export default function EvacuationModals({
  evacuationPlan, setEvacuationPlan,
  planNode, setPlanNode,
  guestTargets, setGuestTargets,
  guestActions, setGuestActions,
  showConfirmModal, setShowConfirmModal,
  setEvacuatingNodes, setEvacuationSession,
  maintenanceNodes,
  fetchGuestLocations,
  setError,
  data,
  API_BASE
}) {
  // Plan-stage toggle. By default stopped guests are ignored — no point streaming
  // cold disks during a routine load-rebalance. Enable to fold them in, e.g. when
  // evacuating a node for maintenance/upgrade where the disks must move off before
  // a reboot.
  const [includeStopped, setIncludeStopped] = useState(false);
  // The evacuation request is in flight; the confirmation stays open meanwhile.
  const [startingEvac, setStartingEvac] = useState(false);

  // Reset per plan so choices for one node don't silently carry to the next. Keyed on
  // source_node, so it fires both when a new plan opens and when the modal closes
  // (source_node → null) — covering the X/overlay close paths that miss guestActions.
  useEffect(() => {
    setIncludeStopped(false);
    setGuestActions({});
  }, [evacuationPlan && evacuationPlan.source_node]);

  const defaultActionFor = (item) =>
    (item.status === 'stopped' && !includeStopped) ? 'ignore' : 'migrate';

  const stoppedCount = evacuationPlan
    ? evacuationPlan.plan.filter(p => !p.skipped && p.status === 'stopped').length
    : 0;

  const actionFor = (item) => guestActions[item.vmid] || defaultActionFor(item);
  const targetFor = (item) => guestTargets[item.vmid] || item.target;
  const landing = evacuationPlan
    ? projectLanding(evacuationPlan.plan, evacuationPlan.available_targets || [], actionFor, targetFor, data)
    : [];
  const movingItems = evacuationPlan ? evacuationPlan.plan.filter(p => !p.skipped && actionFor(p) === 'migrate') : [];
  const restartCount = movingItems.filter(p => p.will_restart).length;
  const ignoredCount = evacuationPlan ? evacuationPlan.plan.filter(p => !p.skipped && actionFor(p) === 'ignore').length : 0;
  const powerOffCount = evacuationPlan ? evacuationPlan.plan.filter(p => !p.skipped && actionFor(p) === 'poweroff').length : 0;
  const bulkTarget = (() => {
    const ts = new Set(movingItems.map(targetFor));
    const overridden = movingItems.some(p => guestTargets[p.vmid]);
    return !overridden ? '' : ts.size === 1 ? [...ts][0] : '__mixed';
  })();
  const storageProblems = movingItems
    .map(item => ({ item, target: targetFor(item), missing: missingStorage(item, targetFor(item), data) }))
    .filter(p => p.missing.length > 0);
  const tightTargets = landing.filter(t => t.count > 0 && (t.memAfter > TIGHT_PCT || t.cpuAfter > TIGHT_PCT));
  const closePlan = () => {
    setEvacuationPlan(null);
    setPlanNode(null);
    setGuestActions({});
    setGuestTargets({});
  };
  const setAllTargets = (target) => {
    if (!target) { setGuestTargets({}); return; }
    const next = {};
    evacuationPlan.plan.forEach(item => { if (!item.skipped) next[item.vmid] = target; });
    setGuestTargets(next);
  };

  // Target and action controls, shared by the table (sm and up) and the
  // phone list below it.
  const targetCell = (item) => (item.skipped ? (
      <span className="text-yellow-700 dark:text-yellow-400 text-xs italic">{item.skip_reason}</span>
    ) : (
      <>
        <select
          value={targetFor(item)}
          onChange={(e) => setGuestTargets({...guestTargets, [item.vmid]: e.target.value})}
          className={`${SELECT_FIELD} !py-1 !text-sm font-medium`}
          aria-label={`Target node for ${item.name || item.vmid}`}
        >
          {evacuationPlan.available_targets.map(target => (
            <option key={target} value={target}>
              {target}{missingStorage(item, target, data).length ? ' (no storage)' : ''}
              {blockedReason(item, target) ? ' (not possible)' : ''}
              {haPlacementChecks(data?.guests?.[String(item.vmid)], target).some(c => c.level === 'block') ? ' (HA rule)' : ''}
              {failedDiskShort(data?.nodes, target) ? ' (failed disk)' : ''}
            </option>
          ))}
        </select>
        {actionFor(item) === 'migrate' && haPlacementChecks(data?.guests?.[String(item.vmid)], targetFor(item)).map((c, i) => (
          <div
            key={i}
            className={`mt-1 text-[11px] ${c.level === 'block' ? 'text-red-600 dark:text-red-400' : 'text-amber-700 dark:text-amber-300'}`}
          >
            {c.text}
          </div>
        ))}
        {actionFor(item) === 'migrate' && blockedReason(item, targetFor(item)) && (
          <div className="mt-1 text-[11px] text-red-600 dark:text-red-400">{blockedReason(item, targetFor(item))}</div>
        )}
        {actionFor(item) === 'migrate' && failedDiskShort(data?.nodes, targetFor(item)) && (
          <div className="mt-1 text-[11px] text-red-600 dark:text-red-400">{targetFor(item)}: {failedDiskShort(data.nodes, targetFor(item))}</div>
        )}
        {actionFor(item) === 'migrate' && missingStorage(item, targetFor(item), data).length > 0 && (
          <div className="mt-1 text-[11px] text-red-600 dark:text-red-400">
            missing {missingStorage(item, targetFor(item), data).join(', ')}
          </div>
        )}
      </>
    ));
  const actionSelect = (item) => (
    <select
      value={guestActions[item.vmid] || defaultActionFor(item)}
      onChange={(e) => setGuestActions({...guestActions, [item.vmid]: e.target.value})}
      className={`${SELECT_FIELD} !py-1 !text-sm w-full sm:w-auto`}
      aria-label={`Action for ${item.name || item.vmid}`}
    >
      <option value="migrate">Migrate</option>
      <option value="ignore">Ignore</option>
      <option value="poweroff">Stop (hard power-off)</option>
    </select>
  );

  return (
    <>
      {/* Global Evacuation Plan Modal */}
      {evacuationPlan && planNode && (
        <div className={MODAL_OVERLAY} onClick={closePlan}>
          <div role="dialog" aria-modal="true" className={MODAL_CONTAINER.replace('max-w-md', 'max-w-4xl').replace('overflow-y-auto', 'overflow-hidden')} onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between p-4 sm:p-6 border-b border-pb-border dark:border-slate-700">
              <h3 className="text-lg sm:text-xl font-bold text-pb-text dark:text-white">
                Evacuation plan for {evacuationPlan.source_node}
              </h3>
              <button
                onClick={closePlan}
                className={CLOSE_BTN}
                aria-label="Close"
              >
                <X size={24} />
              </button>
            </div>

            <div className="p-4 sm:p-6 overflow-y-auto max-h-[calc(90vh-200px)]">
              {/* Where it lands: projected load per target, live with the choices below */}
              <div className="mb-4">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <div className="text-sm text-pb-text dark:text-gray-200">
                    <span className="font-semibold">{movingItems.length}</span> to migrate
                    {ignoredCount > 0 && <> · <span className="font-semibold">{ignoredCount}</span> left in place</>}
                    {powerOffCount > 0 && <> · <span className="font-semibold text-red-600 dark:text-red-400">{powerOffCount}</span> stopped hard</>}
                    {evacuationPlan.will_skip > 0 && <> · <MoreInfo
                      as="span"
                      label="Why some guests can't move"
                      detail={'Shown in yellow below with each guest\'s reason.'}
                    ><span className="font-semibold text-yellow-700 dark:text-yellow-400">{evacuationPlan.will_skip}</span> can't move</MoreInfo></>}
                    {restartCount > 0 && <> · <span className="font-semibold text-orange-700 dark:text-orange-400">{restartCount}</span> will restart</>}
                  </div>
                  <label className="flex items-center gap-2 text-xs text-pb-text2 dark:text-gray-400">
                    Send all to
                    <select value={bulkTarget} onChange={(e) => setAllTargets(e.target.value)} className={`${SELECT_FIELD} !py-1 !text-xs`}>
                      <option value="">Auto (spread)</option>
                      {bulkTarget === '__mixed' && <option value="__mixed" disabled>Mixed</option>}
                      {evacuationPlan.available_targets.map(t => <option key={t} value={t}>{t}{failedDiskShort(data?.nodes, t) ? ' (failed disk)' : ''}</option>)}
                    </select>
                  </label>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {landing.map(t => <LandingCard key={t.node} t={t} />)}
                </div>
                {(storageProblems.length > 0 || tightTargets.length > 0) && (
                  <ul className="mt-2 space-y-0.5 text-xs text-red-600 dark:text-red-400">
                    {storageProblems.length > 0 && (
                      <li className="flex items-start gap-1.5">
                        <AlertTriangle size={13} className="shrink-0 mt-px" />
                        <span>
                          {storageProblems.map(p => `${p.item.vmid} → ${p.target}`).join(', ')}: the target lacks the guest's storage; these moves fail
                        </span>
                      </li>
                    )}
                    {tightTargets.length > 0 && (
                      <li className="flex items-start gap-1.5">
                        <AlertTriangle size={13} className="shrink-0 mt-px" />
                        <span>{tightTargets.map(t => t.node).join(', ')} would be over {TIGHT_PCT}% after the move.</span>
                      </li>
                    )}
                  </ul>
                )}
              </div>

              {stoppedCount > 0 && (
                <div className="mb-4 p-3 bg-pb-surface2 dark:bg-slate-700/40 border border-pb-border dark:border-slate-700 rounded">
                  <MoreInfo
                    className="text-sm font-medium text-pb-text dark:text-gray-200"
                    label="About stopped guests"
                    detail="Off by default: stopped guests stay on the node so their disks aren't copied. Turn it on for maintenance or upgrades, when the disks must leave the node."
                  >
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeStopped}
                      onChange={(e) => setIncludeStopped(e.target.checked)}
                      className="w-4 h-4"
                    />
                    Include {stoppedCount} stopped guest{stoppedCount !== 1 ? 's' : ''}
                  </label>
                  </MoreInfo>
                </div>
              )}

              {/* Phone: one card per guest instead of an 8-column table */}
              <ul className="sm:hidden divide-y divide-pb-border dark:divide-slate-700 border-y border-pb-border dark:border-slate-700">
                {evacuationPlan.plan.map((item) => (
                  <li key={item.vmid} className={`py-3 space-y-2 ${item.skipped ? 'bg-yellow-50 dark:bg-yellow-900/10 px-2' : ''}`}>
                    <div className="flex items-baseline gap-2 text-sm min-w-0">
                      <span className={`px-1.5 py-0.5 text-[11px] rounded shrink-0 ${guestTypeBadge(item.type === 'qemu')}`}>
                        {item.type === 'qemu' ? 'VM' : 'CT'}
                      </span>
                      <span className="font-mono text-xs text-pb-text2 dark:text-gray-400 shrink-0">{item.vmid}</span>
                      <span className="font-medium text-pb-text dark:text-white truncate">{item.name}</span>
                      <span className="ml-auto text-[11px] text-pb-text2 dark:text-gray-400 shrink-0">
                        {item.status !== 'running' && item.status}
                        {!item.skipped && item.will_restart && <span className="text-orange-700 dark:text-orange-400">restarts</span>}
                      </span>
                    </div>
                    {item.storage_volumes && item.storage_volumes.length > 0 && (
                      <div className={`text-[11px] ${!item.storage_compatible ? 'text-red-600 dark:text-red-400 font-semibold' : 'text-pb-text2 dark:text-gray-400'}`}>
                        {item.storage_volumes.join(', ')}
                      </div>
                    )}
                    {item.skipped ? targetCell(item) : (
                      <div className="grid grid-cols-2 gap-2">
                        <div className="min-w-0 [&_select]:w-full">{targetCell(item)}</div>
                        {actionSelect(item)}
                      </div>
                    )}
                  </li>
                ))}
              </ul>

              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-pb-surface2 dark:bg-slate-700">
                    <tr>
                      <th className="px-4 py-3 text-left text-xs font-medium text-pb-text dark:text-gray-300 uppercase">VM/CT</th>
                      <th className="px-4 py-3 text-left text-xs font-medium text-pb-text dark:text-gray-300 uppercase">Name</th>
                      <th className="px-4 py-3 text-left text-xs font-medium text-pb-text dark:text-gray-300 uppercase">Type</th>
                      <th className="px-4 py-3 text-left text-xs font-medium text-pb-text dark:text-gray-300 uppercase">Storage</th>
                      <th className="px-4 py-3 text-left text-xs font-medium text-pb-text dark:text-gray-300 uppercase">Status</th>
                      <th className="px-4 py-3 text-left text-xs font-medium text-pb-text dark:text-gray-300 uppercase">Target</th>
                      <th className="px-4 py-3 text-left text-xs font-medium text-pb-text dark:text-gray-300 uppercase">Restarts</th>
                      <th className="px-4 py-3 text-left text-xs font-medium text-pb-text dark:text-gray-300 uppercase">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-gray-700">
                    {evacuationPlan.plan.map((item) => (
                      <tr key={item.vmid} className={item.skipped ? 'bg-yellow-50 dark:bg-yellow-900/10' : ''}>
                        <td className="px-4 py-3 font-medium text-pb-text dark:text-white">{item.vmid}</td>
                        <td className="px-4 py-3 text-pb-text dark:text-gray-300">{item.name}</td>
                        <td className="px-4 py-3">
                          <span className={`px-2 py-1 text-xs rounded ${
                            item.type === 'qemu' ? guestTypeBadge(true) :
                            item.type === 'lxc' ? guestTypeBadge(false) :
                            'bg-pb-surface2 dark:bg-gray-700 text-pb-text dark:text-gray-300'
                          }`}>
                            {item.type === 'qemu' ? 'VM' : item.type === 'lxc' ? 'CT' : 'Unknown'}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          {item.storage_volumes && item.storage_volumes.length > 0 ? (
                            <span className={`text-xs ${!item.storage_compatible ? 'text-red-600 dark:text-red-400 font-semibold' : 'text-pb-text2 dark:text-gray-400'}`}>
                              {item.storage_volumes.join(', ')}
                            </span>
                          ) : (
                            <span className="text-xs text-pb-text2 dark:text-pb-text3-dark italic">none</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <span className={`px-2 py-1 text-xs rounded ${
                            item.status === 'running' ? 'bg-green-50 dark:bg-green-900/30 text-green-700 dark:text-green-300' :
                            item.status === 'stopped' ? 'bg-pb-surface2 dark:bg-gray-700 text-pb-text dark:text-gray-300' :
                            'bg-orange-50 dark:bg-orange-900/30 text-orange-700 dark:text-orange-300'
                          }`}>
                            {item.status}
                          </span>
                        </td>
                        <td className="px-4 py-3">{targetCell(item)}</td>
                        <td className="px-4 py-3">
                          {!item.skipped && (
                            item.will_restart ? (
                              <span className="text-orange-700 dark:text-orange-400 font-medium">Yes</span>
                            ) : (
                              <span className="text-green-700 dark:text-green-400">No</span>
                            )
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {item.skipped ? (
                            <span className="text-xs text-pb-text2 dark:text-pb-text3-dark italic">N/A</span>
                          ) : actionSelect(item)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Stopped guests and the target list are said above (checkbox,
                  landing cards); only the how-it-runs facts remain here. */}
              <MoreInfo
                className="mt-4 text-xs text-pb-text2 dark:text-gray-400"
                label="How the evacuation runs"
                detail="Running VMs live-migrate. Running containers restart on the target. Guests move one at a time."
              >
                One at a time · VMs live · containers restart
              </MoreInfo>
            </div>

            <div className="flex items-center justify-end gap-3 p-4 sm:p-6 border-t border-pb-border dark:border-slate-700">
              <button onClick={closePlan} className={`${BTN_SECONDARY} flex-1 sm:flex-none justify-center`}>
                <X size={16} /> Cancel
              </button>
              <button
                onClick={() => setShowConfirmModal(true)}
                disabled={movingItems.length === 0 && !evacuationPlan.plan.some(p => !p.skipped && actionFor(p) === 'poweroff')}
                className={`${BTN_PRIMARY} flex-1 sm:flex-none justify-center whitespace-nowrap`}
              >
                <Check size={16} /> Review & confirm
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Global Confirmation Modal: exactly what will be sent, grouped by target */}
      {showConfirmModal && evacuationPlan && planNode && (() => {
        const toMigrate = [];
        const toIgnore = [];
        const toPowerOff = [];
        evacuationPlan.plan.forEach(item => {
          if (item.skipped) return;
          const action = actionFor(item);
          if (action === 'migrate') toMigrate.push(item);
          else if (action === 'ignore') toIgnore.push(item);
          else if (action === 'poweroff') toPowerOff.push(item);
        });
        const byTarget = {};
        toMigrate.forEach(item => { (byTarget[targetFor(item)] = byTarget[targetFor(item)] || []).push(item); });
        // Moves known to fail: the target lacks the guest's storage, or a
        // Proxmox HA rule forbids the target. Start waits until they change.
        const haBlock = (item) => haPlacementChecks(data?.guests?.[String(item.vmid)], targetFor(item)).some(c => c.level === 'block');
        const failing = toMigrate.filter(item => missingStorage(item, targetFor(item), data).length > 0 || haBlock(item) || blockedReason(item, targetFor(item)));
        const landingFor = Object.fromEntries(landing.map(t => [t.node, t]));

        const startEvacuation = async () => {
          setStartingEvac(true);
          setEvacuatingNodes(prev => new Set([...prev, planNode]));

          // Send every choice explicitly. The backend's fallback for an unlisted
          // guest is 'migrate' to an auto-picked node, which would move stopped
          // guests we mean to ignore and could land guests somewhere other than
          // the target shown here.
          const finalActions = {};
          const finalTargets = {};
          evacuationPlan.plan.forEach(item => {
            if (item.skipped) return;
            finalActions[item.vmid] = actionFor(item);
            if (finalActions[item.vmid] === 'migrate' && targetFor(item)) finalTargets[item.vmid] = targetFor(item);
          });

          try {
            const response = await fetch(`${API_BASE}/nodes/evacuate`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                node: planNode,
                maintenance_nodes: Array.from(maintenanceNodes),
                confirm: true,
                guest_actions: finalActions,
                guest_targets: finalTargets
              })
            });
            const result = await response.json();
            if (result.success) {
              setShowConfirmModal(false);
              closePlan();
              if (result.session_id) setEvacuationSession({ id: result.session_id, node: planNode });
              notify({ tone: 'success', message: `Evacuation of ${planNode} started: ${toMigrate.length} move${toMigrate.length === 1 ? '' : 's'}, one at a time${toPowerOff.length ? `, ${toPowerOff.length} stopped` : ''}.` });
              fetchGuestLocations(); // evacuation tracking provides visual feedback
            } else {
              throw new Error(result.error || 'Failed to start evacuation');
            }
          } catch (error) {
            console.error('Evacuation error:', error);
            setError(`Evacuation of ${planNode} did not start: ${error.message}`);
          } finally {
            setStartingEvac(false);
            setEvacuatingNodes(prev => {
              const next = new Set(prev);
              next.delete(planNode);
              return next;
            });
          }
        };

        return (
          <div className={MODAL_OVERLAY} onClick={() => { if (!startingEvac) setShowConfirmModal(false); }}>
            <div role="dialog" aria-modal="true" aria-label="Confirm evacuation" className={`${MODAL_CONTAINER.replace('max-w-md', 'max-w-2xl')} !p-0 flex flex-col !overflow-hidden`} onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between p-4 sm:p-6 border-b border-pb-border dark:border-slate-700 shrink-0">
                <h3 className="text-lg sm:text-xl font-semibold text-pb-text dark:text-white">Confirm evacuation of {planNode}</h3>
                <button onClick={() => setShowConfirmModal(false)} disabled={startingEvac} aria-label="Close" className={CLOSE_BTN}>
                  <XCircle size={24} />
                </button>
              </div>

              <div className="p-4 sm:p-6 overflow-y-auto space-y-3">
                <MoreInfo
                  className="text-sm text-pb-text2 dark:text-gray-300"
                  label="If a move fails"
                  detail={`If a node can't take a guest (for example it lacks the guest's storage), that guest fails and stays on ${planNode}; it is not sent anywhere else.`}
                >
                  One at a time, each to the node shown
                </MoreInfo>

                {Object.keys(byTarget).sort().map(target => {
                  const t = landingFor[target];
                  const tight = t && (t.memAfter > TIGHT_PCT || t.cpuAfter > TIGHT_PCT);
                  return (
                    <div key={target} className={`${INNER_CARD} !p-3 ${tight ? '!border-red-400 dark:!border-red-500/60' : ''}`}>
                      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-1.5">
                        <span className="text-sm font-semibold text-pb-text dark:text-white flex items-center gap-1.5">
                          <MoveRight size={14} className="text-blue-600 dark:text-blue-400" /> {target}
                          <span className="font-normal text-pb-text2 dark:text-gray-400">· {byTarget[target].length} guest{byTarget[target].length !== 1 ? 's' : ''}</span>
                        </span>
                        {failedDiskShort(data?.nodes, target) && (
                          <span className="text-[11px] font-medium text-red-600 dark:text-red-400">{failedDiskShort(data.nodes, target)}</span>
                        )}
                        {t && (
                          <span className={`text-[11px] tabular-nums ${tight ? 'text-red-600 dark:text-red-400 font-medium' : 'text-pb-text2 dark:text-gray-400'}`}>
                            RAM {pct(t.memNow)} → {pct(t.memAfter)} · CPU {pct(t.cpuNow)} → {pct(t.cpuAfter)}
                          </span>
                        )}
                      </div>
                      <ul className="space-y-0.5 text-xs">
                        {byTarget[target].map(item => {
                          const missing = missingStorage(item, target, data);
                          return (
                            <li key={item.vmid} className="flex flex-wrap items-baseline gap-x-2 text-pb-text dark:text-gray-200">
                              <span className="font-mono text-pb-text2 dark:text-gray-400">{item.vmid}</span>
                              <span className="truncate">{item.name}</span>
                              {item.will_restart && <span className="text-orange-700 dark:text-orange-400">restarts</span>}
                              {missing.length > 0 && <span className="text-red-600 dark:text-red-400">will fail: missing {missing.join(', ')}</span>}
                              {blockedReason(item, target) && <span className="text-red-600 dark:text-red-400">will fail: {blockedReason(item, target)}</span>}
                              {item.is_self && <span className="text-pb-text2 dark:text-gray-400">ProxBalance itself, moved last</span>}
                              {haBlock(item) && <span className="text-red-600 dark:text-red-400">will fail: an HA rule forbids {target}</span>}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  );
                })}

                {toPowerOff.length > 0 && (
                  <div>
                    <h4 className="text-sm font-semibold text-red-600 dark:text-red-400 mb-1">Stopped hard ({toPowerOff.length})</h4>
                    <p className="text-xs text-red-700 dark:text-red-300 mb-1">Stopped at once, like pulling the power: no clean shutdown, so unsaved work inside them is lost. They stay on {planNode}, off.</p>
                    <div className="text-xs text-pb-text2 dark:text-gray-400">{toPowerOff.map(item => `${item.vmid} ${item.name || ''}`.trim()).join(', ')}</div>
                  </div>
                )}
                {toIgnore.length > 0 && (
                  <div>
                    <h4 className="text-sm font-semibold text-pb-text2 dark:text-gray-400 mb-1">Left on {planNode} ({toIgnore.length})</h4>
                    <div className="text-xs text-pb-text2 dark:text-gray-400">{toIgnore.map(item => `${item.vmid} ${item.name || ''}`.trim()).join(', ')}</div>
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-3 p-4 sm:p-6 border-t border-pb-border dark:border-slate-700 shrink-0">
                {failing.length > 0 && (
                  <p className="text-sm text-red-600 dark:text-red-400 mr-auto">
                    {failing.length} move{failing.length === 1 ? '' : 's'} would fail.
                  </p>
                )}
                <button onClick={() => setShowConfirmModal(false)} disabled={startingEvac} className={`${BTN_SECONDARY} flex-1 sm:flex-none justify-center`}>
                  Back
                </button>
                <button onClick={startEvacuation} disabled={startingEvac || failing.length > 0} className={`${BTN_DANGER} flex-1 sm:flex-none justify-center whitespace-nowrap`}>
                  {startingEvac ? <RefreshCw size={14} className="animate-spin" /> : <AlertTriangle size={14} />} {startingEvac ? 'Starting…' : 'Start evacuation'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </>
  );
}

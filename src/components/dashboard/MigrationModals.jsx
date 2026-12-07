import {
  Activity, X, MoveRight, XCircle, Plus, Trash, Play,
  AlertTriangle, Info, List, ArrowRight, Terminal, CheckCircle
} from '../Icons.jsx';
import { failedDisks, failedDiskTargetNote } from '../../utils/diskHealth.js';
import { moveProblem, uncheckedBindMounts, uncheckedNote } from '../../utils/liveMove.js';
import { API_BASE } from '../../utils/constants.js';
import { MODAL_OVERLAY, MODAL_CONTAINER, BTN_PRIMARY, BTN_SECONDARY, BTN_DANGER, ICON, INPUT_FIELD, SELECT_FIELD, guestTypeBadge, CLOSE_BTN } from '../../utils/designTokens.js';
import { haPlacementChecks, headroomOf, isIneligible } from './clusterMapHelpers.js';
import { storageEntries, storageLine, reasonSentence } from './recommendations/cardModel.js';
import { fetchGuestMigrationOptions } from '../../api/client.js';
import MoreInfo from '../MoreInfo.jsx';

// Why the selected guest can't move to `target`, from the collected data.
function dialogLiveProblem(data, guest, target) {
  if (!guest || !target) return null;
  const g = { ...(data?.guests?.[String(guest.vmid)] || {}), ...guest };
  const src = guest.currentNode || guest.node;
  return moveProblem(g, data?.nodes?.[src], data?.nodes?.[target]);
}

// Bind mounts the dialog's target check can't cover (no Proxmox storage).
function dialogUncheckedNote(data, guest) {
  if (!guest) return null;
  const g = { ...(data?.guests?.[String(guest.vmid)] || {}), ...guest };
  return uncheckedNote(uncheckedBindMounts(g, data?.nodes?.[guest.currentNode || guest.node]));
}

// Proxmox HA rule blocks/warnings for moving guest `vmid` to `target`, from the
// collector's per-guest verdicts. Renders nothing when no HA rule applies.
function HaRuleNotes({ data, vmid, target }) {
  const guest = data?.guests?.[String(vmid)];
  const checks = target ? haPlacementChecks(guest, target) : [];
  if (!checks.length) return null;
  return (
    <ul className="mt-3 space-y-1 text-xs" aria-label="Proxmox HA rules">
      {checks.map((c, i) => (
        <li
          key={i}
          className={`flex items-start gap-1.5 ${c.level === 'block'
            ? 'text-red-600 dark:text-red-400 font-medium'
            : 'text-amber-700 dark:text-amber-300'}`}
        >
          <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span>{c.level === 'block' ? 'Blocked: ' : ''}{c.text}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * What the move does to the guest, said before the user confirms: a running
 * container is restarted by a migration, a running VM is not.
 */
function MoveEffect({ data, vmid, type, status, className = '' }) {
  const state = status || data?.guests?.[vmid]?.status;
  const isVm = /^(vm|qemu)$/i.test(String(type || ''));
  if (state && state !== 'running') {
    return <p className={`text-sm text-pb-text2 dark:text-gray-400 ${className}`}>It is stopped, so it moves offline and stays stopped.</p>;
  }
  return isVm
    ? <p className={`text-sm text-pb-text2 dark:text-gray-400 ${className}`}>A running VM moves live, without a restart.</p>
    : <p className={`text-sm font-medium text-amber-700 dark:text-amber-400 ${className}`}>A running container is stopped, moved and started again on the target.</p>;
}

const haBlocked = (data, vmid, target) =>
  haPlacementChecks(data?.guests?.[String(vmid)], target).some(c => c.level === 'block');

// Target storage after the move, for every node-local storage that ends above
// 80%. Uses `provided` (a recommendation's or Move-to option's target_storage)
// when the caller has it, otherwise asks /api/guest/<vmid>/migration-options.
// Renders nothing when all disks are on shared storage or data is missing.
// Reports whether a disk won't fit through onFull so the caller can block.
function TargetStorageNotes({ vmid, target, provided, onFull }) {
  const [fetched, setFetched] = React.useState(null);
  const hasProvided = Array.isArray(provided);
  React.useEffect(() => {
    if (hasProvided || vmid == null || !target) return undefined;
    if (fetched && String(fetched.vmid) === String(vmid)) return undefined;
    let cancelled = false;
    fetchGuestMigrationOptions(vmid, {}).then((res) => {
      if (!cancelled && res && !res.error && Array.isArray(res.options)) setFetched({ vmid, options: res.options });
    });
    return () => { cancelled = true; };
  }, [vmid, target, hasProvided]);

  let entries = [];
  if (hasProvided) entries = provided;
  else if (fetched && String(fetched.vmid) === String(vmid)) {
    entries = (fetched.options.find(o => o.node === target) || {}).target_storage || [];
  }
  const shown = storageEntries({ target_storage: entries }, 'warning');
  const full = shown.some(e => e.level === 'wont_fit');
  React.useEffect(() => { if (onFull) onFull(full); }, [full]);
  React.useEffect(() => () => { if (onFull) onFull(false); }, []);
  if (!shown.length) return null;
  return (
    <ul className="mt-3 space-y-1 text-xs" aria-label="Target storage after the move">
      {shown.map((e, i) => {
        const severe = e.level === 'wont_fit' || e.level === 'critical';
        return (
          <li
            key={i}
            className={`flex items-start gap-1.5 ${severe
              ? 'text-red-600 dark:text-red-400 font-medium'
              : 'text-amber-700 dark:text-amber-300'}`}
          >
            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
            <span>{e.level === 'wont_fit' ? 'Blocked: ' : 'Target storage: '}{storageLine(e)}</span>
          </li>
        );
      })}
    </ul>
  );
}

export default function MigrationModals({
  // Current headroom per node (0-100), shown beside each target
  nodeScores,
  showMigrationDialog, setShowMigrationDialog,
  selectedGuest,
  canMigrate,
  migrationTarget, setMigrationTarget,
  data, setData,
  executeMigration,
  showTagModal, setShowTagModal,
  tagModalGuest, setTagModalGuest,
  newTag, setNewTag,
  setError,
  handleAddTag,
  confirmRemoveTag, setConfirmRemoveTag,
  confirmAndRemoveTag,
  confirmMigration, setConfirmMigration,
  confirmAndMigrate,
  collapsedSections, setCollapsedSections,
  cancelMigrationModal, setCancelMigrationModal,
  cancellingMigration, setCancellingMigration,
  fetchAutomationStatus,
  recParams
}) {
  // Set by TargetStorageNotes when a disk won't fit on the chosen target.
  const [dialogStorageFull, setDialogStorageFull] = React.useState(false);
  const [confirmStorageFull, setConfirmStorageFull] = React.useState(false);
  // A quick-add tag write in flight: a second tap would post the tag twice.
  const [quickBusy, setQuickBusy] = React.useState(false);
  return (<>
    {/* Migration Dialog Modal */}
    {showMigrationDialog && selectedGuest && canMigrate && (
      <div className={MODAL_OVERLAY} onClick={() => setShowMigrationDialog(false)}>
        <div role="dialog" aria-modal="true" aria-labelledby="migrate-dialog-title" className={MODAL_CONTAINER} onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center gap-3 mb-6">
            <div className="p-2.5 bg-gradient-to-br from-blue-600 to-indigo-600 rounded-lg shadow-md">
              <Activity size={24} className="text-white" />
            </div>
            <div>
              <h2 id="migrate-dialog-title" className="text-xl sm:text-2xl font-bold text-pb-text dark:text-white">Migrate Guest</h2>
            </div>
          </div>

          <div className="mb-4 space-y-2">
            <div className="text-sm text-pb-text2 dark:text-gray-400">
              <strong>Guest:</strong> {selectedGuest.name || `Guest ${selectedGuest.vmid}`} ({selectedGuest.vmid})
            </div>
            <div className="text-sm text-pb-text2 dark:text-gray-400">
              <strong>Type:</strong> {((selectedGuest.type || '').toUpperCase() === 'VM' || (selectedGuest.type || '').toUpperCase() === 'QEMU') ? 'VM' : 'Container'}
            </div>
            <div className="text-sm text-pb-text2 dark:text-gray-400">
              <strong>Current Node:</strong> {(selectedGuest.currentNode || selectedGuest.node)}
            </div>
            <MoveEffect data={data} vmid={selectedGuest.vmid} type={selectedGuest.type} status={selectedGuest.status} />
          </div>

          <div className="mb-4">
            <label htmlFor="migrate-target-node" className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-2">
              Target Node
            </label>
            <select
              id="migrate-target-node"
              value={migrationTarget}
              onChange={(e) => setMigrationTarget(e.target.value)}
              className={`${SELECT_FIELD} w-full`}
            >
              <option value="">Select target node…</option>
              {data && data.nodes && Object.values(data.nodes)
                .filter(node => node.name !== (selectedGuest.currentNode || selectedGuest.node) && node.status === 'online')
                // Most room first, so the likely choice is at the top.
                .sort((a, b) => (headroomOf(nodeScores?.[b.name]) ?? -1) - (headroomOf(nodeScores?.[a.name]) ?? -1))
                .map(node => {
                  const blocked = haBlocked(data, selectedGuest.vmid, node.name);
                  const live = dialogLiveProblem(data, selectedGuest, node.name);
                  const room = headroomOf(nodeScores?.[node.name]);
                  const ineligible = isIneligible(nodeScores?.[node.name]);
                  return (
                    <option key={node.name} value={node.name}>
                      {node.name}{typeof room === 'number' ? ` · headroom ${Math.round(room)} now` : ''}{ineligible ? ' · not eligible' : ''}{blocked ? ' · blocked by HA rule' : ''}{live ? ' · can\'t move live' : ''}{failedDisks(node.disks).length ? ' · disk failed SMART' : ''}
                    </option>
                  );
                })}
            </select>
            <p className="text-xs text-pb-text2 dark:text-gray-400 mt-1">Headroom is each node's room right now (100 = idle), before this guest moves; most room first.</p>
            <HaRuleNotes data={data} vmid={selectedGuest.vmid} target={migrationTarget} />
            {migrationTarget && failedDiskTargetNote(data?.nodes, migrationTarget) && (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400 mt-1">{failedDiskTargetNote(data.nodes, migrationTarget)}</p>
            )}
            {migrationTarget && dialogLiveProblem(data, selectedGuest, migrationTarget) && (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400 mt-1">Can't move: {dialogLiveProblem(data, selectedGuest, migrationTarget)}.</p>
            )}
            {migrationTarget && dialogUncheckedNote(data, selectedGuest) && (
              <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">{dialogUncheckedNote(data, selectedGuest)}.</p>
            )}
            <TargetStorageNotes vmid={selectedGuest.vmid} target={migrationTarget} onFull={setDialogStorageFull} />
          </div>

          <div className="flex justify-end gap-3">
            <button
              onClick={() => setShowMigrationDialog(false)}
              className={BTN_SECONDARY}
            >
              <X size={14} /> Cancel
            </button>
            <button
              onClick={() => {
                if (migrationTarget) {
                  executeMigration({
                    vmid: selectedGuest.vmid,
                    source_node: (selectedGuest.currentNode || selectedGuest.node),
                    target_node: migrationTarget,
                    type: selectedGuest.type,
                    name: selectedGuest.name
                  });
                  setShowMigrationDialog(false);
                }
              }}
              disabled={!migrationTarget || haBlocked(data, selectedGuest.vmid, migrationTarget) || dialogStorageFull
                || !!dialogLiveProblem(data, selectedGuest, migrationTarget)}
              title={dialogStorageFull ? "The guest's disks won't fit on the target storage" : undefined}
              className={BTN_PRIMARY}
            >
              <MoveRight size={14} /> Migrate
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Tag Management Modal */}
    {showTagModal && tagModalGuest && (
      <div className={MODAL_OVERLAY} onClick={() => { setShowTagModal(false); setNewTag(''); setTagModalGuest(null); }}>
        <div role="dialog" aria-modal="true" aria-labelledby="tag-dialog-title" className={`${MODAL_CONTAINER} !p-0`} onClick={(e) => e.stopPropagation()}>
          {/* Modal Header */}
          <div className="flex items-center justify-between p-4 sm:p-6 border-b border-pb-border dark:border-slate-700">
            <h3 id="tag-dialog-title" className="text-lg sm:text-xl font-semibold text-pb-text dark:text-white">Add Tag</h3>
            <button
              onClick={() => { setShowTagModal(false); setNewTag(''); setTagModalGuest(null); }}
              className={CLOSE_BTN}
              aria-label="Close"
            >
              <XCircle size={24} />
            </button>
          </div>

          {/* Modal Body */}
          <div className="p-4 sm:p-6">
            <div className="mb-4">
              <p className="text-sm text-pb-text2 dark:text-gray-400 mb-2">
                Guest: <span className="font-semibold text-pb-text dark:text-white">[{tagModalGuest.type} {tagModalGuest.vmid}] {tagModalGuest.name}</span>
              </p>
              <p className="text-sm text-pb-text2 dark:text-gray-400">
                Node: <span className="font-semibold text-pb-text dark:text-white">{tagModalGuest.node}</span>
              </p>
            </div>

            {/* Quick Add Buttons */}
            <div className="mb-4">
              <label className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-2">
                Quick Add
              </label>
              <div className="flex flex-wrap gap-2">
                {!tagModalGuest.tags.has_ignore && (
                  <button
                    disabled={quickBusy}
                    onClick={async () => {
                      if (quickBusy) return;
                      setQuickBusy(true);
                      try {
                        const vmid = tagModalGuest.vmid;

                        const response = await fetch(`${API_BASE}/guests/${vmid}/tags`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ tag: 'ignore' })
                        });

                        const result = await response.json();

                        if (result.success) {
                          setShowTagModal(false);
                          setNewTag('');
                          setTagModalGuest(null);

                          // Fast refresh - just update this guest's tags
                          const refreshResponse = await fetch(`${API_BASE}/guests/${vmid}/tags/refresh`, {
                            method: 'POST'
                          });
                          const refreshResult = await refreshResponse.json();

                          if (refreshResult.success && data) {
                            // Update just this guest in the data state
                            setData({
                              ...data,
                              guests: {
                                ...data.guests,
                                [vmid]: {
                                  ...data.guests[vmid],
                                  tags: refreshResult.tags
                                }
                              }
                            });
                          }
                        } else {
                          setError(`Error: ${result.error}`);
                        }
                      } catch (error) {
                        setError(`Error adding tag: ${error.message}`);
                      } finally {
                        setQuickBusy(false);
                      }
                    }}
                    className="px-3 py-1.5 text-sm bg-yellow-50 dark:bg-yellow-900/30 text-yellow-800 dark:text-yellow-200 border border-yellow-300 dark:border-yellow-700 rounded hover:bg-yellow-100 disabled:opacity-50 dark:hover:bg-yellow-900/50"
                  >
                    + ignore
                  </button>
                )}
                {!tagModalGuest.tags.all_tags?.some(t => t === 'auto_migrate_ok' || t === 'auto-migrate-ok') && (
                  <button
                    disabled={quickBusy}
                    onClick={async () => {
                      if (quickBusy) return;
                      setQuickBusy(true);
                      try {
                        const vmid = tagModalGuest.vmid;

                        const response = await fetch(`${API_BASE}/guests/${vmid}/tags`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ tag: 'auto_migrate_ok' })
                        });

                        const result = await response.json();

                        if (result.success) {
                          setShowTagModal(false);
                          setNewTag('');
                          setTagModalGuest(null);

                          // Fast refresh - just update this guest's tags
                          const refreshResponse = await fetch(`${API_BASE}/guests/${vmid}/tags/refresh`, {
                            method: 'POST'
                          });
                          const refreshResult = await refreshResponse.json();

                          if (refreshResult.success && data) {
                            // Update just this guest in the data state
                            setData({
                              ...data,
                              guests: {
                                ...data.guests,
                                [vmid]: {
                                  ...data.guests[vmid],
                                  tags: refreshResult.tags
                                }
                              }
                            });
                          }
                        } else {
                          setError(`Error: ${result.error}`);
                        }
                      } catch (error) {
                        setError(`Error adding tag: ${error.message}`);
                      } finally {
                        setQuickBusy(false);
                      }
                    }}
                    className="px-3 py-1.5 text-sm bg-green-50 dark:bg-green-900/30 text-green-800 dark:text-green-200 border border-green-300 dark:border-green-700 rounded hover:bg-green-100 disabled:opacity-50 dark:hover:bg-green-900/50"
                  >
                    + auto_migrate_ok
                  </button>
                )}
                <button
                  onClick={() => setNewTag('exclude_')}
                  className="px-3 py-1.5 text-sm bg-blue-50 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200 border border-blue-300 dark:border-blue-700 rounded hover:bg-blue-100 disabled:opacity-50 dark:hover:bg-blue-900/50"
                >
                  + exclude_...
                </button>
                <button
                  onClick={() => setNewTag('affinity_')}
                  className="px-3 py-1.5 text-sm bg-purple-50 dark:bg-purple-900/30 text-purple-800 dark:text-purple-200 border border-purple-300 dark:border-purple-700 rounded hover:bg-purple-100 disabled:opacity-50 dark:hover:bg-purple-900/50"
                >
                  + affinity_...
                </button>
              </div>
            </div>

            <div className="mb-4">
              <label htmlFor="tag-custom" className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-2">
                Or Enter Custom Tag
              </label>
              <input
                id="tag-custom"
                type="text"
                spellCheck={false}
                autoCapitalize="off"
                value={newTag}
                onChange={(e) => setNewTag(e.target.value)}
                onKeyPress={(e) => {
                  if (e.key === 'Enter') {
                    handleAddTag();
                  }
                }}
                className={INPUT_FIELD}
                placeholder="e.g., exclude_database, affinity_web"
              />
              <MoreInfo
                className="text-xs text-pb-text2 dark:text-gray-400 mt-1"
                label="What the tags mean"
                detail={'ignore: never migrate\nexclude_<name>: keep apart from others with the same tag\naffinity_<name>: prefer the same node\naffinity_req_<name>: always the same node'}
              >
                What the tags do
              </MoreInfo>
            </div>

            {/* Current Tags */}
            {tagModalGuest.tags.all_tags.length > 0 && (
              <div className="mb-4">
                <label className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-2">
                  Current Tags
                </label>
                <div className="flex flex-wrap gap-1">
                  {tagModalGuest.tags.all_tags.map(tag => (
                    <span key={tag} className="text-xs px-2 py-1 bg-pb-surface2 dark:bg-gray-700 text-pb-text dark:text-gray-200 rounded font-medium">
                      {tag}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Modal Footer */}
          <div className="flex items-center justify-end gap-3 p-6 border-t border-pb-border dark:border-slate-700">
            <button
              onClick={() => { setShowTagModal(false); setNewTag(''); setTagModalGuest(null); }}
              className={BTN_SECONDARY}
            >
              <X size={14} /> Cancel
            </button>
            <button
              onClick={handleAddTag}
              disabled={!newTag.trim()}
              className={BTN_PRIMARY}
            >
              <Plus size={14} /> Add Tag
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Remove Tag Confirmation Modal */}
    {confirmRemoveTag && (
      <div className={MODAL_OVERLAY} onClick={() => setConfirmRemoveTag(null)}>
        <div role="dialog" aria-modal="true" aria-labelledby="tag-remove-dialog-title" className={`${MODAL_CONTAINER} !p-0`} onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between p-4 sm:p-6 border-b border-pb-border dark:border-slate-700">
            <h3 id="tag-remove-dialog-title" className="text-lg sm:text-xl font-semibold text-pb-text dark:text-white">Confirm Tag Removal</h3>
            <button onClick={() => setConfirmRemoveTag(null)} aria-label="Close" className={CLOSE_BTN}>
              <XCircle size={24} className="text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-300" />
            </button>
          </div>

          <div className="p-4 sm:p-6">
            <p className="text-pb-text dark:text-gray-300">
              Remove tag <span className="font-mono font-semibold text-red-600 dark:text-red-400">"{confirmRemoveTag.tag}"</span> from {confirmRemoveTag.guest.type} <span className="font-semibold">{confirmRemoveTag.guest.vmid}</span> ({confirmRemoveTag.guest.name})?
            </p>
          </div>

          <div className="flex justify-end gap-3 p-4 sm:p-6 border-t border-pb-border dark:border-slate-700">
            <button
              onClick={() => setConfirmRemoveTag(null)}
              className={BTN_SECONDARY}
            >
              <X size={14} /> Cancel
            </button>
            <button
              onClick={confirmAndRemoveTag}
              className={BTN_DANGER}
            >
              <Trash size={14} /> Remove Tag
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Migration Confirmation Modal */}
    {confirmMigration && (
      <div className={MODAL_OVERLAY} onClick={() => setConfirmMigration(null)}>
        <div role="dialog" aria-modal="true" aria-labelledby="confirm-migration-dialog-title" className={MODAL_CONTAINER.replace('max-w-md', 'max-w-lg')} onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between p-4 sm:p-6 border-b border-pb-border dark:border-slate-700">
            <h3 id="confirm-migration-dialog-title" className="text-lg sm:text-xl font-semibold text-pb-text dark:text-white">Confirm Migration</h3>
            <button onClick={() => setConfirmMigration(null)} aria-label="Close" className={CLOSE_BTN}>
              <XCircle size={24} className="text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-300" />
            </button>
          </div>

          <div className="p-4 sm:p-6">
            <p className="text-pb-text dark:text-gray-300 mb-4">
<span className="font-semibold text-blue-600 dark:text-blue-400">{confirmMigration.type} {confirmMigration.vmid}</span> {confirmMigration.name}
            </p>

            <div className="bg-pb-surface2 dark:bg-gray-900/50 rounded-lg p-4 space-y-2 text-sm">
              <div className="flex items-center justify-between">
                <span className="text-pb-text2 dark:text-gray-400">From:</span>
                <span className="font-semibold text-pb-text dark:text-gray-100">{confirmMigration.source_node}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-pb-text2 dark:text-gray-400">To:</span>
                <span className="font-semibold text-pb-text dark:text-gray-100">{confirmMigration.target_node}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-pb-text2 dark:text-gray-400">Memory:</span>
                <span className="font-mono text-pb-text dark:text-gray-100">{typeof confirmMigration.mem_gb === 'number' ? `${confirmMigration.mem_gb.toFixed(1)} GB` : '—'}</span>
              </div>
              {confirmMigration.score_improvement !== undefined && (
                <div className="flex items-center justify-between">
                  <span className="text-pb-text2 dark:text-gray-400">Improvement:</span>
                  <span className="font-semibold text-green-700 dark:text-green-400">+{confirmMigration.score_improvement.toFixed(1)}</span>
                </div>
              )}
            </div>

            <MoveEffect data={data} vmid={confirmMigration.vmid} type={confirmMigration.type} status={confirmMigration.status} className="mt-3" />
            {failedDiskTargetNote(data?.nodes, confirmMigration.target_node) && (
              <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">{failedDiskTargetNote(data.nodes, confirmMigration.target_node)}</p>
            )}

            {confirmMigration.reason && (confirmMigration.structured_reason ? (
              // The engine's sentence restates guest, source and target; show the
              // cause in a few words and keep the full sentence one tap away.
              <MoreInfo className="mt-4 text-xs text-pb-text2 dark:text-gray-400" label="Full reason" detail={confirmMigration.reason}>
                <span className="font-medium">Why:</span> {reasonSentence(confirmMigration, recParams)}{(failedDiskTargetNote(data?.nodes, confirmMigration.target_node) ? ' (scored on load only; disk health is not part of the score)' : '')}
              </MoreInfo>
            ) : (
              <div className="mt-4 text-xs text-pb-text2 dark:text-gray-400">
                <span className="font-medium">Why:</span> {confirmMigration.reason}{(failedDiskTargetNote(data?.nodes, confirmMigration.target_node) ? ' (scored on load only; disk health is not part of the score)' : '')}
              </div>
            ))}

            <HaRuleNotes data={data} vmid={confirmMigration.vmid} target={confirmMigration.target_node} />
            <TargetStorageNotes
              vmid={confirmMigration.vmid}
              target={confirmMigration.target_node}
              provided={confirmMigration.target_storage}
              onFull={setConfirmStorageFull}
            />
          </div>

          <div className="flex justify-end gap-3 p-4 sm:p-6 border-t border-pb-border dark:border-slate-700">
            <button
              onClick={() => setConfirmMigration(null)}
              className={BTN_SECONDARY}
            >
              <X size={14} /> Cancel
            </button>
            <button
              onClick={confirmAndMigrate}
              disabled={haBlocked(data, confirmMigration.vmid, confirmMigration.target_node) || confirmStorageFull}
              title={haBlocked(data, confirmMigration.vmid, confirmMigration.target_node) ? 'A Proxmox HA rule forbids this move'
                : confirmStorageFull ? "The guest's disks won't fit on the target storage" : undefined}
              className={BTN_PRIMARY}
            >
              <Play size={16} />
              Start Migration
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Cancel Migration Confirmation Modal */}
    {cancelMigrationModal && (
      <div className={MODAL_OVERLAY} onClick={() => { if (!cancellingMigration) setCancelMigrationModal(null); }}>
        <div role="dialog" aria-modal="true" aria-labelledby="cancel-migration-dialog-title" className={MODAL_CONTAINER} onClick={(e) => e.stopPropagation()}>
          <div className="flex items-start gap-3 mb-4">
            <div className="p-2 bg-red-50 dark:bg-red-900/30 rounded-lg">
              <AlertTriangle className="text-red-600 dark:text-red-400" size={24} />
            </div>
            <div>
              <h3 id="cancel-migration-dialog-title" className="text-lg font-bold text-pb-text dark:text-gray-100">Cancel Migration?</h3>
              <p className="text-sm text-pb-text2 dark:text-gray-400 mt-1">
                This will stop the migration in progress
              </p>
            </div>
          </div>

          <div className="bg-pb-surface2 dark:bg-gray-900/50 rounded-lg p-4 mb-6 space-y-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-pb-text dark:text-gray-300">
                {cancelMigrationModal.name}
              </span>
              <span className={`px-2 py-0.5 rounded text-xs font-semibold ${guestTypeBadge(cancelMigrationModal.type === 'qemu')}`}>
                {cancelMigrationModal.type === 'qemu' ? 'VM' : 'CT'} {cancelMigrationModal.vmid}
              </span>
            </div>
            <div className="text-sm text-pb-text2 dark:text-gray-400 flex items-center gap-2">
              <span className="font-mono">{cancelMigrationModal.source_node}</span>
              <ArrowRight size={14} />
              <span className="font-mono">{cancelMigrationModal.target_node}</span>
            </div>
            {cancelMigrationModal.progress_info && (
              <div className="text-xs text-pb-text2 dark:text-pb-text3-dark">
                Progress: {cancelMigrationModal.progress_info.human_readable}
              </div>
            )}
          </div>

          <div className="flex gap-3 justify-end">
            <button
              onClick={() => setCancelMigrationModal(null)}
              disabled={cancellingMigration}
              className={BTN_SECONDARY}
            >
              <Play size={14} /> Keep Running
            </button>
            <button
              onClick={async () => {
                setCancellingMigration(true);
                try {
                  // Use custom onConfirm handler if provided (for manual migrations), otherwise use default API
                  if (cancelMigrationModal.onConfirm) {
                    await cancelMigrationModal.onConfirm();
                  } else {
                    const response = await fetch(`/api/migrations/${cancelMigrationModal.task_id}/cancel`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' }
                    });
                    if (response.ok) {
                      setCancelMigrationModal(null);
                      fetchAutomationStatus();
                    } else {
                      setError('Failed to cancel migration');
                    }
                  }
                } catch (error) {
                  console.error('Error cancelling migration:', error);
                  setError('Error cancelling migration');
                } finally {
                  setCancellingMigration(false);
                }
              }}
              disabled={cancellingMigration}
              className={`px-4 py-2 ${cancellingMigration ? 'bg-red-400 cursor-not-allowed' : 'bg-red-600 hover:bg-red-700 dark:hover:bg-red-500'} text-white rounded-lg font-semibold transition-colors flex items-center gap-2`}
            >
              {cancellingMigration ? (
                <>
                  <svg className="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                  </svg>
                  Cancelling...
                </>
              ) : (
                <>
                  <X size={16} />
                  Cancel Migration
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    )}
  </>);
}

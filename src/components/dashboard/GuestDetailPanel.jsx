import {
  AlertTriangle, CheckCircle, XCircle, RefreshCw, MoveRight, TrendingUp, Lock, Info, X } from '../Icons.jsx';
import {
  INNER_CARD, BTN_PRIMARY, BTN_SECONDARY, statusBadge, headroomTextColor, metricTextColor, TAP_TARGET, BANNER_WARN } from '../../utils/designTokens.js';
import MiniTrendChart from './MiniTrendChart.jsx';
import DetailPanel, { PeriodChips, FactRow, PANEL_PERIODS } from './DetailPanel.jsx';
import { behaviorTitle } from './workloadBehavior.js';
import MoreInfo from '../MoreInfo.jsx';
import { guestMobility } from './guestMobility.js';
import { seenCountDetail } from './recommendations/seenCount.js';
import { storageEntries, storageLine } from './recommendations/cardModel.js';
import { panelParts } from '../../utils/rightsizing.js';
import { failedDiskShort, failedDiskTargetNote } from '../../utils/diskHealth.js';
import { backupView } from '../../utils/backupStatus.js';
import BackupStrip from './BackupStrip.jsx';

const { useState, useEffect, useRef } = React;

const BEHAVIOR_META = {
  steady:    { label: 'Steady',    cls: 'text-green-700 dark:text-green-400' },
  bursty:    { label: 'Bursty',    cls: 'text-orange-700 dark:text-orange-400' },
  growing:   { label: 'Growing',   cls: 'text-blue-700 dark:text-blue-300' },
  cyclical:  { label: 'Cyclical',  cls: 'text-purple-700 dark:text-purple-300' },
  unknown:   { label: 'Unknown',   cls: 'text-pb-text2 dark:text-gray-400' },
};

// Verdict banner colours, keyed by tone.
const TONE = {
  red:   { box: 'bg-red-50 border-red-200 dark:bg-red-950/40 dark:border-red-900', title: 'text-red-800 dark:text-red-200', body: 'text-red-700 dark:text-red-300', icon: 'text-red-500' },
  amber: { box: 'bg-amber-50 border-amber-200 dark:bg-amber-950/30 dark:border-amber-900', title: 'text-amber-900 dark:text-amber-200', body: 'text-amber-800 dark:text-amber-300', icon: 'text-amber-500' },
  blue:  { box: 'bg-blue-50 border-blue-200 dark:bg-blue-950/40 dark:border-blue-900', title: 'text-blue-900 dark:text-blue-200', body: 'text-blue-800 dark:text-blue-300', icon: 'text-blue-500' },
  gray:  { box: 'bg-pb-surface2 border-pb-border dark:bg-slate-800/60 dark:border-slate-700', title: 'text-pb-text dark:text-gray-100', body: 'text-pb-text2 dark:text-gray-400', icon: 'text-pb-text2 dark:text-gray-400' },
};

const ratingTone = headroomTextColor;

const fmtRate = (bps) => {
  const b = bps || 0;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB/s`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} KB/s`;
  return b > 0 ? '<1 KB/s' : '0';
};

// Every node ranked for this guest (from /api/guest/<vmid>/migration-options).
function TargetList({ opts, canMove, hostNode, hostRating, onMove, nodes }) {
  const candidates = opts.options.filter(o => !o.is_current && !o.disqualified)
    .sort((a, b) => (b.suitability_rating || 0) - (a.suitability_rating || 0));
  const blocked = opts.options.filter(o => !o.is_current && o.disqualified);
  return (
    <div className="mt-3 space-y-1.5">
      {candidates.map((opt, i) => {
        const mt = opt.metrics || {};
        const oc = opt.overcommit_ratio || 0;
        const dir = opt.trend_analysis && opt.trend_analysis.cpu_direction;
        return (
          <div key={opt.node} className={`${INNER_CARD} !p-2.5 flex items-center gap-3`}>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-sm">
                <span className="font-semibold text-pb-text dark:text-white">{opt.node}</span>
                {i === 0 && (hostRating == null || opt.suitability_rating > hostRating) && <span className={statusBadge('blue')}>Best</span>}
                {(dir === 'rising' || dir === 'sustained_increase') && <TrendingUp size={12} className="text-orange-500" />}
                <span className={`ml-auto font-bold tabular-nums ${ratingTone(opt.suitability_rating)}`} title="Headroom this node would have with the guest on it">
                  {Math.round(opt.suitability_rating)}
                </span>
              </div>
              <div className="text-[11px] text-pb-text2 dark:text-gray-400 tabular-nums">
                after: CPU {Math.round(mt.predicted_cpu || 0)}% · RAM {Math.round(mt.predicted_mem || 0)}%
                {oc > 1.0 && <span className="ml-1 text-orange-700 dark:text-orange-400" title={`Memory committed: ${(oc * 100).toFixed(0)}% of physical`}>· committed {(oc * 100).toFixed(0)}%</span>}
              </div>
              {failedDiskShort(nodes, opt.node) && (
                <div className="flex items-start gap-1 text-[11px] text-red-600 dark:text-red-400">
                  <AlertTriangle size={11} className="mt-0.5 shrink-0" /> <span>{failedDiskShort(nodes, opt.node)}</span>
                </div>
              )}
              {storageEntries(opt, 'warning').map((e) => (
                <div
                  key={e.storage}
                  className={`flex items-start gap-1 text-[11px] ${e.level === 'critical' ? 'text-red-600 dark:text-red-400' : 'text-amber-700 dark:text-amber-300'}`}
                >
                  <AlertTriangle size={11} className="mt-0.5 shrink-0" /> <span>{storageLine(e)}</span>
                </div>
              ))}
            </div>
            {canMove && (
              <button onClick={() => onMove(opt)} className={`${i === 0 && (hostRating == null || opt.suitability_rating > hostRating) ? BTN_PRIMARY : BTN_SECONDARY} !px-2.5 !py-1 !text-xs shrink-0 ${TAP_TARGET}`}>
                Move here
              </button>
            )}
          </div>
        );
      })}
      {blocked.map(opt => (
        <div key={opt.node} className="flex items-center gap-1.5 text-[11px] text-pb-text2 dark:text-gray-400 px-1">
          <XCircle size={12} className="text-pb-text3 dark:text-pb-text3-dark shrink-0" />
          <span className="font-medium text-pb-text dark:text-gray-300">{opt.node}</span> — {opt.reason}
        </div>
      ))}
      {hostRating != null && (
        <p className="text-[11px] text-pb-text2 dark:text-gray-400 px-1">
          Score = headroom after the move. {hostNode} has <span className={`font-semibold ${ratingTone(hostRating)}`}>{Math.round(hostRating)}</span> now.
        </p>
      )}
    </div>
  );
}

function StatTile({ label, children, sub }) {
  return (
    <div className={`${INNER_CARD} !p-2.5`}>
      <div className="text-[11px] text-pb-text2 dark:text-gray-400">{label}</div>
      {children}
      {sub && <div className="text-[11px] text-pb-text2 dark:text-gray-400">{sub}</div>}
    </div>
  );
}

export default function GuestDetailPanel({
  selectedGuestDetails, setSelectedGuestDetails, setSelectedNode,
  data, nodeScores, guestRecMap, skippedGuests,
  guestMigrationOptions, loadingGuestOptions, fetchGuestMigrationOptions,
  canMigrate,
  // Tag writes (Exempt, tag edits) need VM.Config.Options, not VM.Migrate.
  canEditTags,
  setSelectedGuest, setMigrationTarget, setShowMigrationDialog,
  setConfirmMigration, guestProfiles,
  // Tag editing (same flows as the Guests table), so phones can edit tags too
  handleRemoveTag, setTagModalGuest, setShowTagModal,
  setError,
  API_BASE
}) {
  const [askExempt, setAskExempt] = useState(false);
  const [togglingExempt, setTogglingExempt] = useState(false);
  const [exemptError, setExemptError] = useState(null);
  const [optsDoneFor, setOptsDoneFor] = useState(null);
  const [history, setHistory] = useState(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  // Right-sizing rides along with the history payload; it always covers the
  // last 7 days whatever chart period is picked.
  const [rightsizing, setRightsizing] = useState(null);
  const [period, setPeriod] = useState('24h');
  const [showTargets, setShowTargets] = useState(false);
  const [showDisks, setShowDisks] = useState(false);

  const vmid = selectedGuestDetails?.vmid;
  // Prefer the latest collection's copy so an open panel refreshes, but keep
  // fields the panel itself changed (tags after an IOWait toggle).
  const live = vmid != null && data?.guests ? data.guests[String(vmid)] : null;
  const guest = selectedGuestDetails ? { ...(live || {}), ...selectedGuestDetails, ...(live ? {
    cpu_current: live.cpu_current, cpu_avg_hour: live.cpu_avg_hour, mem_used_gb: live.mem_used_gb, status: live.status,
    disk_read_bps: live.disk_read_bps, disk_write_bps: live.disk_write_bps, net_in_bps: live.net_in_bps, net_out_bps: live.net_out_bps,
  } : {}) } : null;
  // Tags changed elsewhere (the tag dialog, a new collection) replace the
  // panel's own copy; only a real change does, so an IOWait toggle the panel
  // just made isn't undone by the older collection still on the page.
  // Keyed by guest too: switching the panel to another guest only records
  // its tags, it doesn't rewrite them.
  const liveTagsKey = `${vmid}|${JSON.stringify(live?.tags ?? null)}`;
  const seenTagsKey = useRef(liveTagsKey);
  useEffect(() => {
    if (liveTagsKey === seenTagsKey.current) return;
    const sameGuest = seenTagsKey.current.split('|')[0] === String(vmid);
    seenTagsKey.current = liveTagsKey;
    if (!sameGuest) return;
    if (!live?.tags) return;
    setSelectedGuestDetails(prev => {
      if (!prev || String(prev.vmid) !== String(vmid)) return prev;
      // The exemption follows the tag, as in the IOWait toggle below.
      const tagged = (live.tags.all_tags || []).some(t => t === 'io_exempt' || t === 'proxbalance_io_exempt');
      const passthrough = prev.io_exempt_reason === 'passthrough';
      return { ...prev, tags: live.tags, io_exempt: tagged || passthrough, io_exempt_reason: tagged ? 'tag' : (passthrough ? 'passthrough' : null) };
    });
  }, [liveTagsKey]);
  const tagsEditable = canEditTags ?? canMigrate;
  const pinned = !!guest?.local_disks?.is_pinned;

  const hours = (PANEL_PERIODS.find(p => p.id === period) || PANEL_PERIODS[2]).hours;
  useEffect(() => {
    if (vmid == null) { setHistory(null); setRightsizing(null); return; }
    let cancelled = false;
    setLoadingHistory(true); setHistory(null);
    fetch(`${API_BASE}/guests/${vmid}/history?hours=${hours}`)
      .then(r => r.json())
      .then(j => {
        if (cancelled || !j.success) return;
        setHistory(j.points || []);
        setRightsizing(j.rightsizing || null);
      })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoadingHistory(false); });
    return () => { cancelled = true; };
  }, [vmid, hours, API_BASE]);

  // Score every node for this guest as soon as it opens, unless it's pinned to
  // its host. Results are matched to this vmid below, so a slow answer for the
  // previous guest is never shown as this one's.
  const loadOptions = () => {
    if (vmid == null || !fetchGuestMigrationOptions || pinned) return () => {};
    let cancelled = false;
    setOptsDoneFor(null);
    Promise.resolve(fetchGuestMigrationOptions(vmid))
      .catch(() => {})
      .finally(() => { if (!cancelled) setOptsDoneFor(vmid); });
    return () => { cancelled = true; };
  };
  useEffect(() => { setExemptError(null); setAskExempt(false); setShowTargets(false); setShowDisks(false); setRightsizing(null); return loadOptions(); }, [vmid]);

  if (!guest) return null;

  const allTags = (guest.tags && guest.tags.all_tags) || [];
  const hasExemptTag = allTags.includes('io_exempt') || allTags.includes('proxbalance_io_exempt');
  const isPassthroughExempt = guest.io_exempt_reason === 'passthrough';
  const isVM = guest.type === 'qemu' || (guest.type || '').toUpperCase() === 'VM';
  // Rows from the Guests tab carry `node`; rows from a node view carry `currentNode`.
  const hostNode = (live && live.node) || guest.currentNode || guest.node;
  const hostData = data?.nodes?.[hostNode];
  const hostRating = nodeScores?.[hostNode]?.suitability_rating;
  const moveOpts = guestMigrationOptions && String(guestMigrationOptions.vmid) === String(vmid) ? guestMigrationOptions : null;
  const optsLoading = !pinned && (loadingGuestOptions || optsDoneFor !== vmid) && !moveOpts;
  const optsFailed = !pinned && optsDoneFor === vmid && !loadingGuestOptions && !moveOpts;
  const candidates = moveOpts?.options
    ? moveOpts.options.filter(o => !o.is_current && !o.disqualified).sort((a, b) => (b.suitability_rating || 0) - (a.suitability_rating || 0))
    : [];
  const best = candidates[0] || null;
  // A move only helps if the target ends up with more headroom than the guest's node has now.
  const bestHelps = !!best && (hostRating == null || best.suitability_rating > hostRating);
  const profile = guestProfiles && (guestProfiles[vmid] || guestProfiles[String(vmid)]);
  const affinityGroups = (guest.tags && guest.tags.affinity_groups) || [];
  const excludeGroups = (guest.tags && guest.tags.exclude_groups) || [];
  const mounts = guest.mount_points || {};
  const disks = guest.local_disks || {};
  const skipped = (skippedGuests || []).find(s => String(s.vmid) === String(vmid));
  const rec = guestRecMap?.[String(vmid)];
  const mob = guestMobility(guest, rec, skipped);
  const anchored = (hostData?.anchored_guests || []).find(a => String(a.vmid) === String(vmid));
  const isRunning = guest.status === 'running';
  const memPct = guest.mem_max_gb > 0 ? ((guest.mem_used_gb || 0) / guest.mem_max_gb) * 100 : 0;
  const cpuHour = typeof guest.cpu_avg_hour === 'number' ? guest.cpu_avg_hour : (guest.cpu_current || 0);
  // Proxmox refuses to migrate a container with an unshared bind mount
  // ("cannot migrate local bind mount point"), restart or not.
  const hostFolder = !isVM && !!guest.mount_points?.has_unshared_bind_mount;
  const canMove = canMigrate && !!setConfirmMigration && !pinned && !hostFolder;

  const migrateTo = (opt) => {
    if (!setConfirmMigration) return;
    setConfirmMigration({
      vmid: guest.vmid,
      name: guest.name || `Guest ${guest.vmid}`,
      type: isVM ? 'VM' : 'CT',
      source_node: (moveOpts && moveOpts.current_node) || hostNode,
      target_node: opt.node,
      mem_gb: guest.mem_max_gb ?? null,
      suitability_rating: opt.suitability_rating,
      score_improvement: opt.improvement,
      // No reason: the owner picked this target; its rating ("Good target")
      // is not why the move happens, and the dialog shows the rating already.
      // Projected target storage (absent on the option = nothing local above 0)
      target_storage: opt.target_storage || [],
    });
    setSelectedGuestDetails(null);
  };
  const openHost = () => {
    if (!hostData || !setSelectedNode) return;
    setSelectedGuestDetails(null);
    setSelectedNode(hostData);
  };

  const toggleIoExempt = async () => {
    if (togglingExempt) return;
    setTogglingExempt(true);
    setExemptError(null);
    // Read a JSON reply and turn any failure into an Error with the server's message.
    const expectOk = async (res, what) => {
      let body = null;
      try { body = await res.json(); } catch (e) { /* non-JSON error page */ }
      if (!res.ok || (body && body.success === false)) {
        throw new Error(`${what}: ${(body && (body.error || body.message)) || `HTTP ${res.status}`}`);
      }
      return body || {};
    };
    try {
      if (hasExemptTag) {
        // Either spelling makes a guest exempt; remove whichever it has.
        for (const tag of ['io_exempt', 'proxbalance_io_exempt'].filter(t => allTags.includes(t))) {
          await expectOk(await fetch(`${API_BASE}/guests/${vmid}/tags/${tag}`, { method: 'DELETE' }), `Removing the ${tag} tag failed`);
        }
      } else {
        await expectOk(await fetch(`${API_BASE}/guests/${vmid}/tags`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tag: 'io_exempt' })
        }), 'Adding the io_exempt tag failed');
      }
      const rj = await expectOk(await fetch(`${API_BASE}/guests/${vmid}/tags/refresh`, { method: 'POST' }), 'Tag saved, but re-reading the tags failed');
      if (rj.tags) {
        const nowExempt = (rj.tags.all_tags || []).some(t => t === 'io_exempt' || t === 'proxbalance_io_exempt');
        setSelectedGuestDetails(prev => prev ? {
          ...prev,
          tags: rj.tags,
          io_exempt: nowExempt || prev.io_exempt_reason === 'passthrough',
          io_exempt_reason: nowExempt ? 'tag' : (prev.io_exempt_reason === 'passthrough' ? 'passthrough' : null),
        } : prev);
        // Recompute node scoring/flags on the next collection.
        fetch(`${API_BASE}/refresh`, { method: 'POST' }).catch(() => {});
      }
    } catch (e) {
      setExemptError(e.message);
      if (setError) setError(e.message);
    }
    setTogglingExempt(false);
  };

  // The verdict: can this guest move, and where to. One short line under the
  // title; the full explanation is one tap away (MoreInfo), so phones see it too.
  let verdict;
  const anchoredLine = anchored && isRunning && (anchored.cpu_share || 0) >= 0.5
    ? `Counted as unmovable load: ${anchored.cpu_share.toFixed(0)}% of ${hostNode}'s CPU, so ${hostNode} isn't drained because of it.`
    : null;
  const join = (...parts) => parts.filter(Boolean).join('\n');
  // "Not suggested: orion is under its move limits (memory 30%, …)" → "Orion is under its move limits".
  const shortHint = (h) => {
    if (!h) return null;
    const s = h.replace(/^Not suggested:\s*/, '').replace(/\s*\(.*\)\s*$/, '');
    // Node names stay lower-case ("pve6 is under…"); other reasons start with a capital.
    return /^pve|^[a-z0-9-]+'s |^[a-z0-9-]+ is /.test(s) ? s : s.charAt(0).toUpperCase() + s.slice(1);
  };
  const hintNumbers = (h) => {
    const m = h && /\((.*)\)\s*$/.exec(h);
    return m ? `${m[1].charAt(0).toUpperCase()}${m[1].slice(1)}.` : null;
  };
  if (mob.key === 'pinned') {
    // PCI/USB passthrough reasons name device keys ("PCI passthrough (hostpci0)"),
    // so they keep their case; the disk-only reason reads "2 hardware passthrough disks".
    const n = disks.total_pinned_disks || disks.passthrough_count;
    const tie = disks.pinned_devices?.length
      ? `${disks.pinned_reason} ${(disks.pinned_reasons || []).length > 1 ? 'tie' : 'ties'} it to this host.`
      : n
        ? `${n} hardware passthrough disk${n === 1 ? '' : 's'} ${n === 1 ? 'ties' : 'tie'} it to this host.`
        : `${disks.pinned_reason || 'Local hardware'} ${disks.pinned_reason ? 'tie' : 'ties'} it to this host.`;
    verdict = {
      tone: 'red', icon: Lock, title: `Stays on ${hostNode}`,
      short: disks.pinned_devices?.length ? disks.pinned_reason : `${n ? `${n} ` : ''}passthrough disk${n === 1 ? '' : 's'}`,
      detail: join(tie, guest.tags?.has_ignore && 'It also has the ignore tag.', anchoredLine),
    };
  } else if (mob.key === 'suggested') {
    verdict = {
      tone: 'amber', icon: MoveRight, title: `Suggested: move to ${rec.target_node}`,
      short: rec.structured_reason?.primary_label || `Frees room on ${rec.source_node}`,
      detail: join(rec.reason, ...seenCountDetail(rec)),
      action: canMigrate && setConfirmMigration ? { label: 'Review move', run: () => { setSelectedGuestDetails(null); setConfirmMigration(rec); } } : null,
    };
  } else if (mob.key === 'manual') {
    verdict = {
      tone: 'amber', icon: AlertTriangle, title: 'Moves by hand only',
      short: 'A host folder is mounted into it',
      detail: "Proxmox won't migrate containers with an unshared host folder mount.",
    };
  } else if (mob.key === 'ha') {
    verdict = { tone: 'blue', icon: Info, title: 'Proxmox HA places it', short: 'ProxBalance leaves it to the Proxmox balancer' };
  } else if (mob.key === 'ignored') {
    verdict = { tone: 'gray', icon: Info, title: 'Not moved automatically', short: "Tagged 'ignore'; manual moves allowed", detail: anchoredLine };
  } else if (mob.key === 'stopped') {
    verdict = { tone: 'gray', icon: Info, title: 'Powered off', short: 'Moved only when its node is emptied', detail: 'Moved automatically only during maintenance evacuation; manual moves allowed.' };
  } else if (optsLoading) {
    verdict = { tone: 'blue', icon: RefreshCw, spin: true, title: 'Can move', short: 'Scoring the other nodes…' };
  } else if (best && !bestHelps) {
    verdict = {
      tone: 'gray', icon: CheckCircle, title: 'Already on the best node',
      short: `Headroom ${Math.round(hostRating)} here, ${Math.round(best.suitability_rating)} on ${best.node}`,
      detail: `No other node would have more headroom with it: ${best.node} would have ${Math.round(best.suitability_rating)}, ${hostNode} has ${Math.round(hostRating)} now.`,
    };
  } else if (best) {
    verdict = {
      tone: 'blue', icon: CheckCircle, title: `Not suggested · best target ${best.node}`,
      short: shortHint(mob.hint) || 'No move suggested for it',
      // The short line is the hint without its numbers; the detail adds only
      // what it left out, so nothing is said twice.
      detail: join(
        hintNumbers(mob.hint),
        `${best.node} would have ${Math.round(best.suitability_rating)} headroom with it${hostRating != null ? `; ${hostNode} has ${Math.round(hostRating)} now` : ''}.`,
      ),
    };
  } else if (optsFailed) {
    // The request failed: say that, not a verdict about the guest.
    verdict = { tone: 'red', icon: AlertTriangle, title: "Couldn't check the other nodes", short: 'Scoring the other nodes failed.' };
  } else {
    verdict = { tone: 'gray', icon: Info, title: 'Can move, but not now', short: 'No other node can take it right now' };
  }
  const tone = TONE[verdict.tone];
  const VerdictIcon = verdict.icon;
  const showMoveButtons = canMove && !optsLoading && bestHelps && mob.key !== 'suggested' && mob.key !== 'ha';

  const header = (
    <div className="flex items-center gap-2.5">
      <div className={`shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[11px] font-bold text-white ${isVM ? 'bg-blue-600' : 'bg-orange-600'}`}>{isVM ? 'VM' : 'CT'}</div>
      <div className="min-w-0">
        <div className="text-[11px] text-pb-text2 dark:text-gray-400">
          {hostData && setSelectedNode
            ? <button onClick={openHost} className="relative hover:underline text-blue-600 dark:text-blue-400 before:absolute before:-inset-x-2 before:-inset-y-3 before:content-['']" title={`Open ${hostNode}`}>{hostNode}</button>
            : hostNode}
          {' › '}{guest.name || guest.vmid}
        </div>
        <h3 className="text-lg font-bold text-pb-text dark:text-white truncate leading-tight">{guest.name || `Guest ${guest.vmid}`}</h3>
        <p className="text-xs text-pb-text2 dark:text-gray-400 truncate">
          <span className={isRunning ? 'text-green-700 dark:text-green-400' : ''}>● <span className="capitalize">{guest.status}</span></span>
          {' · '}{isVM ? 'VM' : 'CT'} {guest.vmid} · {guest.cpu_cores || 0} core{guest.cpu_cores === 1 ? '' : 's'} · {(guest.mem_max_gb || 0).toFixed(guest.mem_max_gb >= 10 ? 0 : 1)} GB
        </p>
      </div>
    </div>
  );

  return (
    <DetailPanel onClose={() => setSelectedGuestDetails(null)} header={header} label={`Guest ${guest.name || guest.vmid}`}>
      {/* Verdict */}
      <div className={`rounded-xl border p-3 ${tone.box}`}>
        <div className="flex items-start gap-2.5">
          <VerdictIcon size={18} className={`shrink-0 mt-0.5 ${tone.icon} ${verdict.spin ? 'animate-spin' : ''}`} />
          <div className="min-w-0 flex-1">
            <div className={`text-[15px] font-bold ${tone.title}`}>{verdict.title}</div>
            {verdict.detail
              ? <MoreInfo className={`text-[13px] mt-0.5 ${tone.body}`} detail={verdict.detail} label="Why">{verdict.short}</MoreInfo>
              : <p className={`text-[13px] mt-0.5 ${tone.body}`}>{verdict.short}</p>}
            {best && bestHelps && failedDiskTargetNote(data?.nodes, best.node) && (
              <p role="note" className="flex items-start gap-1 text-[13px] mt-1 text-red-600 dark:text-red-400">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" /> {failedDiskTargetNote(data.nodes, best.node)}
              </p>
            )}
            {(verdict.action || showMoveButtons || optsFailed || (canMove && candidates.length > 0)) && (
              <div className="flex flex-wrap gap-2 mt-2.5">
                {verdict.action && <button onClick={verdict.action.run} className={`${BTN_PRIMARY} !px-3 !py-1.5 !text-xs ${TAP_TARGET}`}><MoveRight size={14} /> {verdict.action.label}</button>}
                {showMoveButtons && <button onClick={() => migrateTo(best)} className={`${BTN_PRIMARY} !px-3 !py-1.5 !text-xs ${TAP_TARGET}`}><MoveRight size={14} /> Move to {best.node}</button>}
                {moveOpts && candidates.length > 0 && !pinned && !hostFolder && mob.key !== 'ha' && (
                  <button onClick={() => setShowTargets(s => !s)} className={`${BTN_SECONDARY} !px-3 !py-1.5 !text-xs ${TAP_TARGET}`}>
                    {showTargets ? 'Hide nodes' : 'Other nodes…'}
                  </button>
                )}
                {optsFailed && <button onClick={loadOptions} className={`${BTN_SECONDARY} !px-3 !py-1.5 !text-xs ${TAP_TARGET}`}><RefreshCw size={12} /> Retry</button>}
              </div>
            )}
          </div>
        </div>
        {showTargets && moveOpts && (
          <TargetList opts={moveOpts} canMove={canMove && mob.key !== 'ha'} hostNode={hostNode} hostRating={hostRating} onMove={migrateTo} nodes={data?.nodes} />
        )}
      </div>

      {/* Usage now */}
      <div className="grid grid-cols-2 gap-2">
        <StatTile label="CPU · last hour" sub={`of its ${guest.cpu_cores || 0} core${guest.cpu_cores === 1 ? '' : 's'} · now ${(guest.cpu_current || 0).toFixed(0)}%`}>
          <div className={`text-xl font-bold tabular-nums ${metricTextColor(cpuHour)}`}>{cpuHour.toFixed(1)}%</div>
        </StatTile>
        <StatTile label="Memory" sub={`${(guest.mem_used_gb || 0).toFixed(1)} of ${(guest.mem_max_gb || 0).toFixed(1)} GB`}>
          <div className={`text-xl font-bold tabular-nums ${metricTextColor(memPct)}`}>{memPct.toFixed(0)}%</div>
        </StatTile>
        <StatTile label="Disk read / write">
          <div className="text-sm font-semibold tabular-nums text-pb-text dark:text-white"><span className="whitespace-nowrap">{fmtRate(guest.disk_read_bps)}</span> / <span className="whitespace-nowrap">{fmtRate(guest.disk_write_bps)}</span></div>
        </StatTile>
        <StatTile label="Network in / out">
          <div className="text-sm font-semibold tabular-nums text-pb-text dark:text-white"><span className="whitespace-nowrap">{fmtRate(guest.net_in_bps)}</span> / <span className="whitespace-nowrap">{fmtRate(guest.net_out_bps)}</span></div>
        </StatTile>
      </div>

      {/* History */}
      <div className={`${INNER_CARD} !p-3`}>
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-xs font-semibold text-pb-text dark:text-gray-200">History</span>
          <PeriodChips value={period} onChange={setPeriod} />
        </div>
        {loadingHistory ? (
          <div className="flex items-center justify-center py-8 text-xs text-pb-text2 dark:text-gray-400"><RefreshCw size={14} className="animate-spin mr-2" /> Loading history…</div>
        ) : (
          <MiniTrendChart
            points={history || []}
            height={100}
            series={[
              { key: 'cpu', label: 'CPU (of its cores)', color: '#3b82f6' },
              { key: 'mem', label: 'Mem', color: '#10b981' },
            ]}
          />
        )}
      </div>

      {/* Facts */}
      <div>
        <FactRow label="Behaviour">
          {profile ? (() => {
            const meta = BEHAVIOR_META[profile.behavior] || BEHAVIOR_META.unknown;
            return (
              <span title={behaviorTitle(profile)}>
                <span className={`font-semibold ${meta.cls}`}>{meta.label}</span>
                {profile.confidence === 'low' ? ' (low confidence)' : ''}
                {profile.peak_multiplier > 1.5 ? <span className="text-pb-text2 dark:text-gray-400"> · peaks {profile.peak_multiplier.toFixed(1)}× its average</span> : null}
              </span>
            );
          })() : <span className="text-pb-text2 dark:text-pb-text3-dark">No profile yet</span>}
        </FactRow>

        {panelParts(rightsizing) && (
          <FactRow label="Right-sizing">
            <span
              className={rightsizing.status === 'ok' && rightsizing.hints?.length ? 'text-pb-text dark:text-gray-200' : 'text-pb-text2 dark:text-gray-400'}
              title="From the last 7 days of samples"
            >
              {panelParts(rightsizing).map((p, i) => <span key={i} className="block">{p}</span>)}
            </span>
          </FactRow>
        )}

        {(affinityGroups.length > 0 || excludeGroups.length > 0) && (
          <FactRow label="Placement rules">
            <span className="flex flex-wrap justify-end gap-1">
              {affinityGroups.map(g => <span key={`a-${g}`} className="px-1.5 rounded bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 text-xs" title="Keep together">together: {g}</span>)}
              {excludeGroups.map(g => <span key={`x-${g}`} className="px-1.5 rounded bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 text-xs" title="Keep apart">apart: {g}</span>)}
            </span>
          </FactRow>
        )}

        {mounts.has_mount_points && (mounts.mount_points || []).map((mp, i) => (
          <FactRow key={`mp-${i}`} label={i === 0 ? `Mount${mounts.mount_points.length > 1 ? 's' : ''}` : ''}>
            <span title={`Source: ${mp.source}`}>
              <span className="font-mono text-xs">{mp.mount_path}</span>
              {' · '}
              {mp.is_bind_mount
                ? (mp.is_shared
                  ? <span className="text-sky-700 dark:text-sky-300">shared</span>
                  : <span className="text-orange-700 dark:text-orange-400">host folder</span>)
                : <span className="text-pb-text2 dark:text-gray-400">storage</span>}
            </span>
            {mp.is_bind_mount && !mp.is_shared && (
              <MoreInfo
                className="text-[11px] text-orange-700 dark:text-orange-300 mt-0.5"
                label="How to move it"
                detail={<>Proxmox won't migrate it while this mount is local. When <span className="font-mono">{mp.source}</span> exists on every node: <span className="font-mono">pct set {guest.vmid} -{mp.key} {mp.config},shared=1</span>. Or remove the mount, move it, and add it back.</>}
              >Move by hand</MoreInfo>
            )}
          </FactRow>
        ))}

        {pinned && disks.pinned_devices?.length > 0 && (
          <FactRow label="Passthrough">
            <span className="text-right break-all">
              {(guest.passthrough_devices || []).filter(d => disks.pinned_devices.includes(d.key)).map(d => (
                <div key={d.key} className="text-[11px] text-pb-text2 dark:text-gray-400"><span className="font-mono text-pb-text dark:text-gray-200">{d.key}</span> {d.device}</div>
              ))}
            </span>
          </FactRow>
        )}

        {pinned && (!disks.pinned_devices?.length || (disks.passthrough_disks || []).length > 0) && (
          <FactRow label="Pinned disks">
            <button onClick={() => setShowDisks(s => !s)} className="text-blue-600 dark:text-blue-400 hover:underline">
              {disks.total_pinned_disks || (disks.passthrough_disks || []).length} {showDisks ? '· hide' : '· show'}
            </button>
            {showDisks && (
              <div className="mt-1 space-y-0.5 text-left">
                {(disks.passthrough_disks || []).map((d, i) => (
                  <div key={i} className="text-[11px] text-pb-text2 dark:text-gray-400 break-all"><span className="font-mono text-pb-text dark:text-gray-200">{d.key}</span> {d.device}</div>
                ))}
              </div>
            )}
          </FactRow>
        )}

        {(allTags.length > 0 || (tagsEditable && setTagModalGuest)) && (
          <FactRow label="Tags">
            <span className="flex flex-wrap justify-end items-center gap-1">
              {allTags.map(tag => (
                <span key={tag} className="inline-flex items-center gap-0.5 pl-1.5 rounded bg-pb-surface2 dark:bg-slate-800 text-pb-text dark:text-gray-300 text-xs">
                  {tag}
                  {tagsEditable && handleRemoveTag ? (
                    <button type="button" onClick={() => handleRemoveTag(guest, tag)} aria-label={`Remove tag ${tag}`} title={`Remove "${tag}"`}
                      className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] -my-2 -mr-2 sm:m-0 sm:min-w-0 sm:min-h-0 sm:p-1 rounded hover:bg-black/10 dark:hover:bg-white/10">
                      <X size={12} />
                    </button>
                  ) : <span className="pr-1.5" />}
                </span>
              ))}
              {tagsEditable && setTagModalGuest && setShowTagModal && (
                <button type="button" onClick={() => { setTagModalGuest(guest); setShowTagModal(true); }}
                  className={`${TAP_TARGET} text-xs text-blue-600 dark:text-blue-400 hover:underline px-1`}>
                  + Add tag
                </button>
              )}
            </span>
          </FactRow>
        )}

        <FactRow label="IOWait scoring">
          {isPassthroughExempt ? (
            <MoreInfo as="span" detail={`Its disk wait is on passthrough disks, so it isn't counted against ${hostNode}.`}>Not counted</MoreInfo>
          ) : (
            <span className="flex items-center justify-end gap-2">
              <span title={hasExemptTag ? `Tagged io_exempt: not counted against ${hostNode}` : undefined}>{hasExemptTag ? 'Not counted' : 'Counted'}</span>
              <button
                onClick={() => (hasExemptTag ? toggleIoExempt() : setAskExempt(true))}
                disabled={togglingExempt || askExempt || !tagsEditable}
                title={!tagsEditable ? 'Requires VM.Config.Options permission on the API token'
                  : hasExemptTag ? 'Remove the io_exempt tag' : "Add the io_exempt tag to exclude this guest's IOWait from node scoring"}
                className={`${TAP_TARGET} text-xs text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50`}
              >
                {togglingExempt ? 'Saving…' : hasExemptTag ? 'Count it' : 'Exempt…'}
              </button>
            </span>
          )}
          {askExempt && (
            <div className={`${BANNER_WARN} mt-2 w-full flex-wrap text-sm text-left`} role="group" aria-label="Confirm IOWait exemption">
              <span className="flex-1 min-w-[12rem]">Stop counting this guest's IO wait against {hostNode}? This adds the io_exempt tag to it in Proxmox.</span>
              <div className="flex gap-2">
                <button type="button" data-confirm-cancel onClick={() => setAskExempt(false)} className={`${TAP_TARGET} ${BTN_SECONDARY} !px-3 !py-1.5`}>Cancel</button>
                <button type="button" onClick={() => { setAskExempt(false); toggleIoExempt(); }} className={`${TAP_TARGET} ${BTN_PRIMARY} !px-3 !py-1.5`}>Add the tag</button>
              </div>
            </div>
          )}
          {exemptError && <div className="text-[11px] text-red-600 dark:text-red-400 mt-0.5">{exemptError}</div>}
        </FactRow>

        {(() => {
          const bk = backupView(guest);
          const cls = {
            ok: 'text-pb-text dark:text-gray-200',
            warn: 'text-amber-700 dark:text-amber-400',
            bad: 'text-red-600 dark:text-red-400',
            neutral: 'text-pb-text2 dark:text-gray-400',
          }[bk.tone];
          return (
            <FactRow label="Backup">
              {bk.detail
                ? <MoreInfo as="span" className={cls} detail={bk.detail} label="Backup details">{bk.text}</MoreInfo>
                : <span className={cls}>{bk.text}</span>}
            </FactRow>
          );
        })()}
        <BackupStrip vmid={vmid} API_BASE={API_BASE} />

        <FactRow label="Other">
          {[
            isVM ? (guest.agent_running ? 'guest agent running' : 'no guest agent') : null,
            guest.ha_managed ? `HA${guest.ha_state ? ` (${guest.ha_state})` : ''}` : 'not HA',
          ].filter(Boolean).join(' · ')}
        </FactRow>
      </div>

      {/* Fallback: open the full migrate dialog when no ranked target is available */}
      {canMove && optsFailed && setShowMigrationDialog && (
        <button
          onClick={() => {
            setSelectedGuest({ ...guest, currentNode: hostNode });
            setMigrationTarget('');
            setShowMigrationDialog(true);
            setSelectedGuestDetails(null);
          }}
          className={`${BTN_SECONDARY} w-full justify-center`}
        >
          <MoveRight size={16} /> Migrate…
        </button>
      )}
    </DetailPanel>
  );
}

import {
  AlertTriangle, X, Power
} from '../Icons.jsx';
import {
  GLASS_CARD, INNER_CARD, ICON, iconBadge, statusBadge, BTN_PRIMARY, BTN_SECONDARY, BTN_DANGER, BANNER_WARN, TAP_TARGET } from '../../utils/designTokens.js';
import Toggle from '../Toggle.jsx';
import ApprovalQueue from './ApprovalQueue.jsx';
import { automationModes, runOutcome, runSummary } from '../../utils/automationStory.js';
import { overThresholds } from '../../utils/nodeCondition.js';
import { parseTimestamp } from '../../utils/formatters.js';
import {
  scheduleOutlook, nextCheckInfo, reasonPhrase, flipPhrase, fmtDuration, fmtClock, zonedParts, useNow,
} from '../../utils/scheduleWindows.js';

const { useState } = React;

// Clock time in the schedule timezone, matching the schedule tab.
const fmtTime = (d, tz) => fmtClock(zonedParts(d, tz).minute);

/**
 * One-line live state of the automation runner. The time-window part comes
 * from the same `scheduleOutlook` the schedule tab uses, so both always agree
 * (e.g. both say "blackout" while a blackout is active).
 */
function describeStatus(automationStatus, automationConfig, now) {
  const st = automationStatus || {};
  const enabled = st.enabled ?? automationConfig.enabled;
  if (!enabled) return { color: 'gray', label: 'Off', detail: 'Nothing will be migrated automatically' };
  if (st.timer_active === false) return { color: 'orange', label: 'Paused', detail: 'Timer paused, scheduled checks are not running' };
  const outlook = scheduleOutlook(automationConfig.schedule, now);
  const flip = flipPhrase(outlook);
  if (!outlook.allowed) {
    const label = outlook.reason === 'blackout' ? 'Blackout' : 'Idle';
    return { color: outlook.reason === 'blackout' ? 'red' : 'gray', label, detail: `Blocked: ${reasonPhrase(outlook)}${flip ? `. ${flip}` : ''}` };
  }
  const until = outlook.next ? `. ${flip}` : '';
  if (st.dry_run ?? automationConfig.dry_run) {
    return { color: 'yellow', label: 'Dry run', detail: `Checks log decisions, nothing moves${until}` };
  }
  return { color: 'green', label: 'Active', detail: `Live migrations${outlook.reason === 'window' ? ` (${reasonPhrase(outlook)})` : ''}${until}` };
}

function lastRunText(lastRun, tz, overNow = []) {
  if (!lastRun || typeof lastRun !== 'object' || !lastRun.timestamp) return null;
  const when = parseTimestamp(lastRun.timestamp);
  if (!when) return null;
  const executed = lastRun.migrations_executed || 0;
  let what;
  if (lastRun.status === 'skipped') {
    const w = (lastRun.safety_checks?.migration_window || '').toLowerCase();
    what = w.startsWith('outside') ? 'skipped (outside window)'
      : w.startsWith('in blackout') ? 'skipped (blackout)' : 'skipped';
  } else if (executed > 0) {
    what = `${lastRun.migrations_successful || 0}/${executed} migrated`;
  } else if ((lastRun.decisions || []).some(d => d.action === 'queued')) {
    // Semi-automatic: "no action" would hide that moves are waiting on you.
    const q = lastRun.decisions.filter(d => d.action === 'queued').length;
    what = `${q} waiting for approval`;
  } else if (runOutcome(lastRun).kind === 'nothing' && overNow.length) {
    // Same story as Reference's decision path: over a trigger, yet no move helps.
    what = `no move found, though ${overNow.join(', ')} ${overNow.length === 1 ? 'is' : 'are'} over a trigger`;
  } else {
    what = runSummary(lastRun);
  }
  return `Last run ${fmtTime(when, tz)} · ${what}`;
}

function nextCheckText(automationStatus, automationConfig, now) {
  const check = nextCheckInfo(automationStatus, automationConfig, now);
  if (!check) return null;
  const inText = check.minutesUntil > 0 ? ` (in ${fmtDuration(check.minutesUntil)})` : '';
  return `Next check ${check.clock}${inText}${check.allowed ? '' : ', will skip'}`;
}

export default function QuickSetupSection({
  automationConfig, saveAutomationConfig, automationStatus, fetchAutomationStatus,
  // Edits waiting in the page's "Save changes" bar: these switches save at once,
  // so they run with the saved rules, not the ones on screen.
  unsavedCount = 0,
  // API token rights and the cluster's nodes, for the approval list.
  canMigrate = true, nodes, thresholds,
}) {
  const maint = automationConfig?.maintenance_nodes || [];
  const overNow = nodes && thresholds
    ? Object.values(nodes).filter(n => n.status === 'online' && !maint.includes(n.name) && overThresholds(n, thresholds).length > 0).map(n => n.name)
    : [];
  const unsavedNote = unsavedCount > 0 && (
    <p className="basis-full text-sm font-semibold text-amber-800 dark:text-amber-200">
      {unsavedCount} change{unsavedCount === 1 ? '' : 's'} below {unsavedCount === 1 ? "isn't" : "aren't"} saved yet. This switch takes effect now with the saved rules; save first if those changes should apply.
    </p>
  );
  const [confirmEnableAutomation, setConfirmEnableAutomation] = useState(false);
  const [confirmDisableDryRun, setConfirmDisableDryRun] = useState(false);
  const [confirmAutomatic, setConfirmAutomatic] = useState(false);

  const now = useNow(30000);
  const status = describeStatus(automationStatus, automationConfig, now);
  const meta = [lastRunText(automationStatus?.state?.last_run, automationConfig.schedule?.timezone, overNow), nextCheckText(automationStatus, automationConfig, now)]
    .filter(Boolean).join(' · ');
  const enabled = automationConfig.enabled || false;
  const dryRun = automationConfig.dry_run !== false;
  const mode = automationConfig.mode === 'semi' ? 'semi' : 'automatic';
  const safety = automationConfig.safety_checks || {};
  const modes = automationModes({ cpu: safety.max_node_cpu_percent ?? 85, mem: safety.max_node_memory_percent ?? 90 });

  return (
    <div className={GLASS_CARD}>
      {/* Status: on phones a single line (badge + detail); desktop adds the
          title and last-run / next-check line. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-3">
        <div className={`${iconBadge('blue', 'cyan')} hidden sm:block`}><Power size={ICON.section} /></div>
        <h2 className="hidden sm:block text-xl font-bold text-pb-text dark:text-white">Quick Setup</h2>
        <span className={statusBadge(status.color)}>
          <span className="w-1.5 h-1.5 rounded-full bg-current" />
          {status.label}
        </span>
        <span className="flex-1 sm:flex-none min-w-0 text-xs sm:text-sm text-pb-text2 dark:text-gray-400">{status.detail}</span>
        {meta && (
          <span className="hidden sm:inline w-full lg:w-auto lg:ml-auto text-xs text-pb-text2 dark:text-pb-text3-dark tabular-nums">{meta}</span>
        )}
      </div>

      {/* The two master switches: side by side while each card has 10rem (so they
          stack on narrow phones and with larger text); the label can wrap but never
          slides under its switch. */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] sm:grid-cols-2 gap-2 sm:gap-3">
        <div className={`${INNER_CARD} !py-2 sm:!py-3 min-h-[44px] flex items-center justify-between gap-2`}>
          <div className="min-w-0 break-words">
            <div className="font-semibold text-sm text-pb-text dark:text-white leading-tight">
              <span className="sm:hidden">Automation</span>
              <span className="hidden sm:inline">Automated migrations</span>
            </div>
            <div className="hidden sm:block text-xs text-pb-text2 dark:text-gray-400">
              {enabled ? `On · checks every ${automationConfig.check_interval_minutes || 5} min` : 'Off · nothing moves on its own'}
            </div>
          </div>
          <Toggle
            className="ml-0"
            label="Automated migrations"
            checked={enabled}
            onChange={(e) => {
              if (e.target.checked) {
                setConfirmEnableAutomation(true);
              } else {
                saveAutomationConfig({ enabled: false });
              }
            }}
          />
        </div>

        <div className={`${INNER_CARD} !py-2 sm:!py-3 min-h-[44px] flex items-center justify-between gap-2`}>
          <div className="min-w-0 break-words">
            <div className="font-semibold text-sm text-pb-text dark:text-white leading-tight">Dry run</div>
            <div className={`hidden sm:block text-xs ${dryRun ? 'text-pb-text2 dark:text-gray-400' : 'text-amber-700 dark:text-amber-400 font-medium'}`}>
              {dryRun ? 'On · decisions are logged, nothing moves' : 'Off · migrations are real'}
            </div>
          </div>
          <Toggle
            className="ml-0"
            label="Dry run"
            checked={dryRun}
            color="yellow"
            onChange={(e) => {
              if (!e.target.checked) {
                setConfirmDisableDryRun(true);
              } else {
                saveAutomationConfig({ dry_run: true });
              }
            }}
          />
        </div>
      </div>

      {/* Mode: what runs without asking. Acts immediately, like the switches. */}
      {/* Phones: the two modes side by side with only their names; the chosen
          mode's description sits under them, so the card stays short. */}
      <div role="radiogroup" aria-label="Automation mode" className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] sm:grid-cols-2 gap-2 sm:gap-3 mt-2 sm:mt-3">
        {modes.map(m => {
          const selected = mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => {
                if (selected) return;
                // Dropping approvals while moves are live is the one mode change that can move guests unasked.
                if (m.id === 'automatic' && enabled && !dryRun) setConfirmAutomatic(true);
                else { setConfirmAutomatic(false); saveAutomationConfig({ mode: m.id }); }
              }}
              className={`${INNER_CARD} !py-2 sm:!py-3 min-h-[44px] text-left flex items-start gap-2 transition-colors ${selected
                ? '!border-pb-accent dark:!border-pb-accent-dark ring-1 ring-pb-accent/40 dark:ring-pb-accent-dark/40'
                : 'hover:border-slate-300 dark:hover:border-slate-600'}`}
            >
              <span className={`mt-1 w-3 h-3 rounded-full border-2 shrink-0 ${selected
                ? 'border-pb-accent dark:border-pb-accent-dark bg-pb-accent dark:bg-pb-accent-dark'
                : 'border-slate-400 dark:border-slate-500'}`} />
              <span className="min-w-0">
                <span className="block font-semibold text-sm text-pb-text dark:text-white leading-tight">{m.label}</span>
                <span className="hidden sm:block text-xs text-pb-text2 dark:text-gray-400">{m.line}</span>
              </span>
            </button>
          );
        })}
      </div>
      <p className="sm:hidden mt-1.5 text-xs text-pb-text2 dark:text-gray-400">{modes.find(m => m.id === mode)?.line}</p>

      {confirmAutomatic && (
        <div className={`${BANNER_WARN} mt-3 flex-wrap text-sm`} role="group" aria-label="Confirm automatic mode">
          <AlertTriangle size={16} className="shrink-0" />
          <span className="flex-1 min-w-[12rem]">Switch to Automatic? Automation is on and dry run is off, so every move that passes the rules will run without asking you first.</span>
          {unsavedNote}
          <div className="flex gap-2">
            <button type="button" data-confirm-cancel onClick={() => setConfirmAutomatic(false)} className={`${TAP_TARGET} ${BTN_SECONDARY} !px-3 !py-1.5`}>Keep asking me</button>
            <button type="button" onClick={() => { saveAutomationConfig({ mode: 'automatic' }); setConfirmAutomatic(false); }} className={`${TAP_TARGET} ${BTN_DANGER} !px-3 !py-1.5`}>Switch to Automatic</button>
          </div>
        </div>
      )}

      {mode === 'semi' && (
        <ApprovalQueue
          queue={automationStatus?.approval_queue}
          dryRun={dryRun}
          canMigrate={canMigrate}
          nodes={nodes}
          onChanged={fetchAutomationStatus}
        />
      )}

      {/* Confirmations for the two switches that act immediately */}
      {confirmEnableAutomation && (
        <div className="mt-3">
          <div className="bg-orange-50 dark:bg-orange-900/20 border border-orange-300 dark:border-orange-700 rounded-lg p-4">
            <div className="flex items-start gap-3">
              <AlertTriangle size={20} className="text-orange-700 dark:text-orange-400 shrink-0 mt-0.5" />
              <div className="flex-1">
                <div className="font-semibold text-orange-800 dark:text-orange-200 mb-1">Enable automated migrations?</div>
                {!dryRun && unsavedNote && <div className="mb-2">{unsavedNote}</div>}
                <p className="text-sm text-orange-700 dark:text-orange-300 mb-3">
                  {dryRun
                    ? 'Dry run is on, so checks will run and log what they would do; nothing moves until you turn dry run off.'
                    : mode === 'semi'
                      ? 'Evacuations and moves off overloaded nodes will run on their own; other moves wait for your approval.'
                      : 'Guests will move on their own, by your rules.'}
                </p>
                <div className="flex flex-wrap gap-2 [&>button]:whitespace-nowrap">
                  <button data-confirm-cancel
                    onClick={() => setConfirmEnableAutomation(false)}
                    className={`${TAP_TARGET} ${BTN_SECONDARY} !px-3 !py-1.5`}
                  >
                    <X size={14} />
                    Cancel
                  </button>
                  <button
                    onClick={() => {
                      saveAutomationConfig({ enabled: true });
                      setConfirmEnableAutomation(false);
                    }}
                    className={`${TAP_TARGET} ${dryRun ? BTN_PRIMARY : BTN_DANGER} !px-3 !py-1.5`}
                  >
                    <Power size={14} />
                    Enable automation
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
      {confirmDisableDryRun && (
        <div className="mt-3">
          <div className="bg-red-50 dark:bg-red-900/20 border-2 border-red-600 rounded-lg p-4">
            <div className="flex items-start gap-3">
              <AlertTriangle size={24} className="text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
              <div className="flex-1">
                <div className="font-bold text-red-800 dark:text-red-200 mb-1 text-lg">Turn off dry run?</div>
                <p className="text-sm font-semibold text-red-700 dark:text-red-300 mb-3">
                  Migrations become real: guests will actually move, by your rules.
                </p>
                {unsavedNote && <div className="mb-3">{unsavedNote}</div>}
                <div className="flex flex-wrap gap-2 [&>button]:whitespace-nowrap">
                  <button data-confirm-cancel
                    onClick={() => setConfirmDisableDryRun(false)}
                    className={`${TAP_TARGET} ${BTN_SECONDARY} !px-3 !py-1.5`}
                  >
                    <X size={14} />
                    Keep dry run
                  </button>
                  <button
                    onClick={() => {
                      saveAutomationConfig({ dry_run: false });
                      setConfirmDisableDryRun(false);
                    }}
                    className={`${TAP_TARGET} ${BTN_DANGER} !px-3 !py-1.5`}
                  >
                    <AlertTriangle size={14} />
                    Turn off dry run
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

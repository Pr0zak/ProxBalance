import { TAP_TARGET, CLOSE_BTN } from '../../utils/designTokens.js';
import { X } from '../Icons.jsx';

const { useEffect, useRef } = React;

/**
 * Frame for the node and guest detail views.
 *
 * Desktop: a panel docked to the right edge with no backdrop, so the map or
 * table beside it stays visible and clickable (clicking another node or guest
 * swaps what the panel shows). Phone: a full-height sheet over a dimmed page.
 * Escape closes it on both.
 *
 * `header` is the identity block (left of the close button), `footer` an
 * optional sticky action bar.
 */
export default function DetailPanel({ onClose, header, footer, children, label }) {
  useEffect(() => {
    // Not when something on top (Quick Search, a dialog) already handled Escape.
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (e.target?.closest?.('[data-own-escape], .pb-modal-overlay')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Keyboard and screen-reader users land in the panel when it opens, and back
  // on what opened it when it closes (if that is still on the page).
  const asideRef = useRef(null);
  const narrow = typeof window !== 'undefined' && window.innerWidth < 640;
  useEffect(() => {
    const opener = document.activeElement;
    if (asideRef.current && !asideRef.current.contains(document.activeElement)) asideRef.current.focus({ preventScroll: true });
    return () => {
      const a = document.activeElement;
      if (opener && opener !== document.body && document.contains(opener) && (!a || a === document.body)) opener.focus({ preventScroll: true });
    };
  }, []);

  return (
    <>
      <div className="fixed inset-0 z-[59] bg-black/50 sm:hidden" onClick={onClose} aria-hidden="true" />
      <aside
        ref={asideRef}
        tabIndex={-1}
        role="dialog"
        aria-label={label}
        // On phones it covers the page behind a scrim, so it is modal there:
        // Tab cycles inside it. On wider screens the page stays usable beside it.
        aria-modal={narrow ? 'true' : undefined}
        onKeyDown={(e) => {
          if (e.key !== 'Tab' || !narrow) return;
          const items = [...e.currentTarget.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(x => x.offsetParent);
          if (!items.length) return;
          const first = items[0], last = items[items.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }}
        className="fixed z-[60] focus:outline-none inset-x-0 bottom-0 top-10 rounded-t-2xl pt-1 sm:pt-0 sm:top-0 sm:left-auto sm:right-0 sm:w-[480px] sm:rounded-none flex flex-col bg-pb-surface dark:bg-slate-900 border-t sm:border-t-0 sm:border-l border-pb-border dark:border-slate-700 shadow-2xl"
      >
        <div className="flex items-center gap-2 px-4 sm:px-5 py-3 border-b border-pb-border dark:border-slate-700 shrink-0">
          <div className="flex-1 min-w-0">{header}</div>
          <button
            onClick={onClose}
            className={CLOSE_BTN}
            aria-label="Close"
          >
            <X size={20} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto overscroll-contain px-4 sm:px-5 py-4 space-y-4">
          {children}
        </div>
        {footer && (
          <div className="shrink-0 border-t border-pb-border dark:border-slate-700 px-4 sm:px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            {footer}
          </div>
        )}
      </aside>
    </>
  );
}

/** 1h / 6h / 24h / 7d chips shared by both panels' charts. */
export const PANEL_PERIODS = [
  { id: '1h', label: '1h', hours: 1 },
  { id: '6h', label: '6h', hours: 6 },
  { id: '24h', label: '24h', hours: 24 },
  { id: '7d', label: '7d', hours: 168 },
];

export function PeriodChips({ value, onChange }) {
  return (
    <div role="group" aria-label="Period" className="flex items-center gap-0.5 rounded-lg bg-pb-surface2 dark:bg-slate-800 p-0.5">
      {PANEL_PERIODS.map(p => (
        <button
          key={p.id}
          type="button"
          aria-pressed={value === p.id}
          onClick={() => onChange(p.id)}
          className={`${TAP_TARGET} px-2 py-0.5 text-[11px] font-medium rounded-md transition-colors ${
            value === p.id ? 'bg-blue-600 text-white' : 'text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'
          }`}
        >
          {p.label}
        </button>
      ))}
    </div>
  );
}

/** Label/value row for the facts lists at the bottom of each panel. */
export function FactRow({ label, children }) {
  return (
    // Centred: values holding 44 px tap targets (tag chips, Exempt) would
    // otherwise sit well below their label.
    <div className="flex items-center justify-between gap-4 py-2 border-b border-pb-border dark:border-slate-700/70 last:border-b-0 text-[13px]">
      <span className="shrink-0 text-pb-text2 dark:text-gray-400">{label}</span>
      <div className="min-w-0 text-right text-pb-text dark:text-gray-200">{children}</div>
    </div>
  );
}

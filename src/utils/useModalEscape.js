const { useEffect } = React;

/**
 * Escape closes the top-most modal, for every modal built on MODAL_OVERLAY.
 *
 * Each modal already closes when its overlay is clicked, and the ones that
 * must not be dismissed mid-action (an update or a migration in flight) guard
 * that click themselves. Escape therefore sends the same click to the top
 * overlay instead of each modal carrying its own key handler, so the two ways
 * of backing out can never disagree. Mount once, in the app root.
 *
 * A dialog that handles Escape itself (Quick Search closes on mousedown, not
 * click) carries `data-own-escape`; key events from inside it are left alone.
 */
export function useModalEscape() {
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (e.target?.closest?.('[data-own-escape]')) return;
      const overlays = document.querySelectorAll('.pb-modal-overlay:not([data-own-escape])');
      const top = overlays[overlays.length - 1];
      if (!top) return;
      // Handled here: a panel underneath must not close as well.
      e.stopPropagation();
      top.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const visible = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);

/**
 * Focus for every modal built on MODAL_OVERLAY: when one opens, focus moves
 * into it; Tab and Shift+Tab stay inside the top one; when it closes, focus
 * goes back to the control that opened it. Overlays marked data-own-escape
 * (Quick Search) manage their own focus. Mount once, in the app root.
 */
export function useModalFocus() {
  useEffect(() => {
    const openers = new Map();
    const topOverlay = () => {
      const all = document.querySelectorAll('.pb-modal-overlay:not([data-own-escape])');
      return all[all.length - 1] || null;
    };
    const onAdded = (ov) => {
      openers.set(ov, document.activeElement);
      // Let the dialog render its contents first.
      requestAnimationFrame(() => {
        if (!document.contains(ov) || ov.contains(document.activeElement)) return;
        const dialog = ov.querySelector('[role=dialog]') || ov;
        const first = [...dialog.querySelectorAll(FOCUSABLE)].find(visible);
        if (first) first.focus();
        else { dialog.setAttribute('tabindex', '-1'); dialog.focus(); }
      });
    };
    const focusFirstIn = (el) => {
      const dialog = el.querySelector('[role=dialog]') || el;
      const first = [...dialog.querySelectorAll(FOCUSABLE)].find(visible);
      if (first) first.focus();
    };
    const onRemoved = (ov) => {
      const back = openers.get(ov);
      openers.delete(ov);
      const top = topOverlay();
      // Back to the control that opened it: on the page, or inside the dialog
      // still open underneath (Confirm evacuation -> Back to the plan).
      if (back && document.contains(back) && (!top || top.contains(back))) back.focus();
      else if (top && !top.contains(document.activeElement)) focusFirstIn(top);
    };
    // Inline confirm strips ("Move now?", "Restart?"): their Cancel carries
    // data-confirm-cancel. Opening one puts focus on Cancel (the safe choice,
    // and the trigger is often disabled or gone); closing it returns focus to
    // the trigger when focus would otherwise fall to the page.
    let lastFocus = null;
    const onFocusIn = (e) => { if (!e.target.closest?.('[data-confirm-cancel]')) lastFocus = e.target; };
    const stripOpeners = new Map();
    const onStripAdded = (btn) => {
      stripOpeners.set(btn, lastFocus);
      requestAnimationFrame(() => { if (document.contains(btn)) btn.focus({ preventScroll: true }); });
    };
    const onStripRemoved = (btn) => {
      const back = stripOpeners.get(btn);
      stripOpeners.delete(btn);
      requestAnimationFrame(() => {
        const a = document.activeElement;
        if ((!a || a === document.body) && back && document.contains(back) && !back.disabled) back.focus({ preventScroll: true });
      });
    };
    const strips = (n) => (n.matches?.('[data-confirm-cancel]') ? [n] : [...(n.querySelectorAll?.('[data-confirm-cancel]') || [])]);
    const obs = new MutationObserver((muts) => {
      muts.forEach(m => {
        m.addedNodes.forEach(n => {
          if (n.nodeType !== 1) return;
          const list = n.matches?.('.pb-modal-overlay') ? [n] : [...(n.querySelectorAll?.('.pb-modal-overlay') || [])];
          list.filter(o => !o.hasAttribute('data-own-escape')).forEach(onAdded);
          strips(n).forEach(onStripAdded);
        });
        m.removedNodes.forEach(n => {
          if (n.nodeType !== 1) return;
          const list = n.matches?.('.pb-modal-overlay') ? [n] : [...(n.querySelectorAll?.('.pb-modal-overlay') || [])];
          list.forEach(onRemoved);
          strips(n).forEach(onStripRemoved);
        });
      });
    });
    obs.observe(document.body, { childList: true, subtree: true });
    const onKey = (e) => {
      if (e.key !== 'Tab') return;
      // A dialog with its own keys (Quick Search) traps Tab itself, above any modal.
      if (e.target?.closest?.('[data-own-escape]')) return;
      const ov = topOverlay();
      if (!ov) return;
      const items = [...ov.querySelectorAll(FOCUSABLE)].filter(visible);
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      const inside = ov.contains(document.activeElement);
      if (!inside) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => { obs.disconnect(); document.removeEventListener('keydown', onKey, true); document.removeEventListener('focusin', onFocusIn, true); };
  }, []);
}

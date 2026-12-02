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

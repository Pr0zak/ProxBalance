/**
 * setInterval that skips its turn while the tab is hidden and runs once when
 * the tab is shown again after a skipped turn.
 * @returns {Function} stop
 */
export function pollWhileVisible(fn, ms, doc = document) {
  let missed = false;
  const id = setInterval(() => {
    if (doc.visibilityState === 'hidden') { missed = true; return; }
    fn();
  }, ms);
  const onVisible = () => {
    if (doc.visibilityState === 'hidden' || !missed) return;
    missed = false;
    fn();
  };
  doc.addEventListener('visibilitychange', onVisible);
  return () => { clearInterval(id); doc.removeEventListener('visibilitychange', onVisible); };
}

/**
 * localStorage that never throws. Storage can be blocked (privacy settings,
 * some embedded browsers) or full; the app then simply forgets preferences
 * instead of failing to start.
 */
export function lsGet(key) {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

export function lsSet(key, value) {
  try { window.localStorage.setItem(key, value); } catch { /* not saved */ }
}

export function lsRemove(key) {
  try { window.localStorage.removeItem(key); } catch { /* nothing to remove */ }
}

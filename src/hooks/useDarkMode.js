import { lsGet, lsSet, lsRemove } from '../utils/storage.js';
const { useState, useEffect } = React;

/**
 * Dark/light mode toggle. Toggles the `dark` class on document.documentElement
 * so Tailwind's class-based dark mode (configured via `darkMode: 'class'` in
 * tailwind.config.js) responds. Persists to localStorage. Defaults to dark
 * (the historical behavior of this app).
 */
export function useDarkMode() {
  const [darkMode, setDarkMode] = useState(() => {
    const saved = lsGet('darkMode');
    if (saved === 'true') return true;
    if (saved === 'false') return false;
    return true; // default
  });

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) root.classList.add('dark');
    else root.classList.remove('dark');
    // The phone's browser bar matches the page.
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', darkMode ? '#0B1220' : '#F4F6FA');
    lsSet('darkMode', String(darkMode));
  }, [darkMode]);

  const toggleDarkMode = () => setDarkMode(d => !d);

  return { darkMode, setDarkMode, toggleDarkMode };
}

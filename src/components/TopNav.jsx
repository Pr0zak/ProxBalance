import { ProxBalanceLogo, RefreshCw, GitHub, Sun, Moon, Search } from './Icons.jsx';
import {
  TOP_NAV, NAV_TAB, NAV_TAB_ACTIVE, NAV_TAB_INACTIVE,
  CONNECTION_BADGE_ONLINE, CONNECTION_BADGE_OFFLINE, CONNECTION_BADGE_IDLE, BTN_ICON
} from '../utils/designTokens.js';
import { useNow, describeDataAge, DATA_AGE_TONE } from '../utils/dataAge.js';

const TABS = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'insights', label: 'Insights' },
  { id: 'automation', label: 'Automation' },
  { id: 'settings', label: 'Settings' },
];

export default function TopNav({
  currentPage, setCurrentPage,
  darkMode, toggleDarkMode,
  connected, collectedAt, collectionIntervalMin,
  onRefresh, refreshing,
  systemInfo, onShowUpdate,
  automationStatus,
  onOpenSearch,
  viewMode, onViewMode,
}) {
  const outsideWindow = connected
    && automationStatus?.enabled
    && (automationStatus.state?.current_window || '').toLowerCase().startsWith('outside');
  // Age of the data itself (backend collection time), not of the last fetch.
  const now = useNow(30000);
  const dataAge = describeDataAge(collectedAt, collectionIntervalMin, now);

  return (
    <nav className={TOP_NAV} aria-label="Main">
      {/* Skip past the top bar's controls. Not a #main link: the hash is the router. */}
      <a
        href="#main"
        onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-[90] focus:px-3 focus:py-2 focus:rounded-lg focus:bg-blue-600 focus:text-white focus:text-sm"
      >
        Skip to content
      </a>
      <div className="max-w-screen-2xl mx-auto px-4">
        <div className="flex items-center justify-between h-14">
          {/* Logo + version */}
          <div className="flex items-center gap-2 shrink-0">
            <ProxBalanceLogo size={28} />
            <span className="text-lg hidden sm:inline">
              <span className="font-light text-pb-text dark:text-gray-300">Prox</span>
              <span className="font-extrabold text-blue-600 dark:text-blue-400">Balance</span>
            </span>
            {systemInfo?.version && (
              <button
                onClick={onShowUpdate}
                className="hidden md:inline-flex items-center text-[11px] font-mono px-1.5 py-0.5 rounded text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200 hover:bg-pb-surface2 dark:hover:bg-slate-700/40 transition-colors"
                title={systemInfo.on_release
                  ? `Running ${systemInfo.version} (${systemInfo.commit || ''}) on ${systemInfo.branch || 'main'}`
                  : `Running ${systemInfo.commit || systemInfo.current_version || systemInfo.version} on ${systemInfo.branch || 'main'} — ahead of tag ${systemInfo.version}`}
              >
                {systemInfo.version}{!systemInfo.on_release && <span className="text-pb-text3 dark:text-pb-text3-dark">+</span>}
              </button>
            )}
          </div>

          {/* Center tabs */}
          {/* Hidden on phones — MobileTabBar handles navigation there */}
          <div className="hidden sm:flex items-center gap-0 overflow-x-auto">
            {TABS.map(tab => {
              const active = (currentPage === 'simple' ? 'dashboard' : currentPage) === tab.id;
              const href = tab.id === 'dashboard' ? (viewMode === 'simple' ? '#/overview' : '#/dashboard') : `#/${tab.id}`;
              return (
                // Links, so Ctrl-click and "open in new tab" work; a plain click
                // still goes through the page's own navigation (unsaved-change guard).
                <a
                  key={tab.id}
                  href={href}
                  aria-current={active ? 'page' : undefined}
                  onClick={(e) => {
                    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    setCurrentPage(tab.id);
                  }}
                  className={`${NAV_TAB} ${active ? NAV_TAB_ACTIVE : NAV_TAB_INACTIVE}`}
                >
                  {tab.label}
                </a>
              );
            })}
          </div>

          {/* Right side */}
          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {/* Overview / Detailed: which dashboard this browser opens (ids stay simple / full) */}
            {/* Only where it applies: on other pages it would claim a state ("Detailed") that isn't shown. */}
            {onViewMode && (currentPage === 'simple' || currentPage === 'dashboard') && (
              <div role="group" aria-label="Dashboard view" className="flex items-center p-0.5 rounded-lg border border-pb-border dark:border-slate-700 bg-pb-surface2 dark:bg-slate-800/60 text-xs">
                {[['simple', 'Overview'], ['full', 'Detailed']].map(([id, label]) => {
                  const on = (currentPage === 'simple' ? 'simple' : 'full') === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={on}
                      onClick={() => onViewMode(id)}
                      title={id === 'simple' ? 'Widgets you pick and arrange: gauges, charts, the map, what needs attention' : 'Everything: scores, charts, map and tables'}
                      className={`px-2 sm:px-2.5 py-1 min-h-[44px] sm:min-h-0 rounded-md transition-colors ${on ? 'bg-blue-600 text-white' : 'text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200'}`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            )}
            {/* Update available */}
            {systemInfo?.updates_available && (
              <button
                onClick={onShowUpdate}
                className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-yellow-50 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-400 border border-yellow-300 dark:border-yellow-700/30 hover:bg-yellow-50 dark:hover:bg-yellow-900/50 transition-colors"
                title={`Update available: ${systemInfo.latest_version || 'new version'}`}
              >
                <RefreshCw size={12} />
                Update
              </button>
            )}

            {/* Connection / window badge — Disconnected wins, then Outside window, then Connected */}
            {!connected ? (
              <span className={`hidden sm:inline-flex ${CONNECTION_BADGE_OFFLINE}`}>
                <span className="w-1.5 h-1.5 rounded-full bg-red-400" />
                Disconnected
              </span>
            ) : outsideWindow ? (
              <span
                className={`hidden sm:inline-flex ${CONNECTION_BADGE_IDLE}`}
                title="Outside any configured migration window — scheduled auto-migration runs will exit early until the next window opens"
              >
                <Moon size={10} />
                Outside window
              </span>
            ) : (
              <span className={`hidden lg:inline-flex ${CONNECTION_BADGE_ONLINE}`}>
                <span className="w-1.5 h-1.5 rounded-full bg-green-400" />
                Connected
              </span>
            )}

            {/* Data age — amber past 2x the collection interval, red past 3x */}
            {dataAge && (
              <span
                className={`${dataAge.tone === 'ok' ? 'hidden 2xl:inline' : 'hidden lg:inline font-medium'} text-xs whitespace-nowrap ${DATA_AGE_TONE[dataAge.tone]}`}
                title={dataAge.title}
              >
                {dataAge.label}
              </span>
            )}

            {/* Quick search (also Ctrl+K / Cmd+K and "/") */}
            {onOpenSearch && (
              <button onClick={onOpenSearch} className={BTN_ICON} title="Search (Ctrl+K)" aria-label="Search" aria-keyshortcuts="Control+K Meta+K /">
                <Search size={16} />
              </button>
            )}

            {/* Refresh */}
            <button onClick={onRefresh} className={BTN_ICON} title="Refresh" aria-label="Refresh cluster data">
              <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />
            </button>

            {/* GitHub */}
            <a
              href="https://github.com/Pr0zak/ProxBalance"
              aria-label="ProxBalance on GitHub"
              target="_blank"
              rel="noopener noreferrer"
              className={`${BTN_ICON} hidden lg:flex`}
              title="GitHub"
            >
              <GitHub size={16} />
            </a>

            {/* Dark/Light mode toggle */}
            {toggleDarkMode && (
              <button
                onClick={toggleDarkMode}
                className={BTN_ICON}
                title={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
                aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              >
                {darkMode ? <Sun size={16} className="text-yellow-700 dark:text-yellow-400" /> : <Moon size={16} />}
              </button>
            )}
          </div>
        </div>
      </div>
    </nav>
  );
}

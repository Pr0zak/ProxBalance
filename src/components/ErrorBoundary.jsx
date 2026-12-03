import { GLASS_CARD, BTN_PRIMARY, BTN_SECONDARY, TAP_TARGET } from '../utils/designTokens.js';

/**
 * Error Boundary component — catches render errors in child components
 * and displays a fallback UI instead of a white screen.
 */
const { Component } = React;

class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('ErrorBoundary caught:', error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      // Plain words first; the technical message is there for a bug report.
      // A saved Overview layout or a bookmarked page can cause the same crash
      // on every reload, so there are ways out besides Reload.
      const resetLayout = () => {
        // The layout and each card's own settings (pb.simple.*), so a bad card setting goes too.
        try {
          Object.keys(localStorage).filter(k => k === 'pb.simpleLayout' || k.startsWith('pb.simple.')).forEach(k => localStorage.removeItem(k));
        } catch { /* nothing to reset */ }
        window.location.hash = '#/overview';
        window.location.reload();
      };
      // Only the Overview's layout can be reset; on other pages that button would not help.
      const onOverview = /^#\/?(overview|simple)?$/.test(window.location.hash || '');
      return (
        <div className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100 dark:from-gray-900 dark:to-gray-950 flex items-center justify-center p-4">
          <div role="alert" className={`${GLASS_CARD} max-w-lg w-full`}>
            <h2 className="text-xl font-bold text-pb-text dark:text-white mb-2">This page couldn't be shown</h2>
            <p className="text-sm text-pb-text2 dark:text-gray-400 mb-4">
              ProxBalance hit a problem drawing it. Your cluster and settings are not affected. Reload to try again;
              if it keeps happening, {onOverview ? "reset this browser's Overview layout or " : ''}open Diagnostics.
            </p>
            <div className="flex flex-wrap gap-2 mb-4">
              <button type="button" onClick={() => window.location.reload()} className={`${BTN_PRIMARY} ${TAP_TARGET}`}>Reload</button>
              {onOverview && <button type="button" onClick={resetLayout} className={`${BTN_SECONDARY} ${TAP_TARGET}`}>Reset Overview layout</button>}
              <a href="#/settings/diagnostics" onClick={() => setTimeout(() => window.location.reload(), 0)} className={`${BTN_SECONDARY} ${TAP_TARGET}`}>Open Diagnostics</a>
            </div>
            <details className="text-xs text-pb-text2 dark:text-gray-400">
              <summary className="cursor-pointer">Technical detail</summary>
              <p className="mt-1 font-mono break-words">{this.state.error?.message || 'Unknown error'}</p>
            </details>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default ErrorBoundary;

import { GLASS_CARD, iconBadge, ICON, TAP_TARGET } from '../../utils/designTokens.js';
import { Server, Settings } from '../Icons.jsx';
import NodeSummaryTable from './NodeSummaryTable.jsx';
import TabBar from '../TabBar.jsx';
import GuestsTable from './GuestsTable.jsx';
import ClusterMap from './ClusterMap.jsx';
import NodeStatusSection from './NodeStatusSection.jsx';
import MigrationRecommendationsSection from './MigrationRecommendationsSection.jsx';
import ClusterHealthChart, { ChartPeriodBar } from './ClusterHealthChart.jsx';

const { useState, useEffect, useRef } = React;

const ALL_TABS = [
  { id: 'table',           label: 'Nodes',       promoteKey: null   },
  { id: 'guests',          label: 'Guests',      promoteKey: null   },
  { id: 'map',             label: 'Map',         promoteKey: 'map'    },
  { id: 'charts',          label: 'Charts',      promoteKey: 'charts' },
  { id: 'recommendations', label: 'Suggestions', promoteKey: 'recs'   },
];

// Internal tab ids ↔ URL slugs
const TAB_TO_URL = { table: 'nodes', guests: 'guests', map: 'map', charts: 'charts', recommendations: 'suggestions' };
const URL_TO_TAB = Object.fromEntries(Object.entries(TAB_TO_URL).map(([k, v]) => [v, k]));

const PROMOTABLE = [
  { key: 'recs',   label: 'Suggestions' },
  { key: 'map',    label: 'Map' },
  { key: 'charts', label: 'Charts' },
];

/**
 * Unified Cluster section — one card with three tabs (Table / Map / Charts).
 * Each tab renders the existing per-view component in embedded mode (no inner
 * header — its toolbar controls remain).
 */
export default function ClusterSection(props) {
  const promoted = props.promotedSections || {};
  const setPromoted = props.setPromotedSections || (() => {});
  const recCount = Array.isArray(props.recommendations) ? props.recommendations.length : 0;

  // Filter out tabs whose content was promoted to a standalone section
  const TABS = ALL_TABS
    .filter(t => !t.promoteKey || !promoted[t.promoteKey])
    .map(t => t.id === 'recommendations'
      ? { ...t, badge: recCount > 0 ? recCount : null }
      : t);

  // The URL (#/dashboard/<slug>) wins when present; otherwise fall back to the
  // last tab this browser used.
  const [storedTab, setStoredTab] = useState(() => localStorage.getItem('clusterSectionTab') || 'table');
  const routed = props.routeTab ? URL_TO_TAB[props.routeTab] : null;
  const activeTab = routed || storedTab;
  const effectiveTab = TABS.find(t => t.id === activeTab) ? activeTab : 'table';
  const setTab = (id) => {
    setStoredTab(id);
    localStorage.setItem('clusterSectionTab', id);
    props.onRouteTab?.(TAB_TO_URL[id] || id);
  };

  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const menuRef = useRef(null);
  useEffect(() => {
    if (!layoutMenuOpen) return;
    const handler = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) setLayoutMenuOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [layoutMenuOpen]);

  // Lazy-load Chart.js when Charts tab becomes active (mirrors index.jsx).
  useEffect(() => {
    if (effectiveTab === 'charts' && props.loadChartJs && !props.chartJsLoaded) {
      props.loadChartJs();
    }
  }, [effectiveTab, props.chartJsLoaded]);

  return (
    <div id="cluster-section" className={`${GLASS_CARD} scroll-mt-16`}>
      <div className="flex items-center justify-between gap-3 mb-2">
        <div className="flex items-center gap-3">
          <div className={iconBadge('teal', 'cyan')}>
            <Server size={ICON.section} className="text-pb-text dark:text-white" />
          </div>
          <h2 className="text-xl font-bold text-pb-text dark:text-white">Cluster</h2>
        </div>
        <div className="relative" ref={menuRef}>
          <button
            onClick={() => setLayoutMenuOpen(o => !o)}
            onKeyDown={(e) => { if (e.key === 'Escape') setLayoutMenuOpen(false); }}
            aria-expanded={layoutMenuOpen}
            className={`${TAP_TARGET} min-w-[44px] sm:min-w-0 inline-flex items-center justify-center p-1.5 rounded-lg bg-white dark:bg-slate-800/60 border border-pb-border dark:border-slate-700/50 text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-200 hover:bg-pb-surface2/60 dark:hover:bg-slate-700/40`}
            title="Layout — show a tab as its own section"
            aria-label="Section layout"
          >
            <Settings size={14} />
          </button>
          {layoutMenuOpen && (
            <div onKeyDown={(e) => { if (e.key === 'Escape') { setLayoutMenuOpen(false); menuRef.current?.querySelector('button')?.focus(); } }} className="absolute right-0 mt-2 w-64 bg-white dark:bg-slate-800 border border-pb-border dark:border-slate-700 rounded-lg shadow-xl z-20 p-3">
              <div className="text-xs uppercase tracking-wider text-pb-text2 dark:text-pb-text3-dark mb-2">Show as standalone section</div>
              {PROMOTABLE.map(p => (
                <label key={p.key} className="flex items-center gap-2 py-1.5 text-sm text-pb-text dark:text-gray-200 cursor-pointer hover:bg-pb-surface2/60 dark:hover:bg-slate-700/40 rounded px-2 -mx-2">
                  <input
                    type="checkbox"
                    checked={!!promoted[p.key]}
                    onChange={(e) => setPromoted({ ...promoted, [p.key]: e.target.checked })}
                    className="w-4 h-4"
                  />
                  {p.label}
                </label>
              ))}
              <div className="text-[11px] text-pb-text2 dark:text-pb-text3-dark mt-2">When checked, the tab moves to its own collapsible section below.</div>
            </div>
          )}
        </div>
      </div>

      {/* Wraps onto a second line on phones instead of hiding tabs off-screen */}
      <TabBar tabs={TABS} active={effectiveTab} onChange={setTab} className="mb-3 -mx-1" />

      {effectiveTab === 'table' && (
        <NodeSummaryTable
          embedded
          data={props.data}
          nodeScores={props.nodeScores}
          onNodeClick={props.setSelectedNode}
          onGuestClick={props.setSelectedGuestDetails}
          canMigrate={props.canMigrate}
          canEditTags={props.canEditTags}
          guestProfiles={props.guestProfiles}
          handleRemoveTag={props.handleRemoveTag}
          setTagModalGuest={props.setTagModalGuest}
          setShowTagModal={props.setShowTagModal}
          nodeRoleMap={props.nodeRoleMap}
          recommendations={props.recommendations}
          guestRecMap={props.guestRecMap}
          setConfirmMigration={props.setConfirmMigration}
          maintenanceNodes={props.maintenanceNodes}
          recommendationData={props.recommendationData}
          thresholds={props.thresholds}
        />
      )}
      {effectiveTab === 'guests' && (
        <GuestsTable
          data={props.data}
          onGuestClick={props.setSelectedGuestDetails}
          canMigrate={props.canMigrate}
          canEditTags={props.canEditTags}
          guestProfiles={props.guestProfiles}
          handleRemoveTag={props.handleRemoveTag}
          setTagModalGuest={props.setTagModalGuest}
          setShowTagModal={props.setShowTagModal}
          guestRecMap={props.guestRecMap}
          setConfirmMigration={props.setConfirmMigration}
          skippedGuests={props.recommendationData?.skipped_guests}
        />
      )}
      {effectiveTab === 'map' && (
        <ClusterMap
          embedded
          thresholds={props.thresholds}
          data={props.data}
          showPoweredOffGuests={props.showPoweredOffGuests}
          setShowPoweredOffGuests={props.setShowPoweredOffGuests}
          clusterMapViewMode={props.clusterMapViewMode}
          setClusterMapViewMode={props.setClusterMapViewMode}
          maintenanceNodes={props.maintenanceNodes}
          nodeRoleMap={props.nodeRoleMap}
          setSelectedNode={props.setSelectedNode}
          setSelectedGuestDetails={props.setSelectedGuestDetails}
          guestsMigrating={props.guestsMigrating}
          migrationProgress={props.migrationProgress}
          completedMigrations={props.completedMigrations}
          nodeScores={props.nodeScores}
          recommendations={props.recommendations}
          approvalQueue={props.automationStatus?.mode === 'semi' ? props.automationStatus.approval_queue : null}
          canMigrate={props.canMigrate}
          setConfirmMigration={props.setConfirmMigration}
        />
      )}
      {effectiveTab === 'charts' && (
        <>
          <ChartPeriodBar />
          <ClusterHealthChart hidePeriod scoreHistory={props.scoreHistory} migrationHistory={props.migrationHistory} fetchScoreHistory={props.fetchScoreHistory} />
          <NodeStatusSection
          embedded
          migrationHistory={props.migrationHistory}
          data={props.data}
          recommendationData={props.recommendationData}
          recommendations={props.recommendations}
          nodeGridColumns={props.nodeGridColumns}
          setNodeGridColumns={props.setNodeGridColumns}
          chartPeriod={props.chartPeriod}
          setChartPeriod={props.setChartPeriod}
          nodeScores={props.nodeScores}
          thresholds={props.thresholds}
          chartJsLoaded={props.chartJsLoaded}
          loadChartJs={props.loadChartJs}
        />
        </>
      )}
      {effectiveTab === 'recommendations' && (
          <MigrationRecommendationsSection
            embedded
            data={props.data}
            recommendations={props.recommendations}
            loadingRecommendations={props.loadingRecommendations}
            generateRecommendations={props.generateRecommendations}
            recommendationData={props.recommendationData}
            penaltyConfig={props.penaltyConfig}
            collapsedSections={props.collapsedSections}
            setCollapsedSections={props.setCollapsedSections}
            toggleSection={props.toggleSection}
            canMigrate={props.canMigrate}
            migrationStatus={props.migrationStatus}
            setMigrationStatus={props.setMigrationStatus}
            completedMigrations={props.completedMigrations}
            guestsMigrating={props.guestsMigrating}
            migrationProgress={props.migrationProgress}
            cancelMigration={props.cancelMigration}
            trackMigration={props.trackMigration}
            openRunPlan={props.openRunPlan}
            setConfirmMigration={props.setConfirmMigration}
            setCurrentPage={props.setCurrentPage}
            setOpenPenaltyConfigOnAutomation={props.setOpenPenaltyConfigOnAutomation}
            nodeScores={props.nodeScores}
            API_BASE={props.API_BASE}
            automationStatus={props.automationStatus}
            automationConfig={props.automationConfig}
          />
      )}
    </div>
  );
}

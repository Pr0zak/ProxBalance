import ErrorBoundary from './components/ErrorBoundary.jsx';
import SettingsPage from './components/SettingsPage.jsx';
import AutomationPage from './components/AutomationPage.jsx';
import SystemModals from './components/dashboard/SystemModals.jsx';
import InsightsPage from './components/InsightsPage.jsx';
import DashboardPage from './components/DashboardPage.jsx';
import TopNav from './components/TopNav.jsx';
import SimpleView from './components/SimpleView.jsx';
import QuickSearch from './components/QuickSearch.jsx';
import useIsMobile from './utils/useIsMobile.js';
import { formatLocalTime, getTimezoneAbbr, parseTimestamp } from './utils/formatters.js';
import { useUIState } from './hooks/useUIState.js';
import { useDarkMode } from './hooks/useDarkMode.js';
import { useAuth } from './hooks/useAuth.js';
import { useConfig } from './hooks/useConfig.js';
import { useClusterData } from './hooks/useClusterData.js';
import { useRecommendations } from './hooks/useRecommendations.js';
import { useAIRecommendations } from './hooks/useAIRecommendations.js';
import { useMigrations } from './hooks/useMigrations.js';
import { useAutomation } from './hooks/useAutomation.js';
import { pollWhileVisible } from './utils/polling.js';
import { useEvacuation } from './hooks/useEvacuation.js';
import { useUpdates } from './hooks/useUpdates.js';
import {
  AlertCircle, RefreshCw, Info, Sun, Moon, Settings, X, ProxBalanceLogo,
  Activity, Clock, HelpCircle, CheckCircle, XCircle
} from './components/Icons.jsx';
import RunPlanModal from './components/dashboard/recommendations/insights/RunPlanModal.jsx';
import { API_BASE, RECOMMENDATIONS_REFRESH_INTERVAL, AUTOMATION_STATUS_REFRESH_INTERVAL } from './utils/constants.js';
import { GLASS_CARD, BTN_PRIMARY, BTN_SECONDARY, BTN_DANGER, BTN_ICON, ICON, PAGE_BG, TAP_TARGET } from './utils/designTokens.js';
import MobileTabBar from './components/MobileTabBar.jsx';
import { useModalEscape, useModalFocus } from './utils/useModalEscape.js';
import { Toaster, notifyError } from './components/Toast.jsx';
import { AppStatusContext } from './components/AppStatus.jsx';
import { scrollBehavior } from './utils/motion.js';

const { useState, useEffect, useRef } = React;

const ProxmoxBalanceManager = () => {
  const isMobile = useIsMobile(640);

  // Initialize hooks
  const { darkMode, toggleDarkMode } = useDarkMode();
  const ui = useUIState();
  const auth = useAuth(API_BASE);
  // Action errors (saves, restarts, migrations, tag changes) go to toasts.
  // cluster.error / the Connected badge are reserved for /api/analyze failures.
  const automation = useAutomation(API_BASE, { setError: notifyError });
  const evacuation = useEvacuation({ saveAutomationConfig: automation.saveAutomationConfig, automationConfig: automation.automationConfig });
  const configHook = useConfig(API_BASE, { setError: notifyError });
  const updates = useUpdates(API_BASE, { setError: notifyError });
  const cluster = useClusterData(API_BASE, {
    setTokenAuthError: auth.setTokenAuthError,
    checkPermissions: auth.checkPermissions,
    autoRefreshInterval: configHook.autoRefreshInterval
  });
  const recs = useRecommendations(API_BASE, {
    data: cluster.data,
    maintenanceNodes: evacuation.maintenanceNodes
  });
  const ai = useAIRecommendations(API_BASE, {
    data: cluster.data,
    setError: notifyError
  });
  const migrations = useMigrations(API_BASE, {
    setData: cluster.setData,
    setError: notifyError,
    fetchGuestLocations: cluster.fetchGuestLocations
  });

  // Initialize on mount
  useEffect(() => {
    // Theme is managed by useDarkMode (reads localStorage, applies the
    // `dark` class). Do not force it here — that overrode the user's
    // light-mode choice on every mount.
    configHook.fetchConfig().then(cfg => {
      if (cfg) {
        ai.initFromConfig(cfg);
        auth.setProxmoxTokenId(cfg.proxmox_api_token_id || '');
        auth.setProxmoxTokenSecret(cfg.proxmox_api_token_secret || '');
      }
    });
    updates.fetchSystemInfo();
    automation.fetchAutomationStatus();
    automation.fetchAutomationConfig();
    automation.fetchRunHistory();
    automation.fetchMigrationHistory();
    auth.checkPermissions();
    configHook.fetchPenaltyConfig();
    configHook.fetchMigrationSettings();
  }, []);

  // Hide splash screen when data loads
  useEffect(() => {
    if (cluster.data) {
      const splashScreen = document.getElementById('loading-screen');
      if (splashScreen) {
        splashScreen.classList.add('hidden');
        setTimeout(() => { splashScreen.style.display = 'none'; }, 500);
      }
    }
  }, [cluster.data]);

  // Auto-refresh automation status every 10 seconds
  useEffect(() => pollWhileVisible(() => automation.fetchAutomationStatus(), AUTOMATION_STATUS_REFRESH_INTERVAL), []);
  // The run history only changes when a run ends, which the status reports.
  const lastRunKey = automation.automationStatus ? JSON.stringify(automation.automationStatus.state?.last_run ?? null) : null;
  const seenRunKey = useRef(null);
  useEffect(() => {
    if (lastRunKey === null) return;
    if (seenRunKey.current !== null) automation.fetchRunHistory();
    seenRunKey.current = lastRunKey;
  }, [lastRunKey]);

  // Auto-fetch on initial data load
  useEffect(() => { cluster.fetchAnalysis(); }, []);

  // Once data is on screen a failed refresh would otherwise only turn the
  // badge red; say what failed and that the page shows the last data.
  useEffect(() => {
    if (cluster.error && cluster.data) notifyError(`${String(cluster.error).replace(/\.\s*$/, '')}. Showing the last data collected.`);
  }, [cluster.error]);
  // Reload at least as often as the collector writes new data; otherwise the
  // page's copy ages past the "data is stale" threshold (2x the collection
  // interval) between reloads and flags a healthy collector.
  const collectionMs = (Number(configHook.config?.collection_interval_minutes) || 0) * 60000;
  const dataRefreshMs = collectionMs > 0 ? Math.min(configHook.autoRefreshInterval, collectionMs) : configHook.autoRefreshInterval;
  useEffect(() => {
    // Hidden tabs skip this; the visibility handler below reloads on return.
    const interval = setInterval(() => {
      if (document.visibilityState !== 'hidden') cluster.fetchAnalysis();
    }, dataRefreshMs);
    return () => clearInterval(interval);
  }, [dataRefreshMs]);
  // Timers are throttled while the tab or installed app is in the background,
  // so reload on return if the data is older than one refresh period.
  const collectedAtRef = useRef(null);
  collectedAtRef.current = cluster.data?.collected_at;
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const t = parseTimestamp(collectedAtRef.current)?.getTime();
      if (!t || Date.now() - t > dataRefreshMs) cluster.fetchAnalysis();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [dataRefreshMs]);

  // Auto-fetch recommendations when data or thresholds change. Wait until the
  // automation config has loaded (or failed): maintenance nodes come from it, and
  // a cache miss would otherwise generate recommendations that ignore maintenance.
  const automationConfigSettled = !!(automation.automationConfig || automation.automationConfigError);
  useEffect(() => {
    if (cluster.lastUpdate && automationConfigSettled) {
      if (!recs.loadingRecommendations) recs.fetchCachedRecommendations();
      cluster.fetchNodeScores(
        { cpu: recs.cpuThreshold, mem: recs.memThreshold, iowait: recs.iowaitThreshold },
        evacuation.maintenanceNodes
      );
    }
    // lastUpdate, not data: data also changes when only guest locations do.
  }, [cluster.lastUpdate, automationConfigSettled, recs.cpuThreshold, recs.memThreshold, recs.iowaitThreshold, evacuation.maintenanceNodes]);

  const hasData = !!cluster.data;
  const fetchRecsRef = useRef(null);  // always this render's: it sends the current thresholds
  fetchRecsRef.current = recs.fetchCachedRecommendations;
  // Auto-refresh recommendations on fixed 2-minute interval
  useEffect(() => {
    if (!hasData) return undefined;
    return pollWhileVisible(() => fetchRecsRef.current(), RECOMMENDATIONS_REFRESH_INTERVAL);
  }, [hasData]);

  // Fetch guest profiles and score history when cluster data loads
  useEffect(() => {
    if (cluster.lastUpdate) {
      cluster.fetchGuestProfiles();
      cluster.fetchScoreHistory();
    }
  }, [cluster.lastUpdate]);

  // Handle auto-expansion of Penalty Config when navigating from Migration Recommendations
  useEffect(() => {
    if (ui.currentPage === 'automation' && configHook.openPenaltyConfigOnAutomation) {
      requestAnimationFrame(() => {
        ui.setCollapsedSections(prev => ({ ...prev, penaltyScoring: false }));
        setTimeout(() => {
          const penaltySection = document.getElementById('penalty-config-section');
          if (penaltySection) {
            penaltySection.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
            penaltySection.style.boxShadow = '0 0 20px rgba(59, 130, 246, 0.5)';
            setTimeout(() => { penaltySection.style.boxShadow = ''; }, 2000);
          }
        }, 200);
        setTimeout(() => { configHook.setOpenPenaltyConfigOnAutomation(false); }, 300);
      });
    }
  }, [ui.currentPage, configHook.openPenaltyConfigOnAutomation]);

  // Scroll to Proxmox API Configuration when navigating from error banner
  useEffect(() => {
    if (ui.scrollToApiConfig && ui.currentPage === 'settings') {
      ui.setSubPage('connection', 'settings');
      setTimeout(() => {
        const element = document.getElementById('proxmox-api-config');
        if (element) {
          element.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
          element.classList.add('ring-4', 'ring-red-500', 'ring-opacity-50', 'rounded-lg');
          setTimeout(() => {
            element.classList.remove('ring-4', 'ring-red-500', 'ring-opacity-50', 'rounded-lg');
          }, 3000);
        }
        ui.setScrollToApiConfig(false);
      }, 400);
    }
  }, [ui.scrollToApiConfig, ui.currentPage]);

  // Lazy load Chart.js when Node Status section is expanded
  useEffect(() => {
    if (!ui.collapsedSections.nodeStatus && !cluster.chartJsLoaded) {
      cluster.loadChartJs();
    }
  }, [ui.collapsedSections.nodeStatus]);

  // Reset guest modal collapse state when a new guest is selected
  useEffect(() => {
    if (migrations.selectedGuestDetails) {
      ui.setGuestModalCollapsed({ mountPoints: true, passthroughDisks: true });
    }
  }, [migrations.selectedGuestDetails?.vmid]);

  // Composite handleRefresh that refreshes all domains
  const handleRefresh = async () => {
    await cluster.handleRefresh();
  };

  // Composite saveSettings that gathers state from multiple hooks
  const saveSettings = async () => {
    // Collection interval is owned by Settings → Collection (its own endpoint).
    const result = await configHook.saveSettings({
      ui_refresh_interval_minutes: configHook.tempUiInterval,
      proxmox_auth_method: 'api_token',
      proxmox_api_token_id: auth.proxmoxTokenId,
      proxmox_api_token_secret: auth.proxmoxTokenSecret,
      ...ai.getSettingsPayload()
    });

    // Saving settings doesn't make the cluster data any fresher, so the
    // data-age label (driven by the backend collection time) is left alone.
    return result.success;
  };

  // Wrapper functions that pass current data
  const wrappedHandleAddTag = () => migrations.handleAddTag(cluster.data);
  const wrappedConfirmAndRemoveTag = () => migrations.confirmAndRemoveTag(cluster.data);
  const wrappedConfirmAndChangeHost = () => migrations.confirmAndChangeHost(configHook.fetchConfig);
  const wrappedCancelMigration = (vmid, targetNode) => migrations.cancelMigration(vmid, targetNode, cluster.data);
  const wrappedCheckAffinityViolations = () => migrations.checkAffinityViolations(cluster.data);
  const wrappedFetchAiRecommendations = () => ai.fetchAiRecommendations(
    { cpu: recs.cpuThreshold, mem: recs.memThreshold },
    evacuation.maintenanceNodes
  );
  const wrappedFetchGuestMigrationOptions = (vmid) => migrations.fetchGuestMigrationOptions(
    vmid,
    { cpu: recs.cpuThreshold, mem: recs.memThreshold },
    evacuation.maintenanceNodes
  );
  const wrappedFetchNodeScores = () => cluster.fetchNodeScores(
    { cpu: recs.cpuThreshold, mem: recs.memThreshold, iowait: recs.iowaitThreshold },
    evacuation.maintenanceNodes
  );

  // Load/error state of the root data hooks for deep consumers (see AppStatus.jsx).
  const appStatus = {
    automationStatusError: automation.automationStatusError,
    retryAutomationStatus: automation.fetchAutomationStatus,
    automationConfigError: automation.automationConfigError,
    retryAutomationConfig: automation.fetchAutomationConfig,
    recommendationsError: recs.recommendationsError,
    retryRecommendations: recs.fetchCachedRecommendations,
  };
  // Quick search (command palette): guest → guest panel, node → node panel
  // (both live on the Dashboard), page → navigate.
  const [searchOpen, setSearchOpen] = useState(false);
  const openFromSearch = (item) => {
    if (item.kind === 'page') { ui.setCurrentPage(item.page); return; }
    const d = cluster.data;
    const target = item.kind === 'guest' ? d?.guests?.[item.vmid] : d?.nodes?.[item.name];
    if (!target) return;
    if (ui.currentPage !== 'dashboard' && ui.setCurrentPage('dashboard') === false) return;
    if (item.kind === 'guest') {
      migrations.setSelectedNode(null);
      migrations.setSelectedGuestDetails({ ...target, currentNode: target.node });
    } else {
      migrations.setSelectedGuestDetails(null);
      migrations.setSelectedNode(target);
    }
  };
  useModalEscape();
  useModalFocus();
  const withShell = (page) => (
    <AppStatusContext.Provider value={appStatus}>
      {page}
      <QuickSearch open={searchOpen} setOpen={setSearchOpen} data={cluster.data} onSelect={openFromSearch} />
      <Toaster />
    </AppStatusContext.Provider>
  );

  // Tab title and history entries name the page.
  useEffect(() => {
    const name = { simple: 'Overview', dashboard: 'Dashboard', insights: 'Insights', automation: 'Automation', settings: 'Settings' }[ui.currentPage];
    document.title = name ? `${name} · ProxBalance` : 'ProxBalance';
  }, [ui.currentPage]);

  // The Dashboard tab opens the view this browser chose last (Simple or Full).
  const navigate = (page) => ui.setCurrentPage(page === 'dashboard' && ui.viewMode === 'simple' ? 'simple' : page);
  const navActive = ui.currentPage === 'simple' ? 'dashboard' : ui.currentPage;
  const chooseView = (mode) => {
    // Remember the choice only if the page really changed (a leave-page prompt can refuse).
    if (ui.setCurrentPage(mode === 'simple' ? 'simple' : 'dashboard')) ui.setViewMode(mode);
  };

  // Shared TopNav across all pages
  const topNav = (
    <TopNav
      currentPage={ui.currentPage}
      setCurrentPage={navigate}
      viewMode={ui.viewMode} onViewMode={chooseView}
      darkMode={darkMode}
      toggleDarkMode={toggleDarkMode}
      connected={!cluster.error}
      collectedAt={cluster.backendCollected}
      collectionIntervalMin={configHook.config?.collection_interval_minutes}
      onRefresh={handleRefresh}
      refreshing={cluster.loading}
      systemInfo={updates.systemInfo}
      onShowUpdate={() => updates.setShowUpdateModal(true)}
      automationStatus={automation.automationStatus}
      onOpenSearch={() => setSearchOpen(true)}
    />
  );

  // Run Plan modal + a "Running plan" pill — rendered on every page so the run
  // (state lives in useMigrations) is reachable after closing/navigating away.
  // The update dialog is opened from the TopNav, so mount them on every page.
  const systemModals = (
    <SystemModals
      showUpdateModal={updates.showUpdateModal} setShowUpdateModal={updates.setShowUpdateModal}
      updating={updates.updating} updateLog={updates.updateLog} setUpdateLog={updates.setUpdateLog}
      updateResult={updates.updateResult} setUpdateResult={updates.setUpdateResult} updateError={updates.updateError}
      handleUpdate={updates.handleUpdate}
      checkForUpdates={updates.checkForUpdates} checkingUpdates={updates.checkingUpdates} updateCheckError={updates.updateCheckError}
      setUpdateChannel={updates.setUpdateChannel} savingChannel={updates.savingChannel}
      systemInfo={updates.systemInfo}
      systemInfoError={updates.systemInfoError} fetchSystemInfo={updates.fetchSystemInfo}
    />
  );

  const runPlanOverlay = (
    <>
      {migrations.planModalOpen && (
        <RunPlanModal
          planCtx={migrations.planCtx}
          planRun={migrations.planRun}
          migrationProgress={migrations.migrationProgress}
          onStart={migrations.startPlanRun}
          onClose={() => migrations.setPlanModalOpen(false)}
          onDismiss={migrations.dismissPlanRun}
        />
      )}
      {migrations.planRun && !migrations.planModalOpen && (() => {
        const ss = Object.values(migrations.planRun.stepStatus || {});
        const total = ss.length;
        const done = ss.filter(s => s.status !== 'pending' && s.status !== 'running').length;
        const running = migrations.planRun.phase === 'running';
        return (
          <button
            onClick={() => migrations.setPlanModalOpen(true)}
            className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] sm:bottom-4 right-4 z-[55] flex items-center gap-2 px-3 py-2 rounded-full shadow-lg text-sm font-medium text-white bg-blue-600 hover:bg-blue-700"
            title="View the migration plan progress"
          >
            {running
              ? <><RefreshCw size={14} className="animate-spin" /> Running plan… {done}/{total}</>
              : <>{migrations.planRun.halted ? <XCircle size={14} /> : <CheckCircle size={14} />} Plan finished — view</>}
          </button>
        );
      })()}
    </>
  );

  // Settings Page
  if (ui.currentPage === 'settings') {
    return withShell(<div className={PAGE_BG}>{topNav}{runPlanOverlay}{systemModals}<SettingsPage
      setCurrentPage={ui.setCurrentPage}
      routeTab={ui.subPage} onRouteTab={(sub) => ui.setSubPage(sub, 'settings')}
      setNavGuard={ui.setNavGuard}
      systemInfo={updates.systemInfo} onShowUpdate={() => updates.setShowUpdateModal(true)}
      getAiSettingsPayload={ai.getSettingsPayload} resetAiFromConfig={ai.initFromConfig}
      tempUiInterval={configHook.tempUiInterval} setTempUiInterval={configHook.setTempUiInterval}
      aiEnabled={ai.aiEnabled} setAiEnabled={ai.setAiEnabled}
      aiProvider={ai.aiProvider} setAiProvider={ai.setAiProvider}
      openaiKey={ai.openaiKey} setOpenaiKey={ai.setOpenaiKey}
      openaiModel={ai.openaiModel} setOpenaiModel={ai.setOpenaiModel}
      anthropicKey={ai.anthropicKey} setAnthropicKey={ai.setAnthropicKey}
      anthropicModel={ai.anthropicModel} setAnthropicModel={ai.setAnthropicModel}
      localUrl={ai.localUrl} setLocalUrl={ai.setLocalUrl}
      localModel={ai.localModel} setLocalModel={ai.setLocalModel}
      localAvailableModels={ai.localAvailableModels} setLocalAvailableModels={ai.setLocalAvailableModels}
      localLoadingModels={ai.localLoadingModels} setLocalLoadingModels={ai.setLocalLoadingModels}
      backendCollected={cluster.backendCollected}
      loading={cluster.loading}
      handleRefresh={handleRefresh}
      data={cluster.data}
      config={configHook.config}
      fetchConfig={configHook.fetchConfig}
      savingCollectionSettings={configHook.savingCollectionSettings} setSavingCollectionSettings={configHook.setSavingCollectionSettings}
      collectionSettingsSaved={configHook.collectionSettingsSaved} setCollectionSettingsSaved={configHook.setCollectionSettingsSaved}
      setError={notifyError}
      automationConfig={automation.automationConfig}
      automationConfigError={automation.automationConfigError} fetchAutomationConfig={automation.fetchAutomationConfig}
      saveAutomationConfig={automation.saveAutomationConfig}
      proxmoxTokenId={auth.proxmoxTokenId} setProxmoxTokenId={auth.setProxmoxTokenId}
      proxmoxTokenSecret={auth.proxmoxTokenSecret} setProxmoxTokenSecret={auth.setProxmoxTokenSecret}
      validatingToken={auth.validatingToken}
      validateToken={auth.validateToken}
      tokenValidationResult={auth.tokenValidationResult}
      confirmHostChange={migrations.confirmHostChange} setConfirmHostChange={migrations.setConfirmHostChange}
      confirmAndChangeHost={wrappedConfirmAndChangeHost}
      savingSettings={configHook.savingSettings}
      saveSettings={saveSettings}
      formatLocalTime={formatLocalTime}
      getTimezoneAbbr={getTimezoneAbbr}
    />
    {isMobile && <MobileTabBar activePage={navActive} onNavigate={navigate} connected={!cluster.error} collectedAt={cluster.backendCollected} collectionIntervalMin={configHook.config?.collection_interval_minutes} />}
    </div>);
  }

  // Insights Page
  if (ui.currentPage === 'insights') {
    return withShell(<div className={PAGE_BG}>{topNav}{runPlanOverlay}{systemModals}
      <InsightsPage
        cpuThreshold={recs.cpuThreshold} memThreshold={recs.memThreshold} iowaitThreshold={recs.iowaitThreshold}
        clusterNodes={cluster.data?.nodes}
        clusterGuests={cluster.data?.guests}
        automationConfig={automation.automationConfig}
        routeTab={ui.subPage}
        chartJsLoaded={cluster.chartJsLoaded} loadChartJs={cluster.loadChartJs}
      />
      {isMobile && <MobileTabBar activePage={navActive} onNavigate={navigate} connected={!cluster.error} collectedAt={cluster.backendCollected} collectionIntervalMin={configHook.config?.collection_interval_minutes} />}
    </div>);
  }

  // Automation Settings Page
  if (ui.currentPage === 'automation') {
    return withShell(<div className={PAGE_BG}>{topNav}{runPlanOverlay}{systemModals}<AutomationPage
      routeTab={ui.subPage} onRouteTab={(sub) => ui.setSubPage(sub, 'automation')}
      automationConfig={automation.automationConfig}
      automationStatus={automation.automationStatus}
      automigrateLogs={automation.automigrateLogs}
      canMigrate={auth.canMigrate}
      clusterData={cluster.data}
      collapsedSections={ui.collapsedSections}
      config={configHook.config}
      confirmRemoveWindow={automation.confirmRemoveWindow}
      editingWindowIndex={automation.editingWindowIndex}
      fetchAutomationStatus={automation.fetchAutomationStatus}
      fetchConfig={configHook.fetchConfig}
      logRefreshTime={automation.logRefreshTime}
      migrationHistoryPage={automation.migrationHistoryPage}
      migrationHistoryPageSize={automation.migrationHistoryPageSize}
      migrationLogsTab={automation.migrationLogsTab}
      newWindowData={automation.newWindowData}
      penaltyConfig={configHook.penaltyConfig}
      setPenaltyConfig={configHook.setPenaltyConfig}
      penaltyDefaults={configHook.penaltyDefaults}
      penaltyConfigSaved={configHook.penaltyConfigSaved}
      savingPenaltyConfig={configHook.savingPenaltyConfig}
      penaltyPresets={configHook.penaltyPresets}
      activePreset={configHook.activePreset}
      applyPenaltyPreset={configHook.applyPenaltyPreset}
      cpuThreshold={recs.cpuThreshold}
      memThreshold={recs.memThreshold}
      iowaitThreshold={recs.iowaitThreshold}
      savePenaltyConfig={configHook.savePenaltyConfig}
      resetPenaltyConfig={configHook.resetPenaltyConfig}
      migrationSettings={configHook.migrationSettings}
      setMigrationSettings={configHook.setMigrationSettings}
      migrationSettingsDefaults={configHook.migrationSettingsDefaults}
      migrationSettingsDescriptions={configHook.migrationSettingsDescriptions}
      effectivePenaltyConfig={configHook.effectivePenaltyConfig}
      hasExpertOverrides={configHook.hasExpertOverrides}
      savingMigrationSettings={configHook.savingMigrationSettings}
      migrationSettingsSaved={configHook.migrationSettingsSaved}
      saveMigrationSettingsAction={configHook.saveMigrationSettingsAction}
      savedMigrationSettings={configHook.savedMigrationSettings} savedPenaltyConfig={configHook.savedPenaltyConfig}
      fetchPenaltyConfig={configHook.fetchPenaltyConfig}
      setNavGuard={ui.setNavGuard}
      resetMigrationSettingsAction={configHook.resetMigrationSettingsAction}
      fetchMigrationSettingsAction={configHook.fetchMigrationSettings}
      saveAutomationConfig={automation.saveAutomationConfig}
      setAutomigrateLogs={automation.setAutomigrateLogs}
      setCollapsedSections={ui.setCollapsedSections}
      setConfig={configHook.setConfig}
      setConfirmRemoveWindow={automation.setConfirmRemoveWindow}
      setCurrentPage={ui.setCurrentPage}
      setEditingWindowIndex={automation.setEditingWindowIndex}
      setError={notifyError}
      setLogRefreshTime={automation.setLogRefreshTime}
      setMigrationHistoryPage={automation.setMigrationHistoryPage}
      setMigrationHistoryPageSize={automation.setMigrationHistoryPageSize}
      setMigrationLogsTab={automation.setMigrationLogsTab}
      setNewWindowData={automation.setNewWindowData}
      setShowTimeWindowForm={automation.setShowTimeWindowForm}
      setTestResult={automation.setTestResult}
      showTimeWindowForm={automation.showTimeWindowForm}
      testAutomation={automation.testAutomation}
      testingAutomation={automation.testingAutomation}
      testResult={automation.testResult}
    />
    {isMobile && <MobileTabBar activePage={navActive} onNavigate={navigate} connected={!cluster.error} collectedAt={cluster.backendCollected} collectionIntervalMin={configHook.config?.collection_interval_minutes} />}
    </div>);
  }

  // No data - show loading/error
  if (!cluster.data) {
    // Inside the shell so search, toasts and (on a phone) the tab bar still work:
    // the usual fix for a connection error is on the Settings page.
    return withShell(
      <div className={PAGE_BG}>
        {topNav}{systemModals}

        <div className="max-w-screen-2xl mx-auto p-4">
          {cluster.error && (
            <div className="mb-4 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/50 rounded-lg p-4">
              <div className="flex items-start gap-3">
                <AlertCircle size={20} className="text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                <div className="flex-1">
                  <h3 className="text-base font-semibold text-red-800 dark:text-red-200">Can't load cluster data</h3>
                  <p className="text-sm text-red-700 dark:text-red-300/80 mt-1">{cluster.error}</p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button onClick={handleRefresh} disabled={cluster.loading} className={`${BTN_PRIMARY} ${TAP_TARGET}`}>
                      <RefreshCw size={14} className={cluster.loading ? 'animate-spin' : ''} />
                      {cluster.loading ? 'Retrying…' : 'Retry'}
                    </button>
                    <button onClick={() => ui.setSubPage('connection', 'settings')} className={`${BTN_SECONDARY} ${TAP_TARGET}`}>
                      Open connection settings
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {cluster.loading && !cluster.error && (
            <div className={`${GLASS_CARD} p-8 text-center`}>
              <div className="flex flex-col items-center gap-4">
                <RefreshCw size={36} className="text-blue-600 dark:text-blue-400 animate-spin" />
                <div>
                  <p className="text-base font-semibold text-pb-text dark:text-white">Loading cluster data…</p>
                  <p className="text-sm text-pb-text2 dark:text-gray-400 mt-1">Please wait 30-60 seconds for initial data collection</p>
                </div>
              </div>
            </div>
          )}

          {!cluster.loading && !cluster.error && (
            <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800/50 rounded-lg p-8 text-center">
              <div className="flex flex-col items-center gap-4">
                <Info size={36} className="text-blue-600 dark:text-blue-400" />
                <div>
                  <p className="text-base font-semibold text-blue-800 dark:text-blue-200">No data yet</p>
                  <p className="text-sm text-blue-700 dark:text-blue-300/70 mt-1">No data collected yet. Collect now to read the cluster; it takes 30-60 seconds.</p>
                  <button onClick={handleRefresh} className={`${BTN_PRIMARY} mt-4 flex items-center gap-2 mx-auto`}>
                    <RefreshCw size={14} /> Collect now
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
        {isMobile && <MobileTabBar activePage={navActive} onNavigate={navigate} connected={!cluster.error} collectedAt={cluster.backendCollected} collectionIntervalMin={configHook.config?.collection_interval_minutes} />}
      </div>
    );
  }

  // Simple view (#/simple)
  if (ui.currentPage === 'simple') {
    return withShell(<div className={PAGE_BG}>{topNav}{runPlanOverlay}{systemModals}
      <SimpleView
        data={cluster.data} config={configHook.config}
        nodeScores={cluster.nodeScores} nodeScoresError={cluster.nodeScoresError} retryNodeScores={cluster.retryNodeScores} maintenanceNodes={evacuation.maintenanceNodes}
        cpuThreshold={recs.cpuThreshold} memThreshold={recs.memThreshold} iowaitThreshold={recs.iowaitThreshold}
        automationStatus={automation.automationStatus} fetchAutomationStatus={automation.fetchAutomationStatus}
        runHistory={automation.runHistory}
        canMigrate={auth.canMigrate}
        recommendations={recs.recommendations}
        guestsMigrating={migrations.guestsMigrating} migrationProgress={migrations.migrationProgress}
        completedMigrations={migrations.completedMigrations}
        automationConfig={automation.automationConfig} recommendationData={recs.recommendationData}
        migrationHistory={automation.migrationHistory}
        chartJsLoaded={cluster.chartJsLoaded} loadChartJs={cluster.loadChartJs}
        API_BASE={API_BASE}
      />
      {isMobile && <MobileTabBar activePage={navActive} onNavigate={navigate} connected={!cluster.error} collectedAt={cluster.backendCollected} collectionIntervalMin={configHook.config?.collection_interval_minutes} />}
    </div>);
  }

  // Dashboard Page
  return withShell(<div className={PAGE_BG}>{topNav}{runPlanOverlay}{systemModals}<DashboardPage
    routeTab={ui.subPage} onRouteTab={(sub) => ui.setSubPage(sub, 'dashboard')}
    data={cluster.data} setData={cluster.setData}
    loading={cluster.loading} error={cluster.error} setError={notifyError}
    config={configHook.config}
    setCurrentPage={ui.setCurrentPage}
    setScrollToApiConfig={ui.setScrollToApiConfig}
    setOpenPenaltyConfigOnAutomation={configHook.setOpenPenaltyConfigOnAutomation}
    tokenAuthError={auth.tokenAuthError} setTokenAuthError={auth.setTokenAuthError}
    clusterHealth={cluster.clusterHealth}
    systemInfo={updates.systemInfo}
    automationStatus={automation.automationStatus} automationConfig={automation.automationConfig}
    fetchAutomationStatus={automation.fetchAutomationStatus}
    runAutomationNow={automation.runAutomationNow} runningAutomation={automation.runningAutomation}
    runNowMessage={automation.runNowMessage} setRunNowMessage={automation.setRunNowMessage}
    runHistory={automation.runHistory} expandedRun={automation.expandedRun} setExpandedRun={automation.setExpandedRun}
    migrationHistory={automation.migrationHistory}
    recommendations={recs.recommendations} loadingRecommendations={recs.loadingRecommendations}
    generateRecommendations={recs.generateRecommendations}
    recommendationData={recs.recommendationData} penaltyConfig={configHook.penaltyConfig}
    cpuThreshold={recs.cpuThreshold} memThreshold={recs.memThreshold} iowaitThreshold={recs.iowaitThreshold}
    aiEnabled={ai.aiEnabled} aiRecommendations={ai.aiRecommendations}
    loadingAi={ai.loadingAi}
    aiAnalysisPeriod={ai.aiAnalysisPeriod} setAiAnalysisPeriod={ai.setAiAnalysisPeriod}
    fetchAiRecommendations={wrappedFetchAiRecommendations}
    canMigrate={auth.canMigrate} canEditTags={auth.canEditTags}
    migrationStatus={migrations.migrationStatus} setMigrationStatus={migrations.setMigrationStatus}
    completedMigrations={migrations.completedMigrations}
    guestsMigrating={migrations.guestsMigrating} migrationProgress={migrations.migrationProgress}
    cancelMigration={wrappedCancelMigration} trackMigration={migrations.trackMigration}
    showMigrationDialog={migrations.showMigrationDialog} setShowMigrationDialog={migrations.setShowMigrationDialog}
    selectedGuest={migrations.selectedGuest} setSelectedGuest={migrations.setSelectedGuest}
    migrationTarget={migrations.migrationTarget} setMigrationTarget={migrations.setMigrationTarget}
    executeMigration={migrations.executeMigration}
    openRunPlan={migrations.openRunPlan}
    showTagModal={migrations.showTagModal} setShowTagModal={migrations.setShowTagModal}
    tagModalGuest={migrations.tagModalGuest} setTagModalGuest={migrations.setTagModalGuest}
    newTag={migrations.newTag} setNewTag={migrations.setNewTag}
    handleAddTag={wrappedHandleAddTag} handleRemoveTag={migrations.handleRemoveTag}
    confirmRemoveTag={migrations.confirmRemoveTag} setConfirmRemoveTag={migrations.setConfirmRemoveTag}
    confirmAndRemoveTag={wrappedConfirmAndRemoveTag}
    confirmMigration={migrations.confirmMigration} setConfirmMigration={migrations.setConfirmMigration}
    confirmAndMigrate={migrations.confirmAndMigrate}
    cancelMigrationModal={migrations.cancelMigrationModal} setCancelMigrationModal={migrations.setCancelMigrationModal}
    cancellingMigration={migrations.cancellingMigration} setCancellingMigration={migrations.setCancellingMigration}
    collapsedSections={ui.collapsedSections} setCollapsedSections={ui.setCollapsedSections}
    toggleSection={ui.toggleSection}
    lastUpdate={cluster.lastUpdate} backendCollected={cluster.backendCollected}
    handleRefresh={handleRefresh}
    clusterMapViewMode={ui.clusterMapViewMode} setClusterMapViewMode={ui.setClusterMapViewMode}
    showPoweredOffGuests={ui.showPoweredOffGuests} setShowPoweredOffGuests={ui.setShowPoweredOffGuests}
    selectedNode={migrations.selectedNode} setSelectedNode={migrations.setSelectedNode}
    selectedGuestDetails={migrations.selectedGuestDetails} setSelectedGuestDetails={migrations.setSelectedGuestDetails}
    nodeGridColumns={ui.nodeGridColumns} setNodeGridColumns={ui.setNodeGridColumns}
    chartPeriod={cluster.chartPeriod} setChartPeriod={cluster.setChartPeriod}
    nodeScores={cluster.nodeScores}
    nodeScoresError={cluster.nodeScoresError} retryNodeScores={cluster.retryNodeScores}
    loadChartJs={cluster.loadChartJs} chartJsLoaded={cluster.chartJsLoaded}
    guestProfiles={cluster.guestProfiles}
    scoreHistory={cluster.scoreHistory}
    fetchScoreHistory={cluster.fetchScoreHistory}
    maintenanceNodes={evacuation.maintenanceNodes} setMaintenanceNodes={evacuation.setMaintenanceNodes}
    setNodeMaintenance={evacuation.setNodeMaintenance} maintenanceSaving={evacuation.maintenanceSaving}
    evacuationSession={evacuation.evacuationSession} setEvacuationSession={evacuation.setEvacuationSession}
    evacuatingNodes={evacuation.evacuatingNodes} setEvacuatingNodes={evacuation.setEvacuatingNodes}
    planningNodes={evacuation.planningNodes} setPlanningNodes={evacuation.setPlanningNodes}
    evacuationPlan={evacuation.evacuationPlan} setEvacuationPlan={evacuation.setEvacuationPlan}
    planNode={evacuation.planNode} setPlanNode={evacuation.setPlanNode}
    guestActions={evacuation.guestActions} setGuestActions={evacuation.setGuestActions}
    guestTargets={evacuation.guestTargets} setGuestTargets={evacuation.setGuestTargets}
    showConfirmModal={evacuation.showConfirmModal} setShowConfirmModal={evacuation.setShowConfirmModal}
    guestModalCollapsed={ui.guestModalCollapsed} setGuestModalCollapsed={ui.setGuestModalCollapsed}
    checkAffinityViolations={wrappedCheckAffinityViolations}
    fetchGuestLocations={cluster.fetchGuestLocations}
    guestMigrationOptions={migrations.guestMigrationOptions}
    loadingGuestOptions={migrations.loadingGuestOptions}
    fetchGuestMigrationOptions={wrappedFetchGuestMigrationOptions}
    setGuestMigrationOptions={migrations.setGuestMigrationOptions}
    API_BASE={API_BASE}
  />
  {isMobile && <MobileTabBar activePage={navActive} onNavigate={navigate} connected={!cluster.error} collectedAt={cluster.backendCollected} collectionIntervalMin={configHook.config?.collection_interval_minutes} />}
  </div>);
};

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(<ErrorBoundary><ProxmoxBalanceManager /></ErrorBoundary>);

import { ChevronDown, Save, RotateCcw, CheckCircle, RefreshCw, Eye, Shield, AlertTriangle } from '../Icons.jsx';
import {
  GLASS_CARD, INNER_CARD, BTN_SECONDARY, INPUT_FIELD, TAP_TARGET,
  FILTER_CHIP, FILTER_CHIP_ACTIVE, FILTER_CHIP_INACTIVE,
} from '../../utils/designTokens.js';
import NumberField from '../NumberField.jsx';
import Toggle, { ToggleRow } from '../Toggle.jsx';
import MoreInfo from '../MoreInfo.jsx';
import { API_BASE } from '../../utils/constants.js';
const { useState, useEffect, useCallback } = React;

const SENSITIVITY_LABELS = { 1: 'Conservative', 2: 'Balanced', 3: 'Aggressive' };
const SENSITIVITY_SHORT = {
  1: 'Only clear, sustained problems; a move must gain 25+ points.',
  2: 'Acts when trends show a growing problem; a move must gain 15+ points.',
  3: 'Rebalances early for modest gains; a move must gain 8+ points.',
};

/**
 * Time weights the backend derives from trend_weight when it saves the
 * simplified settings (proxbalance/settings_mapper.py, same formula).
 */
function weightsFromTrend(trendWeight) {
  const t = Math.max(0, Math.min(100, Number(trendWeight) || 0)) / 100;
  const r = v => Math.round(v * 100) / 100;
  let now = r(0.9 - 0.75 * t);
  const day = r(0.1 + 0.25 * t);
  const week = r(0.5 * t);
  if (Math.abs(now + day + week - 1) > 0.01) now = r(1 - day - week);
  return { now, day, week };
}
const weightsOf = cfg => (cfg && cfg.weight_current != null
  ? { now: cfg.weight_current, day: cfg.weight_24h, week: cfg.weight_7d } : null);
const sameWeights = (a, b) => !!a && !!b
  && Math.abs(a.now - b.now) < 0.005 && Math.abs(a.day - b.day) < 0.005 && Math.abs(a.week - b.week) < 0.005;
const fmtWeights = w => `Now ${Math.round(w.now * 100)}% · last day ${Math.round(w.day * 100)}% · last week ${Math.round(w.week * 100)}%`;
const LOOKBACK_OPTIONS = [
  { value: 1, label: '1 day' },
  { value: 3, label: '3 days' },
  { value: 7, label: '7 days' },
  { value: 14, label: '14 days' },
  { value: 30, label: '30 days' },
];

export default function PenaltyScoringSection({
  collapsedSections, setCollapsedSections,
  // Legacy penalty config props (used in expert mode)
  penaltyConfig, setPenaltyConfig, penaltyDefaults,
  penaltyConfigSaved, savingPenaltyConfig,
  penaltyPresets, activePreset, applyPenaltyPreset,
  cpuThreshold, memThreshold, iowaitThreshold,
  savePenaltyConfig, resetPenaltyConfig,
  // Simplified migration settings props
  migrationSettings, setMigrationSettings,
  migrationSettingsDefaults, migrationSettingsDescriptions,
  effectivePenaltyConfig, hasExpertOverrides,
  savingMigrationSettings, migrationSettingsSaved,
  saveMigrationSettingsAction, resetMigrationSettingsAction,
  fetchMigrationSettingsAction,
  embedded,
  savedMigrationSettings, savedPenaltyConfig,
}) {
  const [showCustom, setShowCustom] = useState(false);
  const [showExpertMode, setShowExpertMode] = useState(false);
  const [showSimulator, setShowSimulator] = useState(false);
  const [simulatorResult, setSimulatorResult] = useState(null);
  const [simulatingConfig, setSimulatingConfig] = useState(false);

  // Load migration settings on mount if not already loaded
  useEffect(() => {
    if (!migrationSettings && fetchMigrationSettingsAction) {
      fetchMigrationSettingsAction();
    }
  }, []);

  const settings = migrationSettings || {
    sensitivity: 2,
    trend_weight: 60,
    lookback_days: 7,
    min_confidence: 75,
    protect_workloads: true,
    min_score_improvement: null,
  };

  const SENSITIVITY_MSI = { 1: 25, 2: 15, 3: 8 };
  const effectiveMsi = settings.min_score_improvement != null
    ? settings.min_score_improvement
    : (SENSITIVITY_MSI[settings.sensitivity] || 15);

  const updateSetting = (key, value) => {
    if (setMigrationSettings) {
      setMigrationSettings(prev => ({ ...prev, [key]: value }));
    }
  };

  const runSimulation = async () => {
    // Expert mode simulates its own weights; otherwise the simplified settings
    // as they stand in the form, so unsaved edits are what gets tested.
    const configToSim = showExpertMode ? penaltyConfig : null;
    if (showExpertMode ? !penaltyConfig : !settings) return;
    setSimulatingConfig(true);
    setShowSimulator(true);
    try {
      const { simulatePenaltyConfig } = await import('../../api/client.js');
      const result = await simulatePenaltyConfig(configToSim, {
        ...(showExpertMode ? {} : { migration_settings: settings }),
        cpu_threshold: cpuThreshold || 60,
        mem_threshold: memThreshold || 70,
        iowait_threshold: iowaitThreshold || 30,
      });
      if (result && result.success) {
        setSimulatorResult(result);
      } else {
        setSimulatorResult({ error: result?.error || 'Simulation failed' });
      }
    } catch (err) {
      setSimulatorResult({ error: err.message });
    } finally {
      setSimulatingConfig(false);
    }
  };

  const isSaving = savingMigrationSettings || savingPenaltyConfig;
  const isSaved = migrationSettingsSaved || penaltyConfigSaved;

  // Time weights: what's in use now, or what saving will write. Saving any
  // simplified setting rewrites the weights from trend_weight (unless expert
  // overrides are set), so a staged change there previews the mapped values.
  const msDirty = !!savedMigrationSettings && JSON.stringify(migrationSettings) !== JSON.stringify(savedMigrationSettings);
  const pcWeights = weightsOf(penaltyConfig);
  const savedPcWeights = weightsOf(savedPenaltyConfig) || pcWeights;
  let shownWeights = pcWeights;
  let weightsPending = !!pcWeights && !!savedPcWeights && !sameWeights(pcWeights, savedPcWeights);
  if (msDirty) {
    shownWeights = weightsOf(settings.expert_overrides) || weightsFromTrend(settings.trend_weight);
    weightsPending = !sameWeights(shownWeights, savedPcWeights);
  }
  const defaults = migrationSettingsDefaults || { trend_weight: 60, lookback_days: 7 };
  const customized = settings.trend_weight !== defaults.trend_weight
    || settings.lookback_days !== defaults.lookback_days
    || settings.min_score_improvement != null
    || !!hasExpertOverrides
    || (!!savedPcWeights && !sameWeights(savedPcWeights, weightsFromTrend(settings.trend_weight)));

  const outerClass = embedded
    ? ''
    : GLASS_CARD + ' overflow-hidden';

  const HeadingTag = embedded ? 'h3' : 'h2';
  const headingClass = embedded
    ? 'text-base font-bold text-pb-text dark:text-white'
    : 'text-xl font-bold text-pb-text dark:text-white';

  return (<>
    <div id="penalty-config-section" className={outerClass}>
      <HeadingTag className={headingClass}>Sensitivity</HeadingTag>
      <p className="text-sm text-pb-text2 dark:text-gray-400 mb-3">How readily ProxBalance recommends a move.</p>

      <div className="space-y-4">
        <div className={INNER_CARD}>
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Migration sensitivity">
            {[1, 2, 3].map((level) => (
              <button
                key={level}
                role="radio"
                aria-checked={settings.sensitivity === level}
                onClick={() => updateSetting('sensitivity', level)}
                disabled={isSaving}
                className={`${FILTER_CHIP} ${settings.sensitivity === level ? FILTER_CHIP_ACTIVE : FILTER_CHIP_INACTIVE}`}
              >
                {SENSITIVITY_LABELS[level]}
                {/* The chosen level with weights changed from its preset says so. */}
                {settings.sensitivity === level && customized && !weightsPending && ' (modified)'}
              </button>
            ))}
          </div>
          {/* A disclosure, not a fourth choice: kept out of the radio group. */}
          <button
            type="button"
            onClick={() => setShowCustom(v => !v)}
            aria-expanded={showCustom}
            className={`${TAP_TARGET} mt-2 text-xs text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1`}
          >
            Customize the weights
            <ChevronDown size={12} className={`transition-transform duration-200 ${showCustom ? 'rotate-180' : ''}`} />
          </button>
          <div className="text-xs text-pb-text2 dark:text-gray-400 mt-2">
            {SENSITIVITY_SHORT[settings.sensitivity] || SENSITIVITY_SHORT[2]}
            {settings.min_score_improvement != null && ` Custom minimum gain: ${settings.min_score_improvement} points.`}
          </div>
          {shownWeights && (
            <div className="text-xs mt-1 text-pb-text dark:text-gray-300 tabular-nums">
              <span className="text-pb-text2 dark:text-gray-400">Load is judged on: </span>{fmtWeights(shownWeights)}
              {weightsPending && <span className="text-amber-600 dark:text-amber-400"> (after saving)</span>}
              {!weightsPending && customized && <span className="text-pb-text2 dark:text-gray-400"> · customized</span>}
            </div>
          )}
        </div>

        {showCustom && (
        <div className="space-y-4">
          {/* Trend Weight */}
          <div>
            <label className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">Trend weight</label>
            <p className="text-xs text-pb-text2 dark:text-gray-400 mb-2">
              Higher: the last day and week count more than now.
            </p>
            <div className="flex items-center gap-3">
              <span className="text-xs text-pb-text2 dark:text-gray-400 whitespace-nowrap">Now</span>
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                value={settings.trend_weight}
                onChange={(e) => updateSetting('trend_weight', parseInt(e.target.value))}
                className="flex-1 min-w-0 h-2 bg-slate-300 dark:bg-gray-600 rounded-lg appearance-none cursor-pointer accent-blue-600"
                aria-label="Trend weight"
              />
              <span className="text-xs text-pb-text2 dark:text-gray-400 whitespace-nowrap">History</span>
              <span className="text-xs font-mono text-pb-text dark:text-gray-300 w-10 text-right">{settings.trend_weight}%</span>
            </div>
            <p className="text-xs text-pb-text2 dark:text-gray-400 mt-1 tabular-nums">
              Saving sets: {fmtWeights(weightsFromTrend(settings.trend_weight))}
            </p>
          </div>

          {/* Analysis Lookback */}
          <div>
            <label className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">History to analyze</label>
            <MoreInfo className="text-xs text-pb-text2 dark:text-gray-400 mb-2" detail="Longer is steadier but slower to react.">
              Days used to spot trends
            </MoreInfo>
            <div className="flex flex-wrap gap-1.5">
              {LOOKBACK_OPTIONS.map(({ value, label }) => (
                <button
                  key={value}
                  onClick={() => updateSetting('lookback_days', value)}
                  disabled={isSaving}
                  className={`${FILTER_CHIP} ${settings.lookback_days === value ? FILTER_CHIP_ACTIVE : FILTER_CHIP_INACTIVE}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Advanced Settings */}
          <details className="group">
            <summary className="cursor-pointer text-sm font-medium text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-200 flex items-center gap-1 list-none">
              <ChevronDown size={16} className="transition-transform group-open:rotate-180" />
              Advanced Settings
            </summary>
            <div className="mt-3 space-y-4">

              {/* Min Score Improvement */}
              <div>
                <div className="flex items-center gap-2 mb-1">
                  <label htmlFor="ps-min-score" className="block text-sm font-medium text-pb-text dark:text-gray-300">Min Score Improvement</label>
                  {settings.min_score_improvement != null && (
                    <button
                      onClick={() => updateSetting('min_score_improvement', null)}
                      className="text-xs text-blue-600 dark:text-blue-400 hover:underline ml-auto"
                    >
                      Reset to preset ({SENSITIVITY_MSI[settings.sensitivity] || 15})
                    </button>
                  )}
                </div>
                <p className="text-xs text-pb-text2 dark:text-gray-400 mb-2">
                  Points a move must gain to be suggested. Lower means more moves.
                </p>
                <div className="flex items-center gap-3">
                  <NumberField
                    id="ps-min-score"
                    min="1"
                    max="100"
                    value={effectiveMsi}
                    onCommit={(val) => updateSetting('min_score_improvement', val)}
                    className={`${INPUT_FIELD} w-24`}
                  />
                  <span className="text-xs text-pb-text2 dark:text-gray-400">
                    points
                    {settings.min_score_improvement == null && (
                      <span className="ml-1">(from {SENSITIVITY_LABELS[settings.sensitivity]} preset)</span>
                    )}
                  </span>
                </div>
              </div>

              {/* Protect Running Workloads */}
              <ToggleRow
                label="Protect running workloads"
                description="Doesn't move guests in their peak hours"
                checked={settings.protect_workloads !== false}
                onChange={(e) => updateSetting('protect_workloads', e.target.checked)}
              />

              {/* What-If Simulator */}
              <div className={INNER_CARD}>
                <div className="flex items-center justify-between mb-2">
                  <div>
                    <label className="block text-sm font-medium text-pb-text dark:text-gray-300">What-If Simulator</label>
                    <p className="text-xs text-pb-text2 dark:text-gray-400">Suggestions with these settings, before saving</p>
                  </div>
                  <button
                    onClick={runSimulation}
                    disabled={simulatingConfig}
                    className="px-3 py-1.5 bg-indigo-500 text-white text-sm font-medium rounded-lg hover:bg-indigo-600 disabled:opacity-50 transition-colors flex items-center gap-1.5 shrink-0 ml-4"
                  >
                    {simulatingConfig ? (
                      <><RefreshCw size={14} className="animate-spin" /> Simulating...</>
                    ) : (
                      <><Eye size={14} /> Simulate</>
                    )}
                  </button>
                </div>

                {showSimulator && simulatorResult && !simulatorResult.error && (
                  <div className="mt-3 space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <div className="p-3 bg-white dark:bg-slate-800 rounded-lg text-center">
                        <div className="text-xs text-pb-text2 dark:text-gray-400 mb-1">Current Settings</div>
                        <div className="text-2xl font-bold text-pb-text dark:text-white">{simulatorResult.current_count}</div>
                        <div className="text-xs text-pb-text2 dark:text-gray-400">recommendations</div>
                      </div>
                      <div className="p-3 bg-white dark:bg-slate-800 rounded-lg text-center">
                        <div className="text-xs text-pb-text2 dark:text-gray-400 mb-1">Proposed Settings</div>
                        <div className={`text-2xl font-bold ${
                          simulatorResult.proposed_count > simulatorResult.current_count
                            ? 'text-orange-600 dark:text-orange-400'
                            : simulatorResult.proposed_count < simulatorResult.current_count
                            ? 'text-green-600 dark:text-green-400'
                            : 'text-pb-text dark:text-white'
                        }`}>{simulatorResult.proposed_count}</div>
                        <div className="text-xs text-pb-text2 dark:text-gray-400">recommendations</div>
                      </div>
                    </div>

                    {simulatorResult.changes && simulatorResult.changes.length > 0 && (
                      <div>
                        <h5 className="text-xs font-semibold text-pb-text dark:text-gray-300 mb-1.5">Changes</h5>
                        <div className="space-y-1 max-h-40 overflow-y-auto">
                          {simulatorResult.changes.map((change, i) => (
                            <div key={i} className="flex items-center gap-2 text-xs p-1.5 bg-white dark:bg-slate-800 rounded-lg">
                              <span className={`px-1.5 py-0.5 rounded-lg font-medium ${
                                change.action === 'added'
                                  ? 'bg-green-50 dark:bg-green-900/30 text-green-600 dark:text-green-400'
                                  : 'bg-red-50 dark:bg-red-900/30 text-red-600 dark:text-red-400'
                              }`}>
                                {change.action === 'added' ? '+New' : '-Removed'}
                              </span>
                              <span className="text-pb-text dark:text-gray-300">
                                {change.type} {change.vmid} ({change.name})
                              </span>
                              <span className="text-pb-text2 dark:text-gray-400 ml-auto">
                                {change.source_node} &rarr; {change.target_node}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {simulatorResult.node_score_comparison && (
                      <div>
                        <h5 className="text-xs font-semibold text-pb-text dark:text-gray-300 mb-1.5">Node Score Impact</h5>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                          {Object.entries(simulatorResult.node_score_comparison).map(([node, scores]) => (
                            <div key={node} className="flex items-center justify-between text-xs p-1.5 bg-white dark:bg-slate-800 rounded-lg">
                              <span className="font-medium text-pb-text dark:text-gray-300">{node}</span>
                              <span className="text-pb-text2 dark:text-gray-400">
                                {scores.current} &rarr; {scores.proposed}
                                <span className={`ml-1 font-medium ${
                                  scores.delta < 0 ? 'text-green-600 dark:text-green-400' :
                                  scores.delta > 0 ? 'text-red-600 dark:text-red-400' :
                                  'text-pb-text2 dark:text-pb-text3-dark'
                                }`}>
                                  ({scores.delta > 0 ? '+' : ''}{scores.delta})
                                </span>
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {simulatorResult.changes?.length === 0 && simulatorResult.current_count === simulatorResult.proposed_count && (
                      <p className="text-xs text-pb-text2 dark:text-gray-400 text-center py-2">
                        No changes — proposed settings produce the same recommendations.
                      </p>
                    )}
                  </div>
                )}

                {showSimulator && simulatorResult?.error && (
                  <div className="mt-3 p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-600 dark:text-red-400">
                    Simulation error: {simulatorResult.error}
                  </div>
                )}
              </div>
            </div>
          </details>

          {/* Expert Mode (collapsed by default) */}
          <details className="group" open={showExpertMode} onToggle={(e) => setShowExpertMode(e.target.open)}>
            <summary className="cursor-pointer text-sm font-medium text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-200 flex items-center gap-1 list-none">
              <ChevronDown size={16} className="transition-transform group-open:rotate-180" />
              Expert Mode: Raw Penalty Weights
            </summary>
            <div className="mt-3 space-y-4">
              <div className="p-3 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg">
                <div className="flex items-start gap-2">
                  <AlertTriangle size={16} className="text-yellow-600 dark:text-yellow-400 mt-0.5 shrink-0" />
                  <p className="text-xs text-yellow-700 dark:text-yellow-300">
                    Set by the settings above. Editing here saves expert overrides that replace them.
                  </p>
                </div>
              </div>

              {/* IOWait exemption toggle */}
              {penaltyConfig && (
                <div className="p-4 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg">
                  <ToggleRow
                    label="Exempt passthrough / NAS IOWait"
                    description="Moving guests can't fix that IOWait"
                    detail="When a node's IOWait comes mostly from a guest on dedicated or passthrough storage (e.g. a NAS VM doing a RAID resync), the node is not penalized or evacuated. Guests are detected from passthrough disks, or tag one 'io_exempt'. Off: IOWait is scored normally everywhere."
                    checked={penaltyConfig.iowait_exempt_enabled !== false}
                    onChange={(e) => setPenaltyConfig({ ...penaltyConfig, iowait_exempt_enabled: e.target.checked })}
                  />
                </div>
              )}

              {/* Time Period Weights */}
              {penaltyConfig && penaltyDefaults && (
                <>
                  <div className="space-y-3 p-4 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg">
                    <label className="block text-sm font-medium text-pb-text dark:text-gray-300">Time Period Weights</label>
                    <p className="text-xs text-pb-text2 dark:text-gray-400">
                      Recent vs. history; must sum to 1.0.
                    </p>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      <div>
                        <label htmlFor="pc-weight-current" className="block text-xs text-pb-text dark:text-gray-300 mb-1">
                          Current Weight (default: {penaltyDefaults.weight_current})
                        </label>
                        <NumberField
                          id="pc-weight-current"
                          step="0.1" min="0" max="1" isFloat
                          value={penaltyConfig.weight_current}
                          onCommit={(val) => setPenaltyConfig({...penaltyConfig, weight_current: val})}
                          className={INPUT_FIELD}
                        />
                      </div>
                      <div>
                        <label htmlFor="pc-weight-24h" className="block text-xs text-pb-text dark:text-gray-300 mb-1">
                          24h Weight (default: {penaltyDefaults.weight_24h})
                        </label>
                        <NumberField
                          id="pc-weight-24h"
                          step="0.1" min="0" max="1" isFloat
                          value={penaltyConfig.weight_24h}
                          onCommit={(val) => setPenaltyConfig({...penaltyConfig, weight_24h: val})}
                          className={INPUT_FIELD}
                        />
                      </div>
                      <div>
                        <label htmlFor="pc-weight-7d" className="block text-xs text-pb-text dark:text-gray-300 mb-1">
                          7d Weight (default: {penaltyDefaults.weight_7d})
                        </label>
                        <NumberField
                          id="pc-weight-7d"
                          step="0.1" min="0" max="1" isFloat
                          value={penaltyConfig.weight_7d}
                          onCommit={(val) => setPenaltyConfig({...penaltyConfig, weight_7d: val})}
                          className={INPUT_FIELD}
                        />
                      </div>
                    </div>
                    {(() => {
                      const sum = (penaltyConfig.weight_current || 0) + (penaltyConfig.weight_24h || 0) + (penaltyConfig.weight_7d || 0);
                      const isValid = Math.abs(sum - 1.0) < 0.01;
                      return (
                        <div className={`text-xs font-medium ${isValid ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
                          Sum: {sum.toFixed(2)} {isValid ? '\u2713 Valid' : '\u2717 Must equal 1.0'}
                        </div>
                      );
                    })()}
                  </div>

                  {/* CPU Penalties */}
                  <div className="space-y-3">
                    <label className="block text-sm font-medium text-pb-text dark:text-gray-300">CPU Penalties</label>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      {[['cpu_high_penalty', 'High'], ['cpu_very_high_penalty', 'Very High'], ['cpu_extreme_penalty', 'Extreme']].map(([key, label]) => (
                        <div key={key}>
                          <label htmlFor={`pc-${key}`} className="block text-xs text-pb-text dark:text-gray-300 mb-1">
                            {label} (default: {penaltyDefaults[key]})
                          </label>
                          <NumberField
                            id={`pc-${key}`}
                            min="0"
                            value={penaltyConfig[key]}
                            onCommit={(val) => setPenaltyConfig({...penaltyConfig, [key]: val})}
                            className={INPUT_FIELD}
                          />
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Memory Penalties */}
                  <div className="space-y-3">
                    <label className="block text-sm font-medium text-pb-text dark:text-gray-300">Memory Penalties</label>
                    <p className="text-xs text-pb-text2 dark:text-gray-400">
                      Reflect allocated memory, not usage trends.
                    </p>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      {[['mem_high_penalty', 'High'], ['mem_very_high_penalty', 'Very High'], ['mem_extreme_penalty', 'Extreme']].map(([key, label]) => (
                        <div key={key}>
                          <label htmlFor={`pc-${key}`} className="block text-xs text-pb-text dark:text-gray-300 mb-1">
                            {label} (default: {penaltyDefaults[key]})
                          </label>
                          <NumberField
                            id={`pc-${key}`}
                            min="0"
                            value={penaltyConfig[key]}
                            onCommit={(val) => setPenaltyConfig({...penaltyConfig, [key]: val})}
                            className={INPUT_FIELD}
                          />
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* IOWait Penalties */}
                  <div className="space-y-3">
                    <label className="block text-sm font-medium text-pb-text dark:text-gray-300">IOWait Penalties</label>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      {[['iowait_high_penalty', 'Over 10%'], ['iowait_very_high_penalty', 'Over 20%'], ['iowait_extreme_penalty', 'Over 30%']].map(([key, label]) => (
                        <div key={key}>
                          <label htmlFor={`pc-${key}`} className="block text-xs text-pb-text dark:text-gray-300 mb-1">
                            {label} (default: {penaltyDefaults[key]})
                          </label>
                          <NumberField
                            id={`pc-${key}`}
                            min="0"
                            value={penaltyConfig[key]}
                            onCommit={(val) => setPenaltyConfig({...penaltyConfig, [key]: val})}
                            className={INPUT_FIELD}
                          />
                        </div>
                      ))}
                    </div>
                    <MoreInfo className="text-xs text-pb-text2 dark:text-gray-400" detail="IO pressure is the share of time tasks waited on disk (Proxmox VE 9 and later).">
                      IO pressure: only the 7-day average counts.
                    </MoreInfo>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      {[['io_pressure_sustained_high', 'IO pressure 7d > 30%'], ['io_pressure_sustained_critical', 'IO pressure 7d > 50%']].map(([key, label]) => (
                        <div key={key}>
                          <label htmlFor={`pc-${key}`} className="block text-xs text-pb-text dark:text-gray-300 mb-1">
                            {label} (default: {penaltyDefaults[key]})
                          </label>
                          <NumberField
                            id={`pc-${key}`}
                            min="0"
                            value={penaltyConfig[key]}
                            onCommit={(val) => setPenaltyConfig({...penaltyConfig, [key]: val})}
                            className={INPUT_FIELD}
                          />
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Minimum Score Improvement */}
                  <div className="space-y-3 p-4 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg">
                    <label htmlFor="pc-min-score" className="block text-sm font-medium text-pb-text dark:text-gray-300">Minimum Score Improvement</label>
                    <p className="text-xs text-pb-text2 dark:text-gray-400">
                      Points a move must gain to be suggested.
                    </p>
                    <div className="max-w-md">
                      <NumberField
                        id="pc-min-score"
                        min="1" max="100"
                        value={penaltyConfig.min_score_improvement !== undefined ? penaltyConfig.min_score_improvement : 15}
                        onCommit={(val) => setPenaltyConfig({...penaltyConfig, min_score_improvement: val})}
                        className={INPUT_FIELD}
                      />
                    </div>
                  </div>

                  {/* Expert reset — edits are saved from the page's unsaved-changes bar */}
                  <div className="flex pt-2">
                    <button
                      onClick={() => { if (confirm('Reset all expert penalty overrides to defaults? This takes effect immediately.')) resetPenaltyConfig(); }}
                      disabled={savingPenaltyConfig}
                      className={`${BTN_SECONDARY} text-sm`}
                    >
                      <RotateCcw size={14} /> Reset expert overrides
                    </button>
                  </div>
                </>
              )}
            </div>
          </details>

          <div className="flex pt-2">
            <button
              onClick={() => { if (confirm('Reset sensitivity, trend weight and lookback to defaults? This takes effect immediately.')) resetMigrationSettingsAction(); }}
              disabled={isSaving}
              className={`${BTN_SECONDARY} text-sm`}
            >
              <RotateCcw size={14} /> Reset scoring to defaults
            </button>
          </div>
        </div>
        )}
      </div>
    </div>
  </>);
}

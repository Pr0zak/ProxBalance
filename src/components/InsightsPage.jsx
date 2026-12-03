import { Activity, TrendingUp, Clock, CheckCircle, Cpu, Power, Wrench } from './Icons.jsx';
import { GLASS_CARD } from '../utils/designTokens.js';
import SectionHeader from './SectionHeader.jsx';
import OutcomesByDay from './insights/OutcomesByDay.jsx';
import NodeTrends, { RangePicker } from './insights/NodeTrends.jsx';
import Forecasts, { ForecastsClear, forecastsEmpty } from './insights/Forecasts.jsx';
import RhythmHeatmap, { MetricPicker } from './insights/RhythmHeatmap.jsx';
import Rightsizing, { RightsizingSummary } from './insights/Rightsizing.jsx';
import FailureSim, { StorageModePicker } from './insights/FailureSim.jsx';
import RollingUpdate from './insights/RollingUpdate.jsx';
import { readStorageMode, writeStorageMode, ROUTE_PREFIX } from './insights/failureModel.js';
import { RANGES, useLoad } from './insights/shared.jsx';
import { fetchNodeTrends, fetchWorkloadPatterns, fetchForecasts, fetchRightsizing, fetchNodeFailure, fetchRollingUpdatePlan } from '../api/client.js';
import { scrollBehavior } from '../utils/motion.js';

const { useState, useEffect, useRef } = React;

const RANGE_KEY = 'insightsTrendDays';

// Remembered per browser; a convenience only, so every access is guarded.
function readRange() {
  try {
    const v = Number(localStorage.getItem(RANGE_KEY));
    return RANGES.some(([d]) => d === v) ? v : 7;
  } catch { return 7; }
}

function WorkloadRhythm({ clusterNodes, schedule, metric, threshold }) {
  const [{ data }] = useLoad(() => fetchWorkloadPatterns());
  // The heatmap is computed from the collector's RRD series; the backend's
  // pattern analysis only contributes the weekly-cycle / burst notes.
  return (
    <RhythmHeatmap
      clusterNodes={clusterNodes}
      schedule={schedule}
      metric={metric}
      threshold={threshold}
      patterns={data?.patterns || []}
      patternsTz={data?.timezone}
    />
  );
}

/**
 * Insights — surfaces the analysis the backend already computes but the UI
 * never showed: trend projections, forecasts, workload rhythm, and measured
 * migration outcomes.
 */
// Jump links at the top of the page; ids match the section cards below.
const JUMPS = [
  { id: 'insights-trends', label: 'Node trends' },
  { id: 'insights-forecasts', label: 'Forecasts' },
  { id: 'insights-rhythm', label: 'Workload rhythm' },
  { id: 'insights-failure', label: 'What if a node fails?' },
  { id: 'insights-rolling', label: 'Rolling update plan' },
  { id: 'insights-rightsizing', label: 'Right-sizing' },
  { id: 'insights-outcomes', label: 'Migration outcomes' },
];
const jumpTo = (id) => document.getElementById(id)?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });

export default function InsightsPage({ cpuThreshold, memThreshold, iowaitThreshold, clusterNodes, clusterGuests, automationConfig, routeTab, chartJsLoaded, loadChartJs }) {
  const [trendDays, setTrendDays] = useState(readRange);
  const [rhythmMetric, setRhythmMetric] = useState('cpu');
  const changeRange = (d) => {
    setTrendDays(d);
    try { localStorage.setItem(RANGE_KEY, String(d)); } catch { /* per-viewer nicety only */ }
  };
  // One trends fetch shared by Node trends and Forecasts so both describe the same window.
  const [trendsState] = useLoad(
    () => fetchNodeTrends(trendDays, cpuThreshold, memThreshold, { iowaitThreshold, series: true }),
    [trendDays, cpuThreshold, memThreshold, iowaitThreshold]
  );
  const thresholds = { cpu: cpuThreshold, memory: memThreshold, iowait: iowaitThreshold };
  const [engineState] = useLoad(() => fetchForecasts());
  const [rightsizingState] = useLoad(() => fetchRightsizing());
  // Nothing projected: Forecasts shrinks to one line and the rhythm card takes the full width.
  const noForecasts = forecastsEmpty(trendsState, engineState);

  // "What if a node fails?": #/insights/failure-<node> opens it on that node.
  // With no HA-managed guest, an unplanned failure is the realistic view.
  const noHa = clusterGuests ? !Object.values(clusterGuests).some(g => g.ha_managed) : false;
  const [failStorage, setFailStorage] = useState(() => readStorageMode(noHa ? 'strict' : 'capacity'));
  const changeFailStorage = (m) => { setFailStorage(m); writeStorageMode(m); };
  // N-1 chips always use the capacity view; the toggle only changes the selected node's detail.
  const [failSummary] = useLoad(() => fetchNodeFailure(null, 'capacity'));
  const routedNode = routeTab && routeTab.startsWith(ROUTE_PREFIX) ? routeTab.slice(ROUTE_PREFIX.length) : null;
  const failRef = useRef(null);
  useEffect(() => {
    if (routedNode && failRef.current) failRef.current.scrollIntoView({ block: 'start' });
  }, [routedNode]);
  const [rollingState] = useLoad(() => fetchRollingUpdatePlan());
  const showStoragePicker = failStorage === 'strict' || (failSummary.data?.local_storage_guests || 0) > 0;

  return (
    <div className="pb-4 sm:pb-0">
      <div id="main" role="main" tabIndex={-1} className="max-w-screen-2xl mx-auto p-4 space-y-4 focus:outline-none">
        <div>
          <h1 className="text-xl font-bold text-pb-text dark:text-white">Insights</h1>
          <p className="text-sm text-pb-text2 dark:text-gray-400">Where load is heading, and what the cluster can survive.</p>
          <nav aria-label="Insights sections" className="mt-2 flex flex-wrap gap-x-4 gap-y-0 text-sm">
            {JUMPS.filter(j => !(noForecasts && j.id === 'insights-forecasts')).map(j => (
              <button key={j.id} type="button" onClick={() => jumpTo(j.id)}
                className="min-h-[44px] sm:min-h-0 whitespace-nowrap text-blue-700 dark:text-blue-400 hover:underline underline-offset-2">
                {j.label}
              </button>
            ))}
          </nav>
        </div>
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          <div id="insights-trends" className={`${GLASS_CARD} xl:col-span-2 scroll-mt-20`}>
            <SectionHeader title="Node trends" icon={Activity} accent={['blue', 'cyan']} right={<RangePicker value={trendDays} onChange={changeRange} />} />
            <NodeTrends state={trendsState} days={trendDays} thresholds={thresholds} clusterNodes={clusterNodes} />
          </div>
          {noForecasts ? (
            <div id="insights-forecasts" className={`${GLASS_CARD} xl:col-span-2 !py-3 scroll-mt-20`}>
              <ForecastsClear days={trendDays} trends={trendsState.data} />
            </div>
          ) : (
            <div id="insights-forecasts" className={`${GLASS_CARD} scroll-mt-20`}>
              <SectionHeader title="Forecasts" icon={TrendingUp} accent={['orange', 'red']} />
              <Forecasts trendsState={trendsState} days={trendDays} engineState={engineState} chartReady={chartJsLoaded} loadChartJs={loadChartJs} />
            </div>
          )}
          <div id="insights-rhythm" className={`${GLASS_CARD} ${noForecasts ? 'xl:col-span-2' : ''} scroll-mt-20`}>
            <SectionHeader title="Workload rhythm" icon={Clock} accent={['indigo', 'violet']} right={<MetricPicker value={rhythmMetric} onChange={setRhythmMetric} />} />
            <WorkloadRhythm
              clusterNodes={clusterNodes}
              schedule={automationConfig?.schedule}
              metric={rhythmMetric}
              threshold={rhythmMetric === 'cpu' ? cpuThreshold : iowaitThreshold}
            />
          </div>
          <div ref={failRef} id="insights-failure" className={`${GLASS_CARD} xl:col-span-2 scroll-mt-20`}>
            <SectionHeader title="What if a node fails?" icon={Power} accent={['red', 'rose']} right={showStoragePicker ? <StorageModePicker value={failStorage} onChange={changeFailStorage} /> : null} />
            <FailureSim storage={failStorage} routedNode={routedNode} summaryState={failSummary} />
          </div>
          <div id="insights-rolling" className={`${GLASS_CARD} xl:col-span-2 scroll-mt-20`}>
            <SectionHeader title="Rolling update plan" icon={Wrench} accent={['amber', 'orange']} />
            <RollingUpdate state={rollingState} />
          </div>
          <div id="insights-rightsizing" className={`${GLASS_CARD} xl:col-span-2 scroll-mt-20`}>
            <SectionHeader title="Right-sizing" icon={Cpu} accent={['teal', 'cyan']} />
            <RightsizingSummary data={rightsizingState.data} />
            <Rightsizing state={rightsizingState} />
          </div>
          <div id="insights-outcomes" className={`${GLASS_CARD} xl:col-span-2 scroll-mt-20`}>
            <SectionHeader title="Migration outcomes" icon={CheckCircle} accent={['emerald', 'green']} />
            <p className="text-sm text-pb-text2 dark:text-gray-400 -mt-2 mb-3">Did recent moves relieve the source node?</p>
            <OutcomesByDay />
          </div>
        </div>
      </div>
    </div>
  );
}

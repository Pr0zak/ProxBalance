import { Filter } from '../../Icons.jsx';
import { INNER_CARD, BTN_SECONDARY, TAP_TARGET } from '../../../utils/designTokens.js';

export default function RecommendationFilters({
  recommendations,
  showRecFilters, setShowRecFilters,
  recFilterConfidence, setRecFilterConfidence,
  recFilterSourceNode, setRecFilterSourceNode,
  recFilterTargetNode, setRecFilterTargetNode,
  recSortBy, setRecSortBy,
  recSortDir, setRecSortDir
}) {
  if (!recommendations.length) return null;

  return (
    <div className="mb-3">
      <button
        type="button"
        onClick={() => setShowRecFilters(prev => !prev)}
        aria-expanded={showRecFilters}
        className={`${TAP_TARGET} flex items-center gap-1.5 text-xs text-pb-text2 dark:text-gray-400 hover:text-pb-text dark:hover:text-gray-300 transition-colors mb-2`}
      >
        <Filter size={12} />
        {showRecFilters ? 'Hide filters' : 'Filter and sort'}
        {(recFilterConfidence || recFilterTargetNode || recFilterSourceNode || recSortBy) && (
          <span className="ml-1 px-1.5 py-0.5 bg-orange-50 dark:bg-orange-900/40 text-orange-700 dark:text-orange-400 rounded text-[11px] font-medium">Active</span>
        )}
      </button>
      {showRecFilters && (
        <div className={`flex flex-wrap items-center gap-2 p-2 mb-2 ${INNER_CARD}`}>
          <select
            aria-label="Minimum confidence"
            value={recFilterConfidence}
            onChange={e => setRecFilterConfidence(e.target.value)}
            className="text-xs px-2 py-1.5 rounded border border-pb-border dark:border-slate-600 bg-pb-surface2 dark:bg-slate-700 text-pb-text dark:text-gray-300"
          >
            <option value="">Min Confidence: Any</option>
            <option value="80">&ge; 80%</option>
            <option value="60">&ge; 60%</option>
            <option value="40">&ge; 40%</option>
            <option value="20">&ge; 20%</option>
          </select>
          <select
            aria-label="Source node"
            value={recFilterSourceNode}
            onChange={e => setRecFilterSourceNode(e.target.value)}
            className="text-xs px-2 py-1.5 rounded border border-pb-border dark:border-slate-600 bg-pb-surface2 dark:bg-slate-700 text-pb-text dark:text-gray-300"
          >
            <option value="">Source: All Nodes</option>
            {[...new Set(recommendations.map(r => r.source_node))].sort().map(n => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
          <select
            aria-label="Target node"
            value={recFilterTargetNode}
            onChange={e => setRecFilterTargetNode(e.target.value)}
            className="text-xs px-2 py-1.5 rounded border border-pb-border dark:border-slate-600 bg-pb-surface2 dark:bg-slate-700 text-pb-text dark:text-gray-300"
          >
            <option value="">Target: All Nodes</option>
            {[...new Set(recommendations.map(r => r.target_node))].sort().map(n => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
          <select
            aria-label="Sort by"
            value={recSortBy}
            onChange={e => setRecSortBy(e.target.value)}
            className="text-xs px-2 py-1.5 rounded border border-pb-border dark:border-slate-600 bg-pb-surface2 dark:bg-slate-700 text-pb-text dark:text-gray-300"
          >
            <option value="">Sort: Default</option>
            <option value="score_improvement">Score Improvement</option>
            <option value="confidence_score">Confidence</option>
            <option value="risk_score">Risk Score</option>
            <option value="cost_benefit_ratio">Cost-Benefit Ratio</option>
          </select>
          <button
            onClick={() => setRecSortDir(d => d === 'desc' ? 'asc' : 'desc')}
            className="text-xs px-2 py-1.5 rounded-xl border border-pb-border dark:border-slate-600/50 bg-white dark:bg-gray-700/60 text-pb-text dark:text-gray-300 hover:bg-slate-50 dark:hover:bg-gray-600/80 transition-all duration-150"
            title={`Sort direction: ${recSortDir}`}
          >
            {recSortDir === 'desc' ? '\u2193 Desc' : '\u2191 Asc'}
          </button>
          {(recFilterConfidence || recFilterTargetNode || recFilterSourceNode || recSortBy) && (
            <button
              onClick={() => { setRecFilterConfidence(''); setRecFilterTargetNode(''); setRecFilterSourceNode(''); setRecSortBy(''); }}
              className="text-xs px-2 py-1.5 text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300"
            >
              Clear All
            </button>
          )}
        </div>
      )}
    </div>
  );
}

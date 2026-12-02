// Checks thresholdAxis (nodeSeries.js): limits with the same value share one
// label instead of the later one hiding the earlier.
// Run: node tests/js/threshold-axis.mjs
import { build } from 'esbuild';
const out = await build({ stdin: { contents: "export { thresholdAxis } from './src/components/dashboard/nodeSeries.js';", resolveDir: process.cwd(), loader: 'js' },
  bundle: true, format: 'esm', write: false, define: { React: 'globalThis.React' } });
globalThis.React = { useState: () => [0, () => {}], useEffect: () => {}, useCallback: (f) => f, useRef: () => ({}), useMemo: (f) => f() };
const { thresholdAxis } = await import('data:text/javascript,' + encodeURIComponent(out.outputFiles[0].text));

let bad = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) { bad++; console.log(`FAIL ${name}: got ${g}, want ${w}`); } else console.log(`ok   ${name}`);
};
const ax = thresholdAxis([
  { value: 80, color: '#f00', label: 'CPU 80' },
  { value: 80, color: '#0f0', label: 'Mem 80' },
  { value: 20, color: '#00f', label: 'IOWait 20' },
], 100);
const ticks = (a) => { const axis = {}; a.afterBuildTicks(axis); return axis.ticks.map(t => a.ticks.callback(t.value)); };
eq('equal limits share a label', ticks(ax), ['IOWait 20', 'CPU/Mem 80']);
eq('shared label is neutral', ax.ticks.color({ tick: { value: 80 } }), '#9ca3af');
eq('single limit keeps its colour', ax.ticks.color({ tick: { value: 20 } }), '#00f');
eq('different limits stay apart', ticks(thresholdAxis([{ value: 70, label: 'CPU 70' }, { value: 80, label: 'Mem 80' }], 100)), ['CPU 70', 'Mem 80']);
if (bad) { console.log(`${bad} failed`); process.exit(1); }

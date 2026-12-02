// GPU line on the node charts: buildNodeSeries aggregates the optional `gpu`
// value, missing samples stay gaps (never 0), and chartMetrics adds GPU only
// when a node's series has data.
// Run: node tests/js/gpu-series.mjs
import { build } from 'esbuild';
import assert from 'node:assert/strict';
const out = await build({ stdin: { contents: "export * from './src/components/dashboard/nodeSeries.js';", resolveDir: process.cwd(), loader: 'js' },
  bundle: true, format: 'esm', write: false, define: { React: 'globalThis.React' } });
globalThis.React = { useState: () => [0, () => {}], useEffect: () => {}, useCallback: (f) => f };
const S = await import('data:text/javascript,' + encodeURIComponent(out.outputFiles[0].text));

const t0 = 1792970400;
const day = Array.from({ length: 60 }, (_, i) => ({ time: t0 + i * 60, cpu: 10, mem: 50, iowait: 1 }));

// No GPU anywhere: series carries null gpu windows and the chart keeps the three base metrics.
let s = S.buildNodeSeries({ day }, '1d');
assert.ok(s.pts.every(p => p.gpu.avg === null && p.gpu.min === null && p.gpu.max === null));
assert.deepEqual(S.chartMetrics(s.pts).map(m => m.key), ['cpu', 'mem', 'iowait']);

// GPU on the second half only: the first half stays null, the rest averages the samples.
const withGpu = day.map((p, i) => (i >= 30 ? { ...p, gpu: i % 2 ? 40 : 20 } : p));
s = S.buildNodeSeries({ day: withGpu }, '1d');
assert.deepEqual(S.chartMetrics(s.pts).map(m => m.key), ['cpu', 'mem', 'iowait', 'gpu']);
const first = s.pts[0], late = s.pts.find(p => p.time >= t0 + 32 * 60);
assert.equal(first.gpu.avg, null, 'a window without GPU samples is a gap, not 0');
assert.equal(late.gpu.min, 20);
assert.equal(late.gpu.max, 40);
assert.equal(late.gpu.avg, 30);

// The legend value reads the node's current figure and is absent without a GPU.
assert.equal(S.GPU_METRIC.current({ gpu: { util_percent: 12.5 } }), 12.5);
assert.equal(S.GPU_METRIC.current({}), undefined);

// GPU is the secondary, dashed series; the scored metrics are not.
assert.equal(S.GPU_METRIC.secondary, true);
assert.ok(S.GPU_DASH.length === 2);
assert.ok(S.RESOURCE_METRICS.every(m => !m.secondary));

// gpuState: one rule for the legend chip and the line, per selected period.
assert.equal(S.gpuState({ trend_data: { day } }, '1d'), null, 'no GPU and no history: no chip');
let g = S.gpuState({ gpu: { util_percent: 12.5 }, trend_data: { day: withGpu } }, '1d');
assert.deepEqual(g, { value: 12.5, hasLine: true, note: null });
g = S.gpuState({ gpu: { util_percent: 12.5 }, trend_data: { day } }, '1d');
assert.equal(g.hasLine, false);
assert.match(g.note, /No GPU history in this period/);
g = S.gpuState({ gpu: { name: 'GTX' }, trend_data: { day: withGpu } }, '1d');
assert.equal(g.value, undefined, 'a missing reading stays missing, never 0');
assert.match(g.note, /No GPU reading in the last 5 minutes/);
g = S.gpuState({ trend_data: { day: withGpu } }, '1d');
assert.equal(g.hasLine, true, 'history keeps the chip when the exporter stops reporting');
assert.match(g.note, /not reporting/);
// GPU samples only outside the selected period: no line there, so no chip either.
const oldGpu = day.map((p, i) => (i < 10 ? { ...p, gpu: 30 } : p));
const hourRows = day.slice(30);
assert.equal(S.gpuState({ trend_data: { day: oldGpu, hour: hourRows } }, '1h'), null);

// gpuFacts lists only what the exporter reports.
assert.deepEqual(S.gpuFacts({ name: 'GTX 1650', mem_used_bytes: 1024 ** 3, mem_total_bytes: 4 * 1024 ** 3, temperature_c: 53.6, power_w: 31 }),
  ['GTX 1650', 'VRAM 1.0 / 4.0 GiB', '54 °C', '31.0 W']);
assert.deepEqual(S.gpuFacts({ name: 'Intel UHD 630', power_w: 2.25 }), ['Intel UHD 630', '2.3 W']);
assert.deepEqual(S.gpuFacts(undefined), []);
console.log('gpu-series: ok');

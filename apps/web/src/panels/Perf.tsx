// Performance panel: live stats from the editor's 4 Hz perf snapshot, scene generators and the in-app
// benchmarks (the same calls tools/bench makes through window.editor). The log is UI state, not scene data.

import { memo, useDeferredValue, useState } from 'react';
import type { BenchResult, Editor, Mix } from '@linorahq/editor';
import { useStore } from '../shell/useStore.ts';

const SIZES = [10_000, 100_000, 1_000_000, 2_000_000, 5_000_000];
const PAGES = [1, 10, 100, 1000, 4000];
const MIXES: [Mix, string][] = [
  ['mixed', 'Mixed shapes'],
  ['rect', 'Rectangles'],
  ['ellipse', 'Ellipses'],
  ['star', 'Stars + polygons'],
  ['line', 'Lines + arrows'],
];

function short(n: number): string {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(0)}K`;
  return String(n);
}

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(0)} MB`;

/** Waits for the frame after the next one (it carries the GPU upload of what was just generated). */
const afterUpload = (fn: () => void) => requestAnimationFrame(() => requestAnimationFrame(fn));

interface LogLine {
  id: number;
  title: string;
  text: string;
}

const Stats = memo(function Stats({ ed }: { ed: Editor }) {
  const p = useDeferredValue(useStore(ed.store.perf));
  const heap = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  const rows: [string, string][] = [
    ['FPS', p.fps ? String(p.fps) : 'idle'],
    ['CPU / frame', `${p.cpuMs.toFixed(2)} ms`],
    ['GPU / frame', p.gpuMs >= 0 ? `${p.gpuMs.toFixed(2)} ms` : ed.renderer.hasGpuTimer ? '–' : 'n/a'],
    ['Objects', p.layers.toLocaleString()],
    ['Primitives', p.instances.toLocaleString()],
    ['Drawn', p.drawn.toLocaleString()],
    ['LOD chunks', p.lodChunks.toLocaleString()],
    ['Draw calls', String(p.drawCalls)],
    ['Scene memory', `${p.cpuMB} MB CPU + ${p.gpuMB} MB GPU`],
    ['JS heap', heap ? mb(heap.usedJSHeapSize) : 'n/a'],
  ];
  return (
    <div className="stats">
      {rows.map(([k, v]) => (
        <span key={k} className="stat">
          <span>{k}</span>
          <b>{v}</b>
        </span>
      ))}
    </div>
  );
});

export const PerfPanel = memo(function PerfPanel({ ed }: { ed: Editor }) {
  const [mix, setMix] = useState<Mix>('mixed');
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<LogLine[]>([]);
  const add = (title: string, text: string) => setLog((l) => [{ id: (l[0]?.id ?? 0) + 1, title, text }, ...l].slice(0, 50));
  const upload = () => {
    const up = ed.renderer.stats;
    return up.uploadBytes ? `, GPU upload ${mb(up.uploadBytes)} in ${up.uploadMs.toFixed(0)} ms` : '';
  };

  const generate = (key: string, msg: string, run: () => void) => {
    setBusy(key);
    ed.toast(msg);
    // let the toast paint before the main thread is busy
    setTimeout(() => {
      try {
        run();
      } finally {
        setBusy(null);
      }
    }, 30);
  };
  const addSite = (n: number) =>
    generate(`site${n}`, `Generating ${n.toLocaleString()} page${n > 1 ? 's' : ''}…`, () => {
      const r = ed.addSite(n);
      if (!r) return;
      if (n > 1) ed.toast(`${n.toLocaleString()} pages added · ⇧1 to see them all`);
      afterUpload(() => add(`+${n} page${n > 1 ? 's' : ''}`, `: ${r.nodes.toLocaleString()} layers, ${r.prims.toLocaleString()} primitives in ${r.ms.toFixed(0)} ms${upload()}`));
    });
  const addStress = (n: number) =>
    generate(`shapes${n}`, `Generating ${n.toLocaleString()} shapes…`, () => {
      const ms = ed.addStress(n, mix);
      if (ms < 0) return;
      afterUpload(() => add(`+${short(n)}`, ` generated in ${ms.toFixed(0)} ms${upload()}`));
    });
  const onBench = (r: BenchResult) => {
    const gpu = r.gpuAvg >= 0 ? `, GPU ${r.gpuAvg.toFixed(2)} ms` : '';
    const name = r.mode === 'view' ? 'Pan/zoom' : r.mode === 'tour' ? 'Page tour' : 'Drag-all';
    add(name, ` · ${short(r.objects)} layers, ${short(r.prims)} prims: ${r.fps.toFixed(0)} fps, p95 frame ${r.p95Interval.toFixed(1)} ms, CPU ${r.cpuAvg.toFixed(2)} ms (p95 ${r.cpuP95.toFixed(2)})${gpu}`);
  };
  const bench = (mode: 'view' | 'transform' | 'tour', empty: string) => {
    if (!ed.runBenchmark(mode, onBench)) ed.toast(empty);
  };

  return (
    <>
      <div className="section-title">Performance</div>
      <Stats ed={ed} />
      <div className="section-title sub">Website mockup</div>
      <div className="row site-btns">
        {PAGES.map((n) => (
          <button key={n} className="btn" disabled={busy !== null} title={`Generate ${n} website page${n > 1 ? 's' : ''} (frames with text, buttons, cards, images)`} onClick={() => addSite(n)}>
            +{n} page{n > 1 ? 's' : ''}
          </button>
        ))}
      </div>
      <div className="section-title sub">Random shapes</div>
      <div className="row">
        <select className="mix" aria-label="Shape mix" value={mix} onChange={(e) => setMix(e.target.value as Mix)}>
          {MIXES.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="row add-btns">
        {SIZES.map((n) => (
          <button key={n} className="btn" disabled={busy !== null} onClick={() => addStress(n)}>
            +{short(n)}
          </button>
        ))}
      </div>
      <div className="row">
        <button className="btn bench-view" title="6s scripted zoom + pan across all content" onClick={() => bench('view', 'Add some shapes first')}>
          Benchmark pan/zoom
        </button>
        <button className="btn bench-xf" title="Selects everything and moves/scales it on the GPU for 4s" onClick={() => bench('transform', 'Add some shapes first')}>
          Benchmark drag-all
        </button>
      </div>
      <div className="row">
        <button className="btn bench-tour" title="10s: read a page at 100%, zoom out to the whole site, dive into another page" onClick={() => bench('tour', 'Add website pages first')}>
          Benchmark page tour
        </button>
      </div>
      <div className="row">
        <button
          className="btn danger clear"
          onClick={() => {
            ed.clearAll();
            add('Canvas cleared', '');
          }}
        >
          Clear canvas
        </button>
      </div>
      <div className="log">
        {log.map((l) => (
          <div key={l.id}>
            <b>{l.title}</b>
            {l.text}
          </div>
        ))}
      </div>
      <div className="gpu-name">{ed.renderer.renderer}</div>
    </>
  );
});

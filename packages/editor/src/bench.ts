// Scripted benchmarks (perf panel, tools/bench): view (zoom 24x in and out while panning), transform
// (GPU-side move + scale of everything) and tour (read a page, zoom out to the site, read another).
// Behaviour is unchanged from the POC; the editor's loop calls benchStep before each rendered frame.

import { mean, percentile, type Box } from '@linorahq/engine';
import type { Editor } from './editor.ts';

export type BenchMode = 'view' | 'transform' | 'tour';

export interface BenchResult {
  mode: BenchMode;
  objects: number;
  prims: number;
  frames: number;
  fps: number;
  p95Interval: number;
  cpuAvg: number;
  cpuP95: number;
  gpuAvg: number;
}

export interface Bench {
  mode: BenchMode;
  path: { t: number; x: number; y: number; z: number }[];
  t0: number;
  dur: number;
  frames: number[];
  cpu: number[];
  gpu: number[];
  z0: number;
  cx: number;
  cy: number;
  W: number;
  H: number;
  prevSel: Int32Array | null;
  done: (r: BenchResult) => void;
}

export function runBenchmark(ed: Editor, mode: BenchMode, done: (r: BenchResult) => void): boolean {
  ed.engine.update(ed.doc);
  const b = ed.engine.contentBounds();
  if (!b || ed.bench || ed.drag) return false;
  const path = mode === 'tour' ? tourPath(ed, b) : [];
  if (mode === 'tour' && !path.length) return false;
  ed.cam.fit(b);
  let prevSel: Int32Array | null = null;
  if (mode === 'transform') {
    prevSel = ed.selection.slice();
    ed.selectAll();
  }
  ed.hover = -1;
  ed.bench = {
    mode,
    path,
    t0: -1,
    dur: mode === 'view' ? 6000 : mode === 'tour' ? 10000 : 4000,
    frames: [],
    cpu: [],
    gpu: [],
    z0: ed.cam.zoom,
    cx: (b.minX + b.maxX) / 2,
    cy: (b.minY + b.maxY) / 2,
    W: b.maxX - b.minX,
    H: b.maxY - b.minY,
    prevSel,
    done,
  };
  ed.requestRender();
  return true;
}

/** Advances the running benchmark to frame time `t` (camera or GPU transform). */
export function benchStep(ed: Editor, t: number) {
  const B = ed.bench!;
  if (B.t0 < 0) B.t0 = t;
  const u = (t - B.t0) / B.dur;
  if (u >= 1) return finishBench(ed);
  if (B.mode === 'tour') {
    // piecewise path, eased per segment; zoom interpolated in log space
    const P = B.path;
    let i = 0;
    while (i < P.length - 2 && u > P[i + 1].t) i++;
    const a = P[i];
    const c = P[i + 1];
    const k = Math.min(1, Math.max(0, (u - a.t) / (c.t - a.t)));
    const e = k * k * (3 - 2 * k);
    const z = Math.exp(Math.log(a.z) + (Math.log(c.z) - Math.log(a.z)) * e);
    ed.cam.centerOn(a.x + (c.x - a.x) * e, a.y + (c.y - a.y) * e, z);
    ed.emit('camera');
  } else if (B.mode === 'view') {
    // zoom in 24x and back out while panning across the content
    const z = B.z0 * Math.pow(24, Math.sin(Math.PI * u));
    ed.cam.centerOn(B.cx + B.W * 0.25 * Math.sin(2 * Math.PI * u), B.cy + B.H * 0.2 * Math.sin(4 * Math.PI * u), z);
    ed.emit('camera');
  } else {
    // move + scale every object at once (GPU-side transform)
    const a = 4 * Math.PI * u;
    const s = 1 + 0.15 * Math.sin(a);
    ed.xf = { ax: B.cx, ay: B.cy, sx: s, sy: s, tx: B.W * 0.05 * Math.sin(a), ty: B.H * 0.05 * Math.cos(a) };
  }
  ed.requestRender();
}

/**
 * Page tour: read the first page top to bottom at 100% (or page-width) zoom, zoom out to the whole
 * site, then dive into a distant page and read it too. Needs generated pages.
 */
function tourPath(ed: Editor, all: Box): Bench['path'] {
  const live = ed.pages.filter((p) => ed.engine.hitTest(p.minX + 1, p.minY + 1, 0) >= 0); // not undone
  if (!live.length) return [];
  const cam = ed.cam;
  const p = live[0];
  const q = live[Math.floor(live.length * 0.7)];
  const zr = Math.min(1, (cam.vw - 64) / (p.maxX - p.minX));
  const half = cam.vh / (2 * zr);
  const zAll = Math.min((cam.vw - 128) / (all.maxX - all.minX), (cam.vh - 128) / (all.maxY - all.minY), 1);
  const midX = (p.minX + p.maxX) / 2;
  const qx = (q.minX + q.maxX) / 2;
  return [
    { t: 0, x: midX, y: p.minY + half, z: zr },
    { t: 0.3, x: midX, y: Math.max(p.minY + half, p.maxY - half), z: zr },
    { t: 0.5, x: (all.minX + all.maxX) / 2, y: (all.minY + all.maxY) / 2, z: zAll },
    { t: 0.7, x: qx, y: (q.minY + q.maxY) / 2, z: Math.min(0.25, zr) },
    { t: 0.85, x: qx, y: q.minY + half, z: zr },
    { t: 1, x: qx, y: Math.min(q.maxY - half, q.minY + half * 4), z: zr },
  ];
}

function finishBench(ed: Editor) {
  const B = ed.bench!;
  ed.bench = null;
  ed.xf = null;
  if (B.prevSel) ed.setSelection(B.prevSel);
  const iv: number[] = [];
  for (let i = 1; i < B.frames.length; i++) iv.push(B.frames[i] - B.frames[i - 1]);
  const span = B.frames.length > 1 ? B.frames[B.frames.length - 1] - B.frames[0] : 1;
  B.done({
    mode: B.mode,
    objects: ed.engine.scene.liveCount,
    prims: ed.engine.scene.primCount,
    frames: B.frames.length,
    fps: ((B.frames.length - 1) * 1000) / span,
    p95Interval: percentile(iv, 95),
    cpuAvg: mean(B.cpu),
    cpuP95: percentile(B.cpu, 95),
    gpuAvg: B.gpu.length ? mean(B.gpu) : -1,
  });
  ed.requestRender();
  ed.emit('camera');
}

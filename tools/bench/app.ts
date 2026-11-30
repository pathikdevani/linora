// Page-level helpers shared by the bench modes (run.ts): load the app, generate a reference scene
// through `window.editor` exactly as the perf panel buttons do, run the in-app benchmarks and the
// zoom sweep. Every function passed to page.evaluate is self-contained (serialized into the page).

import type { Page } from 'playwright';

export type SceneName = 'website' | 'shapes';
export type BenchMode = 'view' | 'transform' | 'tour';
export const MODES: Record<SceneName, BenchMode[]> = { website: ['view', 'transform', 'tour'], shapes: ['view', 'transform'] };
/** Zoom multipliers relative to "fit all" (the pan/zoom benchmark spans 1x..24x). */
export const SWEEP_LEVELS = [1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 48];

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

export interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** The slice of the web app's Editor that the benchmark relies on (exposed as `window.editor`). */
export interface BenchEditor {
  runBenchmark(mode: BenchMode, done: (r: BenchResult) => void): boolean;
  addSite(n: number): { ids: Int32Array; prims: number; ms: number } | null;
  addStress(n: number, mix: string): number;
  clearAll(): void;
  requestRender(): void;
  scene: { liveCount: number; primCount: number; primCap: number; objCap: number; chunkCap: number; contentBounds(): Box | null };
  cam: { zoom: number; fit(b: Box): void; centerOn(x: number, y: number, z: number): void };
  perf: { lastCpu: number };
  renderer: {
    renderer: string;
    hasGpuTimer: boolean;
    onGpuTime: ((ms: number) => void) | null;
    stats: { uploadBytes: number; uploadMs: number };
  };
  /** Since WP-E0 (packages/engine): typed-array and GPU accounting. Absent on the pre-split code. */
  engine?: { memoryReport(): unknown };
}
export type Win = typeof globalThis & { editor?: BenchEditor };

export function median(v: number[]): number {
  if (!v.length) return NaN;
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

export async function loadApp(page: Page, url: string) {
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!(globalThis as Win).editor, null, { timeout: 60_000 });
  const wallMs = Date.now() - t0;
  const nav = await page.evaluate(() => {
    const n = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    return { domContentLoadedMs: n ? n.domContentLoadedEventEnd : -1, loadEventMs: n ? n.loadEventEnd : -1, readyMs: performance.now() };
  });
  return { wallMs, ...nav };
}

/** Idle rAF rate (the display's refresh rate when vsync-bound: 120 ProMotion, 160 on the reference monitor, 60 headless). */
export async function measureRefreshHz(page: Page): Promise<number> {
  await page.waitForTimeout(500);
  return page.evaluate(
    () =>
      new Promise<number>((res) => {
        let n = -1;
        let t0 = 0;
        const tick = (t: number) => {
          if (n < 0) t0 = t;
          n++;
          if (t - t0 < 2000) requestAnimationFrame(tick);
          else res((n * 1000) / (t - t0));
        };
        requestAnimationFrame(tick);
      }),
  );
}

export async function generate(page: Page, scene: SceneName) {
  return page.evaluate(
    (scene) =>
      new Promise<{ objects: number; prims: number; genMs: number; wallMs: number; uploadBytes: number; uploadMs: number }>((res, rej) => {
        const ed = (globalThis as Win).editor!;
        const t0 = performance.now();
        let genMs: number;
        if (scene === 'website') {
          const r = ed.addSite(4000);
          if (!r) return rej(new Error('addSite failed'));
          genMs = r.ms;
        } else {
          genMs = ed.addStress(5_000_000, 'mixed');
          if (genMs < 0) return rej(new Error('addStress failed'));
        }
        // Same as the perf panel: the frame after generation carries the GPU upload.
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const st = ed.renderer.stats;
            res({
              objects: ed.scene.liveCount,
              prims: ed.scene.primCount,
              genMs,
              wallMs: performance.now() - t0,
              uploadBytes: st.uploadBytes,
              uploadMs: st.uploadMs,
            });
          }),
        );
      }),
    scene,
  );
}

export async function bench(page: Page, mode: BenchMode): Promise<BenchResult> {
  return page.evaluate(
    (mode) =>
      new Promise<BenchResult>((res, rej) => {
        const ed = (globalThis as Win).editor!;
        if (!ed.runBenchmark(mode, res)) rej(new Error(`runBenchmark(${mode}) refused`));
      }),
    mode,
  );
}

export function summarize(runs: BenchResult[]) {
  return {
    fps: round(median(runs.map((r) => r.fps)), 1),
    fpsMin: round(Math.min(...runs.map((r) => r.fps)), 1),
    p95FrameMs: round(median(runs.map((r) => r.p95Interval))),
    cpuAvgMs: round(median(runs.map((r) => r.cpuAvg))),
    cpuP95Ms: round(median(runs.map((r) => r.cpuP95))),
    gpuAvgMs: round(median(runs.map((r) => r.gpuAvg))),
    gpuAvgMaxMs: round(Math.max(...runs.map((r) => r.gpuAvg))),
  };
}

export interface SweepLevel {
  mult: number;
  zoom: number;
  /** Median / p95 rAF interval while re-rendering every frame (uncapped: the render cost at this zoom). */
  frameMs: number;
  frameP95Ms: number;
  frames: number;
  /** Median GPU timer result, or -1 with fewer than MIN_GPU_SAMPLES samples. */
  gpuMs: number;
  gpuSamples: number;
  cpuMs: number;
}
const MIN_GPU_SAMPLES = 5;

/**
 * Holds each zoom level (centered, relative to fit-all) for `settleMs` + `measureMs`, re-rendering every
 * frame, and records frame intervals, CPU per frame and GPU timer results. Run it vsync-capped: then
 * every frame is timed (uncapped, the renderer's <= 4 in-flight queries resolve sparsely). GPU timer
 * values also depend on the GPU's clock state, which is lower at 60 Hz headless than at 120-160 Hz
 * headed. The 4 query results still in flight at each zoom change belong to the previous level and
 * are discarded.
 */
export async function zoomSweep(page: Page, levels: number[] = SWEEP_LEVELS, settleMs = 250, measureMs = 1500) {
  return page.evaluate(
    ({ levels, settleMs, measureMs, minGpu }) =>
      new Promise<SweepLevel[]>((res) => {
        const ed = (globalThis as Win).editor!;
        const b = ed.scene.contentBounds()!;
        ed.cam.fit(b);
        const z0 = ed.cam.zoom;
        const cx = (b.minX + b.maxX) / 2;
        const cy = (b.minY + b.maxY) / 2;
        const r = ed.renderer;
        const orig = r.onGpuTime;
        const IN_FLIGHT = 4;
        let gpu: number[] = [];
        let cpu: number[] = [];
        let stamps: number[] = [];
        let level = 0;
        let skip = IN_FLIGHT;
        let t0 = -1;
        const out: SweepLevel[] = [];
        const sorted = (v: number[]) => [...v].sort((a, c) => a - c);
        const pct = (v: number[], p: number) => {
          const s = sorted(v);
          return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : -1;
        };
        const measuring = (t: number) => t0 >= 0 && t - t0 >= settleMs;
        r.onGpuTime = (ms) => {
          orig?.(ms);
          if (skip > 0) skip--;
          else if (measuring(performance.now())) gpu.push(ms);
        };
        const start = () => {
          ed.cam.centerOn(cx, cy, z0 * levels[level]);
          skip = IN_FLIGHT;
          gpu = [];
          cpu = [];
          stamps = [];
          t0 = -1;
        };
        start();
        const tick = (t: number) => {
          if (t0 < 0) t0 = t;
          if (measuring(t)) {
            stamps.push(t);
            cpu.push(ed.perf.lastCpu);
          }
          if (t - t0 >= settleMs + measureMs) {
            const iv: number[] = [];
            for (let i = 1; i < stamps.length; i++) iv.push(stamps[i] - stamps[i - 1]);
            out.push({
              mult: levels[level],
              zoom: ed.cam.zoom,
              frameMs: pct(iv, 0.5),
              frameP95Ms: pct(iv, 0.95),
              frames: stamps.length,
              gpuMs: gpu.length >= minGpu ? pct(gpu, 0.5) : -1,
              gpuSamples: gpu.length,
              cpuMs: pct(cpu, 0.5),
            });
            level++;
            if (level >= levels.length) {
              r.onGpuTime = orig;
              ed.cam.fit(b);
              ed.requestRender();
              return res(out);
            }
            start();
          }
          ed.requestRender();
          requestAnimationFrame(tick);
        };
        ed.requestRender();
        requestAnimationFrame(tick);
      }),
    { levels, settleMs, measureMs, minGpu: MIN_GPU_SAMPLES },
  );
}

export function sweepSummary(sweep: SweepLevel[]) {
  const worstFrame = sweep.reduce((a, c) => (c.frameMs > a.frameMs ? c : a), sweep[0]);
  const worstGpu = sweep.reduce((a, c) => (c.gpuMs > a.gpuMs ? c : a), sweep[0]);
  return {
    levels: sweep.map((l) => ({ ...l, zoom: round(l.zoom, 5), frameMs: round(l.frameMs, 3), frameP95Ms: round(l.frameP95Ms, 3), gpuMs: round(l.gpuMs), cpuMs: round(l.cpuMs, 3) })),
    worstFrameMs: round(worstFrame.frameMs, 3),
    worstFrameAtMult: worstFrame.mult,
    worstGpuMs: round(worstGpu.gpuMs),
    worstGpuAtMult: worstGpu.mult,
  };
}

/**
 * Scripted drag with real pointer input (Playwright mouse -> CDP input events) of whatever is under
 * the stage centre, for `ms`, with whatever UI the page has (the web app's panels: `--app web
 * --scenario drag-ui`). Measures the frames the editor rendered during the drag (its perf.frame hook,
 * present in every build) and CPU per frame. The drag is committed on release, like a user's.
 */
export async function pointerDrag(page: Page, ms = 4000): Promise<BenchResult> {
  const box = (await page.locator('#stage').boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.evaluate(() => {
    const ed = (globalThis as Win).editor! as unknown as { perf: { frame(t: number, cpu: number): void }; fitAll(): void; zoomBy(f: number): void };
    ed.fitAll();
    ed.zoomBy(4);
    const w = globalThis as unknown as { __frames: number[]; __cpu: number[]; __rec: boolean };
    w.__frames = [];
    w.__cpu = [];
    w.__rec = false;
    const orig = ed.perf.frame.bind(ed.perf);
    ed.perf.frame = (t: number, cpu: number) => {
      orig(t, cpu);
      if (w.__rec) {
        w.__frames.push(t);
        w.__cpu.push(cpu);
      }
    };
  });
  await page.mouse.click(cx, cy);
  await page.waitForTimeout(100);
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.evaluate(() => ((globalThis as unknown as { __rec: boolean }).__rec = true));
  const t0 = Date.now();
  let i = 0;
  while (Date.now() - t0 < ms) {
    const a = (i++ / 60) * Math.PI * 2;
    await page.mouse.move(cx + Math.cos(a) * 120, cy + Math.sin(a) * 80);
  }
  const res = await page.evaluate(() => {
    const w = globalThis as unknown as { __frames: number[]; __cpu: number[]; __rec: boolean };
    w.__rec = false;
    const f = w.__frames;
    const iv: number[] = [];
    for (let k = 1; k < f.length; k++) iv.push(f[k] - f[k - 1]);
    iv.sort((x, y) => x - y);
    const span = f.length > 1 ? f[f.length - 1] - f[0] : 1;
    const cpu = w.__cpu.reduce((x, y) => x + y, 0) / Math.max(1, w.__cpu.length);
    const ed = (globalThis as Win).editor!;
    return { frames: f.length, fps: ((f.length - 1) * 1000) / span, p95Interval: iv.length ? iv[Math.floor(iv.length * 0.95)] : 0, cpuAvg: cpu, objects: ed.scene.liveCount, prims: ed.scene.primCount };
  });
  await page.mouse.up();
  await page.waitForTimeout(300);
  return { mode: 'drag-ui' as BenchMode, frames: res.frames, fps: res.fps, p95Interval: res.p95Interval, cpuAvg: res.cpuAvg, cpuP95: 0, gpuAvg: -1, objects: res.objects, prims: res.prims };
}

// Perf and memory gates (docs/decisions/0015-testing-and-perf-gates.md, 0024-single-copy-client-memory.md;
// procedure and numbers in docs/perf/).
//
// Drives Chrome through the in-app benchmarks exposed on `window.editor` (the code the perf panel
// buttons call) for the two reference scenes:
//   website: 4,000 generated pages (~682K layers, ~11M primitives) -> pan/zoom, drag-all, page tour
//   shapes:  5M random shapes ("mixed")                              -> pan/zoom, drag-all
//
// Modes
//   --gate      THE PERF GATE. Builds a "before" tree (--before <git ref>, default HEAD) and the "after"
//               tree (working tree, or --after <ref>), serves both cross-origin isolated on --port, and
//               runs them interleaved in one session (ABBA, --runs per tree, >= 5): per run a fresh
//               headless page, uncapped (no vsync) for fps (warm-up + every benchmark once), then a
//               vsync-capped page for the zoom sweep. Fails if any benchmark's median fps regresses by
//               more than 5%; worst-zoom GPU (median of the sweeps) WARNs above +10%, FAILs above +20%.
//   --memory    THE MEMORY GATE. Builds the working tree (or --ref <git ref>), serves it cross-origin
//               isolated and measures each scene (memory.ts). Compares the client total against
//               --memory-baseline (default docs/perf/memory-baseline.json, limit --memory-limit 1.10);
//               writes --out. Ignores --compare (so `npm run bench -- --memory` works with any script).
//   --gate --app web --scenario drag-ui
//               UI cost during interaction: each tree's own web app (offline route, every panel open),
//               website scene, a scripted real-pointer drag of the node under the stage centre; fps =
//               frames the editor rendered during the drag, interleaved like the gate.
//   (default)   Single-session absolute run (P0 procedure): vite dev server, --runs per benchmark,
//               optional --compare <baseline.json> (fps >= 97%). Headed (no --headless) it also checks
//               the absolute worst-zoom GPU budget (<= 3.6 ms), the milestone check recorded in docs/perf.
//
// Common options: --headless --uncapped --runs N --warmup N --scenes website,shapes --out <file.json>
//   --label <text> --channel chrome|chromium --width 1600 --height 1000 --dpr 2 --port 5199
//   --cache-dir <dir> (ref trees and builds; default ${XDG_CACHE_HOME:-~/.cache}/linora-bench) --url <running app> --root <dir>

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, totalmem } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, type Browser, type Page } from 'playwright';
import { MODES, SWEEP_LEVELS, bench, generate, loadApp, measureRefreshHz, pointerDrag, round, summarize, sweepSummary, zoomSweep, type BenchResult, type SceneName, type Win } from './app.ts';
import { GATE_RULES, decideScene, interleaveOrder, type GateRow, type GateSample, type TreeId } from './gate.ts';
import { measureSceneMemory, type SceneMemory } from './memory.ts';
import { serveBuilds } from './serve.ts';
import { HARNESS_DIR, REPO, buildTree, defaultCacheDir, refTree, workingTree, type BenchApp, type Tree } from './trees.ts';

const { values: args } = parseArgs({
  options: {
    gate: { type: 'boolean', default: false },
    before: { type: 'string', default: 'HEAD' },
    after: { type: 'string' },
    memory: { type: 'boolean', default: false },
    ref: { type: 'string' },
    'memory-baseline': { type: 'string', default: 'docs/perf/memory-baseline.json' },
    'memory-limit': { type: 'string', default: '1.10' },
    url: { type: 'string' },
    root: { type: 'string' },
    headless: { type: 'boolean', default: false },
    uncapped: { type: 'boolean', default: false },
    runs: { type: 'string' },
    warmup: { type: 'string', default: '1' },
    scenes: { type: 'string', default: 'website,shapes' },
    out: { type: 'string' },
    compare: { type: 'string' },
    label: { type: 'string', default: '' },
    channel: { type: 'string', default: 'chrome' },
    width: { type: 'string', default: '1600' },
    height: { type: 'string', default: '1000' },
    dpr: { type: 'string', default: '2' },
    port: { type: 'string', default: '5199' },
    'cache-dir': { type: 'string' },
    app: { type: 'string', default: 'harness' },
    scenario: { type: 'string' },
  },
});

const WARMUP = Number(args.warmup);
const SCENES = args.scenes.split(',').map((s) => s.trim()) as SceneName[];
const VIEWPORT = { width: Number(args.width), height: Number(args.height) };
const DPR = Number(args.dpr);
const PORT = Number(args.port);
const CACHE = resolve(args['cache-dir'] ?? defaultCacheDir());
const FPS_TOLERANCE_ABSOLUTE = 0.03;
const GPU_BUDGET_MS = 3.6;
const UNCAPPED_FLAGS = ['--disable-gpu-vsync', '--disable-frame-rate-limit'];
const MB = 1048576;
const APP = (args.app === 'web' ? 'web' : 'harness') as BenchApp;

const say = (s: string) => process.stdout.write(s + '\n');

function sh(cmd: string, argv: string[]): string {
  try {
    return execFileSync(cmd, argv, { cwd: REPO, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function machine(browser: Browser) {
  return {
    cpu: cpus()[0]?.model ?? 'unknown',
    cores: cpus().length,
    memGB: Math.round(totalmem() / 2 ** 30),
    os: `${platform()} ${release()}`,
    node: process.version,
    browser: `${args.channel} ${browser.version()}`,
    gpu: '',
    load: sh('uptime', []).replace(/^.*load averages?:\s*/, ''),
  };
}

const gitInfo = () => ({ commit: sh('git', ['rev-parse', '--short', 'HEAD']), dirtyFiles: sh('git', ['status', '--porcelain']).split('\n').filter(Boolean).length });

const launch = (headless: boolean, extra: string[] = []) =>
  chromium.launch({ channel: args.channel === 'chromium' ? undefined : args.channel, headless, args: ['--enable-precise-memory-info', ...extra] });

async function gpuName(page: Page) {
  return page.evaluate(() => {
    const r = (globalThis as Win).editor!.renderer;
    return `${r.renderer}${r.hasGpuTimer ? '' : ' (no GPU timer)'}`;
  });
}

function writeJson(path: string | undefined, value: unknown) {
  if (!path) return;
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(resolve(path), JSON.stringify(value, null, 2) + '\n');
  say(`wrote ${path}`);
}

/** Builds each tree into <cache>/run-<pid>/<name> (process-unique: other agents may bench at the same time). */
async function buildAll(trees: Record<string, Tree>, opts: { minify?: boolean } = {}) {
  const outs: Record<string, string> = {};
  for (const [name, tree] of Object.entries(trees)) {
    const out = join(CACHE, `run-${process.pid}`, name);
    const { ms } = await buildTree(tree, out, { ...opts, app: APP });
    say(`built ${name}: ${tree.label} in ${ms} ms`);
    outs[name] = out;
  }
  return outs;
}

// ------------------------------------------------------------------------------------------ --gate

async function gateMode() {
  const runs = Number(args.runs ?? GATE_RULES.minRuns);
  if (runs < GATE_RULES.minRuns) say(`warning: --runs ${runs} < ${GATE_RULES.minRuns}: not a valid gate result (ADR 0015)`);
  const trees: Record<TreeId, Tree> = { before: refTree(args.before, CACHE), after: args.after ? refTree(args.after, CACHE) : workingTree() };
  const outs = await buildAll(trees);
  const server = await serveBuilds(outs, PORT);
  const fpsBrowser = await launch(true, UNCAPPED_FLAGS);
  const sweepBrowser = await launch(true);
  const report = {
    schema: 2,
    kind: 'gate',
    label: args.label,
    date: new Date().toISOString(),
    git: gitInfo(),
    machine: machine(fpsBrowser),
    trees: { before: trees.before.label, after: trees.after.label },
    settings: { runsPerTree: runs, warmup: WARMUP, order: 'ABBA interleaved, fresh page per run', viewport: VIEWPORT, dpr: DPR, fps: 'headless uncapped', sweep: 'headless vsync', rules: GATE_RULES, server: 'vite build, static, COOP/COEP' },
    scenes: {} as Record<string, { samples: (GateSample & { gen: unknown; bench: Record<string, BenchResult>; sweep: ReturnType<typeof sweepSummary> })[]; rows: GateRow[] }>,
  };
  const newPage = async (b: Browser) => (await b.newContext({ viewport: VIEWPORT, deviceScaleFactor: DPR })).newPage();
  try {
    for (const scene of SCENES) {
      const order = interleaveOrder(runs);
      const samples: (typeof report.scenes)[string]['samples'] = [];
      for (let i = 0; i < order.length; i++) {
        const tree = order[i];
        const url = server.url(tree);
        // fps: fresh uncapped page, warm-up passes, then every benchmark once
        const page = await newPage(fpsBrowser);
        page.on('pageerror', (e) => process.stderr.write(`page error (${tree}): ${e.message}\n`));
        await loadApp(page, url);
        if (!report.machine.gpu) report.machine.gpu = await gpuName(page);
        const gen = await generate(page, scene);
        await page.waitForTimeout(500);
        const results: Record<string, BenchResult> = {};
        if (args.scenario === 'drag-ui') {
          // UI cost during interaction: real-pointer drag with the app's panels mounted (--app web)
          for (let w = 0; w < WARMUP; w++) await pointerDrag(page, 2000);
          results['drag-ui'] = await pointerDrag(page);
        } else {
          for (let w = 0; w < WARMUP; w++) for (const mode of MODES[scene]) await bench(page, mode);
          for (const mode of MODES[scene]) results[mode] = await bench(page, mode);
        }
        await page.context().close();
        // worst-zoom GPU: fresh vsync-capped page (every frame timed)
        const sp = await newPage(sweepBrowser);
        await loadApp(sp, url);
        await generate(sp, scene);
        await sp.waitForTimeout(500);
        const sweep = sweepSummary(await zoomSweep(sp));
        await sp.context().close();
        const fps = Object.fromEntries(Object.entries(results).map(([m, r]) => [m, round(r.fps, 1)]));
        samples.push({ tree, index: i, fps, worstGpuMs: sweep.worstGpuMs, gen, bench: results, sweep });
        say(`[${scene}] ${String(i + 1).padStart(2)}/${order.length} ${tree.padEnd(6)} ${Object.entries(fps).map(([m, v]) => `${m} ${v}`).join(', ')} fps; worst GPU ${sweep.worstGpuMs} ms @${sweep.worstGpuAtMult}x`);
      }
      report.scenes[scene] = { samples, rows: decideScene(scene, samples) };
    }
  } finally {
    await fpsBrowser.close();
    await sweepBrowser.close();
    await server.close();
  }
  const rows = Object.values(report.scenes).flatMap((s) => s.rows);
  say(`\nperf gate: ${trees.after.label} vs ${trees.before.label}, medians of ${runs} interleaved runs each`);
  for (const r of rows) {
    const tag = r.verdict === 'ok' ? 'ok  ' : r.verdict === 'n/a' ? 'n/a ' : r.verdict.toUpperCase();
    say(`${tag} ${r.check.padEnd(28)} before ${r.before}  after ${r.after}  (${r.delta >= 0 ? '+' : ''}${(r.delta * 100).toFixed(1)}%)`);
  }
  writeJson(args.out, report);
  const fails = rows.filter((r) => r.verdict === 'fail');
  if (fails.length) {
    say(`perf gate FAILED (${fails.map((r) => r.check).join(', ')})`);
    process.exitCode = 1;
  } else say(`perf gate passed${rows.some((r) => r.verdict === 'warn') ? ' (with GPU WARN: re-run or investigate)' : ''}`);
}

// ---------------------------------------------------------------------------------------- --memory

async function memoryMode() {
  const tree = args.ref ? refTree(args.ref, CACHE) : workingTree();
  // Unminified: heap snapshot owners keep their names (code size differs by well under 1 MB).
  const outs = await buildAll({ app: tree }, { minify: false });
  const server = await serveBuilds(outs, PORT);
  // ForceEagerMeasureMemory: measureUserAgentSpecificMemory() resolves now, not at the next natural GC.
  const browser = await launch(true, ['--enable-blink-features=ForceEagerMeasureMemory']);
  const report = {
    schema: 2,
    kind: 'memory',
    label: args.label,
    date: new Date().toISOString(),
    git: gitInfo(),
    tree: tree.label,
    machine: machine(browser),
    settings: { viewport: VIEWPORT, dpr: DPR, headless: true, server: 'vite build (unminified), static, COOP/COEP', readings: 'min of 2, 10 s apart, GC before each' },
    scenes: {} as Partial<Record<SceneName, SceneMemory>>,
  };
  try {
    for (const scene of SCENES) {
      const ctx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: DPR });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => process.stderr.write(`page error: ${e.message}\n`));
      const m = await measureSceneMemory(page, server.url('app'), scene);
      if (!report.machine.gpu) report.machine.gpu = await gpuName(page);
      await ctx.close();
      report.scenes[scene] = m;
      say(
        `[${scene}] ${m.nodes.toLocaleString()} nodes, ${m.prims.toLocaleString()} prims: client ${m.clientTotal.mb} MB (${m.clientTotal.perNode} B/node) = ` +
          `measureUserAgentSpecificMemory ${(m.measureUserAgentSpecificMemory.bytes / MB).toFixed(1)} MB + GPU ${(m.engine.gpuBytes / MB).toFixed(1)} MB; ` +
          `engine CPU ${m.engine.cpuPerNode} B/node (${m.engine.cpuPerPrim} B/prim); JS objects ${m.heapSnapshot.jsObjects.toLocaleString()} [${m.engine.source}]`,
      );
      for (const [part, v] of Object.entries(m.engine.cpu)) say(`    cpu ${part.padEnd(13)} ${String(v.mb).padStart(8)} MB  ${String(v.perNode).padStart(8)} B/node  ${String(v.perPrim).padStart(7)} B/prim`);
      for (const [part, v] of Object.entries(m.engine.gpu)) say(`    gpu ${part.padEnd(13)} ${String(v.mb).padStart(8)} MB  ${String(v.perNode).padStart(8)} B/node  ${String(v.perPrim).padStart(7)} B/prim`);
      if (m.doc) {
        say(`    doc total     ${String(m.doc.mb).padStart(8)} MB  ${String(m.doc.perNode).padStart(8)} B/node`);
        for (const [part, v] of Object.entries(m.doc.byPart)) say(`    doc ${part.padEnd(13)} ${String(v.mb).padStart(8)} MB  ${String(v.perNode).padStart(8)} B/node`);
      }
      for (const w of m.engine.reflectionMismatch) say(`    WARN memoryReport/reflection mismatch: ${w}`);
    }
  } finally {
    await browser.close();
    await server.close();
  }
  writeJson(args.out, report);
  const basePath = resolve(args['memory-baseline']);
  if (!existsSync(basePath) || (args.out && resolve(args.out) === basePath)) return;
  const base = JSON.parse(readFileSync(basePath, 'utf8')) as typeof report;
  if (base.kind !== 'memory') return say(`warning: ${args['memory-baseline']} is not a memory report; no comparison`);
  const limit = Number(args['memory-limit']);
  const fails: string[] = [];
  for (const scene of Object.keys(report.scenes) as SceneName[]) {
    const a = report.scenes[scene]!.clientTotal.bytes;
    const b = base.scenes[scene]?.clientTotal.bytes;
    if (!b || a < 0) continue;
    const ratio = a / b;
    const ok = ratio <= limit;
    say(`${ok ? 'ok  ' : 'FAIL'} ${scene} client total ${(a / MB).toFixed(1)} MB vs baseline ${(b / MB).toFixed(1)} MB = ${ratio.toFixed(3)}x (limit ${limit}x)`);
    if (!ok) fails.push(scene);
  }
  if (fails.length) {
    say(`memory gate FAILED (${fails.join(', ')})`);
    process.exitCode = 1;
  } else say('memory gate passed');
}

// --------------------------------------------------------------------------- default (P0 absolute)

async function startDevServer(): Promise<{ url: string; close: () => Promise<void> }> {
  if (APP === 'harness' && !args.root) {
    // the harness needs the bench session module (trees.ts): serve a production build, as the gate does
    const dir = join(CACHE, `absolute-${process.pid}`);
    await buildTree(args.ref ? refTree(args.ref, CACHE) : workingTree(), dir, { app: 'harness' });
    const s = await serveBuilds({ app: dir }, PORT);
    return { url: s.url('app'), close: () => s.close() };
  }
  const root = args.root ? resolve(args.root) : APP === 'harness' ? HARNESS_DIR : workingTree().web;
  const cfg = join(root, 'vite.config.ts');
  const { createServer } = await import('vite');
  const server = await createServer({
    root,
    configFile: existsSync(cfg) ? cfg : false,
    logLevel: 'warn',
    server: { port: PORT, strictPort: false, host: '127.0.0.1' },
  });
  await server.listen();
  const url = server.resolvedUrls?.local[0];
  if (!url) throw new Error('vite dev server did not report a URL');
  return { url, close: () => server.close() };
}

async function memorySnapshot(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('HeapProfiler.enable');
  await cdp.send('HeapProfiler.collectGarbage');
  const heap = (await cdp.send('Runtime.getHeapUsage')) as Record<string, number>;
  await cdp.detach();
  const inPage = await page.evaluate(() => {
    const ed = (globalThis as Win).editor!;
    const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    // Same formula as the perf panel's "Scene memory" row (40-byte primitives + per-object tables).
    return {
      perfMemoryUsedMB: m ? m.usedJSHeapSize / 1048576 : -1,
      sceneCpuMB: (ed.scene.primCap * (40 + 4 + 4) + ed.scene.objCap * 11) / 1048576,
      sceneGpuMB: (ed.scene.primCap * (40 + 4)) / 1048576,
    };
  });
  const mb = (b: number | undefined) => (b === undefined ? undefined : round(b / MB, 1));
  return {
    v8HeapUsedMB: mb(heap.usedSize),
    v8HeapTotalMB: mb(heap.totalSize),
    backingStorageMB: mb(heap.backingStorageSize),
    perfMemoryUsedMB: round(inPage.perfMemoryUsedMB, 1),
    sceneCpuMB: round(inPage.sceneCpuMB, 1),
    sceneGpuMB: round(inPage.sceneGpuMB, 1),
  };
}

async function runScene(page: Page, url: string, scene: SceneName, runs: number) {
  const load = await loadApp(page, url);
  const refreshHz = round(await measureRefreshHz(page), 1);
  say(`[${scene}] loaded in ${load.wallMs} ms, rAF ${refreshHz} Hz; generating...`);
  const gen = await generate(page, scene);
  say(`[${scene}] ${gen.objects.toLocaleString()} objects, ${gen.prims.toLocaleString()} prims in ${gen.genMs.toFixed(0)} ms`);
  await page.waitForTimeout(500);
  const mem = await memorySnapshot(page);
  const modes: Record<string, { median: ReturnType<typeof summarize>; runs: BenchResult[] }> = {};
  for (const mode of MODES[scene]) {
    for (let i = 0; i < WARMUP; i++) await bench(page, mode);
    const rs: BenchResult[] = [];
    for (let i = 0; i < runs; i++) rs.push(await bench(page, mode));
    modes[mode] = { median: summarize(rs), runs: rs };
    const m = modes[mode].median;
    say(`[${scene}] ${mode.padEnd(9)} ${m.fps} fps (min ${m.fpsMin}), p95 ${m.p95FrameMs} ms, CPU ${m.cpuAvgMs} ms, GPU ${m.gpuAvgMs} ms`);
  }
  const memAfter = await memorySnapshot(page);
  await page.evaluate(() => (globalThis as Win).editor!.clearAll());
  return {
    load,
    refreshHz,
    generation: { ...gen, genMs: round(gen.genMs, 0), wallMs: round(gen.wallMs, 0), uploadMB: round(gen.uploadBytes / MB, 0), uploadMs: round(gen.uploadMs, 0) },
    memoryAfterGen: mem,
    memoryAfterBench: memAfter,
    bench: modes,
  };
}

/** Loads the scene in `page` (vsync-capped, so every frame gets a GPU timing) and sweeps zoom levels. */
async function sweepScene(page: Page, url: string, scene: SceneName) {
  await loadApp(page, url);
  await generate(page, scene);
  await page.waitForTimeout(500);
  const s = sweepSummary(await zoomSweep(page));
  await page.evaluate(() => (globalThis as Win).editor!.clearAll());
  const worstFrame = s.levels.find((l) => l.mult === s.worstFrameAtMult)!;
  say(
    `[${scene}] zoom sweep (vsync): worst GPU ${s.worstGpuMs >= 0 ? s.worstGpuMs.toFixed(2) + ' ms at ' + s.worstGpuAtMult + 'x fit' : 'n/a'}, ` +
      `worst frame ${s.worstFrameMs.toFixed(2)} ms (p95 ${worstFrame.frameP95Ms.toFixed(1)}) at ${s.worstFrameAtMult}x; GPU samples/level ${s.levels.map((l) => l.gpuSamples).join(',')}`,
  );
  return s;
}

type SceneResult = Awaited<ReturnType<typeof runScene>> & { zoomSweep: Awaited<ReturnType<typeof sweepScene>> };
interface Report {
  schema: 1;
  label: string;
  date: string;
  git: { commit: string; dirtyFiles: number };
  machine: Record<string, string | number>;
  settings: Record<string, unknown>;
  scenes: Partial<Record<SceneName, SceneResult>>;
}

function compareAbsolute(report: Report, basePath: string): string[] {
  const base = JSON.parse(readFileSync(basePath, 'utf8')) as Report;
  const fails: string[] = [];
  for (const k of ['headless', 'uncapped', 'dpr'] as const) {
    if (JSON.stringify(report.settings[k]) !== JSON.stringify(base.settings[k])) {
      say(`warning: setting "${k}" differs from the baseline (${String(base.settings[k])}); numbers are not comparable`);
    }
  }
  if (JSON.stringify(report.settings.viewport) !== JSON.stringify(base.settings.viewport)) say('warning: viewport differs from the baseline; numbers are not comparable');
  for (const scene of Object.keys(report.scenes) as SceneName[]) {
    const cur = report.scenes[scene]!;
    const ref = base.scenes[scene];
    if (!ref) continue;
    for (const mode of Object.keys(cur.bench)) {
      const a = cur.bench[mode].median.fps;
      const b = ref.bench[mode]?.median.fps;
      if (b === undefined) continue;
      const ok = a >= b * (1 - FPS_TOLERANCE_ABSOLUTE);
      say(`${ok ? 'ok  ' : 'FAIL'} ${scene}/${mode}: ${a} fps vs baseline ${b}`);
      if (!ok) fails.push(`${scene}/${mode} fps ${a} < ${round(b * (1 - FPS_TOLERANCE_ABSOLUTE), 1)}`);
    }
    // Across sessions the worst-zoom GPU is informational only (same code: shapes 6.08-7.75 ms headless);
    // the relative GPU check is part of --gate.
    const g = cur.zoomSweep.worstGpuMs;
    const gb = ref.zoomSweep.worstGpuMs;
    if (g < 0 || gb < 0) say(`n/a  ${scene} worst-zoom GPU: not enough GPU timer samples (${g} vs ${gb})`);
    else say(`info ${scene} worst-zoom GPU: ${g} ms vs baseline ${gb} ms (${(((g / gb) - 1) * 100).toFixed(1)}%; gate this with --gate)`);
  }
  return fails;
}

async function absoluteMode() {
  const runs = Number(args.runs ?? 3);
  const server = args.url ? null : await startDevServer();
  const url = args.url ?? server!.url;
  // --uncapped: no vsync / frame-rate cap, so fps measures frame cost instead of the display's refresh
  // rate and does not depend on the window being visible (repeatable while someone uses the machine).
  const browser = await launch(args.headless, args.uncapped ? UNCAPPED_FLAGS : []);
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: DPR });
    const page = await context.newPage();
    page.on('pageerror', (e) => process.stderr.write(`page error: ${e.message}\n`));
    const report: Report = {
      schema: 1,
      label: args.label,
      date: new Date().toISOString(),
      git: gitInfo(),
      machine: machine(browser),
      settings: {
        url,
        headless: args.headless,
        uncapped: args.uncapped,
        viewport: VIEWPORT,
        dpr: DPR,
        runs,
        warmup: WARMUP,
        sweepLevels: SWEEP_LEVELS,
        sweepMode: 'vsync (separate browser when --uncapped)',
        server: server ? `vite dev (createServer, root ${relative(REPO, args.root ? resolve(args.root) : workingTree().web) || '.'})` : 'external',
      },
      scenes: {},
    };
    const benches: Partial<Record<SceneName, Awaited<ReturnType<typeof runScene>>>> = {};
    for (const scene of SCENES) {
      benches[scene] = await runScene(page, url, scene, runs);
      if (!report.machine.gpu) report.machine.gpu = await gpuName(page);
    }
    // The zoom sweep runs vsync-capped: without vsync the GPU queue backs up and timer results arrive
    // sparsely, which distorts per-zoom-level windows (fps benchmarks average that out, sweeps cannot).
    const sweepBrowser = args.uncapped ? await launch(args.headless) : browser;
    try {
      const sweepPage = args.uncapped ? await (await sweepBrowser.newContext({ viewport: VIEWPORT, deviceScaleFactor: DPR })).newPage() : page;
      for (const scene of SCENES) report.scenes[scene] = { ...benches[scene]!, zoomSweep: await sweepScene(sweepPage, url, scene) };
    } finally {
      if (sweepBrowser !== browser) await sweepBrowser.close();
    }
    writeJson(args.out, report);
    const fails = args.compare ? compareAbsolute(report, resolve(args.compare)) : [];
    if (!args.headless) {
      // Milestone check (ADR 0015): the absolute worst-zoom GPU budget, headed and vsync-bound.
      for (const scene of SCENES) {
        const g = report.scenes[scene]!.zoomSweep.worstGpuMs;
        const ok = g >= 0 && g <= GPU_BUDGET_MS;
        say(`${ok ? 'ok  ' : 'FAIL'} ${scene} worst-zoom GPU budget (headed): ${g} ms <= ${GPU_BUDGET_MS} ms (rAF ${report.scenes[scene]!.refreshHz} Hz)`);
        if (!ok) fails.push(`${scene} worst-zoom GPU ${g} ms > ${GPU_BUDGET_MS} ms`);
      }
    }
    if (args.compare || !args.headless) {
      if (fails.length) {
        say(`perf check FAILED:\n  ${fails.join('\n  ')}`);
        process.exitCode = 1;
      } else say('perf check passed');
    }
  } finally {
    await browser.close();
    await server?.close();
  }
}

try {
  if (args.memory) await memoryMode();
  else if (args.gate) await gateMode();
  else await absoluteMode();
} finally {
  // per-run builds; ref trees stay cached (keyed by commit)
  rmSync(join(CACHE, `run-${process.pid}`), { recursive: true, force: true });
}

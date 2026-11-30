// Memory measurement for `run.ts --memory` (ADR 0024 "Measurement"), per scene in a fresh page of the
// built app served cross-origin isolated:
//  1. performance.measureUserAgentSpecificMemory(): two readings 10 s apart (each after a forced GC),
//     minimum taken. Chrome runs with --enable-blink-features=ForceEagerMeasureMemory so a reading
//     resolves at once instead of at the next natural GC. It includes ArrayBuffer backing stores.
//  2. Engine parts: `editor.engine.memoryReport()` when the app has it (packages/engine, WP-E0), and
//     always the same numbers by reflection over the scene/renderer typed arrays (the only way on the
//     pre-split code that recorded the baseline); the two must agree.
//  3. A CDP heap snapshot (heap.ts): JS object count, string bytes, ArrayBuffer owners.
//  4. performance.memory and Runtime.getHeapUsage, logged for trend only.
// Client total = (1) + engine GPU bytes (bufferData/texImage2D accounting).

import type { CDPSession, Page } from 'playwright';
import { generate, loadApp, round, type SceneName, type Win } from './app.ts';
import { summarizeHeap, type HeapSnapshotJson, type HeapSummary } from './heap.ts';

/** Shape of `engine.memoryReport()` (packages/engine/src/memory.ts) and of the reflection fallback. */
export interface EngineMemory {
  nodes: number;
  prims: number;
  capacity: { prims: number; objects: number; chunks: number };
  cpu: Record<string, number>;
  gpu: Record<string, number>;
  cpuBytes: number;
  gpuBytes: number;
  names: { entries: number; chars: number };
}

interface InPageParts {
  /** Reflection over the POC scene/renderer arrays (pre-E1 trees without engine.memoryReport()). */
  reflected: EngineMemory | null;
  report: EngineMemory | null;
  /** doc.memoryReport() (E1: the doc's columns are the only CPU copy of node data). */
  doc: { total: number; byPart: Record<string, number>; nodes: number } | null;
  editor: { historyIdsBytes: number; undoSteps: number };
}

/** Runs in the page. Field lists mirror packages/engine/src/memory.ts; unknown typed arrays land in "other". */
function collectParts(): InPageParts {
  const ed = (globalThis as Win).editor!;
  type Bag = Record<string, unknown>;
  const withDoc = ed as unknown as { doc?: { memoryReport?: () => { total: number; byPart: Record<string, number>; nodes: number } } };
  const doc = withDoc.doc?.memoryReport ? withDoc.doc.memoryReport() : null;
  if (ed.engine) return { reflected: null, report: ed.engine.memoryReport() as EngineMemory, doc, editor: { historyIdsBytes: 0, undoSteps: 0 } };
  const s = ed.scene as unknown as Bag;
  const r = ed.renderer as unknown as Bag;
  const SCENE: Record<string, string[]> = {
    primMirror: ['u8', 'f32', 'u32'],
    primFlags: ['flags'],
    primToObject: ['primObj'],
    objectTable: ['objStart', 'objLen', 'objKind', 'objAlive', 'objSel', 'mark'],
    chunkMeta: [
      'cMinX', 'cMinY', 'cMaxX', 'cMaxY', 'gMinX', 'gMinY', 'gMaxX', 'gMaxY', 'sMinX', 'sMinY', 'sMaxX', 'sMaxY', 'sImp',
      'cImpDirty', 'cBoundsDirty', 'cGeomDirty', 'cFlagsDirty', 'cSubArea', 'cBig', 'cBigN', 'cSel', 'cLive', 'cTmp', 'cRem',
    ],
    selection: ['selection', 'zCache'],
    scratch: ['fbBox', 'fbCol', 'fbW', 'tmp', 'qbuf'],
  };
  const RENDERER: Record<string, string[]> = { lodStaging: ['impData', 'impFlags', 'impSrc'], scratch: ['runs', 'chunkMode', 'rxA', 'rxS', 'rxT'] };
  const seen = new Set<ArrayBufferLike>();
  const cpu: Record<string, number> = {};
  const add = (part: string, a: unknown) => {
    if (!ArrayBuffer.isView(a) || seen.has(a.buffer)) return;
    seen.add(a.buffer);
    cpu[part] = (cpu[part] ?? 0) + a.buffer.byteLength;
  };
  const classify = (obj: Bag, table: Record<string, string[]>) => {
    for (const [part, keys] of Object.entries(table)) for (const k of keys) add(part, obj[k]);
    for (const k of Object.keys(obj)) add('other', obj[k]);
  };
  classify(s, SCENE);
  classify(r, RENDERER);
  // GPU: the renderer's bufferData sizes (instances + flags per primitive capacity, LOD slots per chunk
  // capacity), the unit quad and the R8 font atlas (size read back from the fragment shader constants).
  const gl = r.gl as WebGL2RenderingContext;
  let atlas = 0;
  for (const sh of gl.getAttachedShaders(r.prog as WebGLProgram) ?? []) {
    const m = /ATLAS_INV = vec2\(([\d.e+-]+), ([\d.e+-]+)\)/.exec(gl.getShaderSource(sh) ?? '');
    if (m) atlas = Math.round(1 / Number(m[1])) * Math.round(1 / Number(m[2]));
  }
  const uploaded = (r.gpuCapVersion as number) >= 0;
  const primCap = s.primCap as number;
  const gpu: Record<string, number> = {
    instances: uploaded ? primCap * 40 : 0,
    instanceFlags: uploaded ? primCap * 4 : 0,
    impostors: (r.impData as Uint32Array).byteLength,
    impostorFlags: (r.impFlags as Uint8Array).byteLength,
    quad: 32,
    atlas,
  };
  let chars = 0;
  const names = s.names as Map<number, string>;
  for (const v of names.values()) chars += v.length;
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  const reflected: EngineMemory = {
    nodes: s.liveCount as number,
    prims: s.primCount as number,
    capacity: { prims: primCap, objects: s.objCap as number, chunks: s.chunkCap as number },
    cpu,
    gpu,
    cpuBytes: sum(cpu),
    gpuBytes: sum(gpu),
    names: { entries: names.size, chars },
  };
  const h = (ed as unknown as { history?: Bag }).history;
  const ids = new Set<ArrayBufferLike>();
  let historyIdsBytes = 0;
  let undoSteps = 0;
  for (const stack of [h?.undoStack, h?.redoStack] as ({ ids?: Int32Array }[] | undefined)[]) {
    for (const c of stack ?? []) {
      undoSteps++;
      if (c.ids && !ids.has(c.ids.buffer)) {
        ids.add(c.ids.buffer);
        historyIdsBytes += c.ids.buffer.byteLength;
      }
    }
  }
  return { reflected, report: null, doc, editor: { historyIdsBytes, undoSteps } };
}

async function uasm(page: Page) {
  return page.evaluate(async () => {
    const p = performance as Performance & {
      measureUserAgentSpecificMemory?: () => Promise<{ bytes: number; breakdown: { bytes: number; types: string[]; attribution: { scope: string }[] }[] }>;
    };
    if (!crossOriginIsolated || !p.measureUserAgentSpecificMemory) return null;
    const r = await p.measureUserAgentSpecificMemory();
    return {
      bytes: r.bytes,
      breakdown: r.breakdown.filter((b) => b.bytes > 0).map((b) => ({ bytes: b.bytes, types: b.types.join('+') || '(none)', scope: b.attribution.map((a) => a.scope).join('+') })),
    };
  });
}

async function heapSnapshot(cdp: CDPSession): Promise<HeapSummary> {
  const chunks: string[] = [];
  const onChunk = (e: { chunk: string }) => chunks.push(e.chunk);
  cdp.on('HeapProfiler.addHeapSnapshotChunk', onChunk);
  await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  cdp.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
  return summarizeHeap(JSON.parse(chunks.join('')) as HeapSnapshotJson);
}

const MB = 1048576;

function perPart(parts: Record<string, number>, nodes: number, prims: number) {
  const out: Record<string, { bytes: number; mb: number; perNode: number; perPrim: number }> = {};
  for (const [k, v] of Object.entries(parts).sort((a, b) => b[1] - a[1])) out[k] = { bytes: v, mb: round(v / MB, 2), perNode: round(v / nodes, 3), perPrim: round(v / prims, 3) };
  return out;
}

export async function measureSceneMemory(page: Page, url: string, scene: SceneName, gapMs = 10_000) {
  const load = await loadApp(page, url);
  const gen = await generate(page, scene);
  await page.waitForTimeout(500);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('HeapProfiler.enable');
  const reading = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    return uasm(page);
  };
  const r1 = await reading();
  await page.waitForTimeout(gapMs);
  const r2 = await reading();
  const ua = r1 && r2 ? (r2.bytes < r1.bytes ? r2 : r1) : null;
  const heapUsage = (await cdp.send('Runtime.getHeapUsage')) as unknown as Record<string, number>;
  const perfMemory = await page.evaluate(() => {
    const m = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
    return m ? { usedJSHeapSize: m.usedJSHeapSize, totalJSHeapSize: m.totalJSHeapSize } : null;
  });
  const parts = await page.evaluate(collectParts);
  const heap = await heapSnapshot(cdp);
  await cdp.detach();

  const eng = (parts.report ?? parts.reflected)!;
  const { nodes, prims } = eng;
  const mismatch: string[] = [];
  if (parts.report && parts.reflected) {
    for (const k of ['cpuBytes', 'gpuBytes'] as const) {
      if (Math.abs(parts.report[k] - parts.reflected[k]) > 0.001 * parts.reflected[k]) mismatch.push(`${k}: memoryReport ${parts.report[k]} vs reflection ${parts.reflected[k]}`);
    }
  }
  const clientTotal = ua ? ua.bytes + eng.gpuBytes : -1;
  return {
    load: { wallMs: load.wallMs },
    generation: { objects: gen.objects, prims: gen.prims, genMs: round(gen.genMs, 0) },
    nodes,
    prims,
    clientTotal: { bytes: clientTotal, mb: round(clientTotal / MB, 1), perNode: round(clientTotal / nodes, 2), perPrim: round(clientTotal / prims, 2) },
    measureUserAgentSpecificMemory: ua
      ? { bytes: ua.bytes, mb: round(ua.bytes / MB, 1), perNode: round(ua.bytes / nodes, 2), readings: [r1!.bytes, r2!.bytes], breakdown: ua.breakdown }
      : { bytes: -1, note: 'unavailable: page not cross-origin isolated or API missing' },
    engine: {
      source: parts.report ? 'engine.memoryReport()' : 'reflection (pre-split code)',
      capacity: eng.capacity,
      cpuBytes: eng.cpuBytes,
      cpuPerNode: round(eng.cpuBytes / nodes, 2),
      cpuPerPrim: round(eng.cpuBytes / prims, 2),
      gpuBytes: eng.gpuBytes,
      gpuPerNode: round(eng.gpuBytes / nodes, 2),
      gpuPerPrim: round(eng.gpuBytes / prims, 2),
      cpu: perPart(eng.cpu, nodes, prims),
      gpu: perPart(eng.gpu, nodes, prims),
      names: eng.names,
      reflectionMismatch: mismatch,
    },
    doc: parts.doc
      ? { bytes: parts.doc.total, mb: round(parts.doc.total / MB, 1), perNode: round(parts.doc.total / nodes, 2), byPart: perPart(parts.doc.byPart, nodes, prims) }
      : null,
    editor: { ...parts.editor, historyIdsPerNode: round(parts.editor.historyIdsBytes / nodes, 3) },
    heapSnapshot: {
      jsObjects: heap.jsObjects,
      objects: heap.objects,
      strings: heap.strings,
      stringMB: round(heap.stringBytes / MB, 2),
      heapMB: round(heap.heapBytes / MB, 2),
      arrayBuffers: heap.arrayBuffers,
      arrayBufferMB: round(heap.arrayBufferBytes / MB, 2),
      byOwner: heap.byOwner.map((o) => ({ owner: o.owner, mb: round(o.bytes / MB, 2), perNode: round(o.bytes / nodes, 3), buffers: o.buffers })),
      byType: Object.fromEntries(Object.entries(heap.byType).map(([k, v]) => [k, { count: v.count, mb: round(v.bytes / MB, 2) }])),
      topConstructors: heap.topConstructors.map((c) => ({ name: c.name, count: c.count, kb: round(c.bytes / 1024, 1) })),
    },
    trendOnly: {
      performanceMemory: perfMemory,
      cdpHeapUsageMB: Object.fromEntries(Object.entries(heapUsage).map(([k, v]) => [k, round(v / MB, 1)])),
    },
  };
}

export type SceneMemory = Awaited<ReturnType<typeof measureSceneMemory>>;

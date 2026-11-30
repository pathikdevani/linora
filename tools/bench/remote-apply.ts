// Remote apply cost bench (render-engine.md target: a remote batch of 10K SET ops costs <= 4 ms of
// main-thread time, doc apply + engine sync). Runs in Node on the real doc and the real engine
// derivation (packages/engine/src) with a CPU GPU sink (test/fake-gpu.ts copies the uploaded bytes,
// like bufferSubData's copy into the command buffer).
//
//   node tools/bench/remote-apply.ts [--scenes website,shapes] [--runs 5] [--n 10000]
//                                    [--cases clustered,spread] [--kinds fill,xy] [--views page,all]
//                                    [--out file.json]
//
// Per scene the doc is generated once (the reference scenes of the perf gate) and laid out. Each run
// builds a fresh 10K-SET batch:
//   clustered  10K consecutive nodes in paint order from a random page (one peer editing ~60 pages)
//   spread     10K nodes drawn uniformly from the whole page
// with one prop per SET: fill (STYLE: one new color for the batch, stroke for lines/paths, opacity for
// groups) or xy (GEOMETRY: x+1, y+1). The batch is applied as
// a sequenced (remote) batch, then the engine syncs as in Engine.update for a camera:
//   page  the editor's view after addSite: 1600x1000 CSS px at zoom 1 on the top of the first page
//         (5M shapes: the same window at the top-left of the content)
//   all   fit-all (every chunk on screen, mostly as LOD impostors)
// The engine side is driven like Engine.update / its idle callbacks (ADR 0503): the frame that applies
// the batch derives what the camera can see within FRAME_DERIVE_MS; if visible work is left, the next
// frames continue it ("more frames"); off-screen chunks are derived by idle callbacks of IDLE_DERIVE_MS.
// Reported per case (medians of --runs): doc apply ms, engine ms in the applying frame, their sum (the
// main-thread cost of the batch in that frame), the later visible frames, and the idle work.

import '../../packages/engine/test/dom-stub.ts';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createDoc, generateShapes, generateSite } from '@linorahq/doc';
import { KIND_MASK, OpKind, PROP_INFO, Prop, ROOT_ID, maskHas, type DocCore, type NodeKind, type Op } from '@linorahq/shared';
import { Emitter } from '../../packages/engine/src/derive.ts';
import { RenderScene } from '../../packages/engine/src/scene.ts';
import { DocSync, type DirtyView } from '../../packages/engine/src/sync.ts';
import { FRAME_DERIVE_MS, IDLE_DERIVE_MS } from '../../packages/engine/src/engine.ts';
import { FakeGpu } from '../../packages/engine/test/fake-gpu.ts';

const { values: args } = parseArgs({
  options: {
    scenes: { type: 'string', default: 'website,shapes' },
    runs: { type: 'string', default: '5' },
    n: { type: 'string', default: '10000' },
    cases: { type: 'string', default: 'clustered,spread' },
    kinds: { type: 'string', default: 'fill,xy' },
    views: { type: 'string', default: 'page,all' },
    out: { type: 'string' },
  },
});
const RUNS = Number(args.runs);
const N = Number(args.n);
const VW = 1600;
const VH = 1000;

type View = DirtyView;

const say = (s: string) => process.stdout.write(s + '\n');
const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const r2 = (v: number) => Math.round(v * 100) / 100;

function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildScene(name: string): { doc: DocCore; pages: { x: number; y: number; w: number; h: number }[]; genMs: number } {
  const t0 = performance.now();
  const doc = createDoc('bench');
  let pages: { x: number; y: number; w: number; h: number }[] = [];
  let blocks: Uint8Array[];
  if (name === 'website') {
    const g = generateSite(4000, { client: 1, seed: doc.nodeCount });
    blocks = g.blocks;
    pages = g.pages;
  } else {
    blocks = generateShapes(5_000_000, { client: 1, mix: 'mixed' }).blocks;
  }
  const res = doc.apply(
    blocks.map((block) => ({ k: OpKind.CREATE_BULK, block }) as Op),
    { origin: 'local', client: 1 },
  );
  if (res.rejected.length) throw new Error(`generation rejected: ${res.rejected.length}`);
  return { doc, pages, genMs: performance.now() - t0 };
}

interface Rig {
  doc: DocCore;
  sc: RenderScene;
  em: Emitter;
  gpu: FakeGpu;
  sync: DocSync;
}

function rig(doc: DocCore): Rig {
  const sc = new RenderScene();
  const em = new Emitter();
  const gpu = new FakeGpu();
  const sync = new DocSync(sc, em, gpu);
  sc.reset(doc);
  doc.drainChanges();
  sync.rebuild();
  return { doc, sc, em, gpu, sync };
}

/** Handles in paint order (pre-order), root excluded. */
function preorder(doc: DocCore): Int32Array {
  const out = new Int32Array(doc.nodeCount);
  let k = 0;
  doc.forEachPreorder(ROOT_ID, (h) => {
    if (h !== 0) out[k++] = h;
  });
  return out.subarray(0, k);
}

function batch(doc: DocCore, order: Int32Array, kase: string, kind: string, rnd: () => number, run: number): Op[] {
  const picked = new Int32Array(N);
  if (kase === 'clustered') {
    const start = Math.floor(rnd() * (order.length - N));
    for (let i = 0; i < N; i++) picked[i] = order[start + i];
  } else {
    const seen = new Set<number>();
    for (let i = 0; i < N; ) {
      const h = order[Math.floor(rnd() * order.length)];
      if (seen.has(h)) continue;
      seen.add(h);
      picked[i++] = h;
    }
  }
  const cols = doc.cols;
  const ops: Op[] = new Array(N);
  for (let i = 0; i < N; i++) {
    const h = picked[i];
    const id = doc.idOf(h);
    if (kind === 'fill') {
      // a new color: fill where the kind has one, else stroke (lines, paths), else opacity (groups)
      const k = (cols.kindFlags[h] & KIND_MASK) as NodeKind;
      const color = (0xff000000 | ((run * 7919) & 0xffffff)) >>> 0; // one new color per batch (a bulk recolor)
      const p = maskHas(PROP_INFO[Prop.FILL].kinds, k) ? Prop.FILL : maskHas(PROP_INFO[Prop.STROKE].kinds, k) ? Prop.STROKE : Prop.OPACITY;
      ops[i] = { k: OpKind.SET, id, props: [{ p, v: p === Prop.OPACITY ? 0.5 + (run % 2) * 0.25 : color }] };
    } else ops[i] = { k: OpKind.SET, id, props: [{ p: Prop.X, v: cols.x[h] + 1 }, { p: Prop.Y, v: cols.y[h] + 1 }] };
  }
  return ops;
}

function viewOf(name: string, sc: RenderScene, pages: { x: number; y: number; w: number; h: number }[]): View {
  if (name === 'page' && !pages.length) {
    // no pages (5M shapes): 1600x1000 CSS px at zoom 1 at the top-left of the content
    const b = sc.contentBounds()!;
    return { x0: b.minX, y0: b.minY, x1: b.minX + VW, y1: b.minY + VH, moving: false, remote: false };
  }
  if (name === 'page') {
    const p = pages[0];
    const z = Math.min(1, (VW - 96) / p.w);
    const cx = p.x + p.w / 2;
    const cy = p.y - 80 + VH / (2 * z);
    return { x0: cx - VW / (2 * z), y0: cy - VH / (2 * z), x1: cx + VW / (2 * z), y1: cy + VH / (2 * z), moving: false, remote: false };
  }
  const b = sc.contentBounds()!;
  const z = Math.min(VW / (b.maxX - b.minX), VH / (b.maxY - b.minY)) * 0.95;
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  return { x0: cx - VW / (2 * z), y0: cy - VH / (2 * z), x1: cx + VW / (2 * z), y1: cy + VH / (2 * z), moving: false, remote: false };
}

interface Row {
  scene: string;
  case: string;
  kind: string;
  view: string;
  docMs: number;
  frameMs: number;
  totalMs: number;
  moreFrames: number;
  moreFramesMs: number;
  idleMs: number;
  idleCalls: number;
  rederived: number;
}

const rows: Row[] = [];
for (const scene of args.scenes.split(',')) {
  const { doc, pages, genMs } = buildScene(scene);
  const r = rig(doc);
  const order = preorder(doc);
  say(`${scene}: ${doc.nodeCount - 1} nodes, ${r.sc.primCount} instances, ${r.sc.chunkCount} chunks (generated + applied in ${Math.round(genMs)} ms)`);
  const rnd = mulberry(42);
  for (const viewName of args.views.split(',')) {
    const view = viewOf(viewName, r.sc, pages);
    for (const kase of args.cases.split(',')) {
      for (const kind of args.kinds.split(',')) {
        const docMs: number[] = [];
        const frameMs: number[] = [];
        const moreF: number[] = [];
        const moreMs: number[] = [];
        const idleMs: number[] = [];
        const idleN: number[] = [];
        const red: number[] = [];
        for (let run = 0; run <= RUNS; run++) {
          const ops = batch(doc, order, kase, kind, rnd, run);
          const r0 = r.sync.stats.rederived;
          const t0 = performance.now();
          const res = doc.apply(ops, { origin: 'sequenced', client: 2 });
          const t1 = performance.now();
          const cs = doc.drainChanges();
          r.sync.apply(cs);
          r.sync.processDirty(view, Math.max(0, FRAME_DERIVE_MS - (performance.now() - t1)), false);
          const t2 = performance.now();
          // later frames while visible work is left, then idle callbacks for the off-screen chunks
          let frames = 0;
          let fms = 0;
          while (r.sync.visiblePending && frames < 100000) {
            const f0 = performance.now();
            r.sync.processDirty(view, FRAME_DERIVE_MS, false);
            fms += performance.now() - f0;
            frames++;
          }
          let calls = 0;
          let ims = 0;
          while (r.sync.pendingWork() && calls < 100000) {
            const f0 = performance.now();
            r.sync.processDirty(view, IDLE_DERIVE_MS, true);
            ims += performance.now() - f0;
            calls++;
          }
          if (res.rejected.length) throw new Error(`rejected ${res.rejected.length}`);
          if (run === 0) continue; // warm-up
          docMs.push(t1 - t0);
          frameMs.push(t2 - t1);
          moreF.push(frames);
          moreMs.push(fms);
          idleMs.push(ims);
          idleN.push(calls);
          red.push(r.sync.stats.rederived - r0);
        }
        const row: Row = {
          scene,
          case: kase,
          kind,
          view: viewName,
          docMs: r2(median(docMs)),
          frameMs: r2(median(frameMs)),
          totalMs: r2(median(docMs) + median(frameMs)),
          moreFrames: median(moreF),
          moreFramesMs: r2(median(moreMs)),
          idleMs: r2(median(idleMs)),
          idleCalls: median(idleN),
          rederived: median(red),
        };
        rows.push(row);
        say(
          `  ${scene.padEnd(8)} ${kase.padEnd(9)} ${kind.padEnd(4)} view=${viewName.padEnd(4)} doc ${row.docMs.toFixed(2).padStart(6)} + engine ${row.frameMs.toFixed(2).padStart(7)} = ${row.totalMs.toFixed(2).padStart(7)} ms | more frames ${String(row.moreFrames).padStart(3)} (${row.moreFramesMs.toFixed(1)} ms) | idle ${row.idleMs.toFixed(1).padStart(6)} ms in ${row.idleCalls} | chunks ${row.rederived}`,
        );
      }
    }
  }
}

if (args.out) {
  writeFileSync(args.out, JSON.stringify({ schema: 1, kind: 'remote-apply', date: new Date().toISOString(), n: N, runs: RUNS, node: process.version, rows }, null, 2) + '\n');
  say(`wrote ${args.out}`);
}

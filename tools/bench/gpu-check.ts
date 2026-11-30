// GPU path check for the engine's incremental work (ADR 0503-0505), in Chrome on the bench harness:
// every step edits the doc through the editor's session, renders, then compares the GPU instance
// buffer with a derivation from the doc (Engine.verifyGpu: a sync readback). Covers the WebGL code
// the Node tests replace with a fake sink: transform-feedback bakes (by ranges and by the selection),
// chunk moves (copyBufferSubData through a temporary buffer) and deferred derivation. Also times a
// TRANSFORM of every top-level node of the 5M-shape scene (the bulk move).
//
//   node tools/bench/gpu-check.ts [--port 5181] [--big] [--out file.json]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { serveBuilds } from './serve.ts';
import { buildTree, defaultCacheDir, workingTree } from './trees.ts';

const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '5181' },
    big: { type: 'boolean', default: false },
    out: { type: 'string' },
    channel: { type: 'string', default: 'chrome' },
  },
});

const say = (s: string) => process.stdout.write(s + '\n');
const dir = join(defaultCacheDir(), 'gpu-check');
await buildTree(workingTree(), dir, { app: 'harness' });
const server = await serveBuilds({ app: dir }, Number(args.port));
const browser = await chromium.launch({ channel: args.channel === 'chromium' ? undefined : args.channel, headless: true });
const results: Record<string, unknown>[] = [];
let failed = 0;
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => {
    failed++;
    say(`page error: ${e.message}`);
  });
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') say(`console ${m.type()}: ${m.text()}`);
  });
  await page.goto(server.url('app'), { waitUntil: 'load' });
  await page.waitForFunction(() => !!(globalThis as { editor?: unknown }).editor);

  const steps = await page.evaluate(async (big) => {
    type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
    const ed = (globalThis as Any).editor;
    const eng = ed.engine;
    const sync = eng.sync;
    const doc = () => ed.session.doc;
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const out: Any[] = [];
    // time the GPU calls of a bake (CPU side) separately
    let glMs = 0;
    const rb = eng.renderer.bakeTranslate.bind(eng.renderer);
    eng.renderer.bakeTranslate = (...a: Any[]) => {
      const t = performance.now();
      rb(...a);
      glMs += performance.now() - t;
    };
    const step = async (name: string, fn: () => void) => {
      const s0 = { ...sync.stats };
      glMs = 0;
      const t0 = performance.now();
      fn();
      const tApply = performance.now() - t0;
      const t1 = performance.now();
      eng.update(doc());
      const tSync = performance.now() - t1;
      ed.requestRender();
      await frame();
      const errors = eng.verifyGpu(5);
      out.push({
        step: name,
        applyMs: Math.round(tApply * 100) / 100,
        engineMs: Math.round(tSync * 100) / 100,
        bakeGlMs: Math.round(glMs * 100) / 100,
        bakes: sync.stats.bakes - s0.bakes,
        inserts: sync.stats.inserts - s0.inserts,
        longLayouts: sync.stats.longLayouts - s0.longLayouts,
        errors,
      });
    };
    const commit = (ops: Any[]) => {
      const res = ed.session.commit(ops, { label: 'gpu-check' });
      if (res.rejected.length) throw new Error(`rejected ${JSON.stringify(res.rejected[0])}`);
    };
    const tops = () => {
      const d = doc();
      const ids: number[] = [];
      for (let h = d.firstChild(0); h >= 0; h = d.cols.nextSibling[h]) ids.push(d.idOf(h));
      return Float64Array.from(ids).sort();
    };
    ed.addSite(30);
    ed.addStress(300_000, 'mixed');
    await frame();
    out.push({ step: 'generate', errors: eng.verifyGpu(5) });
    await step('TRANSFORM every top-level node (bake by ranges)', () => commit([{ k: 6, ids: tops(), dx: 25.5, dy: -10 }]));
    const shapes = Array.from(tops()).filter((_, i) => i % 2 === 1 && i > 100);
    await step('select every other shape', () => ed.setSelection(shapes.map((id) => doc().handleOf(id))));
    await step('TRANSFORM the scattered selection (bake by selection)', () => commit([{ k: 6, ids: Float64Array.from(shapes), dx: -3, dy: 4 }]));
    await step('clear selection', () => ed.setSelection([]));
    const d = doc();
    const page1 = d.firstChild(0);
    let frameH = page1;
    while (frameH >= 0 && (d.cols.kindFlags[frameH] & 31) !== 9) frameH = d.cols.nextSibling[frameH];
    const frameId = d.idOf(frameH);
    await step('draw a rect inside the first page (insertion)', () => {
      const kids = d.children(frameId);
      commit([{ k: 1, id: ed.session.newId(), kind: 0, parent: frameId, key: d.keyBetween(frameId, kids[0], kids[1] ?? null), props: [{ p: 8, v: 100 }, { p: 9, v: 100 }, { p: 10, v: 300 }, { p: 11, v: 200 }, { p: 17, v: 0xff3366ff }] }]);
    });
    let textH = d.firstChild(frameH);
    while (textH >= 0 && (d.cols.kindFlags[textH] & 31) !== 8) textH = d.cols.nextSibling[textH];
    await step('grow a text in the first page (insertion)', () => {
      const id = d.idOf(textH);
      commit([{ k: 2, id, props: [{ p: 32, v: String(d.get(id, 32)) + ' and more text'.repeat(200) }] }]);
    });
    await step('send the last page to the back (move: hole + insertion)', () => {
      const all = d.children(0);
      let last = all.length - 1;
      while (last >= 0 && d.kindOf(all[last]) !== 9) last--;
      commit([{ k: 2, id: all[last], props: [{ p: 1, v: { parent: 0, key: d.keyBetween(0, null, all[0]) } }] }]);
    });
    await step('10K spread fill SETs (deferred derivation)', () => {
      const ops: Any[] = [];
      const n = d.nodeCount;
      for (let i = 0; i < 10_000; i++) {
        const h = 1 + ((i * 7919) % (n - 1));
        if ((d.cols.kindFlags[h] & 31) !== 0) continue;
        ops.push({ k: 2, id: d.idOf(h), props: [{ p: 17, v: 0xff00ff00 }] });
      }
      commit(ops);
    });
    if (big) {
      ed.clearAll();
      ed.addStress(5_000_000, 'mixed');
      await frame();
      await step('5M shapes: TRANSFORM of every shape (bulk move, bake)', () => commit([{ k: 6, ids: tops(), dx: 10, dy: 10 }]));
    }
    return out;
  }, args.big);
  for (const s of steps) {
    const errs = (s.errors as string[]) ?? [];
    if (errs.length) failed++;
    say(`${errs.length ? 'FAIL' : 'ok  '} ${String(s.step).padEnd(58)} ${s.applyMs !== undefined ? `doc ${s.applyMs} ms, engine ${s.engineMs} ms (bake GL calls ${s.bakeGlMs} ms), bakes ${s.bakes}, inserts ${s.inserts}, long layouts ${s.longLayouts}` : ''}${errs.length ? `\n       ${errs.join('\n       ')}` : ''}`);
    results.push(s);
  }
} finally {
  await browser.close();
  await server.close();
}
if (args.out) writeFileSync(args.out, JSON.stringify({ kind: 'gpu-check', date: new Date().toISOString(), results }, null, 2) + '\n');
say(failed ? `FAILED (${failed})` : 'passed');
process.exitCode = failed ? 1 : 0;

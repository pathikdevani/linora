// Behaviour parity check (WP-E0 "no behaviour change", WP-E1 "parity, extended where E1 changes behaviour
// on purpose"). Replays one scripted session that uses every tool, shortcut and command on the "before"
// build (--before <ref>, default HEAD) and the "after" build (working tree or --after <ref>), both on the
// bench harness page by default (--app web: each tree's own app), and compares after every step a
// model-independent digest, so a POC-scene build (E0) and a doc-backed build (E1) are comparable:
//   - live layers, selected layers, tool, camera, undo availability (must be equal);
//   - every visible non-glyph GPU instance in paint order (type, geometry, stroke, radius, colors,
//     opacity), compared with a 0.01 tolerance on geometry (FAIL on mismatch). E0 reads its CPU
//     instance mirror; E1 derives instances from the doc (engine.readInstances);
//   - the glyph count (text layout uses the bundled Inter metrics since E1, so glyph positions are
//     expected to move; counts must match);
//   - a screenshot of the stage: a mismatch is reported (WARN) with the number of differing pixels.
// Steps marked `diverges` change state differently on purpose between the versions compared (e.g. the
// doc-based generators); they are reported, not failed, and the replay continues from each side's state.
// Usage: node tools/bench/parity.ts [--before <ref>] [--after <ref>] [--app harness|web] [--port 5199] [--shots <dir>] [--out <file>]

import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, type Page } from 'playwright';
import type { Win } from './app.ts';
import { serveBuilds } from './serve.ts';
import { buildTree, defaultCacheDir, refTree, workingTree, type Tree } from './trees.ts';

const { values: args } = parseArgs({
  options: {
    before: { type: 'string', default: 'HEAD' },
    after: { type: 'string' },
    port: { type: 'string', default: '5199' },
    shots: { type: 'string' },
    out: { type: 'string' },
    'cache-dir': { type: 'string' },
    channel: { type: 'string', default: 'chrome' },
    app: { type: 'string', default: 'harness' },
  },
});
const APP = args.app === 'web' ? 'web' : 'harness';

interface Ed {
  setTool(t: string): void;
  setBoundsField(f: string, v: number): void;
  setRotation(d: number): void;
  setColor(slot: number, rgb: number | null, a: number | null, commit: boolean): void;
  addStress(n: number, mix: string): number;
  addSite(n: number): unknown;
  clearAll(): void;
  selectFromLayers(id: number, additive: boolean): void;
  scene: { selectionBounds(): { minX: number; minY: number; maxX: number; maxY: number } | null; lineEnds(p: number): number[]; objStart: Int32Array; selection: Int32Array };
  cam: { toScreenX(x: number): number; toScreenY(y: number): number };
}
const ed = (): Ed => (globalThis as Win).editor as unknown as Ed;

type Step = [name: string, run: (s: Stage) => Promise<void>, opts?: { diverges?: string; needsPanels?: boolean }];

class Stage {
  readonly page: Page;
  readonly x0: number;
  readonly y0: number;
  constructor(page: Page, x0: number, y0: number) {
    this.page = page;
    this.x0 = x0;
    this.y0 = y0;
  }
  async drag(ax: number, ay: number, bx: number, by: number, mods: string[] = []) {
    const m = this.page.mouse;
    for (const k of mods) await this.page.keyboard.down(k);
    await m.move(this.x0 + ax, this.y0 + ay);
    await m.down();
    for (let i = 1; i <= 6; i++) await m.move(this.x0 + ax + ((bx - ax) * i) / 6, this.y0 + ay + ((by - ay) * i) / 6);
    await m.up();
    for (const k of mods.reverse()) await this.page.keyboard.up(k);
  }
  async click(x: number, y: number, mods: string[] = []) {
    for (const k of mods) await this.page.keyboard.down(k);
    await this.page.mouse.click(this.x0 + x, this.y0 + y);
    for (const k of mods.reverse()) await this.page.keyboard.up(k);
  }
  key(k: string) {
    return this.page.keyboard.press(k);
  }
  eval<T>(fn: () => T) {
    return this.page.evaluate(fn);
  }
  /** Screen position of the selection box corner/edge handle. */
  async handle(which: 'se' | 'e') {
    return this.page.evaluate((which) => {
      const e = (globalThis as Win).editor as unknown as Ed & { engine?: { selectionBounds?: () => { minX: number; minY: number; maxX: number; maxY: number } | null } };
      const b = (e.engine?.selectionBounds ? e.engine.selectionBounds() : e.scene.selectionBounds())!;
      const x = e.cam.toScreenX(b.maxX);
      const y = which === 'se' ? e.cam.toScreenY(b.maxY) : (e.cam.toScreenY(b.minY) + e.cam.toScreenY(b.maxY)) / 2;
      return [x, y] as const;
    }, which);
  }
}

const STEPS: Step[] = [
  ['draw rect', async (s) => (await s.key('r'), s.drag(200, 200, 300, 280))],
  ['draw ellipse (shift = circle)', async (s) => (await s.key('o'), s.drag(350, 200, 430, 270, ['Shift']))],
  ['draw line (shift = 45°)', async (s) => (await s.key('l'), s.drag(200, 350, 320, 395, ['Shift']))],
  ['draw arrow (alt = from center)', async (s) => (await s.key('Shift+L'), s.drag(400, 380, 460, 420, ['Alt']))],
  ['draw polygon', async (s) => (await s.eval(() => ed().setTool('triangle')), s.drag(500, 200, 580, 280))],
  ['draw star', async (s) => (await s.eval(() => ed().setTool('star')), s.drag(620, 200, 700, 280))],
  ['click = 100x100 rect', async (s) => (await s.key('r'), s.click(750, 200))],
  [
    'pencil stroke',
    async (s) => {
      await s.key('p');
      const m = s.page.mouse;
      await m.move(s.x0 + 200, s.y0 + 500);
      await m.down();
      for (const [x, y] of [[220, 510], [250, 530], [280, 520], [320, 540], [360, 500], [400, 520]]) await m.move(s.x0 + x, s.y0 + y);
      await m.up();
    },
  ],
  ['select by click', async (s) => (await s.key('v'), s.click(250, 240))],
  ['move drag', (s) => s.drag(250, 240, 285, 262)],
  ['shift-click adds', (s) => s.click(390, 235, ['Shift'])],
  ['alt-drag duplicates', (s) => s.drag(390, 235, 395, 320, ['Alt'])],
  ['resize corner', async (s) => { const [x, y] = await s.handle('se'); await s.drag(x, y, x + 40, y + 30); }],
  ['resize edge (shift = keep ratio)', async (s) => { const [x, y] = await s.handle('e'); await s.drag(x, y, x + 25, y, ['Shift']); }],
  ['resize corner (alt = from center)', async (s) => { const [x, y] = await s.handle('se'); await s.drag(x, y, x - 20, y - 10, ['Alt']); }],
  [
    'line endpoint drag',
    async (s) => {
      // deselect, then click 15% along the line itself (a fixed point can land exactly on a resized
      // shape's edge, where the hit depends on 1e-5 float differences)
      await s.key('Escape');
      const [cx, cy] = await s.page.evaluate(() => {
        const e = ed() as Ed & { lineEnds?: (h: number) => number[]; doc?: { cols: { kindFlags: Uint8Array; capacity: number } } };
        type Poc = { scene: { objCount: number; objKind: Uint8Array; objAlive: Uint8Array; objStart: Int32Array; lineEnds(p: number): number[] } };
        let ends: number[];
        if (e.doc && e.lineEnds) {
          let h = 1;
          while ((e.doc.cols.kindFlags[h] & 31) !== 2) h++;
          ends = e.lineEnds(h);
        } else {
          const sc = (e as unknown as Poc).scene;
          let id = 0;
          while (!(sc.objKind[id] === 2 && sc.objAlive[id])) id++;
          ends = sc.lineEnds(sc.objStart[id]);
        }
        const t = 0.15;
        return [e.cam.toScreenX(ends[0] + (ends[2] - ends[0]) * t), e.cam.toScreenY(ends[1] + (ends[3] - ends[1]) * t)];
      });
      await s.click(cx, cy);
      const [x, y] = await s.page.evaluate(() => {
        const e = ed() as Ed & { lineEnds?: (h: number) => number[]; singleLine?: () => number };
        if (e.singleLine && e.singleLine() < 0) throw new Error('no single line selected');
        const [, , x1, y1] = e.lineEnds && e.singleLine ? e.lineEnds(e.singleLine()) : e.scene.lineEnds(e.scene.objStart[e.scene.selection[0]]);
        return [e.cam.toScreenX(x1), e.cam.toScreenY(y1)];
      });
      await s.drag(x, y, x + 30, y - 40);
    },
  ],
  ['nudge (arrow, shift+arrow)', async (s) => (await s.click(250, 240), await s.key('ArrowRight'), s.key('Shift+ArrowDown'))],
  ['duplicate (cmd+D)', (s) => s.key('Meta+d')],
  ['copy, paste twice', async (s) => (await s.key('Meta+c'), await s.key('Meta+v'), s.key('Meta+v'))],
  ['cut', (s) => s.key('Meta+x')],
  ['bring forward / to back', async (s) => (await s.click(390, 235), await s.key('Meta+BracketRight'), s.key('Meta+Shift+BracketLeft'))],
  ['send backward / to front', async (s) => (await s.key('Meta+BracketLeft'), s.key('Meta+Shift+BracketRight'))],
  ['select all', (s) => s.key('Meta+a')],
  ['marquee', async (s) => (await s.key('Escape'), s.drag(150, 150, 450, 300))],
  ['shift-marquee adds', (s) => s.drag(480, 150, 720, 300, ['Shift'])],
  ['delete', (s) => s.key('Backspace')],
  ['undo x3', async (s) => (await s.key('Meta+z'), await s.key('Meta+z'), s.key('Meta+z'))],
  ['redo (cmd+shift+Z, cmd+Y)', async (s) => (await s.key('Meta+Shift+z'), s.key('Meta+y'))],
  ['properties: X/Y/W/H', async (s) => (await s.click(250, 240), s.eval(() => { ed().setBoundsField('x', 123); ed().setBoundsField('h', 77); }))],
  ['properties: rotation', (s) => s.eval(() => ed().setRotation(30))],
  ['properties: fill + stroke (live then commit)', (s) => s.eval(() => {
    const e = ed() as Ed & { store?: unknown };
    const [FILL, STROKE] = e.store ? [17, 18] : [7, 8]; // E1: prop ids; E0: primitive slots
    e.setColor(FILL, 0x00ff00, null, false);
    e.setColor(FILL, 0x0000ff, 0.5, true);
    e.setColor(STROKE, 0xff0000, 1, true);
  })],
  ['properties: multi-selection W', async (s) => (await s.key('Meta+a'), s.eval(() => ed().setBoundsField('w', 500)))],
  ['properties panel: type X', async (s) => {
    const input = s.page.locator('#props label.num').filter({ hasText: /^X/ }).locator('input').first();
    await input.fill('150');
    await input.press('Enter');
  }, { needsPanels: true }],
  ['layers panel: click, shift-click', async (s) => {
    const rows = s.page.locator('.layer-row');
    await rows.nth(1).click();
    await rows.nth(3).click({ modifiers: ['Shift'] });
  }, { needsPanels: true }],
  ['zoom in/out, fit all, fit selection, 100%', async (s) => {
    for (const k of ['Meta+Equal', 'Meta+Minus', 'Meta+Minus', 'Shift+Digit1', 'Shift+Digit2', 'Shift+Digit0']) await s.key(k);
  }],
  ['wheel pan, pinch zoom', async (s) => {
    await s.page.mouse.move(s.x0 + 400, s.y0 + 300);
    await s.page.mouse.wheel(120, 60);
    await s.page.keyboard.down('Control');
    await s.page.mouse.wheel(0, -40);
    await s.page.keyboard.up('Control');
  }],
  ['hand tool pan', async (s) => (await s.key('h'), await s.drag(400, 300, 350, 260), s.key('v'))],
  ['space + drag pan', async (s) => {
    await s.page.keyboard.down('Space');
    await s.drag(400, 300, 440, 330);
    await s.page.keyboard.up('Space');
  }],
  ['escape cancels a draw', async (s) => {
    await s.key('r');
    await s.page.mouse.move(s.x0 + 600, s.y0 + 450);
    await s.page.mouse.down();
    await s.page.mouse.move(s.x0 + 650, s.y0 + 500);
    await s.key('Escape');
    await s.page.mouse.up();
  }],
  ['escape cancels a move drag', async (s) => {
    await s.key('v');
    await s.click(250, 240);
    await s.page.mouse.move(s.x0 + 250, s.y0 + 240);
    await s.page.mouse.down();
    await s.page.mouse.move(s.x0 + 300, s.y0 + 300, { steps: 4 });
    await s.key('Escape');
    await s.page.mouse.up();
  }],
  ['generate 20K shapes', (s) => s.eval(() => void ed().addStress(20_000, 'mixed')), { diverges: 'generator seed: POC objects ever created vs doc live nodes' }],
  ['generate 3 pages', (s) => s.eval(() => void ed().addSite(3)), { diverges: 'doc website generator (merged strokes, Inter text)' }],
  ['click text layer, select all, drag-all', async (s) => (await s.key('Shift+Digit1'), await s.key('Meta+a'), s.drag(400, 300, 430, 320)), { diverges: 'scene differs from here (generators)' }],
  ['clear canvas', (s) => s.eval(() => ed().clearAll()), { diverges: 'E1 keeps the session undo history (the POC cleared its history)' }],
];

/** Model-independent state (runs in the page): counts, camera, and the visible instances. */
function digest(): Record<string, unknown> {
  type Bag = Record<string, never>;
  const e = (globalThis as Win).editor as unknown as {
    scene: Bag & { liveCount: number; primCount: number; f32?: Float32Array; u32?: Uint32Array; flags?: Uint8Array; selection?: Int32Array };
    selection?: Int32Array;
    scene2?: never;
    engine?: { readInstances?: () => { f32: Float32Array; u32: Uint32Array; count: number }; selection?: Int32Array };
    cam: { x: number; y: number; zoom: number };
    tool: string;
    history?: { undoStack: unknown[] };
    session?: { canUndo: boolean };
  };
  let f: Float32Array;
  let u: Uint32Array;
  let n: number;
  if (e.engine?.readInstances) {
    const r = e.engine.readInstances();
    f = r.f32;
    u = r.u32;
    n = r.count;
  } else {
    // POC scene: visible instances from the CPU mirror
    const s = e.scene;
    const keep: number[] = [];
    for (let p = 0; p < s.primCount; p++) if (!(s.flags![p * 4] & 2)) keep.push(p);
    n = keep.length;
    u = new Uint32Array(n * 10);
    for (let i = 0; i < n; i++) u.set(s.u32!.subarray(keep[i] * 10, keep[i] * 10 + 10), i * 10);
    f = new Float32Array(u.buffer);
  }
  const shapes: number[] = [];
  let glyphs = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 10;
    const type = u[o + 9] & 255;
    if (type === 7) {
      glyphs++;
      continue;
    }
    shapes.push(type, f[o], f[o + 1], f[o + 2], f[o + 3], f[o + 4], f[o + 5], f[o + 6], u[o + 7], u[o + 8], (u[o + 9] >>> 8) & 255);
  }
  return {
    live: e.scene.liveCount,
    selected: (e.selection ?? e.scene.selection ?? []).length,
    cam: [e.cam.x, e.cam.y, e.cam.zoom].map((v) => Math.round(v * 1e3) / 1e3),
    tool: e.tool,
    canUndo: e.session ? e.session.canUndo : (e.history?.undoStack.length ?? 0) > 0,
    glyphs,
    shapeCount: shapes.length / 11,
    // tuples only for small scenes (generated scenes compare by counts)
    shapes: shapes.length / 11 <= 50_000 ? shapes : null,
  };
}

const TUPLE = 11;
/** '' when equal; else a short description of the first difference. */
function compareStates(a: Record<string, unknown>, b: Record<string, unknown>): string {
  for (const k of ['live', 'selected', 'tool', 'canUndo', 'glyphs', 'shapeCount']) if (a[k] !== b[k]) return `${k}: ${String(a[k])} vs ${String(b[k])}`;
  const ca = a.cam as number[];
  const cb = b.cam as number[];
  for (let i = 0; i < 3; i++) if (Math.abs(ca[i] - cb[i]) > 0.01 * Math.max(1, Math.abs(ca[i]))) return `camera: ${ca} vs ${cb}`;
  const sa = a.shapes as number[] | null;
  const sb = b.shapes as number[] | null;
  if (sa && sb) {
    for (let i = 0; i < sa.length; i++) {
      const field = i % TUPLE;
      const exact = field === 0 || field >= 8;
      const va = sa[i];
      const vb = sb[i];
      const angle = field === 5;
      let d = Math.abs(va - vb);
      if (angle) d = Math.min(d, Math.abs(d - 2 * Math.PI));
      if (exact ? va !== vb : d > 0.01 * Math.max(1, Math.abs(va))) return `instance ${Math.floor(i / TUPLE)} field ${field}: ${va} vs ${vb}`;
    }
  }
  return '';
}

async function replay(page: Page, url: string) {
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!(globalThis as Win).editor);
  await page.addStyleTag({ content: '#hud, #toast { visibility: hidden !important; }' });
  // Steps call `ed()` inside page.evaluate: define it in the page too (the Node-side one is for typing).
  await page.evaluate(() => {
    (globalThis as unknown as { ed: () => unknown }).ed = () => (globalThis as Win).editor;
  });
  const box = (await page.locator('#stage').boundingBox())!;
  const s = new Stage(page, box.x, box.y);
  const out: { step: string; state: Record<string, unknown>; shot: Buffer; error?: string }[] = [];
  const panels = (await page.locator('#props').count()) > 0;
  for (const [name, run, opts] of STEPS) {
    let error: string | undefined;
    if (opts?.needsPanels && !panels) error = 'skipped (no panels on this page)';
    else {
      try {
        await run(s);
      } catch (e) {
        error = (e as Error).message.split('\n')[0];
      }
    }
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.waitForTimeout(30);
    const state = await page.evaluate(digest);
    const shot = await page.locator('#stage').screenshot();
    out.push({ step: name, state, shot, error });
  }
  return out;
}

const cache = resolve(args['cache-dir'] ?? defaultCacheDir());
const trees: Record<'before' | 'after', Tree> = { before: refTree(args.before, cache), after: args.after ? refTree(args.after, cache) : workingTree() };
const outs: Record<string, string> = {};
for (const [k, t] of Object.entries(trees)) {
  outs[k] = join(cache, `parity-${process.pid}`, k);
  await buildTree(t, outs[k], { app: APP });
}
const server = await serveBuilds(outs, Number(args.port));
const browser = await chromium.launch({ channel: args.channel === 'chromium' ? undefined : args.channel, headless: true });
const results: Record<string, Awaited<ReturnType<typeof replay>>> = {};
const sha = (b: Buffer) => createHash('sha1').update(b).digest('hex');
const pixelDiffs = new Map<number, { pixels: number; maxDelta: number }>();
try {
  for (const k of ['before', 'after'] as const) {
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })).newPage();
    page.on('pageerror', (e) => process.stderr.write(`page error (${k}): ${e.message}\n`));
    results[k] = await replay(page, server.url(k));
    await page.context().close();
  }
  // Decode mismatching screenshot pairs in the browser (no image dependency) and count differing pixels.
  const page = await browser.newPage();
  for (let i = 0; i < STEPS.length; i++) {
    const a = results.before[i].shot;
    const b = results.after[i].shot;
    if (sha(a) === sha(b)) continue;
    pixelDiffs.set(
      i,
      await page.evaluate(async ([a, b]) => {
        const load = async (s: string) => {
          const img = new Image();
          img.src = `data:image/png;base64,${s}`;
          await img.decode();
          const cv = new OffscreenCanvas(img.width, img.height);
          const ctx = cv.getContext('2d')!;
          ctx.drawImage(img, 0, 0);
          return ctx.getImageData(0, 0, img.width, img.height).data;
        };
        const A = await load(a);
        const B = await load(b);
        let pixels = 0;
        let maxDelta = 0;
        if (A.length !== B.length) return { pixels: -1, maxDelta: 255 };
        for (let p = 0; p < A.length; p += 4) {
          const d = Math.max(Math.abs(A[p] - B[p]), Math.abs(A[p + 1] - B[p + 1]), Math.abs(A[p + 2] - B[p + 2]), Math.abs(A[p + 3] - B[p + 3]));
          if (d) {
            pixels++;
            if (d > maxDelta) maxDelta = d;
          }
        }
        return { pixels, maxDelta };
      }, [a.toString('base64'), b.toString('base64')] as const),
    );
  }
} finally {
  await browser.close();
  await server.close();
  rmSync(join(cache, `parity-${process.pid}`), { recursive: true, force: true });
}
let stateFails = 0;
let diverged = 0;
let shotDiffs = 0;
const rows: unknown[] = [];
process.stdout.write(`behaviour parity: ${trees.after.label} vs ${trees.before.label} (${APP}), ${STEPS.length} steps\n`);
for (let i = 0; i < STEPS.length; i++) {
  const a = results.before[i];
  const b = results.after[i];
  const opts = STEPS[i][2];
  const diff = a.error === b.error ? compareStates(a.state, b.state) : `error: ${a.error ?? '-'} vs ${b.error ?? '-'}`;
  const same = diff === '';
  const shotSame = !pixelDiffs.has(i);
  const px = pixelDiffs.get(i);
  if (!same) {
    if (opts?.diverges) diverged++;
    else stateFails++;
  }
  if (!shotSame) {
    shotDiffs++;
    if (args.shots) {
      mkdirSync(resolve(args.shots), { recursive: true });
      writeFileSync(join(resolve(args.shots), `${String(i).padStart(2, '0')}-before.png`), a.shot);
      writeFileSync(join(resolve(args.shots), `${String(i).padStart(2, '0')}-after.png`), b.shot);
    }
  }
  const st = b.state as { live: number; selected: number; shapeCount: number; glyphs: number };
  const tag = same ? 'ok  ' : opts?.diverges ? 'DIFF' : 'FAIL';
  process.stdout.write(
    `${tag} ${shotSame ? '    ' : 'SHOT'} ${a.step.padEnd(44)} live ${st.live}, selected ${st.selected}, shapes ${st.shapeCount}, glyphs ${st.glyphs}` +
      `${px ? `  [screenshot: ${px.pixels} px differ, max delta ${px.maxDelta}/255]` : ''}${b.error ? `  (${b.error})` : ''}` +
      `${same ? '' : `\n       ${diff}${opts?.diverges ? `  (expected: ${opts.diverges})` : ''}`}\n`,
  );
  rows.push({ step: a.step, same, diverges: opts?.diverges ?? null, diff, shotSame, shotDiff: px ?? null, errorBefore: a.error ?? null, errorAfter: b.error ?? null });
}
if (args.out) writeFileSync(resolve(args.out), JSON.stringify({ date: new Date().toISOString(), before: trees.before.label, after: trees.after.label, rows }, null, 2) + '\n');
const worst = [...pixelDiffs.values()].reduce((m, d) => ({ pixels: Math.max(m.pixels, d.pixels), maxDelta: Math.max(m.maxDelta, d.maxDelta) }), { pixels: 0, maxDelta: 0 });
process.stdout.write(
  `${stateFails ? 'FAILED' : 'passed'}: ${STEPS.length - stateFails - diverged}/${STEPS.length} states equal, ${diverged} expected divergences; ${STEPS.length - shotDiffs}/${STEPS.length} screenshots identical` +
    `${shotDiffs ? ` (others: <= ${worst.pixels} px differ, max channel delta ${worst.maxDelta}/255)` : ''}\n`,
);
if (stateFails) process.exitCode = 1;

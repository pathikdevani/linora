import './dom-stub.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDoc, decodeSnapshot, generateShapes, keyBetween } from '@linorahq/doc';
import { NodeKind, OpKind, Prop, ROOT_ID, TextAlign, TextSizing, makeNodeId, type DocCore, type Op, type PropValue } from '@linorahq/shared';
import { FakeGpu } from './fake-gpu.ts';
import { Emitter } from '../src/derive.ts';
import { RenderScene } from '../src/scene.ts';
import { DocSync } from '../src/sync.ts';
import { RectQuery, hitTest, queryRect } from '../src/query.ts';
import { CHUNK, F_HIDDEN, F_SELECTED, STRIDE, T_GLYPH, T_LINE, T_RECT } from '../src/prims.ts';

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

function step(r: Rig) {
  const cs = r.doc.drainChanges();
  r.sync.apply(cs);
  r.sync.processDirty();
}

/** Visible instances in GPU order as comparable tuples (holes skipped). */
function visible(r: Rig): string[] {
  const f = new Float32Array(r.gpu.inst.buffer);
  const u = new Uint32Array(r.gpu.inst.buffer);
  const out: string[] = [];
  for (let p = 0; p < r.sc.primCount; p++) {
    const fl = r.gpu.flags[p * 4];
    if (fl & F_HIDDEN) continue;
    const o = p * STRIDE;
    const g = (v: number) => Math.round(v * 1000) / 1000;
    out.push([g(f[o]), g(f[o + 1]), g(f[o + 2]), g(f[o + 3]), g(f[o + 4]), g(f[o + 5]), g(f[o + 6]), u[o + 7], u[o + 8], u[o + 9], fl, r.gpu.flags[p * 4 + 1]].join(','));
  }
  return out;
}

let counter = 1;
const nid = () => makeNodeId(1, counter++);
function create(doc: DocCore, kind: number, parent: number, props: PropValue[], after: number | null = null): number {
  const id = nid();
  const kids = doc.children(parent);
  const before = after ?? (kids.length ? kids[kids.length - 1] : null);
  const idx = before === null ? -1 : kids.indexOf(before);
  const next = idx >= 0 && idx + 1 < kids.length ? kids[idx + 1] : null;
  const key = doc.keyBetween(parent, before, next);
  const op: Op = { k: OpKind.CREATE, id, kind: kind as never, parent, key, props };
  const res = doc.apply([op], { origin: 'local', client: 1 });
  assert.equal(res.rejected.length, 0, JSON.stringify(res.rejected));
  return id;
}
const P = (p: number, v: number | string | boolean | Float32Array): PropValue => ({ p, v });

test('instances per kind: shapes, lines, frames with rotated children, text glyphs, path segments', () => {
  counter = 1;
  const doc = createDoc('t');
  const rect = create(doc, NodeKind.RECT, ROOT_ID, [P(Prop.X, 10), P(Prop.Y, 20), P(Prop.W, 100), P(Prop.H, 50), P(Prop.FILL, 0xff0000ff), P(Prop.CORNER_RADIUS, 4)]);
  create(doc, NodeKind.LINE, ROOT_ID, [P(Prop.X, 0), P(Prop.Y, 100), P(Prop.W, 80), P(Prop.ROTATION, Math.PI / 2), P(Prop.STROKE, 0xff000000), P(Prop.STROKE_WIDTH, 2)]);
  const frame = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, 200), P(Prop.Y, 200), P(Prop.W, 100), P(Prop.H, 100), P(Prop.ROTATION, Math.PI / 2), P(Prop.FILL, 0xffffffff)]);
  create(doc, NodeKind.RECT, frame, [P(Prop.X, 0), P(Prop.Y, 0), P(Prop.W, 10), P(Prop.H, 20), P(Prop.FILL, 0xff00ff00)]);
  create(doc, NodeKind.TEXT, ROOT_ID, [P(Prop.X, 0), P(Prop.Y, 300), P(Prop.W, 1000), P(Prop.H, 22), P(Prop.TEXT, 'Hi A'), P(Prop.FILL, 0xff111111)]);
  create(doc, NodeKind.PATH, ROOT_ID, [P(Prop.X, 50), P(Prop.Y, 50), P(Prop.W, 10), P(Prop.H, 10), P(Prop.POINTS, new Float32Array([0, 0, 10, 0, 10, 10])), P(Prop.STROKE, 0xff0000ff), P(Prop.STROKE_WIDTH, 1)]);
  const r = rig(doc);
  // rect 1 + line 1 + frame 1 + child 1 + text 3 glyphs ("Hi A" minus the space) + path 2 segments
  assert.equal(r.sc.primCount, 9);
  const f = new Float32Array(r.gpu.inst.buffer);
  const u = new Uint32Array(r.gpu.inst.buffer);
  const at = (p: number, k: number) => f[p * STRIDE + k];
  // rect: center (60, 45), 100x50, radius 4
  assert.deepEqual([at(0, 0), at(0, 1), at(0, 2), at(0, 3), at(0, 6)], [60, 45, 100, 50, 4]);
  assert.equal(u[9] & 255, T_RECT);
  // line rotated 90 deg about its center (40, 100)
  assert.ok(Math.abs(at(1, 0) - 40) < 1e-4 && Math.abs(at(1, 1) - 100) < 1e-4 && at(1, 2) === 80);
  assert.equal(u[STRIDE + 9] & 255, T_LINE);
  // frame center (250, 250); child top-left (0,0) of a frame rotated 90 deg about (250,250):
  // local child center (5, 10) -> rotate about frame center: frame top-left maps to (300, 200)
  assert.ok(Math.abs(at(2, 0) - 250) < 1e-4 && Math.abs(at(2, 1) - 250) < 1e-4);
  assert.ok(Math.abs(at(3, 0) - 290) < 1e-3 && Math.abs(at(3, 1) - 205) < 1e-3, `${at(3, 0)},${at(3, 1)}`);
  assert.ok(Math.abs(at(3, 4) - Math.PI / 2) < 1e-6);
  // text: three glyphs on one line, advancing left to right
  for (const p of [4, 5, 6]) assert.equal(u[p * STRIDE + 9] & 255, T_GLYPH);
  assert.ok(at(5, 0) > at(4, 0) && at(6, 0) > at(5, 0));
  // path: two segments, the second vertical
  assert.ok(Math.abs(at(7, 0) - 55) < 1e-4 && Math.abs(at(7, 1) - 50) < 1e-4 && at(7, 2) === 10);
  assert.ok(Math.abs(at(8, 4) - Math.PI / 2) < 1e-6);
  // content bounds and chunk counts
  assert.equal(r.sc.cLive[0], 9);
  assert.ok(r.sc.contentBounds()!.maxX >= 300);
  void rect;
});

test('text wraps and aligns with the shared metrics', () => {
  counter = 1;
  const doc = createDoc('t');
  create(doc, NodeKind.TEXT, ROOT_ID, [P(Prop.W, 60), P(Prop.TEXT, 'one two three'), P(Prop.TEXT_SIZING, TextSizing.AUTO_HEIGHT), P(Prop.TEXT_ALIGN, TextAlign.CENTER), P(Prop.FONT_SIZE, 16)]);
  const r = rig(doc);
  assert.equal(r.sc.primCount, 11);
  const f = new Float32Array(r.gpu.inst.buffer);
  const ys = new Set<number>();
  for (let p = 0; p < 11; p++) ys.add(Math.round(f[p * STRIDE + 1]));
  assert.ok(ys.size >= 2, 'wrapped onto several lines');
});

test('incremental sync equals a fresh rebuild after random edits', () => {
  counter = 1;
  const doc = createDoc('t');
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
  const frames: number[] = [];
  for (let i = 0; i < 40; i++) {
    const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, i * 120), P(Prop.Y, 0), P(Prop.W, 100), P(Prop.H, 400), P(Prop.FILL, 0xffeeeeee)]);
    frames.push(fr);
    for (let k = 0; k < 30; k++) {
      if (k % 3 === 0) create(doc, NodeKind.TEXT, fr, [P(Prop.X, 4), P(Prop.Y, k * 12), P(Prop.W, 90), P(Prop.TEXT, words[(i + k) % 6] + ' ' + words[k % 6]), P(Prop.TEXT_SIZING, TextSizing.AUTO_HEIGHT)]);
      else create(doc, k % 3 === 1 ? NodeKind.RECT : NodeKind.ELLIPSE, fr, [P(Prop.X, (k * 7) % 90), P(Prop.Y, k * 12), P(Prop.W, 8), P(Prop.H, 8), P(Prop.FILL, 0xff000000 + k)]);
    }
  }
  const r = rig(doc);
  assert.deepEqual(visible(r), visible(rig(doc)));
  for (let round = 0; round < 60; round++) {
    const all: number[] = [];
    doc.forEachPreorder(ROOT_ID, (h) => {
      if (h !== 0) all.push(doc.idOf(h));
    });
    const pick = () => all[Math.floor(rnd() * all.length)];
    const ops: Op[] = [];
    const kind = Math.floor(rnd() * 8);
    const target = pick();
    if (kind === 0 && doc.has(target)) ops.push({ k: OpKind.DELETE, ids: [target] });
    else if (kind === 1) {
      const parent = frames[Math.floor(rnd() * frames.length)];
      if (doc.has(parent)) {
        const kids = doc.children(parent);
        const after = kids.length && rnd() < 0.7 ? kids[Math.floor(rnd() * kids.length)] : null;
        create(doc, NodeKind.RECT, parent, [P(Prop.X, rnd() * 90), P(Prop.Y, rnd() * 300), P(Prop.W, 5), P(Prop.H, 5), P(Prop.FILL, 0xff336699)], after);
      }
    } else if (kind === 2 && doc.kindOf(target) === NodeKind.TEXT) ops.push({ k: OpKind.SET, id: target, props: [P(Prop.TEXT, rnd() < 0.5 ? 'x' : 'a much longer replacement text here')] });
    else if (kind === 3) ops.push({ k: OpKind.SET, id: target, props: [P(Prop.X, rnd() * 50), P(Prop.Y, rnd() * 50)] });
    else if (kind === 4) ops.push({ k: OpKind.SET, id: target, props: [P(Prop.VISIBLE, rnd() < 0.5)] });
    else if (kind === 5) {
      // move a node into another frame (or to the root) at a random place
      const parent = rnd() < 0.3 ? ROOT_ID : frames[Math.floor(rnd() * frames.length)];
      if (doc.has(parent) && doc.has(target) && doc.kindOf(target) !== NodeKind.FRAME) {
        const kids = doc.children(parent);
        const before = kids.length ? kids[Math.floor(rnd() * kids.length)] : null;
        const idx = before === null ? -1 : kids.indexOf(before);
        const next = idx >= 0 && idx + 1 < kids.length ? kids[idx + 1] : null;
        ops.push({ k: OpKind.SET, id: target, props: [{ p: Prop.PARENT_INDEX, v: { parent, key: doc.keyBetween(parent, before, next) } }] });
      }
    } else if (kind === 6) {
      // selection change
      const hs: number[] = [];
      for (let i = 0; i < 5; i++) {
        const h = doc.handleOf(pick());
        if (h > 0) hs.push(h);
      }
      for (const h of r.sc.selection) r.sc.setSelBit(h, false), r.sync.markFlags(h);
      for (const h of hs) r.sc.setSelBit(h, true), r.sync.markFlags(h);
      r.sc.selection = Int32Array.from(hs);
      r.sc.selCount = hs.length;
    } else ops.push({ k: OpKind.SET, id: target, props: [P(Prop.ROTATION, rnd())] });
    if (ops.length) doc.apply(ops, { origin: 'local', client: 1 });
    step(r);
    const fresh = rig(doc);
    // carry the selection to the fresh rig for flag comparison
    for (const h of r.sc.selection) fresh.sc.setSelBit(h, true);
    fresh.sc.selection = r.sc.selection;
    fresh.sync.markAll(1);
    fresh.sync.processDirty();
    assert.deepEqual(visible(r), visible(fresh), `round ${round} op ${kind}`);
  }
  assert.ok(r.sync.stats.layouts > 1 && r.sync.stats.rederived > 0);
});

test('selection flags propagate to descendants of a selected frame', () => {
  counter = 1;
  const doc = createDoc('t');
  const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.W, 100), P(Prop.H, 100)]);
  create(doc, NodeKind.RECT, fr, [P(Prop.W, 10), P(Prop.H, 10)]);
  create(doc, NodeKind.RECT, ROOT_ID, [P(Prop.W, 10), P(Prop.H, 10)]);
  const r = rig(doc);
  const h = doc.handleOf(fr);
  r.sc.setSelBit(h, true);
  r.sync.markFlags(h);
  r.sync.processDirty();
  assert.equal(r.gpu.flags[0] & F_SELECTED, F_SELECTED);
  assert.equal(r.gpu.flags[4] & F_SELECTED, F_SELECTED);
  assert.equal(r.gpu.flags[8] & F_SELECTED, 0);
  assert.equal(r.sc.cSel[0], 2);
});

test('select() re-flags only the chunks of nodes that join or leave the selection', () => {
  const doc = createDoc('t');
  const n = 20 * CHUNK;
  const g = generateShapes(n, { client: 1, mix: 'rect' });
  assert.equal(doc.apply(g.blocks.map((block) => ({ k: OpKind.CREATE_BULK, block })), { origin: 'local', client: 1 }).rejected.length, 0);
  const r = rig(doc);
  const all: number[] = [];
  for (let h = doc.firstChild(0); h >= 0; h = doc.cols.nextSibling[h]) all.push(h);
  const selected = () => {
    let k = 0;
    for (let p = 0; p < r.sc.primCount; p++) if (r.gpu.flags[p * 4] & F_SELECTED) k++;
    return k;
  };
  const flagged = (handles: number[]) => {
    const before = r.sync.stats.flagChunks;
    r.sync.select(handles);
    r.sync.processDirty();
    return r.sync.stats.flagChunks - before;
  };
  // a marquee growing over everything, then shrinking by a few nodes at the end
  assert.equal(flagged(all), 20);
  assert.equal(selected(), n);
  assert.equal(flagged(all.slice(0, n - 10)), 1, 'only the last chunk changed');
  assert.equal(selected(), n - 10);
  assert.equal(r.sc.selection.length, n - 10);
  // duplicates, the root and dead handles are ignored; an unchanged selection re-flags nothing
  assert.equal(flagged([...all.slice(0, n - 10), all[0], 0, -1, 1e9]), 0);
  assert.equal(r.sc.selection.length, n - 10);
  // the swapped-out bitset was cleared: nothing outside the new set reads as selected
  assert.equal(flagged([all[5]]), 20);
  assert.equal(selected(), 1);
  assert.deepEqual(Array.from(r.sc.selection), [all[5]]);
  for (const h of [all[0], all[n - 1], all[n - 11]]) assert.equal(r.sc.isSelected(h), false);
  assert.equal(flagged([]), 1);
  assert.equal(selected(), 0);
});

test('RectQuery (marquee): every update finds what queryRect finds, re-deriving only chunks the rect change reached', () => {
  counter = 1;
  const doc = createDoc('t');
  const g = generateShapes(120 * CHUNK, { client: 2, mix: 'mixed' });
  assert.equal(doc.apply(g.blocks.map((block) => ({ k: OpKind.CREATE_BULK, block })), { origin: 'local', client: 2 }).rejected.length, 0);
  const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, -500), P(Prop.Y, -500), P(Prop.W, 200), P(Prop.H, 200)]);
  create(doc, NodeKind.RECT, fr, [P(Prop.W, 10), P(Prop.H, 10)]);
  const r = rig(doc);
  const q = new RectQuery(r.sc, r.em);
  const b = r.sc.contentBounds()!;
  const W = b.maxX - b.minX;
  const H = b.maxY - b.minY;
  const uniq = (a: Int32Array) => [...new Set(a)].sort((x, y) => x - y);
  const check = (x0: number, y0: number, x1: number, y1: number) => {
    const got = q.update(x0, y0, x1, y1);
    assert.deepEqual(uniq(got), uniq(queryRect(r.sc, r.em, x0, y0, x1, y1)), `rect ${[x0, y0, x1, y1].map(Math.round)}`);
    return q.derived;
  };
  // a drag from the top-left corner growing to everything, in small steps: each step re-derives a band
  const steps = 40;
  let most = 0;
  for (let i = 1; i <= steps; i++) {
    const d = check(b.minX - 1, b.minY - 1, b.minX + (W * i) / steps, b.minY + (H * i) / steps);
    if (i > 1) most = Math.max(most, d);
  }
  assert.ok(most < r.sc.chunkCount / 3, `${most} of ${r.sc.chunkCount} chunks re-derived in one step`);
  assert.equal(check(b.minX - 1, b.minY - 1, b.maxX, b.maxY), 0, 'an unchanged rect re-derives nothing');
  assert.ok(q.frames > 0);
  assert.deepEqual([...new Set(q.frameHandles())], [doc.handleOf(fr)]);
  assert.equal((check(b.minX + W / 2, b.minY + H / 2, b.maxX, b.maxY), q.frames), 0, 'no frame in this part');
  // random jumps, shrinking and growing
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const randomRect = () => {
    const xa = b.minX + rnd() * W;
    const ya = b.minY + rnd() * H;
    return [xa, ya, xa + rnd() * W * 0.6, ya + rnd() * H * 0.6] as const;
  };
  for (let i = 0; i < 30; i++) check(...randomRect());
  // doc changes between moves: deletes, hidden, locked, moved and new layers; chunks left waiting for
  // re-derivation (no processDirty) are derived from the doc by both queries
  const kids = doc.children(ROOT_ID);
  for (let round = 0; round < 6; round++) {
    const ops: Op[] = [];
    for (let i = 0; i < 40; i++) {
      const id = kids[Math.floor(rnd() * kids.length)];
      if (doc.handleOf(id) < 0 || id === fr) continue;
      const what = Math.floor(rnd() * 4);
      if (what === 0) ops.push({ k: OpKind.DELETE, ids: [id] });
      else if (what === 1) ops.push({ k: OpKind.SET, id, props: [P(Prop.VISIBLE, false)] });
      else if (what === 2) ops.push({ k: OpKind.SET, id, props: [P(Prop.LOCKED, true)] });
      else ops.push({ k: OpKind.SET, id, props: [P(Prop.X, b.minX + rnd() * W), P(Prop.Y, b.minY + rnd() * H)] });
    }
    doc.apply(ops, { origin: 'local', client: 2 });
    for (let i = 0; i < 5; i++) create(doc, NodeKind.RECT, ROOT_ID, [P(Prop.X, b.minX + rnd() * W), P(Prop.Y, b.minY + rnd() * H), P(Prop.W, 30), P(Prop.H, 30)]);
    r.sync.apply(doc.drainChanges());
    if (round % 2) r.sync.processDirty();
    const rect = randomRect();
    check(...rect);
    assert.equal(check(...rect), 0);
    check(rect[0], rect[1], rect[2] + W / 50, rect[3] + H / 50);
  }
});

test('large scene across stage boundaries: deletes of multi-chunk text, moves, inserts match a rebuild', () => {
  counter = 1;
  const doc = createDoc('t');
  const long = 'lorem ipsum dolor sit amet '.repeat(120); // ~2,600 glyphs: spans several chunks
  const frames: number[] = [];
  const texts: number[] = [];
  for (let i = 0; i < 30; i++) {
    const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, i * 1000), P(Prop.W, 900), P(Prop.H, 900), P(Prop.FILL, 0xffffffff)]);
    frames.push(fr);
    texts.push(create(doc, NodeKind.TEXT, fr, [P(Prop.W, 800), P(Prop.TEXT, long), P(Prop.TEXT_SIZING, TextSizing.AUTO_HEIGHT)]));
    for (let k = 0; k < 600; k++) create(doc, NodeKind.RECT, fr, [P(Prop.X, (k % 30) * 30), P(Prop.Y, Math.floor(k / 30) * 30), P(Prop.W, 20), P(Prop.H, 20), P(Prop.FILL, 0xff000000 | k)]);
  }
  const r = rig(doc);
  assert.ok(r.sc.chunkCount > 64, `chunks ${r.sc.chunkCount}`);
  const check = (label: string) => {
    step(r);
    assert.deepEqual(visible(r), visible(rig(doc)), label);
  };
  doc.apply([{ k: OpKind.DELETE, ids: [texts[3]] }], { origin: 'local', client: 1 });
  check('delete long text');
  doc.apply([{ k: OpKind.DELETE, ids: [frames[10], frames[11]] }], { origin: 'local', client: 1 });
  check('delete two frames');
  doc.apply([{ k: OpKind.SET, id: texts[5], props: [P(Prop.TEXT, 'short now')] }], { origin: 'local', client: 1 });
  check('shrink text (slack)');
  doc.apply([{ k: OpKind.SET, id: texts[5], props: [P(Prop.TEXT, long + long)] }], { origin: 'local', client: 1 });
  check('grow text past its slot (layout)');
  doc.apply([{ k: OpKind.SET, id: frames[20], props: [{ p: Prop.PARENT_INDEX, v: { parent: ROOT_ID, key: doc.keyBetween(ROOT_ID, null, frames[0]) } }] }], { origin: 'local', client: 1 });
  check('move a frame to the back');
  doc.apply([{ k: OpKind.SET, id: frames[1], props: [P(Prop.X, 5000), P(Prop.ROTATION, 0.3)] }], { origin: 'local', client: 1 });
  check('move and rotate a frame (subtree re-derive)');
  doc.apply([{ k: OpKind.SET, id: frames[2], props: [P(Prop.VISIBLE, false)] }], { origin: 'local', client: 1 });
  check('hide a frame');
  create(doc, NodeKind.RECT, ROOT_ID, [P(Prop.W, 50), P(Prop.H, 50), P(Prop.FILL, 0xff00ffff)]);
  check('append on top');
  assert.ok(r.sync.stats.rederived > 0);
});

test('bulk creates through apply() are linear (no per-node walk to the end)', () => {
  counter = 1;
  const doc = createDoc('t');
  const r = rig(doc); // empty doc laid out first, like an editor that mounted before generation
  const t0 = performance.now();
  for (let i = 0; i < 2000; i++) {
    const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, i * 120), P(Prop.W, 100), P(Prop.H, 100)]);
    for (let k = 0; k < 20; k++) create(doc, NodeKind.RECT, fr, [P(Prop.X, k * 4), P(Prop.W, 3), P(Prop.H, 3), P(Prop.FILL, 0xff000000)]);
  }
  const tCreate = performance.now() - t0;
  const t1 = performance.now();
  step(r);
  const tSync = performance.now() - t1;
  assert.equal(r.sc.primCount, 2000 * 21);
  assert.deepEqual(visible(r), visible(rig(doc)));
  assert.ok(tSync < Math.max(200, tCreate), `sync ${tSync.toFixed(0)} ms for 42K created nodes`);
});

test('deferred derivation (ADR 0503): widened bounds contain the new content; visible chunks are current; flush equals a rebuild', () => {
  counter = 1;
  const doc = createDoc('t');
  let seed = 99;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 4294967296;
  };
  const frames: number[] = [];
  const leaves: number[] = [];
  for (let i = 0; i < 60; i++) {
    const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, (i % 10) * 1200), P(Prop.Y, Math.floor(i / 10) * 1200), P(Prop.W, 1000), P(Prop.H, 1000), P(Prop.FILL, 0xffeeeeee)]);
    frames.push(fr);
    for (let k = 0; k < 40; k++) {
      if (k % 4 === 0) leaves.push(create(doc, NodeKind.TEXT, fr, [P(Prop.X, 10), P(Prop.Y, k * 24), P(Prop.W, 300), P(Prop.TEXT, 'lorem ipsum dolor sit amet '.repeat(1 + (k % 5))), P(Prop.TEXT_SIZING, TextSizing.AUTO_HEIGHT)]));
      else if (k % 4 === 1) leaves.push(create(doc, NodeKind.LINE, fr, [P(Prop.X, 400), P(Prop.Y, k * 24), P(Prop.W, 80), P(Prop.STROKE, 0xff000000), P(Prop.STROKE_WIDTH, 2)]));
      else leaves.push(create(doc, NodeKind.RECT, fr, [P(Prop.X, (k * 37) % 900), P(Prop.Y, k * 24), P(Prop.W, 20), P(Prop.H, 20), P(Prop.FILL, 0xff000000 | k)]));
    }
  }
  const r = rig(doc);
  // a view on the first frame only: everything else is off screen
  const view = { x0: -10, y0: -10, x1: 600, y1: 600, moving: false, remote: false };
  const box = new Float64Array(4);
  for (let round = 0; round < 40; round++) {
    const ops: Op[] = [];
    for (let i = 0; i < 30; i++) {
      const id = rnd() < 0.1 ? frames[Math.floor(rnd() * frames.length)] : leaves[Math.floor(rnd() * leaves.length)];
      if (!doc.has(id)) continue;
      const kind = Math.floor(rnd() * 6);
      // geometry jumps far (also into and out of the view), style, visibility, text, stroke width
      if (kind === 0) ops.push({ k: OpKind.SET, id, props: [P(Prop.X, rnd() * 12000 - 1000), P(Prop.Y, rnd() * 7000 - 1000)] });
      else if (kind === 1) ops.push({ k: OpKind.SET, id, props: [P(Prop.X, rnd() * 400), P(Prop.Y, rnd() * 400)] });
      else if (kind === 2) ops.push({ k: OpKind.SET, id, props: [P(Prop.VISIBLE, rnd() < 0.7)] });
      else if (kind === 3 && doc.kindOf(id) === NodeKind.TEXT) ops.push({ k: OpKind.SET, id, props: [P(Prop.TEXT, 'short')] });
      else if (kind === 4 && doc.kindOf(id) === NodeKind.LINE) ops.push({ k: OpKind.SET, id, props: [P(Prop.STROKE_WIDTH, 1 + rnd() * 40)] });
      else ops.push({ k: OpKind.SET, id, props: [P(Prop.ROTATION, rnd() * 3)] });
    }
    if (round % 7 === 3) ops.push({ k: OpKind.DELETE, ids: [leaves[round]] });
    doc.apply(ops, { origin: 'local', client: 1 });
    r.sync.apply(doc.drainChanges());
    r.sync.processDirty(view, Infinity, false);
    assert.equal(r.sync.widenPending, 0);
    // every visible chunk is current; every deferred chunk's widened bounds contain its new content
    for (let c = 0; c < r.sc.chunkCount; c++) {
      if (!r.sync.isStale(c)) continue;
      const overlaps = r.sc.cMaxX[c] >= view.x0 && r.sc.cMinX[c] <= view.x1 && r.sc.cMaxY[c] >= view.y0 && r.sc.cMinY[c] <= view.y1;
      assert.ok(!overlaps, `round ${round}: visible chunk ${c} left stale`);
    }
    const wide = [r.sc.cMinX.slice(), r.sc.cMinY.slice(), r.sc.cMaxX.slice(), r.sc.cMaxY.slice()];
    const stale: number[] = [];
    for (let c = 0; c < r.sc.chunkCount; c++) if (r.sync.isStale(c)) stale.push(c);
    // a hit test on a deferred chunk sees the doc as it is now
    const target = leaves.find((id) => doc.has(id) && doc.kindOf(id) === NodeKind.RECT && doc.get(id, Prop.VISIBLE) === true && r.sync.isStale(r.sc.primStart[doc.handleOf(id)] >> 10));
    if (target !== undefined && r.em.nodeBounds(r.sc, doc.handleOf(target), false, box)) {
      // the rect's new centre hits it (or a node above it), though its chunk was not derived
      const hit = hitTest(r.sc, r.em, (box[0] + box[2]) / 2, (box[1] + box[3]) / 2, 0);
      assert.ok(hit >= 0, `round ${round}: deferred rect not hit`);
    }
    r.sync.processDirty(); // flush
    for (const c of stale) {
      if (!r.sc.cLive[c]) continue;
      const eps = 1e-3;
      assert.ok(r.sc.cMinX[c] >= wide[0][c] - eps && r.sc.cMinY[c] >= wide[1][c] - eps && r.sc.cMaxX[c] <= wide[2][c] + eps && r.sc.cMaxY[c] <= wide[3][c] + eps, `round ${round}: chunk ${c} grew past its widened bounds`);
    }
    assert.deepEqual(visible(r), visible(rig(doc)), `round ${round}`);
  }
  assert.ok(r.sync.stats.widened > 0);
});

test('chunk insertion (ADR 0504): mid-order creates, moves, z-order, text growth and deletes match a rebuild', () => {
  counter = 1;
  const doc = createDoc('t');
  let seed = 4242;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 4294967296;
  };
  const frames: number[] = [];
  const texts: number[] = [];
  for (let i = 0; i < 50; i++) {
    const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, i * 1000), P(Prop.W, 900), P(Prop.H, 900), P(Prop.FILL, 0xffffffff)]);
    frames.push(fr);
    texts.push(create(doc, NodeKind.TEXT, fr, [P(Prop.W, 800), P(Prop.TEXT, 'ab cd '.repeat(150)), P(Prop.TEXT_SIZING, TextSizing.AUTO_HEIGHT)]));
    if (i % 5 === 0) create(doc, NodeKind.GROUP, fr, []); // empty group: no instances, sits at an insertion point
    for (let k = 0; k < 1000; k++) create(doc, NodeKind.RECT, fr, [P(Prop.X, (k % 30) * 30), P(Prop.Y, Math.floor(k / 30) * 30), P(Prop.W, 20), P(Prop.H, 20), P(Prop.FILL, 0xff000000 | k)]);
  }
  const r = rig(doc);
  assert.ok(r.sc.chunkCount > 70, `chunks ${r.sc.chunkCount}`);
  const insertsBefore = r.sync.stats.inserts;
  const layoutsBefore = r.sync.stats.longLayouts;
  const longByKind = [0, 0, 0, 0, 0, 0];
  const view = { x0: 0, y0: 0, x1: 3000, y1: 1000, moving: false, remote: false };
  for (let round = 0; round < 60; round++) {
    const kind = round % 6;
    const fr = frames[Math.floor(rnd() * frames.length)];
    if (!doc.has(fr)) continue;
    if (kind === 0) {
      // draw into a frame (mid-order create), sometimes before an existing child
      const kids = doc.children(fr);
      create(doc, NodeKind.RECT, fr, [P(Prop.X, rnd() * 800), P(Prop.Y, rnd() * 800), P(Prop.W, 30), P(Prop.H, 30), P(Prop.FILL, 0xff3366ff)], kids.length && rnd() < 0.5 ? kids[Math.floor(rnd() * kids.length)] : null);
    } else if (kind === 1) {
      // type into a text: grows past its slot now and then
      const t = texts[Math.floor(rnd() * texts.length)];
      if (doc.has(t)) doc.apply([{ k: OpKind.SET, id: t, props: [P(Prop.TEXT, String(doc.get(t, Prop.TEXT)) + 'xyz'.repeat(1 + Math.floor(rnd() * 200)))] }], { origin: 'local', client: 1 });
    } else if (kind === 2) {
      // z-order: a frame to the back or the front
      const back = rnd() < 0.5;
      const kids = doc.children(ROOT_ID);
      const key = back ? doc.keyBetween(ROOT_ID, null, kids[0]) : doc.keyBetween(ROOT_ID, kids[kids.length - 1], null);
      doc.apply([{ k: OpKind.SET, id: fr, props: [{ p: Prop.PARENT_INDEX, v: { parent: ROOT_ID, key } }] }], { origin: 'local', client: 1 });
    } else if (kind === 3) {
      // move a child into another frame
      const kids = doc.children(fr);
      const other = frames[Math.floor(rnd() * frames.length)];
      if (kids.length && doc.has(other) && other !== fr) {
        const okids = doc.children(other);
        doc.apply([{ k: OpKind.SET, id: kids[Math.floor(rnd() * kids.length)], props: [{ p: Prop.PARENT_INDEX, v: { parent: other, key: doc.keyBetween(other, null, okids[0] ?? null) } }] }], { origin: 'local', client: 1 });
      }
    } else if (kind === 4) {
      // several creates in one apply: a few places, many places (> MAX_INSERTIONS: tail layout), or a
      // run of siblings in one frame (one insertion)
      const n = rnd() < 0.5 ? 3 : 12;
      const one = rnd() < 0.4 ? fr : -1;
      const ops: Op[] = [];
      let prevKey: string | null = null;
      for (let i = 0; i < n; i++) {
        const parent = one >= 0 ? one : frames[Math.floor(rnd() * frames.length)];
        if (!doc.has(parent)) continue;
        const kids = doc.children(parent);
        // a run before the first child: keys ascending between the previous new one and that child
        const key: string = one >= 0 ? keyBetween(prevKey, kids.length ? doc.keyOf(kids[0]) : null) : doc.keyBetween(parent, null, kids[0] ?? null);
        prevKey = key;
        ops.push({ k: OpKind.CREATE, id: nid(), kind: NodeKind.ELLIPSE, parent, key, props: [P(Prop.W, 10), P(Prop.H, 10), P(Prop.FILL, 0xff00aa00)] });
      }
      const res = doc.apply(ops, { origin: 'local', client: 1 });
      assert.equal(res.rejected.length, 0);
    } else {
      const kids = doc.children(fr);
      if (kids.length > 3) doc.apply([{ k: OpKind.DELETE, ids: [kids[1], kids[2]] }], { origin: 'local', client: 1 });
    }
    const ll = r.sync.stats.longLayouts;
    r.sync.apply(doc.drainChanges());
    r.sync.processDirty(view, Infinity, false); // deferred like a frame
    r.sync.processDirty(); // then everything (idle)
    longByKind[kind] += r.sync.stats.longLayouts - ll;
    assert.deepEqual(visible(r), visible(rig(doc)), `round ${round} kind ${kind}`);
  }
  assert.ok(r.sync.stats.inserts - insertsBefore > 5, `inserts ${r.sync.stats.inserts - insertsBefore}`);
  // only pastes into more than MAX_INSERTIONS places take a long tail layout
  assert.deepEqual([longByKind[0], longByKind[1], longByKind[2], longByKind[3], longByKind[5]], [0, 0, 0, 0, 0], `long layouts by kind ${longByKind}`);
  void layoutsBefore;
});

test('typing into a text near the start of a big doc opens chunks once, then fits its slack', () => {
  counter = 1;
  const doc = createDoc('t');
  const first = create(doc, NodeKind.TEXT, ROOT_ID, [P(Prop.W, 400), P(Prop.TEXT, 'hello'), P(Prop.TEXT_SIZING, TextSizing.AUTO_HEIGHT)]);
  for (let i = 0; i < 200; i++) {
    const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, i * 120), P(Prop.W, 100), P(Prop.H, 100)]);
    for (let k = 0; k < 500; k++) create(doc, NodeKind.RECT, fr, [P(Prop.X, k % 100), P(Prop.W, 3), P(Prop.H, 3), P(Prop.FILL, 0xff000000)]);
  }
  const r = rig(doc);
  const layouts = r.sync.stats.layouts;
  let text = 'hello';
  let worst = 0;
  for (let i = 0; i < 300; i++) {
    text += 'abcdefghij'[i % 10];
    doc.apply([{ k: OpKind.SET, id: first, props: [P(Prop.TEXT, text)] }], { origin: 'local', client: 1 });
    const t0 = performance.now();
    step(r);
    worst = Math.max(worst, performance.now() - t0);
  }
  assert.equal(r.sync.stats.layouts, layouts, 'no tail layout while typing');
  assert.ok(r.sync.stats.inserts >= 1 && r.sync.stats.inserts <= 2, `inserts ${r.sync.stats.inserts}`);
  assert.ok(worst < 50, `worst keystroke ${worst.toFixed(1)} ms`);
  assert.deepEqual(visible(r), visible(rig(doc)));
});

/** visible() lists equal up to f32 rounding of positions (a GPU bake adds in f32). */
function assertClose(a: string[], b: string[], label: string) {
  assert.equal(a.length, b.length, `${label}: count`);
  for (let i = 0; i < a.length; i++) {
    const x = a[i].split(',').map(Number);
    const y = b[i].split(',').map(Number);
    for (let k = 0; k < x.length; k++) assert.ok(Math.abs(x[k] - y[k]) <= 2e-3 + 1e-6 * Math.abs(y[k]), `${label}: instance ${i} field ${k}: ${a[i]} vs ${b[i]}`);
  }
}

test('TRANSFORM bake (ADR 0505): GPU translation equals a re-derivation; chunk bounds and LOD slots follow', () => {
  counter = 1;
  const doc = createDoc('t');
  const tops: number[] = [];
  // one CREATE_BULK-free batch of shapes (more than BAKE_MIN_INSTANCES even when every other one moves)
  const N = 135_000;
  const ops: Op[] = [];
  let key: string | null = null;
  for (let i = 0; i < N; i++) {
    const id = nid();
    key = keyBetween(key, null);
    tops.push(id);
    ops.push({ k: OpKind.CREATE, id, kind: (i % 3 ? NodeKind.RECT : NodeKind.ELLIPSE) as never, parent: ROOT_ID, key, props: [P(Prop.X, (i % 400) * 12), P(Prop.Y, Math.floor(i / 400) * 12), P(Prop.W, 8), P(Prop.H, 8), P(Prop.FILL, 0xff000000 | i)] });
  }
  assert.equal(doc.apply(ops, { origin: 'local', client: 1 }).rejected.length, 0);
  const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, -2000), P(Prop.W, 1000), P(Prop.H, 1000), P(Prop.FILL, 0xffeeeeee)]);
  for (let k = 0; k < 40; k++) create(doc, NodeKind.TEXT, fr, [P(Prop.Y, k * 20), P(Prop.W, 900), P(Prop.TEXT, 'bake me '.repeat(20)), P(Prop.TEXT_SIZING, TextSizing.AUTO_HEIGHT)]);
  tops.push(fr);
  const r = rig(doc);
  const tf = (ids: number[], dx: number, dy: number) => doc.apply([{ k: OpKind.TRANSFORM, ids: Float64Array.from(ids).sort(), dx, dy } as Op], { origin: 'local', client: 1 });
  const check = (label: string) => {
    const fresh = rig(doc);
    for (const h of r.sc.selection) fresh.sc.setSelBit(h, true);
    fresh.sync.markAll(1);
    fresh.sync.processDirty();
    assertClose(visible(r), visible(fresh), label);
    // every live chunk's bounds hold what a derivation from the doc gives (positions are equal here)
    for (let c = 0; c < r.sc.chunkCount && r.sc.primCount === fresh.sc.primCount; c++) {
      if (!fresh.sc.cLive[c]) continue;
      assert.ok(r.sc.cMinX[c] <= fresh.sc.cMinX[c] + 1e-3 && r.sc.cMaxX[c] >= fresh.sc.cMaxX[c] - 1e-3 && r.sc.cMinY[c] <= fresh.sc.cMinY[c] + 1e-3 && r.sc.cMaxY[c] >= fresh.sc.cMaxY[c] - 1e-3, `${label}: chunk ${c} bounds`);
    }
  };
  // 1. everything: one range, baked
  tf(tops, 37.5, -12.25);
  r.sync.apply(r.doc.drainChanges());
  assert.equal(r.sync.stats.bakes, 1);
  assert.equal(r.sync.pendingWork(), false, 'whole chunks moved: nothing to re-derive');
  check('all');
  // LOD slots moved with their chunks
  const fresh = rig(doc);
  const fi = new Float32Array(fresh.gpu.imp.buffer);
  const ri = new Float32Array(r.gpu.imp.buffer);
  for (let i = 0; i < 80 * 10; i++) if (fresh.gpu.impFlags[i * 4] !== 2) assert.ok(Math.abs(ri[i * 10] - fi[i * 10]) < 2e-3, `impostor ${i}`);
  // 2. a scattered selection (every other shape): too many ranges, baked by the selected flags
  const odd = tops.filter((_, i) => i % 2 === 1 && i < N);
  r.sc.selection = Int32Array.from(odd.map((id) => doc.handleOf(id)));
  for (const h of r.sc.selection) r.sc.setSelBit(h, true);
  r.sc.selCount = r.sc.selection.length;
  r.sync.markAll(1);
  r.sync.processDirty();
  tf(odd, -5, 7);
  r.sync.apply(r.doc.drainChanges());
  assert.equal(r.sync.stats.bakes, 2);
  r.sync.processDirty();
  check('scattered selection');
  for (const h of r.sc.selection) r.sc.setSelBit(h, false);
  r.sc.selection = new Int32Array(0);
  r.sc.selCount = 0;
  r.sync.markAll(1);
  r.sync.processDirty();
  // 3. the same scattered roots without that selection: re-derived instead
  tf(odd, 3, 3);
  r.sync.apply(r.doc.drainChanges());
  assert.equal(r.sync.stats.bakes, 2);
  r.sync.processDirty();
  check('scattered, not selected');
  // 4. a root inside another root's subtree moves twice: re-derived
  const texts = doc.children(fr);
  tf([fr, texts[3], ...tops.slice(0, N - 1000)], 1, 1);
  r.sync.apply(r.doc.drainChanges());
  assert.equal(r.sync.stats.bakes, 2);
  r.sync.processDirty();
  check('nested roots');
  // 5. under a rotated parent the parent-space delta is not the page delta: re-derived
  doc.apply([{ k: OpKind.SET, id: fr, props: [P(Prop.ROTATION, 0.5)] }], { origin: 'local', client: 1 });
  step(r);
  tf(texts, 10, 0);
  r.sync.apply(r.doc.drainChanges());
  r.sync.processDirty();
  check('rotated parent');
  // 6. a transform and a SET of a moved node in one change set
  tf(tops.slice(0, N - 1000), 2, 2);
  doc.apply([{ k: OpKind.SET, id: tops[5], props: [P(Prop.X, 999)] }], { origin: 'local', client: 1 });
  r.sync.apply(r.doc.drainChanges());
  assert.equal(r.sync.stats.bakes, 3);
  r.sync.processDirty();
  check('bake + set');
});

test('reloaded snapshot: instances keep their fills and strokes with more than 16 distinct paints', () => {
  // The reported page: an agent's screen with many alpha fills and stroke styles, then generated
  // shapes. After a reload every shape whose paint index passed the decode's first table capacity
  // was derived transparent (or with another node's stroke), so only outlines of a selection showed.
  counter = 1;
  const src = createDoc('t');
  const ids: number[] = [];
  for (let i = 1; i <= 60; i++) {
    const kind = i % 3 === 0 ? NodeKind.LINE : NodeKind.RECT;
    const fill = kind === NodeKind.LINE ? [] : [P(Prop.FILL, (0xff000000 | (i * 0x040302)) >>> 0)];
    ids.push(create(src, kind, ROOT_ID, [P(Prop.X, i * 20), P(Prop.Y, 0), P(Prop.W, 10), P(Prop.H, 10), ...fill, P(Prop.STROKE, (0xff000000 | (i * 0x020301)) >>> 0), P(Prop.STROKE_WIDTH, 1 + (i % 5))]));
  }
  const doc = decodeSnapshot('t', src.encodeSnapshot());
  const r = rig(doc);
  const f = new Float32Array(r.gpu.inst.buffer);
  const u = new Uint32Array(r.gpu.inst.buffer);
  for (const id of ids) {
    const h = doc.handleOf(id);
    const o = r.sc.primStart[h] * STRIDE;
    const line = doc.kindOf(id) === NodeKind.LINE;
    assert.equal(u[o + 7], line ? 0 : doc.getAt(h, Prop.FILL), `fill of ${id}`);
    assert.equal(u[o + 8], doc.getAt(h, Prop.STROKE), `stroke of ${id}`);
    assert.equal(f[o + 5], Math.fround(doc.getAt(h, Prop.STROKE_WIDTH) as number), `stroke width of ${id}`);
  }
});

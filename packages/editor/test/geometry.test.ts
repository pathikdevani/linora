import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDoc } from '@linorahq/doc';
import { NodeKind, OpKind, Prop, ROOT_ID, TextSizing, makeNodeId, type DocCore, type Op, type PropValue } from '@linorahq/shared';
import { lineEnds, seqKeyIndexAfter, summarize, topMost, transformOps, worldMatrix, zOrderOps } from '../src/geometry.ts';

let counter = 1;
function create(doc: DocCore, kind: number, parent: number, props: PropValue[]): number {
  const id = makeNodeId(1, counter++);
  const last = doc.lastChild(doc.handleOf(parent));
  const key = doc.keyBetween(parent, last >= 0 ? doc.idOf(last) : null, null);
  const r = doc.apply([{ k: OpKind.CREATE, id, kind: kind as never, parent, key, props }], { origin: 'local', client: 1 });
  assert.equal(r.rejected.length, 0);
  return doc.handleOf(id);
}
const P = (p: number, v: number | string): PropValue => ({ p, v });
const apply = (doc: DocCore, ops: Op[]) => assert.equal(doc.apply(ops, { origin: 'local', client: 1 }).rejected.length, 0);
const near = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('move: translation changes x/y only, in parent space under a rotated frame', () => {
  counter = 1;
  const doc = createDoc('t');
  const r = create(doc, NodeKind.RECT, ROOT_ID, [P(Prop.X, 10), P(Prop.Y, 20), P(Prop.W, 30), P(Prop.H, 40)]);
  apply(doc, transformOps(doc, [r], { ax: 0, ay: 0, sx: 1, sy: 1, tx: 5, ty: -5 }));
  assert.deepEqual([doc.cols.x[r], doc.cols.y[r], doc.cols.w[r], doc.cols.h[r]], [15, 15, 30, 40]);
  const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, 100), P(Prop.Y, 100), P(Prop.W, 100), P(Prop.H, 100), P(Prop.ROTATION, Math.PI / 2)]);
  const c = create(doc, NodeKind.RECT, doc.idOf(fr), [P(Prop.X, 0), P(Prop.Y, 0), P(Prop.W, 10), P(Prop.H, 10)]);
  const before = doc.bounds(doc.idOf(c), 'page')!;
  apply(doc, transformOps(doc, [c], { ax: 0, ay: 0, sx: 1, sy: 1, tx: 7, ty: 3 }));
  const after = doc.bounds(doc.idOf(c), 'page')!;
  near(after.x - before.x, 7);
  near(after.y - before.y, 3);
});

test('resize: boxes scale about the anchor, mirrors flip rotation, lines keep exact endpoints', () => {
  counter = 1;
  const doc = createDoc('t');
  const r = create(doc, NodeKind.RECT, ROOT_ID, [P(Prop.X, 0), P(Prop.Y, 0), P(Prop.W, 100), P(Prop.H, 50)]);
  apply(doc, transformOps(doc, [r], { ax: 0, ay: 0, sx: 2, sy: 0.5, tx: 0, ty: 0 }));
  assert.deepEqual([doc.cols.x[r], doc.cols.y[r], doc.cols.w[r], doc.cols.h[r]], [0, 0, 200, 25]);
  const l = create(doc, NodeKind.LINE, ROOT_ID, [P(Prop.X, 0), P(Prop.Y, 0), P(Prop.W, 10)]);
  apply(doc, transformOps(doc, [l], { ax: 0, ay: 0, sx: 3, sy: 1, tx: 0, ty: 0 }));
  const [x0, y0, x1, y1] = lineEnds(doc, l);
  near(x0, 0);
  near(y0, 0);
  near(x1, 30);
  near(y1, 0);
  const s = create(doc, NodeKind.STAR, ROOT_ID, [P(Prop.W, 10), P(Prop.H, 10), P(Prop.ROTATION, 0.3)]);
  apply(doc, transformOps(doc, [s], { ax: 0, ay: 0, sx: 1, sy: -1, tx: 0, ty: 0 }));
  near(doc.cols.rotation![s], Math.PI - 0.3);
});

test('resize of a frame scales its children (matches the GPU preview)', () => {
  counter = 1;
  const doc = createDoc('t');
  const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.W, 100), P(Prop.H, 100)]);
  const c = create(doc, NodeKind.RECT, doc.idOf(fr), [P(Prop.X, 10), P(Prop.Y, 10), P(Prop.W, 20), P(Prop.H, 20)]);
  apply(doc, transformOps(doc, [fr], { ax: 0, ay: 0, sx: 2, sy: 2, tx: 0, ty: 0 }));
  assert.deepEqual([doc.cols.w[fr], doc.cols.x[c], doc.cols.w[c]], [200, 20, 40]);
});

test('text resize wraps at the new width (AUTO_WIDTH becomes AUTO_HEIGHT, height re-measured)', () => {
  counter = 1;
  const doc = createDoc('t');
  const t = create(doc, NodeKind.TEXT, ROOT_ID, [P(Prop.W, 200), P(Prop.H, 22), P(Prop.TEXT, 'hello wide world of text')]);
  apply(doc, transformOps(doc, [t], { ax: 0, ay: 0, sx: 0.3, sy: 1, tx: 0, ty: 0 }));
  assert.equal(doc.get(doc.idOf(t), Prop.TEXT_SIZING), TextSizing.AUTO_HEIGHT);
  assert.ok(doc.cols.h[t] > 22, 'wrapped onto more lines');
});

test('z-order re-keys only the moved nodes', () => {
  counter = 1;
  const doc = createDoc('t');
  const hs = [0, 1, 2, 3, 4].map((i) => create(doc, NodeKind.RECT, ROOT_ID, [P(Prop.X, i)]));
  const order = () => doc.children(ROOT_ID).map((id) => doc.handleOf(id));
  let ops = zOrderOps(doc, [hs[1]], 'front');
  assert.equal(ops.length, 1);
  apply(doc, ops);
  assert.deepEqual(order(), [hs[0], hs[2], hs[3], hs[4], hs[1]]);
  ops = zOrderOps(doc, [hs[4], hs[1]], 'back');
  apply(doc, ops);
  assert.deepEqual(order(), [hs[4], hs[1], hs[0], hs[2], hs[3]]);
  apply(doc, zOrderOps(doc, [hs[0]], 'forward'));
  assert.deepEqual(order(), [hs[4], hs[1], hs[2], hs[0], hs[3]]);
  apply(doc, zOrderOps(doc, [hs[0]], 'backward'));
  assert.deepEqual(order(), [hs[4], hs[1], hs[0], hs[2], hs[3]]);
  assert.equal(zOrderOps(doc, [hs[3]], 'front').length, 0); // already on top
});

test('topMost drops nodes with a selected ancestor; summary reports mixed values', () => {
  counter = 1;
  const doc = createDoc('t');
  const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.W, 100), P(Prop.H, 100), P(Prop.FILL, 0xff0000ff)]);
  const c = create(doc, NodeKind.RECT, doc.idOf(fr), [P(Prop.W, 10), P(Prop.H, 10), P(Prop.FILL, 0xff00ff00)]);
  const sel = new Set([fr, c]);
  assert.deepEqual(topMost(doc, [fr, c], (h) => sel.has(h)), [fr]);
  const s = summarize(doc, [fr, c]);
  assert.equal(s.count, 2);
  assert.equal(s.fillMixed, true);
  assert.equal(s.hasRect, true);
  const m = worldMatrix(doc, c);
  assert.deepEqual(Array.from(m), [1, 0, 0, 1, 0, 0]);
});

test('sequential key index after an existing key sorts after it', () => {
  assert.equal(seqKeyIndexAfter(null), 0);
  const doc = createDoc('t');
  const k = doc.keyBetween(ROOT_ID, null, null);
  assert.ok(seqKeyIndexAfter(k) > 0);
});

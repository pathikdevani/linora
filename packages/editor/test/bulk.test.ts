import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDoc } from '@linorahq/doc';
import { NodeKind, OpKind, Prop, ROOT_ID, TextSizing, makeNodeId, type DocCore, type Op, type PropValue } from '@linorahq/shared';
import { toBulkGeometry, transformOps, translateOps } from '../src/geometry.ts';

let counter = 1;
function create(doc: DocCore, kind: number, parent: number, props: PropValue[]): number {
  const id = makeNodeId(1, counter++);
  const last = doc.lastChild(doc.handleOf(parent));
  const key = doc.keyBetween(parent, last >= 0 ? doc.idOf(last) : null, null);
  assert.equal(doc.apply([{ k: OpKind.CREATE, id, kind: kind as never, parent, key, props }], { origin: 'local', client: 1 }).rejected.length, 0);
  return doc.handleOf(id);
}
const P = (p: number, v: number | string): PropValue => ({ p, v });
const apply = (doc: DocCore, ops: Op[]) => assert.equal(doc.apply(ops, { origin: 'local', client: 1 }).rejected.length, 0);

/** Two identical docs: a page rect, a rect in an unrotated frame, a rect and a line in a rotated frame, a text. */
function scene(): { doc: DocCore; hs: number[] } {
  counter = 1;
  const doc = createDoc('t');
  const a = create(doc, NodeKind.RECT, ROOT_ID, [P(Prop.X, 3), P(Prop.Y, 4), P(Prop.W, 10), P(Prop.H, 20)]);
  const f1 = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, 100), P(Prop.Y, 100), P(Prop.W, 300), P(Prop.H, 300)]);
  const b = create(doc, NodeKind.RECT, doc.idOf(f1), [P(Prop.X, 10), P(Prop.Y, 10), P(Prop.W, 30), P(Prop.H, 30)]);
  const f2 = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, 500), P(Prop.Y, 100), P(Prop.W, 200), P(Prop.H, 200), P(Prop.ROTATION, 0.5)]);
  const c = create(doc, NodeKind.RECT, doc.idOf(f2), [P(Prop.X, 20), P(Prop.Y, 30), P(Prop.W, 40), P(Prop.H, 10), P(Prop.ROTATION, 0.2)]);
  const l = create(doc, NodeKind.LINE, doc.idOf(f2), [P(Prop.X, 5), P(Prop.Y, 50), P(Prop.W, 60), P(Prop.ROTATION, 0.3)]);
  const t = create(doc, NodeKind.TEXT, ROOT_ID, [P(Prop.X, 0), P(Prop.Y, 300), P(Prop.W, 200), P(Prop.H, 22), P(Prop.TEXT, 'hello wide world of text')]);
  return { doc, hs: [a, b, c, l, t] };
}

const pageBox = (doc: DocCore, h: number) => doc.bounds(doc.idOf(h), 'page')!;

test('translateOps: one TRANSFORM per distinct local delta, ids ascending, same page result as SETs', () => {
  const A = scene();
  const B = scene();
  const ops = translateOps(A.doc, A.hs, 7, -3);
  assert.equal(ops.length, 2, 'page + unrotated frame share a delta; the rotated frame gets its own');
  for (const op of ops) {
    assert.equal(op.k, OpKind.TRANSFORM);
    const ids = (op as { ids: Float64Array }).ids;
    for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1]);
  }
  apply(A.doc, ops);
  apply(B.doc, transformOps(B.doc, B.hs, { ax: 0, ay: 0, sx: 1, sy: 1, tx: 7, ty: -3 }));
  for (let i = 0; i < A.hs.length; i++) {
    const a = pageBox(A.doc, A.hs[i]);
    const b = pageBox(B.doc, B.hs[i]);
    for (const k of ['x', 'y', 'w', 'h'] as const) assert.ok(Math.abs(a[k] - b[k]) < 1e-3, `node ${i} ${k}: ${a[k]} vs ${b[k]}`);
  }
  assert.equal(translateOps(A.doc, A.hs, 0, 0).length, 0);
});

test('toBulkGeometry: one SET_GEOMETRY + residual SETs equals the per-node SETs (resize)', () => {
  const A = scene();
  const B = scene();
  const t = { ax: 0, ay: 0, sx: 1.5, sy: 0.75, tx: 0, ty: 0 };
  const sets = transformOps(A.doc, A.hs, t);
  const bulk = toBulkGeometry(A.doc, sets);
  assert.equal(bulk[0].k, OpKind.SET_GEOMETRY);
  assert.ok(bulk.slice(1).every((op) => op.k === OpKind.SET && op.props.every((p) => p.p === Prop.TEXT_SIZING || p.p === Prop.POINTS)));
  apply(A.doc, bulk);
  apply(B.doc, transformOps(B.doc, B.hs, t));
  for (let i = 0; i < A.hs.length; i++) {
    const h = A.hs[i];
    for (const col of ['x', 'y', 'w', 'h'] as const) assert.equal(A.doc.cols[col][h], B.doc.cols[col][B.hs[i]], `node ${i} ${col}`);
    assert.equal(A.doc.cols.rotation?.[h] ?? 0, B.doc.cols.rotation?.[B.hs[i]] ?? 0);
  }
  assert.equal(A.doc.get(A.doc.idOf(A.hs[4]), Prop.TEXT_SIZING), TextSizing.AUTO_HEIGHT);
});

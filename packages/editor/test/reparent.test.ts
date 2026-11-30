import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDoc } from '@linorahq/doc';
import { NodeKind, OpKind, Prop, ROOT_ID, makeNodeId, type DocCore, type Op, type PropValue } from '@linorahq/shared';
import { comparePaintOrder, isAncestorOrSelf, keepCorner, reparentOps, reparentPlacement } from '../src/geometry.ts';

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

test('reparent keeps the page placement, into and out of a rotated frame', () => {
  counter = 1;
  const doc = createDoc('t');
  const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, 100), P(Prop.Y, 50), P(Prop.W, 200), P(Prop.H, 100), P(Prop.ROTATION, 0.4)]);
  const r = create(doc, NodeKind.RECT, ROOT_ID, [P(Prop.X, 150), P(Prop.Y, 80), P(Prop.W, 20), P(Prop.H, 10), P(Prop.ROTATION, 0.1)]);
  const before = doc.bounds(doc.idOf(r), 'page')!;
  apply(doc, reparentOps(doc, [r], fr));
  assert.equal(doc.cols.parent[r], fr);
  near(doc.cols.rotation![r], 0.1 - 0.4);
  const inside = doc.bounds(doc.idOf(r), 'page')!;
  near(inside.x, before.x);
  near(inside.y, before.y);
  near(inside.w, before.w);
  // out again, with a page translation
  apply(doc, reparentOps(doc, [r], 0, 5, -7));
  assert.equal(doc.cols.parent[r], 0);
  near(doc.cols.rotation![r], 0.1);
  const out = doc.bounds(doc.idOf(r), 'page')!;
  near(out.x, before.x + 5);
  near(out.y, before.y - 7);
});

test('reparent of a line keeps its endpoints; same parent = reorder only', () => {
  counter = 1;
  const doc = createDoc('t');
  const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.X, 10), P(Prop.Y, 10), P(Prop.W, 100), P(Prop.H, 100)]);
  const l = create(doc, NodeKind.LINE, ROOT_ID, [P(Prop.X, 20), P(Prop.Y, 30), P(Prop.W, 40), P(Prop.ROTATION, 0.5)]);
  const props = reparentPlacement(doc, l, fr);
  assert.deepEqual(
    props.map((p) => p.p),
    [Prop.X, Prop.Y],
  );
  near(props[0].v as number, 10);
  near(props[1].v as number, 20);
  const a = create(doc, NodeKind.RECT, ROOT_ID, []);
  const ops = reparentOps(doc, [a], 0, 0, 0, fr); // below the frame, same parent
  assert.equal(ops.length, 1);
  assert.equal((ops[0] as { props: PropValue[] }).props.length, 1, 'only PARENT_INDEX');
  apply(doc, ops);
  assert.deepEqual(
    doc.children(ROOT_ID).map((id) => doc.handleOf(id)),
    [a, fr, l],
  );
});

test('reparentOps keeps the dragged nodes in paint order and skips them as neighbours', () => {
  counter = 1;
  const doc = createDoc('t');
  const hs = [0, 1, 2, 3].map((i) => create(doc, NodeKind.RECT, ROOT_ID, [P(Prop.X, i)]));
  const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.W, 100), P(Prop.H, 100)]);
  const inner = create(doc, NodeKind.ELLIPSE, doc.idOf(fr), []);
  // move hs[3] and hs[1] (given out of order) into the frame, below `inner`
  apply(doc, reparentOps(doc, [hs[3], hs[1]], fr, 0, 0, inner));
  assert.deepEqual(
    doc.children(doc.idOf(fr)).map((id) => doc.handleOf(id)),
    [hs[1], hs[3], inner],
  );
  // `before` pointing at a dragged node: the next non-dragged sibling is used
  apply(doc, reparentOps(doc, [hs[0], hs[2]], 0, 0, 0, hs[2]));
  assert.deepEqual(
    doc.children(ROOT_ID).map((id) => doc.handleOf(id)),
    [hs[0], hs[2], fr],
  );
});

test('paint order and ancestry helpers', () => {
  counter = 1;
  const doc = createDoc('t');
  const fr = create(doc, NodeKind.FRAME, ROOT_ID, [P(Prop.W, 10), P(Prop.H, 10)]);
  const c = create(doc, NodeKind.RECT, doc.idOf(fr), []);
  const r = create(doc, NodeKind.RECT, ROOT_ID, []);
  assert.ok(comparePaintOrder(doc, fr, c) < 0);
  assert.ok(comparePaintOrder(doc, c, r) < 0);
  assert.ok(comparePaintOrder(doc, r, fr) > 0);
  assert.ok(isAncestorOrSelf(doc, fr, c));
  assert.ok(!isAncestorOrSelf(doc, c, fr));
  assert.ok(isAncestorOrSelf(doc, 0, c));
});

test('keepCorner: unrotated keeps x/y; rotated keeps the rotated top-left corner', () => {
  assert.deepEqual(keepCorner(5, 6, 10, 20, 0, 30, 40), { x: 5, y: 6 });
  const r = 1;
  const corner = (x: number, y: number, w: number, h: number) => [x + w / 2 - Math.cos(r) * (w / 2) + Math.sin(r) * (h / 2), y + h / 2 - Math.sin(r) * (w / 2) - Math.cos(r) * (h / 2)];
  const o = keepCorner(5, 6, 10, 20, r, 30, 40);
  const [ax, ay] = corner(5, 6, 10, 20);
  const [bx, by] = corner(o.x, o.y, 30, 40);
  near(ax, bx, 1e-9);
  near(ay, by, 1e-9);
});

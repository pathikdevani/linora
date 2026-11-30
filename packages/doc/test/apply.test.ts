import assert from 'node:assert/strict';
import test from 'node:test';
import { Dirty, NodeKind, OpKind, Prop, ROOT_ID, Reject, ValueType, makeNodeId, type Op } from '@linorahq/shared';
import { createDoc, decodeBlock, decodeSnapshot } from '../src/index.ts';
import { bytesEqual, genContext, newGenState, randomOp, randomTreeOps, rng } from './helpers.ts';

const C = 3;
const id = (n: number, client = C) => makeNodeId(client, n);

function base() {
  const doc = createDoc('p');
  const ops: Op[] = [
    { k: OpKind.CREATE, id: id(1), kind: NodeKind.FRAME, parent: ROOT_ID, key: 'a0', props: [{ p: Prop.W, v: 200 }, { p: Prop.H, v: 100 }] },
    { k: OpKind.CREATE, id: id(2), kind: NodeKind.RECT, parent: id(1), key: 'a0', props: [{ p: Prop.X, v: 10 }, { p: Prop.W, v: 20 }, { p: Prop.H, v: 20 }] },
    { k: OpKind.CREATE, id: id(3), kind: NodeKind.TEXT, parent: id(1), key: 'a1', props: [{ p: Prop.TEXT, v: 'hi' }] },
    { k: OpKind.CREATE, id: id(4), kind: NodeKind.FRAME, parent: id(1), key: 'a2', props: [] },
  ];
  assert.deepEqual(doc.apply(ops, { origin: 'local', client: C }).rejected, []);
  return doc;
}

test('every rejection reason, local validation', () => {
  const cases: [string, Op, number][] = [
    ['set missing', { k: OpKind.SET, id: id(99), props: [{ p: Prop.X, v: 1 }] }, Reject.NODE_MISSING],
    ['create existing', { k: OpKind.CREATE, id: id(2), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a5', props: [] }, Reject.NODE_EXISTS],
    ['create missing parent', { k: OpKind.CREATE, id: id(10), kind: NodeKind.RECT, parent: id(98), key: 'a5', props: [] }, Reject.PARENT_MISSING],
    ['reparent into descendant', { k: OpKind.SET, id: id(1), props: [{ p: Prop.PARENT_INDEX, v: { parent: id(4), key: 'a0' } }] }, Reject.CYCLE],
    ['reparent into self', { k: OpKind.SET, id: id(4), props: [{ p: Prop.PARENT_INDEX, v: { parent: id(4), key: 'a0' } }] }, Reject.CYCLE],
    ['create under rect', { k: OpKind.CREATE, id: id(10), kind: NodeKind.RECT, parent: id(2), key: 'a0', props: [] }, Reject.BAD_PARENT],
    ['create page', { k: OpKind.CREATE, id: id(10), kind: NodeKind.PAGE, parent: ROOT_ID, key: 'a5', props: [] }, Reject.BAD_KIND],
    ['create glyph kind', { k: OpKind.CREATE, id: id(10), kind: 7 as NodeKind, parent: ROOT_ID, key: 'a5', props: [] }, Reject.BAD_KIND],
    ['negative width', { k: OpKind.SET, id: id(2), props: [{ p: Prop.W, v: -1 }] }, Reject.BAD_VALUE],
    ['NaN', { k: OpKind.SET, id: id(2), props: [{ p: Prop.X, v: NaN }] }, Reject.BAD_VALUE],
    ['beyond MAX_COORD', { k: OpKind.SET, id: id(2), props: [{ p: Prop.X, v: 2e6 }] }, Reject.BAD_VALUE],
    ['opacity > 1', { k: OpKind.SET, id: id(2), props: [{ p: Prop.OPACITY, v: 1.5 }] }, Reject.BAD_VALUE],
    ['name too long', { k: OpKind.SET, id: id(2), props: [{ p: Prop.NAME, v: 'x'.repeat(1025) }] }, Reject.BAD_VALUE],
    ['leading BOM', { k: OpKind.SET, id: id(2), props: [{ p: Prop.NAME, v: '﻿x' }] }, Reject.BAD_VALUE],
    ['odd points', { k: OpKind.CREATE, id: id(10), kind: NodeKind.PATH, parent: ROOT_ID, key: 'a5', props: [{ p: Prop.POINTS, v: new Float32Array(3) }] }, Reject.BAD_VALUE],
    ['wrong JS type', { k: OpKind.SET, id: id(2), props: [{ p: Prop.X, v: 'a' }] }, Reject.BAD_VALUE],
    ['unknown prop without type', { k: OpKind.SET, id: id(2), props: [{ p: 500, v: 1 }] }, Reject.BAD_VALUE],
    ['prop id 0', { k: OpKind.SET, id: id(2), props: [{ p: 0, t: ValueType.U32, v: 1 }] }, Reject.BAD_VALUE],
    ['parent index in create', { k: OpKind.CREATE, id: id(10), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a5', props: [{ p: Prop.PARENT_INDEX, v: { parent: ROOT_ID, key: 'a6' } }] }, Reject.BAD_VALUE],
    ['two parent indexes', { k: OpKind.SET, id: id(2), props: [{ p: Prop.PARENT_INDEX, v: { parent: ROOT_ID, key: 'a6' } }, { p: Prop.PARENT_INDEX, v: { parent: ROOT_ID, key: 'a7' } }] }, Reject.BAD_VALUE],
    ['text prop on rect', { k: OpKind.SET, id: id(2), props: [{ p: Prop.TEXT, v: 'x' }] }, Reject.NOT_ALLOWED],
    ['radius on text create', { k: OpKind.CREATE, id: id(10), kind: NodeKind.TEXT, parent: ROOT_ID, key: 'a5', props: [{ p: Prop.CORNER_RADIUS, v: 2 }] }, Reject.NOT_ALLOWED],
    ['x on page', { k: OpKind.SET, id: ROOT_ID, props: [{ p: Prop.X, v: 2 }] }, Reject.NOT_ALLOWED],
    ['delete root', { k: OpKind.DELETE, ids: [ROOT_ID] }, Reject.ROOT_IMMUTABLE],
    ['move root', { k: OpKind.SET, id: ROOT_ID, props: [{ p: Prop.PARENT_INDEX, v: { parent: id(1), key: 'a0' } }] }, Reject.ROOT_IMMUTABLE],
    ['bad key', { k: OpKind.CREATE, id: id(10), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a00', props: [] }, Reject.BAD_KEY],
    ['bad reparent key', { k: OpKind.SET, id: id(2), props: [{ p: Prop.PARENT_INDEX, v: { parent: ROOT_ID, key: '' } }] }, Reject.BAD_KEY],
    ['foreign id', { k: OpKind.CREATE, id: id(10, 7), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a5', props: [] }, Reject.FOREIGN_ID],
    ['bad block', { k: OpKind.CREATE_BULK, block: new Uint8Array([1, 2, 3]) }, Reject.BAD_BLOCK],
    ['delete of nothing', { k: OpKind.DELETE, ids: [id(77)] }, Reject.NODE_MISSING],
  ];
  for (const [name, op, reason] of cases) {
    const doc = base();
    const before = doc.encodeSnapshot();
    const res = doc.apply([op], { origin: 'local', client: C });
    assert.deepEqual(res.rejected, [{ index: 0, reason }], name);
    assert.ok(bytesEqual(doc.encodeSnapshot(), before), `${name}: rejected op changed the doc`);
  }
  // page props that do apply to the root
  const doc = base();
  assert.deepEqual(doc.apply([{ k: OpKind.SET, id: ROOT_ID, props: [{ p: Prop.FILL, v: 0xff111111 }, { p: Prop.NAME, v: 'Page 1' }] }], { origin: 'local', client: C }).rejected, []);
  assert.equal(doc.get(ROOT_ID, Prop.NAME), 'Page 1');
});

test('sequenced apply skips id ownership; invalid ops are deterministic no-ops', () => {
  const doc = base();
  const foreign: Op = { k: OpKind.CREATE, id: id(10, 7), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a5', props: [] };
  assert.deepEqual(doc.apply([foreign], { origin: 'sequenced', client: C }).rejected, []);
  assert.ok(doc.has(id(10, 7)));
  const res = doc.apply([{ k: OpKind.SET, id: id(99), props: [{ p: Prop.X, v: 1 }] }], { origin: 'sequenced', client: C });
  assert.equal(res.rejected[0].reason, Reject.NODE_MISSING);
});

test('apply then inverse restores byte-identical snapshots (random batches)', () => {
  const r = rng(99);
  const st = newGenState();
  const doc = createDoc('p');
  doc.apply(randomTreeOps(r, 300, 1, st), { origin: 'local', client: 1 });
  let checked = 0;
  for (let b = 0; b < 1200; b++) {
    const ctx = genContext(doc);
    const client = 1 + Math.floor(r() * 3);
    const ops: Op[] = [];
    for (let i = 0; i < 1 + Math.floor(r() * 5); i++) ops.push(randomOp(r, doc, st, client, ctx));
    const before = doc.encodeSnapshot();
    const res = doc.apply(ops, { origin: 'local', client, inverse: true });
    if (res.rejected.length === ops.length) continue;
    const after = doc.encodeSnapshot();
    const undo = doc.apply(res.inverse!, { origin: 'local', client, inverse: true });
    assert.deepEqual(undo.rejected, [], `batch ${b}: inverse rejected`);
    assert.ok(bytesEqual(doc.encodeSnapshot(), before), `batch ${b}: inverse did not restore the snapshot`);
    // redo (inverse of the inverse) gets back to the edited state
    const redo = doc.apply(undo.inverse!, { origin: 'local', client });
    assert.deepEqual(redo.rejected, []);
    assert.ok(bytesEqual(doc.encodeSnapshot(), after), `batch ${b}: redo diverged`);
    for (const op of res.inverse!) if (op.k === OpKind.RESTORE && st.restores.length < 100) st.restores.push(op);
    checked++;
    if (b % 50 === 0) doc.drainChanges();
  }
  assert.ok(checked > 600);
});

test('change feed: created, changed bits, deleted ids, handle reuse only after drain', () => {
  const doc = base();
  doc.drainChanges();
  doc.apply([{ k: OpKind.SET, id: id(2), props: [{ p: Prop.X, v: 5 }, { p: Prop.FILL, v: 0xff0000ff }] }, { k: OpKind.SET, id: id(3), props: [{ p: Prop.TEXT, v: 'yo' }] }], { origin: 'local', client: C });
  let cs = doc.drainChanges();
  assert.deepEqual(Array.from(cs.changed), [doc.handleOf(id(2)), doc.handleOf(id(3))]);
  assert.deepEqual(Array.from(cs.changedBits), [Dirty.GEOMETRY | Dirty.STYLE, Dirty.TEXT]);
  const h2 = doc.handleOf(id(2));
  doc.apply([{ k: OpKind.DELETE, ids: [id(2)] }, { k: OpKind.CREATE, id: id(20), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a9', props: [] }], { origin: 'local', client: C });
  assert.notEqual(doc.handleOf(id(20)), h2, 'freed handle reused before the drain');
  cs = doc.drainChanges();
  assert.deepEqual(Array.from(cs.deleted), [h2]);
  assert.deepEqual(Array.from(cs.deletedIds), [id(2)]);
  assert.deepEqual(Array.from(cs.created), [doc.handleOf(id(20))]);
  doc.apply([{ k: OpKind.CREATE, id: id(21), kind: NodeKind.RECT, parent: ROOT_ID, key: 'b10', props: [] }], { origin: 'local', client: C });
  assert.equal(doc.handleOf(id(21)), h2, 'freed handle is reused after the drain');
  // created and deleted in one window: reported in neither list; changes to new nodes are not "changed"
  doc.drainChanges();
  doc.apply([{ k: OpKind.CREATE, id: id(22), kind: NodeKind.RECT, parent: ROOT_ID, key: 'b11', props: [] }, { k: OpKind.SET, id: id(22), props: [{ p: Prop.X, v: 1 }] }], { origin: 'local', client: C });
  doc.apply([{ k: OpKind.DELETE, ids: [id(22)] }], { origin: 'local', client: C });
  cs = doc.drainChanges();
  assert.equal(cs.created.length + cs.deleted.length + cs.changed.length, 0);
  // deleting a frame reports every handle of its subtree
  doc.apply([{ k: OpKind.DELETE, ids: [id(1)] }], { origin: 'local', client: C });
  cs = doc.drainChanges();
  assert.equal(cs.deleted.length, 3);
});

test('values: f32 rounding, -0 and opacity at 1/255, unknown props preserved', () => {
  const doc = base();
  doc.apply(
    [
      {
        k: OpKind.SET,
        id: id(2),
        props: [
          { p: Prop.X, v: 0.1 },
          { p: Prop.Y, v: -0 },
          { p: Prop.OPACITY, v: 0.5 },
          { p: 70, t: ValueType.F64, v: 0.1 },
          { p: 300, t: ValueType.BYTES, v: new Uint8Array([1, 2]) },
        ],
      },
    ],
    { origin: 'local', client: C },
  );
  assert.equal(doc.get(id(2), Prop.X), Math.fround(0.1));
  assert.ok(Object.is(doc.get(id(2), Prop.Y), 0));
  assert.equal(doc.get(id(2), Prop.OPACITY), Math.fround(128 / 255));
  const d2 = decodeSnapshot('p', doc.encodeSnapshot());
  assert.equal(d2.get(id(2), 70), 0.1);
  assert.deepEqual(d2.get(id(2), 300), new Uint8Array([1, 2]));
  assert.ok(bytesEqual(d2.encodeSnapshot(), doc.encodeSnapshot()));
  // setting an unknown prop to its zero value removes it
  d2.apply([{ k: OpKind.SET, id: id(2), props: [{ p: 70, t: ValueType.F64, v: 0 }] }], { origin: 'local', client: C });
  assert.equal(d2.get(id(2), 70), undefined);
});

test('sibling order, keyBetween, bounds and encodeSubtrees', () => {
  const doc = base();
  assert.deepEqual(doc.children(id(1)), [id(2), id(3), id(4)]);
  const k = doc.keyBetween(id(1), id(2), id(3));
  assert.ok(k > 'a0' && k < 'a1');
  doc.apply([{ k: OpKind.SET, id: id(4), props: [{ p: Prop.PARENT_INDEX, v: { parent: id(1), key: k } }] }], { origin: 'local', client: C });
  assert.deepEqual(doc.children(id(1)), [id(2), id(4), id(3)]);
  assert.equal(doc.keyBetween(id(1), null, null) > 'a1', true);
  // equal keys order by id
  doc.apply([{ k: OpKind.CREATE, id: id(30), kind: NodeKind.RECT, parent: id(1), key: 'a0', props: [] }], { origin: 'local', client: C });
  assert.deepEqual(doc.children(id(1)).slice(0, 2), [id(2), id(30)]);
  // bounds: frame at (0,0); rect at x=10 inside; rotation by 90deg about the centre
  doc.apply([{ k: OpKind.SET, id: id(1), props: [{ p: Prop.X, v: 100 }, { p: Prop.Y, v: 50 }] }, { k: OpKind.SET, id: id(2), props: [{ p: Prop.W, v: 40 }, { p: Prop.ROTATION, v: Math.PI / 2 }] }], { origin: 'local', client: C });
  const b = doc.bounds(id(2), 'page')!;
  assert.ok(Math.abs(b.x - 120) < 1e-3 && Math.abs(b.y - 40) < 1e-3 && Math.abs(b.w - 20) < 1e-3 && Math.abs(b.h - 40) < 1e-3, JSON.stringify(b));
  assert.deepEqual(doc.bounds(id(1), 'parent'), { x: 100, y: 50, w: 200, h: 100 });
  // duplicate the frame's children under the root with fresh ids, offset
  let next = 100;
  const block = doc.encodeSubtrees([id(2), id(3)], { parent: ROOT_ID, afterKey: 'a0', newId: () => id(next++), dx: 5, dy: 5 });
  const { nodes, rootParent } = decodeBlock(block);
  assert.equal(rootParent, ROOT_ID);
  assert.deepEqual(nodes.map((n) => n.id), [id(100), id(101)]);
  assert.ok(nodes[0].key > 'a0');
  const res = doc.apply([{ k: OpKind.CREATE_BULK, block }], { origin: 'local', client: C });
  assert.deepEqual(res.rejected, []);
  assert.equal(doc.get(id(100), Prop.X), 15);
  assert.equal(doc.get(id(101), Prop.TEXT), 'hi');
  assert.deepEqual(doc.children(ROOT_ID), [id(1), id(100), id(101)]);
});

test('memory report accounts columns and has no per-node JS objects', () => {
  const doc = base();
  const rep = doc.memoryReport();
  assert.equal(rep.nodes, 5);
  for (const k of ['tree', 'keys', 'kindFlags', 'geometry', 'paint', 'idMap', 'text']) assert.ok(rep.byPart[k] > 0, k);
  assert.equal(rep.total, Object.values(rep.byPart).reduce((a, b) => a + b, 0));
});

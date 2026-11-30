// Bulk geometry ops (ADR 0103): TRANSFORM (relative translate) and SET_GEOMETRY (absolute columns).
// Equivalence with the per-node SETs they replace, determinism across the wire, exact inverses,
// relative undo, the change feed and the verdicts shared with ScanBatch + StructIndex.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ByteReader,
  ByteWriter,
  Dirty,
  MAX_COORD,
  NodeKind,
  OpKind,
  Prop,
  ROOT_ID,
  Reject,
  formatNodeId,
  makeNodeId,
  readOps,
  writeOps,
  type NodeId,
  type Op,
  type PropValue,
  type SetGeometryOp,
  type TransformOp,
} from '@linorahq/shared';
import { JsonOpError, MAX_BATCH_EXTRAS, createBatchScan, createDoc, inverseOfTransform, jsonOpsToOps, opsToJson, scanBatch, structIndexFactory, translated, trimBatchScan } from '../src/index.ts';
import type { Doc } from '../src/doc.ts';
import { bytesEqual, liveIds, newGenState, randomTreeOps, rng, type Rng } from './helpers.ts';

const C = 3;

function tree(seed: number, n: number): { doc: Doc; ids: NodeId[]; r: Rng } {
  const r = rng(seed);
  const doc = createDoc('p');
  const ops = randomTreeOps(r, n, C, newGenState());
  assert.equal(doc.apply(ops, { origin: 'local', client: C }).rejected.length, 0);
  doc.drainChanges();
  return { doc, ids: liveIds(doc).filter((id) => id !== ROOT_ID), r };
}

function clone(doc: Doc): Doc {
  const d = createDoc('p');
  const snap = doc.encodeSnapshot();
  const copy = (globalThis as unknown as { structuredClone<T>(v: T): T }).structuredClone(snap);
  const out = (doc.constructor as unknown as { decode(p: string, b: Uint8Array): Doc }).decode('p', copy);
  void d;
  return out;
}

function sortedSubset(r: Rng, ids: NodeId[], p: number, extra: NodeId[] = []): Float64Array {
  const s = new Set<NodeId>(extra);
  for (const id of ids) if (r() < p) s.add(id);
  return Float64Array.from([...s].sort((a, b) => a - b));
}

const wire = (ops: Op[]): Op[] => {
  const w = new ByteWriter();
  writeOps(w, ops);
  return readOps(new ByteReader(w.finish()));
};

test('TRANSFORM equals one SET {x, y} per listed live node (byte-identical snapshots)', () => {
  for (let round = 0; round < 40; round++) {
    const { doc, ids, r } = tree(100 + round, 600);
    const twin = clone(doc);
    const missing = [makeNodeId(C, 999_000 + round), makeNodeId(9, 5)];
    const list = sortedSubset(r, ids, 0.3, round % 3 === 0 ? missing : []);
    const dx = round % 4 === 0 ? Math.round(r() * 100) : (r() - 0.5) * 777.77;
    const dy = round % 5 === 0 ? -0 : (r() - 0.5) * 0.001;
    const op: TransformOp = { k: OpKind.TRANSFORM, ids: list, dx, dy };
    const sets: Op[] = [];
    for (const id of list) {
      if (!twin.has(id)) continue;
      sets.push({ k: OpKind.SET, id, props: [{ p: Prop.X, v: (twin.get(id, Prop.X) as number) + dx }, { p: Prop.Y, v: (twin.get(id, Prop.Y) as number) + dy }] });
    }
    // over the wire, as the server would broadcast it
    assert.deepEqual(doc.apply(wire([op]), { origin: 'sequenced', client: C }).rejected, []);
    assert.deepEqual(twin.apply(sets, { origin: 'local', client: C }).rejected, []);
    assert.ok(bytesEqual(doc.encodeSnapshot(), twin.encodeSnapshot()), `round ${round}`);
  }
});

test('SET_GEOMETRY equals one SET of its columns per listed live node', () => {
  const fields = ['x', 'y', 'w', 'h', 'rotation'] as const;
  const props = [Prop.X, Prop.Y, Prop.W, Prop.H, Prop.ROTATION];
  for (let round = 0; round < 30; round++) {
    const { doc, ids, r } = tree(300 + round, 400);
    const twin = clone(doc);
    const list = sortedSubset(r, ids, 0.4, [makeNodeId(C, 888_888)]);
    const op: SetGeometryOp = { k: OpKind.SET_GEOMETRY, ids: list };
    const mask = 1 + (round % 31);
    for (let b = 0; b < 5; b++) {
      if (!(mask & (1 << b))) continue;
      op[fields[b]] = Float32Array.from(list, () => (b === 4 ? (r() < 0.3 ? 0 : (r() - 0.5) * 6) : b >= 2 ? r() * 500 : (r() - 0.5) * 9000));
    }
    const sets: Op[] = [];
    list.forEach((id, i) => {
      if (!twin.has(id)) return;
      const pv: PropValue[] = [];
      for (let b = 0; b < 5; b++) if (op[fields[b]]) pv.push({ p: props[b], v: op[fields[b]]![i] });
      sets.push({ k: OpKind.SET, id, props: pv });
    });
    assert.deepEqual(doc.apply(wire([op]), { origin: 'local', client: C }).rejected, []);
    assert.deepEqual(twin.apply(sets, { origin: 'local', client: C }).rejected, []);
    assert.ok(bytesEqual(doc.encodeSnapshot(), twin.encodeSnapshot()), `round ${round}`);
  }
});

test('inverses are exact: apply then inverse restores byte-identical snapshots', () => {
  const { doc, ids, r } = tree(7, 1500);
  for (let round = 0; round < 60; round++) {
    const before = doc.encodeSnapshot();
    const ops: Op[] = [];
    for (let i = 0; i < 4; i++) {
      const list = sortedSubset(r, ids, 0.2, i === 0 ? [makeNodeId(8, 1)] : []);
      if (r() < 0.5) ops.push({ k: OpKind.TRANSFORM, ids: list, dx: (r() - 0.5) * 3000, dy: (r() - 0.5) * 1e-3 });
      else ops.push({ k: OpKind.SET_GEOMETRY, ids: list, w: Float32Array.from(list, () => r() * 50), rotation: Float32Array.from(list, () => (r() - 0.5) * 3) });
      // a plain SET in between, so per-op inverses must compose in reverse order
      ops.push({ k: OpKind.SET, id: ids[Math.floor(r() * ids.length)], props: [{ p: Prop.X, v: r() * 10 }] });
    }
    const res = doc.apply(ops, { origin: 'local', client: C, inverse: true });
    assert.deepEqual(res.rejected, []);
    assert.ok(!bytesEqual(doc.encodeSnapshot(), before));
    // the inverse survives the wire too (the sync client reverts with it; undo/redo send it)
    assert.deepEqual(doc.apply(wire(res.inverse!), { origin: 'sequenced', client: C }).rejected, []);
    assert.ok(bytesEqual(doc.encodeSnapshot(), before), `round ${round}`);
  }
});

test('relative undo (inverseOfTransform) is exact for same-binade and integer moves, else within 1 ulp', () => {
  const doc = createDoc('p');
  const ops: Op[] = [];
  const r = rng(5);
  const n = 2000;
  for (let i = 0; i < n; i++) {
    const v = i < 1000 ? Math.round(r() * 5000) : Math.fround(r() * 5000 - 2500);
    ops.push({ k: OpKind.CREATE, id: makeNodeId(C, i + 1), kind: NodeKind.RECT, parent: ROOT_ID, key: `a${(i % 9) + 1}${'V'.repeat(1 + Math.floor(i / 9))}`, props: [{ p: Prop.X, v }, { p: Prop.Y, v: -v }] });
  }
  assert.deepEqual(doc.apply(ops, { origin: 'local', client: C }).rejected, []);
  const all = Float64Array.from({ length: n }, (_, i) => makeNodeId(C, i + 1));
  const ints = all.subarray(0, 1000);
  const before = doc.encodeSnapshot();
  const move: TransformOp = { k: OpKind.TRANSFORM, ids: ints, dx: 37, dy: -12 };
  doc.apply([move], { origin: 'local', client: C });
  doc.apply([inverseOfTransform(move)], { origin: 'local', client: C });
  assert.ok(bytesEqual(doc.encodeSnapshot(), before), 'integer move + relative undo is exact');
  // arbitrary floats and deltas: every coordinate returns to within one f32 ulp of its start
  const x0 = all.map((id) => doc.get(id, Prop.X) as number);
  const fmove: TransformOp = { k: OpKind.TRANSFORM, ids: all, dx: 123.4567, dy: -0.3333 };
  doc.apply([fmove], { origin: 'local', client: C });
  doc.apply([inverseOfTransform(fmove)], { origin: 'local', client: C });
  let exact = 0;
  all.forEach((id, i) => {
    const x = doc.get(id, Prop.X) as number;
    const ulp = Math.max(ulpOf(x0[i]), ulpOf(Math.fround(x0[i] + fmove.dx)));
    assert.ok(Math.abs(x - x0[i]) <= ulp, `node ${i}: ${x0[i]} -> ${x} (ulp ${ulp})`);
    if (x === x0[i]) exact++;
  });
  assert.ok(exact > n / 2, `${exact}/${n} exact`);
  assert.deepEqual(inverseOfTransform({ k: OpKind.TRANSFORM, ids: all, dx: 0, dy: 5 }).dx, 0); // no -0
});

function ulpOf(v: number): number {
  const a = Math.abs(v);
  if (a === 0) return 2 ** -149;
  return 2 ** (Math.floor(Math.log2(a)) - 23);
}

test('change feed: TRANSFORM reports roots + delta and leaves them out of `changed`', () => {
  const { doc, ids } = tree(11, 300);
  const h = (id: NodeId) => doc.handleOf(id);
  const list = Float64Array.from(ids.slice(0, 20).sort((a, b) => a - b));
  const fresh = makeNodeId(C, 50_000);
  doc.apply(
    [
      { k: OpKind.CREATE, id: fresh, kind: NodeKind.RECT, parent: ROOT_ID, key: 'a1', props: [] },
      { k: OpKind.TRANSFORM, ids: Float64Array.from([...list, fresh, makeNodeId(C, 77_777)]), dx: 5, dy: 6 },
      { k: OpKind.SET, id: list[3], props: [{ p: Prop.NAME, v: 'renamed' }] },
      { k: OpKind.SET_GEOMETRY, ids: Float64Array.from([list[0], list[1]]), w: new Float32Array([1, 2]) },
    ],
    { origin: 'local', client: C },
  );
  const cs = doc.drainChanges();
  assert.equal(cs.transforms.length, 1);
  assert.deepEqual([...cs.transforms[0].roots], [...list].map(h)); // the fresh node is in `created` instead
  assert.equal(cs.transforms[0].dx, 5);
  assert.equal(cs.transforms[0].dy, 6);
  assert.deepEqual([...cs.created], [h(fresh)]);
  const changed = new Map([...cs.changed].map((x, i) => [x, cs.changedBits[i]]));
  assert.deepEqual([...changed.keys()].sort(), [h(list[0]), h(list[1]), h(list[3])].sort());
  assert.equal(changed.get(h(list[0])), Dirty.GEOMETRY);
  assert.equal(changed.get(h(list[3])), Dirty.NAME);
  assert.deepEqual(doc.drainChanges().transforms, []);
  // docs without a change feed keep nothing
  const quiet = createDoc('p', { trackChanges: false });
  quiet.apply([{ k: OpKind.CREATE, id: makeNodeId(C, 1), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a0', props: [] }], { origin: 'local', client: C });
  quiet.apply([{ k: OpKind.TRANSFORM, ids: Float64Array.of(makeNodeId(C, 1)), dx: 1, dy: 1 }], { origin: 'local', client: C });
  assert.deepEqual(quiet.drainChanges().transforms, []);
});

test('verdicts: ROOT, NaN, range, ordering, empty columns, all ids missing (doc == scan + index)', () => {
  const { doc, ids } = tree(13, 50);
  const a = ids[0] < ids[1] ? [ids[0], ids[1]] : [ids[1], ids[0]];
  const gone = makeNodeId(C, 123_456);
  const cases: [Op, number][] = [
    [{ k: OpKind.TRANSFORM, ids: Float64Array.from(a), dx: 1, dy: 2 }, 0],
    [{ k: OpKind.TRANSFORM, ids: Float64Array.from([a[0], gone]), dx: 1, dy: 2 }, 0],
    [{ k: OpKind.TRANSFORM, ids: Float64Array.of(gone), dx: 1, dy: 2 }, Reject.NODE_MISSING],
    [{ k: OpKind.TRANSFORM, ids: new Float64Array(0), dx: 1, dy: 2 }, Reject.NODE_MISSING],
    [{ k: OpKind.TRANSFORM, ids: Float64Array.from([ROOT_ID, a[0]]), dx: 1, dy: 2 }, Reject.ROOT_IMMUTABLE],
    [{ k: OpKind.TRANSFORM, ids: Float64Array.from(a), dx: NaN, dy: 2 }, Reject.BAD_VALUE],
    [{ k: OpKind.TRANSFORM, ids: Float64Array.from(a), dx: 0, dy: 2 * MAX_COORD + 1 }, Reject.BAD_VALUE],
    [{ k: OpKind.TRANSFORM, ids: Float64Array.from(a), dx: -2 * MAX_COORD, dy: 0 }, 0],
    [{ k: OpKind.SET_GEOMETRY, ids: Float64Array.from(a) }, Reject.BAD_VALUE],
    [{ k: OpKind.SET_GEOMETRY, ids: Float64Array.from(a), w: new Float32Array([1, -1]) }, Reject.BAD_VALUE],
    [{ k: OpKind.SET_GEOMETRY, ids: Float64Array.from(a), x: new Float32Array([1, 2e6]) }, Reject.BAD_VALUE],
    [{ k: OpKind.SET_GEOMETRY, ids: Float64Array.from(a), rotation: new Float32Array([NaN, 0]) }, Reject.BAD_VALUE],
    [{ k: OpKind.SET_GEOMETRY, ids: Float64Array.of(ROOT_ID), x: new Float32Array(1) }, Reject.ROOT_IMMUTABLE],
    [{ k: OpKind.SET_GEOMETRY, ids: Float64Array.of(gone), x: new Float32Array(1) }, Reject.NODE_MISSING],
    [{ k: OpKind.SET_GEOMETRY, ids: Float64Array.from(a), h: new Float32Array([0, 3]), y: new Float32Array([-5, 5]) }, 0],
  ];
  const index = structIndexFactory.fromStructure(doc.encodeStructure());
  const scan = createBatchScan();
  for (const [op, want] of cases) {
    const w = new ByteWriter();
    writeOps(w, [op]);
    const bytes = w.finish();
    assert.ok(scanBatch(bytes, 0, bytes.length, C, scan).ok);
    index.check(scan);
    const local = doc.apply([op], { origin: 'local', client: C, inverse: true });
    const got = local.rejected.length ? local.rejected[0].reason : 0;
    assert.equal(got, want, JSON.stringify(op, (_k, v) => (ArrayBuffer.isView(v) ? Array.from(v as Float64Array) : v)));
    assert.equal(scan.verdict[0], want);
    if (local.inverse) doc.apply(local.inverse, { origin: 'sequenced', client: C });
  }
  // object-form only (the wire cannot carry these): non-ascending ids, wrong column length
  for (const op of [
    { k: OpKind.TRANSFORM, ids: Float64Array.from([a[1], a[0]]), dx: 1, dy: 1 },
    { k: OpKind.TRANSFORM, ids: [a[0]] as unknown as Float64Array, dx: 1, dy: 1 },
    { k: OpKind.SET_GEOMETRY, ids: Float64Array.from(a), x: new Float32Array(1) },
  ] as Op[]) {
    assert.equal(doc.apply([op], { origin: 'local', client: C }).rejected[0]?.reason, Reject.BAD_VALUE);
  }
});

test('coordinates clamp to +-MAX_COORD and never store -0', () => {
  const doc = createDoc('p');
  const id = makeNodeId(C, 1);
  doc.apply([{ k: OpKind.CREATE, id, kind: NodeKind.RECT, parent: ROOT_ID, key: 'a0', props: [{ p: Prop.X, v: MAX_COORD - 10 }, { p: Prop.Y, v: 5 }] }], { origin: 'local', client: C });
  doc.apply([{ k: OpKind.TRANSFORM, ids: Float64Array.of(id), dx: 100, dy: -5 }], { origin: 'local', client: C });
  assert.equal(doc.get(id, Prop.X), MAX_COORD);
  assert.ok(Object.is(doc.get(id, Prop.Y), 0));
  doc.apply([{ k: OpKind.TRANSFORM, ids: Float64Array.of(id), dx: -2 * MAX_COORD, dy: -0 }], { origin: 'local', client: C });
  assert.equal(doc.get(id, Prop.X), -MAX_COORD);
  assert.ok(Object.is(translated(-0, -0), 0));
  assert.equal(translated(0.1, 0.2), Math.fround(0.1 + 0.2));
});

test('ScanBatch: more than MAX_BATCH_EXTRAS ids in one batch is a framing error; trimBatchScan shrinks', () => {
  const ids = Float64Array.from({ length: MAX_BATCH_EXTRAS }, (_, i) => makeNodeId(C, i + 1));
  const scan = createBatchScan();
  const enc = (ops: Op[]) => {
    const w = new ByteWriter();
    writeOps(w, ops);
    return w.finish();
  };
  const at = enc([{ k: OpKind.TRANSFORM, ids, dx: 1, dy: 1 }]);
  assert.ok(scanBatch(at, 0, at.length, C, scan).ok);
  assert.equal(scan.extraCount, MAX_BATCH_EXTRAS);
  const over = enc([
    { k: OpKind.TRANSFORM, ids, dx: 1, dy: 1 },
    { k: OpKind.DELETE, ids: [makeNodeId(C, 1)] },
  ]);
  assert.equal(scanBatch(over, 0, over.length, C, scan).ok, false);
  assert.ok(scan.extraId.length >= MAX_BATCH_EXTRAS);
  trimBatchScan(scan);
  assert.equal(scan.extraId.length, 65536);
  const small = enc([{ k: OpKind.TRANSFORM, ids: ids.subarray(0, 3), dx: 1, dy: 1 }]);
  assert.ok(scanBatch(small, 0, small.length, C, scan).ok);
  assert.equal(scan.extraLen[0], 3);
});

test('JSON forms: transform / setGeometry sort and de-duplicate ids, keep columns aligned, round-trip', () => {
  const a = makeNodeId(C, 5);
  const b = makeNodeId(C, 2);
  const [op1, op2] = jsonOpsToOps([
    { op: 'transform', ids: [formatNodeId(a), formatNodeId(b), formatNodeId(a)], dx: 1.5, dy: -2 },
    { op: 'setGeometry', ids: [formatNodeId(a), formatNodeId(b), formatNodeId(a)], x: [50, 20, 99], rotation: [0.5, 0, 7] },
  ]);
  assert.deepEqual(op1, { k: OpKind.TRANSFORM, ids: Float64Array.of(b, a), dx: 1.5, dy: -2 });
  assert.deepEqual(op2, { k: OpKind.SET_GEOMETRY, ids: Float64Array.of(b, a), x: Float32Array.of(20, 50), rotation: Float32Array.of(0, 0.5) });
  assert.deepEqual(jsonOpsToOps(opsToJson([op1, op2])), [op1, op2]);
  assert.throws(() => jsonOpsToOps([{ op: 'setGeometry', ids: [formatNodeId(a)], x: [1, 2] }]), JsonOpError);
  assert.throws(() => jsonOpsToOps([{ op: 'setGeometry', ids: [formatNodeId(a)] }]), JsonOpError);
});

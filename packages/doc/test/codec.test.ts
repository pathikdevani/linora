import assert from 'node:assert/strict';
import test from 'node:test';
import v8 from 'node:v8';
import { ByteReader, ByteWriter, NodeKind, OpKind, Prop, ROOT_ID, makeNodeId, readOps, writeOps, type Op } from '@linorahq/shared';
import {
  CodecError,
  createBatchScan,
  createDoc,
  decodeSnapshot,
  decodeStructure,
  emptyPageSnapshot,
  emptyPageStructure,
  loadTombstones,
  scanBatch,
  structIndexFactory,
} from '../src/index.ts';
import { StructureError } from '../src/codec/structure.ts';
import { bytesEqual, genContext, newGenState, randomOp, randomTreeOps, rng } from './helpers.ts';

function randomDoc(seed: number, n: number) {
  const r = rng(seed);
  const st = newGenState();
  const doc = createDoc('p');
  doc.apply(randomTreeOps(r, n, 1, st), { origin: 'local', client: 1 });
  for (let b = 0; b < 300; b++) {
    const ctx = genContext(doc);
    const client = 1 + Math.floor(r() * 3);
    doc.apply([randomOp(r, doc, st, client, ctx), randomOp(r, doc, st, client, ctx)], { origin: 'local', client });
  }
  return doc;
}

test('canonical snapshots are byte-stable through decode/encode', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const doc = randomDoc(seed, 200);
    doc.seq = seed * 10;
    const a = doc.encodeSnapshot();
    const d2 = decodeSnapshot('p', a);
    loadTombstones(d2, doc.encodeStructure()); // tombstones live in the structure section only
    assert.equal(d2.seq, doc.seq);
    assert.equal(d2.nodeCount, doc.nodeCount);
    assert.ok(bytesEqual(d2.encodeSnapshot(), a), `seed ${seed}`);
    assert.ok(bytesEqual(d2.encodeStructure(), doc.encodeStructure()), `seed ${seed}: structure`);
  }
});

test('empty page bytes equal a fresh doc', () => {
  assert.ok(bytesEqual(emptyPageSnapshot(), createDoc('x').encodeSnapshot()));
  assert.ok(bytesEqual(emptyPageStructure(), createDoc('x').encodeStructure()));
  assert.equal(decodeSnapshot('x', emptyPageSnapshot()).nodeCount, 1);
});

test('structure section round-trips and loads an index with the same nodes', () => {
  const doc = randomDoc(5, 400);
  const s = decodeStructure(doc.encodeStructure());
  assert.equal(s.ids.length, doc.nodeCount);
  for (let i = 0; i < s.ids.length; i++) {
    const h = doc.handleOf(s.ids[i]);
    assert.ok(h >= 0);
    assert.equal(s.kind[i], doc.kindAt(h));
    const p = doc.parentOf(s.ids[i]);
    assert.equal(s.parent[i] < 0 ? -1 : s.ids[s.parent[i]], p);
  }
  const idx = structIndexFactory.fromStructure(doc.encodeStructure());
  assert.equal(idx.nodeCount, doc.nodeCount);
  assert.equal(idx.bytes >= doc.nodeCount * 14, true);
});

test('corrupt snapshots and structures throw only CodecError / StructureError', () => {
  const r = rng(11);
  const good = randomDoc(3, 150).encodeSnapshot();
  const goodS = createDoc('p').encodeStructure();
  let thrown = 0;
  for (let i = 0; i < 4000; i++) {
    const b = good.slice(0, r() < 0.3 ? Math.floor(r() * good.length) : good.length);
    for (let k = 0; k < 1 + Math.floor(r() * 4); k++) b[Math.floor(r() * b.length)] = Math.floor(r() * 256);
    try {
      const d = decodeSnapshot('p', b);
      d.encodeSnapshot();
    } catch (e) {
      thrown++;
      assert.ok(e instanceof CodecError, `unexpected ${(e as Error).name}: ${(e as Error).message}`);
    }
    const s = goodS.slice(0, Math.floor(r() * goodS.length));
    assert.throws(() => decodeStructure(s), StructureError);
  }
  assert.ok(thrown > 3000);
});

test('scanBatch framing fails exactly when shared readOps throws (fuzz)', () => {
  const r = rng(21);
  const st = newGenState();
  const doc = createDoc('p');
  doc.apply(randomTreeOps(r, 100, 1, st), { origin: 'local', client: 1 });
  const ctx = genContext(doc);
  const scan = createBatchScan(2, 2);
  let protocolErrors = 0;
  for (let i = 0; i < 20000; i++) {
    const ops: Op[] = [];
    for (let k = 0; k < 1 + Math.floor(r() * 4); k++) ops.push(randomOp(r, doc, st, 1, ctx));
    const w = new ByteWriter();
    writeOps(w, ops);
    const bytes = w.finish();
    const m = r();
    let b = bytes;
    if (m < 0.3) b = bytes.slice(0, Math.floor(r() * bytes.length));
    else if (m < 0.8) {
      b = bytes.slice();
      for (let k = 0; k < 1 + Math.floor(r() * 3); k++) b[Math.floor(r() * b.length)] = Math.floor(r() * 256);
    }
    let refOk = true;
    try {
      const rd = new ByteReader(b);
      readOps(rd);
      if (rd.remaining !== 0) refOk = false;
    } catch {
      refOk = false;
    }
    const res = scanBatch(b, 0, b.length, 1, scan);
    assert.equal(res.ok, refOk, `case ${i}`);
    if (!refOk) protocolErrors++;
  }
  assert.ok(protocolErrors > 5000);
});

test('scanBatch offsets slice accepted ops verbatim', () => {
  const ops: Op[] = [
    { k: OpKind.CREATE, id: makeNodeId(2, 1), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a0', props: [{ p: Prop.X, v: 1 }] },
    { k: OpKind.SET, id: makeNodeId(2, 1), props: [{ p: Prop.W, v: -1 }] },
    { k: OpKind.DELETE, ids: [makeNodeId(2, 1)] },
  ];
  const w = new ByteWriter();
  w.u8(9); // pretend frame header byte before the op list
  writeOps(w, ops);
  const bytes = w.finish();
  const scan = createBatchScan();
  assert.ok(scanBatch(bytes, 1, bytes.length, 2, scan).ok);
  assert.deepEqual(Array.from(scan.verdict.subarray(0, 3)), [0, 7, 0]);
  const out = new ByteWriter();
  out.varuint(2);
  for (const i of [0, 2]) out.raw(bytes.subarray(scan.offset[i], scan.offset[i] + scan.length[i]));
  const back = readOps(new ByteReader(out.finish()));
  assert.deepEqual(back, [ops[0], ops[2]]);
});

test('scanBatch allocates nothing per call after warm-up', () => {
  const big: Op[] = [];
  for (let i = 0; i < 1000; i++) big.push({ k: OpKind.SET, id: makeNodeId(4, i + 1), props: [{ p: Prop.X, v: i + 0.5 }, { p: Prop.Y, v: i * 2 }] });
  const mixed: Op[] = [
    { k: OpKind.SET, id: makeNodeId(4, 7), props: [{ p: Prop.X, v: 1.5 }] },
    { k: OpKind.CREATE, id: makeNodeId(4, 5000), kind: NodeKind.TEXT, parent: ROOT_ID, key: 'a0', props: [{ p: Prop.TEXT, v: 'hello' }] },
    { k: OpKind.DELETE, ids: [makeNodeId(4, 1), makeNodeId(4, 2)] },
  ];
  const run = (ops: Op[], warm: number, calls: number) => {
    const w = new ByteWriter();
    writeOps(w, ops);
    const bytes = w.finish();
    const scan = createBatchScan();
    for (let i = 0; i < warm; i++) scanBatch(bytes, 0, bytes.length, 4, scan);
    const before = v8.getHeapStatistics().total_allocated_bytes;
    for (let i = 0; i < calls; i++) scanBatch(bytes, 0, bytes.length, 4, scan);
    return (v8.getHeapStatistics().total_allocated_bytes - before) / calls;
  };
  // big ids (above the Smi range) mixed with other op kinds used to box one HeapNumber per op
  const perOp = run([...big, mixed[2]], 3000, 3000) / 1001;
  assert.ok(perOp < 0.5, `${perOp.toFixed(3)} bytes allocated per op`);
  // the counter has allocation-buffer granularity: average over many small calls
  const perCall = run(mixed, 20000, 300000);
  assert.ok(perCall < 4, `${perCall.toFixed(3)} bytes allocated per call`);
});

test('scanBatch: an unknown F32_ARRAY prop longer than the message is a framing error (as in readOps)', () => {
  // SET id=1, one unknown prop 200 of type F32_ARRAY claiming 1,000 floats with 3 bytes left
  const bytes = Uint8Array.from([1, 2, 1, 1, 200, 1, 10, 0xe8, 0x07, 4, 4, 1]);
  assert.throws(() => readOps(new ByteReader(bytes)));
  assert.equal(scanBatch(bytes, 0, bytes.length, 1, createBatchScan()).ok, false);
});

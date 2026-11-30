// Rule equivalence (WP-A acceptance): ScanBatch + StructIndex verdicts == DocCore local verdicts on
// 100K random batches over random documents, with replicas applying the accepted ops as 'sequenced'
// and staying byte-identical (determinism), index reloads from the structure section and merges.

import assert from 'node:assert/strict';
import test from 'node:test';
import { ByteWriter, writeOps, type Op } from '@linorahq/shared';
import { createBatchScan, createDoc, decodeBlock, decodeSnapshot, loadTombstones, scanBatch, structIndexFactory } from '../src/index.ts';
import { bytesEqual, genContext, newGenState, randomOp, randomTreeOps, rng } from './helpers.ts';

const BATCHES = Number(process.env.LINORA_DOC_EQ_BATCHES ?? 100_000);

test(`ScanBatch + StructIndex == DocCore verdicts on ${BATCHES} random batches`, () => {
  const r = rng(20261127);
  const st = newGenState();
  const doc = createDoc('page');
  const replica = createDoc('page', { trackChanges: false });
  let index = structIndexFactory.empty();
  const scan = createBatchScan(4, 4);
  // seed a tree so batches have something to hit
  const seed = randomTreeOps(r, 200, 1, st);
  const seedRes = doc.apply(seed, { origin: 'local', client: 1 });
  assert.equal(seedRes.rejected.length, 0);
  replica.apply(seed, { origin: 'sequenced', client: 1 });
  doc.seq = replica.seq = 1;
  index = structIndexFactory.fromStructure(doc.encodeStructure());

  let ctx = genContext(doc);
  let checkedOps = 0;
  let rejectedOps = 0;
  let foreignRestores = 0;
  let maxNodes = 0;
  let bulkGeometry = 0;
  const reasons = new Map<number, number>();
  for (let b = 0; b < BATCHES; b++) {
    const client = 1 + Math.floor(r() * 4);
    const n = 1 + Math.floor(r() * 6);
    const ops: Op[] = [];
    for (let i = 0; i < n; i++) ops.push(randomOp(r, doc, st, client, ctx));
    const w = new ByteWriter();
    writeOps(w, ops);
    const bytes = w.finish();
    const res = scanBatch(bytes, 0, bytes.length, client, scan);
    assert.ok(res.ok, `batch ${b}: framing failed`);
    index.check(scan);
    const local = doc.apply(ops, { origin: 'local', client, inverse: true });
    const expected = new Uint8Array(n);
    for (const rj of local.rejected) expected[rj.index] = rj.reason;
    for (let i = 0; i < n; i++) {
      if (scan.verdict[i] !== expected[i]) {
        assert.fail(`batch ${b} op ${i} (${JSON.stringify(ops[i], (_k, v) => (v instanceof Uint8Array ? `<${v.length} bytes>` : v))}): index ${scan.verdict[i]} vs doc ${expected[i]}`);
      }
      if (expected[i]) {
        rejectedOps++;
        reasons.set(expected[i], (reasons.get(expected[i]) ?? 0) + 1);
      }
    }
    checkedOps += n;
    const accepted = ops.filter((_op, i) => expected[i] === 0);
    for (const op of accepted) if (op.k === 6 || op.k === 7) bulkGeometry++;
    for (const op of accepted) if (op.k === 5 && (decodeBlock(op.block).nodes[0].id - (decodeBlock(op.block).nodes[0].id % 2 ** 29)) / 2 ** 29 !== client) foreignRestores++;
    if (doc.nodeCount > maxNodes) maxNodes = doc.nodeCount;
    if (accepted.length > 0) {
      const rep = replica.apply(accepted, { origin: 'sequenced', client });
      assert.equal(rep.rejected.length, 0, `batch ${b}: replica rejected server-accepted ops`);
      doc.seq++;
      replica.seq++;
      // remember DELETE inverses so any client may try to undo them later
      for (const op of local.inverse ?? []) if (op.k === 5 && st.restores.length < 400) st.restores.push(op);
      ctx = genContext(doc);
    }
    if (b % 2000 === 1999) {
      assert.ok(bytesEqual(doc.encodeSnapshot(), replica.encodeSnapshot()), `batch ${b}: replica diverged`);
      doc.drainChanges();
    }
    if (b % 7000 === 6999) {
      // reload the index from the structure section (as after eviction) and the doc from its
      // snapshot + previous tombstones (as the compactor does)
      const structure = doc.encodeStructure();
      index = structIndexFactory.fromStructure(structure);
      const snap = doc.encodeSnapshot();
      const reloaded = decodeSnapshot('page', snap);
      loadTombstones(reloaded, structure);
      assert.ok(bytesEqual(reloaded.encodeSnapshot(), snap));
    }
    if (b % 5000 === 2499) (index as unknown as { merge(): void }).merge();
  }
  // every reason the generator aims for was exercised
  for (const reason of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) assert.ok((reasons.get(reason) ?? 0) > 0, `reason ${reason} never produced`);
  assert.ok(checkedOps > BATCHES * 3);
  if (BATCHES >= 10000) assert.ok(foreignRestores > 50, `only ${foreignRestores} restores of other clients' nodes were accepted`);
  if (BATCHES >= 10000) assert.ok(bulkGeometry > BATCHES / 10, `only ${bulkGeometry} TRANSFORM / SET_GEOMETRY ops were accepted`);
  process.stdout.write(`# ops ${checkedOps}, rejected ${rejectedOps}, accepted bulk geometry ${bulkGeometry}, foreign restores ${foreignRestores}, max nodes ${maxNodes}, final ${doc.nodeCount}, tombstones ${doc.tombs.size}\n`);
  assert.ok(rejectedOps > checkedOps * 0.05);
});

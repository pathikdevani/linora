// RESTORE and tombstones (ADR 0101): the coordinator's four cases, on DocCore and on the server path
// (ScanBatch + StructIndex), plus retention GC and structure-section carry-over.

import assert from 'node:assert/strict';
import test from 'node:test';
import { ByteWriter, NodeKind, OpKind, Prop, ROOT_ID, Reject, makeNodeId, writeOps, type Op } from '@linorahq/shared';
import { createBatchScan, createDoc, scanBatch, structIndexFactory } from '../src/index.ts';
import { TOMBSTONE_RETAIN_SEQS } from '../src/rules.ts';
import { bytesEqual } from './helpers.ts';
import type { Doc } from '../src/doc.ts';

/** Snapshot bytes at seq 0 (the header carries seq, which advances with every batch here). */
function state(doc: Doc): Uint8Array {
  const seq = doc.seq;
  doc.seq = 0;
  const b = doc.encodeSnapshot();
  doc.seq = seq;
  return b;
}

const ALICE = 5;
const BOB = 6;
const frame = makeNodeId(ALICE, 1);
const child = makeNodeId(ALICE, 2);

/** One page on a "server" (index) and a replica doc, both fed the same accepted batches. */
function world() {
  const doc = createDoc('p');
  let index = structIndexFactory.empty();
  const scan = createBatchScan();
  const send = (client: number, ops: Op[]) => {
    const w = new ByteWriter();
    writeOps(w, ops);
    const bytes = w.finish();
    assert.ok(scanBatch(bytes, 0, bytes.length, client, scan).ok);
    index.check(scan);
    const local = doc.apply(ops, { origin: 'local', client, inverse: true });
    const verdicts = Array.from(scan.verdict.subarray(0, scan.count));
    const expect = new Array(ops.length).fill(0);
    for (const r of local.rejected) expect[r.index] = r.reason;
    assert.deepEqual(verdicts, expect, 'index and doc disagree');
    if (verdicts.some((v) => v === 0)) doc.seq++;
    return { verdicts, inverse: local.inverse ?? [] };
  };
  const reload = () => {
    index = structIndexFactory.fromStructure(doc.encodeStructure());
  };
  return { doc, send, reload, index: () => index };
}

function seed(send: (c: number, ops: Op[]) => { verdicts: number[] }) {
  return send(ALICE, [
    { k: OpKind.CREATE, id: frame, kind: NodeKind.FRAME, parent: ROOT_ID, key: 'a0', props: [{ p: Prop.W, v: 100 }, { p: Prop.NAME, v: 'Card' }] },
    { k: OpKind.CREATE, id: child, kind: NodeKind.RECT, parent: frame, key: 'a0', props: [{ p: Prop.FILL, v: 0xff0000ff }] },
  ]);
}

test("restoring another user's deleted node is accepted (doc and index)", () => {
  const w = world();
  seed(w.send);
  const before = state(w.doc);
  const del = w.send(BOB, [{ k: OpKind.DELETE, ids: [frame] }]);
  assert.deepEqual(del.verdicts, [0]);
  assert.equal(del.inverse.length, 1);
  assert.equal(del.inverse[0].k, OpKind.RESTORE);
  const res = w.send(BOB, del.inverse);
  assert.deepEqual(res.verdicts, [0]);
  assert.ok(bytesEqual(state(w.doc), before), 'restore brings back the exact subtree');
  // also after the index was reloaded from the structure section between delete and restore
  const del2 = w.send(BOB, [{ k: OpKind.DELETE, ids: [frame] }]);
  w.reload();
  assert.deepEqual(w.send(BOB, del2.inverse).verdicts, [0]);
  // and after a merge turned the dead slots into the compact tombstone list
  const del3 = w.send(BOB, [{ k: OpKind.DELETE, ids: [frame] }]);
  (w.index() as unknown as { merge(): void }).merge();
  assert.deepEqual(w.send(BOB, del3.inverse).verdicts, [0]);
});

test('restoring a foreign id that was never deleted is rejected; own ids are fine', () => {
  const w = world();
  seed(w.send);
  const del = w.send(ALICE, [{ k: OpKind.DELETE, ids: [child] }]);
  const restore = del.inverse[0];
  // forge: Bob restores Alice's never-deleted counter 50
  const forged = { ...restore, block: restore.k === OpKind.RESTORE ? restore.block.slice() : new Uint8Array() } as Op;
  if (forged.k === OpKind.RESTORE) {
    // id column starts at byte 3 (version, n=1, rootParent varuint): rewrite id = makeNodeId(ALICE, 50)
    const ops: Op[] = [{ k: OpKind.RESTORE, block: rebuildWithId(forged.block, makeNodeId(ALICE, 50)) }];
    assert.deepEqual(w.send(BOB, ops).verdicts, [Reject.FOREIGN_ID]);
    // Alice may "restore" her own never-deleted counter (it is a fresh create in her id space)
    assert.deepEqual(w.send(ALICE, ops).verdicts, [0]);
  }
});

test('restoring after the tombstone left the retention window is rejected', () => {
  const w = world();
  seed(w.send);
  const del = w.send(BOB, [{ k: OpKind.DELETE, ids: [frame] }]);
  // advance the page by more than the retention window, then compact (structure section GC)
  w.doc.seq += TOMBSTONE_RETAIN_SEQS + 1;
  w.reload();
  assert.deepEqual(w.send(BOB, del.inverse).verdicts, [Reject.FOREIGN_ID]);
  // the structure section dropped the expired tombstones
  const s = w.doc.encodeStructure();
  assert.ok(s.length < 60, 'expired tombstones are not written');
});

test('concurrent edit to the deleted subtree: rejected, and the restore brings back pre-delete values', () => {
  const w = world();
  seed(w.send);
  const before = state(w.doc);
  const del = w.send(BOB, [{ k: OpKind.DELETE, ids: [frame] }]);
  // Alice edited the child concurrently; sequenced after the delete it finds nothing
  assert.deepEqual(w.send(ALICE, [{ k: OpKind.SET, id: child, props: [{ p: Prop.FILL, v: 0xff00ff00 }] }]).verdicts, [Reject.NODE_MISSING]);
  // and a create under the deleted frame is rejected too
  assert.deepEqual(w.send(ALICE, [{ k: OpKind.CREATE, id: makeNodeId(ALICE, 9), kind: NodeKind.RECT, parent: frame, key: 'a5', props: [] }]).verdicts, [Reject.PARENT_MISSING]);
  assert.deepEqual(w.send(BOB, del.inverse).verdicts, [0]);
  assert.ok(bytesEqual(state(w.doc), before));
  // a second restore of the same subtree conflicts with the live nodes
  assert.deepEqual(w.send(BOB, del.inverse).verdicts, [Reject.NODE_EXISTS]);
});

test('restore of a child whose parent is still deleted is rejected until the parent is back', () => {
  const w = world();
  seed(w.send);
  const delChild = w.send(BOB, [{ k: OpKind.DELETE, ids: [child] }]);
  const delFrame = w.send(BOB, [{ k: OpKind.DELETE, ids: [frame] }]);
  assert.deepEqual(w.send(BOB, delChild.inverse).verdicts, [Reject.PARENT_MISSING]);
  assert.deepEqual(w.send(BOB, delFrame.inverse).verdicts, [0]);
  assert.deepEqual(w.send(BOB, delChild.inverse).verdicts, [0]);
});

/** Rewrites the single node id of a 1-node block (test forging only). */
function rebuildWithId(block: Uint8Array, newId: number): Uint8Array {
  // block = 1, n=1, rootParent varuint, id varuint, ...
  let p = 2;
  while (block[p] & 0x80) p++;
  p++;
  const idStart = p;
  while (block[p] & 0x80) p++;
  p++;
  const w = new ByteWriter();
  w.raw(block.subarray(0, idStart));
  w.varuint(newId);
  w.raw(block.subarray(p));
  return w.finish();
}

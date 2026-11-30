// Catch-up after subscribe(sinceSeq): ring tails, Postgres tails across a restart (no gaps, no duplicates while
// live batches keep committing), snapshot_stale, and structural index loading from snapshot structure sections.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { MsgTag, NodeKind, OpKind, Prop, Reject, ROOT_ID, makeNodeId, type Op } from '@linorahq/shared';
import { createTestDatabase, databaseUnavailable } from '@linorahq/server-common/testing';
import { connect, seedTenant, sleep, startHarness, key } from './helpers.ts';

const skip = await databaseUnavailable();
const rect = (client: number, n: number, parent = ROOT_ID): Op => ({ k: OpKind.CREATE, id: makeNodeId(client, n), kind: NodeKind.RECT, parent, key: key(n), props: [] });

test('ring tail: BROADCASTs after sinceSeq, then synced at the head', { skip: skip ?? false }, async () => {
  const h = await startHarness();
  try {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const { room } = await a.subscribe(t.pageId);
    for (let i = 1; i <= 5; i++) a.sendOps(room, i, [rect(a.clientId, i)]);
    for (let i = 1; i <= 5; i++) await a.ack(room, i);
    const b = await connect(h, t);
    const sub = b.subscribe(t.pageId, 2);
    const seqs: number[] = [];
    for (let i = 0; i < 3; i++) seqs.push((await b.bin(MsgTag.BROADCAST)).seq);
    const { synced } = await sub;
    assert.deepEqual(seqs, [3, 4, 5]);
    assert.equal(synced.seq, 5);
    await a.close();
    await b.close();
  } finally {
    await h.close();
  }
});

test('Postgres tail after a restart: consecutive seqs, no gaps or duplicates while a writer keeps committing; snapshot_stale', { skip: skip ?? false }, async () => {
  const db = await createTestDatabase();
  try {
    const h1 = await startHarness({}, { db });
    const t = await seedTenant(db, 'editor');
    const a = await connect(h1, t);
    const r1 = await a.subscribe(t.pageId);
    for (let i = 1; i <= 30; i++) a.sendOps(r1.room, i, [rect(a.clientId, i)]);
    for (let i = 1; i <= 30; i++) await a.ack(r1.room, i);
    await h1.close();

    const h2 = await startHarness({}, { db });
    const w = await connect(h2, t);
    const rw = await w.subscribe(t.pageId, 30);
    let n = 100;
    let writing = true;
    const writer = (async () => {
      while (writing) {
        n++;
        w.sendOps(rw.room, n, [rect(w.clientId, n)]);
        await w.ack(rw.room, n);
      }
    })();
    await sleep(20);
    const b = await connect(h2, t);
    const subP = b.subscribe(t.pageId, 0);
    const { synced } = await subP;
    await sleep(100);
    writing = false;
    await writer;
    await sleep(100);
    const seqs = b.inbox.filter((m) => m.kind === 'bin' && m.msg.tag === MsgTag.BROADCAST).map((m) => (m.kind === 'bin' && m.msg.tag === MsgTag.BROADCAST ? m.msg.seq : 0));
    assert.ok(synced.seq >= 30);
    assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => i + 1), 'tail + live = 1..head without gaps or duplicates');
    assert.ok(seqs.length > 30, 'live batches continued after the tail');

    // retention removed seq 1..10: an older sinceSeq must refetch the snapshot
    await db.sql`delete from page_ops where page_id = ${t.pageId} and seq <= 10`;
    await h2.close();
    const h3 = await startHarness({}, { db });
    const c = await connect(h3, t);
    await assert.rejects(c.subscribe(t.pageId, 3), /snapshot_stale/);
    const ok = await c.subscribe(t.pageId, 10);
    assert.ok(ok.synced.seq > 10);
    await c.close();
    await h3.close();
  } finally {
    await db.drop();
  }
});

/** CFST structure section: magic, format u16, seq varuint, n varuint, ids f64 asc, parent slot i32, kind u8. */
function structure(seq: number, nodes: { id: number; parent: number; kind: number }[]): Buffer {
  const sorted = [...nodes].sort((x, y) => x.id - y.id);
  const slot = new Map(sorted.map((n, i) => [n.id, i]));
  const head = Buffer.from([0x43, 0x46, 0x53, 0x54, 1, 0, seq, sorted.length]);
  const body = Buffer.alloc(sorted.length * 13);
  sorted.forEach((n, i) => {
    body.writeDoubleLE(n.id, i * 8);
    body.writeInt32LE(n.parent < 0 ? -1 : slot.get(n.parent)!, sorted.length * 8 + i * 4);
    body.writeUInt8(n.kind, sorted.length * 12 + i);
  });
  return Buffer.concat([head, body]);
}

test('structural index loads from the snapshot structure section (Postgres chunks and blob store) plus the journal tail', { skip: skip ?? false }, async () => {
  const h = await startHarness();
  try {
    for (const where of ['chunks', 'blob'] as const) {
      const t = await seedTenant(h.db, 'editor');
      const frame = makeNodeId(0, 7);
      const raw = structure(0, [
        { id: ROOT_ID, parent: -1, kind: NodeKind.PAGE },
        { id: frame, parent: ROOT_ID, kind: NodeKind.FRAME },
        { id: makeNodeId(0, 8), parent: frame, kind: NodeKind.TEXT },
      ]);
      const gz = gzipSync(raw);
      const blobKey = where === 'blob' ? `pages/${t.pageId}/0.snap.gz` : null;
      await h.db.sql`insert into page_snapshots (page_id, seq, format, codec, rules_version, node_count, raw_bytes, stored_bytes, struct_bytes, blob_key, content_hash)
                     values (${t.pageId}, 0, 1, 1, 2, 3, 0, 0, ${gz.length}, ${blobKey}, ${createHash('sha256').update(raw).digest()})`;
      if (where === 'chunks') {
        await h.db.sql`insert into page_snapshot_chunks (page_id, seq, part, idx, data) values (${t.pageId}, 0, 1, 0, ${gz})`;
      } else {
        mkdirSync(join(h.cfg.server.blobDir, 'pages', t.pageId), { recursive: true });
        writeFileSync(join(h.cfg.server.blobDir, 'pages', t.pageId, '0.struct.gz'), gz);
      }
      const a = await connect(h, t);
      const { room } = await a.subscribe(t.pageId);
      a.sendOps(room, 1, [
        rect(a.clientId, 1, frame), // parent from the snapshot
        rect(a.clientId, 2, makeNodeId(0, 8)), // text cannot contain
        { k: OpKind.SET, id: makeNodeId(0, 8), props: [{ p: Prop.FONT_SIZE, v: 20 }] },
        { k: OpKind.SET, id: frame, props: [{ p: Prop.FONT_SIZE, v: 20 }] }, // not applicable to frames
        { k: OpKind.SET, id: makeNodeId(0, 9), props: [{ p: Prop.X, v: 1 }] },
      ]);
      const ack = await a.ack(room, 1);
      assert.deepEqual(ack.rejected, [
        { index: 1, reason: Reject.BAD_PARENT },
        { index: 3, reason: Reject.NOT_ALLOWED },
        { index: 4, reason: Reject.NODE_MISSING },
      ], where);
      await a.close();
    }
  } finally {
    await h.close();
  }
});

test('index reload replays the journal tail on top of the structure section', { skip: skip ?? false }, async () => {
  const db = await createTestDatabase();
  try {
    const h1 = await startHarness({}, { db });
    const t = await seedTenant(db, 'editor');
    const a = await connect(h1, t);
    const { room } = await a.subscribe(t.pageId);
    const f = makeNodeId(a.clientId, 1);
    a.sendOps(room, 1, [{ k: OpKind.CREATE, id: f, kind: NodeKind.FRAME, parent: ROOT_ID, key: 'a0', props: [] }]);
    await a.ack(room, 1);
    a.sendOps(room, 2, [{ k: OpKind.DELETE, ids: [f] }]);
    await a.ack(room, 2);
    const grant = a.clientGrant;
    await h1.close();
    const h2 = await startHarness({}, { db });
    const b = await connect(h2, t);
    const r = await b.subscribe(t.pageId, 2);
    b.sendOps(r.room, 1, [rect(b.clientId, 5, f)]); // parent deleted in the journal tail
    assert.deepEqual((await b.ack(r.room, 1)).rejected, [{ index: 0, reason: Reject.PARENT_MISSING }]);
    void grant;
    await b.close();
    await h2.close();
  } finally {
    await db.drop();
  }
});

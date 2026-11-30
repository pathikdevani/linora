// Materialization correctness, compaction byte-stability, tombstone carry-forward, retention, leases and the
// compactor loop, against a per-run Postgres database (ADR 0018).

import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { decodeStructure, structIndexFactory, createBatchScan, scanBatch, nKeysBetween } from '@linorahq/doc';
import { createTestDatabase, databaseUnavailable, type TestDatabase } from '@linorahq/server-common/testing';
import { NodeKind, OpKind, Prop, ROOT_ID, makeNodeId, type Op } from '@linorahq/shared';
import { BlobStore } from '../src/blob.ts';
import { compactPage } from '../src/compactor/compact.ts';
import { Compactor } from '../src/compactor/compactor.ts';
import { runCleanup } from '../src/compactor/cleanup.ts';
import { claimPage, SnapshotWriter } from '../src/compactor/writes.ts';
import { materialize } from '../src/materialize.ts';
import { Store } from '../src/store.ts';
import { compactorConfig, encodeOps, hex, journal, OpGen, quietLog, seedTenant, addPage, type Batch, type Tenant } from './helpers.ts';

const skip = await databaseUnavailable();
let db: TestDatabase;
let blobDir: string;
let store: Store;

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  blobDir = mkdtempSync(join(tmpdir(), 'linora-dw-blobs-'));
  store = new Store(db.sql, new BlobStore(blobDir), 1 << 30);
});
after(async () => {
  if (db) await db.drop();
});

const writer = (kind: 'blob' | 'pg' = 'blob') => new SnapshotWriter(db.sql, new BlobStore(blobDir), kind);

test('materialize: snapshot + journal == replaying the journal (random ops, 3 clients)', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const gen = new OpGen(t.pageId, 7);
  const batches = gen.batches(600, 6);
  await journal(db, t, batches);
  const m = await materialize(store, t.pageId, { trackChanges: false, tombstones: false });
  assert.equal(m.doc.seq, 600);
  assert.equal(m.stats.rows, 600);
  assert.equal(m.stats.gaps, 0);
  assert.equal(m.doc.nodeCount, gen.ref.nodeCount);
  assert.equal(hex(m.doc.encodeSnapshot()), hex(gen.ref.encodeSnapshot()));
  // every op kind was exercised
  const kinds = new Set(batches.flatMap((b) => b.ops.map((o) => o.k)));
  for (const k of [OpKind.CREATE, OpKind.SET, OpKind.DELETE, OpKind.CREATE_BULK, OpKind.RESTORE]) assert.ok(kinds.has(k), `op kind ${k} generated`);
});

test('compaction equivalence: S0->S1->S2 equals S0->S2 and the reference (content hash, structure bytes)', { skip: skip ?? false }, async () => {
  const a = await seedTenant(db);
  const bPage = await addPage(db, a);
  const gen = new OpGen(a.pageId, 11);
  const batches = gen.batches(800, 6);
  await journal(db, a, batches);
  await journal(db, a, batches, { pageId: bPage });

  // page A in two steps (blob store), page B in one step (Postgres chunks)
  const r1 = await compactPage(store, writer('blob'), a.pageId, { until: 350 });
  assert.ok(r1 && r1.saved && r1.seq === 350);
  const r2 = await compactPage(store, writer('blob'), a.pageId);
  assert.ok(r2 && r2.saved && r2.seq === 800 && r2.fromSeq === 350);
  const rb = await compactPage(store, writer('pg'), bPage);
  assert.ok(rb && rb.saved && rb.seq === 800 && rb.fromSeq === 0);

  assert.equal(r2.contentHash, rb.contentHash, 'two-step and one-step compaction give the same snapshot');
  assert.equal(r2.contentHash, hex(gen.ref.encodeSnapshot()), 'compacted snapshot equals the reference replay');
  const sa = await store.structureBytes(a.pageId, (await store.latestSnapshot(a.pageId))!);
  const sb = await store.structureBytes(bPage, (await store.latestSnapshot(bPage))!);
  assert.equal(hex(sa), hex(sb), 'structure sections (incl. tombstones) identical');
  assert.equal(hex(sa), hex(gen.ref.encodeStructure()));

  // stored rows are what readers expect
  const [row] = await db.sql<{ content_hash: Buffer; node_count: number; blob_key: string | null }[]>`
    select content_hash, node_count, blob_key from page_snapshots where page_id = ${a.pageId} and seq = 800`;
  assert.equal(row.content_hash.toString('hex'), r2.contentHash);
  assert.equal(row.node_count, gen.ref.nodeCount);
  assert.equal(row.blob_key, `pages/${a.pageId}/800.snap.gz`);
  assert.ok(existsSync(join(blobDir, `pages/${a.pageId}/800.struct.gz`)));
  const [pg] = await db.sql<{ snapshot_seq: string; node_count: number; tail_ops: number }[]>`select snapshot_seq, node_count, tail_ops from pages where id = ${a.pageId}`;
  assert.equal(Number(pg.snapshot_seq), 800);
  assert.equal(pg.node_count, gen.ref.nodeCount);
  assert.equal(pg.tail_ops, 0, 'tail counter drained by the compacted ops');

  // a re-run finds nothing to do; a duplicate save is a no-op
  assert.equal(await compactPage(store, writer(), a.pageId), null);
  // materializing from the new snapshot gives the same doc
  const m = await materialize(store, a.pageId, { trackChanges: false, tombstones: true });
  assert.equal(m.snapshot.seq, 800);
  assert.equal(hex(m.doc.encodeSnapshot()), r2.contentHash);
});

test('tombstones are carried forward across compactions and keep RESTORE of foreign ids valid', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const gen = new OpGen(t.pageId, 23);
  const b1 = gen.batches(200, 4);
  // client 1 creates a frame with a child; client 2 deletes it (tombstones) before the first compaction
  const ref = gen.ref;
  const frameId = 1 * 2 ** 29 + 900_001;
  const childId = 1 * 2 ** 29 + 900_002;
  const create = { k: OpKind.CREATE, id: frameId, kind: 9, parent: 0, key: ref.keyBetween(0, ref.idOf(ref.lastChild(0)), null), props: [] } as const;
  ref.apply([create as never], { origin: 'local', client: 1 });
  const child = { k: OpKind.CREATE, id: childId, kind: 0, parent: frameId, key: 'a0', props: [] } as const;
  ref.apply([child as never], { origin: 'local', client: 1 });
  ref.seq = 201;
  const del = ref.apply([{ k: OpKind.DELETE, ids: [frameId] }], { origin: 'local', client: 2, inverse: true });
  assert.equal(del.rejected.length, 0);
  ref.seq = 202;
  gen.seq = 202;
  const restoreOps = del.inverse!;
  assert.equal(restoreOps[0].k, OpKind.RESTORE);
  await journal(db, t, [...b1, { seq: 201, client: 1, ops: [create as never, child as never] }, { seq: 202, client: 2, ops: [{ k: OpKind.DELETE, ids: [frameId] }] }]);

  const r1 = await compactPage(store, writer(), t.pageId);
  assert.ok(r1 && r1.seq === 202);
  const s1 = decodeStructure(await store.structureBytes(t.pageId, (await store.latestSnapshot(t.pageId))!));
  assert.ok(s1.tombIds.includes(frameId) && s1.tombIds.includes(childId), 'deleted subtree is tombstoned in the structure section');

  // more edits, then a second compaction: the old tombstones must still be there
  const b2 = gen.batches(100, 4).map((b) => b);
  await journal(db, t, b2);
  const r2 = await compactPage(store, writer(), t.pageId);
  assert.ok(r2 && r2.seq === 302);
  const s2bytes = await store.structureBytes(t.pageId, (await store.latestSnapshot(t.pageId))!);
  const s2 = decodeStructure(s2bytes);
  assert.ok(s2.tombIds.includes(frameId) && s2.tombIds.includes(childId), 'tombstones carried forward (loadTombstones)');
  const age = s2.tombAge[s2.tombIds.indexOf(frameId)];
  assert.equal(age, 302 - 201, 'tombstone age measured from the original delete seq');
  assert.equal(hex(s2bytes), hex(gen.ref.encodeStructure()));

  // the realtime index loaded from S2 accepts client 3's RESTORE of client 1's ids (tombstone rule)
  const idx = structIndexFactory.fromStructure(s2bytes);
  const payload = encodeOps(restoreOps);
  const scan = createBatchScan();
  assert.equal(scanBatch(payload, 0, payload.length, 3, scan).ok, true);
  assert.equal(scan.verdict[0], 0);
  idx.check(scan);
  assert.equal(scan.verdict[0], 0, 'RESTORE of a carried-forward tombstone accepted');
});

test('retention keeps the newest 3 (+ daily) snapshots, removes blobs, prunes old journal rows', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const gen = new OpGen(t.pageId, 5);
  const w = writer();
  const old = new Date(Date.now() - 8 * 86_400_000);
  for (let round = 0; round < 5; round++) {
    await journal(db, t, gen.batches(20, 3), { createdAt: round < 3 ? old : new Date() });
    const r = await compactPage(store, w, t.pageId);
    assert.ok(r?.saved);
    await w.applyRetention(t.pageId);
  }
  const snaps = await db.sql<{ seq: string; blob_key: string | null }[]>`select seq, blob_key from page_snapshots where page_id = ${t.pageId} order by seq`;
  assert.deepEqual(snaps.map((s) => Number(s.seq)), [60, 80, 100]);
  assert.ok(!existsSync(join(blobDir, `pages/${t.pageId}/20.snap.gz`)), 'dropped snapshot blob removed');
  assert.ok(!existsSync(join(blobDir, `pages/${t.pageId}/20.struct.gz`)));
  assert.ok(existsSync(join(blobDir, `pages/${t.pageId}/60.snap.gz`)));
  const [j] = await db.sql<{ min: string; n: string }[]>`select min(seq) as min, count(*) as n from page_ops where page_id = ${t.pageId}`;
  assert.equal(Number(j.min), 61, 'journal rows covered by the oldest kept snapshot and older than 7 days are gone');
  assert.equal(Number(j.n), 40);
  // still loadable and correct
  const m = await materialize(store, t.pageId, { trackChanges: false, tombstones: true });
  assert.equal(hex(m.doc.encodeSnapshot()), hex(gen.ref.encodeSnapshot()));
});

test('leases: one claimant per page, thresholds respected, expired leases stolen', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const small = await addPage(db, t);
  const gen = new OpGen(t.pageId, 3);
  await journal(db, t, gen.batches(50, 4));
  const g2 = new OpGen(small, 4);
  await journal(db, t, g2.batches(2, 1), { pageId: small });
  const rule = { tailOps: 100, tailBytes: 1 << 30, tailAgeS: 3600, maxNodes: 1e9, leaseS: 30 };
  // only the big page qualifies by ops; others in this database may too, so claim until ours shows up
  const claimed: string[] = [];
  for (let i = 0; i < 20; i++) {
    const p = await claimPage(db.sql, 'w1', rule);
    if (!p) break;
    claimed.push(p);
  }
  assert.ok(claimed.includes(t.pageId));
  assert.ok(!claimed.includes(small), 'below every threshold: not claimed');
  // a second worker cannot take it while the lease lives
  const other: string[] = [];
  for (let i = 0; i < 20; i++) {
    const p = await claimPage(db.sql, 'w2', rule);
    if (!p) break;
    other.push(p);
  }
  assert.ok(!other.includes(t.pageId));
  // expire it: now w2 steals it
  await db.sql`update compaction_leases set leased_until = now() - interval '1 second' where page_id = ${t.pageId}`;
  const stolen: string[] = [];
  for (let i = 0; i < 20; i++) {
    const p = await claimPage(db.sql, 'w2', rule);
    if (!p) break;
    stolen.push(p);
  }
  assert.ok(stolen.includes(t.pageId));
  const [l] = await db.sql<{ worker: string }[]>`select worker from compaction_leases where page_id = ${t.pageId}`;
  assert.equal(l.worker, 'w2');
  // age rule: the small page qualifies once its first tail op is older than tailAgeS
  await db.sql`update page_ops set created_at = now() - interval '2 hours' where page_id = ${small}`;
  const aged: string[] = [];
  for (let i = 0; i < 20; i++) {
    const p = await claimPage(db.sql, 'w3', rule);
    if (!p) break;
    aged.push(p);
  }
  assert.ok(aged.includes(small), 'tail older than tailAgeS qualifies');
  await db.sql`delete from compaction_leases`;
});

/** `frames` frames of `children` rects each, one batch per frame (seq 1..frames), all by client 1. */
function framesBatches(frames: number, children: number): { batches: Batch[]; frameIds: number[] } {
  const frameKeys = nKeysBetween(null, null, frames);
  const childKeys = nKeysBetween(null, null, children);
  const batches: Batch[] = [];
  const frameIds: number[] = [];
  let n = 0;
  for (let f = 0; f < frames; f++) {
    const id = makeNodeId(1, ++n);
    frameIds.push(id);
    const ops: Op[] = [{ k: OpKind.CREATE, id, kind: NodeKind.FRAME, parent: ROOT_ID, key: frameKeys[f], props: [{ p: Prop.W, v: 400 }, { p: Prop.H, v: 300 }] }];
    for (let c = 0; c < children; c++) ops.push({ k: OpKind.CREATE, id: makeNodeId(1, ++n), kind: NodeKind.RECT, parent: id, key: childKeys[c], props: [{ p: Prop.X, v: c }] });
    batches.push({ seq: f + 1, client: 1, ops });
  }
  return { batches, frameIds };
}

/** A page whose snapshot holds 40 frames x 30 rects (1,241 nodes, seq 40), plus `tail` as seq 41. */
async function largeSnapshotPage(t: Tenant, pageId: string, tail: (frameIds: number[]) => Op[]): Promise<void> {
  const { batches, frameIds } = framesBatches(40, 30);
  await journal(db, t, batches, { pageId });
  const res = await compactPage(store, writer(), pageId);
  assert.equal(res?.nodeCount, 1241);
  await journal(db, t, [{ seq: 41, client: 1, ops: tail(frameIds) }], { pageId });
}

test('delete rule: a few bytes of DELETE that empty a large snapshot compact once the page is quiet, not after the age rule (ADR 0312)', { skip: skip ?? false }, async () => {
  await db.sql`delete from compaction_leases`;
  const t = await seedTenant(db);
  const moved = await addPage(db, t);
  // the user's case in miniature: one DELETE of every top-level frame (select all + Delete)
  await largeSnapshotPage(t, t.pageId, (frames) => [{ k: OpKind.DELETE, ids: frames }]);
  // control: same snapshot, a small tail without deletes
  await largeSnapshotPage(t, moved, (frames) => [{ k: OpKind.SET, id: frames[0], props: [{ p: Prop.X, v: 10 }] }]);
  const [p] = await db.sql<{ tail_ops: number; tail_bytes: string; tail_deletes: number; node_count: number }[]>`
    select tail_ops, tail_bytes, tail_deletes, node_count from pages where id = ${t.pageId}`;
  assert.deepEqual([p.tail_ops, p.tail_deletes, p.node_count], [1, 1, 1241]);
  assert.ok(Number(p.tail_bytes) < 1024, 'the tail is tiny: no size threshold applies');
  // production thresholds, except the delete rule's node floor scaled to the test page (20,000 -> 1,000)
  const rule = { tailOps: 20_000, tailBytes: 4 << 20, tailAgeS: 600, maxNodes: 1e9, leaseS: 30, deleteMinNodes: 1000, deleteQuietS: 2, deleteIntervalS: 30, deleteIntervalUsPerNode: 15 };
  const claims = async (r: typeof rule): Promise<string[]> => {
    const out: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = await claimPage(db.sql, 'w-del', r);
      if (!id) break;
      out.push(id);
    }
    await db.sql`delete from compaction_leases where worker = 'w-del'`;
    return out;
  };
  const age = async (lastOpS: number, snapshotS: number) => {
    await db.sql`update pages set last_op_at = now() - make_interval(secs => ${lastOpS}) where id in (${t.pageId}, ${moved})`;
    await db.sql`update page_snapshots set created_at = now() - make_interval(secs => ${snapshotS}) where page_id in (${t.pageId}, ${moved}) and seq = 40`;
  };
  // still being edited (last op just now): wait for the user to stop
  await age(0, 60);
  assert.ok(!(await claims(rule)).includes(t.pageId), 'not quiet yet');
  // quiet, but the snapshot is younger than the interval floor (30 s here)
  await age(5, 10);
  assert.ok(!(await claims(rule)).includes(t.pageId), 'newest snapshot too recent');
  // quiet, snapshot old enough, but the snapshot is below the node floor
  await age(5, 60);
  assert.ok(!(await claims({ ...rule, deleteMinNodes: 5000 })).includes(t.pageId), 'small snapshots wait for the regular rules');
  // the interval grows with the snapshot (bounded compactor share): 1,241 nodes x 0.1 s = 124 s > 60 s
  assert.ok(!(await claims({ ...rule, deleteIntervalUsPerNode: 100_000 })).includes(t.pageId), 'interval scales with node count');
  // quiet, old enough, big enough: claimed; the control page (no DELETE in its tail) is not
  const got = await claims(rule);
  assert.ok(got.includes(t.pageId), 'a DELETE tail on a large snapshot qualifies once quiet');
  assert.ok(!got.includes(moved), 'a tail without deletes still waits for the regular thresholds');
  // the compactor loop (config wiring) folds it: the page's snapshot is now the empty page, counters drained
  const c = new Compactor(compactorConfig(db, blobDir, { tailOps: 20_000, tailBytes: 4 << 20, tailAgeS: 600, deleteMinNodes: 1000, deleteIntervalS: 30 }), { sql: db.sql, log: quietLog });
  for (let i = 0; i < 20; i++) {
    const r = await c.runOnce();
    if (r === 'idle') break;
  }
  const [after] = await db.sql<{ snapshot_seq: string; node_count: number; tail_ops: number; tail_deletes: number }[]>`
    select snapshot_seq, node_count, tail_ops, tail_deletes from pages where id = ${t.pageId}`;
  assert.deepEqual([Number(after.snapshot_seq), after.node_count, after.tail_ops, after.tail_deletes], [41, 1, 0, 0]);
  const [ctl] = await db.sql<{ snapshot_seq: string; tail_deletes: number }[]>`select snapshot_seq, tail_deletes from pages where id = ${moved}`;
  assert.deepEqual([Number(ctl.snapshot_seq), ctl.tail_deletes], [40, 0], 'control page left for the age rule');
});

test('compactor loop compacts qualifying pages until the journal is folded, then idles', { skip: skip ?? false }, async () => {
  await db.sql`delete from compaction_leases`;
  const t = await seedTenant(db);
  const p2 = await addPage(db, t);
  const g1 = new OpGen(t.pageId, 31);
  const g2 = new OpGen(p2, 32);
  await journal(db, t, g1.batches(120, 5));
  await journal(db, t, g2.batches(80, 5), { pageId: p2 });
  const c = new Compactor(compactorConfig(db, blobDir), { sql: db.sql, log: quietLog });
  const run = c.run();
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows = await db.sql<{ id: string; snapshot_seq: string }[]>`select id, snapshot_seq from pages where id in (${t.pageId}, ${p2})`;
    const done = rows.every((r) => Number(r.snapshot_seq) === (r.id === t.pageId ? 120 : 80));
    if (done) break;
    assert.ok(Date.now() < deadline, 'compactor did not finish in time');
    await new Promise((r) => setTimeout(r, 50));
  }
  c.stop();
  assert.equal(await run, 'stopped');
  const leases = await db.sql`select 1 from compaction_leases where page_id in (${t.pageId}, ${p2})`;
  assert.equal(leases.length, 0, 'leases released');
  const m = await materialize(store, p2, { trackChanges: false, tombstones: true });
  assert.equal(m.snapshot.seq, 80);
  assert.equal(hex(m.doc.encodeSnapshot()), hex(g2.ref.encodeSnapshot()));
});

test('compactor stops after maxJobs and when RSS passes its cap', { skip: skip ?? false }, async () => {
  await db.sql`delete from compaction_leases`;
  const t = await seedTenant(db);
  const g = new OpGen(t.pageId, 41);
  await journal(db, t, g.batches(10, 2));
  const c1 = new Compactor(compactorConfig(db, blobDir, { maxJobs: 1 }), { sql: db.sql, log: quietLog });
  assert.equal(await c1.run(), 'max_jobs');
  await journal(db, t, g.batches(10, 2).map((b) => b));
  const c2 = new Compactor(compactorConfig(db, blobDir), { sql: db.sql, log: quietLog, rss: () => 4 * 1024 * 1024 * 1024 });
  assert.equal(await c2.run(), 'rss');
});

test('cleanup purges journal rows and snapshots of long-deleted pages and expired sessions', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const g = new OpGen(t.pageId, 51);
  await journal(db, t, g.batches(30, 3));
  await compactPage(store, writer(), t.pageId);
  await db.sql`update pages set deleted_at = now() - interval '31 days' where id = ${t.pageId}`;
  await db.sql`insert into sessions (token_hash, user_id, csrf_secret, expires_at) values (${Buffer.alloc(32, 7)}, ${t.userId}, ${Buffer.alloc(32, 1)}, now() - interval '1 day')`;
  const res = await runCleanup(db.sql, new BlobStore(blobDir));
  assert.ok(res.ran);
  assert.ok(res.journalRows >= 30);
  assert.ok(res.snapshots >= 2);
  assert.ok(res.sessions >= 1);
  const left = await db.sql`select 1 from page_ops where page_id = ${t.pageId}`;
  assert.equal(left.length, 0);
  assert.ok(!existsSync(join(blobDir, `pages/${t.pageId}/30.snap.gz`)));
});

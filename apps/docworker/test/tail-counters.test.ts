// ADR 0705: the compactor's writes to the realtime-owned tail counters commute with realtime's.
// - Property: random interleavings of journaled batches, LATE realtime counter flushes (the <= 1 s buffer) and
//   compactions always end with pages.tail_ops/tail_bytes/tail_deletes == the exact tail once every delta has
//   landed (tail_deletes: ADR 0312). The
//   previous clamped formula (greatest(0, tail - folded)) is modelled alongside and shown to overcount.
// - Race: two jobs from the same base snapshot; only one may decrement (compare-and-swap on snapshot_seq).
// - Quiet reconcile: a delta lost in a realtime crash is repaired once the page is quiet.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { SNAPSHOT_FORMAT } from '@linorahq/doc';
import { ByteReader, DOC_RULES_VERSION, OpKind, readOps } from '@linorahq/shared';
import { createTestDatabase, databaseUnavailable, type TestDatabase } from '@linorahq/server-common/testing';
import { BlobStore, snapshotKeys } from '../src/blob.ts';
import { compactPage } from '../src/compactor/compact.ts';
import { SnapshotWriter } from '../src/compactor/writes.ts';
import { materialize } from '../src/materialize.ts';
import { Store } from '../src/store.ts';
import { encodeOps, OpGen, rng, seedTenant, type Batch, type Tenant } from './helpers.ts';

const skip = await databaseUnavailable();
let db: TestDatabase;
let blobDir: string;

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  blobDir = mkdtempSync(join(tmpdir(), 'linora-tail-'));
});
after(async () => {
  if (db) await db.drop();
});

interface Delta {
  ops: number;
  bytes: number;
  deletes: number;
}

const deletesIn = (ops: readonly { k: number }[]) => ops.filter((o) => o.k === OpKind.DELETE).length;

/** Appends batches to page_ops like a room owner commits them, WITHOUT the counter update (that is buffered). */
async function commit(t: Tenant, batches: readonly Batch[], createdAt?: Date): Promise<Delta[]> {
  const rows = batches.map((b) => {
    const enc = encodeOps(b.ops);
    return { page_id: t.pageId, seq: b.seq, client_id: b.client, client_seq: b.seq, user_id: t.userId, rules_version: DOC_RULES_VERSION, ops: Buffer.from(enc), created_at: createdAt ?? new Date() };
  });
  if (rows.length) await db.sql`insert into page_ops ${db.sql(rows, 'page_id', 'seq', 'client_id', 'client_seq', 'user_id', 'rules_version', 'ops', 'created_at')}`;
  return batches.map((b, i) => ({ ops: b.ops.length, bytes: rows[i].ops.length, deletes: deletesIn(b.ops) }));
}

/** Realtime's batched counter update (apps/realtime/src/owner/store.ts updatePages), for one page. */
async function flush(t: Tenant, d: Delta): Promise<void> {
  await db.sql`
    update pages p set tail_ops = p.tail_ops + v.ops, tail_bytes = p.tail_bytes + v.bytes, tail_deletes = p.tail_deletes + v.dels
      from unnest(${[t.pageId]}::uuid[], ${[d.ops]}::int4[], ${[d.bytes]}::int8[], ${[d.deletes]}::int4[]) as v(id, ops, bytes, dels)
     where p.id = v.id`;
}

async function counters(t: Tenant): Promise<{ ops: number; bytes: number; deletes: number; snap: number }> {
  const [r] = await db.sql<{ ops: number; bytes: number; deletes: number; snap: number }[]>`
    select tail_ops as ops, tail_bytes::float8 as bytes, tail_deletes as deletes, snapshot_seq::float8 as snap from pages where id = ${t.pageId}`;
  return r;
}

async function exactTail(t: Tenant, snap: number): Promise<{ ops: number; bytes: number; deletes: number }> {
  const rows = await db.sql<{ ops: Buffer }[]>`select ops from page_ops where page_id = ${t.pageId} and seq > ${snap}`;
  let ops = 0;
  let bytes = 0;
  let deletes = 0;
  for (const r of rows) {
    bytes += r.ops.length;
    const list = readOps(new ByteReader(new Uint8Array(r.ops)));
    ops += list.length;
    deletes += deletesIn(list);
  }
  return { ops, bytes, deletes };
}

test('tail counters: realtime increments and compactor decrements commute under any interleaving', { skip: skip ?? false }, async () => {
  const blobs = new BlobStore(blobDir);
  let oldModelWrong = 0;
  let deletesCommitted = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const t = await seedTenant(db);
    const gen = new OpGen(t.pageId, 1000 + seed);
    const r = rng(seed);
    const store = new Store(db.sql, blobs, 256 * 1024 * 1024);
    const writer = new SnapshotWriter(db.sql, blobs, 'blob');
    const pending: Delta[] = [];
    // the clamped formula of ADR 0703, modelled on the same schedule
    let oldModel = 0;
    let compactions = 0;
    for (let step = 0; step < 40; step++) {
      const x = r();
      if (x < 0.5) {
        const ds = await commit(t, gen.batches(1 + Math.floor(r() * 3), 4));
        for (const d of ds) deletesCommitted += d.deletes;
        pending.push(...ds);
      } else if (x < 0.8 && pending.length) {
        // realtime flushes some buffered deltas, possibly after a compaction already folded their batches
        const d = pending.splice(Math.floor(r() * pending.length), 1)[0];
        await flush(t, d);
        oldModel += d.ops;
      } else {
        const res = await compactPage(store, writer, t.pageId);
        if (res?.saved) {
          compactions++;
          oldModel = Math.max(0, oldModel - res.stats.ops);
        }
      }
    }
    for (const d of pending.splice(0)) {
      await flush(t, d);
      oldModel += d.ops;
    }
    const c = await counters(t);
    const exact = await exactTail(t, c.snap);
    assert.deepEqual({ ops: c.ops, bytes: c.bytes, deletes: c.deletes }, exact, `seed ${seed}: counters equal the exact tail (${compactions} compactions)`);
    if (oldModel !== exact.ops) oldModelWrong++;
  }
  assert.ok(deletesCommitted > 0, 'the schedules include DELETE ops (tail_deletes is exercised)');
  // the clamp drifted on some schedules (late flushes after a compaction): the reason for ADR 0705
  assert.ok(oldModelWrong > 0, 'the clamped formula overcounts on at least one schedule');
});

test('two jobs from the same base snapshot: only the first save decrements; the loser writes nothing', { skip: skip ?? false }, async () => {
  const blobs = new BlobStore(blobDir);
  const t = await seedTenant(db);
  const gen = new OpGen(t.pageId, 77);
  for (const d of await commit(t, gen.batches(30, 3))) await flush(t, d);
  const store = new Store(db.sql, blobs, 256 * 1024 * 1024);
  const writer = new SnapshotWriter(db.sql, blobs, 'blob');
  // job A materializes up to seq 15 from the seq-0 snapshot, then stalls (lost lease, GC pause)
  const a = await materialize(store, t.pageId, { trackChanges: false, tombstones: true, until: 15 });
  // job B steals the page and folds everything up to 30
  const b = await compactPage(store, writer, t.pageId);
  assert.equal(b?.outcome, 'saved');
  const afterB = await counters(t);
  assert.equal(afterB.snap, 30);
  // job A wakes up and saves its older range from the same base: refused, counters untouched
  const raw = a.doc.encodeSnapshot();
  const out = await writer.save({
    pageId: t.pageId, seq: a.doc.seq, format: SNAPSHOT_FORMAT, rulesVersion: DOC_RULES_VERSION, nodeCount: a.doc.nodeCount, rawBytes: raw.length,
    snapGz: gzipSync(raw), structGz: gzipSync(a.doc.encodeStructure()), contentHash: createHash('sha256').update(raw).digest(),
    compactedOps: a.stats.ops, compactedBytes: a.stats.bytes, compactedDeletes: a.stats.deletes, fromSeq: 0,
  });
  assert.equal(out, 'raced');
  assert.deepEqual(await counters(t), afterB, 'no double decrement');
  const seqs = (await db.sql<{ seq: number }[]>`select seq::float8 as seq from page_snapshots where page_id = ${t.pageId} order by seq`).map((x) => x.seq);
  assert.deepEqual(seqs, [0, 30], "the loser's row was rolled back");
  const keys = snapshotKeys(t.pageId, 15);
  await assert.rejects(new Promise((res, rej) => blobs.read(keys.snap).on('error', rej).on('data', res)), 'the loser removed its blob files');
  assert.deepEqual({ ops: afterB.ops, bytes: afterB.bytes, deletes: afterB.deletes }, await exactTail(t, 30));
});

test('quiet pages reconcile to the exact tail; a busy page keeps the exact (signed) difference', { skip: skip ?? false }, async () => {
  const blobs = new BlobStore(blobDir);
  const store = new Store(db.sql, blobs, 256 * 1024 * 1024);
  const writer = new SnapshotWriter(db.sql, blobs, 'blob');
  // busy page: 5 batches whose deltas were lost in a realtime crash, then 5 that were counted
  const busy = await seedTenant(db);
  const g1 = new OpGen(busy.pageId, 5);
  const lost = await commit(busy, g1.batches(5, 2));
  for (const d of await commit(busy, g1.batches(5, 2))) await flush(busy, d);
  const res = await compactPage(store, writer, busy.pageId);
  assert.equal(res?.outcome, 'saved');
  const lostOps = lost.reduce((n, d) => n + d.ops, 0);
  assert.equal((await counters(busy)).ops, -lostOps, 'exact subtraction: the lost deltas show as a negative offset');
  // quiet page: the same, but the newest batch is older than QUIET_S: counters are set to the exact tail (0)
  const quiet = await seedTenant(db);
  const g2 = new OpGen(quiet.pageId, 6);
  const old = new Date(Date.now() - 120_000);
  await commit(quiet, g2.batches(5, 2), old);
  for (const d of await commit(quiet, g2.batches(5, 2), old)) await flush(quiet, d);
  assert.equal((await compactPage(store, writer, quiet.pageId))?.outcome, 'saved');
  const q = await counters(quiet);
  assert.deepEqual([q.ops, q.bytes, q.deletes], [0, 0, 0], 'reconciled');
  // clearTail never zeroes while a delta for a folded batch may still be in flight
  await flush(quiet, { ops: 3, bytes: 30, deletes: 1 }); // an overcount, e.g. a double flush
  await db.sql`update page_ops set created_at = now() where page_id = ${quiet.pageId} and seq = (select max(seq) from page_ops where page_id = ${quiet.pageId})`;
  await writer.clearTail(quiet.pageId);
  assert.equal((await counters(quiet)).ops, 3, 'not quiet yet: left alone');
  await db.sql`update page_ops set created_at = now() - interval '2 minutes' where page_id = ${quiet.pageId}`;
  await writer.clearTail(quiet.pageId);
  assert.deepEqual([(await counters(quiet)).ops, (await counters(quiet)).deletes], [0, 0], 'quiet: repaired');
});

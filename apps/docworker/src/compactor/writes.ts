// Compactor writes (ADR 0021 table ownership: page_snapshots, page_snapshot_chunks, pages.snapshot_seq /
// node_count, compaction_leases; plus the tail_* decrement described in ADR 0701). Parameterized SQL only.
//
// Order of a save: blob files first (atomic rename), then one transaction that inserts the page_snapshots row
// (and the PG chunks when there is no blob store) and moves pages.snapshot_seq. Readers pick the newest
// page_snapshots row, so they never see a snapshot whose bytes are not durable. Snapshot bytes are canonical,
// so a duplicate save (stolen lease) writes identical files and its insert is a no-op.

import { SNAPSHOT_CHUNK_BYTES } from '@linorahq/shared';
import type { Queryable, Sql } from '@linorahq/server-common';
import { snapshotKeys, structKeyOf, type AnyBlobStore } from '../blob.ts';
import { PART_SNAPSHOT, PART_STRUCTURE } from '../store.ts';
import type { SnapshotStoreKind } from '../config.ts';

export const CODEC_GZIP = 1;

export interface NewSnapshot {
  pageId: string;
  seq: number;
  format: number;
  rulesVersion: number;
  nodeCount: number;
  rawBytes: number;
  snapGz: Uint8Array;
  structGz: Uint8Array;
  /** sha256 of the canonical uncompressed snapshot. */
  contentHash: Uint8Array;
  /** Journal ops/bytes/DELETE ops folded into this snapshot (decrements pages.tail_*). */
  compactedOps: number;
  compactedBytes: number;
  compactedDeletes: number;
  /** Seq of the snapshot this job started from: the save applies only if pages.snapshot_seq still equals it. */
  fromSeq: number;
}

/**
 * A page counts as quiet when the journal has nothing after the new snapshot and its newest row is older than
 * this: realtime flushes its counter deltas within ~1 s, so none can still be in flight and the exact tail is
 * known (zero). Used to reconcile counters that drifted (a delta lost in a realtime crash). ADR 0705.
 */
export const QUIET_S = 60;

export type SaveOutcome = 'saved' | 'duplicate' | 'raced';

export interface Retention {
  /** Newest snapshots always kept. */
  keepLast: number;
  /** Plus the newest snapshot of each UTC day for this many days. */
  dailyDays: number;
  /** Journal rows covered by the oldest kept snapshot are deleted once older than this. */
  journalDays: number;
}

export const DEFAULT_RETENTION: Retention = { keepLast: 3, dailyDays: 30, journalDays: 7 };

export class SnapshotWriter {
  private readonly sql: Sql;
  private readonly blobs: AnyBlobStore;
  private readonly kind: SnapshotStoreKind;

  constructor(sql: Sql, blobs: AnyBlobStore, kind: SnapshotStoreKind) {
    this.sql = sql;
    this.blobs = blobs;
    this.kind = kind;
  }

  /**
   * Persists a snapshot (ADR 0703, amended by 0705). 'duplicate': a snapshot at that seq already existed
   * (canonical bytes: nothing to do). 'raced': another job moved pages.snapshot_seq since this job started, so
   * our range overlaps one already folded; nothing is written and our blob files are removed (no row will
   * ever name them: a later job starts from the newer snapshot).
   *
   * Tail counters: realtime adds +ops/+bytes per journaled batch; this subtracts exactly what the job folded.
   * Both are single `x = x + d` UPDATEs under the row lock, so they commute (no clamp: a clamp at 0 would not
   * commute with a late realtime flush). The compare-and-swap on snapshot_seq makes the folded ranges disjoint,
   * so no batch is ever subtracted twice. When the page is quiet (QUIET_S), the counters are set to the exact
   * tail, 0, which also repairs a delta lost in a realtime crash.
   */
  async save(s: NewSnapshot): Promise<SaveOutcome> {
    let blobKey: string | null = null;
    if (this.kind === 'blob') {
      const keys = snapshotKeys(s.pageId, s.seq);
      // structure first: a reader that finds the snapshot row always finds both files
      await this.blobs.write(keys.struct, [s.structGz]);
      await this.blobs.write(keys.snap, [s.snapGz]);
      blobKey = keys.snap;
    }
    const outcome = await this.sql
      .begin(async (tx): Promise<SaveOutcome> => {
        const ins = await tx`
          insert into page_snapshots (page_id, seq, format, codec, rules_version, node_count, raw_bytes, stored_bytes, struct_bytes, blob_key, content_hash)
          values (${s.pageId}, ${s.seq}, ${s.format}, ${CODEC_GZIP}, ${s.rulesVersion}, ${s.nodeCount}, ${s.rawBytes}, ${s.snapGz.length}, ${s.structGz.length}, ${blobKey}, ${Buffer.from(s.contentHash)})
          on conflict (page_id, seq) do nothing
          returning seq`;
        if (!ins.length) return 'duplicate';
        if (blobKey === null) {
          await insertChunks(tx, s.pageId, s.seq, PART_SNAPSHOT, s.snapGz);
          await insertChunks(tx, s.pageId, s.seq, PART_STRUCTURE, s.structGz);
        }
        const up = await tx`
          update pages p
             set node_count = ${s.nodeCount},
                 snapshot_seq = ${s.seq},
                 tail_ops = case when q.quiet then 0 else p.tail_ops - ${s.compactedOps} end,
                 tail_bytes = case when q.quiet then 0 else p.tail_bytes - ${s.compactedBytes} end,
                 tail_deletes = case when q.quiet then 0 else p.tail_deletes - ${s.compactedDeletes} end
            from (select coalesce(n.seq <= ${s.seq} and n.created_at < now() - make_interval(secs => ${QUIET_S}), true) as quiet
                    from (select 1) one
                    left join lateral (select seq, created_at from page_ops where page_id = ${s.pageId} order by seq desc limit 1) n on true) q
           where p.id = ${s.pageId} and p.snapshot_seq = ${s.fromSeq}
          returning p.id`;
        if (!up.length) throw new RacedSave();
        return 'saved';
      })
      .catch((err: unknown) => {
        if (err instanceof RacedSave) return 'raced' as const;
        throw err;
      });
    if (outcome === 'raced' && blobKey) {
      await this.blobs.remove(blobKey);
      await this.blobs.remove(structKeyOf(blobKey));
    }
    return outcome;
  }

  /**
   * Zeroes the compaction counters of a page whose journal has nothing after its newest snapshot, once it is
   * quiet (QUIET_S): before that a realtime delta for an already folded batch may still be in flight, and
   * zeroing would make the counter overcount when it lands (ADR 0705).
   */
  async clearTail(pageId: string): Promise<void> {
    await this.sql`
      update pages p set tail_ops = 0, tail_bytes = 0, tail_deletes = 0
        from (select 1) one
        left join lateral (select seq, created_at from page_ops where page_id = ${pageId} order by seq desc limit 1) n on true
       where p.id = ${pageId}
         and (n.seq is null or (p.snapshot_seq >= n.seq and n.created_at < now() - make_interval(secs => ${QUIET_S})))`;
  }

  /**
   * Retention (ADR 0010): keep the newest `keepLast` snapshots plus the newest snapshot of each of the last
   * `dailyDays` UTC days; delete the rest (rows cascade to chunks, then blob files). Journal rows at or below the
   * oldest kept snapshot are deleted once older than `journalDays` (the reconnect dedupe window).
   */
  async applyRetention(pageId: string, r: Retention = DEFAULT_RETENTION, now = Date.now()): Promise<{ snapshots: number; journalRows: number }> {
    const rows = await this.sql<{ seq: number; blob_key: string | null; created_at: Date }[]>`
      select seq::float8 as seq, blob_key, created_at from page_snapshots where page_id = ${pageId} order by seq desc`;
    const keep = new Set<number>();
    const days = new Set<number>();
    const dayMs = 86_400_000;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (i < r.keepLast) keep.add(row.seq);
      const day = Math.floor(row.created_at.getTime() / dayMs);
      if (now - row.created_at.getTime() <= r.dailyDays * dayMs && !days.has(day)) {
        days.add(day);
        keep.add(row.seq);
      }
    }
    const drop = rows.filter((row) => !keep.has(row.seq));
    if (drop.length) {
      await this.sql`delete from page_snapshots where page_id = ${pageId} and seq = any(${drop.map((d) => d.seq)}::int8[])`;
      for (const d of drop) {
        if (d.blob_key) {
          await this.blobs.remove(d.blob_key);
          await this.blobs.remove(structKeyOf(d.blob_key));
        }
      }
    }
    let journalRows = 0;
    if (keep.size) {
      const oldestKept = Math.min(...keep);
      const del = await this.sql`
        delete from page_ops where page_id = ${pageId} and seq <= ${oldestKept}
           and created_at < now() - make_interval(days => ${r.journalDays})`;
      journalRows = del.count;
    }
    return { snapshots: drop.length, journalRows };
  }
}

async function insertChunks(tx: Queryable, pageId: string, seq: number, part: number, gz: Uint8Array): Promise<void> {
  const n = Math.max(1, Math.ceil(gz.length / SNAPSHOT_CHUNK_BYTES));
  for (let i = 0; i < n; i++) {
    const data = Buffer.from(gz.buffer, gz.byteOffset + i * SNAPSHOT_CHUNK_BYTES, Math.min(SNAPSHOT_CHUNK_BYTES, gz.length - i * SNAPSHOT_CHUNK_BYTES));
    await tx`insert into page_snapshot_chunks (page_id, seq, part, idx, data) values (${pageId}, ${seq}, ${part}, ${i}, ${data})`;
  }
}

// ---------------------------------------------------------------- leases

export interface ClaimRule {
  tailOps: number;
  tailBytes: number;
  tailAgeS: number;
  /** Pages above this node count are left to a large-memory compactor pool. */
  maxNodes: number;
  /** Pages below this node count are left to regular compactors (a large-memory compactor sets it). Default 0. */
  minNodes?: number;
  /** Delete rule (ADR 0312); defaults: DELETE_RULE. */
  deleteMinNodes?: number;
  deleteQuietS?: number;
  deleteIntervalS?: number;
  deleteIntervalUsPerNode?: number;
  leaseS: number;
}

/**
 * Delete rule defaults (ADR 0312): a page whose snapshot has at least `minNodes` nodes and whose tail holds a
 * DELETE is compacted once nothing was written for `quietS`, and only if its newest snapshot is older than
 * max(`intervalS`, node count x `intervalUsPerNode` µs). A DELETE removes whole subtrees, so a tiny tail can leave
 * loaders decoding a snapshot of nodes that no longer exist. 20,000 nodes matches the tail_ops threshold (a stale
 * snapshot that big costs a loader about what a 20,000-op tail would). 15 µs/node is ~10x the measured job cost
 * (~1.5 µs/node), so delete-driven jobs use at most ~10% of a compactor per page (660K nodes: 10 s; 8M: 120 s).
 */
export const DELETE_RULE = { minNodes: 20_000, quietS: 2, intervalS: 5, intervalUsPerNode: 15 } as const;

/**
 * Claims one qualifying page (ADR 0010 thresholds, ADR 0312 delete rule) by inserting or stealing an expired
 * lease. The pages row is locked only for this statement (SKIP LOCKED), so realtime's batched tail updates never
 * wait on a job.
 */
export async function claimPage(sql: Sql, worker: string, rule: ClaimRule): Promise<string | null> {
  const rows = await sql<{ page_id: string }[]>`
    with cand as (
      select p.id from pages p
       where p.deleted_at is null and p.tail_ops > 0
         and not exists (select 1 from files f where f.id = p.file_id and f.deleted_at is not null)
         and p.node_count <= ${rule.maxNodes}
         and p.node_count >= ${rule.minNodes ?? 0}
         and (p.tail_ops >= ${rule.tailOps}
              or p.tail_bytes >= ${rule.tailBytes}
              or exists (select 1 from page_ops o
                          where o.page_id = p.id and o.seq = p.snapshot_seq + 1
                            and o.created_at <= now() - make_interval(secs => ${rule.tailAgeS}))
              or (p.tail_deletes > 0
                  and p.node_count >= ${rule.deleteMinNodes ?? DELETE_RULE.minNodes}
                  and p.last_op_at <= now() - make_interval(secs => ${rule.deleteQuietS ?? DELETE_RULE.quietS})
                  and exists (select 1 from page_snapshots s
                               where s.page_id = p.id and s.seq = p.snapshot_seq
                                 and s.created_at <= now() - make_interval(secs => greatest(${rule.deleteIntervalS ?? DELETE_RULE.intervalS}::float8,
                                                                                            p.node_count * ${rule.deleteIntervalUsPerNode ?? DELETE_RULE.intervalUsPerNode}::float8 / 1e6)))))
         and not exists (select 1 from compaction_leases l where l.page_id = p.id and l.leased_until > now())
       order by p.tail_bytes desc
       limit 1
       for update of p skip locked
    )
    insert into compaction_leases (page_id, worker, leased_until)
    select id, ${worker}, now() + make_interval(secs => ${rule.leaseS}) from cand
    on conflict (page_id) do update set worker = excluded.worker, leased_until = excluded.leased_until
      where compaction_leases.leased_until <= now()
    returning page_id::text as page_id`;
  return rows.length ? rows[0].page_id : null;
}

/** Explicit claim of one page (room closed, tests, admin). Null when another live lease holds it. */
export async function claimSpecific(sql: Sql, worker: string, pageId: string, leaseS: number): Promise<boolean> {
  const rows = await sql`
    insert into compaction_leases (page_id, worker, leased_until)
    values (${pageId}, ${worker}, now() + make_interval(secs => ${leaseS}))
    on conflict (page_id) do update set worker = excluded.worker, leased_until = excluded.leased_until
      where compaction_leases.leased_until <= now() or compaction_leases.worker = excluded.worker
    returning page_id`;
  return rows.length > 0;
}

/** Extends our lease; false when it was stolen (the job should stop). */
export async function renewLease(sql: Sql, worker: string, pageId: string, leaseS: number): Promise<boolean> {
  const rows = await sql`
    update compaction_leases set leased_until = now() + make_interval(secs => ${leaseS})
     where page_id = ${pageId} and worker = ${worker} returning page_id`;
  return rows.length > 0;
}

export async function releaseLease(sql: Sql, worker: string, pageId: string): Promise<void> {
  await sql`delete from compaction_leases where page_id = ${pageId} and worker = ${worker}`;
}

class RacedSave extends Error {}

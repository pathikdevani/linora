// Materialization: snapshot + journal tail -> Doc (doc workers and the compactor share this path, so a
// cached page and a compacted snapshot are built by exactly the same code). Journal rows are applied with
// origin 'sequenced' (the realtime tier already validated them; anything still invalid is a deterministic
// no-op) and doc.seq is set to the row's seq after each row, which stamps deletes with the pre-batch seq
// exactly like the realtime StructIndex (ADR 0101), so tombstone ages agree across tiers.

import { decodeSnapshot, loadTombstones, type Doc } from '@linorahq/doc';
import { ByteReader, DOC_RULES_VERSION, OpKind, readOps, type Op } from '@linorahq/shared';
import type { JournalRow, SnapshotMeta, Store } from './store.ts';

export class MaterializeError extends Error {}

export interface ReplayStats {
  rows: number;
  ops: number;
  bytes: number;
  /** DELETE ops (pages.tail_deletes, ADR 0312). */
  deletes: number;
  /** Rows whose rules_version differs from this build (ADR 0019 deploy rule: should be 0). */
  rulesMismatch: number;
  /** Seq gaps seen (journal rows are contiguous per page; a gap is logged, never fatal). */
  gaps: number;
}

export function newStats(): ReplayStats {
  return { rows: 0, ops: 0, bytes: 0, deletes: 0, rulesMismatch: 0, gaps: 0 };
}

/** Decodes a journal row's op list (codec.ts op-list encoding). */
export function decodeOps(bytes: Uint8Array): Op[] {
  const r = new ByteReader(bytes);
  const ops = readOps(r);
  if (r.remaining !== 0) throw new MaterializeError(`${r.remaining} trailing bytes in op list`);
  return ops;
}

/**
 * Applies one sequenced batch. Rows at or below doc.seq are skipped (duplicates after a reconnect), so the
 * caller can feed overlapping ranges. Returns false when skipped.
 */
export function applyBatch(doc: Doc, seq: number, client: number, ops: readonly Op[], stats?: ReplayStats): boolean {
  if (seq <= doc.seq) return false;
  if (stats && seq !== doc.seq + 1) stats.gaps++;
  doc.apply(ops, { origin: 'sequenced', client });
  doc.seq = seq;
  if (stats) {
    stats.rows++;
    stats.ops += ops.length;
    for (let i = 0; i < ops.length; i++) if (ops[i].k === OpKind.DELETE) stats.deletes++;
  }
  return true;
}

export function applyRow(doc: Doc, row: JournalRow, stats?: ReplayStats): boolean {
  if (row.seq <= doc.seq) return false;
  const ops = decodeOps(row.ops);
  if (stats) {
    stats.bytes += row.ops.length;
    if (row.rulesVersion !== DOC_RULES_VERSION) stats.rulesMismatch++;
  }
  return applyBatch(doc, row.seq, row.clientId, ops, stats);
}

export interface MaterializeOptions {
  /** Doc change feed (doc workers drain it per batch for the changes ring; the compactor passes false). */
  trackChanges: boolean;
  /** Load the previous structure section's tombstones (compactor carry-forward, ADR 0101). */
  tombstones: boolean;
  /** Replay up to this seq (default: the journal head when the replay starts). */
  until?: number;
  /** Called after each applied row (doc workers: drain changes into the ring). */
  onRow?: (doc: Doc, row: JournalRow) => void;
  /** Called with the snapshot meta before any bytes are read (memory admission). Throw to abort. */
  admit?: (meta: SnapshotMeta) => void | Promise<void>;
}

export interface Materialized {
  doc: Doc;
  snapshot: SnapshotMeta;
  stats: ReplayStats;
  /** Time spent: read+inflate, decode, replay (ms). */
  timings: { read: number; decode: number; replay: number };
}

/** Builds a page doc from its newest snapshot plus the journal tail. Throws MaterializeError when the page has no snapshot. */
export async function materialize(store: Store, pageId: string, opts: MaterializeOptions): Promise<Materialized> {
  const snapshot = await store.latestSnapshot(pageId);
  if (!snapshot) throw new MaterializeError(`page ${pageId} has no snapshot`);
  if (opts.admit) await opts.admit(snapshot);
  const t0 = performance.now();
  let raw: Uint8Array | null = await store.snapshotBytes(pageId, snapshot);
  const t1 = performance.now();
  const doc = decodeSnapshot(pageId, raw, { trackChanges: opts.trackChanges });
  raw = null;
  if (doc.seq !== snapshot.seq) throw new MaterializeError(`snapshot ${pageId}@${snapshot.seq} encodes seq ${doc.seq}`);
  if (opts.tombstones) loadTombstones(doc, await store.structureBytes(pageId, snapshot));
  if (opts.trackChanges) doc.drainChanges();
  const t2 = performance.now();
  const until = opts.until ?? (await store.head(pageId));
  const stats = newStats();
  await store.journal(pageId, doc.seq, until, (rows) => {
    for (const row of rows) if (applyRow(doc, row, stats) && opts.onRow) opts.onRow(doc, row);
  });
  const t3 = performance.now();
  return { doc, snapshot, stats, timings: { read: t1 - t0, decode: t2 - t1, replay: t3 - t2 } };
}

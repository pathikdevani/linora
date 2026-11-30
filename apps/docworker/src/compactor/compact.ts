// Compaction of one page (ADR 0010): newest snapshot + previous structure section's tombstones (ADR 0101
// carry-forward) + journal rows in seq order -> canonical snapshot + structure section, gzip, saved. The doc is
// built by the same materialize() as the doc workers, with the change feed off (no per-node change arrays).
// Gzip runs on libuv's threadpool, so the event loop keeps renewing the lease during a long job.

import { createHash } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { SNAPSHOT_FORMAT } from '@linorahq/doc';
import { DOC_RULES_VERSION } from '@linorahq/shared';
import { materialize, type ReplayStats } from '../materialize.ts';
import type { SnapshotMeta, Store } from '../store.ts';
import type { SaveOutcome, SnapshotWriter } from './writes.ts';

const gzipAsync = promisify(gzip);

export interface CompactOptions {
  /** Replay up to this seq (default: journal head at start). */
  until?: number;
  /** gzip level (default 6: snapshots are served to browsers as-is). */
  gzipLevel?: number;
  /** Memory admission: throw to leave the page to a large-memory pool. */
  admit?: (meta: SnapshotMeta) => void;
  /** Checked between phases; return false to abandon (lease lost, shutdown). */
  keepGoing?: () => boolean;
}

export interface CompactResult {
  pageId: string;
  fromSeq: number;
  seq: number;
  nodeCount: number;
  rawBytes: number;
  storedBytes: number;
  structBytes: number;
  contentHash: string;
  stats: ReplayStats;
  /** True when this job's snapshot became the newest ('saved'). */
  saved: boolean;
  outcome: SaveOutcome;
  ms: { load: number; replay: number; encode: number; gzip: number; save: number; total: number };
}

export class CompactAbort extends Error {}

/**
 * Compacts `pageId` up to the journal head. Returns null when the journal has nothing after the newest snapshot.
 */
export async function compactPage(store: Store, writer: SnapshotWriter, pageId: string, opts: CompactOptions = {}): Promise<CompactResult | null> {
  const t0 = performance.now();
  const latest = await store.latestSnapshot(pageId);
  if (!latest) throw new CompactAbort(`page ${pageId} has no snapshot`);
  const until = opts.until ?? (await store.head(pageId));
  if (until <= latest.seq) return null;
  const m = await materialize(store, pageId, { trackChanges: false, tombstones: true, until, admit: opts.admit });
  if (opts.keepGoing && !opts.keepGoing()) throw new CompactAbort('abandoned after replay');
  if (m.snapshot.seq !== latest.seq) throw new CompactAbort('a newer snapshot appeared during the job');
  const doc = m.doc;
  if (doc.seq <= latest.seq) return null;
  const t1 = performance.now();
  let raw: Uint8Array | null = doc.encodeSnapshot();
  const struct = doc.encodeStructure();
  const nodeCount = doc.nodeCount;
  const seq = doc.seq;
  const contentHash = createHash('sha256').update(raw).digest();
  const rawBytes = raw.length;
  const t2 = performance.now();
  const level = opts.gzipLevel ?? 6;
  const [snapGz, structGz] = await Promise.all([gzipAsync(raw, { level }), gzipAsync(struct, { level })]);
  raw = null;
  const t3 = performance.now();
  if (opts.keepGoing && !opts.keepGoing()) throw new CompactAbort('abandoned before save');
  const saved = await writer.save({
    pageId,
    seq,
    format: SNAPSHOT_FORMAT,
    rulesVersion: DOC_RULES_VERSION,
    nodeCount,
    rawBytes,
    snapGz,
    structGz,
    contentHash,
    compactedOps: m.stats.ops,
    compactedBytes: m.stats.bytes,
    compactedDeletes: m.stats.deletes,
    fromSeq: latest.seq,
  });
  const t4 = performance.now();
  return {
    pageId,
    fromSeq: latest.seq,
    seq,
    nodeCount,
    rawBytes,
    storedBytes: snapGz.length,
    structBytes: structGz.length,
    contentHash: contentHash.toString('hex'),
    stats: m.stats,
    saved: saved === 'saved',
    outcome: saved,
    ms: {
      load: m.timings.read + m.timings.decode,
      replay: m.timings.replay,
      encode: t2 - t1,
      gzip: t3 - t2,
      save: t4 - t3,
      total: t4 - t0,
    },
  };
}

// Postgres + blob-store reads shared by doc workers and the compactor (ADR 0010, persistence.md). Doc workers
// only read; the compactor's writes live in compactor/writes.ts. Parameterized SQL only (security.md).
// Memory: a snapshot is inflated straight into one buffer sized from page_snapshots.raw_bytes, reading the
// gzip stream from the blob file (64 KiB reads) or Postgres chunks (one 1 MiB row at a time); journal rows
// arrive through a cursor in small batches, so peak memory is the doc plus one batch.

import { createGunzip } from 'node:zlib';
import type { Readable } from 'node:stream';
import type { Sql } from '@linorahq/server-common';
import { structKeyOf, type AnyBlobStore } from './blob.ts';

export interface SnapshotMeta {
  seq: number;
  blobKey: string | null;
  rawBytes: number;
  storedBytes: number;
  nodeCount: number;
  rulesVersion: number;
  createdAt: Date;
}

export interface JournalRow {
  seq: number;
  clientId: number;
  rulesVersion: number;
  ops: Uint8Array;
}

export interface PageRow {
  fileId: string;
  deleted: boolean;
}

export class SnapshotError extends Error {}

/** Snapshot/structure part numbers in page_snapshot_chunks. */
export const PART_SNAPSHOT = 0;
export const PART_STRUCTURE = 1;

export class Store {
  readonly sql: Sql;
  readonly blobs: AnyBlobStore;
  /** Refuse to inflate more than this (gzip-bomb guard; the memory cap of the caller). */
  readonly maxRawBytes: number;

  constructor(sql: Sql, blobs: AnyBlobStore, maxRawBytes: number) {
    this.sql = sql;
    this.blobs = blobs;
    this.maxRawBytes = maxRawBytes;
  }

  /** Page row (live = page and file not deleted). Null when the page does not exist at all. */
  async page(pageId: string): Promise<PageRow | null> {
    const rows = await this.sql<{ file_id: string; deleted: boolean }[]>`
      select p.file_id::text as file_id, (p.deleted_at is not null or f.deleted_at is not null) as deleted
        from pages p join files f on f.id = p.file_id
       where p.id = ${pageId}`;
    return rows.length ? { fileId: rows[0].file_id, deleted: rows[0].deleted } : null;
  }

  /** Newest snapshot at or below `atOrBelow` (default: newest). */
  async latestSnapshot(pageId: string, atOrBelow = Number.MAX_SAFE_INTEGER): Promise<SnapshotMeta | null> {
    const rows = await this.sql<
      { seq: number; blob_key: string | null; raw_bytes: number; stored_bytes: number; node_count: number; rules_version: number; created_at: Date }[]
    >`select seq::float8 as seq, blob_key, raw_bytes::float8 as raw_bytes, stored_bytes::float8 as stored_bytes, node_count, rules_version, created_at
        from page_snapshots where page_id = ${pageId} and seq <= ${atOrBelow} order by seq desc limit 1`;
    if (!rows.length) return null;
    const r = rows[0];
    return { seq: r.seq, blobKey: r.blob_key, rawBytes: r.raw_bytes, storedBytes: r.stored_bytes, nodeCount: r.node_count, rulesVersion: r.rules_version, createdAt: r.created_at };
  }

  /** Durable journal head (max seq), 0 when the journal is empty. */
  async head(pageId: string): Promise<number> {
    const [r] = await this.sql<{ head: number }[]>`select coalesce(max(seq), 0)::float8 as head from page_ops where page_id = ${pageId}`;
    return r.head;
  }

  /** Lowest journal seq still kept (null = empty journal): `changes` older than this cannot be answered. */
  async oldestJournalSeq(pageId: string): Promise<number | null> {
    const [r] = await this.sql<{ s: number | null }[]>`select min(seq)::float8 as s from page_ops where page_id = ${pageId}`;
    return r.s;
  }

  /** Inflated canonical snapshot bytes (part 0) of a snapshot row. */
  async snapshotBytes(pageId: string, meta: SnapshotMeta): Promise<Uint8Array> {
    const src = meta.blobKey ? this.blobs.read(meta.blobKey) : this.chunkStream(pageId, meta.seq, PART_SNAPSHOT);
    const out = await inflate(src, meta.rawBytes, this.maxRawBytes);
    if (out.length !== meta.rawBytes) throw new SnapshotError(`snapshot ${pageId}@${meta.seq}: inflated ${out.length} bytes, expected ${meta.rawBytes}`);
    return out;
  }

  /** Inflated structure section (part 1) of a snapshot row. */
  async structureBytes(pageId: string, meta: SnapshotMeta): Promise<Uint8Array> {
    const src = meta.blobKey ? this.blobs.read(structKeyOf(meta.blobKey)) : this.chunkStream(pageId, meta.seq, PART_STRUCTURE);
    return inflate(src, null, this.maxRawBytes);
  }

  /** Gzip stream of one part from page_snapshot_chunks, one 1 MiB row in memory at a time. */
  async *chunkStream(pageId: string, seq: number, part: number): AsyncGenerator<Uint8Array> {
    let any = false;
    for (let idx = 0; ; idx++) {
      const rows = await this.sql<{ data: Buffer }[]>`
        select data from page_snapshot_chunks where page_id = ${pageId} and seq = ${seq} and part = ${part} and idx = ${idx}`;
      if (!rows.length) break;
      any = true;
      yield rows[0].data;
    }
    if (!any) throw new SnapshotError(`snapshot ${pageId}@${seq} has no part ${part} chunks`);
  }

  /**
   * Streams journal rows with since < seq <= until in seq order, `batch` rows at a time. The callback may be
   * async (it is awaited before the next batch is fetched).
   */
  async journal(pageId: string, since: number, until: number, onRows: (rows: JournalRow[]) => void | Promise<void>, batch = 256): Promise<void> {
    if (until <= since) return;
    const cursor = this.sql<{ seq: number; client_id: number; rules_version: number; ops: Buffer }[]>`
      select seq::float8 as seq, client_id::float8 as client_id, rules_version, ops from page_ops
       where page_id = ${pageId} and seq > ${since} and seq <= ${until}
       order by seq`.cursor(batch);
    for await (const rows of cursor) {
      const out: JournalRow[] = new Array(rows.length);
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        out[i] = { seq: r.seq, clientId: r.client_id, rulesVersion: r.rules_version, ops: new Uint8Array(r.ops.buffer, r.ops.byteOffset, r.ops.byteLength) };
      }
      await onRows(out);
    }
  }
}

/**
 * Inflates a gzip stream. With `expected` the output goes into one exactly sized buffer (no copies);
 * otherwise chunks are joined once at the end. Throws when the output would exceed `limit`.
 */
export async function inflate(src: Readable | AsyncIterable<Uint8Array>, expected: number | null, limit: number): Promise<Uint8Array> {
  if (expected !== null && expected > limit) throw new SnapshotError(`snapshot needs ${expected} bytes, over the ${limit}-byte cap`);
  const gunzip = createGunzip({ chunkSize: 256 * 1024 });
  let buf: Uint8Array | null = expected !== null ? new Uint8Array(expected) : null;
  const parts: Uint8Array[] = [];
  let len = 0;
  let failure: Error | null = null;
  gunzip.on('data', (chunk: Buffer) => {
    if (failure) return;
    if (len + chunk.length > limit) {
      failure = new SnapshotError(`inflated data exceeds the ${limit}-byte cap`);
      gunzip.destroy(failure);
      return;
    }
    if (buf && len + chunk.length <= buf.length) buf.set(chunk, len);
    else {
      if (buf) {
        // raw_bytes was wrong: fall back to collecting parts
        parts.push(buf.subarray(0, len));
        buf = null;
      }
      parts.push(Buffer.from(chunk));
    }
    len += chunk.length;
  });
  const done = new Promise<void>((resolve, reject) => {
    gunzip.on('end', resolve);
    gunzip.on('error', reject);
  });
  try {
    for await (const chunk of src as AsyncIterable<Uint8Array>) {
      if (failure) break;
      if (!gunzip.write(chunk)) await new Promise<void>((r) => gunzip.once('drain', r));
    }
    gunzip.end();
    await done;
  } catch (err) {
    gunzip.destroy();
    throw failure ?? err;
  }
  if (failure) throw failure;
  if (buf) return len === buf.length ? buf : buf.subarray(0, len);
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

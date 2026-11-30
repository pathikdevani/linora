// Postgres and blob-store reads/writes of one room-owner thread (ADR 0010, 0021). Realtime writes only
// page_ops (COPY, see journal.ts), files.next_client_id (clientId blocks) and pages.head_seq/tail_*.
// Parameterized SQL only (security.md). Reads never share the commit connection.
//
// Two read lanes (ADR 0205), one connection each:
// - fast: what a subscribe waits for (room loads, dedupe reads, catch-up tails), batched across rooms and clients;
// - slow: structural index loads (structure section + journal replay), which can take seconds for a cold page.
// At 100k a reconnect storm queued tens of thousands of subscribe reads behind index loads on a shared pool of 2,
// so 3% of clients never got back (WP-H bug 4).

import { gunzip, type InputType, type ZlibOptions } from 'node:zlib';
import { promisify } from 'node:util';
import { readBlob, type BlobStore, type Sql } from '@linorahq/server-common';
import { CommitLane } from './journal.ts';
import { CLIENT_LIMIT, MAX_NODES_PER_PAGE } from '@linorahq/shared';

const gunzipAsync = promisify(gunzip) as (buf: InputType, opts: ZlibOptions) => Promise<Buffer>;

/**
 * Largest structure section an owner inflates (SR-16): 14 B per node at MAX_NODES_PER_PAGE plus 1 MiB. A corrupt or
 * hostile blob fails the index load (busy) instead of inflating without limit on the owner thread.
 */
export const MAX_STRUCTURE_BYTES = MAX_NODES_PER_PAGE * 14 + (1 << 20);

/** Ids per batched room load / dedupe read. */
const LOOKUP_BATCH = 512;

export interface ClientLookup {
  pageId: string;
  clientId: number;
  fromClientSeq: number;
}

export interface ClientRows {
  maxClientSeq: number;
  rows: JournalRow[];
}

/** clientIds are reserved per file in blocks (one DB write per block; ADR 0019). */
export const CLIENT_BLOCK = 1024;

export interface PageInfo {
  fileId: string;
  head: number;
}

export interface JournalRow {
  seq: number;
  clientId: number;
  clientSeq: number;
  ops: Uint8Array;
}

export interface PageDelta {
  head: number;
  ops: number;
  bytes: number;
  /** Accepted DELETE ops: a few bytes can remove a whole subtree, so the compactor watches them (ADR 0312). */
  deletes: number;
  at: number;
}

export interface StoreOptions {
  /** Inflation cap for structure sections (tests lower it). */
  maxStructureBytes?: number;
}

export class Store {
  private readonly fast: Sql;
  private readonly slow: Sql;
  private readonly write: Sql;
  private readonly blobs: BlobStore;
  private readonly maxStructureBytes: number;
  /** Shared with the journal: every query on the commit connection runs through it. */
  readonly lane = new CommitLane();

  /** `fast` and `slow` are the two read lanes (one connection each); `slow` may be `fast` in tests. */
  /** `blobs`: the snapshot blob store (local directory or S3-compatible, ADR 0308). */
  constructor(fast: Sql, slow: Sql, write: Sql, blobs: BlobStore, opts: StoreOptions = {}) {
    this.fast = fast;
    this.slow = slow;
    this.write = write;
    this.blobs = blobs;
    this.maxStructureBytes = opts.maxStructureBytes ?? MAX_STRUCTURE_BYTES;
  }

  /** File and durable head (max journaled seq, not the lazily updated pages.head_seq). Null = no such live page. */
  async pageInfo(pageId: string): Promise<PageInfo | null> {
    return (await this.pageInfos([pageId])).get(pageId) ?? null;
  }

  /**
   * pageInfo for many pages in one query (room loads are batched: a reconnect storm opens thousands of rooms at
   * once). Pages missing from the result do not exist, or they or their file are deleted.
   */
  async pageInfos(pageIds: readonly string[]): Promise<Map<string, PageInfo>> {
    const out = new Map<string, PageInfo>();
    for (let i = 0; i < pageIds.length; i += LOOKUP_BATCH) {
      const ids = pageIds.slice(i, i + LOOKUP_BATCH);
      const rows = await this.fast<{ id: string; file_id: string; head: number }[]>`
        select p.id::text as id, p.file_id::text as file_id,
               coalesce((select max(o.seq) from page_ops o where o.page_id = p.id), 0)::float8 as head
          from pages p
          join files f on f.id = p.file_id
         where p.id = any(${ids}::uuid[]) and p.deleted_at is null and f.deleted_at is null`;
      for (const r of rows) out.set(r.id, { fileId: r.file_id, head: r.head });
    }
    return out;
  }

  /** Reserves the next block of clientIds for a file; returns its first id, or null (file gone / exhausted). */
  async allocClientBlock(fileId: string): Promise<number | null> {
    const rows = await this.lane.run(
      () => this.write<{ start: number }[]>`
      update files set next_client_id = next_client_id + ${CLIENT_BLOCK}
       where id = ${fileId} and deleted_at is null and next_client_id + ${CLIENT_BLOCK} < ${CLIENT_LIMIT}
       returning (next_client_id - ${CLIENT_BLOCK})::float8 as start`,
    );
    return rows.length ? rows[0].start : null;
  }

  /** Journal rows of one client on a page from `fromClientSeq` on (dedupe after a reconnect or restart). */
  async clientRows(pageId: string, clientId: number, fromClientSeq: number): Promise<ClientRows> {
    return (await this.clientRowsBatch([{ pageId, clientId, fromClientSeq }]))[0];
  }

  /**
   * clientRows for many (page, client) pairs in one query, in input order: max(client_seq) and up to 1,024 rows
   * from each pair's fromClientSeq. Uses page_ops_client (page_id, client_id, client_seq).
   */
  async clientRowsBatch(items: readonly ClientLookup[]): Promise<ClientRows[]> {
    const out: ClientRows[] = items.map(() => ({ maxClientSeq: 0, rows: [] }));
    for (let i = 0; i < items.length; i += LOOKUP_BATCH) {
      const part = items.slice(i, i + LOOKUP_BATCH);
      const rows = await this.fast<{ i: number; m: number; seq: number | null; client_seq: number | null; ops: Buffer | null }[]>`
        select v.i::int as i, mx.m, r.seq, r.client_seq, r.ops
          from unnest(${part.map((x) => x.pageId)}::uuid[], ${part.map((x) => x.clientId)}::int8[], ${part.map((x) => x.fromClientSeq)}::int8[])
               with ordinality as v(page, client, from_seq, i)
          cross join lateral (
            select coalesce(max(o.client_seq), 0)::float8 as m from page_ops o where o.page_id = v.page and o.client_id = v.client) mx
          left join lateral (
            select o.seq::float8 as seq, o.client_seq::float8 as client_seq, o.ops from page_ops o
             where o.page_id = v.page and o.client_id = v.client and o.client_seq >= v.from_seq
             order by o.client_seq limit 1024) r on true
         order by v.i, r.client_seq`;
      for (const r of rows) {
        const res = out[i + r.i - 1];
        res.maxClientSeq = r.m;
        if (r.seq !== null && r.ops) res.rows.push({ seq: r.seq, clientId: part[r.i - 1].clientId, clientSeq: r.client_seq ?? 0, ops: new Uint8Array(r.ops.buffer, r.ops.byteOffset, r.ops.byteLength) });
      }
    }
    return out;
  }

  /**
   * Streams journal rows with since < seq <= until in order, `batch` rows at a time. `lane` 'fast' for catch-up
   * tails (a subscriber waits), 'slow' for index replays.
   */
  async tail(pageId: string, since: number, until: number, onRows: (rows: JournalRow[]) => void | Promise<void>, batch = 256, lane: 'fast' | 'slow' = 'fast'): Promise<void> {
    const sql = lane === 'fast' ? this.fast : this.slow;
    const cursor = sql<{ seq: number; client_id: number; ops: Buffer }[]>`
      select seq::float8 as seq, client_id::float8 as client_id, ops from page_ops
       where page_id = ${pageId} and seq > ${since} and seq <= ${until}
       order by seq`.cursor(batch);
    for await (const rows of cursor) {
      await onRows(rows.map((r) => ({ seq: r.seq, clientId: r.client_id, clientSeq: 0, ops: new Uint8Array(r.ops.buffer, r.ops.byteOffset, r.ops.byteLength) })));
    }
  }

  /**
   * Structure section of the newest snapshot at or below `head` (uncompressed CFST bytes), from the blob store
   * (`<blob_key with .snap.gz -> .struct.gz>`) or the Postgres chunk fallback (part 1). Null = no snapshot yet
   * (a page that has never been compacted starts from an empty index and replays the whole journal).
   */
  async structure(pageId: string, head: number): Promise<{ bytes: Uint8Array; seq: number } | null> {
    const rows = await this.slow<{ seq: number; blob_key: string | null }[]>`
      select seq::float8 as seq, blob_key from page_snapshots
       where page_id = ${pageId} and seq <= ${head} order by seq desc limit 1`;
    if (!rows.length) return null;
    const { seq, blob_key } = rows[0];
    let gz: Buffer;
    if (blob_key) {
      const key = blob_key.endsWith('.snap.gz') ? blob_key.slice(0, -'.snap.gz'.length) + '.struct.gz' : `${blob_key}.struct.gz`;
      // the store validates keys; the read is capped like the inflation (SR-16)
      gz = await readBlob(this.blobs, key, this.maxStructureBytes + (1 << 20));
    } else {
      const chunks = await this.slow<{ data: Buffer }[]>`
        select data from page_snapshot_chunks where page_id = ${pageId} and seq = ${seq} and part = 1 order by idx`;
      if (!chunks.length) throw new Error(`snapshot ${pageId}@${seq} has no structure section`);
      gz = Buffer.concat(chunks.map((c) => c.data));
    }
    const raw = await gunzipAsync(gz, { maxOutputLength: this.maxStructureBytes });
    return { bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), seq };
  }

  /** Batched compaction-trigger update, at most once per second per owner (ADR 0010). */
  async updatePages(deltas: Map<string, PageDelta>): Promise<void> {
    if (!deltas.size) return;
    const ids: string[] = [];
    const heads: number[] = [];
    const ops: number[] = [];
    const bytes: number[] = [];
    const dels: number[] = [];
    const ats: string[] = [];
    for (const [id, d] of deltas) {
      ids.push(id);
      heads.push(d.head);
      ops.push(d.ops);
      bytes.push(d.bytes);
      dels.push(d.deletes);
      ats.push(new Date(d.at).toISOString());
    }
    await this.lane.run(() => this.write`
      update pages p
         set head_seq = greatest(p.head_seq, v.head),
             tail_ops = p.tail_ops + v.ops,
             tail_bytes = p.tail_bytes + v.bytes,
             tail_deletes = p.tail_deletes + v.dels,
             last_op_at = greatest(p.last_op_at, v.at)
        from unnest(${ids}::uuid[], ${heads}::int8[], ${ops}::int4[], ${bytes}::int8[], ${dels}::int4[], ${ats}::timestamptz[]) as v(id, head, ops, bytes, dels, at)
       where p.id = v.id`);
  }

  /** Current durable head of each page (commit conflict recovery). */
  async heads(pageIds: string[]): Promise<Map<string, number>> {
    const rows = await this.fast<{ page_id: string; head: number }[]>`
      select v.id::text as page_id, coalesce((select max(o.seq) from page_ops o where o.page_id = v.id), 0)::float8 as head
        from unnest(${pageIds}::uuid[]) as v(id)`;
    return new Map(rows.map((r) => [r.page_id, r.head]));
  }
}

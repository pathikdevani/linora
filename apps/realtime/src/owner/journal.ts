// Journal group commit of one room-owner thread (ADR 0010): accepted batches of all its rooms are appended
// with one `COPY page_ops FROM STDIN (FORMAT binary)` at most every GROUP_COMMIT_MS (sooner at
// GROUP_COMMIT_BYTES), on the owner's dedicated connection. Callers ACK and broadcast only from `onCommitted`,
// i.e. after Postgres confirmed the COPY. One COPY is in flight at a time; batches arriving meanwhile form the
// next one. Fully rejected batches (seq 0) travel through the same queue without a row so ACKs stay in order.

import { finished } from 'node:stream/promises';
import type { Writable } from 'node:stream';
import type { Sql } from '@linorahq/server-common';
import { COMMIT_BACKLOG_BYTES, DOC_RULES_VERSION, GROUP_COMMIT_BYTES, GROUP_COMMIT_MS } from '@linorahq/shared';

export interface CommitItem {
  pageBytes: Uint8Array; // 16-byte uuid
  seq: number; // 0 = nothing to journal (all ops rejected)
  clientId: number;
  clientSeq: number;
  userBytes: Uint8Array; // 16-byte uuid
  /** Op list (n + accepted ops), usually a view into the BROADCAST frame. */
  ops: Uint8Array;
  /** performance.now() when the owner received the batch. */
  t0: number;
}

/**
 * Serializes everything on the owner's commit connection. postgres.js refuses any query while a COPY stream is
 * open on that connection (COPY_IN_PROGRESS), so clientId blocks and the pages update queue behind the COPY.
 */
export class CommitLane {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.tail.then(fn, fn);
    this.tail = p.catch(() => {});
    return p;
  }
}

/** Commit latency above this (oldest waiting batch) makes new batches answer busy (ADR 0010). */
export const COMMIT_LAG_BUSY_MS = 200;

const SIGNATURE = Buffer.from('PGCOPY\n\xff\r\n\0', 'latin1');
const ROW_FIXED = 2 + (4 + 16) + (4 + 8) * 3 + (4 + 16) + (4 + 2) + 4;

export function uuidBytes(uuid: string): Uint8Array {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

function putI64(b: Buffer, off: number, v: number) {
  b.writeUInt32BE(Math.floor(v / 4294967296) >>> 0, off);
  b.writeUInt32BE(v >>> 0, off + 4);
}

/** PGCOPY binary stream for page_ops (page_id, seq, client_id, client_seq, user_id, rules_version, ops). */
export function encodeCopy(items: readonly CommitItem[]): Buffer {
  let size = SIGNATURE.length + 8 + 2;
  for (const it of items) if (it.seq > 0) size += ROW_FIXED + it.ops.length;
  const b = Buffer.allocUnsafe(size);
  let p = SIGNATURE.copy(b, 0);
  b.writeInt32BE(0, p); // flags
  b.writeInt32BE(0, p + 4); // header extension length
  p += 8;
  for (const it of items) {
    if (it.seq === 0) continue;
    b.writeInt16BE(7, p);
    p += 2;
    b.writeInt32BE(16, p);
    b.set(it.pageBytes, p + 4);
    p += 20;
    b.writeInt32BE(8, p);
    putI64(b, p + 4, it.seq);
    p += 12;
    b.writeInt32BE(8, p);
    putI64(b, p + 4, it.clientId);
    p += 12;
    b.writeInt32BE(8, p);
    putI64(b, p + 4, it.clientSeq);
    p += 12;
    b.writeInt32BE(16, p);
    b.set(it.userBytes, p + 4);
    p += 20;
    b.writeInt32BE(2, p);
    b.writeInt16BE(DOC_RULES_VERSION, p + 4);
    p += 6;
    b.writeInt32BE(it.ops.length, p);
    b.set(it.ops, p + 4);
    p += 4 + it.ops.length;
  }
  b.writeInt16BE(-1, p);
  return b;
}

export interface JournalHooks<T extends CommitItem> {
  onCommitted(items: T[], ms: number, rows: number): void;
  /** COPY failed (after retries for transient errors): returns the items to retry; the rest were handled. */
  onFailed(items: T[], err: unknown): Promise<T[]>;
}

export class Journal<T extends CommitItem> {
  private readonly sql: Sql;
  private readonly lane: CommitLane;
  private readonly hooks: JournalHooks<T>;
  private queue: T[] = [];
  private queueBytes = 0;
  private inFlight: T[] | null = null;
  private inFlightBytes = 0;
  private lastStart = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private flushWaiters: (() => void)[] = [];
  /** Duration of the last COPY (ms). */
  lastMs = 0;

  constructor(sql: Sql, lane: CommitLane, hooks: JournalHooks<T>) {
    this.sql = sql;
    this.lane = lane;
    this.hooks = hooks;
  }

  /** Bytes accepted but not yet durable (backlog). */
  get backlogBytes(): number {
    return this.queueBytes + this.inFlightBytes;
  }

  /** Age of the oldest waiting batch (ms). */
  lagMs(now = performance.now()): number {
    const first = this.inFlight?.[0] ?? this.queue[0];
    return first ? now - first.t0 : 0;
  }

  /** New batches should answer busy (commit too slow or backlog too large). */
  overloaded(now = performance.now()): boolean {
    return this.backlogBytes > COMMIT_BACKLOG_BYTES || this.lagMs(now) > COMMIT_LAG_BUSY_MS;
  }

  get idle(): boolean {
    return !this.inFlight && this.queue.length === 0;
  }

  add(item: T): void {
    this.queue.push(item);
    this.queueBytes += item.ops.length;
    this.schedule();
  }

  /** Removes queued (not in-flight) items matching `pred`; returns them in order. */
  removeWhere(pred: (it: T) => boolean): T[] {
    const out: T[] = [];
    const keep: T[] = [];
    for (const it of this.queue) (pred(it) ? out : keep).push(it);
    this.queue = keep;
    for (const it of out) this.queueBytes -= it.ops.length;
    return out;
  }

  /** Resolves once everything queued so far is committed (or failed). */
  flush(): Promise<void> {
    if (this.idle) return Promise.resolve();
    this.lastStart = 0;
    this.schedule();
    return new Promise((resolve) => this.flushWaiters.push(resolve));
  }

  private schedule() {
    if (this.inFlight || this.timer || this.queue.length === 0) return;
    const wait = this.queueBytes >= GROUP_COMMIT_BYTES ? 0 : Math.max(0, this.lastStart + GROUP_COMMIT_MS - performance.now());
    if (wait <= 0) void this.commit();
    else this.timer = setTimeout(() => {
      this.timer = null;
      void this.commit();
    }, wait);
  }

  private async commit() {
    if (this.inFlight || this.queue.length === 0) return;
    const items = this.queue;
    this.queue = [];
    this.inFlight = items;
    this.inFlightBytes = this.queueBytes;
    this.queueBytes = 0;
    this.lastStart = performance.now();
    let rows = 0;
    for (const it of items) if (it.seq > 0) rows++;
    try {
      if (rows > 0) {
        await this.lane.run(async () => {
          const stream = (await this.sql`copy page_ops (page_id, seq, client_id, client_seq, user_id, rules_version, ops) from stdin (format binary)`.writable()) as Writable;
          stream.end(encodeCopy(items));
          await finished(stream);
        });
      }
      const ms = performance.now() - this.lastStart;
      this.lastMs = ms;
      this.failures = 0;
      this.inFlight = null;
      this.inFlightBytes = 0;
      this.hooks.onCommitted(items, ms, rows);
    } catch (err) {
      this.failures++;
      const transient = isTransient(err);
      let retry: T[] = items;
      if (!transient || this.failures >= 5) retry = await this.hooks.onFailed(items, err);
      this.inFlight = null;
      this.inFlightBytes = 0;
      if (retry.length) {
        // retried items keep their order ahead of newer ones
        this.queue = retry.concat(this.queue);
        for (const it of retry) this.queueBytes += it.ops.length;
      }
      const backoff = Math.min(1000, 25 * 2 ** Math.min(this.failures, 6));
      this.lastStart = performance.now() + backoff - GROUP_COMMIT_MS;
    } finally {
      if (this.idle && this.flushWaiters.length) {
        const w = this.flushWaiters;
        this.flushWaiters = [];
        for (const f of w) f();
      }
      this.schedule();
    }
  }
}

/** Connection loss and similar: retry the same COPY. Constraint violations and the like are not transient. */
function isTransient(err: unknown): boolean {
  const code = (err as { code?: string }).code ?? '';
  if (code === '23505' || code.startsWith('22') || code.startsWith('42')) return false;
  return true;
}

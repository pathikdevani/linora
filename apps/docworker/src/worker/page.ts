// One materialized page in a doc worker: the Doc, its change ring, freshness state and read-your-writes
// waiters. Batches arrive from the realtime follower (live) or from journal catch-ups (cold start, gaps,
// follower down); both go through applyBatch, which skips seqs already applied, so overlapping sources are
// harmless. While a catch-up runs, live batches are queued and drained afterwards in seq order.

import type { Doc } from '@linorahq/doc';
import type { Op } from '@linorahq/shared';
import { ChangeRing } from '../changes.ts';
import { applyBatch, applyRow } from '../materialize.ts';
import type { Store } from '../store.ts';

interface Waiter {
  seq: number;
  resolve: (ok: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Pending {
  seq: number;
  client: number;
  ops: Op[];
}

export class CachedPage {
  readonly pageId: string;
  readonly fileId: string;
  doc: Doc;
  readonly ring: ChangeRing;
  /** Last measured doc bytes + ring bytes (what the cache accounts). */
  bytes = 0;
  lastUsed = Date.now();
  /** Follower subscribed and synced (live batches flow). */
  live = false;
  lastCatchup = 0;
  evicted = false;
  /** Batches applied since load (metrics). */
  applied = 0;
  private waiters: Waiter[] = [];
  private catching: Promise<void> | null = null;
  private queue: Pending[] = [];
  /** Called after any batch is applied (cache re-measures bytes). */
  onChange: ((p: CachedPage) => void) | null = null;

  constructor(pageId: string, fileId: string, doc: Doc, ring: ChangeRing) {
    this.pageId = pageId;
    this.fileId = fileId;
    this.doc = doc;
    this.ring = ring;
  }

  get seq(): number {
    return this.doc.seq;
  }

  measure(): number {
    this.bytes = this.doc.bytes() + this.ring.bytes;
    return this.bytes;
  }

  /** A sequenced batch from the follower. Returns 'gap' when rows are missing (a catch-up was started). */
  liveBatch(seq: number, client: number, ops: Op[], store: Store | null): 'applied' | 'dup' | 'queued' | 'gap' {
    if (this.evicted) return 'dup';
    if (seq <= this.doc.seq) return 'dup';
    if (this.catching) {
      this.queue.push({ seq, client, ops });
      return 'queued';
    }
    if (seq !== this.doc.seq + 1 && store) {
      this.queue.push({ seq, client, ops });
      void this.catchUp(store, seq - 1);
      return 'gap';
    }
    this.applyOne(seq, client, ops);
    this.settle();
    return 'applied';
  }

  private applyOne(seq: number, client: number, ops: readonly Op[]): void {
    if (applyBatch(this.doc, seq, client, ops)) {
      this.ring.record(this.doc, client);
      this.applied++;
    }
  }

  /** Resolves waiters whose seq is reached and tells the cache about growth. */
  private settle(): void {
    if (this.waiters.length) {
      const s = this.doc.seq;
      const keep: Waiter[] = [];
      for (const w of this.waiters) {
        if (w.seq <= s) {
          clearTimeout(w.timer);
          w.resolve(true);
        } else keep.push(w);
      }
      this.waiters = keep;
    }
    this.onChange?.(this);
  }

  /** Applies journal rows after doc.seq (up to `until`, default the head). Single-flight. */
  catchUp(store: Store, until?: number): Promise<void> {
    if (this.catching) return this.catching;
    const run = async () => {
      try {
        const head = until ?? (await store.head(this.pageId));
        await store.journal(this.pageId, this.doc.seq, head, (rows) => {
          if (this.evicted) return;
          for (const r of rows) if (applyRow(this.doc, r)) {
            this.ring.record(this.doc, r.clientId);
            this.applied++;
          }
        });
        this.lastCatchup = Date.now();
      } finally {
        this.catching = null;
        const q = this.queue;
        this.queue = [];
        q.sort((a, b) => a.seq - b.seq);
        for (const b of q) this.applyOne(b.seq, b.client, b.ops);
        this.settle();
      }
    };
    this.catching = run();
    return this.catching;
  }

  /** Waits until doc.seq >= seq or `ms` passes. */
  waitFor(seq: number, ms: number): Promise<boolean> {
    if (this.doc.seq >= seq) return Promise.resolve(true);
    return new Promise((resolve) => {
      const w: Waiter = {
        seq,
        resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w);
          resolve(this.doc.seq >= seq);
        }, ms),
      };
      this.waiters.push(w);
    });
  }

  /** Drops waiters (eviction/shutdown). */
  dispose(): void {
    this.evicted = true;
    this.live = false;
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.resolve(false);
    }
    this.waiters = [];
    this.queue = [];
  }
}

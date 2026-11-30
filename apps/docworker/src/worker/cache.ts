// LRU of materialized pages under a hard byte cap (doc-workers.md): accounted bytes = sum of doc.bytes() +
// change-ring bytes of cached pages + reservations of loads in flight. A load is admitted only after evicting
// least-recently-used pages until its estimate fits; after the load the real size is measured and the cap is
// enforced again (never evicting the page just loaded unless it alone exceeds the cap, which is answered 503).
// Live growth (applied batches) re-measures the page and evicts other pages as needed.

import { estimatePageBytes, type Logger } from '@linorahq/server-common';
import { ChangeRing } from '../changes.ts';
import { materialize, MaterializeError } from '../materialize.ts';
import type { SnapshotMeta, Store } from '../store.ts';
import { CachedPage } from './page.ts';

/** Admission estimate per raw snapshot byte and per node: shared with the API's pool routing (server-common). */
export { ESTIMATE_PER_NODE, ESTIMATE_PER_RAW_BYTE } from '@linorahq/server-common';

export class PageNotFound extends Error {}
export class PageTooLarge extends Error {}

export interface CacheEvents {
  loaded?: (p: CachedPage, ms: number) => void;
  evicted?: (p: CachedPage, why: 'lru' | 'too_large' | 'explicit') => void;
}

export function estimateBytes(meta: SnapshotMeta): number {
  return estimatePageBytes({ rawBytes: meta.rawBytes, nodeCount: meta.nodeCount });
}

export class PageCache {
  readonly maxBytes: number;
  private readonly store: Store;
  private readonly log: Logger;
  private readonly events: CacheEvents;
  /** Map order = LRU order (oldest first). */
  private readonly pages = new Map<string, CachedPage>();
  private readonly loading = new Map<string, Promise<CachedPage>>();
  private reserved = 0;
  private used = 0;
  /** Highest accounted total ever seen (tests assert it never exceeds the cap). */
  peak = 0;
  loads = 0;
  evictions = 0;

  constructor(store: Store, maxBytes: number, log: Logger, events: CacheEvents = {}) {
    this.store = store;
    this.maxBytes = maxBytes;
    this.log = log;
    this.events = events;
  }

  get size(): number {
    return this.pages.size;
  }

  get usedBytes(): number {
    return this.used;
  }

  get accountedBytes(): number {
    return this.used + this.reserved;
  }

  values(): IterableIterator<CachedPage> {
    return this.pages.values();
  }

  peek(pageId: string): CachedPage | undefined {
    return this.pages.get(pageId);
  }

  /** Cached page (touching it) or a fresh load. Throws PageNotFound / PageTooLarge. */
  async get(pageId: string, fileId: string): Promise<CachedPage> {
    const hit = this.pages.get(pageId);
    if (hit) {
      if (hit.fileId !== fileId) throw new PageNotFound(`page ${pageId} is not in file ${fileId}`);
      this.pages.delete(pageId);
      this.pages.set(pageId, hit);
      hit.lastUsed = Date.now();
      return hit;
    }
    let p = this.loading.get(pageId);
    if (!p) {
      p = this.load(pageId).finally(() => this.loading.delete(pageId));
      this.loading.set(pageId, p);
    }
    const page = await p;
    if (page.fileId !== fileId) throw new PageNotFound(`page ${pageId} is not in file ${fileId}`);
    return page;
  }

  private async load(pageId: string): Promise<CachedPage> {
    const row = await this.store.page(pageId);
    if (!row || row.deleted) throw new PageNotFound(`page ${pageId} not found`);
    let reservation = 0;
    const t0 = performance.now();
    let ring: ChangeRing | null = null;
    try {
      const m = await materialize(this.store, pageId, {
        trackChanges: true,
        tombstones: false,
        admit: (meta) => {
          const est = estimateBytes(meta);
          if (est > this.maxBytes) throw new PageTooLarge(`page ${pageId} needs ~${est} bytes, over the ${this.maxBytes}-byte cache cap`);
          this.makeRoom(est, null);
          reservation = est;
          this.reserved += est;
          this.bump();
          ring = new ChangeRing(meta.seq);
        },
        onRow: (doc, r) => ring!.record(doc, r.clientId),
      });
      const page = new CachedPage(pageId, row.fileId, m.doc, ring!);
      page.lastCatchup = Date.now();
      page.measure();
      this.reserved -= reservation;
      reservation = 0;
      if (page.bytes > this.maxBytes) {
        page.dispose();
        throw new PageTooLarge(`page ${pageId} holds ${page.bytes} bytes, over the ${this.maxBytes}-byte cache cap`);
      }
      this.makeRoom(page.bytes, null);
      this.pages.set(pageId, page);
      this.used += page.bytes;
      this.bump();
      page.onChange = (pg) => this.remeasure(pg);
      this.loads++;
      this.events.loaded?.(page, performance.now() - t0);
      return page;
    } catch (err) {
      if (err instanceof MaterializeError) throw new PageNotFound(err.message);
      throw err;
    } finally {
      this.reserved -= reservation;
    }
  }

  /** Evicts LRU pages (except `protect`) until `extra` more bytes fit under the cap. */
  private makeRoom(extra: number, protect: CachedPage | null): void {
    for (const p of this.pages.values()) {
      if (this.used + this.reserved + extra <= this.maxBytes) return;
      if (p === protect) continue;
      this.evict(p, 'lru');
    }
  }

  /** Re-measures a page after live growth and enforces the cap. */
  remeasure(p: CachedPage): void {
    if (p.evicted || this.pages.get(p.pageId) !== p) return;
    const before = p.bytes;
    p.measure();
    this.used += p.bytes - before;
    if (this.used + this.reserved > this.maxBytes) {
      if (p.bytes > this.maxBytes) this.evict(p, 'too_large');
      else this.makeRoom(0, p);
    }
    this.bump();
  }

  evict(p: CachedPage, why: 'lru' | 'too_large' | 'explicit' = 'explicit'): void {
    if (this.pages.get(p.pageId) !== p) return;
    this.pages.delete(p.pageId);
    this.used -= p.bytes;
    p.dispose();
    this.evictions++;
    this.events.evicted?.(p, why);
    this.log.debug('page evicted', { pageId: p.pageId, why, bytes: p.bytes });
  }

  /** Evicts every page of a file (file deleted, access revoked). */
  evictFile(fileId: string): void {
    for (const p of [...this.pages.values()]) if (p.fileId === fileId) this.evict(p, 'explicit');
  }

  clear(): void {
    for (const p of [...this.pages.values()]) this.evict(p, 'explicit');
  }

  private bump(): void {
    const t = this.used + this.reserved;
    if (t > this.peak) this.peak = t;
  }
}

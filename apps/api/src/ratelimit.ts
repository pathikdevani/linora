// Token buckets per key (IP /64, user, PAT, account, ...), global across API replicas (ADR 0306).
// Request path: purely local and synchronous: refill, take, note the consumption (one Map lookup, one Set add).
// Off the request path, RateSync upserts the consumption of every key touched since the last tick into the
// UNLOGGED api_rate_buckets table in ONE statement per tick (default 250 ms) and adopts each key's global level.
// So a client spread over N replicas gets the configured rate overall; the overshoot is bounded by what the
// replicas admit locally during one tick, and repaid as debt (the global level can go down to -burst).
// If Postgres is unreachable the buckets keep working locally (fail open to per-replica limits).
// Memory is bounded (SR-10): the sweep drops only full buckets with nothing to sync, never depleted ones; when
// the map is still full, NEW keys are refused (fail closed) instead of evicting an attacker's empty bucket.
// Consumption is tracked for sync (pending, dirty) only once a RateSync is attached: with LINORA_API_RATE_STORE=local
// nothing would ever clear it, so every key ever used stayed pinned and new clients were refused for good (S2-S2).

import { createHash } from 'node:crypto';
import type { Logger, Sql } from '@linorahq/server-common';
import type { BucketSpec } from './config.ts';

interface Bucket {
  tokens: number;
  last: number;
  /** Consumed locally since the last sync was sent. */
  pending: number;
  /** Sent in the sync now in flight (added back if that sync fails). */
  inflight: number;
}

export class RateLimiter {
  readonly name: string;
  readonly perSec: number;
  readonly burst: number;
  private readonly buckets = new Map<string, Bucket>();
  private readonly perMs: number;
  private readonly maxKeys: number;
  /** Keys taken from (or refused) since the last sync. */
  readonly dirty = new Set<string>();
  /** New keys refused because the map was full of non-evictable buckets. */
  refusedNew = 0;
  /** A RateSync drives this limiter: track consumption (pending, dirty) for it. Off with the local store (S2-S2). */
  private synced = false;

  /**
   * Keep syncing every bucket that is not full, touched or not (lockout limiters: a replica must see failures
   * counted on other replicas before it admits the next attempt). Those keys are few: accounts with recent failures.
   */
  readonly follow: boolean;

  constructor(spec: BucketSpec, maxKeys = 100_000, name = 'limit', follow = false) {
    this.name = name;
    this.follow = follow;
    this.perSec = spec.perSec;
    this.perMs = spec.perSec / 1000;
    this.burst = spec.burst;
    this.maxKeys = maxKeys;
  }

  /** Called by RateSync: from now on consumption is tracked until each sync collects it. */
  attachSync(): void {
    this.synced = true;
  }

  private refill(b: Bucket, now: number): void {
    if (now > b.last) {
      b.tokens = Math.min(this.burst, b.tokens + (now - b.last) * this.perMs);
      b.last = now;
    }
  }

  /** Takes `cost` tokens. Returns 0 when allowed, else seconds until enough tokens are back. */
  take(key: string, now: number, cost = 1): number {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) {
        this.sweep(now);
        if (this.buckets.size >= this.maxKeys) {
          this.refusedNew++;
          return 1;
        }
      }
      b = { tokens: this.burst, last: now, pending: 0, inflight: 0 };
      this.buckets.set(key, b);
    } else this.refill(b, now);
    if (this.synced) this.dirty.add(key);
    if (b.tokens >= cost) {
      b.tokens -= cost;
      if (this.synced) b.pending += cost;
      return 0;
    }
    return (cost - b.tokens) / this.perMs / 1000;
  }

  /**
   * Remaining tokens without taking any (checks that must not consume, e.g. login lockout). `refresh` also
   * tracks the key: it gets a bucket (so a later take() has room) and the next sync pulls its global level
   * (consumption on other replicas) into this one. A key that cannot be tracked because the map is full of
   * depleted buckets reads as empty: the caller fails closed instead of running unlimited (S2-S2).
   */
  peek(key: string, now: number, refresh = false): number {
    let b = this.buckets.get(key);
    if (!b && refresh) {
      if (this.buckets.size >= this.maxKeys) {
        this.sweep(now);
        if (this.buckets.size >= this.maxKeys) {
          this.refusedNew++;
          return 0;
        }
      }
      b = { tokens: this.burst, last: now, pending: 0, inflight: 0 };
      this.buckets.set(key, b);
    }
    if (b && refresh && this.synced) this.dirty.add(key);
    return b ? Math.min(this.burst, b.tokens + Math.max(0, now - b.last) * this.perMs) : this.burst;
  }

  get size(): number {
    return this.buckets.size;
  }

  /** Drops buckets that have refilled completely and have nothing to sync. Depleted buckets are never dropped. */
  sweep(now: number): void {
    for (const [k, b] of this.buckets) {
      if (b.pending === 0 && b.inflight === 0 && !this.dirty.has(k) && b.tokens + Math.max(0, now - b.last) * this.perMs >= this.burst) this.buckets.delete(k);
    }
  }

  // ------------------------------------------------------------ sync (RateSync only)

  /** Moves the pending consumption of every dirty key into flight; returns [key, delta] pairs. */
  beginSync(now = Date.now()): [string, number][] {
    const out: [string, number][] = [];
    if (this.follow) {
      for (const [k, b] of this.buckets) if (!this.dirty.has(k) && b.tokens + Math.max(0, now - b.last) * this.perMs < this.burst) this.dirty.add(k);
    }
    for (const k of this.dirty) {
      const b = this.buckets.get(k);
      if (!b) continue;
      b.inflight += b.pending;
      out.push([k, b.pending]);
      b.pending = 0;
    }
    this.dirty.clear();
    return out;
  }

  /** The store's global level for `key` after our in-flight delta; local consumption since then still counts. */
  adopt(key: string, globalTokens: number, now: number): void {
    const b = this.buckets.get(key);
    if (!b) return;
    b.inflight = 0;
    b.tokens = Math.min(this.burst, globalTokens) - b.pending;
    b.last = now;
  }

  /** The sync failed or skipped the key: keep its consumption for the next one. */
  restore(key: string): void {
    const b = this.buckets.get(key);
    if (!b) return;
    b.pending += b.inflight;
    b.inflight = 0;
    this.dirty.add(key);
  }
}

/** Store key: 16 bytes of sha256(limiter | key). Fixed size, and no IPs or emails at rest. */
export function storeKey(limiter: string, key: string): Buffer {
  return createHash('sha256').update(limiter).update('|').update(key).digest().subarray(0, 16);
}

export interface RateSyncStats {
  ticks: number;
  rows: number;
  errors: number;
  lastMs: number;
}

/**
 * Periodic sync of local buckets with the shared Postgres table (ADR 0306): one upsert per tick for every touched
 * key of every limiter, sorted by key (a consistent row-lock order across replicas, so no deadlocks).
 */
export class RateSync {
  private readonly sql: Sql;
  private readonly limiters: readonly RateLimiter[];
  private readonly intervalMs: number;
  private readonly log: Logger;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private lastCleanup = 0;
  readonly stats: RateSyncStats = { ticks: 0, rows: 0, errors: 0, lastMs: 0 };

  constructor(sql: Sql, limiters: readonly RateLimiter[], intervalMs: number, log: Logger) {
    this.sql = sql;
    this.limiters = limiters;
    this.intervalMs = intervalMs;
    this.log = log;
    for (const l of limiters) l.attachSync();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
    await this.tick();
  }

  /** One sync round (also called directly by tests). Never throws. */
  tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.run().finally(() => (this.running = null));
    return this.running;
  }

  private async run(): Promise<void> {
    const entries: { lim: RateLimiter; key: string; sk: Buffer; hex: string; delta: number }[] = [];
    for (const lim of this.limiters) {
      for (const [key, delta] of lim.beginSync()) {
        const sk = storeKey(lim.name, key);
        entries.push({ lim, key, sk, hex: sk.toString('hex'), delta });
      }
    }
    const now = Date.now();
    if (now - this.lastCleanup > 60_000) {
      this.lastCleanup = now;
      await this.cleanup().catch((err) => this.log.warn('rate bucket cleanup failed', { err }));
    }
    if (!entries.length) return;
    entries.sort((a, b) => (a.hex < b.hex ? -1 : a.hex > b.hex ? 1 : 0));
    const t0 = performance.now();
    try {
      const rows = await this.sql<{ key: Buffer; tokens: number }[]>`
        insert into api_rate_buckets as b (key, tokens, at, rate, burst, last_delta)
        select v.k, v.burst - v.d, now(), v.r, v.burst, v.d
          from unnest(${entries.map((e) => e.sk)}::bytea[], ${entries.map((e) => e.delta)}::float8[],
                      ${entries.map((e) => e.lim.perSec)}::float8[], ${entries.map((e) => e.lim.burst)}::float8[]) as v(k, d, r, burst)
         order by v.k
        on conflict (key) do update set
          tokens = greatest(-excluded.burst, least(excluded.burst, b.tokens + extract(epoch from (now() - b.at)) * excluded.rate) - excluded.last_delta),
          at = now(), rate = excluded.rate, burst = excluded.burst, last_delta = excluded.last_delta
        returning key, tokens`;
      const byKey = new Map<string, number>();
      for (const r of rows) byKey.set(r.key.toString('hex'), r.tokens);
      const at = Date.now();
      for (const e of entries) {
        const g = byKey.get(e.hex);
        if (g === undefined) e.lim.restore(e.key);
        else e.lim.adopt(e.key, g, at);
      }
      this.stats.ticks++;
      this.stats.rows += entries.length;
      this.stats.lastMs = performance.now() - t0;
    } catch (err) {
      for (const e of entries) e.lim.restore(e.key);
      this.stats.errors++;
      if (this.stats.errors % 100 === 1) this.log.warn('rate limit sync failed; limits are per replica until it recovers', { err });
    }
  }

  /** Deletes rows idle longer than any bucket needs to refill (an absent row = a full bucket). Bounded. */
  private async cleanup(): Promise<void> {
    let maxRefillS = 60;
    for (const l of this.limiters) maxRefillS = Math.max(maxRefillS, l.burst / l.perSec);
    await this.sql`
      delete from api_rate_buckets where key in (
        select key from api_rate_buckets where at < now() - make_interval(secs => ${Math.ceil(maxRefillS * 2)}) limit 10000)`;
  }
}

/** Small bounded TTL cache (Map insertion order = age). Entries are invalidated early by linora_auth events. */
export class TtlCache<V> {
  private readonly map = new Map<string, { v: V; exp: number }>();
  private readonly ttlMs: number;
  private readonly max: number;

  constructor(ttlMs: number, max: number) {
    this.ttlMs = ttlMs;
    this.max = max;
  }

  get(key: string, now: number): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.exp <= now) {
      this.map.delete(key);
      return undefined;
    }
    return e.v;
  }

  set(key: string, v: V, now: number): void {
    if (this.max <= 0 || this.ttlMs <= 0) return;
    this.map.delete(key);
    if (this.map.size >= this.max) {
      const oldest = this.map.keys().next();
      if (!oldest.done) this.map.delete(oldest.value);
    }
    this.map.set(key, { v, exp: now + this.ttlMs });
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  deleteWhere(pred: (key: string, v: V) => boolean): void {
    for (const [k, e] of this.map) if (pred(k, e.v)) this.map.delete(k);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

/**
 * Concurrency caps per key (SR-01: one expensive query in flight per user, a few per IP). Memory is one map
 * entry per key with requests in flight right now; entries are deleted when their count drops to zero.
 */
export class InflightGate {
  private readonly counts = new Map<string, number>();

  /** Takes one slot under every key (each with its own cap); returns the release function, or null when any cap is full. */
  enter(keys: readonly (readonly [key: string, max: number])[]): (() => void) | null {
    for (const [k, max] of keys) if ((this.counts.get(k) ?? 0) >= max) return null;
    for (const [k] of keys) this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      for (const [k] of keys) {
        const n = (this.counts.get(k) ?? 1) - 1;
        if (n <= 0) this.counts.delete(k);
        else this.counts.set(k, n);
      }
    };
  }

  /** Keys with requests in flight. */
  get size(): number {
    return this.counts.size;
  }
}

// Small capacity primitives for the hosted (HTTP) transport: a concurrency gate with a bounded queue, a
// process-wide byte budget for request bodies being read, per-key token buckets and a TTL cache with a
// size cap. Everything here is bounded: nothing grows with what a client sends. (No dependency: the API's
// versions live in apps/api and the adapter imports only public packages.)

/** At most `max` holders; up to `maxQueued` more wait in order; beyond that, enter() answers false. */
export class Gate {
  readonly max: number;
  readonly maxQueued: number;
  running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(max: number, maxQueued: number) {
    this.max = max;
    this.maxQueued = maxQueued;
  }

  get queued(): number {
    return this.waiting.length;
  }

  get busy(): boolean {
    return this.running > 0 || this.waiting.length > 0;
  }

  /** Resolves true once a slot is held (call leave() after), or false at once when the queue is full. */
  enter(): Promise<boolean> {
    if (this.running < this.max) {
      this.running++;
      return Promise.resolve(true);
    }
    if (this.waiting.length >= this.maxQueued) return Promise.resolve(false);
    return new Promise((resolve) => this.waiting.push(() => resolve(true)));
  }

  leave(): void {
    const next = this.waiting.shift();
    if (next) next(); // the slot passes straight to the next waiter
    else this.running--;
  }
}

/** Bytes held by in-flight request bodies, process-wide. */
export class ByteBudget {
  readonly max: number;
  used = 0;

  constructor(max: number) {
    this.max = max;
  }

  take(n: number): boolean {
    if (this.used + n > this.max) return false;
    this.used += n;
    return true;
  }

  give(n: number): void {
    this.used = Math.max(0, this.used - n);
  }
}

/** Token buckets per key (e.g. client IP), at most `maxKeys` (full, idle buckets are dropped first). */
export class KeyedBuckets {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  readonly perSec: number;
  readonly burst: number;
  readonly maxKeys: number;

  constructor(perSec: number, burst: number, maxKeys = 50_000) {
    this.perSec = perSec;
    this.burst = burst;
    this.maxKeys = maxKeys;
  }

  /** 0 = allowed (one token taken); otherwise seconds to wait. */
  take(key: string, now = Date.now()): number {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.sweep(now);
      if (this.buckets.size >= this.maxKeys) return 1; // table full of active keys: shed load
      b = { tokens: this.burst, at: now };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.perSec);
    b.at = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return (1 - b.tokens) / this.perSec;
  }

  /** Drops buckets that have refilled (they behave like new ones). */
  sweep(now = Date.now()): void {
    for (const [k, b] of this.buckets) if (b.tokens + ((now - b.at) / 1000) * this.perSec >= this.burst) this.buckets.delete(k);
  }

  get size(): number {
    return this.buckets.size;
  }
}

/** Map with per-entry expiry and a size cap (oldest inserted dropped first). */
export class TtlCache<V> {
  private readonly m = new Map<string, { v: V; until: number }>();
  readonly ttlMs: number;
  readonly maxEntries: number;

  constructor(ttlMs: number, maxEntries: number) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  get(k: string, now = Date.now()): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (e.until <= now) {
      this.m.delete(k);
      return undefined;
    }
    return e.v;
  }

  set(k: string, v: V, now = Date.now()): void {
    this.m.delete(k);
    this.m.set(k, { v, until: now + this.ttlMs });
    while (this.m.size > this.maxEntries) this.m.delete(this.m.keys().next().value!);
  }

  sweep(now = Date.now()): void {
    for (const [k, e] of this.m) if (e.until <= now) this.m.delete(k);
  }

  get size(): number {
    return this.m.size;
  }
}

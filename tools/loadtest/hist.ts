// Log-linear latency histogram (microseconds) for the load-test generator: 16 sub-buckets per power of two
// (~6% resolution) from 1 us to ~35 min, fixed 448 Float64 slots. Recording is a few integer ops and one array
// increment, so every received frame can be sampled. Workers send sparse snapshots; the coordinator merges them.

export const HIST_BUCKETS = 448;

export function bucketOf(us: number): number {
  if (!(us >= 1)) return 0;
  const v = us >= 0x7fffffff ? 0x7fffffff : Math.floor(us);
  if (v < 16) return v;
  const e = 31 - Math.clz32(v);
  return 16 + (e - 4) * 16 + ((v >>> (e - 4)) & 15);
}

/** Lower bound (inclusive, us) of bucket i. */
export function bucketLow(i: number): number {
  if (i < 16) return i;
  const e = ((i - 16) >> 4) + 4;
  return (16 + ((i - 16) & 15)) * 2 ** (e - 4);
}

export interface HistSnapshot {
  n: number;
  sum: number;
  max: number;
  /** [bucket, count] pairs, non-zero buckets only. */
  b: [number, number][];
}

export class Hist {
  readonly counts = new Float64Array(HIST_BUCKETS);
  n = 0;
  sum = 0;
  max = 0;

  record(us: number): void {
    this.counts[bucketOf(us)]++;
    this.n++;
    this.sum += us;
    if (us > this.max) this.max = us;
  }

  reset(): void {
    this.counts.fill(0);
    this.n = 0;
    this.sum = 0;
    this.max = 0;
  }

  snapshot(): HistSnapshot {
    const b: [number, number][] = [];
    for (let i = 0; i < HIST_BUCKETS; i++) if (this.counts[i]) b.push([i, this.counts[i]]);
    return { n: this.n, sum: this.sum, max: this.max, b };
  }

  merge(s: HistSnapshot): void {
    for (const [i, c] of s.b) this.counts[i] += c;
    this.n += s.n;
    this.sum += s.sum;
    if (s.max > this.max) this.max = s.max;
  }

  /** q-quantile in us: upper bound of the bucket holding it, capped at the observed max (conservative). */
  quantile(q: number): number {
    if (!this.n) return NaN;
    const target = Math.max(1, Math.ceil(q * this.n));
    let cum = 0;
    for (let i = 0; i < HIST_BUCKETS; i++) {
      cum += this.counts[i];
      if (cum >= target) return Math.min(i + 1 < HIST_BUCKETS ? bucketLow(i + 1) : Infinity, this.max);
    }
    return this.max;
  }

  mean(): number {
    return this.n ? this.sum / this.n : NaN;
  }
}

export function histFrom(s: HistSnapshot | undefined): Hist {
  const h = new Hist();
  if (s) h.merge(s);
  return h;
}

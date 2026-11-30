// Deterministic simulated clock (Timers) for sync tests: timers fire in (time, insertion) order, and
// microtasks/promise chains are drained after every timer, so async code paths interleave like they would
// on a real event loop but with no wall-clock dependence.

import type { Timers } from '../../src/env.ts';

interface Entry {
  at: number;
  id: number;
  fn: () => void;
}

const drain = () => new Promise<void>((r) => setImmediate(r));

export class SimClock implements Timers {
  private t = 0;
  private nextId = 1;
  private heap: Entry[] = [];
  private readonly cancelled = new Set<number>();

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const e = { at: this.t + Math.max(0, ms), id: this.nextId++, fn };
    this.push(e);
    return e.id;
  }

  clearTimeout(h: unknown): void {
    if (typeof h === 'number') this.cancelled.add(h);
  }

  get pending(): number {
    return this.heap.length - this.cancelled.size;
  }

  /** Runs every timer due up to `now + ms`, then sets the clock there. */
  async advance(ms: number): Promise<void> {
    await this.runUntil(this.t + ms);
  }

  async runUntil(until: number): Promise<void> {
    await drain();
    for (;;) {
      const e = this.peek();
      if (!e || e.at > until) break;
      this.pop();
      if (this.cancelled.delete(e.id)) continue;
      this.t = Math.max(this.t, e.at);
      e.fn();
      await drain();
    }
    this.t = Math.max(this.t, until);
  }

  /** Runs until no timer is due within `maxMs` (or `cond` holds), returns false on timeout. */
  async settle(cond: () => boolean, maxMs = 120_000, stepMs = 5): Promise<boolean> {
    const end = this.t + maxMs;
    while (this.t < end) {
      await this.advance(stepMs);
      if (cond()) return true;
    }
    return cond();
  }

  private peek(): Entry | undefined {
    while (this.heap.length && this.cancelled.has(this.heap[0].id)) {
      this.cancelled.delete(this.heap[0].id);
      this.pop();
    }
    return this.heap[0];
  }

  private less(a: Entry, b: Entry): boolean {
    return a.at < b.at || (a.at === b.at && a.id < b.id);
  }

  private push(e: Entry): void {
    const h = this.heap;
    h.push(e);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(h[i], h[p])) break;
      [h[i], h[p]] = [h[p], h[i]];
      i = p;
    }
  }

  private pop(): Entry | undefined {
    const h = this.heap;
    const top = h[0];
    const last = h.pop();
    if (h.length && last) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && this.less(h[l], h[m])) m = l;
        if (r < h.length && this.less(h[r], h[m])) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m], h[i]];
        i = m;
      }
    }
    return top;
  }
}

// Node id <-> handle map, E2 layout (ADR 0024 / 0104): run-length ids, ~0 B per node for content
// created in bulk (generators, imports, snapshot loads).
// - Client per handle: sorted handle ranges -> client slot (one run per client switch in handle order).
// - Counter per handle, in chunks of 1,024 handles: an *affine* chunk stores only a base
//   (counter = base + offset in chunk); a chunk turns *explicit* (a 4 KB Uint32 block) the first time
//   one of its handles gets a counter off that line (handle reuse, interleaved creates).
// - id -> handle: per client slot, sorted affine segments (counter range -> handle range); ids at
//   explicit positions go to a dense Int32 table over the client's counter range, or a sparse hash
//   when too sparse (the E1 scheme). A lookup tries the explicit table, then a segment, and verifies
//   the handle still carries the id (a freed handle may have been reused by another id).
// Worst case (every chunk explicit) costs what E1 did: 4 B counter + 4 B reverse per node.

import { COUNTER_LIMIT } from '@linorahq/shared';
import { F64Map } from './table.ts';

const SHIFT = 10;
const CHUNK = 1 << SHIFT;
const MASK = CHUNK - 1;
/** chunkMode values: >= 0 = explicit block index. */
const UNSET = -2;
const AFFINE = -1;

/** Affine segments of one client slot, sorted by counter, non-overlapping. */
class Segments {
  c = new Int32Array(4);
  h = new Int32Array(4);
  n = new Int32Array(4);
  count = 0;
  /** Segment extended last (appends usually continue it). */
  cur = -1;

  get bytes(): number {
    return this.c.byteLength * 3;
  }

  /** Index of the segment covering counter `ctr`, or -1. */
  find(ctr: number): number {
    const c = this.c;
    let lo = 0;
    let hi = this.count - 1;
    if (this.cur >= 0 && c[this.cur] <= ctr && ctr < c[this.cur] + this.n[this.cur]) return this.cur;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (c[mid] > ctr) hi = mid - 1;
      else if (c[mid] + this.n[mid] <= ctr) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  /**
   * Records counter `ctr` at handle `h`. Returns false when another segment already covers `ctr`
   * (the caller stores the id elsewhere, or reports a duplicate).
   */
  add(ctr: number, h: number): boolean {
    const i = this.cur;
    if (i >= 0 && this.c[i] + this.n[i] === ctr && this.h[i] + this.n[i] === h && (i + 1 === this.count || ctr < this.c[i + 1])) {
      this.n[i]++;
      return true;
    }
    // insertion point: first segment starting above ctr
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.c[mid] <= ctr) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && this.c[lo - 1] + this.n[lo - 1] > ctr) return false;
    if (lo > 0 && this.c[lo - 1] + this.n[lo - 1] === ctr && this.h[lo - 1] + this.n[lo - 1] === h) {
      this.n[lo - 1]++;
      this.cur = lo - 1;
      return true;
    }
    if (this.count === this.c.length) {
      const grow = (a: Int32Array) => {
        const b = new Int32Array(a.length * 2);
        b.set(a);
        return b;
      };
      this.c = grow(this.c);
      this.h = grow(this.h);
      this.n = grow(this.n);
    }
    this.c.copyWithin(lo + 1, lo, this.count);
    this.h.copyWithin(lo + 1, lo, this.count);
    this.n.copyWithin(lo + 1, lo, this.count);
    this.c[lo] = ctr;
    this.h[lo] = h;
    this.n[lo] = 1;
    this.count++;
    this.cur = lo;
    return true;
  }
}

export class IdMap {
  /** Per chunk of 1,024 handles: UNSET, AFFINE (counter = chunkBase + offset) or an explicit block index. */
  chunkMode: Int32Array;
  chunkBase: Int32Array;
  /** Explicit counter blocks, 1,024 per block. */
  pool = new Uint32Array(0);
  poolBlocks = 0;
  runStart = new Int32Array(8);
  runSlot = new Int32Array(8);
  runCount = 0;
  /** Number of handles covered by runs ([0, covered)). */
  covered = 0;
  slotClient: number[] = [];
  private clientSlot = new Map<number, number>();
  segs: Segments[] = [];
  /** Explicit reverse entries: dense counter -> handle per slot, else sparse. */
  dense: Int32Array[] = [];
  denseBase: number[] = [];
  denseLive: number[] = [];
  sparse = new F64Map();
  private lastRun = 0;
  /** Live explicit reverse entries (dense + sparse): 0 lets lookups skip that table. */
  private explicitLive = 0;
  /** Some handle got a second id (reuse): segment hits must then be verified. */
  private reused = false;
  /** Per slot, the segment extended last (counter start, handle start, length): most lookups hit it. */
  private hotC = new Int32Array(8);
  private hotH = new Int32Array(8);
  private hotN = new Int32Array(8);

  constructor(capacity: number) {
    const chunks = (capacity + MASK) >>> SHIFT;
    this.chunkMode = new Int32Array(chunks).fill(UNSET);
    this.chunkBase = new Int32Array(chunks);
  }

  get bytes(): number {
    let b = this.chunkMode.byteLength + this.chunkBase.byteLength + this.pool.byteLength + this.runStart.byteLength + this.runSlot.byteLength + this.sparse.bytes;
    for (const d of this.dense) b += d.byteLength;
    for (const s of this.segs) b += s.bytes;
    return b;
  }

  resize(capacity: number): void {
    const chunks = (capacity + MASK) >>> SHIFT;
    if (chunks <= this.chunkMode.length) return;
    const m = new Int32Array(chunks).fill(UNSET);
    m.set(this.chunkMode);
    this.chunkMode = m;
    const b = new Int32Array(chunks);
    b.set(this.chunkBase);
    this.chunkBase = b;
  }

  slotOfClient(client: number): number {
    let s = this.clientSlot.get(client);
    if (s === undefined) {
      s = this.slotClient.length;
      this.slotClient.push(client);
      this.clientSlot.set(client, s);
      this.segs.push(new Segments());
      if (s === this.hotC.length) {
        const g = (a: Int32Array) => {
          const b = new Int32Array(a.length * 2);
          b.set(a);
          return b;
        };
        this.hotC = g(this.hotC);
        this.hotH = g(this.hotH);
        this.hotN = g(this.hotN);
      }
      this.dense.push(new Int32Array(0));
      this.denseBase.push(0);
      this.denseLive.push(0);
    }
    return s;
  }

  /** Client slot of handle `h` (h < covered). */
  slotOf(h: number): number {
    const rs = this.runStart;
    let i = this.lastRun;
    if (i < this.runCount && rs[i] <= h && (i + 1 === this.runCount || rs[i + 1] > h)) return this.runSlot[i];
    let lo = 0;
    let hi = this.runCount - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (rs[mid] <= h) lo = mid;
      else hi = mid - 1;
    }
    this.lastRun = lo;
    i = lo;
    return this.runSlot[i];
  }

  counterOf(h: number): number {
    const m = this.chunkMode[h >>> SHIFT];
    return m < 0 ? this.chunkBase[h >>> SHIFT] + (h & MASK) : this.pool[(m << SHIFT) | (h & MASK)];
  }

  idOf(h: number): number {
    return this.slotClient[this.slotOf(h)] * COUNTER_LIMIT + this.counterOf(h);
  }

  handleOf(id: number): number {
    const client = Math.floor(id / COUNTER_LIMIT);
    const s = this.clientSlot.get(client);
    if (s === undefined) return -1;
    const c = id - client * COUNTER_LIMIT;
    // explicit entries first: they are the newer placement of an id a stale segment may still cover
    if (this.explicitLive > 0) {
      const d = this.dense[s];
      const i = c - this.denseBase[s];
      if (i >= 0 && i < d.length) {
        const h = d[i];
        if (h >= 0) return h;
      }
      if (this.sparse.size > 0) {
        const h = this.sparse.get(id);
        if (h >= 0) return h;
      }
    }
    let h: number;
    const o = c - this.hotC[s];
    if (o >= 0 && o < this.hotN[s]) h = this.hotH[s] + o;
    else {
      const sg = this.segs[s];
      const k = sg.find(c);
      if (k < 0) return -1;
      h = sg.h[k] + (c - sg.c[k]);
    }
    if (!this.reused) return h;
    // the handle may have been freed and reused by another id since
    return h < this.covered && this.counterOf(h) === c && this.slotOf(h) === s ? h : -1;
  }

  /** Kept for callers that pre-size before bulk inserts; segments need no reservation. */
  reserve(_client: number, _lo: number, _hi: number, _liveAfter: number): void {}

  /** Puts handle h's counter `c` into the forward map; returns true when h's chunk stays affine at c. */
  private setCounter(h: number, c: number): boolean {
    const k = h >>> SHIFT;
    const m = this.chunkMode[k];
    if (m === UNSET) {
      const base = c - (h & MASK);
      if (base >= 0) {
        this.chunkMode[k] = AFFINE;
        this.chunkBase[k] = base;
        return true;
      }
    } else if (m === AFFINE) {
      if (this.chunkBase[k] + (h & MASK) === c) return true;
    } else {
      this.pool[(m << SHIFT) | (h & MASK)] = c;
      return false;
    }
    // turn the chunk explicit: materialise its affine counters, then set h's
    if (this.poolBlocks * CHUNK === this.pool.length) {
      const p = new Uint32Array(Math.max(CHUNK, this.pool.length * 2));
      p.set(this.pool);
      this.pool = p;
    }
    const block = this.poolBlocks++;
    const off = block << SHIFT;
    if (m === AFFINE) {
      const base = this.chunkBase[k];
      for (let i = 0; i < CHUNK; i++) this.pool[off + i] = base + i;
    }
    this.chunkMode[k] = block;
    this.pool[off | (h & MASK)] = c;
    return false;
  }

  /** Maps id -> h (the id is known to be absent, or its old handle was freed). */
  insert(id: number, h: number): void {
    this.place(id, h, false);
  }

  /** As insert, for snapshot decode: returns false when the id is already mapped (duplicate id). */
  insertUnique(id: number, h: number): boolean {
    return this.place(id, h, true);
  }

  private place(id: number, h: number, unique: boolean): boolean {
    const client = Math.floor(id / COUNTER_LIMIT);
    const c = id - client * COUNTER_LIMIT;
    const s = this.slotOfClient(client);
    if (h < this.covered) this.reused = true;
    this.assignRun(h, s);
    const sg = this.segs[s];
    if (this.setCounter(h, c)) {
      if (sg.add(c, h)) {
        const k = sg.cur;
        this.hotC[s] = sg.c[k];
        this.hotH[s] = sg.h[k];
        this.hotN[s] = sg.n[k];
        return true;
      }
      const k = sg.find(c);
      if (k >= 0 && sg.h[k] + (c - sg.c[k]) === h) return true; // same placement again (restore into its old handle)
      if (unique) return false;
    } else if (unique && sg.find(c) >= 0) return false;
    if (unique && this.explicitHandle(s, id, c) >= 0) return false;
    this.putExplicit(s, id, c, h);
    return true;
  }

  private explicitHandle(s: number, id: number, c: number): number {
    const d = this.dense[s];
    const i = c - this.denseBase[s];
    if (i >= 0 && i < d.length && d[i] >= 0) return d[i];
    return this.sparse.size > 0 ? this.sparse.get(id) : -1;
  }

  private putExplicit(s: number, id: number, c: number, h: number): void {
    let d = this.dense[s];
    let base = this.denseBase[s];
    let i = c - base;
    if (d.length === 0 || i < 0 || i >= d.length) {
      const live = this.denseLive[s] + 1;
      const lo = d.length === 0 ? c : Math.min(c, base);
      const hi = d.length === 0 ? c : Math.max(c, base + d.length - 1);
      if (hi - lo + 1 > 2 * live + 1024) {
        if (this.sparse.get(id) < 0) this.explicitLive++;
        this.sparse.set(id, h);
        return;
      }
      // grow with 1.25x headroom in the direction of growth
      const span = hi - lo + 1;
      const extra = Math.max(16, Math.ceil(span * 0.25));
      const growLeft = d.length > 0 && c < base;
      const nbase = growLeft ? Math.max(0, lo - extra) : lo;
      const nlen = Math.min(growLeft ? hi - nbase + 1 : span + extra, COUNTER_LIMIT - nbase);
      const nd = new Int32Array(nlen).fill(-1);
      for (let k = 0; k < d.length; k++) if (d[k] >= 0) nd[base + k - nbase] = d[k];
      this.dense[s] = d = nd;
      this.denseBase[s] = base = nbase;
      i = c - base;
    }
    if (d[i] < 0) {
      this.denseLive[s]++;
      this.explicitLive++;
    }
    d[i] = h;
  }

  /** Forgets id's explicit entry (a segment entry needs no removal: the freed handle fails verification). */
  remove(id: number): void {
    const client = Math.floor(id / COUNTER_LIMIT);
    const s = this.clientSlot.get(client);
    if (s === undefined) return;
    const c = id - client * COUNTER_LIMIT;
    const d = this.dense[s];
    const i = c - this.denseBase[s];
    if (i >= 0 && i < d.length && d[i] >= 0) {
      d[i] = -1;
      this.denseLive[s]--;
      this.explicitLive--;
      return;
    }
    if (this.sparse.size > 0 && this.sparse.get(id) >= 0) {
      this.sparse.delete(id);
      this.explicitLive--;
    }
  }

  /** Sets the client slot of handle h. Appending (h === covered) is O(1); reuse may split a run. */
  assignRun(h: number, s: number): void {
    if (h >= this.covered) {
      // new handles beyond the covered range (always contiguous: h === covered in practice)
      if (this.runCount === 0 || this.runSlot[this.runCount - 1] !== s) this.insertRun(this.runCount, h, s);
      this.covered = h + 1;
      return;
    }
    const i = this.findRun(h);
    if (this.runSlot[i] === s) return;
    const start = this.runStart[i];
    const end = i + 1 < this.runCount ? this.runStart[i + 1] : this.covered;
    const old = this.runSlot[i];
    if (start === h && end === h + 1) {
      this.runSlot[i] = s;
      // merge with neighbours
      if (i + 1 < this.runCount && this.runSlot[i + 1] === s) this.removeRun(i + 1);
      if (i > 0 && this.runSlot[i - 1] === s) this.removeRun(i);
      return;
    }
    if (start === h) {
      this.runStart[i] = h + 1;
      if (i > 0 && this.runSlot[i - 1] === s) return; // previous run extends to h
      this.insertRun(i, h, s);
      return;
    }
    if (end === h + 1) {
      if (i + 1 < this.runCount && this.runSlot[i + 1] === s) {
        this.runStart[i + 1] = h;
        return;
      }
      this.insertRun(i + 1, h, s);
      return;
    }
    this.insertRun(i + 1, h, s);
    this.insertRun(i + 2, h + 1, old);
  }

  private findRun(h: number): number {
    let lo = 0;
    let hi = this.runCount - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.runStart[mid] <= h) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private insertRun(at: number, start: number, s: number): void {
    if (this.runCount === this.runStart.length) {
      const cap = this.runStart.length * 2;
      const a = new Int32Array(cap);
      a.set(this.runStart);
      this.runStart = a;
      const b = new Int32Array(cap);
      b.set(this.runSlot);
      this.runSlot = b;
    }
    this.runStart.copyWithin(at + 1, at, this.runCount);
    this.runSlot.copyWithin(at + 1, at, this.runCount);
    this.runStart[at] = start;
    this.runSlot[at] = s;
    this.runCount++;
    this.lastRun = 0;
  }

  private removeRun(at: number): void {
    this.runStart.copyWithin(at, at + 1, this.runCount);
    this.runSlot.copyWithin(at, at + 1, this.runCount);
    this.runCount--;
    this.lastRun = 0;
  }
}

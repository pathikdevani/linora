// Typed-array building blocks with no JS object per entry: open-addressing hash maps keyed by
// handles (Int32) or node ids (Float64), and refcounted intern tables for paint values.

const EMPTY = -1;
const TOMB = -2;

function pow2AtLeast(n: number): number {
  let c = 16;
  while (c < n) c *= 2;
  return c;
}

function hashI32(k: number, mask: number): number {
  return (Math.imul(k, 0x9e3779b1) >>> 0) & mask;
}

function hashF64(k: number, mask: number): number {
  const lo = k >>> 0;
  const hi = Math.floor(k / 4294967296) | 0;
  return (Math.imul(lo ^ Math.imul(hi, 0x85ebca6b), 0x9e3779b1) >>> 0) & mask;
}

/** Int32 key (>= 0) -> Int32 value. Linear probing, tombstones, grows at 60% load. */
export class IntMap {
  keys: Int32Array;
  vals: Int32Array;
  size = 0;
  private used = 0; // size + tombstones

  constructor(capacity = 16) {
    const c = pow2AtLeast(capacity);
    this.keys = new Int32Array(c).fill(EMPTY);
    this.vals = new Int32Array(c);
  }

  get bytes(): number {
    return this.keys.byteLength + this.vals.byteLength;
  }

  /** Value or -1. */
  get(k: number): number {
    const keys = this.keys;
    const mask = keys.length - 1;
    for (let i = hashI32(k, mask); ; i = (i + 1) & mask) {
      const kk = keys[i];
      if (kk === k) return this.vals[i];
      if (kk === EMPTY) return -1;
    }
  }

  set(k: number, v: number): void {
    if ((this.used + 1) * 5 > this.keys.length * 3) this.rehash(this.size + 1);
    const keys = this.keys;
    const mask = keys.length - 1;
    let tomb = -1;
    for (let i = hashI32(k, mask); ; i = (i + 1) & mask) {
      const kk = keys[i];
      if (kk === k) {
        this.vals[i] = v;
        return;
      }
      if (kk === TOMB && tomb < 0) tomb = i;
      else if (kk === EMPTY) {
        const at = tomb >= 0 ? tomb : i;
        if (tomb < 0) this.used++;
        keys[at] = k;
        this.vals[at] = v;
        this.size++;
        return;
      }
    }
  }

  /** Removes `k`; returns its value or -1. */
  delete(k: number): number {
    const keys = this.keys;
    const mask = keys.length - 1;
    for (let i = hashI32(k, mask); ; i = (i + 1) & mask) {
      const kk = keys[i];
      if (kk === k) {
        keys[i] = TOMB;
        this.size--;
        return this.vals[i];
      }
      if (kk === EMPTY) return -1;
    }
  }

  clear(): void {
    this.keys.fill(EMPTY);
    this.size = 0;
    this.used = 0;
  }

  forEach(fn: (k: number, v: number) => void): void {
    const keys = this.keys;
    for (let i = 0; i < keys.length; i++) if (keys[i] >= 0) fn(keys[i], this.vals[i]);
  }

  private rehash(need: number): void {
    const oldK = this.keys;
    const oldV = this.vals;
    const c = pow2AtLeast(Math.ceil((need * 5) / 3) + 1);
    this.keys = new Int32Array(c).fill(EMPTY);
    this.vals = new Int32Array(c);
    this.size = 0;
    this.used = 0;
    for (let i = 0; i < oldK.length; i++) if (oldK[i] >= 0) this.set(oldK[i], oldV[i]);
  }
}

/** Node id (Float64, >= 0) -> Int32 value. Same scheme as IntMap. */
export class F64Map {
  keys: Float64Array;
  vals: Int32Array;
  size = 0;
  private used = 0;

  constructor(capacity = 16) {
    const c = pow2AtLeast(capacity);
    this.keys = new Float64Array(c).fill(EMPTY);
    this.vals = new Int32Array(c);
  }

  get bytes(): number {
    return this.keys.byteLength + this.vals.byteLength;
  }

  get(k: number): number {
    const keys = this.keys;
    const mask = keys.length - 1;
    for (let i = hashF64(k, mask); ; i = (i + 1) & mask) {
      const kk = keys[i];
      if (kk === k) return this.vals[i];
      if (kk === EMPTY) return -1;
    }
  }

  set(k: number, v: number): void {
    if ((this.used + 1) * 5 > this.keys.length * 3) this.rehash(this.size + 1);
    const keys = this.keys;
    const mask = keys.length - 1;
    let tomb = -1;
    for (let i = hashF64(k, mask); ; i = (i + 1) & mask) {
      const kk = keys[i];
      if (kk === k) {
        this.vals[i] = v;
        return;
      }
      if (kk === TOMB && tomb < 0) tomb = i;
      else if (kk === EMPTY) {
        const at = tomb >= 0 ? tomb : i;
        if (tomb < 0) this.used++;
        keys[at] = k;
        this.vals[at] = v;
        this.size++;
        return;
      }
    }
  }

  delete(k: number): number {
    const keys = this.keys;
    const mask = keys.length - 1;
    for (let i = hashF64(k, mask); ; i = (i + 1) & mask) {
      const kk = keys[i];
      if (kk === k) {
        keys[i] = TOMB;
        this.size--;
        return this.vals[i];
      }
      if (kk === EMPTY) return -1;
    }
  }

  clear(): void {
    if (this.used === 0) return;
    if (this.keys.length > 1024 && this.size < this.keys.length / 16) {
      this.keys = new Float64Array(16).fill(EMPTY);
      this.vals = new Int32Array(16);
    } else this.keys.fill(EMPTY);
    this.size = 0;
    this.used = 0;
  }

  forEach(fn: (k: number, v: number) => void): void {
    const keys = this.keys;
    for (let i = 0; i < keys.length; i++) if (keys[i] >= 0) fn(keys[i], this.vals[i]);
  }

  private rehash(need: number): void {
    const oldK = this.keys;
    const oldV = this.vals;
    const c = pow2AtLeast(Math.ceil((need * 5) / 3) + 1);
    this.keys = new Float64Array(c).fill(EMPTY);
    this.vals = new Int32Array(c);
    this.size = 0;
    this.used = 0;
    for (let i = 0; i < oldK.length; i++) if (oldK[i] >= 0) this.set(oldK[i], oldV[i]);
  }
}

/**
 * Refcounted intern table of 1- to 3-word values (u32 colors, f32 bit patterns, (color, width)
 * pairs, text styles). Entry 0 is the default value (all zero) and is never refcounted or freed.
 * Freed entries are reused, so the table holds at most (distinct live values + 1) entries.
 */
export class InternTable {
  a: Uint32Array;
  b: Uint32Array | null;
  c: Uint32Array | null;
  refs: Uint32Array;
  /** Allocated entries (including freed ones), i.e. the exclusive upper bound of indices. */
  count = 1;
  /**
   * Called after growth replaced a, b, c (and refs), so holders of views of the old arrays can take
   * the new ones (Doc's NodeColumns paint views). Growth is rare: capacity x1.5 from 16 entries.
   */
  onGrow: (() => void) | null = null;
  private index: Int32Array; // entry + 1, 0 = empty, -1 = tombstone
  private indexUsed = 0;
  private free: number[] = [];

  constructor(words: 1 | 2 | 3, capacity = 16) {
    this.a = new Uint32Array(capacity);
    this.b = words >= 2 ? new Uint32Array(capacity) : null;
    this.c = words === 3 ? new Uint32Array(capacity) : null;
    this.refs = new Uint32Array(capacity);
    this.index = new Int32Array(64);
  }

  get live(): number {
    return this.count - 1 - this.free.length;
  }

  get bytes(): number {
    return this.a.byteLength + (this.b ? this.b.byteLength : 0) + (this.c ? this.c.byteLength : 0) + this.refs.byteLength + this.index.byteLength;
  }

  private slot(va: number, vb: number, vc: number): number {
    const mask = this.index.length - 1;
    return (Math.imul(va ^ Math.imul(vb, 0x85ebca6b) ^ Math.imul(vc, 0xc2b2ae35), 0x9e3779b1) >>> 0) & mask;
  }

  /** Index of the value without touching refcounts (-1 when absent). */
  find(va: number, vb = 0, vc = 0): number {
    if (va === 0 && vb === 0 && vc === 0) return 0;
    const idx = this.index;
    const mask = idx.length - 1;
    for (let i = this.slot(va, vb, vc); ; i = (i + 1) & mask) {
      const e = idx[i];
      if (e === 0) return -1;
      if (e > 0 && this.a[e - 1] === va && (this.b === null || this.b[e - 1] === vb) && (this.c === null || this.c[e - 1] === vc)) return e - 1;
    }
  }

  /** Index of the value with one more reference (0 for the default value). */
  acquire(va: number, vb = 0, vc = 0): number {
    va >>>= 0;
    vb >>>= 0;
    vc >>>= 0;
    let e = this.find(va, vb, vc);
    if (e === 0) return 0;
    if (e < 0) {
      e = this.free.length > 0 ? this.free.pop()! : this.count++;
      if (e >= this.a.length) this.growEntries(e + 1);
      this.a[e] = va;
      if (this.b) this.b[e] = vb;
      if (this.c) this.c[e] = vc;
      this.insertIndex(e, va, vb, vc);
    }
    this.refs[e]++;
    return e;
  }

  /** Adds `n` references to an existing entry (bulk decode). */
  addRefs(e: number, n: number): void {
    if (e !== 0) this.refs[e] += n;
  }

  release(e: number): void {
    if (e === 0) return;
    if (--this.refs[e] !== 0) return;
    const idx = this.index;
    const mask = idx.length - 1;
    for (let i = this.slot(this.a[e], this.b ? this.b[e] : 0, this.c ? this.c[e] : 0); ; i = (i + 1) & mask) {
      if (idx[i] === e + 1) {
        idx[i] = -1;
        break;
      }
      if (idx[i] === 0) break;
    }
    this.a[e] = 0;
    if (this.b) this.b[e] = 0;
    if (this.c) this.c[e] = 0;
    this.free.push(e);
  }

  private insertIndex(e: number, va: number, vb: number, vc: number): void {
    if ((this.indexUsed + 1) * 2 > this.index.length) this.rebuildIndex();
    const idx = this.index;
    const mask = idx.length - 1;
    for (let i = this.slot(va, vb, vc); ; i = (i + 1) & mask) {
      if (idx[i] <= 0) {
        if (idx[i] === 0) this.indexUsed++;
        idx[i] = e + 1;
        return;
      }
    }
  }

  private rebuildIndex(): void {
    const live = this.count - this.free.length;
    let c = 64;
    while (c < live * 4) c *= 2;
    this.index = new Int32Array(c);
    this.indexUsed = 0;
    const freeSet = new Set(this.free);
    for (let e = 1; e < this.count; e++) if (!freeSet.has(e)) this.insertIndex(e, this.a[e], this.b ? this.b[e] : 0, this.c ? this.c[e] : 0);
  }

  private growEntries(need: number): void {
    const cap = Math.max(need, Math.ceil(this.a.length * 1.5), 16);
    const a = new Uint32Array(cap);
    a.set(this.a);
    this.a = a;
    if (this.b) {
      const b = new Uint32Array(cap);
      b.set(this.b);
      this.b = b;
    }
    if (this.c) {
      const c = new Uint32Array(cap);
      c.set(this.c);
      this.c = c;
    }
    const r = new Uint32Array(cap);
    r.set(this.refs);
    this.refs = r;
    this.onGrow?.();
  }
}

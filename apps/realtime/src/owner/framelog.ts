// A FIFO log of byte frames with ascending numeric keys, in one growable byte buffer plus parallel typed-array
// index columns (ADR 0205). Used for a room's catch-up ring (key = seq) and for a client's recent ACKs
// (key = clientSeq, value = seq).
//
// Why not an array of Uint8Arrays: every retained frame was its own ArrayBuffer. At 100k connections the
// catch-up rings held ~1.3M of them per owner thread, and V8's GC work grew with their number: owner CPU crept
// from 37% to 91% at constant load (WP-H run, bug 3). Here a log is at most 5 objects however many frames it holds.
//
// Bytes live contiguously in buf[start, end). Appending past the end first compacts (when at least half the
// buffer is dead), then grows x2 up to maxBytes, then drops the oldest frames. maxEntries bounds the index the
// same way. A frame larger than maxBytes empties the log (callers that need contiguity, like the catch-up ring,
// then cover only what comes after it).

const EMPTY = new Uint8Array(0);
const MIN_BYTES = 1024;

export class FrameLog {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private keys = new Float64Array(0);
  private vals = new Float64Array(0);
  private offs = new Int32Array(0);
  private lens = new Int32Array(0);
  /** Index of the oldest entry in the circular index columns. */
  private head = 0;
  /** Entries held. */
  count = 0;
  private buf: Uint8Array = EMPTY;
  private start = 0;
  private end = 0;

  constructor(maxEntries: number, maxBytes: number) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  /** Bytes allocated (buffer + index columns): what the owner charges to its budget. */
  get allocated(): number {
    return this.buf.length + this.keys.length * 24;
  }

  /** Bytes of the frames held. */
  get frameBytes(): number {
    return this.end - this.start;
  }

  private slot(i: number): number {
    return (this.head + i) & (this.keys.length - 1);
  }

  key(i: number): number {
    return this.keys[this.slot(i)];
  }

  val(i: number): number {
    return this.vals[this.slot(i)];
  }

  /** The buffer holding entry i (valid until the next append or clear) and the entry's offset and length. */
  frameBuf(): Uint8Array {
    return this.buf;
  }

  frameOff(i: number): number {
    return this.offs[this.slot(i)];
  }

  frameLen(i: number): number {
    return this.lens[this.slot(i)];
  }

  firstKey(): number {
    return this.count ? this.key(0) : NaN;
  }

  lastKey(): number {
    return this.count ? this.key(this.count - 1) : NaN;
  }

  /** Logical index of the first entry with key > k (count when none). Binary search: keys ascend. */
  firstAfter(k: number): number {
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.key(mid) <= k) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Logical index of the entry with key k, or -1. */
  find(k: number): number {
    const i = this.firstAfter(k) - 1;
    return i >= 0 && this.key(i) === k ? i : -1;
  }

  /**
   * Appends an entry (key must be above lastKey; otherwise nothing happens). Frame bytes are src[s, e) (none when
   * src is omitted). Returns the change of `allocated` (for budgets).
   */
  append(key: number, val: number, src?: Uint8Array, s = 0, e = src ? src.length : 0): number {
    if (this.count && key <= this.lastKey()) return 0;
    const before = this.allocated;
    const len = e - s;
    if (len > this.maxBytes) {
      this.clear();
      return this.allocated - before;
    }
    if (this.count >= this.maxEntries) this.dropOldest(1);
    if (this.count === this.keys.length) this.growIndex();
    if (len > 0) this.makeRoom(len);
    const j = this.slot(this.count);
    this.keys[j] = key;
    this.vals[j] = val;
    this.offs[j] = this.end;
    this.lens[j] = len;
    if (len > 0) {
      this.buf.set(src!.subarray(s, e), this.end);
      this.end += len;
    }
    this.count++;
    return this.allocated - before;
  }

  /** Drops the n oldest entries. */
  dropOldest(n: number): void {
    for (let k = 0; k < n && this.count > 0; k++) {
      const j = this.head;
      if (this.lens[j] > 0) this.start = this.offs[j] + this.lens[j];
      this.head = (this.head + 1) & (this.keys.length - 1);
      this.count--;
    }
    if (this.count === 0) this.start = this.end = 0;
  }

  /** Frees everything; returns the bytes released. */
  clear(): number {
    const freed = this.allocated;
    this.keys = new Float64Array(0);
    this.vals = new Float64Array(0);
    this.offs = new Int32Array(0);
    this.lens = new Int32Array(0);
    this.head = 0;
    this.count = 0;
    this.buf = EMPTY;
    this.start = this.end = 0;
    return freed;
  }

  private growIndex() {
    const cap = Math.min(Math.max(8, this.keys.length * 2), ceilPow2(this.maxEntries));
    const k = new Float64Array(cap);
    const v = new Float64Array(cap);
    const o = new Int32Array(cap);
    const l = new Int32Array(cap);
    for (let i = 0; i < this.count; i++) {
      const j = this.slot(i);
      k[i] = this.keys[j];
      v[i] = this.vals[j];
      o[i] = this.offs[j];
      l[i] = this.lens[j];
    }
    this.keys = k;
    this.vals = v;
    this.offs = o;
    this.lens = l;
    this.head = 0;
  }

  /** Ensures `len` free bytes at `end`: compact, grow, or drop the oldest frames. */
  private makeRoom(len: number) {
    for (;;) {
      if (this.end + len <= this.buf.length) return;
      const live = this.end - this.start;
      if (live + len <= this.buf.length && this.start >= this.buf.length >>> 1) {
        this.compact(this.buf);
        continue;
      }
      if (this.buf.length < this.maxBytes) {
        const cap = Math.min(this.maxBytes, Math.max(MIN_BYTES, ceilPow2(live + len), this.buf.length * 2));
        if (cap >= live + len) {
          this.compact(new Uint8Array(cap));
          continue;
        }
      }
      if (this.count === 0) {
        this.start = this.end = 0;
        if (len <= this.buf.length) return;
        this.buf = new Uint8Array(Math.min(this.maxBytes, Math.max(MIN_BYTES, ceilPow2(len))));
        return;
      }
      if (live + len <= this.buf.length) {
        this.compact(this.buf);
        continue;
      }
      this.dropOldest(1);
    }
  }

  /** Moves the live bytes to the front of `to` (the same or a new buffer) and rebases the offsets. */
  private compact(to: Uint8Array) {
    const shift = this.start;
    if (to === this.buf) this.buf.copyWithin(0, this.start, this.end);
    else to.set(this.buf.subarray(this.start, this.end), 0);
    this.buf = to;
    for (let i = 0; i < this.count; i++) {
      const j = this.slot(i);
      if (this.lens[j] > 0) this.offs[j] -= shift;
    }
    this.end -= shift;
    this.start = 0;
  }
}

function ceilPow2(n: number): number {
  let c = 1;
  while (c < n) c *= 2;
  return c;
}

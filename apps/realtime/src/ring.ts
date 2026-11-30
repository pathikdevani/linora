// Single-producer/single-consumer byte ring over a SharedArrayBuffer (ADR 0020): the only data path between
// gateway and owner threads. No structured clone and no allocation per message on the fast path.
//
// Layout: 64-byte header (Int32 slots below) + `capacity` data bytes (power of two). Positions are u32
// counters that wrap; offset = pos & (capacity - 1). Records are 4-byte aligned:
//   [len u32][type u8][flags u8][2 reserved][a u32][b u32] payload(len) pad-to-4
// A record never wraps: when it does not fit before the end, the producer writes the PAD marker (one u32)
// and continues at offset 0. Payloads larger than a quarter of the ring travel as FRAG records that the
// consumer reassembles, so ordering is preserved for any size.
//
// Wake-ups: the consumer sleeps in Atomics.waitAsync on WSEQ after announcing CSLEEP; a producer bumps WSEQ
// and notifies only when CSLEEP is set (no syscall per message under load). The producer never blocks the
// event loop: when the ring is full it queues the message in a local overflow list (order preserved) and
// waits asynchronously on RSEQ, which the consumer bumps after freeing space.
//
// Overload (ADR 0204): the overflow list has no cap of its own, because the messages that use it cannot be
// dropped (ops, ACKs, membership). Producers bound it by admission instead: they check `backlogBytes` before
// accepting new work (gateways answer busy, owners refuse batches and pause tails). Droppable messages
// (presence) use reserveDirect(): they go straight into the ring when it has room, and are shed otherwise.

const W = 0; // producer position
const R = 1; // consumer position
const WSEQ = 2; // bumped by the producer to wake the consumer
const CSLEEP = 3; // consumer is (about to be) waiting
const RSEQ = 4; // bumped by the consumer to wake a blocked producer
const PWAIT = 5; // producer is waiting for space

export const RING_HEADER_BYTES = 64;
export const MSG_HEADER_BYTES = 16;
const PAD = 0xffffffff;
const F_FRAG = 1;
/** Longest a consumer drains in one event-loop turn before yielding (ms). */
const DRAIN_BUDGET_MS = 2;
const F_LAST = 2;

export type RingHandler = (type: number, a: number, b: number, buf: Uint8Array, off: number, len: number) => void;

export function createRing(capacity: number): SharedArrayBuffer {
  if (capacity < 4096 || (capacity & (capacity - 1)) !== 0) throw new RangeError('ring capacity must be a power of two >= 4096');
  return new SharedArrayBuffer(RING_HEADER_BYTES + capacity);
}

const align4 = (n: number) => (n + 3) & ~3;

interface Overflow {
  type: number;
  a: number;
  b: number;
  data: Uint8Array;
  /** Bytes already written as fragments. */
  sent: number;
}

export class RingWriter {
  readonly capacity: number;
  /** Write target of the current reservation: the ring itself, or a temporary buffer when queued. */
  target: Uint8Array;
  private readonly i32: Int32Array;
  private readonly u8: Uint8Array;
  private readonly u32: Uint32Array;
  private readonly mask: number;
  private readonly maxDirect: number;
  private readonly overflow: Overflow[] = [];
  private overflowBytes = 0;
  private flushing = false;
  // current reservation
  private resNext = -1;
  private resType = 0;
  private resA = 0;
  private resB = 0;
  /** Consumer position seen by the last failed reservation (lost-wakeup check). */
  private lastR = 0;
  /** Messages written (metrics). */
  messages = 0;

  constructor(sab: SharedArrayBuffer) {
    this.capacity = sab.byteLength - RING_HEADER_BYTES;
    this.i32 = new Int32Array(sab, 0, RING_HEADER_BYTES / 4);
    this.u8 = new Uint8Array(sab, RING_HEADER_BYTES);
    this.u32 = new Uint32Array(sab, RING_HEADER_BYTES);
    this.mask = this.capacity - 1;
    this.maxDirect = (this.capacity >>> 2) - MSG_HEADER_BYTES;
    this.target = this.u8;
  }

  /** Bytes waiting in the local overflow list (ring was full). Callers shed load above their budget. */
  get backlogBytes(): number {
    return this.overflowBytes;
  }

  /**
   * Reserves a record and returns the payload offset in `this.target`; write `len` bytes there, then call
   * commit(). Nothing may be reserved between reserve() and commit().
   */
  reserve(type: number, a: number, b: number, len: number): number {
    this.resType = type;
    this.resA = a;
    this.resB = b;
    if (this.overflow.length === 0 && len <= this.maxDirect) {
      const off = this.tryReserveDirect(type, a, b, len, 0);
      if (off >= 0) {
        this.target = this.u8;
        return off;
      }
    }
    this.resNext = -1;
    this.target = new Uint8Array(len);
    return 0;
  }

  commit(): void {
    if (this.resNext >= 0) {
      Atomics.store(this.i32, W, this.resNext);
      this.resNext = -1;
      this.messages++;
      this.wake();
      return;
    }
    const data = this.target;
    this.target = this.u8;
    this.overflow.push({ type: this.resType, a: this.resA, b: this.resB, data, sent: 0 });
    this.overflowBytes += data.length;
    this.messages++;
    this.scheduleFlush();
  }

  /**
   * Droppable messages: reserves directly in the ring, never in the overflow list. Returns the payload offset in
   * `target` (then commit()), or -1 when the ring has no room right now (the caller sheds or defers the message).
   * May overtake queued overflow messages; use it only for messages whose order relative to others is irrelevant.
   */
  reserveDirect(type: number, a: number, b: number, len: number): number {
    if (len > this.maxDirect) return -1;
    this.resType = type;
    this.resA = a;
    this.resB = b;
    const off = this.tryReserveDirect(type, a, b, len, 0);
    if (off < 0) {
      this.shed++;
      return -1;
    }
    this.target = this.u8;
    return off;
  }

  /** Messages refused by reserveDirect (metrics). */
  shed = 0;

  /** Copies `bytes[start, end)` as one message. */
  write(type: number, a: number, b: number, bytes: Uint8Array, start = 0, end = bytes.length): void {
    const len = end - start;
    const off = this.reserve(type, a, b, len);
    this.target.set(start === 0 && end === bytes.length ? bytes : bytes.subarray(start, end), off);
    this.commit();
  }

  /** Header-only message. */
  signal(type: number, a: number, b: number): void {
    this.reserve(type, a, b, 0);
    this.commit();
  }

  private wake() {
    if (Atomics.load(this.i32, CSLEEP) !== 0) {
      Atomics.add(this.i32, WSEQ, 1);
      Atomics.notify(this.i32, WSEQ);
    }
  }

  /** Writes a record header at the next position; returns the payload offset or -1 when full. */
  private tryReserveDirect(type: number, a: number, b: number, len: number, flags: number): number {
    const w = Atomics.load(this.i32, W) >>> 0;
    const r = Atomics.load(this.i32, R) >>> 0;
    this.lastR = r;
    const free = this.capacity - ((w - r) >>> 0);
    const total = MSG_HEADER_BYTES + align4(len);
    let off = w & this.mask;
    let skip = 0;
    if (off + total > this.capacity) skip = this.capacity - off;
    if (skip + total > free) return -1;
    if (skip) {
      this.u32[off >>> 2] = PAD;
      off = 0;
    }
    const h = off >>> 2;
    this.u32[h] = len;
    this.u8[off + 4] = type;
    this.u8[off + 5] = flags;
    this.u32[h + 2] = a >>> 0;
    this.u32[h + 3] = b >>> 0;
    this.resNext = (w + skip + total) | 0;
    return off + MSG_HEADER_BYTES;
  }

  private scheduleFlush() {
    if (this.flushing) return;
    this.flushing = true;
    void this.flush();
  }

  private async flush() {
    try {
      while (this.overflow.length) {
        const m = this.overflow[0];
        const remaining = m.data.length - m.sent;
        const fragmented = m.sent > 0 || m.data.length > this.maxDirect;
        const chunk = fragmented ? Math.min(remaining, this.maxDirect) : remaining;
        const last = m.sent + chunk === m.data.length;
        const flags = fragmented ? F_FRAG | (last ? F_LAST : 0) : 0;
        const off = this.tryReserveDirect(m.type, m.a, m.b, chunk, flags);
        if (off < 0) {
          await this.waitForSpace();
          continue;
        }
        this.u8.set(m.data.subarray(m.sent, m.sent + chunk), off);
        Atomics.store(this.i32, W, this.resNext);
        this.resNext = -1;
        this.wake();
        m.sent += chunk;
        if (last) {
          this.overflow.shift();
          this.overflowBytes -= m.data.length;
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private async waitForSpace() {
    const seq = Atomics.load(this.i32, RSEQ);
    Atomics.store(this.i32, PWAIT, 1);
    // The consumer may have freed space after our failed check but before it could see PWAIT.
    if ((Atomics.load(this.i32, R) >>> 0) !== this.lastR) {
      Atomics.store(this.i32, PWAIT, 0);
      return;
    }
    const res = Atomics.waitAsync(this.i32, RSEQ, seq, 50);
    if (res.async) await res.value;
    Atomics.store(this.i32, PWAIT, 0);
  }
}

export class RingReader {
  readonly capacity: number;
  private readonly i32: Int32Array;
  private readonly u8: Uint8Array;
  private readonly u32: Uint32Array;
  private readonly mask: number;
  private asm = new Uint8Array(0);
  private asmLen = 0;
  private stopped = false;
  /** Messages read (metrics). */
  messages = 0;

  constructor(sab: SharedArrayBuffer) {
    this.capacity = sab.byteLength - RING_HEADER_BYTES;
    this.i32 = new Int32Array(sab, 0, RING_HEADER_BYTES / 4);
    this.u8 = new Uint8Array(sab, RING_HEADER_BYTES);
    this.u32 = new Uint32Array(sab, RING_HEADER_BYTES);
    this.mask = this.capacity - 1;
  }

  /** Bytes currently queued in the ring. */
  get used(): number {
    return (Atomics.load(this.i32, W) - Atomics.load(this.i32, R)) >>> 0;
  }

  /**
   * Handles up to `max` messages synchronously. The payload view is valid only during the handler call.
   * Returns the number of messages handled.
   */
  drain(handler: RingHandler, max = 1024, budgetMs = Infinity): number {
    let r = Atomics.load(this.i32, R) >>> 0;
    const w = Atomics.load(this.i32, W) >>> 0;
    let n = 0;
    const deadline = budgetMs === Infinity ? Infinity : performance.now() + budgetMs;
    while (r !== w && n < max) {
      if ((n & 31) === 31 && performance.now() > deadline) break;
      let off = r & this.mask;
      const len = this.u32[off >>> 2];
      if (len === PAD) {
        r = (r + (this.capacity - off)) >>> 0;
        continue;
      }
      const type = this.u8[off + 4];
      const flags = this.u8[off + 5];
      const a = this.u32[(off >>> 2) + 2];
      const b = this.u32[(off >>> 2) + 3];
      off += MSG_HEADER_BYTES;
      if (flags & F_FRAG) {
        if (this.asmLen + len > this.asm.length) {
          const next = new Uint8Array(Math.max(this.asm.length * 2, this.asmLen + len, 64 * 1024));
          next.set(this.asm.subarray(0, this.asmLen));
          this.asm = next;
        }
        this.asm.set(this.u8.subarray(off, off + len), this.asmLen);
        this.asmLen += len;
        if (flags & F_LAST) {
          const total = this.asmLen;
          this.asmLen = 0;
          n++;
          this.messages++;
          handler(type, a, b, this.asm, 0, total);
          if (this.asm.length > 8 * 1024 * 1024) this.asm = new Uint8Array(0); // do not pin a huge buffer
        }
      } else {
        n++;
        this.messages++;
        handler(type, a, b, this.u8, off, len);
      }
      r = (r + MSG_HEADER_BYTES + align4(len)) >>> 0;
      Atomics.store(this.i32, R, r | 0);
    }
    if (n > 0 && Atomics.load(this.i32, PWAIT) !== 0) {
      Atomics.add(this.i32, RSEQ, 1);
      Atomics.notify(this.i32, RSEQ);
    }
    return n;
  }

  /** Drains forever, sleeping on Atomics.waitAsync when empty and yielding to the event loop under load. */
  async run(handler: RingHandler): Promise<void> {
    while (!this.stopped) {
      // Bounded turns (count and time) so sockets, timers and DB replies on this thread are never starved.
      this.drain(handler, 1024, DRAIN_BUDGET_MS);
      if (Atomics.load(this.i32, W) !== Atomics.load(this.i32, R)) {
        await yieldToLoop();
        continue;
      }
      const seq = Atomics.load(this.i32, WSEQ);
      Atomics.store(this.i32, CSLEEP, 1);
      if (Atomics.load(this.i32, W) !== Atomics.load(this.i32, R)) {
        Atomics.store(this.i32, CSLEEP, 0);
        continue;
      }
      const res = Atomics.waitAsync(this.i32, WSEQ, seq, 1000);
      if (res.async) await res.value;
      Atomics.store(this.i32, CSLEEP, 0);
    }
  }

  stop(): void {
    this.stopped = true;
    Atomics.add(this.i32, WSEQ, 1);
    Atomics.notify(this.i32, WSEQ);
  }
}

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

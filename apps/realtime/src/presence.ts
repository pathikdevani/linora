// Presence state in typed arrays, shared by gateways (latest delta per connection per tick) and owners (full
// state per peer). Frames are validated and merged in place from the received bytes (codec.ts presence layout);
// nothing is allocated except a selection's id bytes when it changes.
//
//   presence = flags:u8 [cursor x:f32 y:f32] [selection] [viewport x,y,w,h:f32] [drag 6*f32] [tool:u8] [follow:varuint]
//   flags: 1 cursor, 2 cursor hidden, 4 selection, 8 viewport, 16 drag, 32 drag ended, 64 tool, 128 follow
//   selection = 0 n:varuint firstId:varuint delta*(n-1) | 1 count:varuint x,y,w,h:f32
//
// Interest management (ADR 0203): the owner relays, per room tick, one internal record per gateway with the
// changed entries and their interest data (room record, below); the gateway builds one PRESENCE_BATCH per
// recipient from it. `follow` is server-only: it is merged and used for interest but never relayed.

import { MAX_VISIBLE_CURSORS, PRESENCE_TOOLS, PRESENCE_VIEW_MARGIN, SELECTION_MAX_IDS } from '@linorahq/shared';

export const PF_CURSOR = 1;
export const PF_CURSOR_HIDDEN = 2;
export const PF_SELECTION = 4;
export const PF_VIEWPORT = 8;
export const PF_DRAG = 16;
export const PF_DRAG_END = 32;
export const PF_TOOL = 64;
export const PF_FOLLOW = 128;
const PF_ALL = 255;
/** Fields relayed to peers (everything but follow). */
export const PF_RELAY = 127;
/** Motion fields: interest-filtered (viewport / follow). */
export const PF_MOTION = PF_CURSOR | PF_CURSOR_HIDDEN | PF_DRAG;
/** State fields: to every member of the room. */
export const PF_STATE = PF_SELECTION | PF_TOOL | PF_DRAG_END;

/** Coordinates in presence are page space; generous bound so garbage cannot poison peers' renderers. */
const MAX_ABS = 1e9;
/** clientIds are below CLIENT_LIMIT (2^24); anything up to 2^31 is accepted as a follow target. */
const MAX_FOLLOW = 0x7fffffff;
// f32 slots per entry: cursor(2) viewport(4) drag(6)
const F_CUR = 0;
const F_VP = 2;
const F_DRAG = 6;
const F_N = 12;

const scratchF = new Float32Array(1);
const scratchB = new Uint8Array(scratchF.buffer);

export function readF32(buf: Uint8Array, p: number): number {
  scratchB[0] = buf[p];
  scratchB[1] = buf[p + 1];
  scratchB[2] = buf[p + 2];
  scratchB[3] = buf[p + 3];
  return scratchF[0];
}

export function writeF32(out: Uint8Array, p: number, v: number) {
  scratchF[0] = v;
  out[p] = scratchB[0];
  out[p + 1] = scratchB[1];
  out[p + 2] = scratchB[2];
  out[p + 3] = scratchB[3];
}

/** Writes a varuint at p; returns the end. */
export function putVaruint(b: Uint8Array, p: number, v: number): number {
  while (v >= 128) {
    b[p++] = (v % 128) | 0x80;
    v = Math.floor(v / 128);
  }
  b[p++] = v;
  return p;
}

export function varuintLen(v: number): number {
  let n = 1;
  while (v >= 128) {
    v = Math.floor(v / 128);
    n++;
  }
  return n;
}

// Module-level read cursor: validation runs without allocating closures.
let SP = 0;

function svaruint(buf: Uint8Array, end: number): number {
  let r = 0;
  let m = 1;
  for (let i = 0; i < 8; i++) {
    if (SP >= end) return -1;
    const b = buf[SP++];
    r += (b & 0x7f) * m;
    if (!(b & 0x80)) return Number.isSafeInteger(r) ? r : -1;
    m *= 128;
  }
  return -1;
}

function floatsOk(buf: Uint8Array, p: number, n: number, end: number): boolean {
  if (p + n * 4 > end) return false;
  for (let i = 0; i < n; i++) {
    const v = readF32(buf, p + i * 4);
    if (!Number.isFinite(v) || Math.abs(v) > MAX_ABS) return false;
  }
  return true;
}

/** Validates a selection block at `p`; returns its end offset or -1. */
function selectionEnd(buf: Uint8Array, p: number, end: number): number {
  if (p >= end) return -1;
  const mode = buf[p];
  SP = p + 1;
  if (mode === 0) {
    const n = svaruint(buf, end);
    if (n < 0 || n > SELECTION_MAX_IDS) return -1;
    let id = 0;
    for (let i = 0; i < n; i++) {
      const d = svaruint(buf, end);
      if (d < 0 || (i > 0 && d === 0)) return -1;
      id += d;
      if (!Number.isSafeInteger(id)) return -1;
    }
    return SP;
  }
  if (mode === 1) {
    if (svaruint(buf, end) < 0) return -1;
    return floatsOk(buf, SP, 4, end) ? SP + 16 : -1;
  }
  return -1;
}

/** Field offsets of the last successful parse() (module state: no allocation). */
const PARSED = { flags: 0, cur: 0, selStart: 0, selEnd: 0, vp: 0, drag: 0, tool: 0, follow: 0 };

/** Validates a presence body buf[off, end); fills PARSED. False when malformed. */
function parse(buf: Uint8Array, off: number, end: number): boolean {
  if (off >= end) return false;
  const fl = buf[off];
  if (fl & ~PF_ALL) return false;
  if (fl & PF_CURSOR && fl & PF_CURSOR_HIDDEN) return false;
  if (fl & PF_DRAG && fl & PF_DRAG_END) return false;
  let p = off + 1;
  PARSED.flags = fl;
  PARSED.cur = p;
  if (fl & PF_CURSOR) {
    if (!floatsOk(buf, p, 2, end)) return false;
    p += 8;
  }
  PARSED.selStart = p;
  if (fl & PF_SELECTION) {
    const e = selectionEnd(buf, p, end);
    if (e < 0) return false;
    p = e;
  }
  PARSED.selEnd = p;
  PARSED.vp = p;
  if (fl & PF_VIEWPORT) {
    if (!floatsOk(buf, p, 4, end)) return false;
    if (readF32(buf, p + 8) < 0 || readF32(buf, p + 12) < 0) return false;
    p += 16;
  }
  PARSED.drag = p;
  if (fl & PF_DRAG) {
    if (!floatsOk(buf, p, 6, end)) return false;
    p += 24;
  }
  PARSED.tool = 0;
  if (fl & PF_TOOL) {
    if (p >= end) return false;
    const tool = buf[p++];
    if (tool >= PRESENCE_TOOLS.length) return false;
    PARSED.tool = tool;
  }
  PARSED.follow = 0;
  if (fl & PF_FOLLOW) {
    SP = p;
    const f = svaruint(buf, end);
    if (f < 0 || f > MAX_FOLLOW) return false;
    PARSED.follow = f;
    p = SP;
  }
  return p === end;
}

function sameBytes(a: Uint8Array | undefined, buf: Uint8Array, s: number, e: number): boolean {
  if (!a || a.length !== e - s) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== buf[s + i]) return false;
  return true;
}

export class PresenceTable {
  /** Field bits present in the entry (PF_*). */
  flags: Uint8Array;
  vals: Float32Array;
  tool: Uint8Array;
  /** Follow target clientId (0 = none); meaningful with PF_FOLLOW. */
  follow: Int32Array;
  /** Selection bytes (mode + payload), only for entries that sent one. */
  sel: (Uint8Array | undefined)[] = [];

  constructor(capacity = 64) {
    this.flags = new Uint8Array(capacity);
    this.vals = new Float32Array(capacity * F_N);
    this.tool = new Uint8Array(capacity);
    this.follow = new Int32Array(capacity);
  }

  get capacity(): number {
    return this.flags.length;
  }

  ensure(slot: number): void {
    if (slot < this.flags.length) return;
    let cap = this.flags.length * 2;
    while (cap <= slot) cap *= 2;
    const f = new Uint8Array(cap);
    f.set(this.flags);
    this.flags = f;
    const v = new Float32Array(cap * F_N);
    v.set(this.vals);
    this.vals = v;
    const t = new Uint8Array(cap);
    t.set(this.tool);
    this.tool = t;
    const fo = new Int32Array(cap);
    fo.set(this.follow);
    this.follow = fo;
  }

  clear(slot: number): void {
    this.flags[slot] = 0;
    this.sel[slot] = undefined;
    this.follow[slot] = 0;
  }

  cursorX(slot: number): number {
    return this.vals[slot * F_N + F_CUR];
  }

  cursorY(slot: number): number {
    return this.vals[slot * F_N + F_CUR + 1];
  }

  /** Viewport component i (x, y, w, h); meaningful with PF_VIEWPORT. */
  viewport(slot: number, i: number): number {
    return this.vals[slot * F_N + F_VP + i];
  }

  /**
   * Validates the presence frame body buf[off, end) and merges it into `slot` (later fields win; cursor and
   * cursor-hidden, drag and drag-ended replace each other). Returns false (and changes nothing) when invalid.
   */
  merge(slot: number, buf: Uint8Array, off: number, end: number): boolean {
    return this.mergeDiff(slot, buf, off, end) >= 0;
  }

  /**
   * merge() that reports what changed: the PF_* bits of fields whose value differs from the entry's previous
   * state, as they are now (a cursor that became hidden reports PF_CURSOR_HIDDEN, an ended drag PF_DRAG_END).
   * 0 = the update changed nothing (an idle cursor resent), -1 = invalid (nothing merged).
   */
  mergeDiff(slot: number, buf: Uint8Array, off: number, end: number): number {
    if (!parse(buf, off, end)) return -1;
    const fl = PARSED.flags;
    this.ensure(slot);
    const base = slot * F_N;
    const v = this.vals;
    let f = this.flags[slot];
    let changed = 0;
    if (fl & PF_CURSOR) {
      const x = readF32(buf, PARSED.cur);
      const y = readF32(buf, PARSED.cur + 4);
      if (!(f & PF_CURSOR) || v[base + F_CUR] !== x || v[base + F_CUR + 1] !== y) changed |= PF_CURSOR;
      f = (f | PF_CURSOR) & ~PF_CURSOR_HIDDEN;
      v[base + F_CUR] = x;
      v[base + F_CUR + 1] = y;
    } else if (fl & PF_CURSOR_HIDDEN) {
      if (f & PF_CURSOR) changed |= PF_CURSOR_HIDDEN;
      f = (f | PF_CURSOR_HIDDEN) & ~PF_CURSOR;
    }
    if (fl & PF_SELECTION) {
      if (!(f & PF_SELECTION) || !sameBytes(this.sel[slot], buf, PARSED.selStart, PARSED.selEnd)) {
        changed |= PF_SELECTION;
        this.sel[slot] = buf.slice(PARSED.selStart, PARSED.selEnd);
      }
      f |= PF_SELECTION;
    }
    if (fl & PF_VIEWPORT) {
      let same = (f & PF_VIEWPORT) !== 0;
      for (let i = 0; i < 4; i++) {
        const x = readF32(buf, PARSED.vp + i * 4);
        if (v[base + F_VP + i] !== x) same = false;
        v[base + F_VP + i] = x;
      }
      if (!same) changed |= PF_VIEWPORT;
      f |= PF_VIEWPORT;
    }
    if (fl & PF_DRAG) {
      let same = (f & PF_DRAG) !== 0;
      for (let i = 0; i < 6; i++) {
        const x = readF32(buf, PARSED.drag + i * 4);
        if (v[base + F_DRAG + i] !== x) same = false;
        v[base + F_DRAG + i] = x;
      }
      if (!same) changed |= PF_DRAG;
      f = (f | PF_DRAG) & ~PF_DRAG_END;
    } else if (fl & PF_DRAG_END) {
      if (f & PF_DRAG) changed |= PF_DRAG_END;
      f = (f | PF_DRAG_END) & ~PF_DRAG;
    }
    if (fl & PF_TOOL) {
      if (!(f & PF_TOOL) || this.tool[slot] !== PARSED.tool) changed |= PF_TOOL;
      f |= PF_TOOL;
      this.tool[slot] = PARSED.tool;
    }
    if (fl & PF_FOLLOW) {
      if ((f & PF_FOLLOW ? this.follow[slot] : 0) !== PARSED.follow) changed |= PF_FOLLOW;
      f |= PF_FOLLOW;
      this.follow[slot] = PARSED.follow;
    }
    this.flags[slot] = f;
    return changed;
  }

  /** Flags `encode` writes for `mask`: transient markers (hidden, drag ended) dropped with `full`. */
  effectiveFlags(slot: number, full: boolean, mask = PF_ALL): number {
    let f = this.flags[slot] & mask;
    if (full) f &= ~(PF_CURSOR_HIDDEN | PF_DRAG_END);
    if (f & PF_SELECTION && !this.sel[slot]) f &= ~PF_SELECTION;
    if (f & PF_FOLLOW && this.follow[slot] === 0 && full) f &= ~PF_FOLLOW;
    return f;
  }

  /**
   * Bytes `encode` would write. With `full`, transient markers (cursor hidden, drag ended) are omitted: a
   * newly joined peer has nothing to hide or end.
   */
  encodedLength(slot: number, full = false, mask = PF_ALL): number {
    return 1 + this.bodyLength(slot, this.effectiveFlags(slot, full, mask));
  }

  /** Body bytes (after the flags byte) of the fields in `f`. */
  bodyLength(slot: number, f: number): number {
    let n = 0;
    if (f & PF_CURSOR) n += 8;
    if (f & PF_SELECTION) n += this.sel[slot]?.length ?? 0;
    if (f & PF_VIEWPORT) n += 16;
    if (f & PF_DRAG) n += 24;
    if (f & PF_TOOL) n += 1;
    if (f & PF_FOLLOW) n += varuintLen(this.follow[slot]);
    return n;
  }

  /** Writes flags + body for `mask` (default: every field, incl. follow, for gateway -> owner). */
  encode(slot: number, out: Uint8Array, off: number, full = false, mask = PF_ALL): number {
    const f = this.effectiveFlags(slot, full, mask);
    out[off] = f;
    return this.encodeBody(slot, f, out, off + 1);
  }

  /** Writes the body of the fields in `f` (no flags byte); returns the end. */
  encodeBody(slot: number, f: number, out: Uint8Array, off: number): number {
    const base = slot * F_N;
    let p = off;
    if (f & PF_CURSOR) {
      writeF32(out, p, this.vals[base + F_CUR]);
      writeF32(out, p + 4, this.vals[base + F_CUR + 1]);
      p += 8;
    }
    if (f & PF_SELECTION) {
      const s = this.sel[slot]!;
      out.set(s, p);
      p += s.length;
    }
    if (f & PF_VIEWPORT) {
      for (let i = 0; i < 4; i++) writeF32(out, p + i * 4, this.vals[base + F_VP + i]);
      p += 16;
    }
    if (f & PF_DRAG) {
      for (let i = 0; i < 6; i++) writeF32(out, p + i * 4, this.vals[base + F_DRAG + i]);
      p += 24;
    }
    if (f & PF_TOOL) out[p++] = this.tool[slot];
    if (f & PF_FOLLOW) p = putVaruint(out, p, this.follow[slot]);
    return p;
  }
}

/** Owners tick this long after the gateways' flush boundary (ring transit + the flush itself). */
export const OWNER_TICK_OFFSET_MS = 8;

/** The first wall-clock boundary (`t % period === offset`) strictly after `t`. */
export function nextBoundary(t: number, periodMs: number, offsetMs: number): number {
  return t - ((((t - offsetMs) % periodMs) + periodMs) % periodMs) + periodMs;
}

/**
 * Runs `fn` on wall-clock boundaries (`Date.now() % period === offset`), so ticks in different threads stay
 * phase-aligned without messages: gateways flush at offset 0 and owners merge and publish right after.
 * Exactly once per boundary, never before it: timers run on the monotonic clock and can fire up to about 1 ms before
 * the boundary by Date.now(), which used to run `fn` twice for one boundary (about 2% of ticks), so a large room's
 * every-4th tick came after 150 ms instead of 200. A late tick skips the boundaries it missed.
 */
export function alignedInterval(periodMs: number, offsetMs: number, fn: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let target = nextBoundary(Date.now(), periodMs, offsetMs);
  const arm = () => {
    timer = setTimeout(tick, Math.max(1, target - Date.now()));
  };
  const tick = () => {
    if (stopped) return;
    const now = Date.now();
    if (now < target) {
      // early: wait for the boundary itself. If the wall clock stepped back, realign: never wait more than a period.
      if (target - now > periodMs) target = nextBoundary(now, periodMs, offsetMs);
      return arm();
    }
    fn();
    target = nextBoundary(Date.now(), periodMs, offsetMs);
    arm();
  };
  arm();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/** Max bytes of one encoded presence entry (selection of SELECTION_MAX_IDS ids at <= 8 bytes each, follow). */
export const MAX_PRESENCE_BYTES = 1 + 8 + 2 + 9 + SELECTION_MAX_IDS * 8 + 16 + 24 + 1 + 5;

// ---------------------------------------------------------------- interest

/** Whether (x, y) is inside the viewport (x, y, w, h) grown by PRESENCE_VIEW_MARGIN of w and h on each side. */
export function inView(vx: number, vy: number, vw: number, vh: number, x: number, y: number): boolean {
  const mx = vw * PRESENCE_VIEW_MARGIN;
  const my = vh * PRESENCE_VIEW_MARGIN;
  return x >= vx - mx && x <= vx + vw + mx && y >= vy - my && y <= vy + vh + my;
}

// ---------------------------------------------------------------- room record (owner -> gateway, internal)
//
//   others:u32 nEntries:u16 nGroups:u16  entry*nEntries  group*nGroups
//   group = conn:u32 n:u16 pad:u16 entry*n   (refresh entries for one recipient on this gateway)
//   entry = client:u32 flags:u8 cat:u8 selLen:u16 bodyLen:u16 pad:u16 testX testY prevX prevY:f32  body
//   body  = the fields in `flags`, in wire order (cursor, selection, viewport, drag, tool); never follow
//   cat   = CAT_* bits: which parts the entry has and the interest data that is valid
// Refresh entries carry a peer's full state for one recipient (its viewport changed or it started following).

export const CAT_MOTION = 1;
export const CAT_STATE = 2;
export const CAT_VIEWPORT = 4;
/** The viewport goes to every recipient this tick (otherwise only to followers). */
export const CAT_VIEWPORT_ALL = 8;
export const CAT_POS = 16;
export const CAT_PREV = 32;
export const ROOM_HEADER = 8;
export const ENTRY_HEADER = 28;

export function putU16(b: Uint8Array, p: number, v: number) {
  b[p] = v & 0xff;
  b[p + 1] = (v >>> 8) & 0xff;
}

export function getU16(b: Uint8Array, p: number): number {
  return b[p] | (b[p + 1] << 8);
}

export function putU32(b: Uint8Array, p: number, v: number) {
  b[p] = v & 0xff;
  b[p + 1] = (v >>> 8) & 0xff;
  b[p + 2] = (v >>> 16) & 0xff;
  b[p + 3] = (v >>> 24) & 0xff;
}

export function getU32(b: Uint8Array, p: number): number {
  return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
}

/**
 * Writes one room-record entry for `slot` of `t` with the fields `f` (relayed fields only) at p; returns the end.
 * testX/Y: the peer's cursor for the interest test (NaN = none); prevX/Y: its last relayed cursor (NaN = none).
 */
export function writeEntry(out: Uint8Array, p: number, client: number, t: PresenceTable, slot: number, f: number, cat: number, testX: number, testY: number, prevX: number, prevY: number): number {
  f &= PF_RELAY;
  if (f & PF_SELECTION && !t.sel[slot]) f &= ~PF_SELECTION;
  if (Number.isNaN(testX)) cat &= ~CAT_POS;
  else cat |= CAT_POS;
  if (Number.isNaN(prevX)) cat &= ~CAT_PREV;
  else cat |= CAT_PREV;
  putU32(out, p, client);
  out[p + 4] = f;
  out[p + 5] = cat;
  putU16(out, p + 6, f & PF_SELECTION ? t.sel[slot]!.length : 0);
  const bodyStart = p + ENTRY_HEADER;
  const bodyEnd = t.encodeBody(slot, f, out, bodyStart);
  putU16(out, p + 8, bodyEnd - bodyStart);
  putU16(out, p + 10, 0);
  writeF32(out, p + 12, testX);
  writeF32(out, p + 16, testY);
  writeF32(out, p + 20, prevX);
  writeF32(out, p + 24, prevY);
  return bodyEnd;
}

/** Upper bound of writeEntry's size for `slot`. */
export function entryBound(t: PresenceTable, slot: number): number {
  return ENTRY_HEADER + t.bodyLength(slot, t.flags[slot] & PF_RELAY);
}

// ---------------------------------------------------------------- per-recipient fan-out (gateway)

/** Recipient view of the room for buildFrame: own clientId, viewport (or none) and follow target. */
export interface Recipient {
  client: number;
  conn: number;
  hasVp: boolean;
  vx: number;
  vy: number;
  vw: number;
  vh: number;
  follow: number;
}

/** Entries written by the last buildFrame (module state, no allocation). */
export const BUILT = { entries: 0 };

/**
 * Builds the PRESENCE_BATCH for one recipient into `out` at 0, from a room record at rec[off..]: the nE common
 * entries, then the recipient's refresh group (gN entries at gOff; 0 = none). Two passes (decide, then write)
 * so the frame starts at offset 0 and the caller can send a cached view of its length. Returns the frame length,
 * 0 when the recipient gets nothing this tick. Allocates nothing.
 */
export function buildFrame(rec: Uint8Array, off: number, room: number, r: Recipient, nE: number, gOff: number, gN: number, out: Uint8Array, inc: Uint8Array, entOff: Int32Array): number {
  const others = getU32(rec, off);
  // pass 1: decide each entry's fields
  let p = off + ROOM_HEADER;
  let n = 0;
  let motion = 0;
  const total = nE + gN;
  for (let i = 0; i < total; i++) {
    if (i === nE) p = gOff;
    entOff[i] = p;
    const client = getU32(rec, p);
    const f = rec[p + 4];
    const cat = rec[p + 5];
    let m = 0;
    if (i >= nE) {
      // refresh entry for this recipient: the peer's full state, unless the frame already carries the peer
      if (client !== r.client) {
        m = f;
        for (let k = 0; k < nE && m; k++) if (inc[k] && getU32(rec, entOff[k]) === client) m = 0;
      }
    } else if (client !== r.client) {
      const followed = r.follow !== 0 && r.follow === client;
      if (cat & CAT_MOTION) {
        let vis = !r.hasVp || followed;
        if (!vis && cat & CAT_POS) vis = inView(r.vx, r.vy, r.vw, r.vh, readF32(rec, p + 12), readF32(rec, p + 16));
        if (!vis && cat & CAT_PREV) vis = inView(r.vx, r.vy, r.vw, r.vh, readF32(rec, p + 20), readF32(rec, p + 24));
        if (vis && motion < MAX_VISIBLE_CURSORS) {
          m |= f & PF_MOTION;
          motion++;
        }
      }
      if (cat & CAT_STATE) m |= f & PF_STATE;
      if (cat & CAT_VIEWPORT && (cat & CAT_VIEWPORT_ALL || followed)) m |= f & PF_VIEWPORT;
    }
    inc[i] = m;
    if (m) n++;
    p += ENTRY_HEADER + getU16(rec, p + 8);
  }
  BUILT.entries = n;
  if (n === 0) return 0;
  // pass 2: header, then the chosen fields of each entry
  out[0] = 0x84; // MsgTag.PRESENCE_BATCH
  let q = putVaruint(out, 1, room);
  q = putVaruint(out, q, others);
  q = putVaruint(out, q, n);
  for (let i = 0; i < total; i++) {
    const m = inc[i];
    if (!m) continue;
    const e = entOff[i];
    const f = rec[e + 4];
    const selLen = getU16(rec, e + 6);
    q = putVaruint(out, q, getU32(rec, e));
    out[q++] = m;
    let b = e + ENTRY_HEADER;
    if (f & PF_CURSOR) {
      if (m & PF_CURSOR) q = copy(rec, b, 8, out, q);
      b += 8;
    }
    if (f & PF_SELECTION) {
      if (m & PF_SELECTION) q = copy(rec, b, selLen, out, q);
      b += selLen;
    }
    if (f & PF_VIEWPORT) {
      if (m & PF_VIEWPORT) q = copy(rec, b, 16, out, q);
      b += 16;
    }
    if (f & PF_DRAG) {
      if (m & PF_DRAG) q = copy(rec, b, 24, out, q);
      b += 24;
    }
    if (f & PF_TOOL && m & PF_TOOL) out[q++] = rec[b];
  }
  return q;
}

function copy(src: Uint8Array, s: number, n: number, out: Uint8Array, q: number): number {
  for (let i = 0; i < n; i++) out[q + i] = src[s + i];
  return q + n;
}

/** Upper bound of buildFrame's output for a record of `len` bytes (header + per-entry varuint growth). */
export function frameBound(len: number): number {
  return 16 + len;
}

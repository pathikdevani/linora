// Side stores for sparse or variable-size node data (ADR 0024): interned names, text records over a
// UTF-8 arena, path points over a Float32 arena, container child links, long sibling keys and
// unknown props. Per-node cost is zero for nodes that do not use them; no JS object per node except
// the rare long keys and unknown-prop payloads.

import { Cursor, Writer, decodeUtf8, utf8Encoder, utf8Length } from './bytes.ts';
import { readBlockValue, writeBlockValue } from './codec/block.ts';
import { IntMap, F64Map, InternTable } from './table.ts';
import { ValueType, type PropValue, type Value } from '@linorahq/shared';

/** Record allocator over a strided Uint32/Int32 array with a free list. */
export class Records {
  data: Int32Array;
  count = 0;
  free: number[] = [];
  readonly stride: number;

  constructor(stride: number, capacity = 16) {
    this.stride = stride;
    this.data = new Int32Array(capacity * stride);
  }

  get bytes(): number {
    return this.data.byteLength;
  }

  get live(): number {
    return this.count - this.free.length;
  }

  alloc(): number {
    if (this.free.length > 0) return this.free.pop()!;
    const r = this.count++;
    if (r * this.stride >= this.data.length) {
      const d = new Int32Array(Math.max(16, Math.ceil(this.count * 1.25)) * this.stride);
      d.set(this.data);
      this.data = d;
    }
    return r;
  }

  release(r: number): void {
    this.data.fill(0, r * this.stride, (r + 1) * this.stride);
    this.free.push(r);
  }

  /** Capacity for at least `n` records (exact when growing; snapshot decode). */
  reserveExact(n: number): void {
    if (n * this.stride > this.data.length) {
      const d = new Int32Array(n * this.stride);
      d.set(this.data);
      this.data = d;
    }
  }
}

// ---------------------------------------------------------------- containers

/** Per container record (record 0 = the page root): [firstChild, lastChild, childCount]. */
export const CONT_STRIDE = 3;

export class Containers {
  recs = new Records(CONT_STRIDE, 1);

  constructor() {
    this.alloc(); // record 0: root
  }

  alloc(): number {
    const r = this.recs.alloc();
    const d = this.recs.data;
    d[r * 3] = -1;
    d[r * 3 + 1] = -1;
    d[r * 3 + 2] = 0;
    return r;
  }
}

// ---------------------------------------------------------------- text

/** Text record: [offset, byteLength, style index]. Styles are interned (few distinct per page). */
export const TEXT_STRIDE = 3;

/**
 * Text style words, encoded so the default style (16 px, auto line height, weight 400, left, auto
 * width) is all zero = intern index 0: a = f32 bits of fontSize XOR bits(16), b = f32 bits of
 * lineHeight, c = (weight XOR 400) | align << 16 | sizing << 24.
 */
export const FONT_SIZE_16_BITS = 0x41800000;

const lenientDecoder = new (globalThis as unknown as { TextDecoder: new (label?: string) => { decode(b: Uint8Array): string } }).TextDecoder('utf-8');

export class TextStore {
  recs = new Records(TEXT_STRIDE, 4);
  readonly styles = new InternTable(3);
  arena = new Uint8Array(256);
  used = 0;
  garbage = 0;

  get bytes(): number {
    return this.recs.bytes + this.styles.bytes + this.arena.byteLength;
  }

  alloc(): number {
    const r = this.recs.alloc();
    const d = this.recs.data;
    d[r * 3] = 0;
    d[r * 3 + 1] = 0;
    d[r * 3 + 2] = 0;
    return r;
  }

  release(r: number): void {
    const d = this.recs.data;
    this.garbage += d[r * 3 + 1];
    this.styles.release(d[r * 3 + 2]);
    this.recs.release(r);
  }

  /** Replaces record r's style with the interned (a, b, c) words. */
  setStyle(r: number, a: number, b: number, c: number): void {
    const d = this.recs.data;
    const idx = this.styles.acquire(a, b, c);
    this.styles.release(d[r * 3 + 2]);
    d[r * 3 + 2] = idx;
  }

  private reserve(n: number): void {
    if (this.used + n <= this.arena.length) return;
    const live = this.used - this.garbage;
    if (this.garbage > 65536 && this.garbage > live) {
      this.compact(live + n);
      if (this.used + n <= this.arena.length) return;
    }
    const a = new Uint8Array(Math.max(this.used + n, Math.ceil(this.arena.length * 1.25)));
    a.set(this.arena.subarray(0, this.used));
    this.arena = a;
  }

  /** Makes room for exactly `n` more bytes (snapshot decode sizes the arena to the content). */
  reserveExact(n: number): void {
    if (this.used + n <= this.arena.length) return;
    const a = new Uint8Array(this.used + n);
    a.set(this.arena.subarray(0, this.used));
    this.arena = a;
  }

  /** Rewrites the arena with live content only (record offsets updated). */
  compact(extra = 0): void {
    const live = this.used - this.garbage;
    const a = new Uint8Array(Math.max(256, Math.ceil((live + extra) * 1.25)));
    const d = this.recs.data;
    const freeSet = new Set(this.recs.free);
    let pos = 0;
    for (let r = 0; r < this.recs.count; r++) {
      if (freeSet.has(r)) continue;
      const off = d[r * 3];
      const len = d[r * 3 + 1];
      a.set(this.arena.subarray(off, off + len), pos);
      d[r * 3] = pos;
      pos += len;
    }
    this.arena = a;
    this.used = pos;
    this.garbage = 0;
  }

  /** Replaces the content of record r with bytes [start, end) of src. */
  setBytes(r: number, src: Uint8Array, start: number, end: number): void {
    const d = this.recs.data;
    const n = end - start;
    this.garbage += d[r * 3 + 1];
    this.reserve(n);
    this.arena.set(src.subarray(start, end), this.used);
    d[r * 3] = this.used;
    d[r * 3 + 1] = n;
    this.used += n;
  }

  setString(r: number, s: string): void {
    const d = this.recs.data;
    const n = utf8Length(s);
    this.garbage += d[r * 3 + 1];
    this.reserve(n);
    utf8Encoder.encodeInto(s, this.arena.subarray(this.used, this.used + n));
    d[r * 3] = this.used;
    d[r * 3 + 1] = n;
    this.used += n;
  }

  /** Content as a string (lenient: bytes from a damaged snapshot decode with U+FFFD, never throw). */
  getString(r: number): string {
    const d = this.recs.data;
    const off = d[r * 3];
    const len = d[r * 3 + 1];
    for (let i = off; i < off + len; i++) if (this.arena[i] >= 0x80) return lenientDecoder.decode(this.arena.subarray(off, off + len));
    return decodeUtf8(this.arena, off, off + len);
  }
}

// ---------------------------------------------------------------- points

/** Points record: [offset (floats), length (floats)]. */
export class PointsStore {
  recs = new Records(2, 4);
  arena = new Float32Array(64);
  used = 0;
  garbage = 0;

  get bytes(): number {
    return this.recs.bytes + this.arena.byteLength;
  }

  alloc(): number {
    const r = this.recs.alloc();
    this.recs.data[r * 2] = 0;
    this.recs.data[r * 2 + 1] = 0;
    return r;
  }

  release(r: number): void {
    this.garbage += this.recs.data[r * 2 + 1];
    this.recs.release(r);
  }

  /** Reserves `n` floats for record r and returns the arena offset to write them at. */
  replace(r: number, n: number): number {
    const d = this.recs.data;
    this.garbage += d[r * 2 + 1];
    if (this.used + n > this.arena.length) {
      const live = this.used - this.garbage;
      if (this.garbage > 16384 && this.garbage > live) this.compact(n);
      if (this.used + n > this.arena.length) {
        const a = new Float32Array(Math.max(this.used + n, Math.ceil(this.arena.length * 1.25)));
        a.set(this.arena.subarray(0, this.used));
        this.arena = a;
      }
    }
    d[r * 2] = this.used;
    d[r * 2 + 1] = n;
    this.used += n;
    return d[r * 2];
  }

  /** Makes room for exactly `n` more floats (snapshot decode). */
  reserveExact(n: number): void {
    if (this.used + n <= this.arena.length) return;
    const a = new Float32Array(this.used + n);
    a.set(this.arena.subarray(0, this.used));
    this.arena = a;
  }

  compact(extra = 0): void {
    const live = this.used - this.garbage;
    const a = new Float32Array(Math.max(64, Math.ceil((live + extra) * 1.25)));
    const d = this.recs.data;
    const freeSet = new Set(this.recs.free);
    let pos = 0;
    for (let r = 0; r < this.recs.count; r++) {
      if (freeSet.has(r)) continue;
      const off = d[r * 2];
      const len = d[r * 2 + 1];
      a.set(this.arena.subarray(off, off + len), pos);
      d[r * 2] = pos;
      pos += len;
    }
    this.arena = a;
    this.used = pos;
    this.garbage = 0;
  }
}

// ---------------------------------------------------------------- names

/** Interned layer names: handle -> name index; one JS string per distinct name. */
export class NameStore {
  byHandle = new IntMap(16);
  strs: string[] = [''];
  refs: number[] = [0];
  index = new Map<string, number>();
  free: number[] = [];
  bytesOfStrings = 0;

  get bytes(): number {
    // strings: UTF-16 payload + ~32 B header per distinct name (estimate of V8 string objects)
    return this.byHandle.bytes + this.bytesOfStrings + this.strs.length * 8;
  }

  get(h: number): string {
    const i = this.byHandle.get(h);
    return i <= 0 ? '' : this.strs[i];
  }

  set(h: number, s: string): void {
    const old = this.byHandle.get(h);
    if (old > 0 && this.strs[old] === s) return;
    if (old > 0) this.release(old);
    if (s === '') {
      if (old > 0) this.byHandle.delete(h);
      return;
    }
    let i = this.index.get(s);
    if (i === undefined) {
      i = this.free.length > 0 ? this.free.pop()! : this.strs.length;
      this.strs[i] = s;
      this.refs[i] = 0;
      this.index.set(s, i);
      this.bytesOfStrings += 32 + s.length * 2;
    }
    this.refs[i]++;
    this.byHandle.set(h, i);
  }

  remove(h: number): void {
    const old = this.byHandle.delete(h);
    if (old > 0) this.release(old);
  }

  private release(i: number): void {
    if (--this.refs[i] === 0) {
      const s = this.strs[i];
      this.index.delete(s);
      this.bytesOfStrings -= 32 + s.length * 2;
      this.strs[i] = '';
      this.free.push(i);
    }
  }
}

// ---------------------------------------------------------------- long keys

/** Sibling keys longer than 10 chars (rare): handle -> key string. */
export class LongKeys {
  byHandle = new IntMap(16);
  strs: string[] = [];
  free: number[] = [];
  bytesOfStrings = 0;

  get bytes(): number {
    return this.byHandle.bytes + this.bytesOfStrings + this.strs.length * 8;
  }

  get(h: number): string {
    const i = this.byHandle.get(h);
    return i < 0 ? '' : this.strs[i];
  }

  set(h: number, key: string): void {
    let i = this.byHandle.get(h);
    if (i >= 0) this.bytesOfStrings -= 32 + this.strs[i].length * 2;
    else {
      i = this.free.length > 0 ? this.free.pop()! : this.strs.length;
      this.byHandle.set(h, i);
    }
    this.strs[i] = key;
    this.bytesOfStrings += 32 + key.length * 2;
  }

  remove(h: number): void {
    const i = this.byHandle.delete(h);
    if (i >= 0) {
      this.bytesOfStrings -= 32 + this.strs[i].length * 2;
      this.strs[i] = '';
      this.free.push(i);
    }
  }
}

// ---------------------------------------------------------------- unknown props

/**
 * Props this build does not know (ids 1..1023 outside PROP_INFO), preserved bit-exact: per handle an
 * encoded list sorted by prop id (propId:varuint type:u8 value, wire encoding). A prop whose value is
 * the zero value of its type is absent (that is its default, see document-core.md#rules).
 */
export class ExtStore {
  byHandle = new IntMap(16);
  data: Uint8Array[] = [];
  free: number[] = [];
  payloadBytes = 0;

  get bytes(): number {
    return this.byHandle.bytes + this.payloadBytes + this.data.length * 8;
  }

  get size(): number {
    return this.byHandle.size;
  }

  getRaw(h: number): Uint8Array | null {
    const i = this.byHandle.get(h);
    return i < 0 ? null : this.data[i];
  }

  setRaw(h: number, bytes: Uint8Array | null): void {
    let i = this.byHandle.get(h);
    if (i >= 0) this.payloadBytes -= this.data[i].byteLength;
    if (bytes === null || bytes.length === 0) {
      if (i >= 0) {
        this.byHandle.delete(h);
        this.data[i] = EMPTY_BYTES;
        this.free.push(i);
      }
      return;
    }
    if (i < 0) {
      i = this.free.length > 0 ? this.free.pop()! : this.data.length;
      this.byHandle.set(h, i);
    }
    this.data[i] = bytes;
    this.payloadBytes += bytes.byteLength;
  }

  remove(h: number): void {
    this.setRaw(h, null);
  }

  /** Decoded entries of handle h, sorted by prop id. */
  list(h: number): PropValue[] {
    const raw = this.getRaw(h);
    if (!raw) return [];
    const out: PropValue[] = [];
    const c = new Cursor().reset(raw, 0, raw.length);
    while (c.pos < c.end) {
      const p = c.varuint();
      const t = c.u8();
      out.push({ p, t: t as PropValue['t'], v: readBlockValue(c, t) });
    }
    return out;
  }

  get(h: number, p: number): PropValue | undefined {
    for (const pv of this.list(h)) if (pv.p === p) return pv;
    return undefined;
  }

  /** Sets (or with a zero value removes) prop p on handle h. */
  set(h: number, p: number, t: number, v: Value): void {
    const entries = this.list(h).filter((e) => e.p !== p);
    if (!isZeroValue(t, v)) entries.push({ p, t: t as PropValue['t'], v });
    entries.sort((a, b) => a.p - b.p);
    if (entries.length === 0) {
      this.setRaw(h, null);
      return;
    }
    const w = new Writer(32);
    for (const e of entries) {
      w.varuint(e.p);
      w.u8(e.t!);
      writeBlockValue(w, e.t!, e.v);
    }
    this.setRaw(h, w.finish());
  }
}

const EMPTY_BYTES = new Uint8Array(0);

/** Zero value test (the default of an unknown prop). */
export function isZeroValue(t: number, v: Value): boolean {
  switch (t) {
    case ValueType.F32:
    case ValueType.F64:
    case ValueType.U32:
    case ValueType.I32:
    case ValueType.NODE_REF:
      return v === 0 && !Object.is(v, -0);
    case ValueType.BOOL:
      return v === false;
    case ValueType.STRING:
      return v === '';
    case ValueType.BYTES:
    case ValueType.F32_ARRAY:
      return (v as Uint8Array | Float32Array).length === 0;
    case ValueType.PARENT_INDEX: {
      const pi = v as { parent: number; key: string };
      return pi.parent === 0 && pi.key === '';
    }
    default:
      return false;
  }
}

/** Zero value of a type (inverse of setting an absent unknown prop). */
export function zeroValue(t: number): Value {
  switch (t) {
    case ValueType.BOOL:
      return false;
    case ValueType.STRING:
      return '';
    case ValueType.BYTES:
      return new Uint8Array(0);
    case ValueType.F32_ARRAY:
      return new Float32Array(0);
    case ValueType.PARENT_INDEX:
      return { parent: 0, key: '' };
    default:
      return 0;
  }
}

// ---------------------------------------------------------------- tombstones

/**
 * Ids removed by DELETE that RESTORE may bring back with their original ids even when another client
 * owns them (ADR 0101): id -> seq of the doc when deleted. Not part of canonical snapshots (replicas
 * never consult them for sequenced batches); carried in the structure section for the server.
 */
export class Tombstones {
  map = new F64Map(16);

  get bytes(): number {
    return this.map.bytes;
  }

  get size(): number {
    return this.map.size;
  }

  add(id: number, seq: number): void {
    this.map.set(id, seq);
  }

  /** Seq the id was deleted at, or -1. */
  seqOf(id: number): number {
    return this.map.size > 0 ? this.map.get(id) : -1;
  }

  remove(id: number): void {
    if (this.map.size > 0) this.map.delete(id);
  }
}
